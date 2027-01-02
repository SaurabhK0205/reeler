import {
  loadConfig,
  getMetaGraphApiVersion,
  isAuthorizedStagingTestSender,
  isStagingEnvironment,
} from '../config.ts';
import type { SavedReel, SenderNotificationToken } from '../types.ts';
import { Repository } from '../db/repository.ts';
import { isSupabaseConfigured } from '../db/client.ts';
import { InstagramActionClient } from './instagramActionClient.ts';
import type { InboundMessage } from './instagramActionClient.ts';
import {
  MetaInstagramBotService,
  type DirectMessageDeliveryResult,
} from './metaInstagramBotService.ts';
import { formatTargetTime } from '../utils/duration.ts';
import { classifySavedMediaType, formatCanonicalInstagramUrl } from '../utils/mediaType.ts';
import {
  createSchedulerCorrelationId,
  logSchedulerEvent,
  redactRecipientForLogs,
  type SchedulerTriggerSource,
} from '../utils/schedulerTelemetry.ts';
import {
  parseWatchedStopCommand,
  parseCancelCommand,
  formatHumanReelLabel,
  formatAddedToWatchLaterCreatorBlock,
  formatWatchedConfirmationMessage,
  formatWatchLaterReminderMessage,
  formatDefaultReminderNotice,
} from '../utils/reelMessages.ts';

export class ReminderWorker {
  private static readonly MAX_ITEM_ATTEMPTS = 3;
  private static readonly MAX_TRACKED_ITEM_IDS = 1000;
  private static readonly MAX_REMINDER_DELIVERY_ATTEMPTS = 5;
  private static readonly REMINDER_CLAIM_LEASE_SECONDS = 120;
  private actionClient = new InstagramActionClient();
  private metaBot = new MetaInstagramBotService();
  private processedItemIds = new Set<string>();
  private failedItemAttempts = new Map<string, number>();
  private isRunning = false;
  private dmInterval: NodeJS.Timeout | null = null;
  private reminderInterval: NodeJS.Timeout | null = null;
  private inboxInterval: NodeJS.Timeout | null = null;
  private activeTasks = new Set<Promise<void>>();
  private adminThreadId: string | null = null;
  private adminUserId: string | null = null;
  private isDispatching = false;
  private inFlightDispatchScopes = new Set<string>();
  private isCheckingChoices = false;
  private inFlightChoiceScopes = new Set<string>();
  private isPollingInboundDMs = false;
  private static readonly MAX_PENDING_CONFIRMATION_REPLIES = 50;
  private pendingAdminConfirmationReplies: Array<{
    reply: string;
    attempts: number;
    nextRetryAt: number;
  }> = [];

  private enqueuePendingAdminConfirmationReply(reply: string) {
    if (
      this.pendingAdminConfirmationReplies.length >= ReminderWorker.MAX_PENDING_CONFIRMATION_REPLIES
    ) {
      this.pendingAdminConfirmationReplies.shift();
    }
    this.pendingAdminConfirmationReplies.push({
      reply,
      attempts: 0,
      nextRetryAt: Date.now(),
    });
  }

  private pendingAdminClearStates = new Map<string, any>();
  private latestAdminAdditionReelId: string | null = null;

  private failedReelSuppression = new Map<string, number>();
  private deliveredPersistenceCheckpoints = new Map<
    string,
    {
      reelId: string;
      nextDate: string | null;
      expectedNextReminderAt: string | null;
      expectedIntervalSeconds?: number | null;
      expectedIntervalHours?: number | null;
      claimToken?: string;
      deliveryTimestamp: number;
      attempts: number;
      nextRetryAt: number;
    }
  >();

  private setDeliveredPersistenceCheckpoint(
    key: string,
    checkpoint: {
      reelId: string;
      nextDate: string | null;
      expectedNextReminderAt: string | null;
      expectedIntervalSeconds?: number | null;
      expectedIntervalHours?: number | null;
      claimToken?: string;
      deliveryTimestamp?: number;
      attempts?: number;
      nextRetryAt?: number;
    },
  ) {
    if (this.deliveredPersistenceCheckpoints.size >= 1000) {
      let evictKey: string | null = null;
      for (const [k, c] of this.deliveredPersistenceCheckpoints.entries()) {
        if (c.expectedNextReminderAt === null) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) {
        evictKey = this.deliveredPersistenceCheckpoints.keys().next().value ?? null;
      }
      if (evictKey) this.deliveredPersistenceCheckpoints.delete(evictKey);
    }
    this.deliveredPersistenceCheckpoints.set(key, {
      ...checkpoint,
      deliveryTimestamp: checkpoint.deliveryTimestamp ?? Date.now(),
      attempts: checkpoint.attempts ?? 0,
      nextRetryAt: checkpoint.nextRetryAt ?? Date.now(),
    });
  }

  private markItemProcessed(itemId: string) {
    if (!itemId) return;
    if (this.processedItemIds.has(itemId)) {
      this.processedItemIds.delete(itemId);
    } else if (this.processedItemIds.size >= ReminderWorker.MAX_TRACKED_ITEM_IDS) {
      const oldest = this.processedItemIds.values().next().value;
      if (oldest) this.processedItemIds.delete(oldest);
    }
    this.processedItemIds.add(itemId);
  }

  private setFailedItemAttempts(itemId: string, attempts: number) {
    if (!itemId) return;
    if (this.failedItemAttempts.has(itemId)) {
      this.failedItemAttempts.delete(itemId);
    } else if (this.failedItemAttempts.size >= ReminderWorker.MAX_TRACKED_ITEM_IDS) {
      const oldest = this.failedItemAttempts.keys().next().value;
      if (oldest) this.failedItemAttempts.delete(oldest);
    }
    this.failedItemAttempts.set(itemId, attempts);
  }

  private trackActiveTask(task: Promise<void>): Promise<void> {
    const tracked = task
      .catch((err) => {
        console.error('[ReminderWorker] Unhandled background task error:', err?.message || err);
      })
      .finally(() => {
        this.activeTasks.delete(tracked);
      });
    this.activeTasks.add(tracked);
    return tracked;
  }

