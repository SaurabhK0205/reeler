-- Migration 021: Milestone 6 — Burn-on-Read Magic Links & Optional Vault PIN

-- ==============================================================================
-- 1. Ephemeral Burn-on-Read Magic Link Tokens (120s TTL, Single-Use)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.vault_magic_tokens (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  sender_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vault_magic_tokens_expires_at
  ON public.vault_magic_tokens (expires_at);

ALTER TABLE public.vault_magic_tokens ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.issue_vault_magic_token(
  p_token_hash TEXT,
  p_role TEXT,
  p_sender_id TEXT,
  p_ttl_seconds INTEGER DEFAULT 120
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.vault_magic_tokens WHERE expires_at <= now();

  INSERT INTO public.vault_magic_tokens (token_hash, role, sender_id, expires_at, created_at)
  VALUES (
    p_token_hash,
    p_role,
    p_sender_id,
    now() + make_interval(secs => GREATEST(1, COALESCE(p_ttl_seconds, 120))),
    now()
  );
END;
$$;

DROP FUNCTION IF EXISTS public.consume_vault_magic_token(TEXT);

CREATE OR REPLACE FUNCTION public.consume_vault_magic_token(p_token_hash TEXT)
RETURNS TABLE(role TEXT, sender_id TEXT, created_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted public.vault_magic_tokens%ROWTYPE;
BEGIN
  DELETE FROM public.vault_magic_tokens
  WHERE token_hash = p_token_hash
    AND expires_at > now()
  RETURNING * INTO v_deleted;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT v_deleted.role, v_deleted.sender_id, v_deleted.created_at;
END;
$$;

REVOKE ALL ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_vault_magic_token(TEXT) FROM PUBLIC;

-- ==============================================================================
-- 2. Optional User-Defined Vault PIN (scrypt Hash)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.vault_pins (
  principal_key TEXT PRIMARY KEY,
  pin_hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.vault_pins ENABLE ROW LEVEL SECURITY;

-- ==============================================================================
-- 3. Extend Atomic Sender Deletion to Purge Vault PINs & Magic Tokens
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.delete_sender_data_atomic(
  p_sender_id TEXT,
  p_preserve_event_id UUID DEFAULT NULL,
  p_preserve_claim_token TEXT DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted_reels INTEGER := 0;
  v_cutoff TIMESTAMPTZ;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || p_sender_id));
  v_cutoff := clock_timestamp();

  INSERT INTO public.sender_deletion_tombstones (sender_id, deleted_at, generation)
  VALUES (p_sender_id, v_cutoff, 1)
  ON CONFLICT (sender_id) DO UPDATE
  SET
    deleted_at = GREATEST(public.sender_deletion_tombstones.deleted_at, v_cutoff),
    generation = public.sender_deletion_tombstones.generation + 1;

  DELETE FROM public.sender_preferences
  WHERE sender_id = p_sender_id;

  DELETE FROM public.vault_pins
  WHERE principal_key = 'user:' || p_sender_id;

  DELETE FROM public.vault_magic_tokens
  WHERE sender_id = p_sender_id;

  DELETE FROM public.saved_reels
  WHERE instagram_sender_id = p_sender_id;
  GET DIAGNOSTICS v_deleted_reels = ROW_COUNT;

  DELETE FROM public.webhook_operation_checkpoints
  WHERE sender_id = p_sender_id;

  IF p_preserve_event_id IS NOT NULL AND p_preserve_claim_token IS NOT NULL THEN
    UPDATE public.webhook_events
    SET
      sender_id = NULL,
      payload = jsonb_build_object(
        'object', 'instagram',
        'entry', '[]'::jsonb,
        '_reeler_deletion_confirm', jsonb_build_object('recipientId', p_sender_id)
      ),
      updated_at = now()
    WHERE id = p_preserve_event_id
      AND claim_token = p_preserve_claim_token
      AND sender_id = p_sender_id;
  END IF;

  DELETE FROM public.webhook_events
  WHERE sender_id = p_sender_id;

  RETURN v_deleted_reels;
END;
$$;

-- ==============================================================================
-- 4. Role Grants & Revocations
-- ==============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.vault_magic_tokens FROM anon;
    REVOKE ALL ON public.vault_pins FROM anon;
    REVOKE ALL ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.consume_vault_magic_token(TEXT) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.vault_magic_tokens FROM authenticated;
    REVOKE ALL ON public.vault_pins FROM authenticated;
    REVOKE ALL ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.consume_vault_magic_token(TEXT) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_magic_tokens TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_pins TO service_role;
    GRANT EXECUTE ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.consume_vault_magic_token(TEXT) TO service_role;
  END IF;
END $$;
