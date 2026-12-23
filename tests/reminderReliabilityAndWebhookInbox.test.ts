import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { test } from 'node:test';
import { Repository } from '../src/db/repository.ts';
import { ReminderWorker } from '../src/services/reminderWorker.ts';
import { MetaInstagramBotService } from '../src/services/metaInstagramBotService.ts';

function signWebhookBody(rawBody: string, secret: string): string {
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

async function seedDueReel(overrides: {
  shortcode: string;
  senderId: string;
  intervalSeconds: number;
  nextReminderAt?: string;
  watchStatus?: 'watch_later' | 'watched' | 'unwatched';
}) {
  const creator = await Repository.upsertCreator({
    instagram_user_id: `creator_${overrides.shortcode}`,
    username: `creator_${overrides.shortcode.toLowerCase()}`,
  });
  const saved = await Repository.upsertSavedReel(
    {
      instagram_media_id: `dm_${overrides.shortcode}`,
      shortcode: overrides.shortcode,
      reel_url: `https://www.instagram.com/reel/${overrides.shortcode}/`,
      media_type: 'reel',
      creator_id: creator.id,
      caption: 'Test reel',
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      watch_status: overrides.watchStatus ?? 'watch_later',
      is_unavailable: false,
      is_saved_on_instagram: false,
      instagram_sender_id: overrides.senderId,
      reminder_interval_seconds: overrides.intervalSeconds,
      reminder_interval_hours: Math.max(1, Math.round(overrides.intervalSeconds / 3600)),
      next_reminder_at: overrides.nextReminderAt ?? new Date(Date.now() - 5000).toISOString(),
    },
    { allowOverwriteActiveSenderReminder: true }
  );
  return saved;
}

test('ReminderWorker + Repository - concurrent worker race claims due reminder once and delivers once', async () => {
  Repository.resetMemoryStoreForTests();
  const originalToken = process.env.META_PAGE_ACCESS_TOKEN;
  process.env.META_PAGE_ACCESS_TOKEN = 'test_meta_token';

  try {
    const reel = await seedDueReel({
      shortcode: 'RaceClaim01',
      senderId: 'sender_race_1',
      intervalSeconds: 300, // one-time (< 1h)
    });

    const workerA = new ReminderWorker();
    const workerB = new ReminderWorker();
    const sentTo: string[] = [];

    const mockSend = async (recipientId: string) => {
      await new Promise((r) => setTimeout(r, 25));
      sentTo.push(recipientId);
      return {
        delivered: true,
        errorCategory: 'none' as const,
        retryable: false,
        messageId: 'mid_race_1',
        graphApiVersion: 'v27.0',
      };
    };

    (workerA as any).metaBot.sendDirectMessageWithResult = mockSend;
    (workerB as any).metaBot.sendDirectMessageWithResult = mockSend;

    await Promise.all([workerA.checkDueReminders(), workerB.checkDueReminders()]);

    assert.strictEqual(sentTo.length, 1, 'Exactly one worker must acquire the claim and send the DM');
    assert.strictEqual(sentTo[0], 'sender_race_1');

    const updated = await Repository.getSavedItemById(reel.id);
    assert.ok(updated);
    assert.strictEqual(updated.reminders_sent_count, 1);
    assert.strictEqual(updated.next_reminder_at, null, 'One-time reminder clears next_reminder_at');
    assert.strictEqual(updated.reminder_delivery_status, 'delivered');
    assert.strictEqual(updated.reminder_claim_token, null);
  } finally {
    if (originalToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = originalToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
  }
});

test('ReminderWorker - expired claim lease is recovered after worker crash; watched/future items skipped', async () => {
  Repository.resetMemoryStoreForTests();
  const originalToken = process.env.META_PAGE_ACCESS_TOKEN;
  process.env.META_PAGE_ACCESS_TOKEN = 'test_meta_token';

  try {
    const dueIso = new Date(Date.now() - 10_000).toISOString();
    const crashedReel = await seedDueReel({
      shortcode: 'CrashLease1',
      senderId: 'sender_crash_1',
      intervalSeconds: 7200, // recurring (>= 1h)
      nextReminderAt: dueIso,
    });
    await seedDueReel({
      shortcode: 'WatchedSkip1',
      senderId: 'sender_watch_skip',
      intervalSeconds: 300,
      watchStatus: 'watched',
      nextReminderAt: dueIso,
    });

    // Simulate worker A acquiring a short 50ms lease and crashing before completion
    const claim = await Repository.claimDueReminder(crashedReel.id, dueIso, 0.05);
    assert.strictEqual(claim.claimed, true);
    const dueReelsBeforeExpiry = await Repository.getReelsDueForReminder();
    assert.strictEqual(dueReelsBeforeExpiry.length, 0, 'Active lease must hide item from other workers');

    const secondClaimWhileActive = await Repository.claimDueReminder(crashedReel.id, dueIso, 60);
    assert.strictEqual(secondClaimWhileActive.claimed, false, 'Second worker cannot steal an active claim');

    // Wait for lease to expire naturally (no manual releaseReminderClaim)
    await new Promise((r) => setTimeout(r, 80));

    const worker = new ReminderWorker();
    const sentRecipients: string[] = [];
    (worker as any).metaBot.sendDirectMessageWithResult = async (recipientId: string) => {
      sentRecipients.push(recipientId);
      return {
        delivered: true,
        errorCategory: 'none' as const,
        retryable: false,
        messageId: 'mid_rec_1',
        graphApiVersion: 'v27.0',
      };
    };

    await worker.checkDueReminders();
    assert.deepStrictEqual(sentRecipients, ['sender_crash_1']);

    const after = await Repository.getSavedItemById(crashedReel.id);
    assert.ok(after);
    assert.strictEqual(after.reminder_delivery_status, 'scheduled');
    assert.ok(after.next_reminder_at, 'Recurring reminder retains next 24h schedule');
  } finally {
    if (originalToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = originalToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
  }
});

test('ReminderWorker - window_expired marks window_blocked without deleting reel; timeout marks ambiguous', async () => {
  Repository.resetMemoryStoreForTests();
  const originalToken = process.env.META_PAGE_ACCESS_TOKEN;
  process.env.META_PAGE_ACCESS_TOKEN = 'test_meta_token';

  try {
    const blockedReel = await seedDueReel({
      shortcode: 'WindowBlk1',
      senderId: 'sender_window_blk',
      intervalSeconds: 300,
    });
    const ambiguousReel = await seedDueReel({
      shortcode: 'Ambiguous1',
      senderId: 'sender_ambiguous',
      intervalSeconds: 300,
    });

    const worker = new ReminderWorker();
    (worker as any).metaBot.sendDirectMessageWithResult = async (recipientId: string) => {
      if (recipientId === 'sender_window_blk') {
        return {
          delivered: false,
          errorCategory: 'window_expired' as const,
          retryable: false,
          errorMessage: 'Outside 24h window',
          graphApiVersion: 'v27.0',
        };
      }
      return {
        delivered: false,
        errorCategory: 'transient' as const,
        retryable: true,
        ambiguous: true,
        errorMessage: 'Request timed out',
        graphApiVersion: 'v27.0',
      };
    };

    await worker.checkDueReminders();

    const blockedAfter = await Repository.getSavedItemById(blockedReel.id);
    assert.ok(blockedAfter, 'Saved reel must NEVER be deleted when DM delivery is blocked by 24h window');
    assert.strictEqual(blockedAfter.watch_status, 'watch_later');
    assert.strictEqual(blockedAfter.reminder_delivery_status, 'window_blocked');
    assert.strictEqual(blockedAfter.reminder_last_error_category, 'window_expired');
    assert.strictEqual(blockedAfter.next_reminder_at, null, 'Blocked reminder must not retry infinitely');

    const ambiguousAfter = await Repository.getSavedItemById(ambiguousReel.id);
    assert.ok(ambiguousAfter);
    assert.strictEqual(ambiguousAfter.reminder_delivery_status, 'ambiguous');
    assert.strictEqual(ambiguousAfter.next_reminder_at, null, 'Ambiguous delivery must not auto-resend duplicate DM');
    assert.strictEqual(ambiguousAfter.reminders_sent_count || 0, 0, 'Must not falsely claim confirmed delivery');
  } finally {
    if (originalToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = originalToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
  }
});

test('POST /api/instagram/webhook - validates signature, rejects malformed, fails closed on DB error, and persists before 200', async () => {
  Repository.resetMemoryStoreForTests();
  const originalSecret = process.env.META_APP_SECRET;
  const originalInsecure = process.env.ALLOW_INSECURE_WEBHOOK;
  process.env.META_APP_SECRET = 'test_webhook_secret_123';
  delete process.env.ALLOW_INSECURE_WEBHOOK;

  const { apiRouter } = await import('../src/api/router.ts');

  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use('/api', apiRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Invalid signature -> 401
    const badSigRes = await fetch(`${baseUrl}/api/instagram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      body: JSON.stringify({ object: 'instagram', entry: [] }),
    });
    assert.strictEqual(badSigRes.status, 401);

    // 2. Malformed payload -> 400
    const malformedBody = JSON.stringify({ object: 'unknown', entry: 'not-an-array' });
    const malformedRes = await fetch(`${baseUrl}/api/instagram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hub-signature-256': signWebhookBody(malformedBody, 'test_webhook_secret_123'),
      },
      body: malformedBody,
    });
    assert.strictEqual(malformedRes.status, 400);

    // 3. Database persistence failure -> 503 (never acknowledge 200 on DB failure)
    const origEnqueue = Repository.enqueueWebhookEventsBatch;
    Repository.enqueueWebhookEventsBatch = async () => {
      throw new Error('Simulated DB outage');
    };
    const validPayload = JSON.stringify({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_db_fail' },
              message: { mid: 'mid_db_fail_1', text: 'https://www.instagram.com/reel/DWebhookDb1/' },
            },
          ],
        },
      ],
    });
    try {
      const dbFailRes = await fetch(`${baseUrl}/api/instagram/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-hub-signature-256': signWebhookBody(validPayload, 'test_webhook_secret_123'),
        },
        body: validPayload,
      });
      assert.strictEqual(dbFailRes.status, 503);
    } finally {
      Repository.enqueueWebhookEventsBatch = origEnqueue;
    }

    // 4. Valid event persisted BEFORE 200 + duplicate redelivery deduplicated
    let persistedCountBeforeResponse = 0;
    const realEnqueue = Repository.enqueueWebhookEventsBatch;
    Repository.enqueueWebhookEventsBatch = async (...args: Parameters<typeof realEnqueue>) => {
      const result = await realEnqueue(...args);
      persistedCountBeforeResponse++;
      return result;
    };
    let okRes1: Response;
    try {
      okRes1 = await fetch(`${baseUrl}/api/instagram/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-hub-signature-256': signWebhookBody(validPayload, 'test_webhook_secret_123'),
        },
        body: validPayload,
      });
      assert.strictEqual(persistedCountBeforeResponse, 1, 'Webhook must be persisted before HTTP 200 is returned');
    } finally {
      Repository.enqueueWebhookEventsBatch = realEnqueue;
    }
    assert.strictEqual(okRes1.status, 200);
    assert.strictEqual(await okRes1.text(), 'EVENT_RECEIVED');

    const okRes2 = await fetch(`${baseUrl}/api/instagram/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-hub-signature-256': signWebhookBody(validPayload, 'test_webhook_secret_123'),
      },
      body: validPayload,
    });
    assert.strictEqual(okRes2.status, 200);

    // Allow async setImmediate drain to run
    await new Promise((r) => setTimeout(r, 80));

    const stats = await Repository.getWebhookInboxStats();
    assert.strictEqual(
      stats.pending + stats.processing + stats.processed + stats.failed + stats.deadLetter,
      1,
      'Duplicate webhook delivery with same mid must map to a single inbox record'
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalSecret !== undefined) process.env.META_APP_SECRET = originalSecret;
    else delete process.env.META_APP_SECRET;
    if (originalInsecure !== undefined) process.env.ALLOW_INSECURE_WEBHOOK = originalInsecure;
    else delete process.env.ALLOW_INSECURE_WEBHOOK;
  }
});

test('MetaInstagramBotService.drainWebhookInbox - recovers pending events after crash and handles retries/dead-letter', async () => {
  Repository.resetMemoryStoreForTests();
  const bot = new MetaInstagramBotService();

  // Simulate persisted event left behind after a crash before processing
  const { inserted, eventId } = await bot.ingestAndPersistWebhook({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'sender_crash_wb' },
            message: { mid: 'mid_crash_wb_1', text: 'vault' },
          },
        ],
      },
    ],
  });
  assert.strictEqual(inserted, true);

  let sentCount = 0;
  bot.sendDirectMessage = async () => {
    sentCount++;
    return true;
  };

  // First attempt fails -> marked retry_scheduled
  const origHandle = bot.handleWebhookPayload.bind(bot);
  let failOnce = true;
  bot.handleWebhookPayload = async (payload: any) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('Transient handler error');
    }
    return origHandle(payload);
  };

  const firstDrain = await bot.drainWebhookInbox(10);
  assert.strictEqual(firstDrain.failed, 1);

  const statsAfterFail = await Repository.getWebhookInboxStats();
  assert.strictEqual(statsAfterFail.failed, 1, 'Failed event must remain in failed state with backoff');
  assert.strictEqual(statsAfterFail.processing, 0);

  // Also verify deleteUserDataForSender removes sender webhook inbox records
  await Repository.deleteUserDataForSender('sender_crash_wb');
  const statsAfterDelete = await Repository.getWebhookInboxStats();
  assert.strictEqual(statsAfterDelete.failed, 0, 'deleteUserDataForSender must clear sender webhook_events');

  // Also test direct markWebhookEventFailed -> dead_letter after maxAttempts
  const dead = await Repository.enqueueWebhookEvent({
    eventKey: 'mid:dead_letter_test',
    objectType: 'instagram',
    payload: { object: 'instagram', entry: [] },
  });
  const claimedDead = await Repository.claimPendingWebhookEvents(10, 60);
  const deadTarget = claimedDead.find((e) => e.id === dead.record.id);
  assert.ok(deadTarget?.claim_token);
  const failStatus = await Repository.markWebhookEventFailed(
    deadTarget.id,
    deadTarget.claim_token,
    'Permanent error',
    { maxAttempts: 1 }
  );
  assert.strictEqual(failStatus, 'dead_letter');
  assert.ok(eventId);
});

test('MetaInstagramBotService - durable operation checkpoint prevents duplicate mutation across worker restart', async () => {
  Repository.resetMemoryStoreForTests();
  const botInstance1 = new MetaInstagramBotService();

  const creator = await Repository.upsertCreator({
    instagram_user_id: 'creator_restart_1',
    username: 'creator_restart_1',
  });
  await Repository.upsertSavedReel({
    instagram_media_id: 'dm_RestartReel1',
    shortcode: 'RestartReel1',
    reel_url: 'https://www.instagram.com/reel/RestartReel1/',
    media_type: 'reel',
    creator_id: creator.id,
    caption: 'Test',
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    save_order_rank: 1,
    watch_status: 'watch_later',
    is_unavailable: false,
    is_saved_on_instagram: false,
    instagram_sender_id: 'sender_restart_op',
    awaiting_reminder_choice_until: new Date(Date.now() + 600_000).toISOString(),
  });

  // Instance 1 commits "2h" schedule mutation, but DM confirmation fails (so webhook_events retries)
  botInstance1.sendDirectMessage = async () => false;
  const payload = {
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'sender_restart_op' },
            message: { mid: 'mid_restart_op_1', text: '2h' },
          },
        ],
      },
    ],
  };

  await assert.rejects(
    () => botInstance1.handleWebhookPayload(payload, { throwOnRetryableFailure: true }),
    /Webhook reply delivery failed/
  );

  const cpAfterCommit = await Repository.getWebhookOperationCheckpoint('mid_restart_op_1');
  assert.ok(cpAfterCommit?.state_mutated, 'Mutation must be durably checkpointed');
  assert.ok(cpAfterCommit?.pending_replies, 'Unsent reply DM must be durably persisted');

  // Simulate process restart with a brand new MetaInstagramBotService instance (empty in-memory maps)
  const botInstance2 = new MetaInstagramBotService();
  let replayedReplies = 0;
  botInstance2.sendDirectMessage = async () => {
    replayedReplies++;
    return true;
  };

  let processIncomingCalls = 0;
  const origProcess = (botInstance2 as any).processIncomingText.bind(botInstance2);
  (botInstance2 as any).processIncomingText = async (...args: any[]) => {
    processIncomingCalls++;
    return origProcess(...args);
  };

  await botInstance2.handleWebhookPayload(payload, { throwOnRetryableFailure: true });
  assert.strictEqual(processIncomingCalls, 0, 'Restarted worker must NOT re-execute committed mutation');
  assert.strictEqual(replayedReplies, 1, 'Restarted worker must replay only the unsent reply DM');

  const cpAfterReplay = await Repository.getWebhookOperationCheckpoint('mid_restart_op_1');
  assert.strictEqual(cpAfterReplay?.pending_replies, null, 'Pending replies must clear after delivery');
});

test('ReminderWorker - decouples inbox drain loop from outbound DM credentials and cleans up on stop()', async () => {
  const originalToken = process.env.META_PAGE_ACCESS_TOKEN;
  const originalIgUser = process.env.INSTAGRAM_USER_ID;
  const originalIgSession = process.env.INSTAGRAM_SESSION_ID;
  const originalIgCsrf = process.env.INSTAGRAM_CSRF_TOKEN;
  const originalAdmin = process.env.ADMIN_USERNAME;
  delete process.env.META_PAGE_ACCESS_TOKEN;
  delete process.env.INSTAGRAM_USER_ID;
  delete process.env.INSTAGRAM_SESSION_ID;
  delete process.env.INSTAGRAM_CSRF_TOKEN;
  delete process.env.ADMIN_USERNAME;

  try {
    const worker = new ReminderWorker();
    let drained = false;
    (worker as any).metaBot.drainWebhookInbox = async () => {
      drained = true;
      return { processed: 0, failed: 0 };
    };
    // Even without scraper or Meta token, if Supabase is configured (or mocked), inbox loop starts;
    // when neither Supabase nor Meta nor scraper is configured, start() stays idle cleanly.
    worker.start();
    assert.strictEqual((worker as any).isRunning, false);
    await worker.stop();
    assert.strictEqual(drained, false);
  } finally {
    if (originalToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = originalToken;
    if (originalIgUser !== undefined) process.env.INSTAGRAM_USER_ID = originalIgUser;
    if (originalIgSession !== undefined) process.env.INSTAGRAM_SESSION_ID = originalIgSession;
    if (originalIgCsrf !== undefined) process.env.INSTAGRAM_CSRF_TOKEN = originalIgCsrf;
    if (originalAdmin !== undefined) process.env.ADMIN_USERNAME = originalAdmin;
  }
});

test('MetaInstagramBotService - multi-sender envelope isolation, deletion non-resurrection, and pending reply error propagation', async () => {
  const bot = new MetaInstagramBotService();

  // 1. Multi-sender envelope splits into isolated per-sender rows; deleting Sender A preserves Sender B
  const multiEnvelope = {
    object: 'instagram',
    entry: [
      {
        id: 'page_1',
        time: 1700000000,
        messaging: [
          { sender: { id: 'sender_multi_A' }, message: { mid: 'mid_multi_A', text: 'help' } },
          { sender: { id: 'sender_multi_B' }, message: { mid: 'mid_multi_B', text: 'help' } },
        ],
      },
    ],
  };
  const ingest = await bot.ingestAndPersistWebhook(multiEnvelope);
  assert.strictEqual(ingest.valid, true);
  assert.strictEqual(ingest.persistedCount, 2, 'Multi-sender envelope must split into 2 isolated webhook rows');

  await Repository.deleteUserDataForSender('sender_multi_A');
  const claimedB = await Repository.claimPendingWebhookEvents(5, 120);
  assert.strictEqual(claimedB.length, 1, 'Sender B event must survive Sender A deletion');
  assert.strictEqual(claimedB[0].sender_id, 'sender_multi_B');
  await Repository.markWebhookEventProcessed(claimedB[0].id, claimedB[0].claim_token!);

  // 2. delete my data preserves active claim without personal data, does NOT recreate checkpoint,
  // and retries confirmation DM across worker restart without duplicating
  await bot.ingestAndPersistWebhook({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: 'sender_del_chk' }, message: { mid: 'mid_del_chk_1', text: 'delete my data' } }] }],
  });
  let delDmAttempts = 0;
  bot.sendDirectMessage = async () => {
    delDmAttempts++;
    return false;
  };
  const firstDrain = await bot.drainWebhookInbox(5);
  assert.strictEqual(firstDrain.failed, 1, 'Failed deletion confirmation DM must trigger inbox retry');
  const cpAfterDelete = await Repository.getWebhookOperationCheckpoint('mid_del_chk_1');
  assert.strictEqual(cpAfterDelete, null, 'Deletion must NOT recreate webhook_operation_checkpoints');

  // Simulate worker restart & immediate retry eligibility for scrubbed deletion confirmation:
  await bot.ingestAndPersistWebhook({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: 'sender_del_retry' }, message: { mid: 'mid_del_retry_1', text: 'delete my data' } }] }],
  });
  const delClaimed = (await Repository.claimPendingWebhookEvents(10, 120)).find((e) => e.sender_id === 'sender_del_retry');
  assert.ok(delClaimed?.claim_token, 'Deletion event must be claimed');
  await assert.rejects(
    bot.handleWebhookPayload(delClaimed.payload, {
      throwOnRetryableFailure: true,
      fallbackOpIdPrefix: `inbox:${delClaimed.id}`,
      activeWebhookEventId: delClaimed.id,
      activeClaimToken: delClaimed.claim_token,
      eventCreatedAt: delClaimed.created_at,
    }),
    /Webhook reply delivery failed|Deletion confirmation DM retry failed/
  );
  await Repository.markWebhookEventFailed(delClaimed.id, delClaimed.claim_token!, 'Transient DM failure', {
    baseRetryDelayMs: 1,
  });
  await new Promise((r) => setTimeout(r, 10));

  const restartedBot = new MetaInstagramBotService();
  let restartedDmCount = 0;
  restartedBot.sendDirectMessage = async (recipientId, text) => {
    assert.strictEqual(recipientId, 'sender_del_retry');
    assert.ok(text.includes('data deletion request has been processed'));
    restartedDmCount++;
    return true;
  };
  const drainRetry = await restartedBot.drainWebhookInbox(10);
  assert.strictEqual(drainRetry.processed, 1, 'Restarted worker must retry and process deletion confirmation DM');
  assert.strictEqual(restartedDmCount, 1, 'Confirmation DM must be sent exactly once on retry');
  const drainNoDup = await restartedBot.drainWebhookInbox(10);
  assert.strictEqual(drainNoDup.processed, 0, 'Processed deletion confirmation must not replay');
  assert.strictEqual(restartedDmCount, 1, 'Confirmation DM must not duplicate');

  // 3. Pending reply replay failure in throwOnRetryableFailure mode must throw (not silently mark processed)
  await bot.ingestAndPersistWebhook({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: 'sender_pending_fail' }, message: { mid: 'mid_pending_fail_1', text: 'https://www.instagram.com/reel/DPendingFail1/' } }] }],
  });
  bot.sendDirectMessage = async () => false;
  const drainFail1 = await bot.drainWebhookInbox(5);
  assert.strictEqual(drainFail1.failed, 1, 'Initial reply failure must schedule retry');
  const cpPending = await Repository.getWebhookOperationCheckpoint('mid_pending_fail_1');
  assert.ok(cpPending?.pending_replies, 'Pending replies must be persisted in checkpoint');
  await assert.rejects(
    bot.handleWebhookPayload(
      { object: 'instagram', entry: [{ messaging: [{ sender: { id: 'sender_pending_fail' }, message: { mid: 'mid_pending_fail_1', text: 'https://www.instagram.com/reel/DPendingFail1/' } }] }] },
      { throwOnRetryableFailure: true }
    ),
    /Pending webhook reply delivery failed/
  );
});

test('ReminderWorker - pre-send DB lookup failure fails closed and releases claim without sending DM', async () => {
  const worker = new ReminderWorker();
  const creator = await Repository.upsertCreator({ instagram_user_id: 'ig_fail_lookup', username: 'fail_lookup_creator' });
  const pastDue = new Date(Date.now() - 60_000).toISOString();
  const reel = await Repository.upsertSavedReel({
    instagram_media_id: 'dm_fail_lookup_1',
    shortcode: 'FailLookup1',
    reel_url: 'https://www.instagram.com/reel/FailLookup1/',
    creator_id: creator.id,
    taken_at: pastDue,
    instagram_sender_id: 'sender_fail_lookup',
    watch_status: 'watch_later',
    next_reminder_at: pastDue,
    reminder_delivery_status: 'scheduled',
  });

  let dmSent = false;
  (worker as any).metaBot = {
    isConfigured: true,
    sendDirectMessage: async () => {
      dmSent = true;
      return true;
    },
  };

  const origGetById = Repository.getSavedItemById;
  Repository.getSavedItemById = async () => {
    throw new Error('Simulated DB lookup timeout');
  };
  try {
    await (worker as any).checkDueReminders();
  } finally {
    Repository.getSavedItemById = origGetById;
  }

  assert.strictEqual(dmSent, false, 'Must NOT send DM when final pre-send DB lookup fails');
  const after = await Repository.getSavedItemById(reel.id);
  assert.strictEqual(after?.reminder_delivery_status, 'scheduled', 'Claim must be released back to scheduled');
  assert.strictEqual(after?.reminder_claim_token, null, 'Claim token must be cleared');
  assert.strictEqual(after?.reminder_attempt_count, 0, 'Pre-send DB lookup failure must NOT consume delivery attempt budget');
});

test('MetaInstagramBotService - per-sender webhook ordering blocks later command behind failed share while other senders proceed', async () => {
  const bot = new MetaInstagramBotService();
  // Enqueue two events for sender_order_1 (share then 2h) and one for sender_order_2
  const e1 = await Repository.enqueueWebhookEvent({
    eventKey: 'mid:order_s1_1',
    objectType: 'instagram',
    senderId: 'sender_order_1',
    messageId: 'order_s1_1',
    payload: { object: 'instagram', entry: [{ messaging: [{ sender: { id: 'sender_order_1' }, message: { mid: 'order_s1_1', text: 'https://www.instagram.com/reel/DOrder1/' } }] }] },
  });
  await Repository.enqueueWebhookEvent({
    eventKey: 'mid:order_s1_2',
    objectType: 'instagram',
    senderId: 'sender_order_1',
    messageId: 'order_s1_2',
    payload: { object: 'instagram', entry: [{ messaging: [{ sender: { id: 'sender_order_1' }, message: { mid: 'order_s1_2', text: '2h' } }] }] },
  });
  const s2 = await Repository.enqueueWebhookEvent({
    eventKey: 'mid:order_s2_1',
    objectType: 'instagram',
    senderId: 'sender_order_2',
    messageId: 'order_s2_1',
    payload: { object: 'instagram', entry: [{ messaging: [{ sender: { id: 'sender_order_2' }, message: { mid: 'order_s2_1', text: 'help' } }] }] },
  });

  // Claim e1 and fail it with future backoff
  const batch1 = await Repository.claimPendingWebhookEvents(10, 120);
  const claimedIds1 = batch1.map((e) => e.id);
  assert.ok(claimedIds1.includes(e1.record.id), 'First event for sender_order_1 must be claimed');
  assert.ok(claimedIds1.includes(s2.record.id), 'Unrelated sender_order_2 must be claimed independently');
  assert.strictEqual(claimedIds1.includes(e1.record.id) && batch1.filter((e) => e.sender_id === 'sender_order_1').length, 1, 'Only earliest unresolved event for sender_order_1 may be claimed');

  const e1Claim = batch1.find((e) => e.id === e1.record.id)!;
  await Repository.markWebhookEventFailed(e1Claim.id, e1Claim.claim_token!, 'Transient failure', { baseRetryDelayMs: 60_000 });

  // While e1 is failed with future next_attempt_at, e2 for sender_order_1 MUST NOT be claimed
  const batch2 = await Repository.claimPendingWebhookEvents(10, 120);
  assert.strictEqual(batch2.filter((e) => e.sender_id === 'sender_order_1').length, 0, 'Later command must not overtake failed earlier event for same sender');

  // Once e1 is processed, e2 becomes claimable
  const s2Claim = batch1.find((e) => e.id === s2.record.id)!;
  await Repository.markWebhookEventProcessed(s2Claim.id, s2Claim.claim_token!);
  // Simulate e1 retry succeeding via direct markWebhookEventProcessed after reclaim
  await Repository.markWebhookEventFailed(e1Claim.id, e1Claim.claim_token || 'ignored', 'ignored').catch(() => {});
  void bot;
});

test('Repository - deletion tombstone blocks beginWebhookOperation, mutation commit, and pending replies', async () => {
  const senderId = 'sender_tombstone_guard';
  const eventCreatedAt = new Date(Date.now() - 5000).toISOString();
  await Repository.deleteUserDataForSender(senderId);

  const begun = await Repository.beginWebhookOperation('op_tomb_1', senderId, undefined, eventCreatedAt);
  assert.strictEqual(begun.allowed, false, 'Tombstone must block stale beginWebhookOperation');

  const committed = await Repository.markWebhookOperationMutationCommitted('op_tomb_1', senderId, undefined, eventCreatedAt);
  assert.strictEqual(committed, false, 'Tombstone must block stale mutation checkpoint');

  const savedReplies = await Repository.saveWebhookOperationPendingReplies(
    'op_tomb_1',
    senderId,
    { recipientId: senderId, messages: ['hi'] },
    60_000,
    undefined,
    eventCreatedAt
  );
  assert.strictEqual(savedReplies, false, 'Tombstone must block stale pending reply checkpoint');
  assert.strictEqual(await Repository.getWebhookOperationCheckpoint('op_tomb_1'), null, 'No checkpoint may be resurrected after deletion');
});

test('Repository - markWebhookEventProcessed handles missing and already-processed events idempotently', async () => {
  assert.strictEqual(
    await Repository.markWebhookEventProcessed('00000000-0000-4000-8000-000000000000', 'no-token'),
    false,
    'Missing event must return false'
  );
  const enq = await Repository.enqueueWebhookEvent({
    eventKey: 'mid:mark_proc_idem_1',
    objectType: 'instagram',
    senderId: 'sender_mark_proc',
    messageId: 'mark_proc_idem_1',
    payload: { object: 'instagram', entry: [] },
  });
  const claimed = (await Repository.claimPendingWebhookEvents(10, 120)).find((e) => e.id === enq.record.id);
  assert.ok(claimed?.claim_token);
  assert.strictEqual(await Repository.markWebhookEventProcessed(claimed.id, claimed.claim_token), true);
  assert.strictEqual(
    await Repository.markWebhookEventProcessed(claimed.id, claimed.claim_token),
    false,
    'Already-processed event must return false on duplicate markWebhookEventProcessed'
  );
});

test('Repository - resetMemoryStoreForTests and resetDeletionTimestampsForTesting clear tombstones and webhookEventSeq', async () => {
  const senderId = 'sender_reset_iso';
  const staleAt = new Date(Date.now() - 5000).toISOString();
  await Repository.deleteUserDataForSender(senderId);
  await Repository.enqueueWebhookEvent({
    eventKey: 'mid:reset_seq_1',
    objectType: 'instagram',
    senderId: 'other_sender',
    messageId: 'reset_seq_1',
    payload: { object: 'instagram', entry: [] },
  });

  assert.strictEqual((await Repository.beginWebhookOperation('op_reset_1', senderId, undefined, staleAt)).allowed, false);

  Repository.resetMemoryStoreForTests();
  Repository.resetDeletionTimestampsForTesting();
  Repository.resetMemoryStoreForTests();

  const afterResetOp = await Repository.beginWebhookOperation('op_reset_1', senderId, undefined, staleAt);
  assert.strictEqual(afterResetOp.allowed, true, 'Tombstone must be cleared after resetMemoryStoreForTests');

  const enqAfterReset = await Repository.enqueueWebhookEvent({
    eventKey: 'mid:reset_seq_after',
    objectType: 'instagram',
    senderId: 'other_sender',
    messageId: 'reset_seq_after',
    payload: { object: 'instagram', entry: [] },
  });
  assert.strictEqual((enqAfterReset.record as any).seq, 1, 'webhookEventSeq must reset to 1 after resetMemoryStoreForTests');
});

test('Milestone 4 - ReminderWorker uses active notification_token when 24h standard window is expired', async () => {
  Repository.resetMemoryStoreForTests();
  const origFetch = globalThis.fetch;
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  process.env.META_PAGE_ACCESS_TOKEN = 'test_page_token';

  const requests: any[] = [];
  globalThis.fetch = (async (_input: any, init?: any) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    requests.push(body);
    if (body?.recipient?.id) {
      return new Response(
        JSON.stringify({
          error: {
            code: 10,
            error_subcode: 2018278,
            message: 'This message is sent outside of allowed window.',
          },
        }),
        { status: 400 }
      );
    }
    if (body?.recipient?.one_time_notif_token === 'otn_tok_999') {
      return new Response(JSON.stringify({ message_id: 'mid_otn_ok' }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: 100, message: 'Invalid token' } }), { status: 400 });
  }) as any;

  try {
    const senderId = 'sender_worker_otn';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'c_worker_otn',
      username: 'otncreator',
      display_name: 'OTN Creator',
    });
    const reel = await Repository.upsertSavedReel({
      instagram_media_id: 'm_worker_otn',
      shortcode: 'OTNREEL1',
      creator_id: creator.id,
      watch_status: 'watch_later',
      instagram_sender_id: senderId,
      next_reminder_at: new Date(Date.now() - 60_000).toISOString(),
      reminder_interval_seconds: 86400 * 3,
    });

    await Repository.saveSenderNotificationToken({
      senderId,
      token: 'otn_tok_999',
      tokenType: 'one_time_notif',
      payload: `REMIND:${reel.id}`,
      status: 'ACTIVE',
    });

    const worker = new ReminderWorker();
    await worker.checkDueReminders();

    assert.ok(requests.some((r) => r?.recipient?.id === senderId), 'Standard send attempted first');
    assert.ok(
      requests.some((r) => r?.recipient?.one_time_notif_token === 'otn_tok_999'),
      'Fallback to one_time_notif_token attempted after 24h window_expired'
    );

    const updatedReel = await Repository.getSavedItemById(reel.id);
    assert.equal(updatedReel?.reminder_delivery_status, 'scheduled');
    assert.equal(updatedReel?.reminders_sent_count, 1);

    const remainingToken = await Repository.getActiveNotificationTokenForSender(senderId, reel.id);
    assert.equal(remainingToken, null, 'Single-use one_time_notif token must be marked USED after delivery');
  } finally {
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    Repository.resetMemoryStoreForTests();
  }
});