  /**
   * Starts the independent background worker loops based on each responsibility's own prerequisites:
   * 1. Legacy DM scraper (only when Instagram web-session credentials + admin username are configured)
   * 2. Reminder & awaiting-choice dispatcher (when Meta Bot or legacy scraper is configured)
   * 3. Durable webhook inbox drainer (when Supabase or Meta Bot is configured)
   */
  start(): void {
    if (this.isRunning) return;
    const config = loadConfig();
    const hasScraperAuth = config.instagram.isConfigured && Boolean(config.instagram.adminUsername);
    const hasMetaBotAuth = this.metaBot.isConfigured;
    const hasInboxBacking = (isSupabaseConfigured() && hasMetaBotAuth) || hasMetaBotAuth;

    if (!hasScraperAuth && !hasMetaBotAuth && !hasInboxBacking) {
      console.log('[ReminderWorker] No worker responsibilities configured; background loops idle.');
      return;
    }

    this.isRunning = true;

    // 1. Legacy DM scraper loop (independent)
    if (hasScraperAuth) {
      console.log('[ReminderWorker] Starting legacy DM listener for configured admin account...');
      void this.trackActiveTask(
        this.pollInboundDMs().catch((err) =>
          console.error('[ReminderWorker][scraper] DM poll error:', err?.message || err),
        ),
      );
      this.dmInterval = setInterval(() => {
        if (!this.isRunning) return;
        void this.trackActiveTask(
          this.pollInboundDMs().catch((err) =>
            console.error('[ReminderWorker][scraper] DM poll error:', err?.message || err),
          ),
        );
      }, config.reminders.dmPollingIntervalMs);
      this.dmInterval.unref();
    } else {
      console.log('[ReminderWorker] Legacy DM scraper not configured; skipping scraper loop.');
    }

    // 2. Reminder & awaiting-choice dispatch loop (independent of scraper and inbox)
    if (hasMetaBotAuth || hasScraperAuth) {
      console.log('[ReminderWorker] Starting reminder dispatcher and choice scheduler...');
      const runReminderTick = () => {
        if (!this.isRunning) return;
        void this.trackActiveTask(
          this.checkDueReminders({
            triggerSource: 'local_interval',
            correlationId: createSchedulerCorrelationId('local'),
          }).catch((err) =>
            console.error('[ReminderWorker][reminders] Dispatch error:', err?.message || err),
          ),
        );
        void this.trackActiveTask(
          this.checkAwaitingChoices().catch((err) =>
            console.error('[ReminderWorker][choices] Check error:', err?.message || err),
          ),
        );
      };
      runReminderTick();
      this.reminderInterval = setInterval(runReminderTick, 3000);
      this.reminderInterval.unref();
    } else {
      console.log(
        '[ReminderWorker] Outbound DM channels not configured; skipping reminder dispatch loop.',
      );
    }

    // 3. Durable webhook inbox drain loop (independent of outbound DM credentials)
    if (hasInboxBacking) {
      console.log('[ReminderWorker] Starting durable webhook inbox drainer...');
      const runInboxTick = () => {
        if (!this.isRunning) return;
        void this.trackActiveTask(
          this.metaBot
            .drainWebhookInbox()
            .then(() => undefined)
            .catch((err) =>
              console.error('[ReminderWorker][webhook_inbox] Drain error:', err?.message || err),
            ),
        );
      };
      runInboxTick();
      this.inboxInterval = setInterval(runInboxTick, 3000);
      this.inboxInterval.unref();
    }
  }

