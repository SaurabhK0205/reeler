import {
  getReminderSchedulerSync,
  runWithReminderSchedulerSync,
  type ReminderScheduleSyncEvent,
} from '../utils/workerContext.ts';
import {
  createSchedulerCorrelationId,
  logSchedulerEvent,
  redactRecipientForLogs,
} from '../utils/schedulerTelemetry.ts';

export interface AlarmStorageAdapter {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  deleteAll(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface NextScheduledReminderInfo {
  id: string;
  nextReminderAt: string;
  nextWakeAtMs: number;
  scheduleRevision?: string | number | null;
  kind?: 'reminder' | 'awaiting_choice';
}

export interface SenderReminderSchedulerDeps {
  getNextScheduledReminder: (senderId: string) => Promise<NextScheduledReminderInfo | null>;
  dispatchDueForSender: (senderId: string, correlationId: string) => Promise<void>;
  getSuppressionWakeAtMs?: (
    senderId: string,
    reminderId: string,
    nextReminderAt: string,
  ) => number | null;
  nowMs?: () => number;
}

export interface AlarmInvocationMetadata {
  retryCount?: number;
  isRetry?: boolean;
}

const SENDER_ID_KEY = 'senderId';
const SCHEDULED_ALARM_AT_MS_KEY = 'scheduledAlarmAtMs';
const MIN_OVERDUE_RETRY_BACKOFF_MS = 15_000;
const MIN_IMMEDIATE_WAKE_DELAY_MS = 250;

/**
 * Pure coordination logic for a per-sender Durable Object alarm scheduler.
 * Keeps PostgreSQL as the canonical source of truth while arming precise single-alarm wakeups.
 */
export class SenderReminderSchedulerController {
  private operationChain: Promise<unknown> = Promise.resolve();
  private readonly storage: AlarmStorageAdapter;
  private readonly deps: SenderReminderSchedulerDeps;
  private readonly nowMs: () => number;

  constructor(storage: AlarmStorageAdapter, deps: SenderReminderSchedulerDeps) {
    this.storage = storage;
    this.deps = deps;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.operationChain.then(op, op);
    this.operationChain = run.catch(() => {});
    return run;
  }

  async syncSchedule(event: ReminderScheduleSyncEvent): Promise<{ scheduledAtMs: number | null }> {
    return this.enqueue(async () => {
      const senderId = String(event.senderId || '').trim();
      if (!senderId) {
        return { scheduledAtMs: null };
      }

      const correlationId = event.correlationId || createSchedulerCorrelationId('alarm');
      const recipient = redactRecipientForLogs(senderId);

      if (event.reason === 'user_data_deleted') {
        const existingAlarm = await this.storage.getAlarm();
        if (existingAlarm !== null) {
          await this.storage.deleteAlarm();
        }
        await this.storage.deleteAll();
        logSchedulerEvent('info', 'alarm_cancelled', {
          correlationId,
          recipient,
          reason: event.reason,
        });
        return { scheduledAtMs: null };
      }

      const storedSenderId = await this.storage.get<string>(SENDER_ID_KEY);
      if (storedSenderId !== senderId) {
        await this.storage.put(SENDER_ID_KEY, senderId);
      }

      return this.reconcileNextAlarm(senderId, correlationId, event.reason);
    });
  }

  async handleAlarm(
    alarmInfo?: AlarmInvocationMetadata,
    fallbackSenderId?: string | null,
  ): Promise<{ scheduledAtMs: number | null }> {
    return this.enqueue(async () => {
      const correlationId = createSchedulerCorrelationId('alarm');
      const invokedAtMs = this.nowMs();
      const storedSenderId = await this.storage.get<string>(SENDER_ID_KEY);
      const senderId = String(storedSenderId || fallbackSenderId || '').trim();
      const scheduledAlarmAtMs =
        (await this.storage.get<number | null>(SCHEDULED_ALARM_AT_MS_KEY)) ?? null;

      if (!senderId) {
        logSchedulerEvent('warn', 'alarm_invoked', {
          correlationId,
          recipient: '(unknown)',
          invokedAt: new Date(invokedAtMs).toISOString(),
          scheduledAlarmAt:
            scheduledAlarmAtMs !== null ? new Date(scheduledAlarmAtMs).toISOString() : null,
          alarmWakeLagMs:
            scheduledAlarmAtMs !== null ? Math.max(0, invokedAtMs - scheduledAlarmAtMs) : null,
          retryCount: alarmInfo?.retryCount ?? 0,
          isRetry: Boolean(alarmInfo?.isRetry),
          skippedReason: 'missing_sender_id',
        });
        return { scheduledAtMs: null };
      }

      const recipient = redactRecipientForLogs(senderId);
      const alarmWakeLagMs =
        scheduledAlarmAtMs !== null ? Math.max(0, invokedAtMs - scheduledAlarmAtMs) : null;

      logSchedulerEvent('info', 'alarm_invoked', {
        correlationId,
        recipient,
        scheduledAlarmAt:
          scheduledAlarmAtMs !== null ? new Date(scheduledAlarmAtMs).toISOString() : null,
        invokedAt: new Date(invokedAtMs).toISOString(),
        alarmWakeLagMs,
        retryCount: alarmInfo?.retryCount ?? 0,
        isRetry: Boolean(alarmInfo?.isRetry),
      });

      const parentSync = getReminderSchedulerSync();
      const nonReentrantSync = async (ev: ReminderScheduleSyncEvent): Promise<void> => {
        if (ev.senderId === senderId || !parentSync) return;
        await parentSync(ev);
      };
      await runWithReminderSchedulerSync(nonReentrantSync, () =>
        this.deps.dispatchDueForSender(senderId, correlationId),
      );

      const reconciled = await this.reconcileNextAlarm(
        senderId,
        correlationId,
        'alarm_reconcile',
        invokedAtMs,
      );

      logSchedulerEvent('info', 'alarm_completed', {
        correlationId,
        recipient,
        nextAlarmAt:
          reconciled.scheduledAtMs !== null
            ? new Date(reconciled.scheduledAtMs).toISOString()
            : null,
        durationMs: Math.max(0, this.nowMs() - invokedAtMs),
      });

      return reconciled;
    });
  }

  private async reconcileNextAlarm(
    senderId: string,
    correlationId: string,
    reason: string,
    dispatchStartedAtMs?: number,
  ): Promise<{ scheduledAtMs: number | null }> {
    const recipient = redactRecipientForLogs(senderId);
    const nextReminder = await this.deps.getNextScheduledReminder(senderId);
    const currentNowMs = this.nowMs();

    if (!nextReminder) {
      const existingAlarm = await this.storage.getAlarm();
      if (existingAlarm !== null) {
        await this.storage.deleteAlarm();
      }
      await this.storage.put(SCHEDULED_ALARM_AT_MS_KEY, null);
      logSchedulerEvent('info', 'alarm_cancelled', {
        correlationId,
        recipient,
        reason,
      });
      return { scheduledAtMs: null };
    }

    let desiredMs = nextReminder.nextWakeAtMs;
    const suppressedWakeMs =
      nextReminder.kind !== 'awaiting_choice' && this.deps.getSuppressionWakeAtMs
        ? this.deps.getSuppressionWakeAtMs(senderId, nextReminder.id, nextReminder.nextReminderAt)
        : null;
    if (
      suppressedWakeMs !== null &&
      suppressedWakeMs > desiredMs &&
      suppressedWakeMs > currentNowMs
    ) {
      desiredMs = suppressedWakeMs;
    } else if (desiredMs <= currentNowMs) {
      const stuckOverdue =
        dispatchStartedAtMs !== undefined && nextReminder.nextWakeAtMs <= dispatchStartedAtMs;
      desiredMs = stuckOverdue
        ? currentNowMs + MIN_OVERDUE_RETRY_BACKOFF_MS
        : currentNowMs + MIN_IMMEDIATE_WAKE_DELAY_MS;
    }

    const existingAlarm = await this.storage.getAlarm();
    const existingScheduledAt = await this.storage.get<number | null>(SCHEDULED_ALARM_AT_MS_KEY);
    if (existingAlarm !== desiredMs || existingScheduledAt !== desiredMs) {
      await this.storage.put(SCHEDULED_ALARM_AT_MS_KEY, desiredMs);
      await this.storage.setAlarm(desiredMs);
      logSchedulerEvent('info', 'alarm_scheduled', {
        correlationId,
        recipient,
        reminderId: nextReminder.id,
        scheduleRevision: nextReminder.scheduleRevision ?? null,
        scheduledFor: nextReminder.nextReminderAt,
        alarmTargetAt: new Date(desiredMs).toISOString(),
        alarmScheduledAt: new Date(currentNowMs).toISOString(),
        reason,
      });
    }

    return { scheduledAtMs: desiredMs };
  }
}
