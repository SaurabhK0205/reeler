import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../src/server.ts';
import { Repository } from '../src/db/repository.ts';
import { MetaInstagramBotService } from '../src/services/metaInstagramBotService.ts';
import { ReminderWorker } from '../src/services/reminderWorker.ts';
import {
  SenderReminderSchedulerController,
  type AlarmStorageAdapter,
} from '../src/services/senderReminderScheduler.ts';
import { isRelativeDurationExpression } from '../src/utils/duration.ts';
import { runWithReminderSchedulerSync } from '../src/utils/workerContext.ts';

class InMemoryAlarmStorage implements AlarmStorageAdapter {
  private kv = new Map<string, unknown>();
  private alarmMs: number | null = null;
  public setAlarmHistory: number[] = [];
  public deleteAlarmCount = 0;
  public deleteAllCount = 0;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.kv.get(key) as T | undefined;
  }

  async put<T = unknown>(key: string, value: T): Promise<void> {
    if (value === undefined) {
      this.kv.delete(key);
    } else {
      this.kv.set(key, value);
    }
  }

  async deleteAll(): Promise<void> {
    this.deleteAllCount++;
    this.kv.clear();
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmMs;
  }

  async setAlarm(scheduledTime: number): Promise<void> {
    this.alarmMs = scheduledTime;
    this.setAlarmHistory.push(scheduledTime);
  }

  async deleteAlarm(): Promise<void> {
    this.deleteAlarmCount++;
    this.alarmMs = null;
  }
}

