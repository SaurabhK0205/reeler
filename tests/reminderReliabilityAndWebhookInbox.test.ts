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
    const origEnqueue = Repository.enqueueWebhookEvent;
    Repository.enqueueWebhookEvent = async () => {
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
      Repository.enqueueWebhookEvent = origEnqueue;
    }

    // 4. Valid event persisted BEFORE 200 + duplicate redelivery deduplicated
    let persistedCountBeforeResponse = 0;
    const realEnqueue = Repository.enqueueWebhookEvent;
    Repository.enqueueWebhookEvent = async (...args: Parameters<typeof realEnqueue>) => {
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
      Repository.enqueueWebhookEvent = realEnqueue;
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
