-- Migration 017: Persistent Reminder Claims, Delivery Statuses & Durable Webhook Inbox

-- ==============================================================================
-- 1. saved_reels: persistent reminder claim lease & delivery lifecycle fields
-- ==============================================================================
ALTER TABLE public.saved_reels
  ADD COLUMN IF NOT EXISTS reminder_delivery_status TEXT NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS reminder_claim_token TEXT,
  ADD COLUMN IF NOT EXISTS reminder_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reminder_claim_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reminder_attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reminder_last_error_category TEXT,
  ADD COLUMN IF NOT EXISTS reminder_last_error TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'saved_reels_reminder_delivery_status_check'
  ) THEN
    ALTER TABLE public.saved_reels
      ADD CONSTRAINT saved_reels_reminder_delivery_status_check
      CHECK (
        reminder_delivery_status IN (
          'idle',
          'scheduled',
          'due',
          'dispatching',
          'delivered',
          'window_blocked',
          'retry_scheduled',
          'failed',
          'ambiguous'
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_saved_reels_due_reminders
  ON public.saved_reels (watch_status, next_reminder_at, reminder_delivery_status, reminder_claim_expires_at)
  WHERE watch_status = 'watch_later' AND next_reminder_at IS NOT NULL;

-- ==============================================================================
-- 2. webhook_events: durable Meta webhook inbox for persist-before-200 ingestion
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

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.webhook_events FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.webhook_events FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.webhook_events TO service_role;
  END IF;
END $$;
