-- ==============================================================================
-- Migration 028: Explicit Staging Test Isolation Marker & Guarded Claim RPC
-- ==============================================================================
-- Adds `is_staging_test` (default false) to `saved_reels` so production Cron
-- and ordinary workflows always exclude staging-test rows, while the Cloudflare
-- staging Worker exclusively targets `is_staging_test = true` rows owned by
-- the authorized staging test sender.
-- ==============================================================================

ALTER TABLE public.saved_reels
  ADD COLUMN IF NOT EXISTS is_staging_test BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_saved_reels_staging_test
  ON public.saved_reels(is_staging_test, instagram_sender_id, watch_status, next_reminder_at)
  WHERE is_staging_test = true;

DROP FUNCTION IF EXISTS public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION);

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

REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.claim_due_reminder(UUID, TIMESTAMPTZ, DOUBLE PRECISION, BOOLEAN) TO service_role;
  END IF;
END $$;
