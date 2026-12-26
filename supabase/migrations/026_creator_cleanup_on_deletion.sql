-- Migration 026: Clean up orphaned creator rows during atomic sender deletion
-- Only deletes creators that have zero remaining saved_reels references across all users.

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
  v_affected_creator_ids UUID[];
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

  WITH deleted_rows AS (
    DELETE FROM public.saved_reels
    WHERE instagram_sender_id = p_sender_id
       OR (p_include_unattributed AND (instagram_sender_id IS NULL OR instagram_sender_id = ''))
    RETURNING creator_id
  )
  SELECT
    count(*)::INTEGER,
    COALESCE(array_agg(DISTINCT creator_id), ARRAY[]::UUID[])
  INTO v_deleted_reels, v_affected_creator_ids
  FROM deleted_rows;

  IF array_length(v_affected_creator_ids, 1) IS NOT NULL THEN
    -- Lock candidate creator rows in deterministic order so any in-flight saved_reels INSERT
    -- holding FOR KEY SHARE commits/rolls back before the cleanup snapshot is taken.
    PERFORM 1
    FROM public.creators c
    WHERE c.id = ANY(v_affected_creator_ids)
    ORDER BY c.id
    FOR UPDATE;

    -- Fresh READ COMMITTED statement snapshot sees all newly committed saved_reels rows.
    DELETE FROM public.creators c
    WHERE c.id = ANY(v_affected_creator_ids)
      AND NOT EXISTS (
        SELECT 1 FROM public.saved_reels r WHERE r.creator_id = c.id
      );
  END IF;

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
