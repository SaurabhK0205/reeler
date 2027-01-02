import crypto from 'node:crypto';

export type SchedulerTriggerSource = 'cron' | 'durable_object_alarm' | 'local_interval';

export interface ReminderTelemetryContext {
  correlationId?: string;
  reminderId?: string;
  shortcode?: string;
  triggerSource?: SchedulerTriggerSource;
}

/**
 * Generates a unique correlation identifier for tracing a reminder lifecycle or scheduler run.
 */
export function createSchedulerCorrelationId(prefix: string = 'rem'): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

/**
 * Redacts recipient/sender identifiers so raw user IDs never appear in operational logs.
 */
export function redactRecipientForLogs(senderId: string | null | undefined): string {
  const trimmed = String(senderId || '').trim();
  if (!trimmed) return '(admin)';
  if (trimmed.length <= 4) return '***';
  if (trimmed.length <= 6) return `***${trimmed.slice(-2)}`;
  return `***${trimmed.slice(-4)}`;
}

/**
 * Emits a structured JSON telemetry event for reminder lifecycle monitoring.
 */
export function logSchedulerEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: Record<string, unknown>,
): void {
  const payload = JSON.stringify({
    level,
    component: 'reminder_scheduler',
    event,
    loggedAt: new Date().toISOString(),
    ...fields,
  });
  if (level === 'error') {
    console.error(payload);
  } else if (level === 'warn') {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}
