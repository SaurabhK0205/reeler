import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createSchedulerCorrelationId,
  logSchedulerEvent,
  redactRecipientForLogs,
} from './schedulerTelemetry.ts';

export type WorkerWaitUntilFn = (promise: Promise<unknown>) => void;

export interface ReminderScheduleSyncEvent {
  senderId: string;
  reason: string;
  reelId?: string | null;
  nextReminderAt?: string | null;
  correlationId?: string;
}

export type ReminderScheduleSyncFn = (event: ReminderScheduleSyncEvent) => Promise<void>;

const waitUntilStorage = new AsyncLocalStorage<WorkerWaitUntilFn>();
const schedulerSyncStorage = new AsyncLocalStorage<ReminderScheduleSyncFn>();

/**
 * Runs an async/sync callback with a Cloudflare Workers `ctx.waitUntil` hook bound to the current execution context.
 */
export function runWithWorkerWaitUntil<T>(waitUntil: WorkerWaitUntilFn, fn: () => T): T {
  return waitUntilStorage.run(waitUntil, fn);
}

/**
 * Returns the active Cloudflare Workers `waitUntil` hook if executing inside a Worker request/cron.
 */
export function getWorkerWaitUntil(): WorkerWaitUntilFn | undefined {
  return waitUntilStorage.getStore();
}

/**
 * Binds a reminder scheduler sync callback (e.g., Cloudflare Durable Object alarm sync)
 * to the active execution context.
 */
export function runWithReminderSchedulerSync<T>(syncFn: ReminderScheduleSyncFn, fn: () => T): T {
  return schedulerSyncStorage.run(syncFn, fn);
}

/**
 * Returns the active reminder scheduler sync hook if running inside a Worker request/alarm/cron.
 */
export function getReminderSchedulerSync(): ReminderScheduleSyncFn | undefined {
  return schedulerSyncStorage.getStore();
}

/**
 * Notifies the bound scheduler (if any) that a sender's reminder schedule changed.
 * Never throws so committed database mutations remain unaffected by alarm sync faults.
 */
export async function notifyReminderScheduleChanged(
  event: Omit<ReminderScheduleSyncEvent, 'correlationId'> & { correlationId?: string },
): Promise<void> {
  const cleanSender = String(event.senderId || '').trim();
  if (!cleanSender) return;
  const syncFn = schedulerSyncStorage.getStore();
  if (!syncFn) return;
  const correlationId = event.correlationId || createSchedulerCorrelationId('sync');
  try {
    await syncFn({
      ...event,
      senderId: cleanSender,
      correlationId,
    });
  } catch (err: unknown) {
    logSchedulerEvent('warn', 'alarm_sync_failed', {
      correlationId,
      recipient: redactRecipientForLogs(cleanSender),
      reason: event.reason,
      reminderId: event.reelId ?? null,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Copies string environment bindings/secrets from Cloudflare's `env` object into `process.env`
 * so shared Node/TypeScript services using `loadConfig()` read the exact Worker bindings.
 */
export function syncWorkerEnvToProcess(env: Record<string, unknown>): void {
  if (!env || typeof env !== 'object') return;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && process.env[key] !== value) {
      process.env[key] = value;
    }
  }
}