  /**
   * Stops all background polling/dispatch intervals and waits for active in-flight tasks.
   */
  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.dmInterval) {
      clearInterval(this.dmInterval);
      this.dmInterval = null;
    }
    if (this.reminderInterval) {
      clearInterval(this.reminderInterval);
      this.reminderInterval = null;
    }
    if (this.inboxInterval) {
      clearInterval(this.inboxInterval);
      this.inboxInterval = null;
    }
    if (this.activeTasks.size > 0) {
      await Promise.allSettled(Array.from(this.activeTasks));
    }
    console.log('[ReminderWorker] Stopped.');
  }

  /**
   * Polls the admin DM thread to process shared Reels and commands.
   */
  async pollInboundDMs() {
    if (this.isPollingInboundDMs) return;
    this.isPollingInboundDMs = true;
    try {
      const config = loadConfig();
      const adminUsername = config.instagram.adminUsername;
      if (!adminUsername) return;

      // Locate admin thread if not cached
      if (!this.adminThreadId || !this.adminUserId) {
        const threadRes = await this.actionClient.findAdminThread(adminUsername);
        if (!threadRes.success || !threadRes.data) {
          return; // No thread yet with admin
        }
        this.adminThreadId = threadRes.data.threadId;
        this.adminUserId = threadRes.data.adminUserId;
        console.log(
          `[ReminderWorker] Connected to Admin DM thread: ${this.adminThreadId} (Admin User ID: ${this.adminUserId})`,
        );
      }

      await this.drainPendingConfirmationReplies();

      const messagesRes = await this.actionClient.getThreadMessages(this.adminThreadId);
      if (!messagesRes.success) return;

      const messages = messagesRes.data;
      const activeIds = new Set(messages.map((m) => m.itemId).filter(Boolean));
      for (const id of this.processedItemIds) {
        if (!activeIds.has(id)) {
          this.processedItemIds.delete(id);
        }
      }
      for (const id of this.failedItemAttempts.keys()) {
        if (!activeIds.has(id)) {
          this.failedItemAttempts.delete(id);
        }
      }

      // Process oldest messages first so an undo applies to the item it follows
      for (const msg of [...messages].reverse()) {
        if (!msg.itemId || this.processedItemIds.has(msg.itemId)) continue;

        // Only handle incoming messages from the admin (ignore bot's own replies without storing them)
        if (!this.adminUserId || String(msg.userId) !== this.adminUserId) {
          continue;
        }

        try {
          await this.handleAdminMessage(msg);
          this.markItemProcessed(msg.itemId);
          this.failedItemAttempts.delete(msg.itemId);
          this.pendingAdminClearStates.delete(msg.itemId);
        } catch (err: any) {
          const attempts = (this.failedItemAttempts.get(msg.itemId) ?? 0) + 1;
          if (attempts >= ReminderWorker.MAX_ITEM_ATTEMPTS) {
            console.error(
              `[ReminderWorker] Permanent failure processing admin DM item ${msg.itemId} after ${attempts} attempts; marking processed:`,
              err?.message || err,
            );
            this.markItemProcessed(msg.itemId);
            this.failedItemAttempts.delete(msg.itemId);
            this.pendingAdminClearStates.delete(msg.itemId);
          } else {
            console.error(
              `[ReminderWorker] Failed to process admin DM item ${msg.itemId} (attempt ${attempts}/${ReminderWorker.MAX_ITEM_ATTEMPTS}):`,
              err?.message || err,
            );
            this.setFailedItemAttempts(msg.itemId, attempts);
          }
        }
      }
    } finally {
      try {
        await this.drainPendingConfirmationReplies();
      } catch (drainErr) {
        console.error('[ReminderWorker] Error in post-poll confirmation reply drain:', drainErr);
      }
      this.isPollingInboundDMs = false;
    }
  }

  /**
   * Handles an individual inbound message from the admin.
   */
  private async handleAdminMessage(msg: InboundMessage) {
    const config = loadConfig();
    const intervalHours = config.reminders.defaultIntervalHours;

    // Case 1: Reel or Post was shared!
    if (msg.reel) {
      const { mediaId, shortcode, authorUsername, caption, thumbnailUrl, mediaType, reelUrl } =
        msg.reel;
      const existingItem = shortcode
        ? await Repository.getSavedItemByShortcode(shortcode, null)
        : null;
      const isTextFallbackReel = !mediaId && mediaType === 'reel' && !/\/p\//i.test(reelUrl || '');
      const resolvedMediaType =
        isTextFallbackReel && existingItem
          ? classifySavedMediaType({
              mediaType: existingItem.media_type,
              reelUrl: existingItem.reel_url,
            })
          : classifySavedMediaType({ mediaType, reelUrl });
      const canonicalUrl =
        isTextFallbackReel && existingItem
          ? formatCanonicalInstagramUrl(shortcode, resolvedMediaType, existingItem.reel_url)
          : formatCanonicalInstagramUrl(shortcode, resolvedMediaType, reelUrl);
      console.log(
        `[ReminderWorker] Detected shared ${resolvedMediaType} from admin: ${shortcode} (Media ID: ${mediaId})`,
      );

      // 1. Save to native Instagram Saved collection
      let savedOnIg = false;
      if (mediaId) {
        const saveRes = await this.actionClient.saveMedia(mediaId);
        savedOnIg = saveRes.success && saveRes.data;
        if (savedOnIg) {
          console.log(
            `[ReminderWorker] Saved ${resolvedMediaType} ${mediaId} natively on Instagram!`,
          );
        }
      }

      // 2. Upsert creator (avoid overwriting an unrelated handle like instagram_unknown)
      const creatorUsername = authorUsername || existingItem?.creator?.username || 'instagram_user';
      const sameCreatorHandle =
        !authorUsername ||
        !existingItem?.creator?.username ||
        authorUsername.toLowerCase() === existingItem.creator.username.toLowerCase();
      const creator = await Repository.upsertCreator({
        instagram_user_id:
          (sameCreatorHandle ? existingItem?.creator?.instagram_user_id : undefined) ||
          creatorUsername,
        username: creatorUsername,
        display_name:
          (sameCreatorHandle ? existingItem?.creator?.display_name : undefined) || creatorUsername,
      });

      // 3. Upsert item into Supabase with watch_status = 'watch_later'
      const nextReminderDate = new Date(Date.now() + intervalHours * 60 * 60 * 1000).toISOString();
      const nowIso = new Date().toISOString();
      const isSavedOnInstagram =
        savedOnIg || (existingItem ? existingItem.is_saved_on_instagram !== false : false);
      const savedAt = existingItem
        ? (existingItem.saved_at ??
          (savedOnIg && existingItem.is_saved_on_instagram === false ? nowIso : null))
        : savedOnIg
          ? nowIso
          : null;
      const saved = await Repository.upsertSavedReel(
        {
          instagram_media_id: existingItem?.instagram_media_id || mediaId || `id_${shortcode}`,
          shortcode,
          reel_url: canonicalUrl,
          media_type: resolvedMediaType,
          creator_id: creator.id,
          caption: caption || existingItem?.caption || null,
          thumbnail_url: thumbnailUrl || existingItem?.thumbnail_url || null,
          taken_at: existingItem?.taken_at || nowIso,
          saved_at: savedAt,
          first_detected_at: existingItem?.first_detected_at || nowIso,
          save_order_rank: existingItem?.save_order_rank ?? 1,
          watch_status: 'watch_later',
          reminder_interval_hours: intervalHours,
          next_reminder_at: nextReminderDate,
          is_saved_on_instagram: isSavedOnInstagram,
        },
        {
          resolveCreator: async () => {
            const refreshed = await Repository.upsertCreator({
              instagram_user_id:
                (sameCreatorHandle ? existingItem?.creator?.instagram_user_id : undefined) ||
                creatorUsername,
              username: creatorUsername,
              display_name:
                (sameCreatorHandle ? existingItem?.creator?.display_name : undefined) ||
                creatorUsername,
            });
            return refreshed.id;
          },
        },
      );
      if (saved) {
        this.latestAdminAdditionReelId = saved.id;
      }

      // 4. Send immediate confirmation DM to admin
      if (this.adminUserId) {
        const creatorLine = formatAddedToWatchLaterCreatorBlock(creator);
        const itemHeading = savedOnIg
          ? resolvedMediaType === 'post'
            ? '🖼️ Post saved to Watch Later & bookmarked to your Instagram Saved!'
            : '🎬 Saved to Watch Later & bookmarked to your Instagram Saved!'
          : resolvedMediaType === 'post'
            ? '🖼️ Post added to your Watch Later!'
            : '🎬 Added to your Watch Later!';
        const confirmText = `${itemHeading}${creatorLine}\n\nI will remind you about this in ${intervalHours} hours ⏰\n(Reply "done" when you've watched it)`;
        await this.actionClient.sendDirectMessage(this.adminUserId, confirmText);
      }
      return;
    }

    // Case 2: Text command (e.g. "done", "watched", "stop all", "cancel", "cancel reminder")
    if (msg.text) {
      const cancelCmd = parseCancelCommand(msg.text);
      if (cancelCmd) {
        if (this.adminUserId) {
          if (cancelCmd.invalidCreatorTarget) {
            const example = cancelCmd.isCancelAddition
              ? 'clear @[creator]'
              : 'cancel reminder for @[creator]';
            const rawTarget = cancelCmd.invalidCreatorTarget;
            const shownTarget =
              rawTarget.length > 100 ? `${rawTarget.slice(0, 100)}...` : rawTarget;
            const reply = `ℹ️ Could not find a valid creator handle in "${shownTarget}". Reply e.g. "${example}".`;
            const sendResult = await this.actionClient.sendDirectMessage(this.adminUserId, reply);
            if (!sendResult.success) {
              console.error('[ReminderWorker] Failed to send admin error reply:', sendResult.error);
              this.enqueuePendingAdminConfirmationReply(reply);
            }
            return;
          }

          if (cancelCmd.isCancelAddition) {
            if (cancelCmd.targetCreator) {
              let pinnedState = msg.itemId
                ? this.pendingAdminClearStates.get(msg.itemId)
                : undefined;
              if (!pinnedState && msg.itemId) {
                pinnedState = {
                  toDeleteIds: [],
                  toRevertIds: [],
                  reels: [],
                  deletedIds: [],
                  revertedIds: [],
                };
                this.pendingAdminClearStates.set(msg.itemId, pinnedState);
              }
              const result = await Repository.clearWatchLaterForCreator(
                this.adminUserId,
                cancelCmd.targetCreator,
                {
                  includeUnattributedFallback: true,
                  pinnedState,
                },
              );
              if (msg.itemId) {
                this.pendingAdminClearStates.delete(msg.itemId);
              }
              const reply =
                result.clearedReels.length > 0
                  ? `❌ Cleared ${result.clearedReels.length} item(s) by @${cancelCmd.targetCreator} from your Watch Later.`
                  : `ℹ️ No Watch Later items found from @${cancelCmd.targetCreator}.`;
              const sendResult = await this.actionClient.sendDirectMessage(this.adminUserId, reply);
              if (!sendResult.success) {
                console.error(
                  '[ReminderWorker] Failed to send admin clear reply:',
                  sendResult.error,
                );
                this.enqueuePendingAdminConfirmationReply(reply);
              }
            } else {
              const targetReelId = this.latestAdminAdditionReelId ?? undefined;
              const cancelled = await Repository.cancelRecentAdditionForSender(this.adminUserId, {
                targetReelId,
                includeUnattributedFallback: true,
              });
              if (cancelled && this.latestAdminAdditionReelId === cancelled.cancelledReel.id) {
                this.latestAdminAdditionReelId = null;
              }
              const reply = cancelled
                ? `❌ Cancelled! Removed ${formatHumanReelLabel(cancelled.cancelledReel, 40)} from your Watch Later.`
                : `ℹ️ No recent item found in your Watch Later to cancel.`;
              const sendResult = await this.actionClient.sendDirectMessage(this.adminUserId, reply);
              if (!sendResult.success) {
                console.error(
                  '[ReminderWorker] Failed to send admin cancel reply:',
                  sendResult.error,
                );
                this.enqueuePendingAdminConfirmationReply(reply);
              }
            }
          } else if (cancelCmd.isCancelReminder) {
            const result = await Repository.cancelReminderForSender(this.adminUserId, {
              targetCreator: cancelCmd.targetCreator,
              includeUnattributedFallback: true,
            });
            const reply = result
              ? `⏰ Reminder cancelled for ${formatHumanReelLabel(result.updatedReel, 40)}. It will remain saved in your Watch Later list without alerts.`
              : `ℹ️ No active reminder found to cancel.`;
            const sendResult = await this.actionClient.sendDirectMessage(this.adminUserId, reply);
            if (!sendResult.success) {
              console.error(
                '[ReminderWorker] Failed to send admin cancel reminder reply:',
                sendResult.error,
              );
              this.enqueuePendingAdminConfirmationReply(reply);
            }
          }
        }
        return;
      }

      const { isCommand, markAll } = parseWatchedStopCommand(msg.text);
      if (isCommand) {
        const { updatedReels, remainingCount, remainingReels } =
          await Repository.markWatchedForInstagramSender(this.adminUserId || '', {
            markAll,
            includeUnattributedFallback: true,
          });
        if (this.adminUserId) {
          const reply = formatWatchedConfirmationMessage(
            updatedReels,
            remainingCount,
            markAll,
            remainingReels,
          );
          const sendResult = await this.actionClient.sendDirectMessage(this.adminUserId, reply);
          if (!sendResult.success) {
            console.error('[ReminderWorker] Failed to send admin watched reply:', sendResult.error);
            this.enqueuePendingAdminConfirmationReply(reply);
          }
        }
        return;
      }
    }
  }

  /**
   * Flushes pending confirmation replies to the admin (bounded to at most 5 per call, non-blocking).
   */
  private async drainPendingConfirmationReplies(): Promise<void> {
    if (this.pendingAdminConfirmationReplies.length === 0 || !this.adminUserId) {
      return;
    }
    const now = Date.now();
    const readyItems: Array<{ reply: string; attempts: number; nextRetryAt: number }> = [];
    const unreadyItems: Array<{ reply: string; attempts: number; nextRetryAt: number }> = [];

    for (const item of this.pendingAdminConfirmationReplies) {
      if (readyItems.length < 5 && now >= item.nextRetryAt) {
        readyItems.push(item);
      } else {
        unreadyItems.push(item);
      }
    }

    if (readyItems.length === 0) return;

    const retryQueue: Array<{ reply: string; attempts: number; nextRetryAt: number }> = [];
    for (let i = 0; i < readyItems.length; i++) {
      const item = readyItems[i];
      try {
        const res = await this.actionClient.sendDirectMessage(this.adminUserId, item.reply);
        if (!res.success) {
          const attempts = item.attempts + 1;
          if (attempts < 5) {
            retryQueue.push({
              reply: item.reply,
              attempts,
              nextRetryAt: now + Math.min(60000, 1000 * Math.pow(2, attempts)),
            });
          } else {
            console.error(
              `[ReminderWorker] Dropping admin confirmation reply after 5 failed attempts: ${item.reply.slice(0, 50)}...`,
            );
          }
        }
      } catch (err: any) {
        console.error(
          '[ReminderWorker] Transport error flushing admin confirmation reply:',
          err?.message || err,
        );
        const attempts = item.attempts + 1;
        if (attempts < 5) {
          retryQueue.push({
            reply: item.reply,
            attempts,
            nextRetryAt: now + Math.min(60000, 1000 * Math.pow(2, attempts)),
          });
        }
        const unattempted = readyItems.slice(i + 1);
        retryQueue.push(...unattempted);
        break;
      }
    }
    this.pendingAdminConfirmationReplies = [...retryQueue, ...unreadyItems].slice(
      0,
      ReminderWorker.MAX_PENDING_CONFIRMATION_REPLIES,
    );
  }

  /**
   * Returns the active suppression expiry epoch (ms) for a reel/schedule key, or null if not suppressed.
   */
  public getSuppressedUntilMs(
    reelId: string,
    nextReminderAt: string | null | undefined,
  ): number | null {
    const key = `${reelId}:${nextReminderAt || ''}`;
    const expiresAt = this.failedReelSuppression.get(key);
    if (expiresAt === undefined) return null;
    if (expiresAt <= Date.now()) {
      this.failedReelSuppression.delete(key);
      return null;
    }
    return expiresAt;
  }

  /**
   * Dispatches reminders for any Reels that are due.
   */
  async checkDueReminders(options?: {
    senderId?: string;
    triggerSource?: SchedulerTriggerSource;
    correlationId?: string;
  }) {
    const cleanSender = options?.senderId ? String(options.senderId).trim() : undefined;
    const scopeKey = cleanSender ? `sender:${cleanSender}` : 'global';
    const triggerSource: SchedulerTriggerSource =
      options?.triggerSource ?? (cleanSender ? 'durable_object_alarm' : 'cron');
    const correlationId = options?.correlationId || createSchedulerCorrelationId('due');

    if (isStagingEnvironment() && (!cleanSender || !isAuthorizedStagingTestSender(cleanSender))) {
      return;
    }

    if (
      this.inFlightDispatchScopes.has(scopeKey) ||
      (scopeKey === 'global' && this.isDispatching)
    ) {
      console.log('[ReminderWorker] Reminder dispatch already in progress, skipping tick.');
      return;
    }
    this.inFlightDispatchScopes.add(scopeKey);
    if (scopeKey === 'global') {
      this.isDispatching = true;
    }

    try {
      const now = Date.now();
      // Clean up expired entries in the suppression map
      for (const [key, expireTime] of this.failedReelSuppression.entries()) {
        if (now >= expireTime) {
          this.failedReelSuppression.delete(key);
        }
      }

      const isSameInstant = (
        a: string | null | undefined,
        b: string | null | undefined,
      ): boolean => {
        const normA = a ?? null;
        const normB = b ?? null;
        if (normA === null || normB === null) return normA === normB;
        const timeA = new Date(normA).getTime();
        const timeB = new Date(normB).getTime();
        return !isNaN(timeA) && !isNaN(timeB) && timeA === timeB;
      };

      // Prune stale checkpoints older than 24 hours only if the reel's due schedule has changed or is no longer due (bounded to 10 per tick with backoff)
      let expiryChecks = 0;
      for (const [key, checkpoint] of Array.from(this.deliveredPersistenceCheckpoints.entries())) {
        if (expiryChecks >= 10) break;
        if (now > checkpoint.deliveryTimestamp + 24 * 3600 * 1000) {
          if (now < checkpoint.nextRetryAt) continue;
          expiryChecks++;
          let fresh: SavedReel | null = null;
          let lookupFailed = false;
          try {
            fresh = await Repository.getSavedItemById(checkpoint.reelId);
          } catch (err) {
            lookupFailed = true;
            console.warn(
              `[ReminderWorker] Checkpoint expiry lookup failed for reel ${checkpoint.reelId}; retaining checkpoint:`,
              err,
            );
            checkpoint.attempts = (checkpoint.attempts || 0) + 1;
            checkpoint.nextRetryAt =
              now + Math.min(3600000, 60000 * Math.pow(2, checkpoint.attempts));
          }
          if (!lookupFailed) {
            const isStillDue =
              fresh &&
              fresh.watch_status === 'watch_later' &&
              fresh.next_reminder_at &&
              (checkpoint.expectedNextReminderAt === null
                ? false
                : isSameInstant(fresh.next_reminder_at, checkpoint.expectedNextReminderAt));
            if (!isStillDue) {
              this.deliveredPersistenceCheckpoints.delete(key);
            }
          }
        }
      }

      // 1. Retry persistence for delivered reminders first without re-sending DMs (bounded to 10 per tick with backoff)
      let checkpointRecoveries = 0;
      for (const [key, checkpoint] of Array.from(this.deliveredPersistenceCheckpoints.entries())) {
        if (checkpointRecoveries >= 10) break;
        if (now < checkpoint.nextRetryAt) continue;
        checkpointRecoveries++;
        try {
          const fresh = await Repository.getSavedItemById(checkpoint.reelId);
          const matchesExpectation =
            checkpoint.expectedNextReminderAt === null
              ? (fresh?.next_reminder_at ?? null) === null
              : isSameInstant(fresh?.next_reminder_at, checkpoint.expectedNextReminderAt);
          if (!fresh || !matchesExpectation) {
            this.deliveredPersistenceCheckpoints.delete(key);
            continue;
          }
          await Repository.recordReminderSent(checkpoint.reelId, checkpoint.nextDate, {
            expectedNextReminderAt: checkpoint.expectedNextReminderAt,
            expectedIntervalSeconds: checkpoint.expectedIntervalSeconds,
            expectedIntervalHours: checkpoint.expectedIntervalHours,
            claimToken: checkpoint.claimToken,
          });
          this.deliveredPersistenceCheckpoints.delete(key);
        } catch {
          checkpoint.attempts = (checkpoint.attempts || 0) + 1;
          checkpoint.nextRetryAt =
            now + Math.min(3600000, 60000 * Math.pow(2, checkpoint.attempts));
        }
      }

      const queryStartMs = Date.now();
      const allDueReels = await Repository.getReelsDueForReminder(
        cleanSender ? { senderId: cleanSender } : undefined,
      );
      const queryDurationMs = Date.now() - queryStartMs;

      // Filter out temporarily suppressed reminders and delivered checkpoints so we never re-send DMs
      const eligibleReels = allDueReels.filter((r) => {
        const suppressionKey = `${r.id}:${r.next_reminder_at || ''}`;
        return (
          !this.failedReelSuppression.has(suppressionKey) &&
          !this.deliveredPersistenceCheckpoints.has(suppressionKey)
        );
      });

      logSchedulerEvent('info', 'due_reminders_queried', {
        correlationId,
        triggerSource,
        recipient: cleanSender ? redactRecipientForLogs(cleanSender) : 'all',
        dueCount: allDueReels.length,
        eligibleCount: eligibleReels.length,
        queryDurationMs,
        queriedAt: new Date().toISOString(),
      });

      if (allDueReels.length === 0) return;
      if (eligibleReels.length === 0) return;

      // Limit batch size per dispatch tick to avoid unbounded execution latency
      const BATCH_LIMIT = 10;
      const dueReels = eligibleReels.slice(0, BATCH_LIMIT);

      const config = loadConfig();
      const intervalHours = config.reminders.defaultIntervalHours;

      console.log(
        `[ReminderWorker] Found ${allDueReels.length} Reel(s) due for reminder (dispatching batch of ${dueReels.length}).`,
      );

      for (const reel of dueReels) {
        if (!reel.next_reminder_at) continue;

        // Atomically acquire a persistent lease in DB before dispatching so multiple worker
        // instances cannot double-send the same reminder.
        let claim: { claimed: boolean; claimToken?: string; reel?: SavedReel };
        try {
          claim = await Repository.claimDueReminder(
            reel.id,
            reel.next_reminder_at,
            ReminderWorker.REMINDER_CLAIM_LEASE_SECONDS,
          );
        } catch (err: any) {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'reminder_worker',
              event: 'reminder_claim_failed',
              reminderId: reel.id,
              shortcode: reel.shortcode,
              errorMessage: err.message || String(err),
            }),
          );
          this.failedReelSuppression.set(
            `${reel.id}:${reel.next_reminder_at || ''}`,
            Date.now() + 5 * 60 * 1000,
          );
          continue;
        }

        if (!claim.claimed || !claim.claimToken || !claim.reel) {
          continue;
        }

        const claimToken = claim.claimToken;
        const freshReel = claim.reel;
        const attemptNumber = freshReel.reminder_attempt_count || 1;
        const dispatchStartMs = Date.now();
        const scheduledForMs = freshReel.next_reminder_at
          ? Date.parse(freshReel.next_reminder_at)
          : Number.NaN;
        logSchedulerEvent('info', 'reminder_claimed', {
          correlationId,
          triggerSource,
          reminderId: freshReel.id,
          shortcode: freshReel.shortcode,
          scheduleRevision: freshReel.schedule_revision ?? null,
          recipient: redactRecipientForLogs(freshReel.instagram_sender_id),
          attempt: attemptNumber,
          scheduledFor: freshReel.next_reminder_at ?? null,
          claimedAt: new Date(dispatchStartMs).toISOString(),
          schedulerLatenessMs: !Number.isNaN(scheduledForMs)
            ? dispatchStartMs - scheduledForMs
            : null,
        });

        if (
          freshReel.watch_status !== 'watch_later' ||
          !freshReel.next_reminder_at ||
          new Date(freshReel.next_reminder_at).getTime() > Date.now() ||
          String(freshReel.instagram_sender_id || '') !== String(reel.instagram_sender_id || '')
        ) {
          await Repository.releaseReminderClaim(freshReel.id, claimToken, 'scheduled', {
            decrementAttempt: true,
          }).catch(() => {});
          continue;
        }

        const recipientSenderId = freshReel.instagram_sender_id;
        const hasRecipient = Boolean(
          recipientSenderId || (this.adminUserId && config.instagram.isConfigured),
        );
        if (!hasRecipient) {
          console.warn(
            JSON.stringify({
              level: 'warn',
              component: 'reminder_worker',
              event: 'reminder_no_recipient',
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              attempt: attemptNumber,
            }),
          );
          await Repository.releaseReminderClaim(freshReel.id, claimToken, 'scheduled', {
            decrementAttempt: true,
          }).catch(() => {});
          this.failedReelSuppression.set(
            `${freshReel.id}:${freshReel.next_reminder_at || ''}`,
            Date.now() + 5 * 60 * 1000,
          );
          continue;
        }

        // Revalidate claim ownership and active schedule immediately before sending DM
        // so a concurrently cancelled or rescheduled reminder is never delivered.
        // Fail closed on DB lookup errors rather than falling back to stale data.
        let latestBeforeSend: Awaited<ReturnType<typeof Repository.getSavedItemById>>;
        try {
          latestBeforeSend = await Repository.getSavedItemById(freshReel.id);
        } catch (lookupErr: any) {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'reminder_worker',
              event: 'reminder_pre_send_lookup_failed',
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              errorMessage: lookupErr?.message || String(lookupErr),
            }),
          );
          await Repository.releaseReminderClaim(freshReel.id, claimToken, 'scheduled', {
            decrementAttempt: true,
          }).catch(() => {});
          this.failedReelSuppression.set(
            `${freshReel.id}:${freshReel.next_reminder_at || ''}`,
            Date.now() + 60 * 1000,
          );
          continue;
        }
        if (
          !latestBeforeSend ||
          latestBeforeSend.watch_status !== 'watch_later' ||
          latestBeforeSend.reminder_claim_token !== claimToken ||
          !isSameInstant(latestBeforeSend.next_reminder_at, freshReel.next_reminder_at)
        ) {
          await Repository.releaseReminderClaim(freshReel.id, claimToken, 'scheduled', {
            decrementAttempt: true,
          }).catch(() => {});
          continue;
        }

        const reminderText = formatWatchLaterReminderMessage(freshReel);
        const graphApiVersion = getMetaGraphApiVersion();
        let deliveryResult: DirectMessageDeliveryResult = {
          delivered: false,
          errorCategory: 'not_configured',
          retryable: true,
          errorMessage: 'No active delivery channel configured',
          graphApiVersion,
        };

        try {
          if (recipientSenderId && this.metaBot.isConfigured) {
            const hasCustomSendWrapper =
              this.metaBot.sendDirectMessage !==
              MetaInstagramBotService.prototype.sendDirectMessage;
            if (hasCustomSendWrapper) {
              const ok = await this.metaBot.sendDirectMessage(recipientSenderId, reminderText);
              deliveryResult = {
                delivered: Boolean(ok),
                errorCategory: ok ? 'none' : 'transient',
                retryable: !ok,
                errorMessage: ok ? undefined : 'Direct message delivery returned false',
                graphApiVersion,
              };
            } else {
              deliveryResult = await this.metaBot.sendDirectMessageWithResult(
                recipientSenderId,
                reminderText,
                {
                  telemetry: {
                    correlationId,
                    reminderId: freshReel.id,
                    shortcode: freshReel.shortcode,
                    triggerSource,
                  },
                },
              );
              if (!deliveryResult.delivered && deliveryResult.errorCategory === 'window_expired') {
                let activeToken: SenderNotificationToken | null = null;
                let tokenLookupFailed = false;
                try {
                  activeToken = await Repository.getActiveNotificationTokenForSender(
                    recipientSenderId,
                    freshReel.id,
                  );
                } catch (tokenErr: any) {
                  tokenLookupFailed = true;
                  deliveryResult = {
                    delivered: false,
                    errorCategory: 'transient',
                    retryable: true,
                    errorMessage: `Notification token lookup failed: ${tokenErr?.message || tokenErr}`,
                    graphApiVersion,
                  };
                }
                if (!tokenLookupFailed && activeToken) {
                  // Revalidate reminder state and claim ownership immediately before fallback token send
                  let stillOwned = true;
                  try {
                    const recheckedReel = await Repository.getSavedItemById(freshReel.id);
                    stillOwned = Boolean(
                      recheckedReel &&
                      recheckedReel.watch_status === 'watch_later' &&
                      recheckedReel.reminder_claim_token === claimToken &&
                      recheckedReel.next_reminder_at === freshReel.next_reminder_at,
                    );
                  } catch (recheckErr: any) {
                    stillOwned = false;
                    deliveryResult = {
                      delivered: false,
                      errorCategory: 'transient',
                      retryable: true,
                      errorMessage: `Pre-token-send revalidation failed: ${recheckErr?.message || recheckErr}`,
                      graphApiVersion,
                    };
                  }
                  if (!stillOwned) {
                    if (!deliveryResult.retryable) {
                      await Repository.releaseReminderClaim(freshReel.id, claimToken, 'scheduled', {
                        decrementAttempt: true,
                      }).catch(() => {});
                      continue;
                    }
                  } else {
                    const isOneTime = activeToken.token_type === 'one_time_notif';
                    let otnClaimed = true;
                    if (isOneTime) {
                      try {
                        otnClaimed = await Repository.claimOneTimeNotificationToken(activeToken.id);
                      } catch (claimErr: any) {
                        otnClaimed = false;
                        deliveryResult = {
                          delivered: false,
                          errorCategory: 'transient',
                          retryable: true,
                          errorMessage: `One-time token pre-send claim failed: ${claimErr?.message || claimErr}`,
                          graphApiVersion,
                        };
                      }
                    }
                    if (otnClaimed) {
                      const tokenResult = await this.metaBot.sendDirectMessageWithResult(
                        recipientSenderId,
                        reminderText,
                        {
                          notificationToken: {
                            token: activeToken.token,
                            type: activeToken.token_type,
                          },
                          telemetry: {
                            correlationId,
                            reminderId: freshReel.id,
                            shortcode: freshReel.shortcode,
                            triggerSource,
                          },
                        },
                      );
                      deliveryResult = tokenResult;
                      if (tokenResult.delivered) {
                        if (!isOneTime) {
                          await Repository.markNotificationTokenStatus(activeToken.id, undefined, {
                            markUsedNow: true,
                          }).catch(() => {});
                        }
                      } else if (
                        tokenResult.graphCode === 10 ||
                        tokenResult.graphCode === 100 ||
                        tokenResult.graphCode === 200 ||
                        tokenResult.errorCategory === 'auth_failed' ||
                        tokenResult.errorCategory === 'recipient_unavailable'
                      ) {
                        await Repository.markNotificationTokenStatus(
                          activeToken.id,
                          'EXPIRED',
                        ).catch(() => {});
                      } else if (isOneTime && tokenResult.retryable && !tokenResult.ambiguous) {
                        await Repository.markNotificationTokenStatus(activeToken.id, 'ACTIVE', {
                          expectedStatus: 'USED',
                        }).catch(() => {});
                      }
                    }
                  }
                }
              }
            }
          } else if (!recipientSenderId && this.adminUserId && config.instagram.isConfigured) {
            const sendResult = await this.actionClient.sendDirectMessage(
              this.adminUserId,
              reminderText,
            );
            const ok = sendResult.success && sendResult.data === true;
            deliveryResult = {
              delivered: ok,
              errorCategory: ok ? 'none' : 'transient',
              retryable: !ok,
              errorMessage: ok
                ? undefined
                : sendResult.success
                  ? 'Admin DM failed'
                  : sendResult.error.message,
              graphApiVersion,
            };
          }
        } catch (err: any) {
          deliveryResult = {
            delivered: false,
            errorCategory: 'transient',
            retryable: true,
            errorMessage: err?.message || String(err),
            graphApiVersion,
          };
        }

        const durationMs = Date.now() - dispatchStartMs;
        const redactedRecipient = recipientSenderId
          ? `***${recipientSenderId.slice(-4)}`
          : '(admin)';

        if (deliveryResult.delivered) {
          console.log(
            JSON.stringify({
              level: 'info',
              component: 'reminder_worker',
              event: 'reminder_delivered',
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              attempt: attemptNumber,
              graphApiVersion: deliveryResult.graphApiVersion,
              durationMs,
            }),
          );

          // Calculate next reminder date only after confirmed delivery:
          // Short intervals (< 1 hour) are one-time reminders (next_reminder_at = null)
          // Longer intervals (>= 1 hour) repeat with a gentle 24-hour cadence
          const intervalSec =
            freshReel.reminder_interval_seconds ??
            (freshReel.reminder_interval_hours
              ? freshReel.reminder_interval_hours * 3600
              : intervalHours * 3600);
          const nextDate: string | null =
            intervalSec >= 3600 ? new Date(Date.now() + 24 * 3600 * 1000).toISOString() : null;

          const recordStartMs = Date.now();
          try {
            await Repository.recordReminderSent(freshReel.id, nextDate, {
              expectedNextReminderAt: freshReel.next_reminder_at,
              expectedIntervalSeconds: freshReel.reminder_interval_seconds ?? null,
              expectedIntervalHours: freshReel.reminder_interval_hours ?? null,
              claimToken,
            });
            const recordedAtMs = Date.now();
            const dueMs = freshReel.next_reminder_at
              ? Date.parse(freshReel.next_reminder_at)
              : Number.NaN;
            logSchedulerEvent('info', 'reminder_delivery_recorded', {
              correlationId,
              triggerSource,
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              deliveryStatus: nextDate ? 'scheduled' : 'delivered',
              nextReminderAt: nextDate,
              recordedAt: new Date(recordedAtMs).toISOString(),
              recordDurationMs: recordedAtMs - recordStartMs,
              endToEndFromDueMs: !Number.isNaN(dueMs) ? recordedAtMs - dueMs : null,
            });
          } catch (err: any) {
            console.error(
              `[ReminderWorker] Failed to record reminder for reel ${freshReel.shortcode}:`,
              err.message || err,
            );
            const suppressionKey = `${freshReel.id}:${freshReel.next_reminder_at || ''}`;
            if (this.failedReelSuppression.size >= 1000) {
              const firstKey = this.failedReelSuppression.keys().next().value;
              if (firstKey) this.failedReelSuppression.delete(firstKey);
            }
            this.failedReelSuppression.set(suppressionKey, Date.now() + 5 * 60 * 1000);

            this.setDeliveredPersistenceCheckpoint(suppressionKey, {
              reelId: freshReel.id,
              nextDate,
              expectedNextReminderAt: freshReel.next_reminder_at,
              expectedIntervalSeconds: freshReel.reminder_interval_seconds ?? null,
              expectedIntervalHours: freshReel.reminder_interval_hours ?? null,
              claimToken,
            });

            try {
              const fallbackUpdated = await Repository.updateReminderSchedule(
                freshReel.id,
                nextDate,
                undefined,
                {
                  expectedNextReminderAt: freshReel.next_reminder_at,
                  expectedIntervalSeconds: freshReel.reminder_interval_seconds ?? null,
                  expectedIntervalHours: freshReel.reminder_interval_hours ?? null,
                  expectedWatchStatus: 'watch_later',
                  expectedClaimToken: claimToken,
                  preserveScheduleRevision: true,
                  lastRemindedAt: new Date().toISOString(),
                },
              );
              const existingCheckpoint = this.deliveredPersistenceCheckpoints.get(suppressionKey);
              if (fallbackUpdated && existingCheckpoint) {
                existingCheckpoint.expectedNextReminderAt = nextDate;
                // updateReminderSchedule cleared the DB claim token, so future checkpoint retries
                // must rely on expectedNextReminderAt rather than the cleared claimToken.
                existingCheckpoint.claimToken = undefined;
              }
            } catch (fallbackErr: any) {
              console.error(
                `[ReminderWorker] Fallback schedule update failed for reel ${freshReel.shortcode}:`,
                fallbackErr.message || fallbackErr,
              );
            }
          }
        } else if (deliveryResult.errorCategory === 'window_expired') {
          console.warn(
            JSON.stringify({
              level: 'warn',
              component: 'reminder_worker',
              event: 'reminder_blocked_window_expired',
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              attempt: attemptNumber,
              graphApiVersion: deliveryResult.graphApiVersion,
              errorCategory: deliveryResult.errorCategory,
              durationMs,
            }),
          );
          const recStartMs = Date.now();
          try {
            await Repository.recordReminderDeliveryOutcome(freshReel.id, claimToken, {
              status: 'window_blocked',
              errorCategory: deliveryResult.errorCategory,
              errorMessage: deliveryResult.errorMessage,
              expectedNextReminderAt: freshReel.next_reminder_at,
            });
            logSchedulerEvent('info', 'reminder_delivery_recorded', {
              correlationId,
              triggerSource,
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              deliveryStatus: 'window_blocked',
              nextReminderAt: null,
              recordedAt: new Date().toISOString(),
              recordDurationMs: Date.now() - recStartMs,
            });
          } catch (err: any) {
            console.error(
              `[ReminderWorker] Failed to record window_blocked outcome for ${freshReel.shortcode}:`,
              err.message || err,
            );
          }
        } else if (deliveryResult.ambiguous) {
          console.warn(
            JSON.stringify({
              level: 'warn',
              component: 'reminder_worker',
              event: 'reminder_outcome_ambiguous',
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              attempt: attemptNumber,
              graphApiVersion: deliveryResult.graphApiVersion,
              errorCategory: deliveryResult.errorCategory,
              durationMs,
            }),
          );
          const recStartMs = Date.now();
          try {
            await Repository.recordReminderDeliveryOutcome(freshReel.id, claimToken, {
              status: 'ambiguous',
              errorCategory: deliveryResult.errorCategory,
              errorMessage: deliveryResult.errorMessage,
              expectedNextReminderAt: freshReel.next_reminder_at,
            });
            logSchedulerEvent('info', 'reminder_delivery_recorded', {
              correlationId,
              triggerSource,
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              deliveryStatus: 'ambiguous',
              nextReminderAt: null,
              recordedAt: new Date().toISOString(),
              recordDurationMs: Date.now() - recStartMs,
            });
          } catch (err: any) {
            console.error(
              `[ReminderWorker] Failed to record ambiguous outcome for ${freshReel.shortcode}:`,
              err.message || err,
            );
          }
        } else if (
          (deliveryResult.retryable || deliveryResult.errorCategory === 'not_configured') &&
          attemptNumber < ReminderWorker.MAX_REMINDER_DELIVERY_ATTEMPTS
        ) {
          const backoffMs = Math.min(
            60 * 60 * 1000,
            5 * 60 * 1000 * Math.pow(2, Math.max(0, attemptNumber - 1)),
          );
          const retryDate = new Date(Date.now() + backoffMs).toISOString();
          console.warn(
            JSON.stringify({
              level: 'warn',
              component: 'reminder_worker',
              event: 'reminder_retry_scheduled',
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              attempt: attemptNumber,
              graphApiVersion: deliveryResult.graphApiVersion,
              errorCategory: deliveryResult.errorCategory,
              nextRetryAt: retryDate,
              durationMs,
            }),
          );
          const recStartMs = Date.now();
          try {
            await Repository.recordReminderDeliveryOutcome(freshReel.id, claimToken, {
              status: 'retry_scheduled',
              errorCategory: deliveryResult.errorCategory,
              errorMessage: deliveryResult.errorMessage,
              nextRetryAt: retryDate,
              expectedNextReminderAt: freshReel.next_reminder_at,
            });
            logSchedulerEvent('info', 'reminder_delivery_recorded', {
              correlationId,
              triggerSource,
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              deliveryStatus: 'retry_scheduled',
              nextReminderAt: retryDate,
              recordedAt: new Date().toISOString(),
              recordDurationMs: Date.now() - recStartMs,
            });
          } catch (err: any) {
            console.error(
              `[ReminderWorker] Failed to schedule retry for reel ${freshReel.shortcode}:`,
              err.message || err,
            );
          }
        } else {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'reminder_worker',
              event: 'reminder_delivery_failed',
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              attempt: attemptNumber,
              graphApiVersion: deliveryResult.graphApiVersion,
              errorCategory: deliveryResult.errorCategory,
              durationMs,
            }),
          );
          const recStartMs = Date.now();
          try {
            await Repository.recordReminderDeliveryOutcome(freshReel.id, claimToken, {
              status: 'failed',
              errorCategory: deliveryResult.errorCategory,
              errorMessage: deliveryResult.errorMessage,
              expectedNextReminderAt: freshReel.next_reminder_at,
            });
            logSchedulerEvent('info', 'reminder_delivery_recorded', {
              correlationId,
              triggerSource,
              reminderId: freshReel.id,
              shortcode: freshReel.shortcode,
              recipient: redactedRecipient,
              deliveryStatus: 'failed',
              nextReminderAt: null,
              recordedAt: new Date().toISOString(),
              recordDurationMs: Date.now() - recStartMs,
            });
          } catch (err: any) {
            console.error(
              `[ReminderWorker] Failed to record permanent failure for ${freshReel.shortcode}:`,
              err.message || err,
            );
          }
        }
      }
    } finally {
      this.inFlightDispatchScopes.delete(scopeKey);
      if (scopeKey === 'global') {
        this.isDispatching = false;
      }
    }
  }

  /**
   * Checks for reels whose 10-minute wait window for user reminder input has elapsed.
   * If the user didn't specify a time within 10 minutes, automatically sets a default 10-hour reminder
   * and notifies the user with the exact trigger time!
   */
  async checkAwaitingChoices(options?: {
    senderId?: string;
    triggerSource?: SchedulerTriggerSource;
    correlationId?: string;
  }) {
    const cleanSender = options?.senderId ? String(options.senderId).trim() : undefined;
    if (isStagingEnvironment() && (!cleanSender || !isAuthorizedStagingTestSender(cleanSender))) {
      return;
    }
    const scopeKey = cleanSender ? `sender:${cleanSender}` : 'global';
    if (
      this.inFlightChoiceScopes.has(scopeKey) ||
      (scopeKey === 'global' && this.isCheckingChoices)
    ) {
      console.log('[ReminderWorker] Choice check already in progress, skipping tick.');
      return;
    }
    this.inFlightChoiceScopes.add(scopeKey);
    if (scopeKey === 'global') {
      this.isCheckingChoices = true;
    }

    try {
      const expiredReels = await Repository.getReelsAwaitingChoiceDue(
        cleanSender ? { senderId: cleanSender } : undefined,
      );
      if (expiredReels.length === 0) return;

      const config = loadConfig();
      const defaultHours = config.reminders.defaultIntervalHours || 10;

      for (const reel of expiredReels) {
        if (!reel.awaiting_reminder_choice_until) {
          continue;
        }
        const { reel: activatedReel, targetTime } = await Repository.activateDefaultReminder(
          reel.id,
          reel.awaiting_reminder_choice_until,
          defaultHours,
        );
        if (!activatedReel) {
          // CAS race lost or deadline refreshed: another tick or worker handled this reel, or sender re-shared it
          continue;
        }

        const senderTz = activatedReel.instagram_sender_id
          ? await Repository.getSenderTimezone(activatedReel.instagram_sender_id)
          : undefined;
        const targetStr = formatTargetTime(targetTime, new Date(), senderTz);

        const defaultNotice = formatDefaultReminderNotice(activatedReel, defaultHours, targetStr);

        console.log(
          `[ReminderWorker] ⏰ 10-minute wait expired for reel ${activatedReel.shortcode}. Set default ${defaultHours}h reminder (${targetStr}).`,
        );

        if (activatedReel.instagram_sender_id && this.metaBot.isConfigured) {
          await this.metaBot.sendDirectMessage(activatedReel.instagram_sender_id, defaultNotice);
        }
      }
    } finally {
      this.inFlightChoiceScopes.delete(scopeKey);
      if (scopeKey === 'global') {
        this.isCheckingChoices = false;
      }
    }
  }
}
