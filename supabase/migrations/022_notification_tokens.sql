-- Migration 022: Durable Meta Notification Messages / OTN tokens for >24h reminders
-- Milestone 4: Persist user opt-in notification tokens and enforce cleanup on sender deletion.

-- ==============================================================================
-- 1. Notification Tokens Table
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.sender_notification_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instagram_sender_id TEXT NOT NULL,
  token TEXT NOT NULL,
  token_type TEXT NOT NULL DEFAULT 'notification_messages'
    CHECK (token_type IN ('notification_messages', 'one_time_notif')),
  payload TEXT,
  frequency TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'USED', 'EXPIRED', 'REVOKED')),
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sender_notification_tokens_sender_token_key UNIQUE (instagram_sender_id, token)
);

CREATE INDEX IF NOT EXISTS idx_sender_notification_tokens_lookup
  ON public.sender_notification_tokens (instagram_sender_id, status, expires_at, updated_at DESC);

ALTER TABLE public.sender_notification_tokens ENABLE ROW LEVEL SECURITY;

-- ==============================================================================
-- 2. Include Notification Tokens in Atomic Sender Data Deletion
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

  DELETE FROM public.sender_notification_tokens
  WHERE instagram_sender_id = p_sender_id;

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
-- 3. Role Grants & Revocations
-- ==============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.sender_notification_tokens FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.sender_notification_tokens FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.sender_notification_tokens TO service_role;
  END IF;
END $$;
