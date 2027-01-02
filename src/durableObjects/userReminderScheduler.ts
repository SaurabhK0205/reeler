import {
  DurableObject,
  type AlarmInvocationInfo,
  type DurableObjectState,
} from 'cloudflare:workers';
import { isAuthorizedStagingTestSender, isStagingEnvironment } from '../config.ts';
import { Repository } from '../db/repository.ts';
import { ReminderWorker } from '../services/reminderWorker.ts';
import { SenderReminderSchedulerController } from '../services/senderReminderScheduler.ts';
import { syncWorkerEnvToProcess, type ReminderScheduleSyncEvent } from '../utils/workerContext.ts';

/**
 * Per-sender SQLite-backed Durable Object that arms precise Cloudflare Alarms
 * for Watch Later reminders while treating PostgreSQL as canonical state.
 */
export class UserReminderSchedulerDO extends DurableObject<Record<string, unknown>> {
  private readonly controller: SenderReminderSchedulerController;
  private cachedReminderWorker: ReminderWorker | null = null;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.controller = new SenderReminderSchedulerController(ctx.storage, {
      getNextScheduledReminder: async (senderId) => {
        if (isStagingEnvironment() && !isAuthorizedStagingTestSender(senderId)) {
          return null;
        }
        return Repository.getNextScheduledReminderForSender(senderId);
      },
      dispatchDueForSender: async (senderId, correlationId) => {
        if (isStagingEnvironment() && !isAuthorizedStagingTestSender(senderId)) {
          return;
        }
        if (!this.cachedReminderWorker) {
          this.cachedReminderWorker = new ReminderWorker();
        }
        await this.cachedReminderWorker.checkDueReminders({
          senderId,
          triggerSource: 'durable_object_alarm',
          correlationId,
        });
        await this.cachedReminderWorker.checkAwaitingChoices({
          senderId,
          triggerSource: 'durable_object_alarm',
          correlationId,
        });
      },
      getSuppressionWakeAtMs: (_senderId, reelId, nextReminderAt) =>
        this.cachedReminderWorker?.getSuppressedUntilMs(reelId, nextReminderAt) ?? null,
    });
  }

  async syncSchedule(event: ReminderScheduleSyncEvent): Promise<{ scheduledAtMs: number | null }> {
    syncWorkerEnvToProcess(this.env);
    if (isStagingEnvironment() && !isAuthorizedStagingTestSender(event.senderId)) {
      return { scheduledAtMs: null };
    }
    return this.controller.syncSchedule(event);
  }

  async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    syncWorkerEnvToProcess(this.env);
    await this.controller.handleAlarm(alarmInfo, this.ctx.id.name ?? null);
  }
}