async function withIsolatedMemoryStore<T>(fn: () => Promise<T>): Promise<T> {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  const prevToken = process.env.META_PAGE_ACCESS_TOKEN;
  const prevProxy = process.env.METADATA_PROXY_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.METADATA_PROXY_URL;
  process.env.META_PAGE_ACCESS_TOKEN = 'secret_test_meta_token_never_log';
  Repository.resetMemoryStoreForTests();
  try {
    return await fn();
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    else delete process.env.SUPABASE_URL;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (prevAnon !== undefined) process.env.SUPABASE_ANON_KEY = prevAnon;
    else delete process.env.SUPABASE_ANON_KEY;
    if (prevToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = prevToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (prevProxy !== undefined) process.env.METADATA_PROXY_URL = prevProxy;
    else delete process.env.METADATA_PROXY_URL;
    Repository.resetMemoryStoreForTests();
  }
}

function createControllerHarness(
  storageBySender: Map<string, InMemoryAlarmStorage>,
  nowFn = () => Date.now(),
) {
  const controllers = new Map<string, SenderReminderSchedulerController>();
  const worker = new ReminderWorker();

  const getController = (senderId: string): SenderReminderSchedulerController => {
    let storage = storageBySender.get(senderId);
    if (!storage) {
      storage = new InMemoryAlarmStorage();
      storageBySender.set(senderId, storage);
    }
    let controller = controllers.get(senderId);
    if (!controller) {
      controller = new SenderReminderSchedulerController(storage, {
        getNextScheduledReminder: (sid) => Repository.getNextScheduledReminderForSender(sid),
        dispatchDueForSender: (sid, correlationId) =>
          worker.checkDueReminders({
            senderId: sid,
            triggerSource: 'durable_object_alarm',
            correlationId,
          }),
        nowMs: nowFn,
      });
      controllers.set(senderId, controller);
    }
    return controller;
  };

  const syncFn = async (
    event: Parameters<SenderReminderSchedulerController['syncSchedule']>[0],
  ) => {
    await getController(event.senderId).syncSchedule(event);
  };

  return { worker, getController, syncFn };
}

test('isRelativeDurationExpression distinguishes pure relative offsets from calendar/clock targets', () => {
  assert.strictEqual(isRelativeDurationExpression('30s'), true);
  assert.strictEqual(isRelativeDurationExpression('30 seconds'), true);
  assert.strictEqual(isRelativeDurationExpression('1m'), true);
  assert.strictEqual(isRelativeDurationExpression('5 minutes'), true);
  assert.strictEqual(isRelativeDurationExpression('2h'), true);
  assert.strictEqual(isRelativeDurationExpression('1 day'), true);
  assert.strictEqual(isRelativeDurationExpression('remind me in 45 sec'), true);

  assert.strictEqual(isRelativeDurationExpression('tomorrow'), false);
  assert.strictEqual(isRelativeDurationExpression('tomorrow at 5pm'), false);
  assert.strictEqual(isRelativeDurationExpression('tonight'), false);
  assert.strictEqual(isRelativeDurationExpression('today at 6pm'), false);
  assert.strictEqual(isRelativeDurationExpression('2 days at 5pm'), false);
  assert.strictEqual(isRelativeDurationExpression('2 hours after 2027-01-03'), false);
  assert.strictEqual(isRelativeDurationExpression('2027-01-03'), false);
  assert.strictEqual(isRelativeDurationExpression('12/01/2027'), false);
});

test('Timing-anchor fix: inline Share Sheet relative duration does not lose countdown to slow metadata resolution', async () => {
  await withIsolatedMemoryStore(async () => {
    const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
    const origFetch = globalThis.fetch;
    const senderId = 'sender_anchor_slow_meta_1';
    const sentReplies: string[] = [];

    (bot as any).sendDirectMessageWithResult = async (_recipientId: string, text: string) => {
      sentReplies.push(text);
      return {
        delivered: true,
        errorCategory: 'none' as const,
        retryable: false,
        messageId: 'mid_confirm_1',
        graphApiVersion: 'v27.0',
      };
    };

    const metaDelayMs = 220;
    let metaResolvedAt = 0;

    globalThis.fetch = (async () => {
      await new Promise((r) => setTimeout(r, metaDelayMs));
      metaResolvedAt = Date.now();
      return new Response(
        `<html><head>
          <meta property="og:url" content="https://www.instagram.com/demo_creator/reel/SlowMeta30s/" />
          <meta property="og:title" content="Demo (@demo_creator) on Instagram" />
          <meta property="og:description" content='Demo: "Slow metadata test"' />
        </head></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }) as typeof fetch;

    try {
      const startMs = Date.now();
      await (bot as any).processIncomingText(
        senderId,
        'https://www.instagram.com/reel/SlowMeta30s/ 30 seconds',
        'ig_reel',
        undefined,
        {
          stateMutated: false,
          anyDeliveryFailed: false,
          unsentMessages: [],
          retryState: {},
        },
        true,
      );

      const saved = await Repository.getSavedItemByShortcode('SlowMeta30s', senderId);
      assert.ok(saved, 'Saved reel must exist');
      assert.ok(saved.next_reminder_at, 'next_reminder_at must be set');
      const targetMs = Date.parse(saved.next_reminder_at);

      assert.ok(metaResolvedAt >= startMs + metaDelayMs - 25);
      // Anchored after metadata lookup (~metaResolvedAt + 30_000), NOT startMs + 30_000
      assert.ok(
        targetMs >= metaResolvedAt + 29_950,
        `Expected target (${targetMs}) >= metaResolvedAt + 29950 (${metaResolvedAt + 29_950}), deltaFromStart=${targetMs - startMs}`,
      );
      assert.strictEqual(sentReplies.length, 1);
      assert.ok(sentReplies[0].includes('30 seconds'));

      // Internal retry with already-committed savedReelId + pinnedShareDuration must keep original schedule
      const originalTargetIso = saved.next_reminder_at;
      await new Promise((r) => setTimeout(r, 40));
      await (bot as any).processIncomingText(
        senderId,
        'https://www.instagram.com/reel/SlowMeta30s/ 30 seconds',
        'ig_reel',
        undefined,
        {
          stateMutated: false,
          anyDeliveryFailed: false,
          unsentMessages: [],
          retryState: {
            savedReelId: saved.id,
            pinnedShareDuration: {
              ms: 30_000,
              seconds: 30,
              label: '30 seconds',
              targetDate: new Date(originalTargetIso),
              formattedTarget: 'today',
            },
          },
        },
        true,
      );
      const afterRetry = await Repository.getSavedItemByShortcode('SlowMeta30s', senderId);
      assert.strictEqual(afterRetry?.next_reminder_at, originalTargetIso);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('Hybrid DO Scheduler: multi-duration arming, rescheduling, watched/cancel invalidation, restart recovery, and concurrent Cron race', async () => {
  await withIsolatedMemoryStore(async () => {
    let fakeNow = Date.parse('2027-01-02T12:00:00.000Z');
    const storageBySender = new Map<string, InMemoryAlarmStorage>();
    const { worker, getController, syncFn } = createControllerHarness(
      storageBySender,
      () => fakeNow,
    );

    const deliveredMessages: Array<{ recipient: string; text: string }> = [];
    (worker as any).metaBot.sendDirectMessageWithResult = async (
      recipient: string,
      text: string,
      options?: { telemetry?: { correlationId?: string; reminderId?: string } },
    ) => {
      assert.ok(
        options?.telemetry?.correlationId,
        'Meta send must receive correlationId telemetry',
      );
      deliveredMessages.push({ recipient, text });
      return {
        delivered: true,
        errorCategory: 'none' as const,
        retryable: false,
        messageId: `mid_${deliveredMessages.length}`,
        graphApiVersion: 'v27.0',
      };
    };

    const sender = 'sender_hybrid_test_9911';
    await runWithReminderSchedulerSync(syncFn, async () => {
      const creator = await Repository.upsertCreator({
        instagram_user_id: 'cr_hybrid_1',
        username: 'maihihuaisa',
      });

      const r30 = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_h_30s',
        shortcode: 'Hyb30Sec',
        reel_url: 'https://www.instagram.com/reel/Hyb30Sec/',
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date(fakeNow).toISOString(),
        first_detected_at: new Date(fakeNow).toISOString(),
        save_order_rank: 1,
        watch_status: 'watch_later',
        reminder_interval_seconds: 30,
        next_reminder_at: new Date(fakeNow + 30_000).toISOString(),
      });
      assert.ok(r30);

      const storage = storageBySender.get(sender)!;
      assert.strictEqual(await storage.getAlarm(), fakeNow + 30_000);

      // Schedule 60s and 5m reminders too; alarm must remain on earliest (+30s)
      const r60 = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_h_60s',
        shortcode: 'Hyb60Sec',
        reel_url: 'https://www.instagram.com/reel/Hyb60Sec/',
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date(fakeNow).toISOString(),
        first_detected_at: new Date(fakeNow).toISOString(),
        save_order_rank: 2,
        watch_status: 'watch_later',
        reminder_interval_seconds: 60,
        next_reminder_at: new Date(fakeNow + 60_000).toISOString(),
      });
      const r5m = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_h_5m',
        shortcode: 'Hyb5Min',
        reel_url: 'https://www.instagram.com/reel/Hyb5Min/',
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date(fakeNow).toISOString(),
        first_detected_at: new Date(fakeNow).toISOString(),
        save_order_rank: 3,
        watch_status: 'watch_later',
        reminder_interval_seconds: 300,
        next_reminder_at: new Date(fakeNow + 300_000).toISOString(),
      });
      assert.ok(r60 && r5m);
      assert.strictEqual(await storage.getAlarm(), fakeNow + 30_000);

      // Reschedule r30 from +30s -> +90s; earliest alarm must shift to r60 (+60s)
      const updated = await Repository.updateReminderSchedule(
        r30.id,
        new Date(fakeNow + 90_000).toISOString(),
        90,
      );
      assert.strictEqual(updated, true);
      assert.strictEqual(await storage.getAlarm(), fakeNow + 60_000);

      // Mark r60 watched via Web Vault updateWatchStatus; earliest alarm must jump to +90s
      const watched60 = await Repository.updateWatchStatus(r60.id, 'watched', sender);
      assert.ok(watched60);
      assert.strictEqual(await storage.getAlarm(), fakeNow + 90_000);

      // Advance real/fake time to due instant (+90s)
      // Simulate DO eviction + Worker restart (new controller backed by same persisted storage, fallbackSenderId=null)
      fakeNow += 90_000;
      const realNow = Date.now;
      Date.now = () => fakeNow;
      try {
        const restartedController = new SenderReminderSchedulerController(storage, {
          getNextScheduledReminder: (sid) => Repository.getNextScheduledReminderForSender(sid),
          dispatchDueForSender: (sid, correlationId) =>
            worker.checkDueReminders({
              senderId: sid,
              triggerSource: 'durable_object_alarm',
              correlationId,
            }),
          nowMs: () => fakeNow,
        });

        // Concurrent DO alarm + Cron sweep race on the exact same due item
        const cronWorker = new ReminderWorker();
        (cronWorker as any).metaBot.sendDirectMessageWithResult = (
          worker as any
        ).metaBot.sendDirectMessageWithResult;

        await Promise.all([
          restartedController.handleAlarm({ retryCount: 0, isRetry: false }, null),
          cronWorker.checkDueReminders({ triggerSource: 'cron', correlationId: 'cron_race_1' }),
        ]);

        assert.strictEqual(
          deliveredMessages.length,
          1,
          'Concurrent DO alarm + Cron race must deliver strictly once',
        );
        assert.ok(deliveredMessages[0].text.includes('Hyb30Sec'));

        // Next earliest pending item is r5m (+300s from initial t0 = t0 + 300s)
        assert.strictEqual(
          await storage.getAlarm(),
          Date.parse('2027-01-02T12:00:00.000Z') + 300_000,
        );
      } finally {
        Date.now = realNow;
      }

      // Cancelling the final active reminder clears the DO alarm completely
      const cancelled = await Repository.cancelReminderForSender(sender);
      assert.ok(cancelled);
      assert.strictEqual(await storage.getAlarm(), null);

      // Stale alarm firing after cancel sends nothing
      await getController(sender).handleAlarm();
      assert.strictEqual(deliveredMessages.length, 1);

      // GDPR user deletion clears alarm AND wipes DO storage keys
      await Repository.upsertSavedReel({
        instagram_media_id: 'dm_h_del',
        shortcode: 'HybDel1',
        reel_url: 'https://www.instagram.com/reel/HybDel1/',
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date().toISOString(),
        first_detected_at: new Date().toISOString(),
        save_order_rank: 4,
        watch_status: 'watch_later',
        reminder_interval_seconds: 30,
        next_reminder_at: new Date(Date.now() + 30_000).toISOString(),
      });
      assert.ok(await storage.getAlarm());
      await Repository.deleteUserDataForSender(sender);
      assert.strictEqual(await storage.getAlarm(), null);
      assert.strictEqual(storage.deleteAllCount, 1);
      assert.strictEqual(await storage.get('senderId'), undefined);
    });
  });
});

test('Hybrid DO Scheduler handles transient Meta 503 failure with retry backoff and emits redacted telemetry', async () => {
  await withIsolatedMemoryStore(async () => {
    const logs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    console.warn = (...args: unknown[]) => logs.push(args.map(String).join(' '));

    const origFetch = globalThis.fetch;
    const storageBySender = new Map<string, InMemoryAlarmStorage>();
    const { getController, syncFn } = createControllerHarness(storageBySender);
    const secretSenderId = '998877665544332211';

    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { message: 'Temporary outage', code: 2 } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      await runWithReminderSchedulerSync(syncFn, async () => {
        const creator = await Repository.upsertCreator({
          instagram_user_id: 'cr_retry_1',
          username: 'retrycreator',
        });
        const dueAt = new Date(Date.now() - 1000).toISOString();
        const reel = await Repository.upsertSavedReel({
          instagram_media_id: 'dm_retry_503',
          shortcode: 'Retry503',
          reel_url: 'https://www.instagram.com/reel/Retry503/',
          creator_id: creator.id,
          instagram_sender_id: secretSenderId,
          taken_at: new Date().toISOString(),
          first_detected_at: new Date().toISOString(),
          save_order_rank: 1,
          watch_status: 'watch_later',
          reminder_interval_seconds: 30,
          next_reminder_at: dueAt,
        });
        assert.ok(reel);

        const beforeAlarmMs = Date.now();
        await getController(secretSenderId).handleAlarm({ retryCount: 0, isRetry: false });

        const updated = await Repository.getSavedItemById(reel.id);
        assert.strictEqual(updated?.reminder_delivery_status, 'retry_scheduled');
        assert.ok(updated?.next_reminder_at);
        const retryMs = Date.parse(updated.next_reminder_at);
        // Backoff = 5m (300_000 ms), re-armed in DO alarm
        assert.ok(retryMs >= beforeAlarmMs + 4 * 60_000);
        const storage = storageBySender.get(secretSenderId)!;
        assert.strictEqual(await storage.getAlarm(), retryMs);
      });

      const joinedLogs = logs.join('\n');
      assert.ok(!joinedLogs.includes('secret_test_meta_token_never_log'), 'Must never log tokens');
      assert.ok(!joinedLogs.includes(secretSenderId), 'Must redact raw senderId in logs');
      assert.ok(joinedLogs.includes('"event":"alarm_scheduled"'));
      assert.ok(joinedLogs.includes('"event":"alarm_invoked"'));
      assert.ok(joinedLogs.includes('"event":"due_reminders_queried"'));
      assert.ok(joinedLogs.includes('"event":"reminder_claimed"'));
      assert.ok(joinedLogs.includes('"event":"meta_api_request_started"'));
      assert.ok(joinedLogs.includes('"event":"meta_api_response_received"'));
      assert.ok(joinedLogs.includes('"event":"reminder_delivery_recorded"'));
      assert.ok(joinedLogs.includes('"schedulerLatenessMs"'));
      assert.ok(joinedLogs.includes('"metaApiDurationMs"'));
    } finally {
      globalThis.fetch = origFetch;
      console.log = origLog;
      console.warn = origWarn;
    }
  });
});

test('Overlapping alarm executions on the same sender/reminder never double-deliver', async () => {
  await withIsolatedMemoryStore(async () => {
    const storageBySender = new Map<string, InMemoryAlarmStorage>();
    const { worker, getController, syncFn } = createControllerHarness(storageBySender);
    const sender = 'sender_overlap_alarm_1';
    const sentDms: string[] = [];

    (worker as any).metaBot.sendDirectMessageWithResult = async (
      _recipient: string,
      text: string,
    ) => {
      await new Promise((r) => setTimeout(r, 35));
      sentDms.push(text);
      return {
        delivered: true,
        errorCategory: 'none' as const,
        retryable: false,
        messageId: `mid_ov_${sentDms.length}`,
        graphApiVersion: 'v27.0',
      };
    };

    await runWithReminderSchedulerSync(syncFn, async () => {
      const creator = await Repository.upsertCreator({
        instagram_user_id: 'cr_overlap_1',
        username: 'overlapcreator',
      });
      await Repository.upsertSavedReel({
        instagram_media_id: 'dm_ov_1',
        shortcode: 'Overlap01',
        reel_url: 'https://www.instagram.com/reel/Overlap01/',
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date().toISOString(),
        first_detected_at: new Date().toISOString(),
        save_order_rank: 1,
        watch_status: 'watch_later',
        reminder_interval_seconds: 30,
        next_reminder_at: new Date(Date.now() - 500).toISOString(),
      });

      const controller = getController(sender);
      // Invoke two overlapping handleAlarm executions concurrently AND a parallel second Worker tick
      const parallelWorker = new ReminderWorker();
      (parallelWorker as any).metaBot.sendDirectMessageWithResult = (
        worker as any
      ).metaBot.sendDirectMessageWithResult;

      await Promise.all([
        controller.handleAlarm({ retryCount: 0, isRetry: false }),
        controller.handleAlarm({ retryCount: 1, isRetry: true }),
        parallelWorker.checkDueReminders({
          senderId: sender,
          triggerSource: 'durable_object_alarm',
          correlationId: 'overlap_parallel_worker',
        }),
      ]);

      assert.strictEqual(sentDms.length, 1, 'Overlapping alarm executions must send once');
      assert.strictEqual(await storageBySender.get(sender)!.getAlarm(), null);
    });
  });
});

test('Defect 1: getNextScheduledReminderForSender avoids top-10 starvation when >10 active leases exist', async () => {
  await withIsolatedMemoryStore(async () => {
    const sender = 'sender_starvation_1';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'cr_starv_1',
      username: 'starvcreator',
    });
    const now = Date.now();

    for (let i = 0; i < 12; i++) {
      const reel = await Repository.upsertSavedReel({
        instagram_media_id: `dm_starv_leased_${i}`,
        shortcode: `StarvLeased${i}`,
        reel_url: `https://www.instagram.com/reel/StarvLeased${i}/`,
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date(now).toISOString(),
        first_detected_at: new Date(now).toISOString(),
        save_order_rank: i + 2,
        watch_status: 'watch_later',
        reminder_interval_seconds: 60,
        next_reminder_at: new Date(now - 60_000 + i * 100).toISOString(),
      });
      await Repository.claimDueReminder(reel!.id, reel!.next_reminder_at!, 120);
    }

    const upcomingDueIso = new Date(now + 30_000).toISOString();
    const upcoming = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_starv_upcoming_30s',
      shortcode: 'StarvUpcoming30s',
      reel_url: 'https://www.instagram.com/reel/StarvUpcoming30s/',
      creator_id: creator.id,
      instagram_sender_id: sender,
      taken_at: new Date(now).toISOString(),
      first_detected_at: new Date(now).toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      reminder_interval_seconds: 30,
      next_reminder_at: upcomingDueIso,
    });

    const next = await Repository.getNextScheduledReminderForSender(sender);
    assert.ok(next);
    assert.strictEqual(next.id, upcoming!.id);
    assert.strictEqual(next.nextReminderAt, upcomingDueIso);
  });
});

