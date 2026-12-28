-- Migration 027: Universal Calendar Export Tokens
-- Stores hashed opaque export tokens for >24h calendar reminder links (Google Calendar + ICS).

ALTER TABLE public.saved_reels
  ADD COLUMN IF NOT EXISTS schedule_revision BIGINT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS public.calendar_export_tokens (
  token_hash TEXT PRIMARY KEY,
  saved_reel_id UUID NOT NULL REFERENCES public.saved_reels(id) ON DELETE CASCADE,
  instagram_sender_id TEXT NOT NULL,
  reminder_target_at TIMESTAMPTZ NOT NULL,
  timezone TEXT NOT NULL,
  event_uid TEXT NOT NULL,
  schedule_revision BIGINT NOT NULL DEFAULT 1,
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_calendar_export_tokens_saved_reel
  ON public.calendar_export_tokens (saved_reel_id);

CREATE INDEX IF NOT EXISTS idx_calendar_export_tokens_sender
  ON public.calendar_export_tokens (instagram_sender_id);

CREATE INDEX IF NOT EXISTS idx_calendar_export_tokens_expires_at
  ON public.calendar_export_tokens (expires_at);

ALTER TABLE public.calendar_export_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.calendar_export_tokens FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.calendar_export_tokens FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.calendar_export_tokens FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.calendar_export_tokens TO service_role;
  END IF;
END $$;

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

  DELETE FROM public.calendar_export_tokens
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

CREATE OR REPLACE FUNCTION public.replace_calendar_export_token(
  p_token_hash TEXT,
  p_saved_reel_id UUID,
  p_instagram_sender_id TEXT,
  p_reminder_target_at TIMESTAMPTZ,
  p_timezone TEXT,
  p_event_uid TEXT,
  p_expires_at TIMESTAMPTZ,
  p_revoke_existing BOOLEAN DEFAULT true
)
RETURNS public.calendar_export_tokens
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_deleted_at TIMESTAMPTZ;
  v_reel RECORD;
  v_row public.calendar_export_tokens;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || p_instagram_sender_id));
  PERFORM pg_advisory_xact_lock(hashtext('calendar_export:' || p_saved_reel_id::TEXT));

  SELECT deleted_at
  INTO v_deleted_at
  FROM public.sender_deletion_tombstones
  WHERE sender_id = p_instagram_sender_id;

  IF FOUND AND v_now <= v_deleted_at THEN
    RAISE EXCEPTION 'CALENDAR_EXPORT_STALE_SCHEDULE' USING ERRCODE = 'P0001';
  END IF;

  SELECT id, instagram_sender_id, watch_status, next_reminder_at, schedule_revision
  INTO v_reel
  FROM public.saved_reels
  WHERE id = p_saved_reel_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_reel.watch_status <> 'watch_later'
     OR v_reel.next_reminder_at IS NULL
     OR v_reel.next_reminder_at <> p_reminder_target_at THEN
    RAISE EXCEPTION 'CALENDAR_EXPORT_STALE_SCHEDULE' USING ERRCODE = 'P0001';
  END IF;

  IF v_reel.instagram_sender_id IS NULL THEN
    RAISE EXCEPTION 'CALENDAR_EXPORT_UNAVAILABLE_SENDERLESS' USING ERRCODE = 'P0001';
  END IF;

  IF v_reel.instagram_sender_id <> p_instagram_sender_id THEN
    RAISE EXCEPTION 'CALENDAR_EXPORT_UNAVAILABLE_OWNER' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.calendar_export_tokens (
    token_hash,
    saved_reel_id,
    instagram_sender_id,
    reminder_target_at,
    timezone,
    event_uid,
    schedule_revision,
    expires_at
  )
  VALUES (
    p_token_hash,
    p_saved_reel_id,
    p_instagram_sender_id,
    p_reminder_target_at,
    p_timezone,
    p_event_uid,
    COALESCE(v_reel.schedule_revision, 1),
    p_expires_at
  )
  RETURNING * INTO v_row;

  IF p_revoke_existing THEN
    UPDATE public.calendar_export_tokens
    SET revoked_at = v_now
    WHERE saved_reel_id = p_saved_reel_id
      AND instagram_sender_id = p_instagram_sender_id
      AND revoked_at IS NULL
      AND token_hash <> p_token_hash;
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) TO service_role;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(
  p_saved_reel_id UUID,
  p_instagram_sender_id TEXT,
  p_expected_next_reminder_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_reel RECORD;
  v_revoked_count INTEGER := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || p_instagram_sender_id));
  PERFORM pg_advisory_xact_lock(hashtext('calendar_export:' || p_saved_reel_id::TEXT));

  SELECT id, instagram_sender_id, watch_status, next_reminder_at, schedule_revision
  INTO v_reel
  FROM public.saved_reels
  WHERE id = p_saved_reel_id
  FOR UPDATE;

  IF NOT FOUND OR v_reel.instagram_sender_id IS DISTINCT FROM p_instagram_sender_id THEN
    RETURN 0;
  END IF;

  IF p_expected_next_reminder_at IS NOT NULL THEN
    IF v_reel.watch_status <> 'watch_later'
       OR v_reel.next_reminder_at IS DISTINCT FROM p_expected_next_reminder_at THEN
      RETURN 0;
    END IF;
  ELSIF v_reel.next_reminder_at IS NOT NULL THEN
    RETURN 0;
  END IF;

  IF v_reel.next_reminder_at IS NOT NULL AND v_reel.next_reminder_at > (v_now + INTERVAL '24 hours') THEN
    RETURN 0;
  END IF;

  UPDATE public.calendar_export_tokens
  SET revoked_at = v_now
  WHERE saved_reel_id = p_saved_reel_id
    AND instagram_sender_id = p_instagram_sender_id
    AND revoked_at IS NULL;

  GET DIAGNOSTICS v_revoked_count = ROW_COUNT;
  RETURN v_revoked_count;
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) TO service_role;
  END IF;
END $$;
