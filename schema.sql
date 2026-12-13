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
  principal_key TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  sender_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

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

REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM PUBLIC;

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
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM anon;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM anon;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM anon;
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
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) FROM authenticated;
    REVOKE ALL ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) FROM authenticated;
    REVOKE ALL ON FUNCTION public.consume_vault_otp(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_events TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_operation_checkpoints TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_otps TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_token_revocations TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_rate_limits TO service_role;
    GRANT EXECUTE ON FUNCTION public.search_reels(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION) TO service_role;
    GRANT EXECUTE ON FUNCTION public.claim_pending_webhook_events(INTEGER, DOUBLE PRECISION) TO service_role;
    GRANT EXECUTE ON FUNCTION public.consume_vault_otp(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.record_rate_limit_attempt(TEXT, INTEGER) TO service_role;
  END IF;
END $$;