test('Defect 2: suppressed overdue reminder avoids 15s alarm churn until suppression expires', async () => {
  await withIsolatedMemoryStore(async () => {
    const storage = new InMemoryAlarmStorage();
    let clockMs = Date.parse('2027-01-02T12:00:00.000Z');
    const suppressedUntilMs = clockMs + 5 * 60 * 1000;

    const controller = new SenderReminderSchedulerController(storage, {
      nowMs: () => clockMs,
      getNextScheduledReminder: async () => ({
        id: 'reel_supp_1',
        nextReminderAt: new Date(clockMs - 1000).toISOString(),
        nextWakeAtMs: clockMs - 1000,
        kind: 'reminder',
      }),
      dispatchDueForSender: async () => {},
      getSuppressionWakeAtMs: () => suppressedUntilMs,
    });

    const res = await controller.handleAlarm({ retryCount: 0, isRetry: false }, 'sender_supp_1');
    assert.strictEqual(res.scheduledAtMs, suppressedUntilMs);
    assert.strictEqual(await storage.getAlarm(), suppressedUntilMs);
  });
});

test('Defect 3: follow-up relative duration during slow metadata resolution re-anchors post-metadata', async () => {
  await withIsolatedMemoryStore(async () => {
    const bot = new MetaInstagramBotService();
    (bot as any).sendDirectMessageWithResult = async () => ({
      delivered: true,
      errorCategory: 'none' as const,
      retryable: false,
      messageId: 'mid_followup_anchor',
      graphApiVersion: 'v27.0',
    });

    const origFetch = globalThis.fetch;
    let releaseMetadata!: () => void;
    const metadataGate = new Promise<void>((res) => {
      releaseMetadata = res;
    });
    let metadataFinishedAt = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('instagram.com')) {
        await metadataGate;
        metadataFinishedAt = Date.now();
        return new Response('<html><title>Test Reel</title></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    try {
      const sender = 'sender_followup_anchor_1';
      const sharePromise = (bot as any).processIncomingText(
        sender,
        'https://www.instagram.com/reel/FollowupAnchor30s/',
      );
      await new Promise((r) => setTimeout(r, 40));
      const followupAt = Date.now();
      await (bot as any).processIncomingText(sender, '30s');
      await new Promise((r) => setTimeout(r, 250));
      releaseMetadata();
      await sharePromise;

      const saved = await Repository.getSavedItemByShortcode('FollowupAnchor30s', sender);
      assert.ok(saved?.next_reminder_at);
      const scheduledMs = Date.parse(saved.next_reminder_at);
      assert.ok(
        scheduledMs >= metadataFinishedAt + 29_500,
        `Expected follow-up 30s to re-anchor after metadata (${metadataFinishedAt}), got ${scheduledMs} (followupAt=${followupAt})`,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('Defect 4 & 5: external releaseReminderClaim notifies scheduler and DO handles awaiting_reminder_choice_until', async () => {
  await withIsolatedMemoryStore(async () => {
    const storageBySender = new Map<string, InMemoryAlarmStorage>();
    const { worker, getController, syncFn } = createControllerHarness(storageBySender);
    const sender = 'sender_claim_await_1';
    const dms: string[] = [];

    (worker as any).metaBot.sendDirectMessage = async (_recipient: string, text: string) => {
      dms.push(text);
      return true;
    };

    await runWithReminderSchedulerSync(syncFn, async () => {
      const creator = await Repository.upsertCreator({
        instagram_user_id: 'cr_await_1',
        username: 'awaitcreator',
      });
      const duePast = new Date(Date.now() - 500).toISOString();
      const reel = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_rel_1',
        shortcode: 'RelClaim01',
        reel_url: 'https://www.instagram.com/reel/RelClaim01/',
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date().toISOString(),
        first_detected_at: new Date().toISOString(),
        save_order_rank: 2,
        watch_status: 'watch_later',
        reminder_interval_seconds: 60,
        next_reminder_at: duePast,
      });

      const claim = await Repository.claimDueReminder(reel!.id, duePast, 120);
      assert.strictEqual(claim.claimed, true);
      await storageBySender.get(sender)!.deleteAlarm();

      const released = await Repository.releaseReminderClaim(
        reel!.id,
        claim.claimToken!,
        'scheduled',
        {
          decrementAttempt: true,
        },
      );
      assert.strictEqual(released, true);
      assert.ok(
        (await storageBySender.get(sender)!.getAlarm()) !== null,
        'releaseReminderClaim must re-arm DO alarm',
      );

      await Repository.updateWatchStatus(reel!.id, 'watched', sender);
      assert.strictEqual(await storageBySender.get(sender)!.getAlarm(), null);

      const awaitPast = new Date(Date.now() - 200).toISOString();
      const awaitingReel = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_await_1',
        shortcode: 'AwaitChoice01',
        reel_url: 'https://www.instagram.com/reel/AwaitChoice01/',
        creator_id: creator.id,
        instagram_sender_id: sender,
        taken_at: new Date().toISOString(),
        first_detected_at: new Date().toISOString(),
        save_order_rank: 1,
        watch_status: 'watch_later',
        awaiting_reminder_choice_until: awaitPast,
      });

      const next = await Repository.getNextScheduledReminderForSender(sender);
      assert.ok(next);
      assert.strictEqual(next.id, awaitingReel!.id);
      assert.strictEqual(next.kind, 'awaiting_choice');

      await worker.checkAwaitingChoices({
        senderId: sender,
        triggerSource: 'durable_object_alarm',
      });
      assert.strictEqual(dms.length, 1);
      const updated = await Repository.getSavedItemById(awaitingReel!.id);
      assert.strictEqual(updated?.awaiting_reminder_choice_until ?? null, null);
      assert.ok(updated?.next_reminder_at);
      await getController(sender).syncSchedule({ senderId: sender, reason: 'post_await_check' });
      assert.ok((await storageBySender.get(sender)!.getAlarm()) !== null);
    });
  });
});

test('Phase 2: staging isolation strictly separates is_staging_test records from production', async () => {
  await withIsolatedMemoryStore(async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevTestSender = process.env.STAGING_TEST_SENDER_ID;
    const authorizedSender = '17841400000962685';
    const otherSender = '17841400000111111';

    try {
      process.env.STAGING_TEST_SENDER_ID = authorizedSender;
      const creator = await Repository.upsertCreator({
        instagram_user_id: 'cr_iso_1',
        username: 'isocreator',
      });
      const duePast = new Date(Date.now() - 1000).toISOString();

      process.env.NODE_ENV = 'production';
      const prodReel = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_iso_prod_1',
        shortcode: 'IsoProd01',
        reel_url: 'https://www.instagram.com/reel/IsoProd01/',
        creator_id: creator.id,
        instagram_sender_id: authorizedSender,
        taken_at: new Date().toISOString(),
        first_detected_at: new Date().toISOString(),
        save_order_rank: 2,
        watch_status: 'watch_later',
        reminder_interval_seconds: 30,
        next_reminder_at: duePast,
        is_staging_test: false,
      });

      const stgReel = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_iso_stg_1',
        shortcode: 'IsoStg01',
        reel_url: 'https://www.instagram.com/reel/IsoStg01/',
        creator_id: creator.id,
        instagram_sender_id: authorizedSender,
        taken_at: new Date().toISOString(),
        first_detected_at: new Date().toISOString(),
        save_order_rank: 1,
        watch_status: 'watch_later',
        reminder_interval_seconds: 30,
        next_reminder_at: duePast,
        is_staging_test: true,
      });

      const prodDue = await Repository.getReelsDueForReminder();
      assert.deepStrictEqual(
        prodDue.map((r) => r.id),
        [prodReel!.id],
      );
      const prodClaimStg = await Repository.claimDueReminder(stgReel!.id, duePast, 120);
      assert.strictEqual(prodClaimStg.claimed, false);

      process.env.NODE_ENV = 'staging';
      const stgDue = await Repository.getReelsDueForReminder({ senderId: authorizedSender });
      assert.deepStrictEqual(
        stgDue.map((r) => r.id),
        [stgReel!.id],
      );
      assert.deepStrictEqual(await Repository.getReelsDueForReminder(), []);
      assert.deepStrictEqual(
        await Repository.getReelsDueForReminder({ senderId: otherSender }),
        [],
      );

      const stgClaimProd = await Repository.claimDueReminder(prodReel!.id, duePast, 120);
      assert.strictEqual(stgClaimProd.claimed, false);

      const stgClaimStg = await Repository.claimDueReminder(stgReel!.id, duePast, 120);
      assert.strictEqual(stgClaimStg.claimed, true);

      const deletedCount = await Repository.deleteStagingTestReelsForSender(authorizedSender);
      assert.strictEqual(deletedCount, 1);
      assert.ok(
        await Repository.getSavedItemById(prodReel!.id),
        'Production row must remain intact',
      );
      assert.strictEqual(await Repository.getSavedItemById(stgReel!.id), null);

      assert.strictEqual(await Repository.cancelReminderForSender(authorizedSender), null);
    } finally {
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
      else delete process.env.NODE_ENV;
      if (prevTestSender !== undefined) process.env.STAGING_TEST_SENDER_ID = prevTestSender;
      else delete process.env.STAGING_TEST_SENDER_ID;
    }
  });
});

