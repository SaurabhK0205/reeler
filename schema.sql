-- ==============================================================================
-- REELER: Complete Consolidated Database Schema (PostgreSQL / Supabase)
-- ==============================================================================
-- This file contains the complete, canonical schema script for self-hosting or
-- initializing a local or production database in a single execution.
--
-- RULE: Whenever a new migration is created or any change is made to the
-- database schema, this schema.sql file MUST be kept updated in sync.
-- ==============================================================================

-- 0. Required Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ==============================================================================
-- 1. Creators Table
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.creators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instagram_user_id TEXT UNIQUE NOT NULL,
  username TEXT NOT NULL,
  display_name TEXT,
  profile_picture_url TEXT,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_creators_username
  ON public.creators(username);

-- ==============================================================================
-- 2. Saved Reels & Posts Table
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.saved_reels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  instagram_media_id TEXT UNIQUE NOT NULL,
  shortcode TEXT NOT NULL,
  reel_url TEXT NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'reel' CHECK (media_type IN ('reel', 'post')),
  creator_id UUID NOT NULL REFERENCES public.creators(id) ON DELETE CASCADE,
  caption TEXT,
  thumbnail_url TEXT,
  taken_at TIMESTAMPTZ NOT NULL,            -- Publication date of the Reel/Post
  saved_at TIMESTAMPTZ,                     -- Exact save date (null for historical items)
  first_detected_at TIMESTAMPTZ NOT NULL,   -- First observed date
  effective_saved_at TIMESTAMPTZ GENERATED ALWAYS AS (COALESCE(saved_at, first_detected_at)) STORED,
  save_order_rank BIGINT NOT NULL,          -- Relative save order (1 = newest)
  watch_status TEXT NOT NULL DEFAULT 'unwatched' CHECK (watch_status IN ('unwatched', 'watched', 'watch_later')),
  duration_seconds NUMERIC,
  is_unavailable BOOLEAN DEFAULT false,
  reminder_interval_hours INTEGER DEFAULT 10,
  reminder_interval_seconds INTEGER DEFAULT 36000,
  reminders_sent_count INTEGER DEFAULT 0,
  last_reminded_at TIMESTAMPTZ,
  next_reminder_at TIMESTAMPTZ,
  awaiting_reminder_choice_until TIMESTAMPTZ DEFAULT NULL,
  reminder_delivery_status TEXT NOT NULL DEFAULT 'idle' CHECK (reminder_delivery_status IN ('idle', 'scheduled', 'due', 'dispatching', 'delivered', 'window_blocked', 'retry_scheduled', 'failed', 'ambiguous')),
  reminder_claim_token TEXT,
  reminder_claimed_at TIMESTAMPTZ,
  reminder_claim_expires_at TIMESTAMPTZ,
  reminder_attempt_count INTEGER NOT NULL DEFAULT 0,
  reminder_last_error_category TEXT,
  reminder_last_error TEXT,
  is_saved_on_instagram BOOLEAN NOT NULL DEFAULT true,
  telegram_chat_id TEXT,
  instagram_sender_id TEXT,
  is_staging_test BOOLEAN NOT NULL DEFAULT false,
  encrypted_note TEXT,
  schedule_revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT now() NOT NULL
);

-- Shortcode Uniqueness:
-- Multi-user partial unique index for per-sender shortcodes, plus unattributed index for admin/archive imports.
CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_reels_sender_shortcode_unique
  ON public.saved_reels (instagram_sender_id, shortcode)
  WHERE instagram_sender_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_reels_unattributed_shortcode_unique
  ON public.saved_reels (shortcode)
  WHERE instagram_sender_id IS NULL;

-- Fast B-tree index for shortcode-only lookups (batch scans, metadata reuse)
CREATE INDEX IF NOT EXISTS idx_saved_reels_shortcode
  ON public.saved_reels (shortcode);

-- Creator & Foreign Key Indexes
CREATE INDEX IF NOT EXISTS idx_reels_creator_id
  ON public.saved_reels(creator_id);

CREATE INDEX IF NOT EXISTS idx_reels_creator_watch
  ON public.saved_reels(creator_id, watch_status);

