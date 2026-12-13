import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execFileAsync = promisify(execFile);
const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim();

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
    t.skip('Set TEST_DATABASE_URL to an isolated test PostgreSQL database to run real PG concurrency tests');
    return;
  }

  // Provision full schema cleanly in an isolated test database
  await execFileAsync('psql', [TEST_DB_URL, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', 'schema.sql']);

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

    // 5. Concurrent rate-limit counter increments atomically without lost updates
    const [rlA, rlB, rlC] = await Promise.all([
      runPsql(`SELECT attempt_count FROM public.record_rate_limit_attempt('otp_verify:${tag}', 300);`),
      runPsql(`SELECT attempt_count FROM public.record_rate_limit_attempt('otp_verify:${tag}', 300);`),
      runPsql(`SELECT attempt_count FROM public.record_rate_limit_attempt('otp_verify:${tag}', 300);`),
    ]);
    const counts = [Number(rlA), Number(rlB), Number(rlC)].sort((a, b) => a - b);
    assert.deepStrictEqual(counts, [1, 2, 3], 'Concurrent rate-limit attempts must increment atomically to 1, 2, 3');
  } finally {
    await runPsql(`
      DELETE FROM public.saved_reels WHERE creator_id = '${creatorId}';
      DELETE FROM public.creators WHERE id = '${creatorId}';
      DELETE FROM public.webhook_events WHERE event_key = 'mid:${tag}';
      DELETE FROM public.vault_otps WHERE principal_key = 'user:sender_${tag}';
      DELETE FROM public.vault_rate_limits WHERE bucket_key = 'otp_verify:${tag}';
    `).catch(() => {});
  }
});