test('Phase 2: /api/staging/test-reminders fails closed in production and requires auth in staging', async () => {
  await withIsolatedMemoryStore(async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevTestSender = process.env.STAGING_TEST_SENDER_ID;
    const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const app = createApp({ serveStatic: false, enableCleanupIntervals: false });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      process.env.NODE_ENV = 'production';
      process.env.STAGING_TEST_SENDER_ID = '17841400000962685';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-secret';
      const prodRes = await fetch(`${baseUrl}/api/staging/test-reminders`, {
        headers: { Authorization: 'Bearer test-service-role-secret' },
      });
      assert.strictEqual(prodRes.status, 401);

      process.env.NODE_ENV = 'staging';
      const unauthRes = await fetch(`${baseUrl}/api/staging/test-reminders`);
      assert.strictEqual(unauthRes.status, 401);

      const badAuthRes = await fetch(`${baseUrl}/api/staging/test-reminders`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.strictEqual(badAuthRes.status, 403);

      const okRes = await fetch(`${baseUrl}/api/staging/test-reminders`, {
        headers: { Authorization: 'Bearer test-service-role-secret' },
      });
      assert.strictEqual(okRes.status, 200);
      const body = (await okRes.json()) as { count: number };
      assert.strictEqual(body.count, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
      else delete process.env.NODE_ENV;
      if (prevTestSender !== undefined) process.env.STAGING_TEST_SENDER_ID = prevTestSender;
      else delete process.env.STAGING_TEST_SENDER_ID;
      if (prevServiceKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }
  });
});
