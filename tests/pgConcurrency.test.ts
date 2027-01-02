import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execFileAsync = promisify(execFile);
const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim();
const REQUIRE_PG_TESTS = process.env.REQUIRE_PG_TESTS === 'true';

async function runPsql(sql: string): Promise<string> {
  if (!TEST_DB_URL) {
    throw new Error('TEST_DATABASE_URL is not configured');
  }
  const { stdout } = await execFileAsync(
    'psql',
    [TEST_DB_URL, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { maxBuffer: 1024 * 1024 },
  );
  return stdout.trim();
}

class PsqlSession {
  private proc: ReturnType<typeof spawn>;
  private buffer = '';
  private stderrBuf = '';
  private seq = 0;
  private waiters: Array<{
    marker: string;
    resolve: (out: string) => void;
    reject: (err: Error) => void;
  }> = [];
  private closed = false;

  constructor(dbUrl: string) {
    this.proc = spawn('psql', [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      this.flushWaiters();
    });
    this.proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrBuf += chunk.toString('utf8');
    });
    this.proc.on('exit', (code) => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) {
        w.reject(new Error(`psql session exited (${code}): ${this.stderrBuf}`));
      }
    });
  }

  private flushWaiters(): void {
    while (this.waiters.length > 0) {
      const head = this.waiters[0];
      const idx = this.buffer.indexOf(head.marker);
      if (idx === -1) break;
      const out = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + head.marker.length).replace(/^\r?\n/, '');
      this.waiters.shift();
      head.resolve(out);
    }
  }

  async exec(sql: string): Promise<string> {
    if (this.closed) throw new Error(`psql session already closed: ${this.stderrBuf}`);
    const marker = `__PSQL_DONE_${++this.seq}__`;
    return new Promise<string>((resolve, reject) => {
      this.waiters.push({ marker, resolve, reject });
      this.proc.stdin?.write(`${sql}\nSELECT '${marker}';\n`);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.proc.stdin?.end();
    await new Promise<void>((resolve) => this.proc.once('close', () => resolve()));
  }
}

async function waitForQueryLockWaiter(pattern: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cnt = Number(
      await runPsql(
        `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%${pattern}%' AND pid <> pg_backend_pid();`,
      ),
    );
    if (cnt > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for PostgreSQL lock waiter matching "${pattern}"`);
}

test('PostgreSQL Concurrency & Durability Integration Suite (requires TEST_DATABASE_URL)', async (t) => {
  if (!TEST_DB_URL) {
    if (REQUIRE_PG_TESTS) {
      throw new Error('REQUIRE_PG_TESTS=true but TEST_DATABASE_URL is not configured');
    }
    t.skip(
      'Set TEST_DATABASE_URL to an isolated test PostgreSQL database to run real PG concurrency tests',
    );
    return;
  }

  // Provision full schema cleanly in an isolated test database and verify migrations 019 & 020 apply idempotently
  await execFileAsync('psql', [
    TEST_DB_URL,
    '-X',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '-f',
    'schema.sql',
  ]);
  await execFileAsync('psql', [
    TEST_DB_URL,
    '-X',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '-f',
    'supabase/migrations/019_atomic_otp_revocation_rate_limit.sql',
  ]);
  await execFileAsync('psql', [
    TEST_DB_URL,
    '-X',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '-f',
    'supabase/migrations/020_otp_history_and_deletion_tombstones.sql',
  ]);
  await execFileAsync('psql', [
    TEST_DB_URL,
    '-X',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '-f',
    'supabase/migrations/024_admin_delete_unattributed_reels.sql',
  ]);

  const tag = `pgtest_${Date.now()}`;
  const creatorId = await runPsql(`
    INSERT INTO public.creators (instagram_user_id, username)
    VALUES ('ig_${tag}', 'user_${tag}')
    RETURNING id;
  `);

  try {
    // 1. Concurrent reminder claim race across two separate PostgreSQL connections
    const reelId = await runPsql(`
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status,
        instagram_sender_id, next_reminder_at, reminder_delivery_status
      ) VALUES (
        'dm_${tag}', 'SC_${tag}', 'https://www.instagram.com/reel/SC_${tag}/', 'reel', '${creatorId}',
        now(), now(), 1, 'watch_later', 'sender_${tag}', now() - interval '10 seconds', 'scheduled'
      )
      RETURNING id;
    `);
    const dueIso = await runPsql(
      `SELECT next_reminder_at::TEXT FROM public.saved_reels WHERE id = '${reelId}';`,
    );

    const [claimA, claimB] = await Promise.all([
      runPsql(
        `SELECT reminder_claim_token FROM public.claim_due_reminder('${reelId}'::uuid, '${dueIso}'::timestamptz, 120);`,
      ),
      runPsql(
        `SELECT reminder_claim_token FROM public.claim_due_reminder('${reelId}'::uuid, '${dueIso}'::timestamptz, 120);`,
      ),
    ]);
    const winners = [claimA, claimB].filter((r) => r.length > 0);
    assert.strictEqual(
      winners.length,
      1,
      'Exactly one concurrent PostgreSQL worker must acquire claim_due_reminder',
    );

    const attemptsAfterClaim = Number(
      await runPsql(
        `SELECT reminder_attempt_count FROM public.saved_reels WHERE id = '${reelId}';`,
      ),
    );
    assert.strictEqual(attemptsAfterClaim, 1, 'Attempt count must increment atomically once');

    // 2. Expired claim lease recovery
    await runPsql(`
      UPDATE public.saved_reels
      SET reminder_claim_expires_at = now() - interval '5 seconds'
      WHERE id = '${reelId}';
    `);
    const reclaimedToken = await runPsql(
      `SELECT reminder_claim_token FROM public.claim_due_reminder('${reelId}'::uuid, '${dueIso}'::timestamptz, 120);`,
    );
    assert.ok(
      reclaimedToken.length > 0 && reclaimedToken !== winners[0],
      'Expired lease must be reclaimable',
    );
    const attemptsAfterReclaim = Number(
      await runPsql(
        `SELECT reminder_attempt_count FROM public.saved_reels WHERE id = '${reelId}';`,
      ),
    );
    assert.strictEqual(attemptsAfterReclaim, 2);

    // 3. Concurrent webhook inbox claim race (FOR UPDATE SKIP LOCKED)
    const evtId = await runPsql(`
      INSERT INTO public.webhook_events (event_key, object_type, sender_id, payload)
      VALUES ('mid:${tag}', 'instagram', 'sender_${tag}', '{"object":"instagram","entry":[]}'::jsonb)
      RETURNING id;
    `);
    const [whA, whB] = await Promise.all([
      runPsql(`SELECT claim_token FROM public.claim_pending_webhook_events(1, 120);`),
      runPsql(`SELECT claim_token FROM public.claim_pending_webhook_events(1, 120);`),
    ]);
    const whWinners = [whA, whB].filter((r) => r.length > 0);
    assert.strictEqual(
      whWinners.length,
      1,
      'Exactly one worker must claim a pending webhook event',
    );
    const whAttempts = Number(
      await runPsql(`SELECT attempts FROM public.webhook_events WHERE id = '${evtId}';`),
    );
    assert.strictEqual(whAttempts, 1);

    // 4. Atomic single-use OTP consumption across concurrent callers
    await runPsql(`
      INSERT INTO public.vault_otps (code_hash, principal_key, role, sender_id, expires_at)
      VALUES ('hash_${tag}', 'user:sender_${tag}', 'user', 'sender_${tag}', now() + interval '5 minutes');
    `);
    const [otpA, otpB] = await Promise.all([
      runPsql(`SELECT sender_id FROM public.consume_vault_otp('hash_${tag}');`),
      runPsql(`SELECT sender_id FROM public.consume_vault_otp('hash_${tag}');`),
    ]);
    const otpWinners = [otpA, otpB].filter((r) => r.length > 0);
    assert.strictEqual(
      otpWinners.length,
      1,
      'consume_vault_otp must only allow one concurrent consumer',
    );

    // ==========================================================================
    // 5. OTP Issuance & Rollback Concurrency Tests (10 scenarios)
    // ==========================================================================

    // 5.1 Two simultaneous OTP requests for the same principal
    const [issA, issB] = await Promise.all([
      runPsql(
        `SELECT public.issue_vault_otp('h_same_a_${tag}', 'user:same_${tag}', 'user', 'same_${tag}', 600, 500);`,
      ),
      runPsql(
        `SELECT public.issue_vault_otp('h_same_b_${tag}', 'user:same_${tag}', 'user', 'same_${tag}', 600, 500);`,
      ),
    ]);
    assert.ok(
      issA && issB && issA !== issB,
      'Each concurrent OTP issuance must get a distinct issuance_id',
    );
    const sameCount = Number(
      await runPsql(
        `SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`,
      ),
    );
    assert.strictEqual(sameCount, 1, 'Exactly one active OTP row must exist for the principal');
    const survivingIssuance = await runPsql(
      `SELECT issuance_id FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`,
    );
    const staleIssuance = survivingIssuance === issA ? issB : issA;

    // 5.2 Failed delivery after a newer OTP has been issued: stale rollback must NOT overwrite newer OTP
    const staleRbResult = await runPsql(
      `SELECT public.rollback_vault_otp('user:same_${tag}', '${staleIssuance}'::uuid);`,
    );
    assert.strictEqual(
      staleRbResult,
      'superseded',
      'Stale issuance rollback must return superseded',
    );
    const stillSurviving = await runPsql(
      `SELECT issuance_id FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`,
    );
    assert.strictEqual(
      stillSurviving,
      survivingIssuance,
      'Newer OTP must remain intact after stale rollback',
    );

    // 5.3 Two simultaneous rollback attempts for the surviving issuance: since staleIssuance failed in 5.2,
    // rolling back survivingIssuance must NOT restore staleIssuance (row is deleted)
    const [rb1, rb2] = await Promise.all([
      runPsql(
        `SELECT public.rollback_vault_otp('user:same_${tag}', '${survivingIssuance}'::uuid);`,
      ),
      runPsql(
        `SELECT public.rollback_vault_otp('user:same_${tag}', '${survivingIssuance}'::uuid);`,
      ),
    ]);
    assert.deepStrictEqual([rb1, rb2].sort(), ['rolled_back', 'superseded']);
    const afterSameRbCount = Number(
      await runPsql(
        `SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`,
      ),
    );
    assert.strictEqual(
      afterSameRbCount,
      0,
      'Failed superseded issuance must not be restored when later issuance rolls back',
    );

    // 5.3b When an unfailed prior OTP is replaced and the replacement fails delivery, rollback restores prior code_hash & issuance_id
    const priorIss = await runPsql(
      `SELECT public.issue_vault_otp('h_prior_ok_${tag}', 'user:prior_ok_${tag}', 'user', 'prior_ok_${tag}', 600, 500);`,
    );
    const nextIss = await runPsql(
      `SELECT public.issue_vault_otp('h_next_fail_${tag}', 'user:prior_ok_${tag}', 'user', 'prior_ok_${tag}', 600, 500);`,
    );
    const nextRb = await runPsql(
      `SELECT public.rollback_vault_otp('user:prior_ok_${tag}', '${nextIss}'::uuid);`,
    );
    assert.strictEqual(nextRb, 'rolled_back');
    const afterRbRow = await runPsql(
      `SELECT issuance_id || '|' || code_hash FROM public.vault_otps WHERE principal_key = 'user:prior_ok_${tag}';`,
    );
    assert.strictEqual(
      afterRbRow,
      `${priorIss}|h_prior_ok_${tag}`,
      'Rollback of replacement must restore both prior issuance_id and code_hash',
    );
    const consumedRestoredSender = await runPsql(
      `SELECT sender_id FROM public.consume_vault_otp('h_prior_ok_${tag}');`,
    );
    assert.strictEqual(
      consumedRestoredSender,
      `prior_ok_${tag}`,
      'Restored prior OTP must be consumable',
    );

    // Fresh principal with no prior OTP is completely deleted on rollback
    const freshIss = await runPsql(
      `SELECT public.issue_vault_otp('h_fresh_rb_${tag}', 'user:fresh_rb_${tag}', 'user', 'fresh_rb_${tag}', 600, 500);`,
    );
    const freshRb = await runPsql(
      `SELECT public.rollback_vault_otp('user:fresh_rb_${tag}', '${freshIss}'::uuid);`,
    );
    assert.strictEqual(freshRb, 'rolled_back');
    const afterFreshRbCount = Number(
      await runPsql(
        `SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:fresh_rb_${tag}';`,
      ),
    );
    assert.strictEqual(afterFreshRbCount, 0, 'Rolled back fresh OTP must be deleted from DB');

    // 5.4 Two simultaneous OTP requests for different principals
    const [diffA, diffB] = await Promise.all([
      runPsql(
        `SELECT public.issue_vault_otp('h_diff_a_${tag}', 'user:diff_a_${tag}', 'user', 'diff_a_${tag}', 600, 500);`,
      ),
      runPsql(
        `SELECT public.issue_vault_otp('h_diff_b_${tag}', 'user:diff_b_${tag}', 'user', 'diff_b_${tag}', 600, 500);`,
      ),
    ]);
    assert.ok(diffA && diffB && diffA !== diffB);
    const diffCount = Number(
      await runPsql(
        `SELECT count(*) FROM public.vault_otps WHERE principal_key IN ('user:diff_a_${tag}', 'user:diff_b_${tag}');`,
      ),
    );
    assert.strictEqual(diffCount, 2);

    // 5.5 Failed delivery after previous OTP was already consumed: rollback must NOT restore consumed OTP
    const consumedSender = await runPsql(
      `SELECT sender_id FROM public.consume_vault_otp('h_diff_a_${tag}');`,
    );
    assert.strictEqual(consumedSender, `diff_a_${tag}`);
    const afterConsumeRb = await runPsql(
      `SELECT public.rollback_vault_otp('user:diff_a_${tag}', '${diffA}'::uuid);`,
    );
    assert.strictEqual(afterConsumeRb, 'superseded');
    const restoredCount = Number(
      await runPsql(
        `SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:diff_a_${tag}';`,
      ),
    );
    assert.strictEqual(restoredCount, 0, 'Consumed OTP must remain consumed and never be restored');

    // 5.6 OTP consumption racing with OTP replacement
    const raceIss1 = await runPsql(
      `SELECT public.issue_vault_otp('h_race_1_${tag}', 'user:race_${tag}', 'user', 'race_${tag}', 600, 500);`,
    );
    assert.ok(raceIss1);
    const [raceConsume, raceReplace] = await Promise.all([
      runPsql(`SELECT sender_id FROM public.consume_vault_otp('h_race_1_${tag}');`),
      runPsql(
        `SELECT public.issue_vault_otp('h_race_2_${tag}', 'user:race_${tag}', 'user', 'race_${tag}', 600, 500);`,
      ),
    ]);
    assert.ok(raceReplace.length > 0, 'Replacement issuance must succeed');
    if (raceConsume.length > 0) {
      // Old code was consumed before replacement; old code cannot be consumed a second time
      const replayOld = await runPsql(
        `SELECT sender_id FROM public.consume_vault_otp('h_race_1_${tag}');`,
      );
      assert.strictEqual(replayOld, '');
    }
    const newCodeActive = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE code_hash = 'h_race_2_${tag}';`),
    );
    assert.strictEqual(newCodeActive, 1, 'New replacement OTP must be present after race');

    // 5.7 Expired OTP cleanup & capacity enforcement
    await runPsql(`
      INSERT INTO public.vault_otps (code_hash, principal_key, role, sender_id, expires_at)
      VALUES ('h_exp_${tag}', 'user:exp_${tag}', 'user', 'exp_${tag}', now() - interval '1 minute');
    `);
    const afterExpCleanup = await runPsql(
      `SELECT public.issue_vault_otp('h_cap_ok_${tag}', 'user:cap_ok_${tag}', 'user', 'cap_ok_${tag}', 600, 500);`,
    );
    assert.ok(afterExpCleanup);
    const expExists = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE code_hash = 'h_exp_${tag}';`),
    );
    assert.strictEqual(expExists, 0, 'Expired OTP rows must be cleaned up during issuance');

    // 5.8 Database failure during OTP issuance (capacity reached & constraint error)
    await assert.rejects(
      runPsql(
        `SELECT public.issue_vault_otp('h_overcap_${tag}', 'user:overcap_${tag}', 'user', 'overcap_${tag}', 600, 1);`,
      ),
      /OTP_CAPACITY_REACHED/,
    );

    // 5.9 Database failure during rollback (invalid UUID surfaces DB error instead of 'superseded')
    await assert.rejects(
      runPsql(`SELECT public.rollback_vault_otp('user:cap_ok_${tag}', 'not-a-uuid'::uuid);`),
      /invalid input syntax for type uuid/,
    );

    // ==========================================================================
    // 6. Monotonic Token Revocation Tests
    // ==========================================================================
    const revSender = `rev_${tag}`;
    const tOlder = '2026-01-01T10:00:00.000Z';
    const tNewer = '2026-01-01T12:00:00.000Z';

    // 6.1 Concurrent revocations preserve greatest timestamp
    const [revR1, revR2] = await Promise.all([
      runPsql(
        `SELECT public.revoke_vault_tokens_for_sender('${revSender}', '${tOlder}'::timestamptz);`,
      ),
      runPsql(
        `SELECT public.revoke_vault_tokens_for_sender('${revSender}', '${tNewer}'::timestamptz);`,
      ),
    ]);
    assert.ok(revR1 && revR2);

    // 6.2 Older timestamp attempting to overwrite newer timestamp
    const revAfterOlder = await runPsql(
      `SELECT extract(epoch from public.revoke_vault_tokens_for_sender('${revSender}', '${tOlder}'::timestamptz))::bigint;`,
    );
    const expectedNewerEpoch = Math.floor(Date.parse(tNewer) / 1000);
    assert.strictEqual(
      Number(revAfterOlder),
      expectedNewerEpoch,
      'Older revocation timestamp must not overwrite newer timestamp',
    );

    const persistedEpoch = Number(
      await runPsql(
        `SELECT extract(epoch from revoked_at)::bigint FROM public.vault_token_revocations WHERE sender_id = '${revSender}';`,
      ),
    );
    assert.strictEqual(
      persistedEpoch,
      expectedNewerEpoch,
      'Persisted revocation timestamp must remain the greatest timestamp',
    );

    // ==========================================================================
    // 7. Ledger-Based Concurrent Rate Limiting Tests
    // ==========================================================================
    const rlBucket = `otp_verify:pg_${tag}`;

    // 7.1 Five concurrent verification attempts must all be allowed (1..5)
    const fiveResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        runPsql(
          `SELECT allowed || '|' || COALESCE(attempt_id::TEXT, '') || '|' || attempt_count FROM public.reserve_rate_limit_attempt('${rlBucket}', 300, 5);`,
        ),
      ),
    );
    const parsedFive = fiveResults.map((line) => {
      const [allowed, attemptId, countStr] = line.split('|');
      return { allowed: allowed === 'true' || allowed === 't', attemptId, count: Number(countStr) };
    });
    assert.ok(
      parsedFive.every((r) => r.allowed && r.attemptId.length > 0),
      'All 5 concurrent attempts must be allowed',
    );
    assert.deepStrictEqual(
      parsedFive.map((r) => r.count).sort((a, b) => a - b),
      [1, 2, 3, 4, 5],
    );

    // 7.2 Sixth concurrent attempt must be rejected
    const sixthLine = await runPsql(
      `SELECT allowed || '|' || COALESCE(attempt_id::TEXT, '') || '|' || attempt_count FROM public.reserve_rate_limit_attempt('${rlBucket}', 300, 5);`,
    );
    const [sixthAllowed, sixthId] = sixthLine.split('|');
    assert.ok(sixthAllowed === 'false' || sixthAllowed === 'f', '6th attempt must be rejected');
    assert.strictEqual(sixthId, '', 'Rejected attempt must not insert an attempt_id');

    // 7.3 Successful verification releasing ONLY its own attempt_id preserves other 4 in-flight/failed attempts
    const released = await runPsql(
      `SELECT public.release_rate_limit_attempt('${parsedFive[0].attemptId}'::uuid);`,
    );
    assert.strictEqual(released, 't');
    const remainingIdsRaw = await runPsql(
      `SELECT id FROM public.vault_rate_limit_attempts WHERE bucket_key = '${rlBucket}' ORDER BY id;`,
    );
    const remainingIds = remainingIdsRaw ? remainingIdsRaw.split('\n').filter(Boolean) : [];
    const expectedRemainingIds = parsedFive
      .slice(1)
      .map((r) => r.attemptId)
      .sort();
    assert.deepStrictEqual(
      remainingIds,
      expectedRemainingIds,
      'Releasing one successful attempt must delete only that attempt_id and preserve the other 4',
    );

    // 7.4 Expired rate-limit windows are cleaned up on next reservation
    await runPsql(`
      UPDATE public.vault_rate_limit_attempts
      SET expires_at = now() - interval '5 seconds'
      WHERE bucket_key = '${rlBucket}';
    `);
    const afterExpiryLine = await runPsql(
      `SELECT allowed || '|' || attempt_count FROM public.reserve_rate_limit_attempt('${rlBucket}', 300, 5);`,
    );
    assert.strictEqual(
      afterExpiryLine,
      'true|1',
      'Expired rate-limit attempts must be cleaned up atomically',
    );

    // 7.5 DB error during reservation/release surfaces explicitly
    await assert.rejects(
      runPsql(`SELECT public.release_rate_limit_attempt('bad-uuid'::uuid);`),
      /invalid input syntax for type uuid/,
    );

    // ==========================================================================
    // 8. Multi-Issuance OTP History & Sender Deletion Tombstone Tests (Migration 020)
    // ==========================================================================
    // 8.1 Issue A -> Issue B -> Issue C -> rollback C restores B -> rollback B restores A -> consume A
    const histPrincipal = `user:hist_${tag}`;
    const issHistA = await runPsql(
      `SELECT public.issue_vault_otp('h_hist_a_${tag}', '${histPrincipal}', 'user', 'hist_${tag}', 600, 500);`,
    );
    const issHistB = await runPsql(
      `SELECT public.issue_vault_otp('h_hist_b_${tag}', '${histPrincipal}', 'user', 'hist_${tag}', 600, 500);`,
    );
    const issHistC = await runPsql(
      `SELECT public.issue_vault_otp('h_hist_c_${tag}', '${histPrincipal}', 'user', 'hist_${tag}', 600, 500);`,
    );
    assert.strictEqual(
      await runPsql(`SELECT public.rollback_vault_otp('${histPrincipal}', '${issHistC}'::uuid);`),
      'rolled_back',
    );
    assert.strictEqual(
      await runPsql(
        `SELECT issuance_id FROM public.vault_otps WHERE principal_key = '${histPrincipal}';`,
      ),
      issHistB,
    );
    assert.strictEqual(
      await runPsql(`SELECT public.rollback_vault_otp('${histPrincipal}', '${issHistB}'::uuid);`),
      'rolled_back',
    );
    assert.strictEqual(
      await runPsql(
        `SELECT issuance_id FROM public.vault_otps WHERE principal_key = '${histPrincipal}';`,
      ),
      issHistA,
    );
    assert.strictEqual(
      await runPsql(`SELECT sender_id FROM public.consume_vault_otp('h_hist_a_${tag}');`),
      `hist_${tag}`,
    );

    // 8.2 Sender deletion tombstone increments generation atomically & blocks stale checkpoints
    const g1 = Number(
      await runPsql(`SELECT public.record_sender_deletion_tombstone('tomb_${tag}');`),
    );
    const g2 = Number(
      await runPsql(`SELECT public.record_sender_deletion_tombstone('tomb_${tag}');`),
    );
    assert.strictEqual(g1, 1);
    assert.strictEqual(g2, 2);

    const staleOpAllowed = await runPsql(
      `SELECT allowed FROM public.begin_webhook_operation('op_stale_${tag}', 'tomb_${tag}', now() - interval '10 seconds');`,
    );
    assert.strictEqual(staleOpAllowed, 'f', 'Tombstone must block stale begin_webhook_operation');
    const staleCommitAllowed = await runPsql(
      `SELECT public.commit_webhook_operation_checkpoint('op_stale_${tag}', 'tomb_${tag}', true, NULL, NULL, now() - interval '10 seconds');`,
    );
    assert.strictEqual(
      staleCommitAllowed,
      'f',
      'Tombstone must block stale commit_webhook_operation_checkpoint',
    );

    // 9. release_reminder_claim with p_decrement_attempt=true preserves attempt budget
    const relReelId = await runPsql(`
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status,
        instagram_sender_id, next_reminder_at, reminder_delivery_status, reminder_claim_token, reminder_attempt_count
      ) VALUES (
        'dm_rel_${tag}', 'rel_${tag}', 'https://www.instagram.com/reel/rel_${tag}/', 'reel', '${creatorId}',
        now(), now(), 2, 'watch_later', 's_rel_${tag}', now(), 'dispatching', 'tok_${tag}', 3
      )
      RETURNING id;
    `);
    const claimReleased = await runPsql(
      `SELECT public.release_reminder_claim('${relReelId}'::uuid, 'tok_${tag}', 'scheduled', true);`,
    );
    assert.strictEqual(claimReleased, 't');
    const attemptsAfterRelease = Number(
      await runPsql(
        `SELECT reminder_attempt_count FROM public.saved_reels WHERE id = '${relReelId}'::uuid;`,
      ),
    );
    assert.strictEqual(
      attemptsAfterRelease,
      2,
      'release_reminder_claim(p_decrement_attempt=true) must restore attempt budget',
    );

    // 10. rollback_vault_otp deterministic tie-breaker when created_at timestamps are equal
    const tiePrincipal = `user:tie_${tag}`;
    const tieA = await runPsql(
      `SELECT public.issue_vault_otp('h_tie_a_${tag}', '${tiePrincipal}', 'user', 'tie_${tag}', 600, 500);`,
    );
    const tieB = await runPsql(
      `SELECT public.issue_vault_otp('h_tie_b_${tag}', '${tiePrincipal}', 'user', 'tie_${tag}', 600, 500);`,
    );
    const tieC = await runPsql(
      `SELECT public.issue_vault_otp('h_tie_c_${tag}', '${tiePrincipal}', 'user', 'tie_${tag}', 600, 500);`,
    );
    await runPsql(
      `UPDATE public.vault_otp_history SET created_at = '2026-12-23T00:00:00Z' WHERE principal_key = '${tiePrincipal}';`,
    );
    assert.strictEqual(
      await runPsql(`SELECT public.rollback_vault_otp('${tiePrincipal}', '${tieC}'::uuid);`),
      'rolled_back',
    );
    assert.strictEqual(
      await runPsql(
        `SELECT issuance_id FROM public.vault_otps WHERE principal_key = '${tiePrincipal}';`,
      ),
      tieB,
      'Equal created_at must deterministically restore B before A via seq DESC',
    );
    void tieA;

    // 11. claim_pending_webhook_events enforces per-sender ordering while allowing independent senders
    await runPsql(`
      INSERT INTO public.webhook_events (id, event_key, object_type, sender_id, payload, status, next_attempt_at)
      VALUES
        ('11111111-1111-4111-8111-111111111111', 'ord_s1_1_${tag}', 'instagram', 'ord_s1_${tag}', '{}'::jsonb, 'failed', now() + interval '5 minutes'),
        ('22222222-2222-4222-8222-222222222222', 'ord_s1_2_${tag}', 'instagram', 'ord_s1_${tag}', '{}'::jsonb, 'pending', now()),
        ('33333333-3333-4333-8333-333333333333', 'ord_s2_1_${tag}', 'instagram', 'ord_s2_${tag}', '{}'::jsonb, 'pending', now());
    `);
    const claimedKeys = await runPsql(
      `SELECT event_key FROM public.claim_pending_webhook_events(10, 60);`,
    );
    assert.ok(claimedKeys.includes(`ord_s2_1_${tag}`), 'Independent sender must be claimed');
    assert.ok(
      !claimedKeys.includes(`ord_s1_2_${tag}`),
      'Later event for ord_s1 must NOT overtake failed earlier event',
    );

    // 12. delete_sender_data_atomic: rollback leaves no partial state, commit deletes all personal data & preserves scrubbed confirm
    const delSender = `del_atomic_${tag}`;
    await runPsql(`
      INSERT INTO public.sender_preferences (sender_id, timezone) VALUES ('${delSender}', 'UTC');
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
      ) VALUES (
        'dm_del_${tag}', 'del_${tag}', 'https://instagram.com/reel/del_${tag}/', 'reel', '${creatorId}',
        now(), now(), 3, 'watch_later', '${delSender}'
      );
      INSERT INTO public.webhook_operation_checkpoints (op_id, sender_id, state_mutated)
      VALUES ('op_del_${tag}', '${delSender}', true);
      INSERT INTO public.webhook_events (id, event_key, object_type, sender_id, payload, status, claim_token)
      VALUES
        ('44444444-4444-4444-8444-444444444444', 'del_keep_${tag}', 'instagram', '${delSender}', '{"secret":"pii"}'::jsonb, 'processing', 'tok_del_${tag}'),
        ('55555555-5555-4555-8555-555555555555', 'del_drop_${tag}', 'instagram', '${delSender}', '{"secret":"pii2"}'::jsonb, 'pending', NULL);
    `);

    // Simulate failed transaction (ROLLBACK): nothing must be partially deleted or scrubbed
    await runPsql(`
      BEGIN;
      SELECT public.delete_sender_data_atomic('${delSender}', '44444444-4444-4444-8444-444444444444'::uuid, 'tok_del_${tag}');
      ROLLBACK;
    `);
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.saved_reels WHERE instagram_sender_id = '${delSender}';`,
        ),
      ),
      1,
      'Rolled-back deletion must not delete saved_reels',
    );
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.webhook_operation_checkpoints WHERE sender_id = '${delSender}';`,
        ),
      ),
      1,
      'Rolled-back deletion must not delete checkpoints',
    );

    // Concurrent delete_sender_data_atomic calls
    const [delRes1, delRes2] = await Promise.all([
      runPsql(
        `SELECT public.delete_sender_data_atomic('${delSender}', '44444444-4444-4444-8444-444444444444'::uuid, 'tok_del_${tag}');`,
      ),
      runPsql(
        `SELECT public.delete_sender_data_atomic('${delSender}', '44444444-4444-4444-8444-444444444444'::uuid, 'tok_del_${tag}');`,
      ),
    ]);
    assert.strictEqual(
      Number(delRes1) + Number(delRes2),
      1,
      'Exactly one concurrent deletion should delete the 1 reel',
    );
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.sender_preferences WHERE sender_id = '${delSender}';`,
        ),
      ),
      0,
    );
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.webhook_operation_checkpoints WHERE sender_id = '${delSender}';`,
        ),
      ),
      0,
    );
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.webhook_events WHERE sender_id = '${delSender}';`,
        ),
      ),
      0,
    );
    const scrubbedConfirm = await runPsql(
      `SELECT payload->'_reeler_deletion_confirm'->>'recipientId' FROM public.webhook_events WHERE id = '44444444-4444-4444-8444-444444444444'::uuid;`,
    );
    assert.strictEqual(
      scrubbedConfirm,
      delSender,
      'Preserved event must contain confirmation marker without personal payload',
    );

    // 13. Verify sequence permissions for service_role, anon, authenticated (provision test roles if absent)
    await runPsql(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
      END $$;
    `);
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/020_otp_history_and_deletion_tombstones.sql',
    ]);
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/024_admin_delete_unattributed_reels.sql',
    ]);
    assert.strictEqual(
      await runPsql(
        `SELECT has_sequence_privilege('service_role', pg_get_serial_sequence('public.webhook_events', 'seq'), 'USAGE, SELECT');`,
      ),
      't',
    );
    assert.strictEqual(
      await runPsql(
        `SELECT has_sequence_privilege('service_role', pg_get_serial_sequence('public.vault_otp_history', 'seq'), 'USAGE, SELECT');`,
      ),
      't',
    );
    assert.strictEqual(
      await runPsql(
        `SELECT has_sequence_privilege('anon', pg_get_serial_sequence('public.webhook_events', 'seq'), 'USAGE');`,
      ),
      'f',
    );
    assert.strictEqual(
      await runPsql(
        `SELECT has_sequence_privilege('authenticated', pg_get_serial_sequence('public.vault_otp_history', 'seq'), 'USAGE');`,
      ),
      'f',
    );

    // 14. CR3-03: Concurrent enqueue_webhook_events_batch never interleaves same-sender envelopes and deduplicates
    const batchSender = `batch_s_${tag}`;
    const env1Json = JSON.stringify([
      {
        event_key: `b1_a_${tag}`,
        object_type: 'instagram',
        sender_id: batchSender,
        message_id: `b1_a_${tag}`,
        payload: { step: 1 },
      },
      {
        event_key: `b1_b_${tag}`,
        object_type: 'instagram',
        sender_id: batchSender,
        message_id: `b1_b_${tag}`,
        payload: { step: 2 },
      },
    ]);
    const env2Json = JSON.stringify([
      {
        event_key: `b2_a_${tag}`,
        object_type: 'instagram',
        sender_id: batchSender,
        message_id: `b2_a_${tag}`,
        payload: { step: 3 },
      },
    ]);
    await Promise.all([
      runPsql(`SELECT public.enqueue_webhook_events_batch('${env1Json}'::jsonb);`),
      runPsql(`SELECT public.enqueue_webhook_events_batch('${env2Json}'::jsonb);`),
    ]);
    const orderedBatchKeys = (
      await runPsql(
        `SELECT event_key FROM public.webhook_events WHERE sender_id = '${batchSender}' ORDER BY created_at ASC, seq ASC;`,
      )
    )
      .split('\n')
      .filter(Boolean);
    const idx1a = orderedBatchKeys.indexOf(`b1_a_${tag}`);
    const idx1b = orderedBatchKeys.indexOf(`b1_b_${tag}`);
    assert.strictEqual(
      idx1b - idx1a,
      1,
      `Envelope 1 events must remain contiguous without interleaving: ${orderedBatchKeys.join(',')}`,
    );
    const dupBatch = await runPsql(
      `SELECT (public.enqueue_webhook_events_batch('${env2Json}'::jsonb)->0->>'inserted')::boolean;`,
    );
    assert.strictEqual(dupBatch, 'f', 'Duplicate batch enqueue must report inserted=false');

    // 15. CR3-01: Monotonic post-lock tombstone timestamps across concurrent transactions
    const monoSender = `tomb_mono_${tag}`;
    await Promise.all([
      runPsql(
        `BEGIN; SELECT pg_sleep(0.05); SELECT public.record_sender_deletion_tombstone('${monoSender}'); COMMIT;`,
      ),
      runPsql(`SELECT public.record_sender_deletion_tombstone('${monoSender}');`),
    ]);
    const monoGen = Number(
      await runPsql(
        `SELECT generation FROM public.sender_deletion_tombstones WHERE sender_id = '${monoSender}';`,
      ),
    );
    assert.strictEqual(
      monoGen,
      2,
      'Both serialized tombstone updates must increment generation monotonically',
    );

    // 16. CR3-04: Concurrent consume_vault_otp and rollback_vault_otp never deadlock
    for (let i = 0; i < 5; i++) {
      const dlPrincipal = `user:dl_${i}_${tag}`;
      const dlPrev = await runPsql(
        `SELECT public.issue_vault_otp('h_dl_prev_${i}_${tag}', '${dlPrincipal}', 'user', 'dl_${i}_${tag}', 600, 500);`,
      );
      const dlCurr = await runPsql(
        `SELECT public.issue_vault_otp('h_dl_curr_${i}_${tag}', '${dlPrincipal}', 'user', 'dl_${i}_${tag}', 600, 500);`,
      );
      const [consOut, rbOut] = await Promise.all([
        runPsql(
          `SELECT COALESCE((SELECT sender_id FROM public.consume_vault_otp('h_dl_curr_${i}_${tag}')), '');`,
        ),
        runPsql(`SELECT public.rollback_vault_otp('${dlPrincipal}', '${dlCurr}'::uuid);`),
      ]);
      if (consOut === `dl_${i}_${tag}`) {
        assert.strictEqual(
          rbOut,
          'superseded',
          'Rollback after consumption must report superseded and never restore prior OTP',
        );
        assert.strictEqual(
          Number(
            await runPsql(
              `SELECT count(*) FROM public.vault_otps WHERE principal_key = '${dlPrincipal}';`,
            ),
          ),
          0,
        );
      } else {
        assert.strictEqual(rbOut, 'rolled_back');
        assert.strictEqual(
          await runPsql(
            `SELECT issuance_id FROM public.vault_otps WHERE principal_key = '${dlPrincipal}';`,
          ),
          dlPrev,
        );
      }
    }

    // 17. Milestone 6: Burn-on-read magic tokens & Vault PIN cleanup on atomic deletion
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/021_vault_burn_tokens_and_pin.sql',
    ]);
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/024_admin_delete_unattributed_reels.sql',
    ]);
    await runPsql(
      `SELECT public.issue_vault_magic_token('m6_tok_hash_${tag}', 'user', 'm6_pg_${tag}', 120);`,
    );
    const [m6A, m6B] = await Promise.all([
      runPsql(
        `SELECT COALESCE((SELECT sender_id FROM public.consume_vault_magic_token('m6_tok_hash_${tag}')), '');`,
      ),
      runPsql(
        `SELECT COALESCE((SELECT sender_id FROM public.consume_vault_magic_token('m6_tok_hash_${tag}')), '');`,
      ),
    ]);
    assert.strictEqual(
      [m6A, m6B].filter((v) => v === `m6_pg_${tag}`).length,
      1,
      'Magic token must burn atomically on first consume',
    );

    await runPsql(
      `INSERT INTO public.vault_pins (principal_key, pin_hash) VALUES ('user:m6_pg_${tag}', 'scrypt$00$00');`,
    );
    await runPsql(`SELECT public.delete_sender_data_atomic('m6_pg_${tag}', NULL, NULL);`);
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.vault_pins WHERE principal_key = 'user:m6_pg_${tag}';`,
        ),
      ),
      0,
      'delete_sender_data_atomic must purge vault_pins',
    );

    // 10. Milestone 4: sender_notification_tokens migration, tombstone fencing & atomic sender deletion cleanup
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/022_notification_tokens.sql',
    ]);
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/024_admin_delete_unattributed_reels.sql',
    ]);
    await runPsql(`
      SELECT public.save_sender_notification_token('m4_pg_${tag}', 'notif_pg_${tag}', 'notification_messages', 'REMIND:1', 'DAILY', 'ACTIVE', NULL, now());
    `);
    await runPsql(`SELECT public.delete_sender_data_atomic('m4_pg_${tag}', NULL, NULL);`);
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.sender_notification_tokens WHERE instagram_sender_id = 'm4_pg_${tag}';`,
        ),
      ),
      0,
      'delete_sender_data_atomic must purge sender_notification_tokens',
    );
    // Stale opt-in event older than deletion tombstone must be rejected atomically
    await runPsql(`
      SELECT public.save_sender_notification_token('m4_pg_${tag}', 'stale_notif_pg_${tag}', 'notification_messages', 'REMIND:1', 'DAILY', 'ACTIVE', NULL, now() - interval '5 minutes');
    `);
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.sender_notification_tokens WHERE instagram_sender_id = 'm4_pg_${tag}';`,
        ),
      ),
      0,
      'save_sender_notification_token must reject stale opt-in writes after deletion tombstone',
    );

    // Migration 023: Zero-Knowledge encrypted_note column on saved_reels
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/023_e2e_encrypted_notes.sql',
    ]);
    assert.strictEqual(
      await runPsql(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'saved_reels'
          AND column_name = 'encrypted_note';
      `),
      'encrypted_note',
      'Migration 023 must add encrypted_note column to saved_reels',
    );
    const pinAfterDel = await runPsql(
      `SELECT public.set_vault_pin_atomic('user:m4_pg_${tag}', 'scrypt$00$00');`,
    );
    assert.strictEqual(
      pinAfterDel,
      'DELETED',
      'set_vault_pin_atomic must reject PIN insert for deleted sender',
    );

    // Migration 024: 4-argument delete_sender_data_atomic with p_include_unattributed
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/024_admin_delete_unattributed_reels.sql',
    ]);
    const fnSigCount = Number(
      await runPsql(`
        SELECT count(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'delete_sender_data_atomic';
      `),
    );
    assert.strictEqual(
      fnSigCount,
      1,
      'Migration 024 must leave exactly one delete_sender_data_atomic overload',
    );

    const m24User = `m24_user_${tag}`;
    const m24Other = `m24_other_${tag}`;
    const m24Admin = `m24_admin_${tag}`;
    await runPsql(`
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
      ) VALUES
        ('m24_unattr_${tag}', 'M24Unattr_${tag}', 'https://instagram.com/reel/M24Unattr_${tag}/', 'reel', '${creatorId}', now(), now(), 1, 'unwatched', NULL),
        ('m24_empty_${tag}', 'M24Empty_${tag}', 'https://instagram.com/reel/M24Empty_${tag}/', 'reel', '${creatorId}', now(), now(), 2, 'unwatched', ''),
        ('m24_user_${tag}', 'M24User_${tag}', 'https://instagram.com/reel/M24User_${tag}/', 'reel', '${creatorId}', now(), now(), 3, 'unwatched', '${m24User}'),
        ('m24_other_${tag}', 'M24Other_${tag}', 'https://instagram.com/reel/M24Other_${tag}/', 'reel', '${creatorId}', now(), now(), 4, 'unwatched', '${m24Other}'),
        ('m24_admin_${tag}', 'M24Admin_${tag}', 'https://instagram.com/reel/M24Admin_${tag}/', 'reel', '${creatorId}', now(), now(), 5, 'unwatched', '${m24Admin}');
      INSERT INTO public.webhook_events (id, event_key, object_type, sender_id, payload, status, claim_token)
      VALUES ('66666666-6666-4666-8666-666666666666', 'm24_mismatch_${tag}', 'instagram', '${m24User}', '{"secret":"pii"}'::jsonb, 'processing', 'real_tok_${tag}');
    `);

    // 4-arg call with p_include_unattributed=false + mismatched claim token: deletes user's reel & drops mismatched event, preserves NULL/'' and other user
    const userDelCount = Number(
      await runPsql(
        `SELECT public.delete_sender_data_atomic('${m24User}', '66666666-6666-4666-8666-666666666666'::uuid, 'wrong_tok_${tag}', false);`,
      ),
    );
    assert.strictEqual(userDelCount, 1, 'Non-admin deletion must delete only m24User row');
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.webhook_events WHERE id = '66666666-6666-4666-8666-666666666666'::uuid;`,
        ),
      ),
      0,
      'Mismatched claim token must NOT preserve webhook event',
    );
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.saved_reels WHERE creator_id = '${creatorId}' AND (instagram_sender_id IS NULL OR instagram_sender_id = '');`,
        ),
      ),
      2,
      'Non-admin deletion must preserve unattributed rows',
    );

    // 3-arg compatibility check (default p_include_unattributed=false)
    const threeArgCount = Number(
      await runPsql(`SELECT public.delete_sender_data_atomic('m24_no_match_${tag}', NULL, NULL);`),
    );
    assert.strictEqual(threeArgCount, 0);

    // 4-arg admin call with p_include_unattributed=true deletes admin's row + NULL + '', preserves m24Other
    const adminDelCount = Number(
      await runPsql(`SELECT public.delete_sender_data_atomic('${m24Admin}', NULL, NULL, true);`),
    );
    assert.strictEqual(
      adminDelCount,
      3,
      'Admin deletion with include_unattributed=true must delete admin + NULL + empty rows',
    );
    assert.strictEqual(
      Number(
        await runPsql(
          `SELECT count(*) FROM public.saved_reels WHERE instagram_sender_id = '${m24Other}';`,
        ),
      ),
      1,
      'Admin unattributed deletion must preserve unrelated users rows',
    );
    assert.ok(
      Number(
        await runPsql(
          `SELECT generation FROM public.sender_deletion_tombstones WHERE sender_id = '${m24Admin}';`,
        ),
      ) >= 1,
      'Admin deletion must record deletion tombstone',
    );

    // Migrations 025 & 026: search_reels lockdown & orphaned vs shared creator cleanup
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/025_lock_down_search_reels.sql',
    ]);
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/026_creator_cleanup_on_deletion.sql',
    ]);
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/027_calendar_export_tokens.sql',
    ]);
    await execFileAsync('psql', [
      TEST_DB_URL,
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      'supabase/migrations/028_staging_test_isolation.sql',
    ]);
    const uniqueCreatorId = await runPsql(`
      INSERT INTO public.creators (instagram_user_id, username)
      VALUES ('ig_uniq_${tag}', 'uniq_creator_${tag}')
      RETURNING id;
    `);
    await runPsql(`
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
      ) VALUES
        ('c_uniq_${tag}', 'CUniq_${tag}', 'https://instagram.com/reel/CUniq_${tag}/', 'reel', '${uniqueCreatorId}', now(), now(), 1, 'unwatched', 'c_del_${tag}'),
        ('c_shared_${tag}', 'CShared_${tag}', 'https://instagram.com/reel/CShared_${tag}/', 'reel', '${creatorId}', now(), now(), 2, 'unwatched', 'c_del_${tag}');
    `);
    await runPsql(`SELECT public.delete_sender_data_atomic('c_del_${tag}', NULL, NULL, false);`);
    assert.strictEqual(
      Number(
        await runPsql(`SELECT count(*) FROM public.creators WHERE id = '${uniqueCreatorId}';`),
      ),
      0,
      'Orphaned creator unique to deleted user must be cleaned up',
    );
    assert.strictEqual(
      Number(await runPsql(`SELECT count(*) FROM public.creators WHERE id = '${creatorId}';`)),
      1,
      'Shared creator still referenced by m24Other must be preserved',
    );

    // 18. Deterministic READ COMMITTED Creator Cleanup Concurrency Suite (Scenarios A-G)
    // Scenario B: Creator cleanup concurrent with an uncommitted saved_reels INSERT holding FOR KEY SHARE
    const raceCreatorId = await runPsql(`
      INSERT INTO public.creators (instagram_user_id, username)
      VALUES ('ig_race_${tag}', 'race_creator_${tag}')
      RETURNING id;
    `);
    await runPsql(`
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
      ) VALUES (
        'race_a_${tag}', 'RaceA_${tag}', 'https://instagram.com/reel/RaceA_${tag}/', 'reel', '${raceCreatorId}',
        now(), now(), 1, 'unwatched', 'race_sender_a_${tag}'
      );
    `);

    const sessInsert = new PsqlSession(TEST_DB_URL);
    try {
      await sessInsert.exec('BEGIN;');
      // Uncommitted INSERT acquires FOR KEY SHARE on creators(raceCreatorId)
      await sessInsert.exec(`
        INSERT INTO public.saved_reels (
          instagram_media_id, shortcode, reel_url, media_type, creator_id,
          taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
        ) VALUES (
          'race_b_${tag}', 'RaceB_${tag}', 'https://instagram.com/reel/RaceB_${tag}/', 'reel', '${raceCreatorId}',
          now(), now(), 2, 'unwatched', 'race_sender_b_${tag}'
        );
      `);

      // Concurrent delete_sender_data_atomic('race_sender_a') must block on FOR UPDATE until sessInsert commits
      const delPromise = runPsql(
        `SELECT public.delete_sender_data_atomic('race_sender_a_${tag}', NULL, NULL, false);`,
      );
      await waitForQueryLockWaiter(`race_sender_a_${tag}`);

      // Commit User B's insertion while User A's deletion is blocked on FOR UPDATE
      await sessInsert.exec('COMMIT;');
      const deletedA = Number(await delPromise);
      assert.strictEqual(deletedA, 1);

      // CRITICAL INVARIANT: Fresh READ COMMITTED snapshot after FOR UPDATE sees RaceB and preserves BOTH RaceB and creator!
      assert.strictEqual(
        Number(
          await runPsql(
            `SELECT count(*) FROM public.saved_reels WHERE shortcode = 'RaceB_${tag}';`,
          ),
        ),
        1,
        'Concurrent committed saved_reels row must NOT be cascade-deleted',
      );
      assert.strictEqual(
        Number(
          await runPsql(`SELECT count(*) FROM public.creators WHERE id = '${raceCreatorId}';`),
        ),
        1,
        'Creator referenced by newly committed saved_reels row must be preserved',
      );
    } finally {
      await sessInsert.close();
    }

    // Scenario G: Rollback during cleanup preserves both saved_reels and creator
    await runPsql(`
      BEGIN;
      SELECT public.delete_sender_data_atomic('race_sender_b_${tag}', NULL, NULL, false);
      ROLLBACK;
    `);
    assert.strictEqual(
      Number(
        await runPsql(`SELECT count(*) FROM public.saved_reels WHERE shortcode = 'RaceB_${tag}';`),
      ),
      1,
    );
    assert.strictEqual(
      Number(await runPsql(`SELECT count(*) FROM public.creators WHERE id = '${raceCreatorId}';`)),
      1,
    );

    // Scenario C & F: Cleanup deletes orphan creator while blocked INSERT hits 23503 and safely recovers via upsertCreator + retry
    await runPsql(`
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
      ) VALUES (
        'race_c_${tag}', 'RaceC_${tag}', 'https://instagram.com/reel/RaceC_${tag}/', 'reel', '${raceCreatorId}',
        now(), now(), 3, 'unwatched', 'race_sender_c_${tag}'
      );
    `);

    const sessDel = new PsqlSession(TEST_DB_URL);
    const sessBlockedInsert = new PsqlSession(TEST_DB_URL);
    try {
      // Lock creator via delete_sender_data_atomic for sender B (leaves sender C? No, remove C first so B is last)
      await runPsql(
        `DELETE FROM public.saved_reels WHERE instagram_sender_id = 'race_sender_c_${tag}';`,
      );
      await sessDel.exec('BEGIN;');
      await sessDel.exec(
        `SELECT public.delete_sender_data_atomic('race_sender_b_${tag}', NULL, NULL, false);`,
      );

      // Concurrent INSERT referencing stale raceCreatorId blocks on deleted creator row until sessDel commits
      const blockedInsertPromise = sessBlockedInsert
        .exec(
          `
          INSERT INTO public.saved_reels (
            instagram_media_id, shortcode, reel_url, media_type, creator_id,
            taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
          ) VALUES (
            'race_d_${tag}', 'RaceD_${tag}', 'https://instagram.com/reel/RaceD_${tag}/', 'reel', '${raceCreatorId}',
            now(), now(), 4, 'unwatched', 'race_sender_d_${tag}'
          );
        `,
        )
        .then(() => ({ ok: true as const }))
        .catch((err: Error) => ({ ok: false as const, message: err.message }));

      await waitForQueryLockWaiter(`RaceD_${tag}`);
      await sessDel.exec('COMMIT;');

      const blockedResult = await blockedInsertPromise;
      assert.strictEqual(
        blockedResult.ok,
        false,
        'Stale creator_id insert after commit must fail with FK violation, not silently succeed without creator',
      );
      assert.match(blockedResult.message, /23503|foreign key constraint/i);

      // Recovery: re-upsert creator + retry saved_reel insert cleanly without duplicates
      const recreatedId = await runPsql(`
        INSERT INTO public.creators (instagram_user_id, username)
        VALUES ('ig_race_${tag}', 'race_creator_${tag}')
        ON CONFLICT (instagram_user_id) DO UPDATE SET updated_at = now()
        RETURNING id;
      `);
      await runPsql(`
        INSERT INTO public.saved_reels (
          instagram_media_id, shortcode, reel_url, media_type, creator_id,
          taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
        ) VALUES (
          'race_d_${tag}', 'RaceD_${tag}', 'https://instagram.com/reel/RaceD_${tag}/', 'reel', '${recreatedId}',
          now(), now(), 4, 'unwatched', 'race_sender_d_${tag}'
        );
      `);
      assert.strictEqual(
        Number(
          await runPsql(
            `SELECT count(*) FROM public.saved_reels WHERE shortcode = 'RaceD_${tag}';`,
          ),
        ),
        1,
      );

      // Scenario D & E: Concurrent deletions of two senders sharing the same creator
      await runPsql(`
        INSERT INTO public.saved_reels (
          instagram_media_id, shortcode, reel_url, media_type, creator_id,
          taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
        ) VALUES (
          'race_e_${tag}', 'RaceE_${tag}', 'https://instagram.com/reel/RaceE_${tag}/', 'reel', '${recreatedId}',
          now(), now(), 5, 'unwatched', 'race_sender_e_${tag}'
        );
      `);
      const [cDel1, cDel2] = await Promise.all([
        runPsql(
          `SELECT public.delete_sender_data_atomic('race_sender_d_${tag}', NULL, NULL, false);`,
        ),
        runPsql(
          `SELECT public.delete_sender_data_atomic('race_sender_e_${tag}', NULL, NULL, false);`,
        ),
      ]);
      assert.strictEqual(Number(cDel1) + Number(cDel2), 2);
      assert.strictEqual(
        Number(await runPsql(`SELECT count(*) FROM public.creators WHERE id = '${recreatedId}';`)),
        0,
        'Orphan creator must be removed once both concurrent deletions commit',
      );

      // Scenario F: Batch saved-reel insert concurrent with creator deletion across multiple creators
      // - sharedCreatorId is referenced by sender_shared -> must survive deletion of batch_old_sender
      // - orphanCreatorId is only referenced by batch_old_sender -> deleted by delete_sender_data_atomic
      // - batch_new_sender attempts batch insert with [sharedCreatorId, orphanCreatorId], hits 23503 for orphanCreatorId,
      //   re-upserts missing creator(s), retries batch cleanly without duplicates or lost reels.
      const sharedCreatorId = await runPsql(`
        INSERT INTO public.creators (instagram_user_id, username)
        VALUES ('ig_b_shared_${tag}', 'batch_shared_${tag}')
        ON CONFLICT (instagram_user_id) DO UPDATE SET updated_at = now()
        RETURNING id;
      `);
      const orphanCreatorId = await runPsql(`
        INSERT INTO public.creators (instagram_user_id, username)
        VALUES ('ig_b_orphan_${tag}', 'batch_orphan_${tag}')
        ON CONFLICT (instagram_user_id) DO UPDATE SET updated_at = now()
        RETURNING id;
      `);
      await runPsql(`
        INSERT INTO public.saved_reels (
          instagram_media_id, shortcode, reel_url, media_type, creator_id,
          taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
        ) VALUES
          ('b_keep_${tag}', 'BKeep_${tag}', 'https://instagram.com/reel/BKeep_${tag}/', 'reel', '${sharedCreatorId}', now(), now(), 1, 'unwatched', 'batch_keep_sender_${tag}'),
          ('b_del_shared_${tag}', 'BDelS_${tag}', 'https://instagram.com/reel/BDelS_${tag}/', 'reel', '${sharedCreatorId}', now(), now(), 2, 'unwatched', 'batch_del_sender_${tag}'),
          ('b_del_orphan_${tag}', 'BDelO_${tag}', 'https://instagram.com/reel/BDelO_${tag}/', 'reel', '${orphanCreatorId}', now(), now(), 3, 'unwatched', 'batch_del_sender_${tag}');
      `);
      await runPsql(
        `SELECT public.delete_sender_data_atomic('batch_del_sender_${tag}', NULL, NULL, false);`,
      );
      assert.strictEqual(
        Number(
          await runPsql(`SELECT count(*) FROM public.creators WHERE id = '${sharedCreatorId}';`),
        ),
        1,
        'Shared creator must remain after batch_del_sender deletion',
      );
      assert.strictEqual(
        Number(
          await runPsql(`SELECT count(*) FROM public.creators WHERE id = '${orphanCreatorId}';`),
        ),
        0,
        'Orphan creator must be removed after batch_del_sender deletion',
      );

      // Simulate batch insert using stale orphanCreatorId + valid sharedCreatorId -> catches 23503 -> re-upserts orphan creator -> retries batch atomically
      let fkCaught = false;
      try {
        await runPsql(`
          BEGIN;
          INSERT INTO public.saved_reels (
            instagram_media_id, shortcode, reel_url, media_type, creator_id,
            taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
          ) VALUES
            ('b_new_1_${tag}', 'BNew1_${tag}', 'https://instagram.com/reel/BNew1_${tag}/', 'reel', '${sharedCreatorId}', now(), now(), 1, 'unwatched', 'batch_new_sender_${tag}'),
            ('b_new_2_${tag}', 'BNew2_${tag}', 'https://instagram.com/reel/BNew2_${tag}/', 'reel', '${orphanCreatorId}', now(), now(), 2, 'unwatched', 'batch_new_sender_${tag}')
          ON CONFLICT (instagram_media_id) DO NOTHING;
          COMMIT;
        `);
      } catch (err: any) {
        fkCaught = /23503|foreign key constraint/i.test(String(err?.message || ''));
      }
      assert.strictEqual(
        fkCaught,
        true,
        'Batch with deleted orphan creator must fail transactionally with 23503 and roll back BNew1',
      );
      assert.strictEqual(
        Number(
          await runPsql(
            `SELECT count(*) FROM public.saved_reels WHERE instagram_sender_id = 'batch_new_sender_${tag}';`,
          ),
        ),
        0,
        'Rolled-back batch must leave zero partial rows',
      );

      const recreatedOrphanId = await runPsql(`
        INSERT INTO public.creators (instagram_user_id, username)
        VALUES ('ig_b_orphan_${tag}', 'batch_orphan_${tag}')
        ON CONFLICT (instagram_user_id) DO UPDATE SET updated_at = now()
        RETURNING id;
      `);
      await runPsql(`
        BEGIN;
        INSERT INTO public.saved_reels (
          instagram_media_id, shortcode, reel_url, media_type, creator_id,
          taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id
        ) VALUES
          ('b_new_1_${tag}', 'BNew1_${tag}', 'https://instagram.com/reel/BNew1_${tag}/', 'reel', '${sharedCreatorId}', now(), now(), 1, 'unwatched', 'batch_new_sender_${tag}'),
          ('b_new_2_${tag}', 'BNew2_${tag}', 'https://instagram.com/reel/BNew2_${tag}/', 'reel', '${recreatedOrphanId}', now(), now(), 2, 'unwatched', 'batch_new_sender_${tag}')
        ON CONFLICT (instagram_media_id) DO NOTHING;
        COMMIT;
      `);
      assert.strictEqual(
        Number(
          await runPsql(
            `SELECT count(*) FROM public.saved_reels WHERE instagram_sender_id = 'batch_new_sender_${tag}';`,
          ),
        ),
        2,
        'Retried batch must commit all 2 reels without duplicates',
      );
      await runPsql(`
        DELETE FROM public.saved_reels WHERE instagram_sender_id IN ('batch_keep_sender_${tag}', 'batch_new_sender_${tag}');
        DELETE FROM public.creators WHERE id IN ('${sharedCreatorId}', '${recreatedOrphanId}');
      `);
    } finally {
      await sessDel.close();
      await sessBlockedInsert.close();
    }

    // 19. Migration 027: Concurrent replace_calendar_export_token across two PostgreSQL connections
    const calSender = `cal_pg_sender_${tag}`;
    const calTargetRow = await runPsql(`
      INSERT INTO public.saved_reels (
        instagram_media_id, shortcode, reel_url, media_type, creator_id,
        taken_at, first_detected_at, save_order_rank, watch_status, instagram_sender_id,
        next_reminder_at, reminder_interval_seconds
      ) VALUES (
        'cal_pg_m_${tag}', 'CalPg_${tag}', 'https://instagram.com/reel/CalPg_${tag}/', 'reel', '${creatorId}',
        now(), now(), 1, 'watch_later', '${calSender}',
        now() + interval '5 days', 432000
      )
      RETURNING id || '|' || to_char(next_reminder_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
    `);
    const [calReelId, calTargetIso] = calTargetRow.split('|');
    const sessTokA = new PsqlSession(TEST_DB_URL);
    try {
      await sessTokA.exec('BEGIN;');
      await sessTokA.exec(`
        SELECT public.replace_calendar_export_token(
          'cal_hash_a_${tag}', '${calReelId}'::uuid, '${calSender}',
          '${calTargetIso}'::timestamptz, 'UTC', 'uid_a_${tag}', now() + interval '30 days', true
        );
      `);
      const tokBPromise = runPsql(`
        SELECT token_hash FROM public.replace_calendar_export_token(
          'cal_hash_b_${tag}', '${calReelId}'::uuid, '${calSender}',
          '${calTargetIso}'::timestamptz, 'UTC', 'uid_b_${tag}', now() + interval '30 days', true
        );
      `);
      await waitForQueryLockWaiter(`cal_hash_b_${tag}`);
      await sessTokA.exec('COMMIT;');
      assert.strictEqual(await tokBPromise, `cal_hash_b_${tag}`);

      const activeCalTokens = Number(
        await runPsql(
          `SELECT count(*) FROM public.calendar_export_tokens WHERE saved_reel_id = '${calReelId}'::uuid AND revoked_at IS NULL;`,
        ),
      );
      assert.strictEqual(
        activeCalTokens,
        1,
        'Concurrent replace_calendar_export_token across two PG connections must leave exactly 1 active token (never 0 or 2)',
      );
      assert.strictEqual(
        await runPsql(
          `SELECT token_hash FROM public.calendar_export_tokens WHERE saved_reel_id = '${calReelId}'::uuid AND revoked_at IS NULL;`,
        ),
        `cal_hash_b_${tag}`,
      );

      // Stale schedule inside RPC must fail with CALENDAR_EXPORT_STALE_SCHEDULE and preserve existing active token
      let staleScheduleCaught = false;
      try {
        await runPsql(`
          SELECT public.replace_calendar_export_token(
            'cal_hash_stale_${tag}', '${calReelId}'::uuid, '${calSender}',
            now() + interval '9 days', 'UTC', 'uid_stale_${tag}', now() + interval '30 days', true
          );
        `);
      } catch (err: any) {
        staleScheduleCaught = /CALENDAR_EXPORT_STALE_SCHEDULE/.test(String(err?.message || ''));
      }
      assert.strictEqual(
        staleScheduleCaught,
        true,
        'RPC must reject stale reminder_target_at inside transaction',
      );

      // Wrong sender inside RPC must fail with CALENDAR_EXPORT_UNAVAILABLE_OWNER
      let wrongOwnerCaught = false;
      try {
        await runPsql(`
          SELECT public.replace_calendar_export_token(
            'cal_hash_owner_${tag}', '${calReelId}'::uuid, 'other_${calSender}',
            '${calTargetIso}'::timestamptz, 'UTC', 'uid_owner_${tag}', now() + interval '30 days', true
          );
        `);
      } catch (err: any) {
        wrongOwnerCaught = /CALENDAR_EXPORT_UNAVAILABLE_OWNER/.test(String(err?.message || ''));
      }
      assert.strictEqual(
        wrongOwnerCaught,
        true,
        'RPC must reject owner mismatch inside transaction',
      );

      // Failed replacement insert (missing reel) must not revoke existing valid token_b
      let calInsertFailed = false;
      try {
        await runPsql(`
          SELECT public.replace_calendar_export_token(
            'cal_hash_fail_${tag}', '99999999-9999-4999-8999-999999999999'::uuid, '${calSender}',
            '${calTargetIso}'::timestamptz, 'UTC', 'uid_fail_${tag}', now() + interval '30 days', true
          );
        `);
      } catch {
        calInsertFailed = true;
      }
      assert.strictEqual(calInsertFailed, true);
      assert.strictEqual(
        Number(
          await runPsql(
            `SELECT count(*) FROM public.calendar_export_tokens WHERE saved_reel_id = '${calReelId}'::uuid AND revoked_at IS NULL;`,
          ),
        ),
        1,
        'Failed replacement must preserve existing active token',
      );

      // Explicit ROLLBACK after replace_calendar_export_token executes INSERT+UPDATE must preserve cal_hash_b
      await runPsql(`
        BEGIN;
        SELECT public.replace_calendar_export_token(
          'cal_hash_rb_${tag}', '${calReelId}'::uuid, '${calSender}',
          '${calTargetIso}'::timestamptz, 'UTC', 'uid_rb_${tag}', now() + interval '30 days', true
        );
        ROLLBACK;
      `);
      assert.strictEqual(
        await runPsql(
          `SELECT token_hash FROM public.calendar_export_tokens WHERE saved_reel_id = '${calReelId}'::uuid AND revoked_at IS NULL;`,
        ),
        `cal_hash_b_${tag}`,
        'Rolled-back replacement must leave cal_hash_b active and cal_hash_rb absent',
      );

      // Concurrent delete_sender_data_atomic vs replace_calendar_export_token across two PG connections
      const sessDelRace = new PsqlSession(TEST_DB_URL);
      try {
        await sessDelRace.exec('BEGIN;');
        await sessDelRace.exec(
          `SELECT public.delete_sender_data_atomic('${calSender}', NULL, NULL, false);`,
        );
        const replaceDuringDel = runPsql(`
          SELECT token_hash FROM public.replace_calendar_export_token(
            'cal_hash_delrace_${tag}', '${calReelId}'::uuid, '${calSender}',
            '${calTargetIso}'::timestamptz, 'UTC', 'uid_delrace_${tag}', now() + interval '30 days', true
          );
        `)
          .then(() => ({ ok: true as const, message: '' }))
          .catch((err: Error) => ({ ok: false as const, message: err.message }));
        await waitForQueryLockWaiter(`cal_hash_delrace_${tag}`);
        await sessDelRace.exec('COMMIT;');
        const raceRes = await replaceDuringDel;
        assert.strictEqual(
          raceRes.ok,
          false,
          'Concurrent replace_calendar_export_token after delete_sender_data_atomic commits must fail cleanly',
        );
        assert.match(raceRes.message, /CALENDAR_EXPORT_STALE_SCHEDULE/);
      } finally {
        await sessDelRace.close();
      }

      assert.strictEqual(
        Number(
          await runPsql(
            `SELECT count(*) FROM public.calendar_export_tokens WHERE instagram_sender_id = '${calSender}';`,
          ),
        ),
        0,
        'delete_sender_data_atomic must hard-delete calendar_export_tokens with zero leaked rows',
      );

      // Phase 4E: revoke_calendar_export_tokens_if_schedule_matches must NOT revoke a newer >24h token
      const condSender = `cond_rev_pg_${tag}`;
      const condShortIso = new Date(Date.now() + 3600 * 1000).toISOString();
      const condLongIso = new Date(Date.now() + 5 * 86400 * 1000).toISOString();
      const condReelId = await runPsql(`
        INSERT INTO public.saved_reels (
          instagram_media_id, reel_url, shortcode, creator_id, instagram_sender_id,
          taken_at, first_detected_at, save_order_rank, watch_status, next_reminder_at, reminder_interval_seconds
        ) VALUES (
          'pg_cond_${tag}', 'https://www.instagram.com/reel/PgCond${tag}/', 'PgCond${tag}',
          '${creatorId}', '${condSender}', now(), now(), 1, 'watch_later', '${condLongIso}'::timestamptz, 432000
        ) RETURNING id;
      `);
      await runPsql(`
        SELECT public.replace_calendar_export_token(
          'cond_tok_${tag}', '${condReelId}'::uuid, '${condSender}',
          '${condLongIso}'::timestamptz, 'UTC', 'uid_cond_${tag}', now() + interval '30 days', true
        );
      `);
      const sessCondLock = new PsqlSession(TEST_DB_URL);
      try {
        await sessCondLock.exec('BEGIN;');
        await sessCondLock.exec(
          `SELECT public.replace_calendar_export_token(
            'cond_tok2_${tag}', '${condReelId}'::uuid, '${condSender}',
            '${condLongIso}'::timestamptz, 'UTC', 'uid_cond2_${tag}', now() + interval '30 days', true
          );`,
        );
        const staleRevokePromise = runPsql(
          `SELECT public.revoke_calendar_export_tokens_if_schedule_matches('${condReelId}'::uuid, '${condSender}', '${condShortIso}'::timestamptz);`,
        );
        await waitForQueryLockWaiter('revoke_calendar_export_tokens_if_schedule_matches');
        await sessCondLock.exec('COMMIT;');
        assert.strictEqual(
          Number(await staleRevokePromise),
          0,
          'Stale short-schedule revocation must return 0 and preserve >24h token',
        );
        assert.strictEqual(
          await runPsql(
            `SELECT token_hash FROM public.calendar_export_tokens WHERE saved_reel_id = '${condReelId}'::uuid AND revoked_at IS NULL;`,
          ),
          `cond_tok2_${tag}`,
        );
      } finally {
        await sessCondLock.close();
      }

      // Schedule revision state transitions in PostgreSQL:
      // 1) replace_calendar_export_token records saved_reels.schedule_revision
      const tokRev = Number(
        await runPsql(
          `SELECT schedule_revision FROM public.calendar_export_tokens WHERE token_hash = 'cond_tok2_${tag}';`,
        ),
      );
      assert.strictEqual(tokRev, 1, 'Initial token must record schedule_revision = 1');

      // 2) Recurrence advancement + metadata update keep schedule_revision = 1
      await runPsql(`
        UPDATE public.saved_reels
        SET last_reminded_at = now(),
            next_reminder_at = now() + interval '24 hours',
            reminder_delivery_status = 'scheduled',
            caption = 'Metadata updated after send',
            updated_at = now() + interval '1 second'
        WHERE id = '${condReelId}'::uuid;
      `);
      assert.strictEqual(
        Number(
          await runPsql(
            `SELECT schedule_revision FROM public.saved_reels WHERE id = '${condReelId}'::uuid;`,
          ),
        ),
        1,
        'Recurrence advancement and metadata update must preserve schedule_revision = 1',
      );

      // 3) Explicit reschedule increments schedule_revision atomically, invalidating old token revision
      const sessRev1 = new PsqlSession(TEST_DB_URL);
      const sessRev2 = new PsqlSession(TEST_DB_URL);
      try {
        await sessRev1.exec('BEGIN;');
        const r1 = await sessRev1.exec(
          `UPDATE public.saved_reels
           SET next_reminder_at = now() + interval '4 days',
               schedule_revision = schedule_revision + 1
           WHERE id = '${condReelId}'::uuid AND schedule_revision = 1
           RETURNING schedule_revision;`,
        );
        assert.strictEqual(Number(r1), 2);
        const r2Promise = sessRev2.exec(
          `UPDATE public.saved_reels
           SET next_reminder_at = now() + interval '6 days',
               schedule_revision = schedule_revision + 1
           WHERE id = '${condReelId}'::uuid AND schedule_revision = 1
           RETURNING schedule_revision;`,
        );
        await waitForQueryLockWaiter('schedule_revision = schedule_revision + 1');
        await sessRev1.exec('COMMIT;');
        const r2 = await r2Promise;
        assert.strictEqual(
          r2,
          '',
          'Concurrent schedule mutation against stale schedule_revision = 1 must update 0 rows',
        );
        assert.strictEqual(
          Number(
            await runPsql(
              `SELECT schedule_revision FROM public.saved_reels WHERE id = '${condReelId}'::uuid;`,
            ),
          ),
          2,
        );

        // 4) replace_calendar_export_token captures updated schedule_revision = 2 on the new token
        const newTargetIso = await runPsql(
          `SELECT next_reminder_at AT TIME ZONE 'UTC' FROM public.saved_reels WHERE id = '${condReelId}'::uuid;`,
        );
        await runPsql(`
          SELECT public.replace_calendar_export_token(
            'cond_tok_rev2_${tag}', '${condReelId}'::uuid, '${condSender}',
            ('${newTargetIso}' || '+00')::timestamptz, 'UTC', 'uid_rev2_${tag}', now() + interval '30 days', true
          );
        `);
        assert.strictEqual(
          await runPsql(
            `SELECT schedule_revision FROM public.calendar_export_tokens WHERE token_hash = 'cond_tok_rev2_${tag}';`,
          ),
          '2',
          'replace_calendar_export_token must bind new token to schedule_revision = 2',
        );
      } finally {
        await sessRev1.close();
        await sessRev2.close();
      }

      // 20. Migration 028 staging isolation guard inside claim_due_reminder
      const stgDueIso = new Date(Date.now() - 5000).toISOString();
      const stgRowId = await runPsql(`
        INSERT INTO public.saved_reels (
          instagram_media_id, shortcode, reel_url, media_type, creator_id,
          taken_at, first_detected_at, save_order_rank, watch_status,
          next_reminder_at, reminder_delivery_status, instagram_sender_id, is_staging_test
        ) VALUES (
          'pg_stg_${tag}', 'PgStg_${tag}', 'https://instagram.com/reel/PgStg_${tag}/', 'reel', '${creatorId}',
          now(), now(), 1, 'watch_later',
          '${stgDueIso}'::timestamptz, 'scheduled', '${condSender}', true
        )
        RETURNING id;
      `);
      assert.strictEqual(
        await runPsql(
          `SELECT count(*) FROM public.claim_due_reminder('${stgRowId}'::uuid, '${stgDueIso}'::timestamptz, 120);`,
        ),
        '0',
        'Default (production) 3-arg claim_due_reminder must never claim is_staging_test=true rows',
      );
      assert.strictEqual(
        await runPsql(
          `SELECT count(*) FROM public.claim_due_reminder('${stgRowId}'::uuid, '${stgDueIso}'::timestamptz, 120, false);`,
        ),
        '0',
        'Explicit production p_is_staging_test=false must never claim is_staging_test=true rows',
      );
      assert.strictEqual(
        await runPsql(
          `SELECT count(*) FROM public.claim_due_reminder('${stgRowId}'::uuid, '${stgDueIso}'::timestamptz, 120, true);`,
        ),
        '1',
        'Staging p_is_staging_test=true must claim is_staging_test=true rows',
      );
    } finally {
      await sessTokA.close();
    }
  } finally {
    await runPsql(`
      DELETE FROM public.saved_reels WHERE creator_id = '${creatorId}';
      DELETE FROM public.creators WHERE id = '${creatorId}';
      DELETE FROM public.webhook_events WHERE event_key IN ('mid:${tag}', 'ord_s1_1_${tag}', 'ord_s1_2_${tag}', 'ord_s2_1_${tag}', 'del_keep_${tag}', 'del_drop_${tag}', 'b1_a_${tag}', 'b1_b_${tag}', 'b2_a_${tag}');
      DELETE FROM public.webhook_operation_checkpoints WHERE op_id IN ('op_stale_${tag}', 'op_del_${tag}');
      DELETE FROM public.vault_otps WHERE principal_key LIKE 'user:%${tag}';
      DELETE FROM public.vault_otp_history WHERE principal_key LIKE 'user:%${tag}';
      DELETE FROM public.sender_deletion_tombstones WHERE sender_id IN ('tomb_${tag}', 'del_atomic_${tag}', 'tomb_mono_${tag}');
      DELETE FROM public.vault_token_revocations WHERE sender_id = 'rev_${tag}';
      DELETE FROM public.vault_rate_limit_attempts WHERE bucket_key LIKE 'otp_verify:%${tag}';
    `).catch(() => {});
  }
});
