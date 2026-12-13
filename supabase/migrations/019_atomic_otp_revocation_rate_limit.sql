-- Migration 019: Atomic OTP Issuance/Rollback, Monotonic Token Revocation,
-- and Ledger-Based Concurrent Rate Limiting

-- ==============================================================================
-- 1. Atomic OTP Issuance & Issuance-Scoped Rollback
-- ==============================================================================
ALTER TABLE public.vault_otps
  ADD COLUMN IF NOT EXISTS issuance_id UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS prev_code_hash TEXT,
  ADD COLUMN IF NOT EXISTS prev_issuance_id UUID,
  ADD COLUMN IF NOT EXISTS prev_role TEXT,
  ADD COLUMN IF NOT EXISTS prev_sender_id TEXT,
  ADD COLUMN IF NOT EXISTS prev_expires_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_otps_issuance_id
  ON public.vault_otps (issuance_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_otps_prev_code_hash
  ON public.vault_otps (prev_code_hash)
  WHERE prev_code_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION public.issue_vault_otp(
  p_code_hash TEXT,
  p_principal_key TEXT,
  p_role TEXT,
  p_sender_id TEXT,
  p_ttl_seconds INTEGER DEFAULT 600,
  p_max_pending INTEGER DEFAULT 500
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_issuance_id UUID := gen_random_uuid();
  v_expires_at TIMESTAMPTZ := now() + make_interval(secs => GREATEST(1, COALESCE(p_ttl_seconds, 600)));
  v_has_existing BOOLEAN := false;
  v_active_count INTEGER := 0;
BEGIN
  -- Serialize concurrent OTP issuance/rollback for the same principal
  PERFORM pg_advisory_xact_lock(hashtext('vault_otp:' || p_principal_key));

  -- Remove expired OTPs so capacity reflects only active codes
  DELETE FROM public.vault_otps WHERE expires_at <= now();

  SELECT EXISTS (
    SELECT 1 FROM public.vault_otps WHERE principal_key = p_principal_key
  ) INTO v_has_existing;

  IF NOT v_has_existing THEN
    -- Serialize global capacity check across distinct principals
    PERFORM pg_advisory_xact_lock(hashtext('vault_otp_global_capacity'));
    DELETE FROM public.vault_otps WHERE expires_at <= now();
    SELECT count(*)::INTEGER INTO v_active_count FROM public.vault_otps;
    IF v_active_count >= GREATEST(1, COALESCE(p_max_pending, 500)) THEN
      RAISE EXCEPTION 'OTP_CAPACITY_REACHED' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.vault_otps WHERE prev_code_hash = p_code_hash
  ) THEN
    RAISE EXCEPTION 'OTP_HASH_COLLISION' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.vault_otps (
    code_hash,
    issuance_id,
    principal_key,
    role,
    sender_id,
    expires_at,
    created_at
  )
  VALUES (
    p_code_hash,
    v_issuance_id,
    p_principal_key,
    p_role,
    p_sender_id,
    v_expires_at,
    now()
  )
  ON CONFLICT (principal_key) DO UPDATE
  SET
    prev_code_hash = CASE WHEN public.vault_otps.expires_at > now() THEN public.vault_otps.code_hash ELSE NULL END,
    prev_issuance_id = CASE WHEN public.vault_otps.expires_at > now() THEN public.vault_otps.issuance_id ELSE NULL END,
    prev_role = CASE WHEN public.vault_otps.expires_at > now() THEN public.vault_otps.role ELSE NULL END,
    prev_sender_id = CASE WHEN public.vault_otps.expires_at > now() THEN public.vault_otps.sender_id ELSE NULL END,
    prev_expires_at = CASE WHEN public.vault_otps.expires_at > now() THEN public.vault_otps.expires_at ELSE NULL END,
    code_hash = EXCLUDED.code_hash,
    issuance_id = EXCLUDED.issuance_id,
    role = EXCLUDED.role,
    sender_id = EXCLUDED.sender_id,
    expires_at = EXCLUDED.expires_at,
    created_at = EXCLUDED.created_at;

  RETURN v_issuance_id;
END;
$$;

REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.rollback_vault_otp(
  p_principal_key TEXT,
  p_issuance_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.vault_otps%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('vault_otp:' || p_principal_key));

  SELECT *
  INTO v_row
  FROM public.vault_otps
  WHERE principal_key = p_principal_key
    AND issuance_id = p_issuance_id
  FOR UPDATE;

  IF NOT FOUND THEN
    -- If this failed issuance was stashed as prev_issuance_id on a newer OTP, clear it so a later rollback never restores an undelivered code
    UPDATE public.vault_otps
    SET
      prev_code_hash = NULL,
      prev_issuance_id = NULL,
      prev_role = NULL,
      prev_sender_id = NULL,
      prev_expires_at = NULL
    WHERE principal_key = p_principal_key
      AND prev_issuance_id = p_issuance_id;
    RETURN 'superseded';
  END IF;

  IF v_row.prev_code_hash IS NOT NULL AND v_row.prev_expires_at > now() THEN
    UPDATE public.vault_otps
    SET
      code_hash = v_row.prev_code_hash,
      issuance_id = v_row.prev_issuance_id,
      role = v_row.prev_role,
      sender_id = v_row.prev_sender_id,
      expires_at = v_row.prev_expires_at,
      prev_code_hash = NULL,
      prev_issuance_id = NULL,
      prev_role = NULL,
      prev_sender_id = NULL,
      prev_expires_at = NULL
    WHERE principal_key = p_principal_key
      AND issuance_id = p_issuance_id;
  ELSE
    DELETE FROM public.vault_otps
    WHERE principal_key = p_principal_key
      AND issuance_id = p_issuance_id;
  END IF;

  RETURN 'rolled_back';
END;
$$;

REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM PUBLIC;

-- ==============================================================================
-- 2. Monotonic Durable Token Revocation
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.revoke_vault_tokens_for_sender(
  p_sender_id TEXT,
  p_revoked_at TIMESTAMPTZ DEFAULT now()
)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_effective TIMESTAMPTZ;
BEGIN
  INSERT INTO public.vault_token_revocations (sender_id, revoked_at, updated_at)
  VALUES (p_sender_id, COALESCE(p_revoked_at, now()), now())
  ON CONFLICT (sender_id) DO UPDATE
  SET
    revoked_at = GREATEST(public.vault_token_revocations.revoked_at, EXCLUDED.revoked_at),
    updated_at = now()
  RETURNING public.vault_token_revocations.revoked_at INTO v_effective;

  RETURN v_effective;
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM PUBLIC;

-- ==============================================================================
-- 3. Ledger-Based Concurrent Rate Limiting
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.vault_rate_limit_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_key TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vault_rate_limit_attempts_bucket_expires
  ON public.vault_rate_limit_attempts (bucket_key, expires_at);

CREATE INDEX IF NOT EXISTS idx_vault_rate_limit_attempts_expires_at
  ON public.vault_rate_limit_attempts (expires_at);

ALTER TABLE public.vault_rate_limit_attempts ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.reserve_rate_limit_attempt(
  p_bucket_key TEXT,
  p_window_seconds INTEGER DEFAULT 300,
  p_max_attempts INTEGER DEFAULT 5
)
RETURNS TABLE(allowed BOOLEAN, attempt_id UUID, attempt_count INTEGER, reset_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_window_secs INTEGER := GREATEST(1, COALESCE(p_window_seconds, 300));
  v_max INTEGER := GREATEST(1, COALESCE(p_max_attempts, 5));
  v_count INTEGER := 0;
  v_oldest_expires TIMESTAMPTZ;
  v_new_id UUID;
  v_new_expires TIMESTAMPTZ := now() + make_interval(secs => v_window_secs);
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('rate_limit:' || p_bucket_key));

  DELETE FROM public.vault_rate_limit_attempts
  WHERE bucket_key = p_bucket_key
    AND expires_at <= now();

  SELECT count(*)::INTEGER, min(expires_at)
  INTO v_count, v_oldest_expires
  FROM public.vault_rate_limit_attempts
  WHERE bucket_key = p_bucket_key;

  IF v_count >= v_max THEN
    RETURN QUERY SELECT false, NULL::UUID, v_count + 1, v_oldest_expires;
    RETURN;
  END IF;

  INSERT INTO public.vault_rate_limit_attempts (bucket_key, expires_at)
  VALUES (p_bucket_key, v_new_expires)
  RETURNING id INTO v_new_id;

  RETURN QUERY SELECT true, v_new_id, v_count + 1, v_new_expires;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.release_rate_limit_attempt(
  p_attempt_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted UUID;
BEGIN
  DELETE FROM public.vault_rate_limit_attempts
  WHERE id = p_attempt_id
  RETURNING id INTO v_deleted;

  RETURN v_deleted IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM PUBLIC;

-- ==============================================================================
-- 4. Role Grants & Revocations
-- ==============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.vault_rate_limit_attempts FROM anon;
    REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM anon;
    REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.vault_rate_limit_attempts FROM authenticated;
    REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM authenticated;
    REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_rate_limit_attempts TO service_role;
    GRANT EXECUTE ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rollback_vault_otp(TEXT, UUID) TO service_role;
    GRANT EXECUTE ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.release_rate_limit_attempt(UUID) TO service_role;
  END IF;
END $$;