CREATE INDEX IF NOT EXISTS idx_saved_reels_creator_media_type
  ON public.saved_reels(creator_id, media_type);

-- Timeline & Sorting Indexes
CREATE INDEX IF NOT EXISTS idx_reels_first_detected_at
  ON public.saved_reels(first_detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_reels_saved_at
  ON public.saved_reels(saved_at DESC);

CREATE INDEX IF NOT EXISTS idx_reels_order_rank
  ON public.saved_reels(save_order_rank ASC);

CREATE INDEX IF NOT EXISTS idx_saved_reels_effective_saved_at_desc
  ON public.saved_reels(effective_saved_at DESC, save_order_rank ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_saved_reels_effective_saved_at_asc
  ON public.saved_reels(effective_saved_at ASC, save_order_rank DESC, id ASC);

-- Filter & Source Indexes
CREATE INDEX IF NOT EXISTS idx_reels_watch_status
  ON public.saved_reels(watch_status);

CREATE INDEX IF NOT EXISTS idx_saved_reels_media_type
  ON public.saved_reels(media_type);

CREATE INDEX IF NOT EXISTS idx_saved_reels_source_effective_desc
  ON public.saved_reels(is_saved_on_instagram, effective_saved_at DESC, save_order_rank ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_saved_reels_source_effective_asc
  ON public.saved_reels(is_saved_on_instagram, effective_saved_at ASC, save_order_rank DESC, id ASC);

CREATE INDEX IF NOT EXISTS idx_saved_reels_source_status_type
  ON public.saved_reels(is_saved_on_instagram, watch_status, media_type);

-- Reminders & Scheduling Indexes
CREATE INDEX IF NOT EXISTS idx_reels_reminder_due
  ON public.saved_reels(next_reminder_at)
  WHERE watch_status = 'watch_later';

CREATE INDEX IF NOT EXISTS idx_saved_reels_awaiting_choice
  ON public.saved_reels(awaiting_reminder_choice_until)
  WHERE awaiting_reminder_choice_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_saved_reels_due_reminders
  ON public.saved_reels(watch_status, next_reminder_at, reminder_delivery_status, reminder_claim_expires_at)
  WHERE watch_status = 'watch_later' AND next_reminder_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_saved_reels_staging_test
  ON public.saved_reels(is_staging_test, instagram_sender_id, watch_status, next_reminder_at)
  WHERE is_staging_test = true;

-- Multi-User & Channel Indexes
CREATE INDEX IF NOT EXISTS idx_reels_instagram_sender_id
  ON public.saved_reels(instagram_sender_id);

CREATE INDEX IF NOT EXISTS idx_saved_reels_sender_id_id
  ON public.saved_reels(instagram_sender_id, id);

CREATE INDEX IF NOT EXISTS idx_saved_reels_sender_watch_updated
  ON public.saved_reels(instagram_sender_id, watch_status, updated_at DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reels_telegram_chat_id
  ON public.saved_reels(telegram_chat_id);

-- PostgreSQL Full-Text Search GIN Index
CREATE INDEX IF NOT EXISTS idx_reels_caption_fts
  ON public.saved_reels
  USING GIN (to_tsvector('english', coalesce(caption, '')));

-- ==============================================================================
-- 3. Sender Preferences Table (Multi-User Timezones & Settings)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.sender_preferences (
  sender_id TEXT PRIMARY KEY,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_sender_preferences_sender_id
  ON public.sender_preferences(sender_id);

-- ==============================================================================
-- 3b. Durable Webhook Events Inbox
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key TEXT UNIQUE NOT NULL,
  object_type TEXT NOT NULL,
  sender_id TEXT,
  message_id TEXT,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'processed', 'failed', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at TIMESTAMPTZ,
  claim_expires_at TIMESTAMPTZ,
  claim_token TEXT,
  last_error TEXT,
  processed_at TIMESTAMPTZ,
  seq BIGSERIAL NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_pending
  ON public.webhook_events (status, next_attempt_at, claim_expires_at)
  WHERE status IN ('pending', 'failed', 'processing');

CREATE INDEX IF NOT EXISTS idx_webhook_events_sender_unresolved
  ON public.webhook_events (sender_id, created_at, seq)
  WHERE status IN ('pending', 'failed', 'processing');

CREATE INDEX IF NOT EXISTS idx_webhook_events_cleanup
  ON public.webhook_events (status, processed_at)
  WHERE status IN ('processed', 'dead_letter');

-- ==============================================================================
-- 3c. Durable Webhook Business-Operation Checkpoints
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

-- ==============================================================================
-- 3d. Durable Vault OTP State & Token Revocations
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.vault_otps (
  code_hash TEXT PRIMARY KEY,
  issuance_id UUID NOT NULL DEFAULT gen_random_uuid(),
  principal_key TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  sender_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  prev_code_hash TEXT,
  prev_issuance_id UUID,
  prev_role TEXT,
  prev_sender_id TEXT,
  prev_expires_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_otps_issuance_id
  ON public.vault_otps (issuance_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_otps_prev_code_hash
  ON public.vault_otps (prev_code_hash)
  WHERE prev_code_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vault_otps_expires_at
  ON public.vault_otps (expires_at);

CREATE TABLE IF NOT EXISTS public.vault_otp_history (
  issuance_id UUID PRIMARY KEY,
  seq BIGSERIAL NOT NULL,
  principal_key TEXT NOT NULL,
  code_hash TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  sender_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'rolled_back', 'consumed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vault_otp_history_principal_status_created
  ON public.vault_otp_history (principal_key, status, created_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS idx_vault_otp_history_expires_at
  ON public.vault_otp_history (expires_at);

CREATE TABLE IF NOT EXISTS public.sender_deletion_tombstones (
  sender_id TEXT PRIMARY KEY,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  generation BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS public.vault_token_revocations (
  sender_id TEXT PRIMARY KEY,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.vault_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vault_rate_limits_reset_at
  ON public.vault_rate_limits (reset_at);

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

CREATE TABLE IF NOT EXISTS public.vault_magic_tokens (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  sender_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vault_magic_tokens_expires_at
  ON public.vault_magic_tokens (expires_at);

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

CREATE TABLE IF NOT EXISTS public.vault_pins (
  principal_key TEXT PRIMARY KEY,
  pin_hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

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

-- ==============================================================================
-- 4. Helper Functions (Search, Atomic Claims, Single-Use OTP)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.search_reels(query_text TEXT)
RETURNS SETOF public.saved_reels AS $$
BEGIN
  RETURN QUERY
  SELECT r.*
  FROM public.saved_reels r
  JOIN public.creators c ON r.creator_id = c.id
  WHERE 
    to_tsvector('english', coalesce(r.caption, '')) @@ plainto_tsquery('english', query_text)
    OR c.username ILIKE '%' || query_text || '%'
    OR c.display_name ILIKE '%' || query_text || '%'
  ORDER BY r.save_order_rank ASC;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE FUNCTION public.claim_due_reminder(
  p_reel_id UUID,
  p_expected_next_reminder_at TIMESTAMPTZ,
  p_lease_seconds DOUBLE PRECISION DEFAULT 120,
  p_is_staging_test BOOLEAN DEFAULT false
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
    AND is_staging_test = COALESCE(p_is_staging_test, false)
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
    SELECT w.id
    FROM public.webhook_events w
    WHERE w.status IN ('pending', 'failed', 'processing')
      AND w.next_attempt_at <= now()
      AND (w.claim_expires_at IS NULL OR w.claim_expires_at <= now())
      AND (
        w.sender_id IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM public.webhook_events earlier
          WHERE earlier.sender_id = w.sender_id
            AND earlier.status IN ('pending', 'failed', 'processing')
            AND (earlier.created_at, earlier.seq) < (w.created_at, w.seq)
        )
      )
    ORDER BY w.created_at ASC, w.seq ASC
    LIMIT v_limit
    FOR UPDATE OF w SKIP LOCKED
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

CREATE OR REPLACE FUNCTION public.consume_vault_otp(p_code_hash TEXT)
RETURNS TABLE(role TEXT, sender_id TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted public.vault_otps%ROWTYPE;
BEGIN
  DELETE FROM public.vault_otps
  WHERE code_hash = p_code_hash
    AND expires_at > now()
  RETURNING * INTO v_deleted;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE public.vault_otp_history
  SET status = 'consumed'
  WHERE issuance_id = v_deleted.issuance_id;

  DELETE FROM public.vault_otp_history
  WHERE principal_key = v_deleted.principal_key
    AND status = 'superseded';

  RETURN QUERY SELECT v_deleted.role, v_deleted.sender_id;
END;
$$;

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
  PERFORM pg_advisory_xact_lock(hashtext('vault_otp:' || p_principal_key));

  DELETE FROM public.vault_otps WHERE principal_key = p_principal_key AND expires_at <= now();
  DELETE FROM public.vault_otp_history WHERE principal_key = p_principal_key AND expires_at <= now();

  SELECT EXISTS (
    SELECT 1 FROM public.vault_otps WHERE principal_key = p_principal_key FOR UPDATE
  ) INTO v_has_existing;

  IF NOT v_has_existing THEN
    PERFORM pg_advisory_xact_lock(hashtext('vault_otp_global_capacity'));
    DELETE FROM public.vault_otps
    WHERE code_hash IN (
      SELECT code_hash FROM public.vault_otps WHERE expires_at <= now() FOR UPDATE SKIP LOCKED
    );
    SELECT count(*)::INTEGER INTO v_active_count FROM public.vault_otps;
    IF v_active_count >= GREATEST(1, COALESCE(p_max_pending, 500)) THEN
      RAISE EXCEPTION 'OTP_CAPACITY_REACHED' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.vault_otps WHERE code_hash = p_code_hash
    UNION ALL
    SELECT 1 FROM public.vault_otp_history WHERE code_hash = p_code_hash
  ) THEN
    RAISE EXCEPTION 'OTP_HASH_COLLISION' USING ERRCODE = '23505';
  END IF;

  UPDATE public.vault_otp_history
  SET status = 'superseded'
  WHERE principal_key = p_principal_key
    AND status = 'active';

  INSERT INTO public.vault_otp_history (
    issuance_id, principal_key, code_hash, role, sender_id, expires_at, status, created_at
  )
  VALUES (
    v_issuance_id, p_principal_key, p_code_hash, p_role, p_sender_id, v_expires_at, 'active', now()
  );

  INSERT INTO public.vault_otps (
    code_hash, issuance_id, principal_key, role, sender_id, expires_at, created_at,
    prev_code_hash, prev_issuance_id, prev_role, prev_sender_id, prev_expires_at
  )
  VALUES (
    p_code_hash, v_issuance_id, p_principal_key, p_role, p_sender_id, v_expires_at, now(),
    NULL, NULL, NULL, NULL, NULL
  )
  ON CONFLICT (principal_key) DO UPDATE
  SET
    code_hash = EXCLUDED.code_hash,
    issuance_id = EXCLUDED.issuance_id,
    role = EXCLUDED.role,
    sender_id = EXCLUDED.sender_id,
    expires_at = EXCLUDED.expires_at,
    created_at = EXCLUDED.created_at,
    prev_code_hash = NULL,
    prev_issuance_id = NULL,
    prev_role = NULL,
    prev_sender_id = NULL,
    prev_expires_at = NULL;

  RETURN v_issuance_id;
END;
$$;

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
  v_active_row public.vault_otps%ROWTYPE;
  v_prior public.vault_otp_history%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('vault_otp:' || p_principal_key));

  -- Lock active vault_otps row BEFORE modifying vault_otp_history to match consume_vault_otp lock order
  SELECT *
  INTO v_active_row
  FROM public.vault_otps
  WHERE principal_key = p_principal_key
    AND issuance_id = p_issuance_id
  FOR UPDATE;

  IF NOT FOUND THEN
    UPDATE public.vault_otp_history
    SET status = 'rolled_back'
    WHERE issuance_id = p_issuance_id
      AND principal_key = p_principal_key
      AND status = 'superseded';
    RETURN 'superseded';
  END IF;

  UPDATE public.vault_otp_history
  SET status = 'rolled_back'
  WHERE issuance_id = p_issuance_id
    AND principal_key = p_principal_key
    AND status IN ('active', 'superseded');

  SELECT *
  INTO v_prior
  FROM public.vault_otp_history
  WHERE principal_key = p_principal_key
    AND status = 'superseded'
    AND expires_at > now()
  ORDER BY created_at DESC, seq DESC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    UPDATE public.vault_otp_history
    SET status = 'active'
    WHERE issuance_id = v_prior.issuance_id;

    UPDATE public.vault_otps
    SET
      code_hash = v_prior.code_hash,
      issuance_id = v_prior.issuance_id,
      role = v_prior.role,
      sender_id = v_prior.sender_id,
      expires_at = v_prior.expires_at,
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

CREATE OR REPLACE FUNCTION public.record_sender_deletion_tombstone(
  p_sender_id TEXT
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_generation BIGINT;
  v_cutoff TIMESTAMPTZ;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || p_sender_id));
  v_cutoff := clock_timestamp();

  INSERT INTO public.sender_deletion_tombstones (sender_id, deleted_at, generation)
  VALUES (p_sender_id, v_cutoff, 1)
  ON CONFLICT (sender_id) DO UPDATE
  SET
    deleted_at = GREATEST(public.sender_deletion_tombstones.deleted_at, v_cutoff),
    generation = public.sender_deletion_tombstones.generation + 1
  RETURNING generation INTO v_generation;

  RETURN v_generation;
END;
$$;

CREATE OR REPLACE FUNCTION public.begin_webhook_operation(
  p_op_id TEXT,
  p_sender_id TEXT,
  p_event_created_at TIMESTAMPTZ DEFAULT now()
)
RETURNS TABLE(allowed BOOLEAN, already_mutated BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted_at TIMESTAMPTZ;
  v_existing public.webhook_operation_checkpoints%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || p_sender_id));

  SELECT deleted_at INTO v_deleted_at
  FROM public.sender_deletion_tombstones
  WHERE sender_id = p_sender_id;

  IF FOUND AND v_deleted_at >= COALESCE(p_event_created_at, now()) THEN
    RETURN QUERY SELECT false, false;
    RETURN;
  END IF;

  SELECT * INTO v_existing
  FROM public.webhook_operation_checkpoints
  WHERE op_id = p_op_id
  FOR UPDATE;

  IF FOUND THEN
    RETURN QUERY SELECT true, COALESCE(v_existing.state_mutated, false);
    RETURN;
  END IF;

  INSERT INTO public.webhook_operation_checkpoints (op_id, sender_id, state_mutated, updated_at)
  VALUES (p_op_id, p_sender_id, false, now())
  ON CONFLICT (op_id) DO NOTHING;

  RETURN QUERY SELECT true, false;
END;
$$;

CREATE OR REPLACE FUNCTION public.commit_webhook_operation_checkpoint(
  p_op_id TEXT,
  p_sender_id TEXT,
  p_state_mutated BOOLEAN DEFAULT NULL,
  p_pending_replies JSONB DEFAULT NULL,
  p_reply_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_event_created_at TIMESTAMPTZ DEFAULT now()
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted_at TIMESTAMPTZ;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || p_sender_id));

  SELECT deleted_at INTO v_deleted_at
  FROM public.sender_deletion_tombstones
  WHERE sender_id = p_sender_id;

  IF FOUND AND v_deleted_at >= COALESCE(p_event_created_at, now()) THEN
    RETURN false;
  END IF;

  INSERT INTO public.webhook_operation_checkpoints (
    op_id,
    sender_id,
    state_mutated,
    mutation_committed_at,
    pending_replies,
    reply_expires_at,
    updated_at
  )
  VALUES (
    p_op_id,
    p_sender_id,
    COALESCE(p_state_mutated, false),
    CASE WHEN COALESCE(p_state_mutated, false) THEN now() ELSE NULL END,
    p_pending_replies,
    p_reply_expires_at,
    now()
  )
  ON CONFLICT (op_id) DO UPDATE
  SET
    state_mutated = CASE
      WHEN p_state_mutated IS TRUE THEN true
      ELSE public.webhook_operation_checkpoints.state_mutated
    END,
    mutation_committed_at = CASE
      WHEN p_state_mutated IS TRUE THEN COALESCE(public.webhook_operation_checkpoints.mutation_committed_at, now())
      ELSE public.webhook_operation_checkpoints.mutation_committed_at
    END,
    pending_replies = CASE
      WHEN p_pending_replies IS NOT NULL THEN p_pending_replies
      ELSE public.webhook_operation_checkpoints.pending_replies
    END,
    reply_expires_at = CASE
      WHEN p_reply_expires_at IS NOT NULL THEN p_reply_expires_at
      ELSE public.webhook_operation_checkpoints.reply_expires_at
    END,
    updated_at = now();

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.release_reminder_claim(
  p_id UUID,
  p_claim_token TEXT,
  p_status TEXT DEFAULT 'scheduled',
  p_decrement_attempt BOOLEAN DEFAULT false
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated INTEGER := 0;
BEGIN
  UPDATE public.saved_reels
  SET
    reminder_delivery_status = COALESCE(p_status, 'scheduled'),
    reminder_claim_token = NULL,
    reminder_claimed_at = NULL,
    reminder_claim_expires_at = NULL,
    reminder_attempt_count = CASE
      WHEN COALESCE(p_decrement_attempt, false) THEN GREATEST(0, COALESCE(reminder_attempt_count, 0) - 1)
      ELSE reminder_attempt_count
    END,
    updated_at = now()
  WHERE id = p_id
    AND reminder_claim_token = p_claim_token;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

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

CREATE OR REPLACE FUNCTION public.save_sender_notification_token(
  p_sender_id TEXT,
  p_token TEXT,
  p_token_type TEXT DEFAULT 'notification_messages',
  p_payload TEXT DEFAULT NULL,
  p_frequency TEXT DEFAULT NULL,
  p_status TEXT DEFAULT 'ACTIVE',
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_event_created_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS SETOF public.sender_notification_tokens
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tombstone_at TIMESTAMPTZ;
  v_effective_event_at TIMESTAMPTZ := COALESCE(p_event_created_at, clock_timestamp());
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || p_sender_id));

  SELECT deleted_at
  INTO v_tombstone_at
  FROM public.sender_deletion_tombstones
  WHERE sender_id = p_sender_id;

  IF v_tombstone_at IS NOT NULL AND v_tombstone_at >= v_effective_event_at THEN
    RETURN;
  END IF;

  RETURN QUERY
  INSERT INTO public.sender_notification_tokens (
    instagram_sender_id,
    token,
    token_type,
    payload,
    frequency,
    status,
    expires_at,
    updated_at
  )
  VALUES (
    p_sender_id,
    p_token,
    COALESCE(NULLIF(p_token_type, ''), 'notification_messages'),
    p_payload,
    p_frequency,
    COALESCE(NULLIF(p_status, ''), 'ACTIVE'),
    p_expires_at,
    now()
  )
  ON CONFLICT (instagram_sender_id, token) DO UPDATE
  SET
    token_type = EXCLUDED.token_type,
    payload = EXCLUDED.payload,
    frequency = EXCLUDED.frequency,
    status = CASE
      WHEN public.sender_notification_tokens.status = 'USED'
        AND public.sender_notification_tokens.token_type = 'one_time_notif'
      THEN 'USED'
      ELSE EXCLUDED.status
    END,
    expires_at = EXCLUDED.expires_at,
    updated_at = now()
  RETURNING *;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_vault_pin_atomic(
  p_principal_key TEXT,
  p_pin_hash TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sender_id TEXT;
BEGIN
  IF p_principal_key LIKE 'user:%' THEN
    v_sender_id := substring(p_principal_key FROM 6);
    PERFORM pg_advisory_xact_lock(hashtext('webhook_op:' || v_sender_id));
    IF EXISTS (
      SELECT 1 FROM public.sender_deletion_tombstones WHERE sender_id = v_sender_id
    ) THEN
      RETURN 'DELETED';
    END IF;
  END IF;

  INSERT INTO public.vault_pins (principal_key, pin_hash, updated_at)
  VALUES (p_principal_key, p_pin_hash, now())
  ON CONFLICT (principal_key) DO NOTHING;

  IF FOUND THEN
    RETURN 'OK';
  END IF;
  RETURN 'CONFLICT';
END;
$$;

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

CREATE OR REPLACE FUNCTION public.enqueue_webhook_events_batch(
  p_events JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sender TEXT;
  v_item JSONB;
  v_row public.webhook_events%ROWTYPE;
  v_inserted BOOLEAN;
  v_results JSONB := '[]'::jsonb;
  v_now TIMESTAMPTZ;
  v_clean_key TEXT;
BEGIN
  IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
    RETURN '[]'::jsonb;
  END IF;

  -- Serialize concurrent multi-envelope ingestion per sender in sorted order to prevent deadlocks
  FOR v_sender IN
    SELECT DISTINCT NULLIF(btrim(elem->>'sender_id'), '') AS sid
    FROM jsonb_array_elements(p_events) AS elem
    WHERE NULLIF(btrim(elem->>'sender_id'), '') IS NOT NULL
    ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('webhook_enqueue:' || v_sender));
  END LOOP;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_events)
  LOOP
    v_clean_key := btrim(COALESCE(v_item->>'event_key', ''));
    IF v_clean_key = '' THEN
      RAISE EXCEPTION 'Webhook event_key must be non-empty';
    END IF;
    v_now := clock_timestamp();
    v_inserted := false;

    INSERT INTO public.webhook_events (
      event_key,
      object_type,
      sender_id,
      message_id,
      payload,
      status,
      attempts,
      next_attempt_at,
      created_at,
      updated_at
    )
    VALUES (
      v_clean_key,
      COALESCE(NULLIF(btrim(v_item->>'object_type'), ''), 'instagram'),
      NULLIF(btrim(COALESCE(v_item->>'sender_id', '')), ''),
      NULLIF(btrim(COALESCE(v_item->>'message_id', '')), ''),
      COALESCE(v_item->'payload', '{}'::jsonb),
      'pending',
      0,
      v_now,
      v_now,
      v_now
    )
    ON CONFLICT (event_key) DO NOTHING
    RETURNING * INTO v_row;

    IF FOUND THEN
      v_inserted := true;
    ELSE
      SELECT * INTO v_row
      FROM public.webhook_events
      WHERE event_key = v_clean_key;
    END IF;

    v_results := v_results || jsonb_build_array(
      jsonb_build_object(
        'inserted', v_inserted,
        'record', to_jsonb(v_row)
      )
    );
  END LOOP;

  RETURN v_results;
END;
$$;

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

-- ==============================================================================
-- 5. Row Level Security (RLS) & Access Permissions
-- ==============================================================================
-- Reeler authenticates requests at the Express API layer and accesses the database
-- via Supabase service_role key (which bypasses RLS). Direct anonymous and
-- authenticated client-side PostgREST access is strictly revoked.

ALTER TABLE public.creators ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saved_reels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sender_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_operation_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_otps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_otp_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sender_deletion_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_token_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_rate_limit_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_magic_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.calendar_export_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.calendar_export_tokens FROM PUBLIC;
ALTER TABLE public.vault_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sender_notification_tokens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_sender_deletion_tombstone(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enqueue_webhook_events_batch(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_vault_magic_token(TEXT) FROM PUBLIC;

-- Conditionally revoke direct table and function access from Supabase client roles if present,
-- allowing schema.sql to execute cleanly on both vanilla PostgreSQL and Supabase environments.
DO $$
DECLARE
  v_webhook_seq TEXT := pg_get_serial_sequence('public.webhook_events', 'seq');
  v_otp_hist_seq TEXT := pg_get_serial_sequence('public.vault_otp_history', 'seq');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.creators FROM anon;
    REVOKE ALL ON public.saved_reels FROM anon;
    REVOKE ALL ON public.sender_preferences FROM anon;
    REVOKE ALL ON public.webhook_events FROM anon;
    REVOKE ALL ON public.webhook_operation_checkpoints FROM anon;
    REVOKE ALL ON public.vault_otps FROM anon;
    REVOKE ALL ON public.vault_otp_history FROM anon;
    REVOKE ALL ON public.sender_deletion_tombstones FROM anon;
    REVOKE ALL ON public.vault_token_revocations FROM anon;
    REVOKE ALL ON public.vault_rate_limits FROM anon;
    REVOKE ALL ON public.vault_rate_limit_attempts FROM anon;
    REVOKE ALL ON public.vault_magic_tokens FROM anon;
    REVOKE ALL ON public.calendar_export_tokens FROM anon;
    REVOKE ALL ON public.vault_pins FROM anon;
    REVOKE ALL ON public.sender_notification_tokens FROM anon;
    REVOKE ALL ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.consume_vault_magic_token(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) FROM anon;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM anon;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM anon;
    REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM anon;
    REVOKE ALL ON FUNCTION public.record_sender_deletion_tombstone(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) FROM anon;
    REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM anon;
    REVOKE ALL ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) FROM anon;
    REVOKE ALL ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.save_sender_notification_token(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.set_vault_pin_atomic(TEXT, TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.enqueue_webhook_events_batch(JSONB) FROM anon;
    IF v_webhook_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon', v_webhook_seq);
    END IF;
    IF v_otp_hist_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon', v_otp_hist_seq);
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.creators FROM authenticated;
    REVOKE ALL ON public.saved_reels FROM authenticated;
    REVOKE ALL ON public.sender_preferences FROM authenticated;
    REVOKE ALL ON public.webhook_events FROM authenticated;
    REVOKE ALL ON public.webhook_operation_checkpoints FROM authenticated;
    REVOKE ALL ON public.vault_otps FROM authenticated;
    REVOKE ALL ON public.vault_otp_history FROM authenticated;
    REVOKE ALL ON public.sender_deletion_tombstones FROM authenticated;
    REVOKE ALL ON public.vault_token_revocations FROM authenticated;
    REVOKE ALL ON public.vault_rate_limits FROM authenticated;
    REVOKE ALL ON public.vault_rate_limit_attempts FROM authenticated;
    REVOKE ALL ON public.vault_magic_tokens FROM authenticated;
    REVOKE ALL ON public.calendar_export_tokens FROM authenticated;
    REVOKE ALL ON public.vault_pins FROM authenticated;
    REVOKE ALL ON public.sender_notification_tokens FROM authenticated;
    REVOKE ALL ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.consume_vault_magic_token(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM authenticated;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM authenticated;
    REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM authenticated;
    REVOKE ALL ON FUNCTION public.record_sender_deletion_tombstone(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) FROM authenticated;
    REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM authenticated;
    REVOKE ALL ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) FROM authenticated;
    REVOKE ALL ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.save_sender_notification_token(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.set_vault_pin_atomic(TEXT, TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.enqueue_webhook_events_batch(JSONB) FROM authenticated;
    IF v_webhook_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM authenticated', v_webhook_seq);
    END IF;
    IF v_otp_hist_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM authenticated', v_otp_hist_seq);
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_events TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_operation_checkpoints TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_otps TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_otp_history TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.sender_deletion_tombstones TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_token_revocations TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_rate_limits TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_rate_limit_attempts TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_magic_tokens TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.calendar_export_tokens TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_pins TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.sender_notification_tokens TO service_role;
    GRANT EXECUTE ON FUNCTION public.issue_vault_magic_token(TEXT, TEXT, TEXT, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.consume_vault_magic_token(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.search_reels(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) TO service_role;
    GRANT EXECUTE ON FUNCTION public.consume_vault_otp(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rollback_vault_otp(TEXT, UUID) TO service_role;
    GRANT EXECUTE ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.release_rate_limit_attempt(UUID) TO service_role;
    GRANT EXECUTE ON FUNCTION public.record_sender_deletion_tombstone(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) TO service_role;
    GRANT EXECUTE ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT, BOOLEAN) TO service_role;
    GRANT EXECUTE ON FUNCTION public.replace_calendar_export_token(TEXT, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ, BOOLEAN) TO service_role;
    GRANT EXECUTE ON FUNCTION public.revoke_calendar_export_tokens_if_schedule_matches(UUID, TEXT, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.save_sender_notification_token(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.set_vault_pin_atomic(TEXT, TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.enqueue_webhook_events_batch(JSONB) TO service_role;
    IF v_webhook_seq IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO service_role', v_webhook_seq);
    END IF;
    IF v_otp_hist_seq IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO service_role', v_otp_hist_seq);
    END IF;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.save_sender_notification_token(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_vault_pin_atomic(TEXT, TEXT) FROM PUBLIC;
