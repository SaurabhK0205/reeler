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
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_pending
  ON public.webhook_events (status, next_attempt_at, claim_expires_at)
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

  DELETE FROM public.vault_otps WHERE expires_at <= now();

  SELECT EXISTS (
    SELECT 1 FROM public.vault_otps WHERE principal_key = p_principal_key
  ) INTO v_has_existing;

  IF NOT v_has_existing THEN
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
ALTER TABLE public.vault_token_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_rate_limit_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM PUBLIC;

-- Conditionally revoke direct table and function access from Supabase client roles if present,
-- allowing schema.sql to execute cleanly on both vanilla PostgreSQL and Supabase environments.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.creators FROM anon;
    REVOKE ALL ON public.saved_reels FROM anon;
    REVOKE ALL ON public.sender_preferences FROM anon;
    REVOKE ALL ON public.webhook_events FROM anon;
    REVOKE ALL ON public.webhook_operation_checkpoints FROM anon;
    REVOKE ALL ON public.vault_otps FROM anon;
    REVOKE ALL ON public.vault_token_revocations FROM anon;
    REVOKE ALL ON public.vault_rate_limits FROM anon;
    REVOKE ALL ON public.vault_rate_limit_attempts FROM anon;
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM anon;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM anon;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM anon;
    REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.creators FROM authenticated;
    REVOKE ALL ON public.saved_reels FROM authenticated;
    REVOKE ALL ON public.sender_preferences FROM authenticated;
    REVOKE ALL ON public.webhook_events FROM authenticated;
    REVOKE ALL ON public.webhook_operation_checkpoints FROM authenticated;
    REVOKE ALL ON public.vault_otps FROM authenticated;
    REVOKE ALL ON public.vault_token_revocations FROM authenticated;
    REVOKE ALL ON public.vault_rate_limits FROM authenticated;
    REVOKE ALL ON public.vault_rate_limit_attempts FROM authenticated;
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM authenticated;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.rollback_vault_otp(TEXT, UUID) FROM authenticated;
    REVOKE ALL ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.release_rate_limit_attempt(UUID) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_events TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_operation_checkpoints TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_otps TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_token_revocations TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_rate_limits TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_rate_limit_attempts TO service_role;
    GRANT EXECUTE ON FUNCTION public.search_reels(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) TO service_role;
    GRANT EXECUTE ON FUNCTION public.consume_vault_otp(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.issue_vault_otp(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.rollback_vault_otp(TEXT, UUID) TO service_role;
    GRANT EXECUTE ON FUNCTION public.revoke_vault_tokens_for_sender(TEXT, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.reserve_rate_limit_attempt(TEXT, INTEGER, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.release_rate_limit_attempt(UUID) TO service_role;
  END IF;
END $$;
