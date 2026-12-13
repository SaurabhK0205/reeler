import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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
    { maxBuffer: 1024 * 1024 }
  );
  return stdout.trim();
}

test('PostgreSQL Concurrency & Durability Integration Suite (requires TEST_DATABASE_URL)', async (t) => {
  if (!TEST_DB_URL) {
    if (REQUIRE_PG_TESTS) {
      throw new Error('REQUIRE_PG_TESTS=true but TEST_DATABASE_URL is not configured');
    }
    t.skip('Set TEST_DATABASE_URL to an isolated test PostgreSQL database to run real PG concurrency tests');
    return;
  }

  // Provision full schema cleanly in an isolated test database and verify migration 019 applies idempotently
  await execFileAsync('psql', [TEST_DB_URL, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', 'schema.sql']);
  await execFileAsync('psql', [
    TEST_DB_URL,
    '-X',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '-f',
    'supabase/migrations/019_atomic_otp_revocation_rate_limit.sql',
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
    const dueIso = await runPsql(`SELECT next_reminder_at::TEXT FROM public.saved_reels WHERE id = '${reelId}';`);

    const [claimA, claimB] = await Promise.all([
      runPsql(`SELECT reminder_claim_token FROM public.claim_due_reminder('${reelId}'::uuid, '${dueIso}'::timestamptz, 120);`),
      runPsql(`SELECT reminder_claim_token FROM public.claim_due_reminder('${reelId}'::uuid, '${dueIso}'::timestamptz, 120);`),
    ]);
    const winners = [claimA, claimB].filter((r) => r.length > 0);
    assert.strictEqual(winners.length, 1, 'Exactly one concurrent PostgreSQL worker must acquire claim_due_reminder');

    const attemptsAfterClaim = Number(
      await runPsql(`SELECT reminder_attempt_count FROM public.saved_reels WHERE id = '${reelId}';`)
    );
    assert.strictEqual(attemptsAfterClaim, 1, 'Attempt count must increment atomically once');

    // 2. Expired claim lease recovery
    await runPsql(`
      UPDATE public.saved_reels
      SET reminder_claim_expires_at = now() - interval '5 seconds'
      WHERE id = '${reelId}';
    `);
    const reclaimedToken = await runPsql(
      `SELECT reminder_claim_token FROM public.claim_due_reminder('${reelId}'::uuid, '${dueIso}'::timestamptz, 120);`
    );
    assert.ok(reclaimedToken.length > 0 && reclaimedToken !== winners[0], 'Expired lease must be reclaimable');
    const attemptsAfterReclaim = Number(
      await runPsql(`SELECT reminder_attempt_count FROM public.saved_reels WHERE id = '${reelId}';`)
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
    assert.strictEqual(whWinners.length, 1, 'Exactly one worker must claim a pending webhook event');
    const whAttempts = Number(await runPsql(`SELECT attempts FROM public.webhook_events WHERE id = '${evtId}';`));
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
    assert.strictEqual(otpWinners.length, 1, 'consume_vault_otp must only allow one concurrent consumer');

    // ==========================================================================
    // 5. OTP Issuance & Rollback Concurrency Tests (10 scenarios)
    // ==========================================================================

    // 5.1 Two simultaneous OTP requests for the same principal
    const [issA, issB] = await Promise.all([
      runPsql(`SELECT public.issue_vault_otp('h_same_a_${tag}', 'user:same_${tag}', 'user', 'same_${tag}', 600, 500);`),
      runPsql(`SELECT public.issue_vault_otp('h_same_b_${tag}', 'user:same_${tag}', 'user', 'same_${tag}', 600, 500);`),
    ]);
    assert.ok(issA && issB && issA !== issB, 'Each concurrent OTP issuance must get a distinct issuance_id');
    const sameCount = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`)
    );
    assert.strictEqual(sameCount, 1, 'Exactly one active OTP row must exist for the principal');
    const survivingIssuance = await runPsql(
      `SELECT issuance_id FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`
    );
    const staleIssuance = survivingIssuance === issA ? issB : issA;

    // 5.2 Failed delivery after a newer OTP has been issued: stale rollback must NOT overwrite newer OTP
    const staleRbResult = await runPsql(
      `SELECT public.rollback_vault_otp('user:same_${tag}', '${staleIssuance}'::uuid);`
    );
    assert.strictEqual(staleRbResult, 'superseded', 'Stale issuance rollback must return superseded');
    const stillSurviving = await runPsql(
      `SELECT issuance_id FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`
    );
    assert.strictEqual(stillSurviving, survivingIssuance, 'Newer OTP must remain intact after stale rollback');

    // 5.3 Two simultaneous rollback attempts for the surviving issuance: since staleIssuance failed in 5.2,
    // rolling back survivingIssuance must NOT restore staleIssuance (row is deleted)
    const [rb1, rb2] = await Promise.all([
      runPsql(`SELECT public.rollback_vault_otp('user:same_${tag}', '${survivingIssuance}'::uuid);`),
      runPsql(`SELECT public.rollback_vault_otp('user:same_${tag}', '${survivingIssuance}'::uuid);`),
    ]);
    assert.deepStrictEqual([rb1, rb2].sort(), ['rolled_back', 'superseded']);
    const afterSameRbCount = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:same_${tag}';`)
    );
    assert.strictEqual(afterSameRbCount, 0, 'Failed superseded issuance must not be restored when later issuance rolls back');

    // 5.3b When an unfailed prior OTP is replaced and the replacement fails delivery, rollback restores prior code_hash & issuance_id
    const priorIss = await runPsql(
      `SELECT public.issue_vault_otp('h_prior_ok_${tag}', 'user:prior_ok_${tag}', 'user', 'prior_ok_${tag}', 600, 500);`
    );
    const nextIss = await runPsql(
      `SELECT public.issue_vault_otp('h_next_fail_${tag}', 'user:prior_ok_${tag}', 'user', 'prior_ok_${tag}', 600, 500);`
    );
    const nextRb = await runPsql(
      `SELECT public.rollback_vault_otp('user:prior_ok_${tag}', '${nextIss}'::uuid);`
    );
    assert.strictEqual(nextRb, 'rolled_back');
    const afterRbRow = await runPsql(
      `SELECT issuance_id || '|' || code_hash FROM public.vault_otps WHERE principal_key = 'user:prior_ok_${tag}';`
    );
    assert.strictEqual(
      afterRbRow,
      `${priorIss}|h_prior_ok_${tag}`,
      'Rollback of replacement must restore both prior issuance_id and code_hash'
    );
    const consumedRestoredSender = await runPsql(
      `SELECT sender_id FROM public.consume_vault_otp('h_prior_ok_${tag}');`
    );
    assert.strictEqual(consumedRestoredSender, `prior_ok_${tag}`, 'Restored prior OTP must be consumable');

    // Fresh principal with no prior OTP is completely deleted on rollback
    const freshIss = await runPsql(
      `SELECT public.issue_vault_otp('h_fresh_rb_${tag}', 'user:fresh_rb_${tag}', 'user', 'fresh_rb_${tag}', 600, 500);`
    );
    const freshRb = await runPsql(
      `SELECT public.rollback_vault_otp('user:fresh_rb_${tag}', '${freshIss}'::uuid);`
    );
    assert.strictEqual(freshRb, 'rolled_back');
    const afterFreshRbCount = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:fresh_rb_${tag}';`)
    );
    assert.strictEqual(afterFreshRbCount, 0, 'Rolled back fresh OTP must be deleted from DB');

    // 5.4 Two simultaneous OTP requests for different principals
    const [diffA, diffB] = await Promise.all([
      runPsql(`SELECT public.issue_vault_otp('h_diff_a_${tag}', 'user:diff_a_${tag}', 'user', 'diff_a_${tag}', 600, 500);`),
      runPsql(`SELECT public.issue_vault_otp('h_diff_b_${tag}', 'user:diff_b_${tag}', 'user', 'diff_b_${tag}', 600, 500);`),
    ]);
    assert.ok(diffA && diffB && diffA !== diffB);
    const diffCount = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE principal_key IN ('user:diff_a_${tag}', 'user:diff_b_${tag}');`)
    );
    assert.strictEqual(diffCount, 2);

    // 5.5 Failed delivery after previous OTP was already consumed: rollback must NOT restore consumed OTP
    const consumedSender = await runPsql(`SELECT sender_id FROM public.consume_vault_otp('h_diff_a_${tag}');`);
    assert.strictEqual(consumedSender, `diff_a_${tag}`);
    const afterConsumeRb = await runPsql(
      `SELECT public.rollback_vault_otp('user:diff_a_${tag}', '${diffA}'::uuid);`
    );
    assert.strictEqual(afterConsumeRb, 'superseded');
    const restoredCount = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE principal_key = 'user:diff_a_${tag}';`)
    );
    assert.strictEqual(restoredCount, 0, 'Consumed OTP must remain consumed and never be restored');

    // 5.6 OTP consumption racing with OTP replacement
    const raceIss1 = await runPsql(
      `SELECT public.issue_vault_otp('h_race_1_${tag}', 'user:race_${tag}', 'user', 'race_${tag}', 600, 500);`
    );
    assert.ok(raceIss1);
    const [raceConsume, raceReplace] = await Promise.all([
      runPsql(`SELECT sender_id FROM public.consume_vault_otp('h_race_1_${tag}');`),
      runPsql(`SELECT public.issue_vault_otp('h_race_2_${tag}', 'user:race_${tag}', 'user', 'race_${tag}', 600, 500);`),
    ]);
    assert.ok(raceReplace.length > 0, 'Replacement issuance must succeed');
    if (raceConsume.length > 0) {
      // Old code was consumed before replacement; old code cannot be consumed a second time
      const replayOld = await runPsql(`SELECT sender_id FROM public.consume_vault_otp('h_race_1_${tag}');`);
      assert.strictEqual(replayOld, '');
    }
    const newCodeActive = Number(
      await runPsql(`SELECT count(*) FROM public.vault_otps WHERE code_hash = 'h_race_2_${tag}';`)
    );
    assert.strictEqual(newCodeActive, 1, 'New replacement OTP must be present after race');

    // 5.7 Expired OTP cleanup & capacity enforcement
    await runPsql(`
      INSERT INTO public.vault_otps (code_hash, principal_key, role, sender_id, expires_at)
      VALUES ('h_exp_${tag}', 'user:exp_${tag}', 'user', 'exp_${tag}', now() - interval '1 minute');
    `);
    const afterExpCleanup = await runPsql(
      `SELECT public.issue_vault_otp('h_cap_ok_${tag}', 'user:cap_ok_${tag}', 'user', 'cap_ok_${tag}', 600, 500);`
    );
    assert.ok(afterExpCleanup);
    const expExists = Number(await runPsql(`SELECT count(*) FROM public.vault_otps WHERE code_hash = 'h_exp_${tag}';`));
    assert.strictEqual(expExists, 0, 'Expired OTP rows must be cleaned up during issuance');

    // 5.8 Database failure during OTP issuance (capacity reached & constraint error)
    await assert.rejects(
      runPsql(`SELECT public.issue_vault_otp('h_overcap_${tag}', 'user:overcap_${tag}', 'user', 'overcap_${tag}', 600, 1);`),
      /OTP_CAPACITY_REACHED/
    );

    // 5.9 Database failure during rollback (invalid UUID surfaces DB error instead of 'superseded')
    await assert.rejects(
      runPsql(`SELECT public.rollback_vault_otp('user:cap_ok_${tag}', 'not-a-uuid'::uuid);`),
      /invalid input syntax for type uuid/
    );

    // ==========================================================================
    // 6. Monotonic Token Revocation Tests
    // ==========================================================================
    const revSender = `rev_${tag}`;
    const tOlder = '2026-01-01T10:00:00.000Z';
    const tNewer = '2026-01-01T12:00:00.000Z';

    // 6.1 Concurrent revocations preserve greatest timestamp
    const [revR1, revR2] = await Promise.all([
      runPsql(`SELECT public.revoke_vault_tokens_for_sender('${revSender}', '${tOlder}'::timestamptz);`),
      runPsql(`SELECT public.revoke_vault_tokens_for_sender('${revSender}', '${tNewer}'::timestamptz);`),
    ]);
    assert.ok(revR1 && revR2);

    // 6.2 Older timestamp attempting to overwrite newer timestamp
    const revAfterOlder = await runPsql(
      `SELECT extract(epoch from public.revoke_vault_tokens_for_sender('${revSender}', '${tOlder}'::timestamptz))::bigint;`
    );
    const expectedNewerEpoch = Math.floor(Date.parse(tNewer) / 1000);
    assert.strictEqual(Number(revAfterOlder), expectedNewerEpoch, 'Older revocation timestamp must not overwrite newer timestamp');

    const persistedEpoch = Number(
      await runPsql(`SELECT extract(epoch from revoked_at)::bigint FROM public.vault_token_revocations WHERE sender_id = '${revSender}';`)
    );
    assert.strictEqual(persistedEpoch, expectedNewerEpoch, 'Persisted revocation timestamp must remain the greatest timestamp');

    // ==========================================================================
    // 7. Ledger-Based Concurrent Rate Limiting Tests
    // ==========================================================================
    const rlBucket = `otp_verify:pg_${tag}`;

    // 7.1 Five concurrent verification attempts must all be allowed (1..5)
    const fiveResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        runPsql(`SELECT allowed || '|' || COALESCE(attempt_id::TEXT, '') || '|' || attempt_count FROM public.reserve_rate_limit_attempt('${rlBucket}', 300, 5);`)
      )
    );
    const parsedFive = fiveResults.map((line) => {
      const [allowed, attemptId, countStr] = line.split('|');
      return { allowed: allowed === 'true' || allowed === 't', attemptId, count: Number(countStr) };
    });
    assert.ok(parsedFive.every((r) => r.allowed && r.attemptId.length > 0), 'All 5 concurrent attempts must be allowed');
    assert.deepStrictEqual(
      parsedFive.map((r) => r.count).sort((a, b) => a - b),
      [1, 2, 3, 4, 5]
    );

    // 7.2 Sixth concurrent attempt must be rejected
    const sixthLine = await runPsql(
      `SELECT allowed || '|' || COALESCE(attempt_id::TEXT, '') || '|' || attempt_count FROM public.reserve_rate_limit_attempt('${rlBucket}', 300, 5);`
    );
    const [sixthAllowed, sixthId] = sixthLine.split('|');
    assert.ok(sixthAllowed === 'false' || sixthAllowed === 'f', '6th attempt must be rejected');
    assert.strictEqual(sixthId, '', 'Rejected attempt must not insert an attempt_id');

    // 7.3 Successful verification releasing ONLY its own attempt_id preserves other 4 in-flight/failed attempts
    const released = await runPsql(`SELECT public.release_rate_limit_attempt('${parsedFive[0].attemptId}'::uuid);`);
    assert.strictEqual(released, 't');
    const remainingIdsRaw = await runPsql(
      `SELECT id FROM public.vault_rate_limit_attempts WHERE bucket_key = '${rlBucket}' ORDER BY id;`
    );
    const remainingIds = remainingIdsRaw ? remainingIdsRaw.split('\n').filter(Boolean) : [];
    const expectedRemainingIds = parsedFive
      .slice(1)
      .map((r) => r.attemptId)
      .sort();
    assert.deepStrictEqual(
      remainingIds,
      expectedRemainingIds,
      'Releasing one successful attempt must delete only that attempt_id and preserve the other 4'
    );

    // 7.4 Expired rate-limit windows are cleaned up on next reservation
    await runPsql(`
      UPDATE public.vault_rate_limit_attempts
      SET expires_at = now() - interval '5 seconds'
      WHERE bucket_key = '${rlBucket}';
    `);
    const afterExpiryLine = await runPsql(
      `SELECT allowed || '|' || attempt_count FROM public.reserve_rate_limit_attempt('${rlBucket}', 300, 5);`
    );
    assert.strictEqual(afterExpiryLine, 'true|1', 'Expired rate-limit attempts must be cleaned up atomically');

    // 7.5 DB error during reservation/release surfaces explicitly
    await assert.rejects(
      runPsql(`SELECT public.release_rate_limit_attempt('bad-uuid'::uuid);`),
      /invalid input syntax for type uuid/
    );
  } finally {
    await runPsql(`
      DELETE FROM public.saved_reels WHERE creator_id = '${creatorId}';
      DELETE FROM public.creators WHERE id = '${creatorId}';
      DELETE FROM public.webhook_events WHERE event_key = 'mid:${tag}';
      DELETE FROM public.vault_otps WHERE principal_key LIKE 'user:%${tag}';
      DELETE FROM public.vault_token_revocations WHERE sender_id = 'rev_${tag}';
      DELETE FROM public.vault_rate_limit_attempts WHERE bucket_key LIKE 'otp_verify:%${tag}';
    `).catch(() => {});
  }
});
