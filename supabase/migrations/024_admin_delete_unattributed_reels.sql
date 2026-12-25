-- Migration 024: Allow admin sender data deletion to also purge unattributed (NULL/empty sender) saved_reels
-- Non-admin senders remain strictly scoped to instagram_sender_id = p_sender_id.

DROP FUNCTION IF EXISTS public.delete_sender_data_atomic(TEXT, UUID, TEXT);

CREATE OR REPLACE FUNCTION public.delete_sender_data_atomic(
  p_sender_id TEXT,
  p_preserve_event_id UUID DEFAULT NULL,
  p_preserve_claim_token TEXT DEFAULT NULL,
  p_include_unattributed BOOLEAN DEFAULT false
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
  WHERE instagram_sender_id = p_sender_id
     OR (p_include_unattributed AND (instagram_sender_id IS NULL OR instagram_sender_id = ''));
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

REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) TO service_role;
  END IF;
END;
$$;
