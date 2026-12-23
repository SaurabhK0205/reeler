-- Migration 018: Atomic PostgreSQL Claims, Durable Webhook Operation Checkpoints,
-- and Durable Vault Auth (OTP + Token Revocations)

-- ==============================================================================
-- 1. Atomic Reminder Claim Function (FOR UPDATE SKIP LOCKED)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.claim_due_reminder(
  p_reel_id UUID,
  p_expected_next_reminder_at TIMESTAMPTZ,
  p_lease_seconds DOUBLE PRECISION DEFAULT 120
)
RETURNS SETOF public.saved_reels
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.saved_reels%ROWTYPE;
  v_claim_token TEXT := gen_random_uuid()::TEXT;
  v_lease_secs DOUBLE PRECISION := GREATEST(0.01, COALESCE(p_lease_seconds, 120));
BEGIN
  SELECT *
  INTO v_row
  FROM public.saved_reels
  WHERE id = p_reel_id
    AND watch_status = 'watch_later'
    AND next_reminder_at IS NOT NULL
    AND next_reminder_at <= now()
    AND next_reminder_at = p_expected_next_reminder_at
    AND reminder_delivery_status IN ('idle', 'scheduled', 'due', 'retry_scheduled', 'dispatching')
    AND (reminder_claim_expires_at IS NULL OR reminder_claim_expires_at <= now())
  FOR UPDATE SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE public.saved_reels
  SET
    reminder_delivery_status = 'dispatching',
    reminder_claim_token = v_claim_token,
    reminder_claimed_at = now(),
    reminder_claim_expires_at = now() + make_interval(secs => v_lease_secs),
    reminder_attempt_count = COALESCE(reminder_attempt_count, 0) + 1,
    updated_at = now()
  WHERE id = v_row.id
  RETURNING *;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM PUBLIC;

-- ==============================================================================
-- 2. Atomic Webhook Inbox Claim Function (FOR UPDATE SKIP LOCKED)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.claim_pending_webhook_events(
  p_limit INTEGER DEFAULT 10,
  p_lease_seconds DOUBLE PRECISION DEFAULT 120
)
RETURNS SETOF public.webhook_events
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit INTEGER := GREATEST(1, COALESCE(p_limit, 10));
  v_lease_secs DOUBLE PRECISION := GREATEST(0.01, COALESCE(p_lease_seconds, 120));
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT id
    FROM public.webhook_events
    WHERE status IN ('pending', 'failed', 'processing')
      AND next_attempt_at <= now()
      AND (claim_expires_at IS NULL OR claim_expires_at <= now())
    ORDER BY created_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.webhook_events w
  SET
    status = 'processing',
    attempts = COALESCE(w.attempts, 0) + 1,
    claimed_at = now(),
    claim_expires_at = now() + make_interval(secs => v_lease_secs),
    claim_token = gen_random_uuid()::TEXT,
    updated_at = now()
  FROM candidates c
  WHERE w.id = c.id
  RETURNING w.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM PUBLIC;

-- ==============================================================================
-- 3. Durable Webhook Business-Operation Checkpoints
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.webhook_operation_checkpoints (
  op_id TEXT PRIMARY KEY,
  sender_id TEXT NOT NULL,
  state_mutated BOOLEAN NOT NULL DEFAULT false,
  mutation_committed_at TIMESTAMPTZ,
  pending_replies JSONB,
  reply_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_op_checkpoints_sender
  ON public.webhook_operation_checkpoints (sender_id);

CREATE INDEX IF NOT EXISTS idx_webhook_op_checkpoints_created
  ON public.webhook_operation_checkpoints (created_at);

ALTER TABLE public.webhook_operation_checkpoints ENABLE ROW LEVEL SECURITY;

-- ==============================================================================
-- 4. Durable Vault OTP State + Atomic Single-Use Consumption
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.vault_otps (
  code_hash TEXT PRIMARY KEY,
  principal_key TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  sender_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vault_otps_expires_at
  ON public.vault_otps (expires_at);

ALTER TABLE public.vault_otps ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.consume_vault_otp(p_code_hash TEXT)
RETURNS TABLE(role TEXT, sender_id TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  DELETE FROM public.vault_otps
  WHERE code_hash = p_code_hash
    AND expires_at > now()
  RETURNING vault_otps.role, vault_otps.sender_id;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM PUBLIC;

-- ==============================================================================
-- 5. Durable Vault Token Revocations
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.vault_token_revocations (
  sender_id TEXT PRIMARY KEY,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.vault_token_revocations ENABLE ROW LEVEL SECURITY;

-- ==============================================================================
-- 5b. Durable OTP Brute-Force Rate Limiting
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.vault_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vault_rate_limits_reset_at
  ON public.vault_rate_limits (reset_at);

ALTER TABLE public.vault_rate_limits ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.record_rate_limit_attempt(
  p_bucket_key TEXT,
  p_window_seconds INTEGER
)
RETURNS TABLE(attempt_count INTEGER, reset_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_reset_at TIMESTAMPTZ := now() + make_interval(secs => GREATEST(1, p_window_seconds));
BEGIN
  RETURN QUERY
  INSERT INTO public.vault_rate_limits (bucket_key, attempt_count, reset_at, updated_at)
  VALUES (p_bucket_key, 1, v_reset_at, now())
  ON CONFLICT (bucket_key) DO UPDATE
  SET
    attempt_count = CASE
      WHEN public.vault_rate_limits.reset_at <= now() THEN 1
      ELSE public.vault_rate_limits.attempt_count + 1
    END,
    reset_at = CASE
      WHEN public.vault_rate_limits.reset_at <= now() THEN v_reset_at
      ELSE public.vault_rate_limits.reset_at
    END,
    updated_at = now()
  RETURNING public.vault_rate_limits.attempt_count, public.vault_rate_limits.reset_at;
END;
$$;

REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM PUBLIC;

-- ==============================================================================
-- 6. Role Grants & Revocations
-- ==============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.webhook_operation_checkpoints FROM anon;
    REVOKE ALL ON public.vault_otps FROM anon;
    REVOKE ALL ON public.vault_token_revocations FROM anon;
    REVOKE ALL ON public.vault_rate_limits FROM anon;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM anon;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM anon;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.webhook_operation_checkpoints FROM authenticated;
    REVOKE ALL ON public.vault_otps FROM authenticated;
    REVOKE ALL ON public.vault_token_revocations FROM authenticated;
    REVOKE ALL ON public.vault_rate_limits FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM authenticated;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_operation_checkpoints TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_otps TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_token_revocations TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_rate_limits TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) TO service_role;
    GRANT EXECUTE ON FUNCTION public.consume_vault_otp(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) TO service_role;
  END IF;
END $$;
