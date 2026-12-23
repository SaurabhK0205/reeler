-- Migration 020: Multi-Issuance OTP History & Durable Sender Deletion Tombstones

-- ==============================================================================
-- 1. Durable Sender Deletion Tombstones (Post-Deletion Write Guard)
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.sender_deletion_tombstones (
  sender_id TEXT PRIMARY KEY,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  generation BIGINT NOT NULL DEFAULT 1
);

ALTER TABLE public.sender_deletion_tombstones ENABLE ROW LEVEL SECURITY;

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

REVOKE ALL ON FUNCTION public.record_sender_deletion_tombstone(TEXT) FROM PUBLIC;

-- ==============================================================================
-- 1b. Per-Sender Webhook Ordering & Atomic Tombstone-Guarded Checkpoints
-- ==============================================================================
ALTER TABLE public.webhook_events
  ADD COLUMN IF NOT EXISTS seq BIGSERIAL;

CREATE INDEX IF NOT EXISTS idx_webhook_events_sender_unresolved
  ON public.webhook_events (sender_id, created_at, seq)
  WHERE status IN ('pending', 'failed', 'processing');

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

REVOKE ALL ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) FROM PUBLIC;

-- ==============================================================================
-- 2. Multi-Issuance OTP History (Prevents Losing Valid Prior OTPs on Overlapping Failures)
-- ==============================================================================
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

ALTER TABLE public.vault_otp_history
  ADD COLUMN IF NOT EXISTS seq BIGSERIAL NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vault_otp_history_principal_status_created
  ON public.vault_otp_history (principal_key, status, created_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS idx_vault_otp_history_expires_at
  ON public.vault_otp_history (expires_at);

ALTER TABLE public.vault_otp_history ENABLE ROW LEVEL SECURITY;

-- Seed any existing active vault_otps and eligible prev_* snapshots into vault_otp_history on upgrade
INSERT INTO public.vault_otp_history (issuance_id, principal_key, code_hash, role, sender_id, expires_at, status, created_at)
SELECT issuance_id, principal_key, code_hash, role, sender_id, expires_at, 'active', created_at
FROM public.vault_otps
ON CONFLICT (issuance_id) DO NOTHING;

INSERT INTO public.vault_otp_history (issuance_id, principal_key, code_hash, role, sender_id, expires_at, status, created_at)
SELECT
  prev_issuance_id,
  principal_key,
  prev_code_hash,
  prev_role,
  prev_sender_id,
  prev_expires_at,
  'superseded',
  created_at - interval '1 microsecond'
FROM public.vault_otps
WHERE prev_issuance_id IS NOT NULL
  AND prev_code_hash IS NOT NULL
  AND prev_role IS NOT NULL
  AND prev_expires_at IS NOT NULL
  AND prev_expires_at > now()
ON CONFLICT DO NOTHING;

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

  -- Mark consumed and purge any superseded history for this principal so consumed codes can never be restored
  UPDATE public.vault_otp_history
  SET status = 'consumed'
  WHERE issuance_id = v_deleted.issuance_id;

  DELETE FROM public.vault_otp_history
  WHERE principal_key = v_deleted.principal_key
    AND status = 'superseded';

  RETURN QUERY SELECT v_deleted.role, v_deleted.sender_id;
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

REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT) FROM PUBLIC;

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

REVOKE ALL ON FUNCTION public.enqueue_webhook_events_batch(JSONB) FROM PUBLIC;

-- ==============================================================================
-- 3. Role Grants & Revocations
-- ==============================================================================
DO $$
DECLARE
  v_webhook_seq TEXT := pg_get_serial_sequence('public.webhook_events', 'seq');
  v_otp_hist_seq TEXT := pg_get_serial_sequence('public.vault_otp_history', 'seq');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.sender_deletion_tombstones FROM anon;
    REVOKE ALL ON public.vault_otp_history FROM anon;
    REVOKE ALL ON FUNCTION public.record_sender_deletion_tombstone(TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) FROM anon;
    REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.enqueue_webhook_events_batch(JSONB) FROM anon;
    IF v_webhook_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon', v_webhook_seq);
    END IF;
    IF v_otp_hist_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon', v_otp_hist_seq);
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.sender_deletion_tombstones FROM authenticated;
    REVOKE ALL ON public.vault_otp_history FROM authenticated;
    REVOKE ALL ON FUNCTION public.record_sender_deletion_tombstone(TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) FROM authenticated;
    REVOKE ALL ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.enqueue_webhook_events_batch(JSONB) FROM authenticated;
    IF v_webhook_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM authenticated', v_webhook_seq);
    END IF;
    IF v_otp_hist_seq IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM authenticated', v_otp_hist_seq);
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.sender_deletion_tombstones TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.vault_otp_history TO service_role;
    GRANT EXECUTE ON FUNCTION public.record_sender_deletion_tombstone(TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.begin_webhook_operation(TEXT, TEXT, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.commit_webhook_operation_checkpoint(TEXT, TEXT, BOOLEAN, JSONB, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.release_reminder_claim(UUID, TEXT, TEXT, BOOLEAN) TO service_role;
    GRANT EXECUTE ON FUNCTION public.delete_sender_data_atomic(TEXT, UUID, TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.enqueue_webhook_events_batch(JSONB) TO service_role;
    IF v_webhook_seq IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO service_role', v_webhook_seq);
    END IF;
    IF v_otp_hist_seq IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO service_role', v_otp_hist_seq);
    END IF;
  END IF;
END $$;
