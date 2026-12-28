import crypto from 'node:crypto';
import type { Creator, WatchStatus } from '../types.ts';
import { buildMetaGraphUrl, getMetaGraphApiVersion } from '../config.ts';
import {
  generateUserVaultKey,
  getAdminVaultKey,
  createOtpDurable,
  isOtpActiveDurable,
  OtpCapacityError,
  isHostedOrProductionEnvironment,
  createMagicTokenDurable,
} from './vaultAuthService.ts';
import { safeStringEqual } from '../middleware/security.ts';
import {
  Repository,
  SenderReminderConflictError,
  SenderDeletionBarrierError,
} from '../db/repository.ts';
import { isSupabaseConfigured } from '../db/client.ts';
import { fetchReelMetadata } from './reelMetadataResolver.ts';
import {
  parseDuration,
  formatTargetTime,
  isSameInstant,
  isAmbiguousNumericDate,
} from '../utils/duration.ts';
import {
  CALENDAR_EXPORT_URL_PLACEHOLDER,
  CalendarExportService,
  CalendarExportStaleScheduleError,
  CalendarExportUnavailableError,
  redactCalendarExportUrlsInMessages,
} from './calendarExportService.ts';
import { getTimeZoneSummary } from '../utils/timezone.ts';
import { getWorkerWaitUntil } from '../utils/workerContext.ts';
import { extractCreatorQueryWithFilter, extractCreatorQuery } from '../utils/creatorQuery.ts';
import {
  classifySavedMediaType,
  extractInstagramShortcodeAndPath,
  formatCanonicalInstagramUrl,
  resolveInboundMediaClassification,
} from '../utils/mediaType.ts';
import {
  parseWatchedStopCommand,
  parseCancelCommand,
  parseTargetedWatchedCommand,
  parseTargetedReminderUpdateCommand,
  isGreetingOrHelpMessage,
  isHelpCommandMessage,
  formatBotGreetingMessage,
  formatBotHelpMessage,
  formatHumanReelLabel,
  extractPublicCreatorUsername,
  formatAddedToWatchLaterCreatorBlock,
  formatWatchedConfirmationMessage,
  formatReminderSetMessage,
  formatCreatorDisplayLabel,
  formatCreatorSearchMessages,
  formatSenderConflictRejectionMessage,
  parseQueueCommand,
  formatWatchLaterQueueMessage,
  isScheduleBeyond24Hours,
  format24HourWindowNotice,
  formatSenderlessCalendarLimitationNotice,
  isPlaceholderCreator,
} from '../utils/reelMessages.ts';

export type DirectMessageErrorCategory =
  | 'none'
  | 'not_configured'
  | 'window_expired'
  | 'auth_failed'
  | 'recipient_unavailable'
  | 'rate_limited'
  | 'transient'
  | 'api_error';

export interface DirectMessageQuickReply {
  content_type?: 'text';
  title: string;
  payload: string;
}

export interface DirectMessageSendOptions {
  quickReplies?: DirectMessageQuickReply[];
  attachment?: Record<string, unknown>;
  notificationToken?: {
    token: string;
    type: 'notification_messages' | 'one_time_notif';
  };
}

export interface DirectMessageDeliveryResult {
  delivered: boolean;
  errorCategory: DirectMessageErrorCategory;
  retryable: boolean;
  ambiguous?: boolean;
  statusCode?: number;
  graphCode?: number;
  graphSubcode?: number;
  messageId?: string;
  errorMessage?: string;
  graphApiVersion: string;
}

function redactSenderId(senderId: string): string {
  const trimmed = String(senderId || '').trim();
  if (!trimmed) return '(unknown)';
  if (trimmed.length <= 6) return `***${trimmed.slice(-2)}`;
  return `***${trimmed.slice(-4)}`;
}

export function classifyMetaGraphError(
  statusCode: number,
  errorData: unknown,
): {
  errorCategory: DirectMessageErrorCategory;
  retryable: boolean;
  graphCode?: number;
  graphSubcode?: number;
  errorMessage?: string;
} {
  const errObj =
    errorData &&
    typeof errorData === 'object' &&
    (errorData as Record<string, unknown>).error &&
    typeof (errorData as Record<string, unknown>).error === 'object'
      ? ((errorData as Record<string, unknown>).error as Record<string, unknown>)
      : null;

  const graphCode = typeof errObj?.code === 'number' ? errObj.code : undefined;
  const graphSubcode = typeof errObj?.error_subcode === 'number' ? errObj.error_subcode : undefined;
  const errorMessage = typeof errObj?.message === 'string' ? errObj.message : undefined;

  if (isMetaMessagingWindowError(errorData)) {
    return {
      errorCategory: 'window_expired',
      retryable: false,
      graphCode,
      graphSubcode,
      errorMessage: errorMessage || '24-hour standard messaging window has expired',
    };
  }

  if (
    statusCode === 429 ||
    graphCode === 4 ||
    graphCode === 17 ||
    graphCode === 32 ||
    graphCode === 613
  ) {
    return {
      errorCategory: 'rate_limited',
      retryable: true,
      graphCode,
      graphSubcode,
      errorMessage: errorMessage || `Rate limited by Meta Graph API (HTTP ${statusCode})`,
    };
  }

  if (
    statusCode === 401 ||
    statusCode === 403 ||
    graphCode === 190 ||
    graphCode === 200 ||
    graphCode === 10
  ) {
    return {
      errorCategory: 'auth_failed',
      retryable: false,
      graphCode,
      graphSubcode,
      errorMessage:
        errorMessage || `Meta Graph API authentication/permission failure (HTTP ${statusCode})`,
    };
  }

  if (
    graphCode === 551 ||
    graphSubcode === 2018109 ||
    graphSubcode === 2018001 ||
    (statusCode >= 400 &&
      statusCode < 500 &&
      typeof errorMessage === 'string' &&
      /not available|cannot receive|recipient/i.test(errorMessage))
  ) {
    return {
      errorCategory: 'recipient_unavailable',
      retryable: false,
      graphCode,
      graphSubcode,
      errorMessage: errorMessage || 'Recipient is unavailable or cannot receive messages',
    };
  }

  if (statusCode >= 500 || graphCode === 1 || graphCode === 2) {
    return {
      errorCategory: 'transient',
      retryable: true,
      graphCode,
      graphSubcode,
      errorMessage: errorMessage || `Temporary Meta Graph API failure (HTTP ${statusCode})`,
    };
  }

  return {
    errorCategory: 'api_error',
    retryable: false,
    graphCode,
    graphSubcode,
    errorMessage: errorMessage || `Meta Graph API error (HTTP ${statusCode})`,
  };
}

/**
 * Determines whether a Meta Graph API response error indicates that the 24-hour
 * standard messaging window has closed for the given recipient.
 * @param {unknown} errorData - The parsed JSON error payload from Meta Graph API.
 * @returns {boolean} True if the error indicates an expired 24-hour messaging window.
 */
export function isMetaMessagingWindowError(errorData: unknown): boolean {
  if (!errorData || typeof errorData !== 'object') return false;
  const errorObj = (errorData as Record<string, unknown>).error;
  if (!errorObj || typeof errorObj !== 'object') return false;

  const code = (errorObj as Record<string, unknown>).code;
  const subcode = (errorObj as Record<string, unknown>).error_subcode;
  const message = (errorObj as Record<string, unknown>).message;

  if (code === 10 && subcode === 2018278) return true;
  if (typeof message === 'string' && /outside.*window|allowed window|24 hour/i.test(message)) {
    return true;
  }
  return false;
}

import type { SavedReel } from '../types.ts';

// Retain completed & committed-mutation mids for Meta's 24-hour webhook redelivery window.
const WEBHOOK_MID_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const WEBHOOK_MID_MAX_ENTRIES = 5000;
const WEBHOOK_PENDING_REPLY_TTL_MS = 15 * 60 * 1000;
const WEBHOOK_PENDING_REPLY_MAX_ENTRIES = 500;
const WEBHOOK_MAX_SCHEDULED_RETRIES = 200;
const DEFAULT_WEBHOOK_RETRY_DELAYS_MS = [2000, 8000];

interface WebhookRetryState {
  /** Preserves the exact Reel snapshot resolved on the initial duration command across internal retries. */
  pinnedDurationTargetReel?: SavedReel | null;
  /** Whether the pinned duration target was awaiting a choice after a reshare. */
  pinnedDurationUpdatesReshare?: boolean;
  /** Preserves the initially parsed target timestamp & duration across internal retries. */
  pinnedDuration?: ReturnType<typeof parseDuration>;
  /** Preserves the duration resolved for an inbound share across internal retries. */
  pinnedShareDuration?: ReturnType<typeof parseDuration>;
  /** Preserves an ambiguous numeric date on an inbound share across internal retries before state mutation. */
  pinnedAmbiguousShareDate?: string | null;
  /** Preserves the accepted duration in seconds for an inbound share across internal retries. */
  acceptedDurationSeconds?: number;
  /** Preserves the saved reel ID created during share upsert across internal retries. */
  savedReelId?: string;
  /** Preserves the target reel ID when scheduling an active in-flight share across internal retries. */
  pinnedTargetReelId?: string;
  /** Preserves the expected next reminder instant for CAS schedule updates across internal retries. */
  expectedNextReminderAt?: string | null;
  /** Preserves the expected awaiting choice deadline for CAS schedule updates across internal retries. */
  expectedAwaitingReminderChoiceUntil?: string | null;
  /** Preserves late duration applied to an active in-flight share across retries. */
  pinnedLateDuration?: ReturnType<typeof parseDuration>;
  /** Tracks whether the late duration schedule update committed across retries. */
  lateDurationWriteCommitted?: boolean;
  /** Preserves full schedule CAS expectation snapshot across internal retries. */
  pinnedScheduleExpectation?: {
    expectedNextReminderAt: string | null;
    expectedIntervalSeconds: number | null;
    expectedAwaitingUntil: string | null;
    expectedWatchStatus?: WatchStatus;
  };
  /** Preserves the schedule expectation snapshot when applying late duration to an active share across retries. */
  pinnedLateScheduleSnapshot?: {
    expectedNextReminderAt: string | null;
    expectedIntervalSeconds: number | null;
    expectedAwaitingUntil: string | null;
    expectedWatchStatus?: WatchStatus;
  };
  /** Preserves deferred share prompt context across schedule retries so the original confirmation is completed reliably. */
  pinnedDeferredSharePrompt?: {
    reel: SavedReel;
    addedHeading: string;
    creatorLine: string;
    /** Set when the last deliverReply call had an ambiguous transport outcome (avoid auto-retry). */
    lastReplyAmbiguous?: boolean;
    opId?: string;
    rawMid?: string;
    shareId: string;
    isAlreadyInWatchLater?: boolean;
  };
  /** Preserves the exact Watch Later Reel IDs resolved on the initial watched/stop command across retries. */
  pinnedWatchedTargetIds?: string[];
  /** Preserves target IDs and execution progress for clearWatchLaterForCreator across partial failure retries. */
  pinnedClearCreatorState?: {
    ownerScope?: 'exact' | 'unattributed';
    toDeleteIds: string[];
    toRevertIds: string[];
    reels: SavedReel[];
    deletedIds: string[];
    revertedIds: string[];
    targetUpdatedAts?: Record<string, string>;
  };
  /** Preserves target IDs for markWatchedForCreator across retries. */
  pinnedWatchedCreatorTargetIds?: string[];
  /** Preserves confirmed updated IDs for markWatchedForCreator across retry attempts. */
  pinnedWatchedCreatorCompletedIds?: string[];
  /** Preserves the specific Reel ID targeted by a cancel command across retries. */
  pinnedCancelTargetReelId?: string;
  /** Preserves whether an inbound share was already active in Watch Later across retries. */
  pinnedIsAlreadyInWatchLater?: boolean;
  /** Preserves targeted creator handle for creator-scoped reminder updates across retries. */
  pinnedTargetedCreator?: string;
  /** Preserves pending creator attribution to commit atomically with reminder schedule across retries. */
  pinnedPendingNewCreator?: Creator;
  /** Monotonic sequence assigned on initial reception of a timezone-set command to block stale retries. */
  timezoneCommandSeq?: number;
  /** Non-secret metadata used to mint a fresh calendar export URL on webhook retry. */
  pendingCalendarExportRef?: {
    savedReelId: string;
    senderId: string;
    targetIso: string;
    timeZone: string;
  } | null;
  /** Preserves beyond-24h notification opt-in prompt context when calendar provisioning deferred. */
  pendingNotificationOptIn?: {
    recipientId: string;
    reelId: string;
    timeZone: string;
  } | null;
  /** Preserves targeted creator context across retries when clarifying an ambiguous update date. */
  pinnedTargetedClarificationCreator?: string | null;
}

interface WebhookDeliveryContext {
  stateMutated: boolean;
  anyDeliveryFailed: boolean;
  unsentMessages: string[];
  retryState: WebhookRetryState;
  attempt?: number;
  /** Tracks a newly issued OTP code so superseded OTP replies are discarded instead of replayed later. */
  issuedOtpCode?: string;
  /** Set when reply delivery is deferred to a timer, so dispatch does not prematurely mark the mid complete. */
  isDeferredReply?: boolean;
  /** Set when the last deliverReply call had an ambiguous transport outcome (avoid auto-retry). */
  lastReplyAmbiguous?: boolean;
  opId?: string;
  rawMid?: string;
  activeWebhookEventId?: string;
  activeClaimToken?: string;
  skipCheckpoint?: boolean;
}

interface PendingWebhookReply {
  recipientId: string;
  messages: string[];
  expiresAt: number;
  otpCode?: string;
  targetReelId?: string;
  expectedAwaitingUntil?: string | null;
  expectedNextReminderAt?: string | null;
  isStatusReply?: boolean;
  calendarExportRef?: {
    savedReelId: string;
    senderId: string;
    targetIso: string;
    timeZone: string;
  } | null;
  pendingNotificationOptIn?: {
    recipientId: string;
    reelId: string;
    timeZone: string;
  } | null;
}

interface InFlightShareContext {
  shareId: string;
  senderId: string;
  acceptedDuration?: ReturnType<typeof parseDuration>;
  savedReel?: SavedReel;
  saveCompleted: boolean;
  delivery?: WebhookDeliveryContext;
}

export class MetaInstagramBotService {
  private accessToken: string;
  private verifyToken: string;
  private appSecret: string;
  private retryDelaysMs: number[];
  private inFlightMessageIds = new Set<string>();
  private completedMessageIds = new Map<string, number>();
  private committedMutationMids = new Map<string, number>();
  private pendingRepliesByMid = new Map<string, PendingWebhookReply>();
  private scheduledRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private timezoneCommandSeq = 0;
  private lastCommittedTimezoneSeqBySender = new Map<string, number>();
  private inFlightShares = new Map<string, InFlightShareContext>();
  private static readonly MAX_RECENT_ADDITIONS = 1000;
  private lastConfirmedAdditionReelId = new Map<string, string>();
  private reshareChoiceDeadlines = new Map<string, number>();
  private recentReshareReelIds = new Map<string, number>();
  private pendingTargetedDateClarifications = new Map<
    string,
    { targetCreator: string; expiresAt: number }
  >();

  private setPendingTargetedDateClarification(senderId: string, targetCreator: string): void {
    if (
      this.pendingTargetedDateClarifications.size >= MetaInstagramBotService.MAX_RECENT_ADDITIONS
    ) {
      const oldest = this.pendingTargetedDateClarifications.keys().next().value;
      if (oldest !== undefined) this.pendingTargetedDateClarifications.delete(oldest);
    }
    this.pendingTargetedDateClarifications.set(senderId, {
      targetCreator,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
  }

  private recordReshareInteraction(reelId: string): void {
    if (this.recentReshareReelIds.size >= MetaInstagramBotService.MAX_RECENT_ADDITIONS) {
      const oldest = this.recentReshareReelIds.keys().next().value;
      if (oldest !== undefined) this.recentReshareReelIds.delete(oldest);
    }
    this.recentReshareReelIds.set(reelId, Date.now() + 10 * 60 * 1000);
  }

  private isRecentReshare(reelId: string): boolean {
    const expiresAt = this.recentReshareReelIds.get(reelId);
    return Boolean(expiresAt && expiresAt > Date.now());
  }

  private recordShareChoice(reel: SavedReel, isReshare: boolean): void {
    this.reshareChoiceDeadlines.delete(reel.id);
    const deadline = Date.parse(reel.awaiting_reminder_choice_until ?? '');
    if (!isReshare || !(deadline > Date.now())) return;

    if (this.reshareChoiceDeadlines.size >= MetaInstagramBotService.MAX_RECENT_ADDITIONS) {
      const oldest = this.reshareChoiceDeadlines.keys().next().value;
      if (oldest !== undefined) this.reshareChoiceDeadlines.delete(oldest);
    }
    this.reshareChoiceDeadlines.set(reel.id, deadline);
  }

  private isAwaitingReshareChoice(reel: SavedReel): boolean {
    const deadline = Date.parse(reel.awaiting_reminder_choice_until ?? '');
    return (
      reel.watch_status === 'watch_later' &&
      deadline > Date.now() &&
      this.reshareChoiceDeadlines.get(reel.id) === deadline
    );
  }

  private recordLastConfirmedAddition(senderId: string, reelId: string): void {
    if (this.lastConfirmedAdditionReelId.has(senderId)) {
      this.lastConfirmedAdditionReelId.delete(senderId);
    } else if (
      this.lastConfirmedAdditionReelId.size >= MetaInstagramBotService.MAX_RECENT_ADDITIONS
    ) {
      const oldest = this.lastConfirmedAdditionReelId.keys().next().value;
      if (oldest) this.lastConfirmedAdditionReelId.delete(oldest);
    }
    this.lastConfirmedAdditionReelId.set(senderId, reelId);
  }
  private promptReplacementChains = new Map<string, Promise<void>>();
  private pendingSharePrompts = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      reel: SavedReel;
      delivery?: WebhookDeliveryContext;
      promptText: string;
      addedHeading: string;
      creatorLine: string;
      defaultReminderFormatted: string;
      senderTz: string;
      /** Set when the last deliverReply call had an ambiguous transport outcome (avoid auto-retry). */
      lastReplyAmbiguous?: boolean;
      opId?: string;
      rawMid?: string;
      shareId: string;
      isAlreadyInWatchLater?: boolean;
      resolveWaitUntil?: () => void;
    }
  >();
  private recentDurationHints = new Map<
    string,
    {
      duration: NonNullable<ReturnType<typeof parseDuration>>;
      timestamp: number;
    }
  >();
  private shareDebounceDelayMs: number;
  public adminUserId: string | null = null;

  constructor(options?: {
    adminUserId?: string | null;
    retryDelaysMs?: number[];
    shareDebounceDelayMs?: number;
  }) {
    this.accessToken = process.env.META_PAGE_ACCESS_TOKEN || '';
    this.verifyToken = (process.env.META_WEBHOOK_VERIFY_TOKEN || '').trim();
    this.appSecret = process.env.META_APP_SECRET || '';
    this.retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_WEBHOOK_RETRY_DELAYS_MS;
    this.shareDebounceDelayMs =
      options?.shareDebounceDelayMs !== undefined
        ? options.shareDebounceDelayMs
        : process.env.NODE_ENV === 'test'
          ? 0
          : 1200;
    this.adminUserId =
      options?.adminUserId ||
      process.env.ADMIN_SENDER_ID ||
      process.env.INSTAGRAM_ADMIN_SENDER_ID ||
      null;
  }

  clearTimersForTesting(): void {
    for (const pending of this.pendingSharePrompts.values()) {
      clearTimeout(pending.timer);
      pending.resolveWaitUntil?.();
    }
    this.pendingSharePrompts.clear();
    this.recentDurationHints.clear();
    this.lastConfirmedAdditionReelId.clear();
    this.reshareChoiceDeadlines.clear();
    this.recentReshareReelIds.clear();
    this.pendingTargetedDateClarifications.clear();
  }

  private async persistAndScheduleDeferredPromptRetry(
    pending: {
      reel: SavedReel;
      promptText: string;
      opId?: string;
      rawMid?: string;
      isAlreadyInWatchLater?: boolean;
    },
    senderId: string,
  ): Promise<void> {
    if (!pending.opId) return;
    this.recordPendingWebhookReplies(
      pending.opId,
      senderId,
      [pending.promptText],
      undefined,
      pending.reel.id,
      pending.reel.awaiting_reminder_choice_until,
      pending.isAlreadyInWatchLater,
      pending.reel.next_reminder_at,
    );
    const savedPayload = this.pendingRepliesByMid.get(pending.opId);
    if (savedPayload) {
      await Repository.saveWebhookOperationPendingReplies(
        pending.opId,
        senderId,
        savedPayload,
        15 * 60 * 1000,
      ).catch(() => {});
    }
    this.scheduleWebhookRetry(pending.opId, 0, () =>
      this.dispatchWebhookMessage(
        senderId,
        pending.rawMid || pending.opId,
        '',
        undefined,
        'deferred_share_prompt_retry',
        1,
        pending.opId,
      ),
    );
  }

  private async flushPendingSharePrompt(senderId: string, expectedShareId?: string): Promise<void> {
    const pending = this.pendingSharePrompts.get(senderId);
    if (!pending) return;
    if (expectedShareId && pending.shareId !== expectedShareId) return;

    clearTimeout(pending.timer);
    this.pendingSharePrompts.delete(senderId);

    try {
      await this.serializePromptOperation(senderId, async () => {
        let isStillPending: boolean;
        const checkFreshness = async (): Promise<boolean> => {
          const freshItem = await Repository.getSavedItemById(pending.reel.id);
          if (
            !freshItem ||
            freshItem.watch_status !== 'watch_later' ||
            ((pending.reel.next_reminder_at || pending.isAlreadyInWatchLater) &&
              !isSameInstant(freshItem.next_reminder_at, pending.reel.next_reminder_at)) ||
            (pending.reel.awaiting_reminder_choice_until &&
              (!freshItem.awaiting_reminder_choice_until ||
                !isSameInstant(
                  freshItem.awaiting_reminder_choice_until,
                  pending.reel.awaiting_reminder_choice_until,
                ) ||
                new Date(freshItem.awaiting_reminder_choice_until).getTime() <= Date.now()))
          ) {
            return false;
          }
          return true;
        };

        try {
          isStillPending = await checkFreshness();
          if (isStillPending) {
            // If a follow-up webhook (e.g. "1 day" from the share sheet) is already queued or
            // processing for this sender, wait briefly for it to settle before sending the prompt.
            const maxWaitDeadline = Date.now() + 6000;
            while (
              Date.now() < maxWaitDeadline &&
              (await Repository.hasPendingOrProcessingWebhookForSender(
                senderId,
                pending.delivery?.activeWebhookEventId,
              ))
            ) {
              await new Promise((r) => setTimeout(r, 400));
              isStillPending = await checkFreshness();
              if (!isStillPending) break;
            }
          }
        } catch (lookupErr) {
          console.warn(
            `[MetaIG] Pre-flush status check failed for reel ${pending.reel.id}; keeping prompt retryable:`,
            lookupErr,
          );
          await this.persistAndScheduleDeferredPromptRetry(pending, senderId);
          return;
        }

        if (!isStillPending) {
          if (pending.opId) this.markWebhookMidCompleted(pending.opId);
          return;
        }

        const ok = await this.deliverReply(senderId, pending.promptText, pending.delivery);
        if (ok || pending.delivery?.lastReplyAmbiguous) {
          if (pending.opId) this.markWebhookMidCompleted(pending.opId);
          return;
        }

        await this.persistAndScheduleDeferredPromptRetry(pending, senderId);
      });
    } finally {
      pending.resolveWaitUntil?.();
    }
  }

  private async serializePromptOperation<T>(senderId: string, op: () => Promise<T>): Promise<T> {
    const prev = this.promptReplacementChains.get(senderId) || Promise.resolve();
    let resolveCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      resolveCurrent = resolve;
    });
    this.promptReplacementChains.set(senderId, current);

    try {
      await prev;
      return await op();
    } finally {
      resolveCurrent();
      if (this.promptReplacementChains.get(senderId) === current) {
        this.promptReplacementChains.delete(senderId);
      }
    }
  }

  private recordRecentDurationHint(
    senderId: string,
    duration: NonNullable<ReturnType<typeof parseDuration>>,
  ): void {
    const now = Date.now();
    for (const [id, hint] of this.recentDurationHints.entries()) {
      if (now - hint.timestamp > 3500) {
        this.recentDurationHints.delete(id);
      }
    }
    if (this.recentDurationHints.size >= 500) {
      const oldestKey = this.recentDurationHints.keys().next().value;
      if (oldestKey) this.recentDurationHints.delete(oldestKey);
    }
    this.recentDurationHints.set(senderId, { duration, timestamp: now });
  }

  private takeRecentDurationHint(senderId: string): ReturnType<typeof parseDuration> {
    const hint = this.recentDurationHints.get(senderId);
    if (!hint) return null;
    this.recentDurationHints.delete(senderId);
    if (Date.now() - hint.timestamp < 3500) {
      return hint.duration;
    }
    return null;
  }

  setAdminUserId(adminUserId: string | null): void {
    this.adminUserId = adminUserId;
  }

  get isConfigured(): boolean {
    return Boolean(this.accessToken);
  }

  /**
   * Validates Meta X-Hub-Signature-256 header using SHA-256 HMAC
   */
  verifySignature(rawBody: Buffer | string | undefined, signatureHeader?: string): boolean {
    if (!this.appSecret) {
      // Insecure bypass is strictly opt-in and forbidden in production or hosted environments
      const allowInsecure =
        process.env.ALLOW_INSECURE_WEBHOOK === 'true' && !isHostedOrProductionEnvironment();
      if (allowInsecure) {
        console.warn(
          '[MetaBot] WARNING: Webhook signature verification bypassed via ALLOW_INSECURE_WEBHOOK=true in local development.',
        );
        return true;
      }
      console.error(
        '[MetaBot] Webhook rejected: META_APP_SECRET is not configured. Set META_APP_SECRET or explicit ALLOW_INSECURE_WEBHOOK=true for local dev.',
      );
      return false;
    }

    if (!signatureHeader || !rawBody) {
      return false;
    }

    const parts = signatureHeader.split('=');
    if (parts.length !== 2 || parts[0] !== 'sha256') {
      return false;
    }

    const providedSignature = parts[1];
    const hmac = crypto.createHmac('sha256', this.appSecret);
    hmac.update(rawBody);
    const expectedSignature = hmac.digest('hex');

    if (providedSignature.length !== expectedSignature.length) {
      return false;
    }

    try {
      return crypto.timingSafeEqual(
        Buffer.from(providedSignature, 'hex'),
        Buffer.from(expectedSignature, 'hex'),
      );
    } catch {
      return false;
    }
  }

  /**
   * Normalizes a Meta webhook message ID (`mid`) when present.
   */
  private normalizeWebhookMid(mid: unknown): string | null {
    if (typeof mid !== 'string') return null;
    const trimmed = mid.trim();
    return trimmed || null;
  }

  /**
   * Attempts to claim a webhook message ID for processing.
   * Separates in-flight claims from completed markers so failed deliveries remain retryable.
   */
  private claimWebhookMid(mid: string | null): boolean {
    if (!mid) return true;
    if (this.inFlightMessageIds.has(mid)) {
      return false;
    }
    const now = Date.now();
    const completedExpiry = this.completedMessageIds.get(mid);
    if (completedExpiry !== undefined) {
      if (completedExpiry > now) {
        return false;
      }
      this.completedMessageIds.delete(mid);
    }
    this.inFlightMessageIds.add(mid);
    return true;
  }

  /**
   * Marks a webhook message ID as successfully completed with bounded TTL/LRU eviction.
   */
  private markWebhookMidCompleted(mid: string | null): void {
    if (!mid) return;
    const now = Date.now();
    if (this.completedMessageIds.size >= WEBHOOK_MID_MAX_ENTRIES) {
      for (const [key, exp] of this.completedMessageIds.entries()) {
        if (exp <= now) {
          this.completedMessageIds.delete(key);
        }
      }
      while (this.completedMessageIds.size >= WEBHOOK_MID_MAX_ENTRIES) {
        const oldest = this.completedMessageIds.keys().next().value;
        if (oldest === undefined) break;
        this.completedMessageIds.delete(oldest);
      }
    }
    this.completedMessageIds.set(mid, now + WEBHOOK_MID_DEDUP_TTL_MS);
    this.pendingRepliesByMid.delete(mid);
  }

  /**
   * Records that a webhook mid has committed a state mutation so it cannot be re-executed during
   * Meta's 24-hour redelivery window even if pending reply text expires earlier.
   */
  private markWebhookMutationCommitted(mid: string | null): void {
    if (!mid) return;
    const now = Date.now();
    if (this.committedMutationMids.size >= WEBHOOK_MID_MAX_ENTRIES) {
      for (const [key, exp] of this.committedMutationMids.entries()) {
        if (exp <= now) {
          this.committedMutationMids.delete(key);
        }
      }
      while (this.committedMutationMids.size >= WEBHOOK_MID_MAX_ENTRIES) {
        const oldest = this.committedMutationMids.keys().next().value;
        if (oldest === undefined) break;
        this.committedMutationMids.delete(oldest);
      }
    }
    this.committedMutationMids.set(mid, now + WEBHOOK_MID_DEDUP_TTL_MS);
  }

  private hasCommittedWebhookMutation(mid: string | null): boolean {
    if (!mid) return false;
    const exp = this.committedMutationMids.get(mid);
    if (exp === undefined) return false;
    if (exp <= Date.now()) {
      this.committedMutationMids.delete(mid);
      return false;
    }
    return true;
  }

  private recordCommittedTimezoneSeq(senderId: string, seq: number): void {
    const existing = this.lastCommittedTimezoneSeqBySender.get(senderId) ?? 0;
    if (seq < existing) return;
    if (
      !this.lastCommittedTimezoneSeqBySender.has(senderId) &&
      this.lastCommittedTimezoneSeqBySender.size >= WEBHOOK_MID_MAX_ENTRIES
    ) {
      const oldest = this.lastCommittedTimezoneSeqBySender.keys().next().value;
      if (oldest !== undefined) {
        this.lastCommittedTimezoneSeqBySender.delete(oldest);
      }
    }
    this.lastCommittedTimezoneSeqBySender.set(senderId, seq);
  }

  /**
   * Stores unsent reply messages for a webhook mid whose side effects already committed,
   * so retries only redeliver the missing DM(s) without repeating mutations.
   */
  private recordPendingWebhookReplies(
    mid: string,
    recipientId: string,
    messages: string[],
    otpCode?: string,
    targetReelId?: string,
    expectedAwaitingUntil?: string | null,
    isStatusReply?: boolean,
    expectedNextReminderAt?: string | null,
    calendarExportRef?: PendingWebhookReply['calendarExportRef'],
    pendingNotificationOptIn?: PendingWebhookReply['pendingNotificationOptIn'],
  ): void {
    const now = Date.now();
    if (this.pendingRepliesByMid.size >= WEBHOOK_PENDING_REPLY_MAX_ENTRIES) {
      for (const [key, entry] of this.pendingRepliesByMid.entries()) {
        if (entry.expiresAt <= now) {
          this.pendingRepliesByMid.delete(key);
        }
      }
      while (this.pendingRepliesByMid.size >= WEBHOOK_PENDING_REPLY_MAX_ENTRIES) {
        const oldest = this.pendingRepliesByMid.keys().next().value;
        if (oldest === undefined) break;
        this.pendingRepliesByMid.delete(oldest);
      }
    }
    this.pendingRepliesByMid.set(mid, {
      recipientId,
      messages: redactCalendarExportUrlsInMessages(messages),
      expiresAt: now + WEBHOOK_PENDING_REPLY_TTL_MS,
      ...(otpCode ? { otpCode } : {}),
      ...(calendarExportRef ? { calendarExportRef } : {}),
      ...(pendingNotificationOptIn ? { pendingNotificationOptIn } : {}),
      ...(targetReelId
        ? {
            targetReelId,
            expectedAwaitingUntil,
            ...(isStatusReply ? { isStatusReply: true, expectedNextReminderAt } : {}),
          }
        : {}),
    });
  }

  /**
   * Schedules a bounded internal retry for transient post-200 webhook processing or DM failures.
   * Uses unref'd timers so pending retries never block graceful shutdown.
   */
  private scheduleWebhookRetry(retryKey: string, attempt: number, task: () => Promise<void>): void {
    if (attempt >= this.retryDelaysMs.length) return;
    if (this.scheduledRetries.has(retryKey)) return;
    if (this.scheduledRetries.size >= WEBHOOK_MAX_SCHEDULED_RETRIES) return;

    const delayMs = Math.max(0, this.retryDelaysMs[attempt]);
    const timer = setTimeout(() => {
      this.scheduledRetries.delete(retryKey);
      task().catch((err) => {
        console.error('[MetaIG] Scheduled webhook retry failed for %s:', retryKey, err);
      });
    }, delayMs);
    timer.unref();
    this.scheduledRetries.set(retryKey, timer);
  }

  /**
   * Cancels any pending internal webhook retry timers (useful for graceful shutdown or tests).
   */
  public clearPendingRetriesForTesting(): void {
    for (const timer of this.scheduledRetries.values()) {
      clearTimeout(timer);
    }
    this.scheduledRetries.clear();
  }

  private notificationOptInBlockedUntil = 0;

  public resetNotificationOptInCooldownForTesting(): void {
    this.notificationOptInBlockedUntil = 0;
  }

  private formatDisambiguationPillTitle(reel: SavedReel, index: number): string {
    const prefix = `Post ${index + 1}: `;
    const rawCaption = (reel.caption || '').replace(/\s+/g, ' ').trim();
    const firstPart = rawCaption ? rawCaption.split(/[.!?\n]/)[0].trim() : 'saved post';
    const maxSnippetLen = Math.max(3, 20 - prefix.length);
    const snippet =
      firstPart.length > maxSnippetLen
        ? `${firstPart.slice(0, maxSnippetLen - 1).trim()}…`
        : firstPart;
    return `${prefix}${snippet}`.slice(0, 20);
  }

  private parseDisambiguationPickPayload(
    text: string,
  ): { reelId: string; seconds: number; targetIso: string } | null {
    const trimmed = String(text || '').trim();
    const match = trimmed.match(/^REEL_PICK:([a-zA-Z0-9_-]+):(\d+):([^\s]+)$/);
    if (!match) return null;
    const seconds = Number(match[2]);
    const targetDate = new Date(match[3]);
    if (!Number.isFinite(seconds) || seconds <= 0 || Number.isNaN(targetDate.getTime())) {
      return null;
    }
    return {
      reelId: match[1],
      seconds,
      targetIso: targetDate.toISOString(),
    };
  }

  /**
   * Sends a Meta Notification Messages Opt-In card when a user schedules a >24h reminder
   * and does not yet have an active notification token. Gracefully enters a 1h cooldown if Meta
   * rejects the template (e.g. feature not yet enabled on the Page).
   */
  private formatBeyond24hShareReply(
    baseReply: string,
    calendarUrl?: string,
    noticeOverride?: string,
    trailingTip = '',
  ): string {
    const calendarLine = calendarUrl ? `\n\nAdd to Calendar: ${calendarUrl}` : '';
    const notice = noticeOverride || format24HourWindowNotice();
    const withAll = `${baseReply}${calendarLine}\n\n${notice}${trailingTip}`;
    if (withAll.length <= 940) return withAll;
    const withCalendarAndTip = `${baseReply}${calendarLine}${trailingTip}`;
    if (withCalendarAndTip.length <= 940) return withCalendarAndTip;
    const withCalendarOnly = `${baseReply}${calendarLine}`;
    if (withCalendarOnly.length <= 940) return withCalendarOnly;
    return baseReply;
  }

  private fitCalendarReplyTo940(text: string): string {
    if (text.length <= 940) return text;
    let candidate = text.replace(`\n\n${format24HourWindowNotice()}`, '');
    if (candidate.length <= 940) return candidate;
    // Strip optional UTC timezone tip while keeping calendar URL / senderless notice intact
    candidate = candidate.replace(/\n\n💡 Tip:[^\n]+$/u, '');
    if (candidate.length <= 940) return candidate;
    // Preserve any trailing Add to Calendar / limitation notice by trimming the leading heading if still >940
    const suffixMarker = candidate.includes('\n\nAdd to Calendar:')
      ? '\n\nAdd to Calendar:'
      : '\n\n💡 Note:';
    const suffixIdx = candidate.indexOf(suffixMarker);
    if (suffixIdx > 0) {
      const preservedSuffix = candidate.slice(suffixIdx);
      if (preservedSuffix.length <= 940) {
        const prefixBudget = 940 - preservedSuffix.length - 1;
        if (prefixBudget > 0) {
          return `${candidate.slice(0, prefixBudget).trimEnd()}…${preservedSuffix}`;
        }
        return preservedSuffix.trimStart();
      }
    }
    return candidate.slice(0, 940);
  }

  private applyCalendarUrlToPlaceholder(message: string, exportUrl: string): string {
    const replaced = message.split(CALENDAR_EXPORT_URL_PLACEHOLDER).join(exportUrl);
    return this.fitCalendarReplyTo940(replaced);
  }

  private applySenderlessNoticeToPlaceholder(message: string): string {
    const calendarLinePattern = new RegExp(
      `\\n\\nAdd to Calendar: ${CALENDAR_EXPORT_URL_PLACEHOLDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      'g',
    );
    const senderlessNotice = formatSenderlessCalendarLimitationNotice();
    let updated = message.replace(calendarLinePattern, '');
    if (updated.includes(format24HourWindowNotice())) {
      updated = updated.replace(format24HourWindowNotice(), senderlessNotice);
    } else if (!updated.includes(senderlessNotice)) {
      const tipIdx = updated.indexOf('\n\n💡 Tip:');
      if (tipIdx >= 0) {
        updated = `${updated.slice(0, tipIdx)}\n\n${senderlessNotice}${updated.slice(tipIdx)}`;
      } else {
        updated = `${updated}\n\n${senderlessNotice}`;
      }
    }
    return this.fitCalendarReplyTo940(updated);
  }

  private async prepareBeyond24hCalendarHandoff(
    savedReelId: string,
    senderId: string,
    targetDate: Date,
    timeZone: string,
  ): Promise<
    | { status: 'not_beyond_24h' }
    | {
        status: 'issued';
        exportUrl: string;
        calendarExportRef: NonNullable<PendingWebhookReply['calendarExportRef']>;
      }
    | { status: 'unavailable_senderless' }
    | { status: 'stale_schedule' }
    | {
        status: 'provisioning_failed';
        calendarExportRef: NonNullable<PendingWebhookReply['calendarExportRef']>;
      }
  > {
    if (!isScheduleBeyond24Hours(targetDate)) {
      await Repository.revokeCalendarExportTokensIfScheduleMatches(
        savedReelId,
        senderId,
        targetDate.toISOString(),
      ).catch(() => 0);
      return { status: 'not_beyond_24h' };
    }
    const calendarExportRef = {
      savedReelId,
      senderId,
      targetIso: targetDate.toISOString(),
      timeZone,
    };
    try {
      const exported = await CalendarExportService.issueExportForReminder({
        savedReelId,
        senderId,
        targetDate,
        timeZone,
      });
      return { status: 'issued', exportUrl: exported.exportUrl, calendarExportRef };
    } catch (err: any) {
      if (err instanceof CalendarExportStaleScheduleError) {
        return { status: 'stale_schedule' };
      }
      if (err instanceof CalendarExportUnavailableError) {
        return { status: 'unavailable_senderless' };
      }
      console.warn('[MetaIG] Failed to issue calendar export token:', err?.message || err);
      return { status: 'provisioning_failed', calendarExportRef };
    }
  }

  private async deliverReminderReplyWithCalendarHandoff(params: {
    senderId: string;
    savedReelId: string;
    targetDate: Date;
    timeZone: string;
    delivery?: WebhookDeliveryContext;
    buildReply: (opts: {
      isBeyond24: boolean;
      calendarUrl?: string;
      noticeOverride?: string;
    }) => string;
  }): Promise<{ abortedStale: boolean; provisioningDeferred: boolean }> {
    const handoff = await this.prepareBeyond24hCalendarHandoff(
      params.savedReelId,
      params.senderId,
      params.targetDate,
      params.timeZone,
    );
    if (handoff.status === 'stale_schedule') {
      return { abortedStale: true, provisioningDeferred: false };
    }
    if (handoff.status === 'provisioning_failed') {
      const deferredReply = params.buildReply({
        isBeyond24: true,
        calendarUrl: CALENDAR_EXPORT_URL_PLACEHOLDER,
      });
      if (params.delivery) {
        params.delivery.retryState.pendingCalendarExportRef = handoff.calendarExportRef;
        params.delivery.retryState.pendingNotificationOptIn = {
          recipientId: params.senderId,
          reelId: params.savedReelId,
          timeZone: params.timeZone,
        };
        params.delivery.anyDeliveryFailed = true;
        params.delivery.unsentMessages.push(deferredReply);
      }
      return { abortedStale: false, provisioningDeferred: true };
    }
    if (handoff.status === 'unavailable_senderless') {
      const reply = params.buildReply({
        isBeyond24: true,
        calendarUrl: undefined,
        noticeOverride: formatSenderlessCalendarLimitationNotice(),
      });
      await this.deliverReply(params.senderId, reply, params.delivery);
      return { abortedStale: false, provisioningDeferred: false };
    }
    if (handoff.status === 'issued') {
      if (params.delivery) {
        params.delivery.retryState.pendingCalendarExportRef = handoff.calendarExportRef;
      }
      const reply = params.buildReply({
        isBeyond24: true,
        calendarUrl: handoff.exportUrl,
      });
      await this.deliverReply(params.senderId, reply, params.delivery);
      return { abortedStale: false, provisioningDeferred: false };
    }

    const reply = params.buildReply({ isBeyond24: false });
    await this.deliverReply(params.senderId, reply, params.delivery);
    return { abortedStale: false, provisioningDeferred: false };
  }

  async maybeSendNotificationOptInPrompt(
    recipientId: string,
    reelId: string,
    timezone = 'UTC',
    delivery?: WebhookDeliveryContext,
  ): Promise<boolean> {
    if (!this.isConfigured || !recipientId || Date.now() < this.notificationOptInBlockedUntil) {
      return false;
    }
    const existing = await Repository.getActiveNotificationTokenForSender(
      recipientId,
      reelId,
    ).catch(() => null);
    if (existing) {
      return false;
    }
    const result = await this.sendDirectMessageWithResult(recipientId, '', {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'notification_messages',
          title: 'Get a reminder for this post',
          payload: `REMIND:${reelId}`,
          notification_messages_frequency: 'DAILY',
          notification_messages_timezone: timezone || 'UTC',
        },
      },
    });
    if (!result.delivered) {
      if (result.graphCode === 10 || result.graphCode === 100 || result.graphCode === 200) {
        this.notificationOptInBlockedUntil = Date.now() + 60 * 60 * 1000;
      } else if (result.retryable && !result.ambiguous) {
        if (delivery) {
          delivery.anyDeliveryFailed = true;
        }
        this.scheduleWebhookRetry(`optin:${recipientId}:${reelId}`, 0, async () => {
          await this.maybeSendNotificationOptInPrompt(recipientId, reelId, timezone);
        });
      }
      return false;
    }
    return true;
  }

  /**
   * Handles Meta `messaging_optins` / `event.optin` callbacks carrying a
   * `notification_messages_token` or `one_time_notif_token`.
   */
  async handleNotificationOptIn(
    senderId: string,
    optin: Record<string, any>,
    eventCreatedAt?: string,
  ): Promise<boolean> {
    const cleanSender = String(senderId || '').trim();
    if (!cleanSender || !optin || typeof optin !== 'object') return false;
    const rawNotifToken =
      typeof optin.notification_messages_token === 'string'
        ? optin.notification_messages_token.trim()
        : '';
    const rawOtnToken =
      typeof optin.one_time_notif_token === 'string' ? optin.one_time_notif_token.trim() : '';
    const token = rawNotifToken || rawOtnToken;
    if (!token) return false;

    const tokenType = rawOtnToken && !rawNotifToken ? 'one_time_notif' : 'notification_messages';
    const userStatus = String(optin.user_token_status || 'ACTIVE').toUpperCase();
    const status = userStatus === 'ACTIVE' ? 'ACTIVE' : 'REVOKED';

    let expiresAt: string | null = null;
    if (optin.token_expiry_timestamp !== undefined && optin.token_expiry_timestamp !== null) {
      const numericExp = Number(optin.token_expiry_timestamp);
      if (Number.isFinite(numericExp) && numericExp > 0) {
        // Meta sends unix seconds (10 digits), but guard against ms timestamps too.
        const expMs = numericExp < 1e12 ? numericExp * 1000 : numericExp;
        expiresAt = new Date(expMs).toISOString();
      }
    }

    const saved = await Repository.saveSenderNotificationToken({
      senderId: cleanSender,
      token,
      tokenType,
      payload: typeof optin.payload === 'string' ? optin.payload.trim() : null,
      frequency:
        typeof optin.notification_messages_frequency === 'string'
          ? optin.notification_messages_frequency.trim()
          : null,
      status,
      expiresAt,
      eventCreatedAt,
    });
    return Boolean(saved);
  }

  /**
   * Sends a reply DM while tracking delivery failures in the active webhook delivery context.
   */
  private async deliverReply(
    recipientId: string,
    text: string,
    delivery?: WebhookDeliveryContext,
  ): Promise<boolean> {
    if (delivery) {
      delivery.lastReplyAmbiguous = false;
    }
    const hasCustomWrapper =
      this.sendDirectMessage !== MetaInstagramBotService.prototype.sendDirectMessage;
    if (hasCustomWrapper) {
      try {
        const ok = await this.sendDirectMessage(recipientId, text);
        if (!ok && delivery) {
          delivery.anyDeliveryFailed = true;
          delivery.unsentMessages.push(text);
        }
        return ok;
      } catch (err: any) {
        console.error('[MetaIG] Custom sendDirectMessage wrapper threw:', err?.message || err);
        if (delivery) {
          delivery.anyDeliveryFailed = true;
          delivery.unsentMessages.push(text);
        }
        return false;
      }
    }

    const result = await this.sendDirectMessageWithResult(recipientId, text);
    if (!result.delivered && delivery) {
      if (result.ambiguous) {
        console.warn(
          JSON.stringify({
            level: 'warn',
            component: 'meta_webhook_reply',
            event: 'webhook_reply_ambiguous',
            recipient: redactSenderId(recipientId),
            opId: delivery.opId,
            errorCategory: result.errorCategory,
          }),
        );
        // Do not enqueue ambiguous replies for automatic retry to prevent duplicate DMs.
        delivery.lastReplyAmbiguous = true;
        return false;
      }
      delivery.anyDeliveryFailed = true;
      delivery.unsentMessages.push(text);
    }
    return result.delivered;
  }

  /**
   * Validates Meta Webhook Verification Challenge (GET /webhook) using constant-time comparison.
   * Fails closed if META_WEBHOOK_VERIFY_TOKEN is unconfigured in hosted/production environments or tokens mismatch.
   */
  verifyWebhook(mode: string, token: string, challenge: string): string | null {
    if (mode !== 'subscribe' || typeof token !== 'string' || !token) {
      return null;
    }
    const configuredToken = this.verifyToken || process.env.META_WEBHOOK_VERIFY_TOKEN?.trim();
    if (!configuredToken) {
      if (isHostedOrProductionEnvironment()) {
        console.error(
          '[MetaBot] Webhook verification rejected: META_WEBHOOK_VERIFY_TOKEN must be configured in hosted or production environments.',
        );
        return null;
      }
      // For local development only, permit local dev verify token
      const devFallbackToken = 'rea_instagram_saved_token';
      if (safeStringEqual(token, devFallbackToken)) {
        return challenge;
      }
      return null;
    }

    if (safeStringEqual(token, configuredToken)) {
      return challenge;
    }
    return null;
  }

  /**
   * Sends a Direct Message via Meta Graph API using only the standard 24-hour messaging window
   * and returns structured delivery/error classification.
   * Automated replies and scheduled reminders must never attach a HUMAN_AGENT tag.
   */
  async sendDirectMessageWithResult(
    recipientId: string,
    text: string,
    options?: DirectMessageSendOptions,
  ): Promise<DirectMessageDeliveryResult> {
    const graphApiVersion = getMetaGraphApiVersion();
    if (!this.accessToken) {
      console.warn('[MetaIG] No META_PAGE_ACCESS_TOKEN configured. Cannot send DM reply.');
      return {
        delivered: false,
        errorCategory: 'not_configured',
        retryable: false,
        errorMessage: 'META_PAGE_ACCESS_TOKEN is not configured',
        graphApiVersion,
      };
    }

    const recipient = options?.notificationToken
      ? options.notificationToken.type === 'one_time_notif'
        ? { one_time_notif_token: options.notificationToken.token }
        : { notification_messages_token: options.notificationToken.token }
      : { id: recipientId };

    const chunks = options?.attachment ? [''] : this.splitMessageIntoChunks(text, 950);
    const url = buildMetaGraphUrl('me/messages', graphApiVersion);
    let lastMessageId: string | undefined;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const isLastChunk = i === chunks.length - 1;
      const messagePayload: Record<string, unknown> = options?.attachment
        ? { attachment: options.attachment }
        : { text: chunk };
      if (
        !options?.attachment &&
        isLastChunk &&
        options?.quickReplies &&
        options.quickReplies.length > 0
      ) {
        messagePayload.quick_replies = options.quickReplies.slice(0, 13).map((qr) => ({
          content_type: qr.content_type || 'text',
          title: String(qr.title || '').slice(0, 20),
          payload: String(qr.payload || '').slice(0, 1000),
        }));
      }
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.accessToken}`,
          },
          body: JSON.stringify({
            recipient,
            message: messagePayload,
          }),
          signal: AbortSignal.timeout(10000),
        });

        const data = (await res.json().catch(() => null)) as Record<string, any> | null;

        if (!res.ok) {
          const classified = classifyMetaGraphError(res.status, data);
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'meta_graph_api',
              event: 'dm_send_failed',
              recipient: redactSenderId(recipientId),
              graphApiVersion,
              statusCode: res.status,
              errorCategory: classified.errorCategory,
              graphCode: classified.graphCode,
              graphSubcode: classified.graphSubcode,
              retryable: classified.retryable,
            }),
          );
          return {
            delivered: false,
            errorCategory: classified.errorCategory,
            retryable: classified.retryable,
            statusCode: res.status,
            graphCode: classified.graphCode,
            graphSubcode: classified.graphSubcode,
            errorMessage: classified.errorMessage,
            graphApiVersion,
          };
        }

        if (!data || typeof data !== 'object' || data.error) {
          const classified = classifyMetaGraphError(res.status, data);
          const category = data?.error ? classified.errorCategory : 'api_error';
          const retryable = data?.error ? classified.retryable : false;
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'meta_graph_api',
              event: 'dm_send_unexpected_payload',
              recipient: redactSenderId(recipientId),
              graphApiVersion,
              statusCode: res.status,
              errorCategory: category,
            }),
          );
          return {
            delivered: false,
            errorCategory: category,
            retryable,
            statusCode: res.status,
            graphCode: classified.graphCode,
            graphSubcode: classified.graphSubcode,
            errorMessage:
              classified.errorMessage || 'Unexpected or malformed response from Meta Graph API',
            graphApiVersion,
          };
        }

        if (typeof data.message_id !== 'string' || !data.message_id.trim()) {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'meta_graph_api',
              event: 'dm_send_missing_message_id',
              recipient: redactSenderId(recipientId),
              graphApiVersion,
              statusCode: res.status,
            }),
          );
          return {
            delivered: false,
            errorCategory: 'api_error',
            retryable: false,
            statusCode: res.status,
            errorMessage: 'Meta Graph API response missing message_id',
            graphApiVersion,
          };
        }

        lastMessageId = data.message_id.trim();
      } catch (e: any) {
        const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'meta_graph_api',
            event: 'dm_send_exception',
            recipient: redactSenderId(recipientId),
            graphApiVersion,
            errorCategory: 'transient',
            ambiguous: isTimeout,
            errorMessage: e?.message || String(e),
          }),
        );
        return {
          delivered: false,
          errorCategory: 'transient',
          retryable: true,
          ambiguous: isTimeout,
          errorMessage: e?.message || String(e),
          graphApiVersion,
        };
      }

      // Apply inter-chunk delay only between consecutive chunks, never after the final chunk
      if (i < chunks.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }

    return {
      delivered: true,
      errorCategory: 'none',
      retryable: false,
      messageId: lastMessageId,
      graphApiVersion,
    };
  }

  /**
   * Sends a Direct Message via Meta Graph API (boolean compatibility wrapper).
   */
  async sendDirectMessage(recipientId: string, text: string): Promise<boolean> {
    const result = await this.sendDirectMessageWithResult(recipientId, text);
    return result.delivered;
  }

  /**
   * Splits a single continuous block of text into chunks of <= maxLen,
   * breaking on newline or space where possible, without emitting empty chunks
   * and handling leading whitespace safely.
   */
  private splitSingleBlock(text: string, maxLen: number): string[] {
    const result: string[] = [];
    let remaining = text.trim();

    while (remaining.length > 0) {
      if (remaining.length <= maxLen) {
        if (remaining.trim()) {
          result.push(remaining);
        }
        break;
      }

      let splitIdx = remaining.lastIndexOf('\n', maxLen);
      if (splitIdx === -1 || splitIdx < maxLen / 2) {
        splitIdx = remaining.lastIndexOf(' ', maxLen);
      }
      if (splitIdx <= 0) {
        splitIdx = maxLen;
      }

      // Guard against splitting a UTF-16 surrogate pair across chunk boundaries
      if (splitIdx > 0 && splitIdx < remaining.length) {
        const prevCode = remaining.charCodeAt(splitIdx - 1);
        const currCode = remaining.charCodeAt(splitIdx);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff && currCode >= 0xdc00 && currCode <= 0xdfff) {
          splitIdx--;
        }
      }
      if (splitIdx <= 0) {
        splitIdx =
          remaining.length >= 2 &&
          remaining.charCodeAt(0) >= 0xd800 &&
          remaining.charCodeAt(0) <= 0xdbff
            ? 2
            : 1;
      }

      const chunk = remaining.slice(0, splitIdx).trim();
      if (chunk) {
        result.push(chunk);
      }

      remaining = remaining.slice(splitIdx).replace(/^[\r\n\t ]+/, '');
    }

    return result;
  }

  /**
   * Splits message text into chunks of at most maxLen characters (default 950),
   * respecting paragraph boundaries where possible to fit Meta Graph API DM limits.
   */
  public splitMessageIntoChunks(text: string, maxLen = 950): string[] {
    if (!text) return [];
    if (text.length <= maxLen) return [text];

    const chunks: string[] = [];
    const paragraphs = text.split('\n\n');
    let current = '';

    const flushCurrent = () => {
      if (!current) return;
      if (current.length <= maxLen) {
        chunks.push(current);
      } else {
        chunks.push(...this.splitSingleBlock(current, maxLen));
      }
      current = '';
    };

    for (const rawPara of paragraphs) {
      const para = rawPara.trim();
      if (!para) continue;

      if (para.length > maxLen) {
        flushCurrent();
        chunks.push(...this.splitSingleBlock(para, maxLen));
        continue;
      }

      if (!current) {
        current = para;
      } else if (current.length + 2 + para.length <= maxLen) {
        current += '\n\n' + para;
      } else {
        flushCurrent();
        current = para;
      }
    }

    flushCurrent();
    return chunks.length > 0 ? chunks : [text.slice(0, maxLen)];
  }

  /**
   * Attempts to query Meta's Graph API for a canonical permalink from an Instagram Media ID.
   * If Graph API lacks permissions (e.g. arbitrary third-party posts), returns null to allow graceful fallback.
   */
  async resolveMediaPermalinkFromId(mediaId: string): Promise<string | null> {
    if (!this.accessToken || !mediaId) return null;
    try {
      const url = buildMetaGraphUrl(`${encodeURIComponent(mediaId)}?fields=permalink,shortcode`);
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
        },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as any;
      if (typeof data?.permalink === 'string' && data.permalink.trim()) {
        return data.permalink.trim();
      }
      if (typeof data?.shortcode === 'string' && data.shortcode.trim()) {
        return `https://www.instagram.com/p/${data.shortcode.trim()}/`;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Dispatches a single normalized webhook message with in-flight claim tracking, 24h committed-mutation
   * deduplication, per-event operation IDs for mid-less events, internal post-200 retry scheduling,
   * pinned target context, and partial-reply replay.
   */
  private async dispatchWebhookMessage(
    senderId: string,
    rawMid: unknown,
    text: string,
    attachments: any[] | undefined,
    sourceLabel: 'messaging' | 'change' | 'deferred_share_prompt_retry',
    attempt: number = 0,
    existingOpId?: string,
    retryState: WebhookRetryState = {},
    options?: {
      persistInInboxMode?: boolean;
      fallbackOpId?: string;
      activeWebhookEventId?: string;
      activeClaimToken?: string;
      eventCreatedAt?: string;
    },
  ): Promise<void> {
    let reelUrl: string | null = null;
    let attachmentType: string | null = null;
    let attachmentTitle: string | null = null;
    let attachmentThumbnailUrl: string | null = null;
    let hasShareAttachment = false;
    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        attachmentType = typeof att?.type === 'string' ? att.type.trim() : null;
        attachmentTitle =
          typeof att?.payload?.title === 'string' && att.payload.title.trim()
            ? att.payload.title.trim()
            : null;

        const urlCandidate =
          (typeof att?.payload?.url === 'string' && att.payload.url.trim()) ||
          (typeof att?.payload?.target?.url === 'string' && att.payload.target.url.trim()) ||
          (typeof att?.payload?.reel_url === 'string' && att.payload.reel_url.trim()) ||
          null;

        if (urlCandidate) {
          hasShareAttachment = true;
          const directMatch = extractInstagramShortcodeAndPath(urlCandidate);
          if (directMatch) {
            reelUrl = directMatch.matchedText;
            break;
          }
          if (/lookaside\.fbsbx\.com|cdninstagram\.com|fbcdn\.net/i.test(urlCandidate)) {
            attachmentThumbnailUrl = urlCandidate;
          }
        }

        // Meta dedicated ig_post attachment format (payload.ig_post_media_id)
        const igPostMediaId =
          (typeof att?.payload?.ig_post_media_id === 'string' &&
            att.payload.ig_post_media_id.trim()) ||
          (typeof att?.payload?.media_id === 'string' && att.payload.media_id.trim()) ||
          null;
        if (igPostMediaId) {
          hasShareAttachment = true;
          const resolvedPermalink = await this.resolveMediaPermalinkFromId(igPostMediaId);
          if (resolvedPermalink) {
            reelUrl = resolvedPermalink;
          } else {
            const segment = attachmentType === 'ig_reel' ? 'reel' : 'p';
            reelUrl = `https://www.instagram.com/${segment}/${igPostMediaId}/`;
          }
          break;
        }

        // Meta dedicated ig_reel attachment format (payload.reel_video_id)
        const reelVideoId =
          typeof att?.payload?.reel_video_id === 'string' && att.payload.reel_video_id.trim()
            ? att.payload.reel_video_id.trim()
            : null;
        if (reelVideoId) {
          hasShareAttachment = true;
          const resolvedPermalink = await this.resolveMediaPermalinkFromId(reelVideoId);
          if (resolvedPermalink) {
            reelUrl = resolvedPermalink;
          } else {
            reelUrl = `https://www.instagram.com/reel/${reelVideoId}/`;
          }
          break;
        }

        if (attachmentTitle) {
          const titleMatch = extractInstagramShortcodeAndPath(attachmentTitle);
          if (titleMatch) {
            hasShareAttachment = true;
            reelUrl = titleMatch.matchedText;
            break;
          }
        }

        if (att?.type === 'share' || att?.type === 'ig_post' || att?.type === 'ig_reel') {
          hasShareAttachment = true;
        }
      }
    }

    const combinedText = reelUrl ? `${reelUrl} ${text}`.trim() : text;
    // Use Meta's mid when supplied; for mid-less events, assign a unique per-received-event opId
    // so internal retries still retain an isolated mutation and pending-reply checkpoint.
    const opId =
      existingOpId ||
      this.normalizeWebhookMid(rawMid) ||
      options?.fallbackOpId ||
      `event_${crypto.randomUUID()}`;

    if (!combinedText && !hasShareAttachment && !this.pendingRepliesByMid.has(opId)) return;
    if (!this.claimWebhookMid(opId)) {
      return;
    }

    let shouldScheduleRetry = false;
    let deferredFailureError: Error | null = null;
    const persistInInboxMode = Boolean(options?.persistInInboxMode);
    const opStartDeletionGen = Repository.getSenderDeletionGeneration(senderId);

    try {
      // Load durable business-operation checkpoint (survives restarts and multi-instance claims)
      const durableCheckpoint = persistInInboxMode
        ? await Repository.getWebhookOperationCheckpoint(opId)
        : await Repository.getWebhookOperationCheckpoint(opId).catch(() => null);

      // Hydrate pending reply context from durable checkpoint if process-local map lacks it
      let pending = this.pendingRepliesByMid.get(opId);
      if (
        !pending &&
        durableCheckpoint?.pending_replies &&
        durableCheckpoint.reply_expires_at &&
        Date.parse(durableCheckpoint.reply_expires_at) > Date.now()
      ) {
        pending = {
          ...durableCheckpoint.pending_replies,
          expiresAt: Date.parse(durableCheckpoint.reply_expires_at),
        };
        this.pendingRepliesByMid.set(opId, pending);
      }

      if (pending && pending.expiresAt > Date.now()) {
        if (pending.otpCode && !(await isOtpActiveDurable(pending.otpCode))) {
          // A newer login code superseded (or already consumed/expired) this OTP; discard stale reply.
          this.markWebhookMidCompleted(opId);
          await Repository.clearWebhookOperationPendingReplies(opId).catch(() => {});
          return;
        }
        if (pending.targetReelId) {
          const freshItem = await Repository.getSavedItemById(pending.targetReelId);
          if (
            !freshItem ||
            freshItem.watch_status !== 'watch_later' ||
            (pending.isStatusReply &&
              !isSameInstant(freshItem.next_reminder_at, pending.expectedNextReminderAt)) ||
            (!pending.isStatusReply &&
              (!freshItem.awaiting_reminder_choice_until ||
                !isSameInstant(
                  freshItem.awaiting_reminder_choice_until,
                  pending.expectedAwaitingUntil,
                ) ||
                new Date(freshItem.awaiting_reminder_choice_until).getTime() <= Date.now()))
          ) {
            // Choice already settled, deadline expired, status superseded, or item cancelled/watched; discard stale prompt replay.
            this.markWebhookMidCompleted(opId);
            await Repository.clearWebhookOperationPendingReplies(opId).catch(() => {});
            return;
          }
        }
        const remaining: string[] = [];
        let failed = false;
        for (const msg of pending.messages) {
          if (failed) {
            remaining.push(msg);
            continue;
          }
          let sendMsg = msg;
          if (msg.includes(CALENDAR_EXPORT_URL_PLACEHOLDER)) {
            const ref = pending.calendarExportRef;
            const refTargetDate =
              ref && typeof ref.targetIso === 'string' ? new Date(ref.targetIso) : null;
            const isValidRef =
              Boolean(ref) &&
              typeof ref!.savedReelId === 'string' &&
              ref!.savedReelId.trim().length > 0 &&
              typeof ref!.senderId === 'string' &&
              ref!.senderId.trim() === senderId &&
              pending.recipientId === senderId &&
              typeof ref!.timeZone === 'string' &&
              refTargetDate !== null &&
              !Number.isNaN(refTargetDate.getTime());
            if (!isValidRef) {
              // Corrupted, mismatched, or missing calendarExportRef in checkpoint; never send placeholder or mint cross-sender.
              this.markWebhookMidCompleted(opId);
              await Repository.clearWebhookOperationPendingReplies(opId).catch(() => {});
              return;
            }
            try {
              const exported = await CalendarExportService.issueExportForReminder({
                savedReelId: ref!.savedReelId,
                senderId,
                targetDate: refTargetDate!,
                timeZone: ref!.timeZone,
              });
              sendMsg = this.applyCalendarUrlToPlaceholder(msg, exported.exportUrl);
            } catch (err: any) {
              if (err instanceof CalendarExportStaleScheduleError) {
                this.markWebhookMidCompleted(opId);
                await Repository.clearWebhookOperationPendingReplies(opId).catch(() => {});
                return;
              }
              if (err instanceof CalendarExportUnavailableError) {
                sendMsg = this.applySenderlessNoticeToPlaceholder(msg);
              } else {
                failed = true;
                remaining.push(msg);
                continue;
              }
            }
          }
          const hasCustomWrapper =
            this.sendDirectMessage !== MetaInstagramBotService.prototype.sendDirectMessage;
          if (hasCustomWrapper) {
            let ok = false;
            try {
              ok = await this.sendDirectMessage(pending.recipientId, sendMsg);
            } catch {
              ok = false;
            }
            if (!ok) {
              failed = true;
              remaining.push(msg);
            }
          } else {
            const result = await this.sendDirectMessageWithResult(pending.recipientId, sendMsg);
            if (!result.delivered && !result.ambiguous) {
              failed = true;
              remaining.push(msg);
            }
          }
        }
        if (!failed) {
          if (
            pending.pendingNotificationOptIn &&
            pending.pendingNotificationOptIn.recipientId === senderId
          ) {
            await this.maybeSendNotificationOptInPrompt(
              pending.pendingNotificationOptIn.recipientId,
              pending.pendingNotificationOptIn.reelId,
              pending.pendingNotificationOptIn.timeZone,
            ).catch(() => {});
          }
          this.markWebhookMidCompleted(opId);
          if (persistInInboxMode) {
            await Repository.clearWebhookOperationPendingReplies(opId);
          } else {
            await Repository.clearWebhookOperationPendingReplies(opId).catch(() => {});
          }
          return;
        }
        const sanitizedRemaining = redactCalendarExportUrlsInMessages(remaining);
        const pendingPayload = {
          recipientId: pending.recipientId,
          messages: sanitizedRemaining,
          otpCode: pending.otpCode,
          targetReelId: pending.targetReelId,
          expectedAwaitingUntil: pending.expectedAwaitingUntil,
          isStatusReply: pending.isStatusReply,
          expectedNextReminderAt: pending.expectedNextReminderAt,
          calendarExportRef: pending.calendarExportRef ?? null,
          pendingNotificationOptIn: pending.pendingNotificationOptIn ?? null,
        };
        this.recordPendingWebhookReplies(
          opId,
          pending.recipientId,
          sanitizedRemaining,
          pending.otpCode,
          pending.targetReelId,
          pending.expectedAwaitingUntil,
          pending.isStatusReply,
          pending.expectedNextReminderAt,
          pending.calendarExportRef ?? null,
          pending.pendingNotificationOptIn ?? null,
        );
        if (!pending.otpCode) {
          if (persistInInboxMode) {
            await Repository.saveWebhookOperationPendingReplies(
              opId,
              senderId,
              pendingPayload,
              15 * 60 * 1000,
              opStartDeletionGen,
            );
          } else {
            await Repository.saveWebhookOperationPendingReplies(
              opId,
              senderId,
              pendingPayload,
              15 * 60 * 1000,
              opStartDeletionGen,
            ).catch(() => {});
          }
        }
        shouldScheduleRetry = true;
        deferredFailureError = new Error(`Pending webhook reply delivery failed for ${opId}`);
        // Do NOT return early here when failed: let control fall through to throw deferredFailureError in inbox mode
      } else {
        if (pending) {
          this.pendingRepliesByMid.delete(opId);
        }
        // If the mutation already committed within Meta's 24h redelivery window (even after pending
        // reply text expired or across restarts), never re-execute the command and risk repeating a stateful mutation.
        if (this.hasCommittedWebhookMutation(opId) || durableCheckpoint?.state_mutated) {
          const isDeferredPending = this.pendingSharePrompts.get(senderId)?.opId === opId;
          if (!isDeferredPending) {
            this.markWebhookMidCompleted(opId);
          }
          return;
        }

        const delivery: WebhookDeliveryContext = {
          stateMutated: false,
          anyDeliveryFailed: false,
          unsentMessages: [],
          retryState,
          attempt,
          opId,
          rawMid: this.normalizeWebhookMid(rawMid) ?? undefined,
          activeWebhookEventId: options?.activeWebhookEventId,
          activeClaimToken: options?.activeClaimToken,
        };

        if (persistInInboxMode) {
          const { allowed, alreadyMutated } = await Repository.beginWebhookOperation(
            opId,
            senderId,
            opStartDeletionGen,
            options?.eventCreatedAt,
          );
          if (!allowed) {
            this.markWebhookMidCompleted(opId);
            return;
          }
          if (alreadyMutated) {
            this.markWebhookMutationCommitted(opId);
            this.markWebhookMidCompleted(opId);
            return;
          }
        }

        await this.processIncomingText(
          senderId,
          combinedText,
          attachmentType,
          attachmentTitle,
          delivery,
          hasShareAttachment,
          attachmentThumbnailUrl,
        );

        const deletedDuringOp =
          delivery.skipCheckpoint ||
          Repository.isSenderDeletionActive(senderId) ||
          Repository.getSenderDeletionGeneration(senderId) !== opStartDeletionGen;

        // Never persist plaintext OTPs or post-deletion checkpoints in webhook_operation_checkpoints
        if (delivery.stateMutated && !delivery.issuedOtpCode && !deletedDuringOp) {
          this.markWebhookMutationCommitted(opId);
          if (persistInInboxMode) {
            await Repository.markWebhookOperationMutationCommitted(
              opId,
              senderId,
              opStartDeletionGen,
              options?.eventCreatedAt,
            );
          } else {
            await Repository.markWebhookOperationMutationCommitted(
              opId,
              senderId,
              opStartDeletionGen,
              options?.eventCreatedAt,
            ).catch(() => {});
          }
        }

        if (!delivery.anyDeliveryFailed) {
          if (!delivery.isDeferredReply) {
            this.markWebhookMidCompleted(opId);
            if (!deletedDuringOp) {
              if (persistInInboxMode) {
                await Repository.clearWebhookOperationPendingReplies(opId);
              } else {
                await Repository.clearWebhookOperationPendingReplies(opId).catch(() => {});
              }
            }
          }
        } else {
          if (delivery.stateMutated && delivery.unsentMessages.length > 0 && !deletedDuringOp) {
            const isStatusReply = Boolean(
              delivery.retryState.expectedNextReminderAt ||
              delivery.retryState.pinnedDurationUpdatesReshare,
            );
            const sanitizedUnsent = redactCalendarExportUrlsInMessages(delivery.unsentMessages);
            const pendingPayload = {
              recipientId: senderId,
              messages: sanitizedUnsent,
              targetReelId: delivery.retryState.pinnedDurationTargetReel?.id,
              expectedAwaitingUntil: isStatusReply
                ? null
                : delivery.retryState.expectedAwaitingReminderChoiceUntil,
              isStatusReply,
              expectedNextReminderAt: delivery.retryState.expectedNextReminderAt,
              calendarExportRef: delivery.retryState.pendingCalendarExportRef ?? null,
              pendingNotificationOptIn: delivery.retryState.pendingNotificationOptIn ?? null,
            };
            this.recordPendingWebhookReplies(
              opId,
              senderId,
              sanitizedUnsent,
              delivery.issuedOtpCode,
              delivery.retryState.pinnedDurationTargetReel?.id,
              isStatusReply ? null : delivery.retryState.expectedAwaitingReminderChoiceUntil,
              isStatusReply,
              delivery.retryState.expectedNextReminderAt,
              delivery.retryState.pendingCalendarExportRef ?? null,
              delivery.retryState.pendingNotificationOptIn ?? null,
            );
            if (!delivery.issuedOtpCode) {
              if (persistInInboxMode) {
                await Repository.saveWebhookOperationPendingReplies(
                  opId,
                  senderId,
                  pendingPayload,
                  15 * 60 * 1000,
                  opStartDeletionGen,
                  options?.eventCreatedAt,
                );
              } else {
                await Repository.saveWebhookOperationPendingReplies(
                  opId,
                  senderId,
                  pendingPayload,
                  15 * 60 * 1000,
                  opStartDeletionGen,
                  options?.eventCreatedAt,
                ).catch(() => {});
              }
            }
          }
          // The route already returned 200 EVENT_RECEIVED before dispatch, so Meta will not redeliver
          // this event; schedule a bounded internal retry preserving the opId and mutation checkpoint.
          shouldScheduleRetry = true;
          deferredFailureError = new Error(`Webhook reply delivery failed for operation ${opId}`);
        }
      }
    } catch (error: any) {
      console.error(
        '[MetaIG] Failed to process %s event for sender %s:',
        sourceLabel,
        senderId,
        error,
      );
      // The route already sent 200 before dispatch; schedule a bounded internal retry after releasing claim.
      shouldScheduleRetry = true;
      deferredFailureError = error instanceof Error ? error : new Error(String(error));
    } finally {
      this.inFlightMessageIds.delete(opId);
      if (shouldScheduleRetry && !persistInInboxMode) {
        this.scheduleWebhookRetry(opId, attempt, () =>
          this.dispatchWebhookMessage(
            senderId,
            rawMid,
            text,
            attachments,
            sourceLabel,
            attempt + 1,
            opId,
            retryState,
          ),
        );
      }
    }

    if (shouldScheduleRetry && persistInInboxMode) {
      throw (
        deferredFailureError || new Error(`Webhook processing requires durable retry for ${opId}`)
      );
    }
  }

  private lastInboxCleanupAt = 0;
  private isDrainingInbox = false;

  /**
   * Validates incoming webhook structure and derives a stable deduplication key.
   */
  extractWebhookInboxMetadata(body: unknown): {
    valid: boolean;
    reason?: string;
    objectType?: string;
    senderId?: string | null;
    messageId?: string | null;
    eventKey?: string;
  } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { valid: false, reason: 'Webhook payload must be a JSON object' };
    }
    const obj = body as Record<string, any>;
    if (obj.object !== 'instagram' && obj.object !== 'page') {
      return {
        valid: false,
        reason: `Unsupported webhook object: ${String(obj.object || 'missing')}`,
      };
    }
    if (!Array.isArray(obj.entry)) {
      return { valid: false, reason: 'Webhook payload entry must be an array' };
    }

    const mids: string[] = [];
    let firstSenderId: string | null = null;

    for (const entry of obj.entry) {
      if (!entry || typeof entry !== 'object') continue;
      if (Array.isArray(entry.messaging)) {
        for (const evt of entry.messaging) {
          if (!evt || typeof evt !== 'object') continue;
          if (!firstSenderId && typeof evt.sender?.id === 'string' && !evt.message?.is_echo) {
            firstSenderId = evt.sender.id;
          }
          const mid = evt.message?.mid ?? evt.postback?.mid;
          if (typeof mid === 'string' && mid.trim()) {
            mids.push(mid.trim());
          }
        }
      }
      if (Array.isArray(entry.changes)) {
        for (const ch of entry.changes) {
          const val = ch?.value;
          if (!val || typeof val !== 'object') continue;
          if (!firstSenderId && typeof val.sender?.id === 'string' && !val.message?.is_echo) {
            firstSenderId = val.sender.id;
          }
          const mid = val.message?.mid ?? val.postback?.mid;
          if (typeof mid === 'string' && mid.trim()) {
            mids.push(mid.trim());
          }
        }
      }
    }

    const uniqueMids = Array.from(new Set(mids)).sort();
    const eventKey =
      uniqueMids.length > 0
        ? `mid:${uniqueMids.join(',')}`
        : `sha256:${crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex')}`;

    return {
      valid: true,
      objectType: obj.object,
      senderId: firstSenderId,
      messageId: uniqueMids[0] ?? null,
      eventKey,
    };
  }

  /**
   * Splits a verified Meta webhook envelope into deterministic per-event / per-sender records
   * so sender-scoped deletion never leaks across unrelated senders in the same envelope.
   */
  splitWebhookEnvelope(body: unknown): {
    valid: boolean;
    reason?: string;
    events: Array<{
      eventKey: string;
      objectType: string;
      senderId: string | null;
      messageId: string | null;
      payload: unknown;
    }>;
  } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { valid: false, reason: 'Webhook payload must be a JSON object', events: [] };
    }
    const obj = body as Record<string, any>;
    if (obj.object !== 'instagram' && obj.object !== 'page') {
      return {
        valid: false,
        reason: `Unsupported webhook object: ${String(obj.object || 'missing')}`,
        events: [],
      };
    }
    if (!Array.isArray(obj.entry)) {
      return { valid: false, reason: 'Webhook payload entry must be an array', events: [] };
    }

    const events: Array<{
      eventKey: string;
      objectType: string;
      senderId: string | null;
      messageId: string | null;
      payload: unknown;
    }> = [];

    for (let entryIdx = 0; entryIdx < obj.entry.length; entryIdx++) {
      const entry = obj.entry[entryIdx];
      if (!entry || typeof entry !== 'object') continue;
      const entryBase: Record<string, unknown> = {};
      if (entry.id !== undefined) entryBase.id = entry.id;
      if (entry.time !== undefined) entryBase.time = entry.time;

      if (Array.isArray(entry.messaging)) {
        for (let msgIdx = 0; msgIdx < entry.messaging.length; msgIdx++) {
          const evt = entry.messaging[msgIdx];
          if (!evt || typeof evt !== 'object') continue;
          const senderId =
            typeof evt.sender?.id === 'string' && evt.sender.id.trim()
              ? evt.sender.id.trim()
              : null;
          const rawMid = evt.message?.mid ?? evt.postback?.mid;
          const mid = typeof rawMid === 'string' && rawMid.trim() ? rawMid.trim() : null;
          const singlePayload = { object: obj.object, entry: [{ ...entryBase, messaging: [evt] }] };
          const eventKey = mid
            ? `mid:${mid}`
            : `sha256:${crypto
                .createHash('sha256')
                .update(JSON.stringify({ entryIdx, channel: 'm', msgIdx, singlePayload }))
                .digest('hex')}`;
          events.push({
            eventKey,
            objectType: obj.object,
            senderId,
            messageId: mid,
            payload: singlePayload,
          });
        }
      }

      if (Array.isArray(entry.changes)) {
        for (let chIdx = 0; chIdx < entry.changes.length; chIdx++) {
          const ch = entry.changes[chIdx];
          if (!ch || typeof ch !== 'object') continue;
          const val = ch?.value;
          const senderId =
            val &&
            typeof val === 'object' &&
            typeof val.sender?.id === 'string' &&
            val.sender.id.trim()
              ? val.sender.id.trim()
              : null;
          const rawMid =
            val && typeof val === 'object' ? (val.message?.mid ?? val.postback?.mid) : undefined;
          const mid = typeof rawMid === 'string' && rawMid.trim() ? rawMid.trim() : null;
          const singlePayload = { object: obj.object, entry: [{ ...entryBase, changes: [ch] }] };
          const eventKey = mid
            ? `mid:${mid}`
            : `sha256:${crypto
                .createHash('sha256')
                .update(JSON.stringify({ entryIdx, channel: 'c', chIdx, singlePayload }))
                .digest('hex')}`;
          events.push({
            eventKey,
            objectType: obj.object,
            senderId,
            messageId: mid,
            payload: singlePayload,
          });
        }
      }
    }

    if (events.length === 0) {
      const eventKey = `sha256:${crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex')}`;
      events.push({
        eventKey,
        objectType: obj.object,
        senderId: null,
        messageId: null,
        payload: obj,
      });
    }

    return { valid: true, events };
  }

  /**
   * Validates and durably persists an incoming Meta webhook envelope as isolated per-sender/per-event
   * rows before returning HTTP 200.
   */
  async ingestAndPersistWebhook(body: unknown): Promise<{
    valid: boolean;
    reason?: string;
    inserted?: boolean;
    eventId?: string;
    eventKey?: string;
    persistedCount?: number;
  }> {
    const split = this.splitWebhookEnvelope(body);
    if (!split.valid) {
      return { valid: false, reason: split.reason || 'Malformed webhook payload' };
    }

    if (isHostedOrProductionEnvironment() && !isSupabaseConfigured()) {
      throw new Error(
        'Cannot durably persist webhook event in hosted/production environment without Supabase configured',
      );
    }

    let anyInserted = false;
    let firstId: string | undefined;
    let firstKey: string | undefined;

    const batchResults = await Repository.enqueueWebhookEventsBatch(split.events);
    for (const { inserted, record } of batchResults) {
      if (!firstId) firstId = record.id;
      if (!firstKey) firstKey = record.event_key;
      if (inserted) anyInserted = true;

      console.log(
        JSON.stringify({
          level: 'info',
          component: 'meta_webhook_inbox',
          event: inserted ? 'webhook_persisted' : 'webhook_duplicate_ignored',
          eventId: record.id,
          eventKey: record.event_key,
          objectType: record.object_type,
          sender: record.sender_id ? redactSenderId(record.sender_id) : null,
        }),
      );
    }

    return {
      valid: true,
      inserted: anyInserted,
      eventId: firstId,
      eventKey: firstKey,
      persistedCount: split.events.length,
    };
  }

  /**
   * Drains pending/recoverable webhook events from durable storage and updates processing outcomes.
   */
  async drainWebhookInbox(limit = 10): Promise<{ processed: number; failed: number }> {
    if (this.isDrainingInbox) return { processed: 0, failed: 0 };
    this.isDrainingInbox = true;
    let processed = 0;
    let failed = 0;

    try {
      for (let processedCount = 0; processedCount < limit; processedCount++) {
        const events = await Repository.claimPendingWebhookEvents(1, 120);
        const evt = events[0];
        if (!evt || !evt.claim_token) break;
        const startMs = Date.now();
        try {
          await this.handleWebhookPayload(evt.payload, {
            throwOnRetryableFailure: true,
            fallbackOpIdPrefix: `inbox:${evt.id}`,
            activeWebhookEventId: evt.id,
            activeClaimToken: evt.claim_token,
            eventCreatedAt: evt.created_at,
          });
          await Repository.markWebhookEventProcessed(evt.id, evt.claim_token);
          processed++;
          console.log(
            JSON.stringify({
              level: 'info',
              component: 'meta_webhook_inbox',
              event: 'webhook_processed',
              eventId: evt.id,
              objectType: evt.object_type,
              sender: evt.sender_id ? redactSenderId(evt.sender_id) : null,
              attempt: evt.attempts,
              durationMs: Date.now() - startMs,
            }),
          );
        } catch (err: any) {
          failed++;
          const outcome = await Repository.markWebhookEventFailed(
            evt.id,
            evt.claim_token,
            err?.message || String(err),
          ).catch(() => 'not_owner' as const);
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'meta_webhook_inbox',
              event: 'webhook_processing_failed',
              eventId: evt.id,
              objectType: evt.object_type,
              sender: evt.sender_id ? redactSenderId(evt.sender_id) : null,
              attempt: evt.attempts,
              outcome,
              errorMessage: err?.message || String(err),
              durationMs: Date.now() - startMs,
            }),
          );
        }
      }

      // Periodically prune processed/dead-letter records older than 7 days
      if (Date.now() - this.lastInboxCleanupAt > 60 * 60 * 1000) {
        this.lastInboxCleanupAt = Date.now();
        await Repository.cleanupProcessedWebhookEvents().catch(() => {});
      }
    } finally {
      this.isDrainingInbox = false;
    }

    return { processed, failed };
  }

  /**
   * Handles incoming webhook event payload from Meta Graph API
   */
  async handleWebhookPayload(
    body: any,
    options?: {
      throwOnRetryableFailure?: boolean;
      fallbackOpIdPrefix?: string;
      activeWebhookEventId?: string;
      activeClaimToken?: string;
      eventCreatedAt?: string;
    },
  ): Promise<void> {
    const persistInInboxMode = Boolean(options?.throwOnRetryableFailure);
    const fallbackPrefix = options?.fallbackOpIdPrefix;
    const activeWebhookEventId = options?.activeWebhookEventId;
    const activeClaimToken = options?.activeClaimToken;
    const eventCreatedAt = options?.eventCreatedAt;
    if (isHostedOrProductionEnvironment()) {
      const entryCount = Array.isArray(body?.entry) ? body.entry.length : 0;
      console.log(
        `[MetaIG] Webhook received event object="${body?.object || 'unknown'}" entries=${entryCount}`,
      );
    } else {
      console.log('[MetaIG] Webhook received body:', JSON.stringify(body, null, 2));
    }

    // Retry path for scrubbed "delete my data" confirmation DM (retains zero personal payload)
    if (
      body?._reeler_deletion_confirm?.recipientId &&
      (!Array.isArray(body.entry) || body.entry.length === 0)
    ) {
      const recipientId = String(body._reeler_deletion_confirm.recipientId);
      const confirmText =
        `🗑️ Your data deletion request has been processed.\n\n` +
        `Permanently removed your saved item(s) and cleared your user records from our systems.`;
      const hasCustomWrapper =
        this.sendDirectMessage !== MetaInstagramBotService.prototype.sendDirectMessage;
      let ok: boolean;
      if (hasCustomWrapper) {
        try {
          ok = await this.sendDirectMessage(recipientId, confirmText);
        } catch {
          ok = false;
        }
      } else {
        const result = await this.sendDirectMessageWithResult(recipientId, confirmText);
        ok = Boolean(result.delivered || result.ambiguous);
      }
      if (!ok && persistInInboxMode) {
        throw new Error(
          `Deletion confirmation DM retry failed for event ${activeWebhookEventId || 'unknown'}`,
        );
      }
      return;
    }

    // Official Meta Graph API Webhook format (handles both 'instagram' and 'page' objects)
    if ((body.object === 'instagram' || body.object === 'page') && Array.isArray(body.entry)) {
      for (let entryIdx = 0; entryIdx < body.entry.length; entryIdx++) {
        const entry = body.entry[entryIdx];
        // A. Standard messaging events
        const messaging = entry.messaging || [];
        for (let msgIdx = 0; msgIdx < messaging.length; msgIdx++) {
          const event = messaging[msgIdx];
          const senderId = event.sender?.id;
          if (!senderId || event.message?.is_echo) continue;
          // Silently ignore passive read/delivery receipts and emoji reactions without actionable messages, postbacks, or optins
          if (event.optin && typeof event.optin === 'object') {
            await this.handleNotificationOptIn(senderId, event.optin, eventCreatedAt);
            continue;
          }
          const editPayload =
            !event.message &&
            !event.postback &&
            event.message_edit &&
            typeof event.message_edit.text === 'string'
              ? event.message_edit
              : null;
          if (!event.message && !event.postback && !editPayload) continue;
          const text = editPayload
            ? editPayload.text
            : event.message?.quick_reply?.payload ||
              event.message?.text ||
              event.postback?.payload ||
              event.postback?.title ||
              '';
          const mid = editPayload
            ? editPayload.mid
              ? `${editPayload.mid}:edit:${editPayload.num_edit ?? 1}`
              : undefined
            : (event.message?.mid ?? event.postback?.mid);
          await this.dispatchWebhookMessage(
            senderId,
            mid,
            text,
            event.message?.attachments,
            'messaging',
            0,
            undefined,
            {},
            {
              persistInInboxMode,
              fallbackOpId: fallbackPrefix
                ? `${fallbackPrefix}:e${entryIdx}:m${msgIdx}`
                : undefined,
              activeWebhookEventId,
              activeClaimToken,
              eventCreatedAt,
            },
          );
        }

        // B. Changes events (some webhook subscriptions dispatch via changes)
        const changes = entry.changes || [];
        for (let chIdx = 0; chIdx < changes.length; chIdx++) {
          const change = changes[chIdx];
          if (
            change.field === 'messaging_optins' &&
            change.value?.sender?.id &&
            change.value?.optin
          ) {
            await this.handleNotificationOptIn(
              change.value.sender.id,
              change.value.optin,
              eventCreatedAt,
            );
            continue;
          }
          if (
            (change.field === 'messages' || change.field === 'messaging_postbacks') &&
            change.value
          ) {
            const val = change.value;
            const senderId = val.sender?.id;
            if (!senderId || val.message?.is_echo) continue;
            if (!val.message && !val.postback) continue;
            const text =
              val.message?.quick_reply?.payload ||
              val.message?.text ||
              val.postback?.payload ||
              val.postback?.title ||
              '';
            const mid = val.message?.mid ?? val.postback?.mid;
            await this.dispatchWebhookMessage(
              senderId,
              mid,
              text,
              val.message?.attachments,
              'change',
              0,
              undefined,
              {},
              {
                persistInInboxMode,
                fallbackOpId: fallbackPrefix
                  ? `${fallbackPrefix}:e${entryIdx}:c${chIdx}`
                  : undefined,
                activeWebhookEventId,
                activeClaimToken,
                eventCreatedAt,
              },
            );
          }
        }
      }
    }
  }

  /**
   * Processes incoming text/link from an Instagram user
   */
  private async processIncomingText(
    senderId: string,
    text: string,
    attachmentType?: string | null,
    attachmentTitle?: string | null,
    delivery?: WebhookDeliveryContext,
    hasShareAttachment: boolean = false,
    attachmentThumbnailUrl?: string | null,
  ): Promise<void> {
    if (isHostedOrProductionEnvironment()) {
      console.log(
        `[MetaIG] Incoming DM from Instagram user ${senderId}: [${text ? text.length : 0} chars redacted]`,
      );
    } else {
      console.log(`[MetaIG] Incoming DM from Instagram user ${senderId}: "${text}"`);
    }
    const senderTz = await Repository.getSenderTimezone(senderId);

    // Check for Reel or Post URL
    const mediaLink = extractInstagramShortcodeAndPath(text);
    if (!mediaLink && hasShareAttachment) {
      const loggedText = isHostedOrProductionEnvironment() ? '[REDACTED]' : text;
      console.warn(
        `[MetaIG] Inbound share attachment from ${senderId} had no resolvable media link (text="${loggedText}", attachmentType="${attachmentType}")`,
      );
      await this.deliverReply(
        senderId,
        `ℹ️ I couldn't access that shared item. Make sure it's a public Reel or Post!`,
        delivery,
      );
      return;
    }
    if (mediaLink) {
      this.pendingTargetedDateClarifications.delete(senderId);
      const currentShareId = `share_${senderId}_${Date.now()}_${Math.random()}`;
      const shareCtx: InFlightShareContext = {
        shareId: currentShareId,
        senderId,
        saveCompleted: false,
        delivery,
      };
      this.inFlightShares.set(senderId, shareCtx);
      try {
        const { shortcode, pathType, matchedText } = mediaLink;
        const remaining = text.replace(matchedText, '').trim();
        const isRetryAttempt = delivery && 'pinnedShareDuration' in delivery.retryState;
        const ambiguousShareDate = isRetryAttempt
          ? (delivery.retryState.pinnedAmbiguousShareDate ?? null)
          : isAmbiguousNumericDate(remaining);
        let customDuration = isRetryAttempt
          ? delivery.retryState.pinnedShareDuration
          : ambiguousShareDate
            ? null
            : parseDuration(remaining, new Date(), senderTz);

        if (!customDuration && !ambiguousShareDate && !isRetryAttempt) {
          const hint = this.takeRecentDurationHint(senderId);
          if (hint) {
            customDuration = hint;
            shareCtx.acceptedDuration = customDuration;
          }
        }
        if (delivery && !isRetryAttempt) {
          delivery.retryState.pinnedShareDuration = customDuration;
          delivery.retryState.pinnedAmbiguousShareDate = ambiguousShareDate;
        }

        // Fetch public metadata (probe /p/ first for post links, /reel/ first for reel/tv links)
        const preferredPath = pathType === 'p' ? 'p' : 'reel';
        const [meta, existingItem] = await Promise.all([
          fetchReelMetadata(shortcode, undefined, preferredPath),
          Repository.getSavedItemByShortcode(shortcode, senderId),
        ]);

        // If duration text arrived while metadata was fetching:
        // Keep duration matched to active share until it finishes (no short expiry on active share)
        if (!customDuration && shareCtx.acceptedDuration) {
          customDuration = shareCtx.acceptedDuration;
          if (delivery) {
            delivery.retryState.pinnedShareDuration = customDuration;
          }
        } else if (!customDuration && !ambiguousShareDate && !isRetryAttempt) {
          const hint = this.takeRecentDurationHint(senderId);
          if (hint) {
            customDuration = hint;
            shareCtx.acceptedDuration = customDuration;
            if (delivery) {
              delivery.retryState.pinnedShareDuration = customDuration;
            }
          }
        }

        // Read-only metadata reuse from another row with the same shortcode if this sender has no row yet
        const metadataFallbackItem = existingItem
          ? null
          : await Repository.getSavedItemByShortcode(shortcode);
        const metadataSeed = existingItem || metadataFallbackItem;

        const { mediaType, canonicalUrl } = resolveInboundMediaClassification({
          shortcode,
          pathType,
          matchedText,
          isClips: meta.isClips,
          mediaKind: meta.mediaKind,
          attachmentType,
          existing: metadataSeed,
        });

        const activeOwner = String(existingItem?.instagram_sender_id || '').trim();
        if (
          existingItem &&
          existingItem.watch_status === 'watch_later' &&
          activeOwner !== senderId
        ) {
          console.warn(
            `[MetaIG] Rejected Watch Later update for ${shortcode} from sender ${senderId}: active reminder already exists (${activeOwner ? 'another sender' : 'unattributed admin/UI'}).`,
          );
          await this.deliverReply(
            senderId,
            formatSenderConflictRejectionMessage(mediaType),
            delivery,
          );
          return;
        }

        const validHandle = extractPublicCreatorUsername({ username: meta.username || '' });
        const existingCreator = metadataSeed?.creator;
        const existingHandle = extractPublicCreatorUsername(existingCreator);
        const explicitMentionMatch =
          remaining.match(/(?:^|\s)@([a-zA-Z0-9._]+)/) || text.match(/(?:^|\s)@([a-zA-Z0-9._]+)/);
        const mentionHandle = explicitMentionMatch
          ? extractCreatorQuery(`@${explicitMentionMatch[1]}`)
          : null;

        let creator: NonNullable<typeof existingCreator>;
        if (!validHandle && !meta.displayName && existingCreator && !mentionHandle) {
          creator = existingCreator;
        } else {
          const resolvedHandle = validHandle || existingHandle || mentionHandle;
          const matchesExistingHandle = Boolean(
            resolvedHandle &&
            existingHandle &&
            resolvedHandle.toLowerCase() === existingHandle.toLowerCase(),
          );
          const reuseExistingCreatorId =
            matchesExistingHandle || (!validHandle && !mentionHandle && Boolean(existingCreator));
          const creatorExternalId = reuseExistingCreatorId
            ? existingCreator!.instagram_user_id
            : resolvedHandle
              ? `creator_${resolvedHandle}`
              : `creator_unattributed_${shortcode}`;

          creator = await Repository.upsertCreator({
            instagram_user_id: creatorExternalId,
            username: resolvedHandle || existingCreator?.username || 'Instagram Creator',
            display_name:
              meta.displayName ||
              existingCreator?.display_name ||
              resolvedHandle ||
              'Instagram Creator',
            profile_picture_url: existingCreator?.profile_picture_url || meta.thumbnailUrl || null,
          });
        }

        const instagramMediaId = existingItem?.instagram_media_id || `dm_${senderId}_${shortcode}`;
        const cleanAttachmentTitle = attachmentTitle?.trim() || null;
        const caption =
          meta.caption ||
          cleanAttachmentTitle ||
          existingItem?.caption ||
          metadataFallbackItem?.caption ||
          null;
        const thumbnailUrl =
          meta.thumbnailUrl ||
          attachmentThumbnailUrl ||
          existingItem?.thumbnail_url ||
          metadataFallbackItem?.thumbnail_url ||
          null;
        const nowIso = new Date().toISOString();
        const takenAt = existingItem?.taken_at || nowIso;
        // Preserve native IG membership/save date for existing IG items; new DM shares live under "Sent to Bot" (false, saved_at=null)
        const isSavedOnInstagram = existingItem
          ? existingItem.is_saved_on_instagram !== false
          : false;
        const savedAt = existingItem ? (existingItem.saved_at ?? null) : null;
        const firstDetectedAt = existingItem?.first_detected_at || nowIso;
        const saveOrderRank = existingItem?.save_order_rank ?? 1;

        const creatorLine = formatAddedToWatchLaterCreatorBlock({
          username: creator.username,
          display_name: creator.display_name,
        });

        const isAlreadyInWatchLater =
          delivery?.retryState?.pinnedIsAlreadyInWatchLater !== undefined
            ? delivery.retryState.pinnedIsAlreadyInWatchLater
            : Boolean(existingItem && existingItem.watch_status === 'watch_later');

        if (delivery && delivery.retryState.pinnedIsAlreadyInWatchLater === undefined) {
          delivery.retryState.pinnedIsAlreadyInWatchLater = isAlreadyInWatchLater;
        }

        const addedHeading = isAlreadyInWatchLater
          ? mediaType === 'post'
            ? '🖼️ Already added to your Watch Later!'
            : '🎬 Already added to your Watch Later!'
          : mediaType === 'post'
            ? '🖼️ Added post to your Watch Later!'
            : '🎬 Added to your Watch Later!';

        // Final check: if duration arrived while creator was being upserted
        if (shareCtx.acceptedDuration) {
          customDuration = shareCtx.acceptedDuration;
          if (delivery) {
            delivery.retryState.pinnedShareDuration = customDuration;
          }
        }

        const nextReminder = customDuration
          ? customDuration.targetDate.toISOString()
          : isAlreadyInWatchLater && existingItem
            ? (existingItem.next_reminder_at ?? null)
            : null;
        const reminderIntervalSeconds = customDuration
          ? customDuration.seconds
          : isAlreadyInWatchLater && existingItem
            ? (existingItem.reminder_interval_seconds ?? null)
            : null;
        const awaitingUntil = customDuration
          ? null
          : isAlreadyInWatchLater && existingItem
            ? (existingItem.awaiting_reminder_choice_until ?? null)
            : new Date(Date.now() + 10 * 60 * 1000).toISOString();

        let savedReel: SavedReel | null = null;
        try {
          if (delivery?.retryState?.savedReelId) {
            savedReel = await Repository.getSavedItemById(delivery.retryState.savedReelId);
            if (!savedReel) {
              console.warn(
                `[MetaIG] Retry of share for ${shortcode} was undone/cancelled; aborting re-insertion.`,
              );
              if (delivery.opId) this.markWebhookMidCompleted(delivery.opId);
              return;
            }
          }
          if (!savedReel) {
            savedReel = await Repository.upsertSavedReel(
              {
                instagram_media_id: instagramMediaId,
                shortcode,
                reel_url: canonicalUrl,
                media_type: mediaType,
                creator_id: creator.id,
                caption,
                thumbnail_url: thumbnailUrl,
                taken_at: takenAt,
                saved_at: savedAt,
                first_detected_at: firstDetectedAt,
                save_order_rank: saveOrderRank,
                watch_status: 'watch_later',
                reminder_interval_seconds: reminderIntervalSeconds,
                next_reminder_at: nextReminder,
                awaiting_reminder_choice_until: awaitingUntil,
                is_saved_on_instagram: isSavedOnInstagram,
                instagram_sender_id: senderId,
              },
              {
                preserveExistingSchedule: Boolean(isAlreadyInWatchLater && !customDuration),
                resolveCreator: async () => {
                  const refreshed = await Repository.upsertCreator({
                    instagram_user_id: creator.instagram_user_id,
                    username: creator.username,
                    display_name: creator.display_name,
                  });
                  return refreshed.id;
                },
              },
            );
            if (savedReel && delivery) {
              delivery.retryState.savedReelId = savedReel.id;
            }
          }
          shareCtx.savedReel = savedReel ?? undefined;
          shareCtx.saveCompleted = true;
          if (savedReel) {
            this.recordLastConfirmedAddition(senderId, savedReel.id);
          }
          const lateDurationCandidate =
            shareCtx.acceptedDuration ?? delivery?.retryState?.pinnedLateDuration ?? null;

          if (lateDurationCandidate && savedReel) {
            const targetDuration = lateDurationCandidate;
            if (delivery) {
              delivery.retryState.pinnedLateDuration = targetDuration;
              if (!delivery.retryState.pinnedLateScheduleSnapshot) {
                delivery.retryState.pinnedLateScheduleSnapshot = {
                  expectedNextReminderAt: savedReel.next_reminder_at ?? null,
                  expectedIntervalSeconds: savedReel.reminder_interval_seconds ?? null,
                  expectedAwaitingUntil: savedReel.awaiting_reminder_choice_until ?? null,
                  expectedWatchStatus: savedReel.watch_status,
                };
              }
            }

            let applied = Boolean(delivery?.retryState?.lateDurationWriteCommitted);
            if (!applied) {
              const requestedNextIso = targetDuration.targetDate.toISOString();
              if (savedReel.next_reminder_at === requestedNextIso) {
                applied = true;
              } else {
                const snap = delivery?.retryState?.pinnedLateScheduleSnapshot;
                applied = await Repository.updateReminderSchedule(
                  savedReel.id,
                  requestedNextIso,
                  targetDuration.seconds,
                  {
                    expectedNextReminderAt: snap
                      ? snap.expectedNextReminderAt
                      : (savedReel.next_reminder_at ?? null),
                    expectedIntervalSeconds: snap
                      ? snap.expectedIntervalSeconds
                      : (savedReel.reminder_interval_seconds ?? null),
                    expectedAwaitingReminderChoiceUntil: snap
                      ? snap.expectedAwaitingUntil
                      : (savedReel.awaiting_reminder_choice_until ?? null),
                    ...(snap?.expectedWatchStatus
                      ? { expectedWatchStatus: snap.expectedWatchStatus }
                      : savedReel.watch_status
                        ? { expectedWatchStatus: savedReel.watch_status }
                        : {}),
                  },
                );
              }
              if (applied && delivery) {
                delivery.retryState.lateDurationWriteCommitted = true;
              }
            }

            if (applied) {
              savedReel.next_reminder_at = targetDuration.targetDate.toISOString();
              savedReel.reminder_interval_seconds = targetDuration.seconds;
              savedReel.reminder_delivery_status = 'scheduled';
              savedReel.awaiting_reminder_choice_until = null;
              customDuration = targetDuration;
              if (delivery) {
                delivery.retryState.pinnedShareDuration = customDuration;
              }
            } else {
              customDuration = null;
            }
          }
          if (delivery) {
            delivery.stateMutated = true;
            if (savedReel) {
              delivery.retryState.pinnedDurationTargetReel = savedReel;
              delivery.retryState.expectedNextReminderAt = savedReel.next_reminder_at ?? null;
              delivery.retryState.pinnedDurationUpdatesReshare = true;
            }
            if (delivery.opId) {
              this.markWebhookMutationCommitted(delivery.opId);
            }
          }
        } catch (error) {
          if (error instanceof SenderReminderConflictError) {
            console.warn(
              `[MetaIG] Concurrent Watch Later conflict for ${shortcode} from sender ${senderId}; existing reminder preserved.`,
            );
            await this.deliverReply(
              senderId,
              formatSenderConflictRejectionMessage(mediaType),
              delivery,
            );
            return;
          }
          if (error instanceof SenderDeletionBarrierError) {
            console.warn(
              `[MetaIG] Reel save rejected for sender ${senderId}: deletion barrier active.`,
            );
            await this.deliverReply(
              senderId,
              `⏳ Your account data was recently deleted. Please wait 60 seconds before sharing new reels.`,
              delivery,
            );
            return;
          }
          throw error;
        }

        if (customDuration) {
          // User provided a specific time along with the item or right before it!
          const isBeyond24 = isScheduleBeyond24Hours(customDuration.targetDate);
          const reminderActionLabel = isAlreadyInWatchLater
            ? 'Reminder updated for:'
            : 'Reminder set for:';
          const baseReply = `${addedHeading}${creatorLine}\n\n⏰ ${reminderActionLabel} ${customDuration.label} (${customDuration.formattedTarget})\n\nReply "watched" when done, or reply "cancel" to undo!`;
          const tzTip =
            senderTz === 'UTC'
              ? `\n\n💡 Tip: Times are in UTC. Reply "tz <city>" (e.g. "tz New York" or "tz IST") to set your local timezone.`
              : '';
          if (savedReel) {
            if (delivery) {
              delivery.retryState.pinnedDurationTargetReel = savedReel;
              delivery.retryState.expectedNextReminderAt = customDuration.targetDate.toISOString();
            }
            const { abortedStale, provisioningDeferred } =
              await this.deliverReminderReplyWithCalendarHandoff({
                senderId,
                savedReelId: savedReel.id,
                targetDate: customDuration.targetDate,
                timeZone: senderTz,
                delivery,
                buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
                  beyond24
                    ? this.formatBeyond24hShareReply(baseReply, calendarUrl, noticeOverride, tzTip)
                    : `${baseReply}${tzTip}`,
              });
            if (abortedStale) return;
            if (isBeyond24 && !provisioningDeferred) {
              await this.maybeSendNotificationOptInPrompt(
                senderId,
                savedReel.id,
                senderTz,
                delivery,
              );
            }
          } else {
            await this.deliverReply(senderId, `${baseReply}${tzTip}`, delivery);
          }
        } else if (isAlreadyInWatchLater) {
          if (savedReel) {
            this.recordLastConfirmedAddition(senderId, savedReel.id);
            this.recordReshareInteraction(savedReel.id);
          }
          const activeNextReminder = savedReel
            ? savedReel.next_reminder_at
            : existingItem?.next_reminder_at;
          let reply = `${addedHeading}${creatorLine}\n\n`;
          if (ambiguousShareDate) {
            reply += `Could not tell whether "${ambiguousShareDate}" is day/month or month/day. Please reply with "YYYY-MM-DD" or e.g. "Jan 12, 2027".`;
          } else if (activeNextReminder) {
            const scheduledTimeStr = formatTargetTime(
              new Date(activeNextReminder),
              new Date(),
              senderTz,
            );
            reply += `⏰ Reminder is currently set for: ${scheduledTimeStr}.\n\nReply with a new time (e.g. "30m", "2h", "tomorrow at 5pm") to update it, or "watched" when done!`;
          } else {
            reply += `⏰ No active reminder is set for this item.\n\nReply with a time (e.g. "30m", "2h", "tomorrow at 5pm") to set one, or "watched" when done!`;
          }
          if (senderTz === 'UTC' && !ambiguousShareDate) {
            reply += `\n\n💡 Tip: Times are in UTC. Reply "tz <city>" (e.g. "tz London" or "tz IST") to set your local timezone.`;
          }

          if (this.pendingSharePrompts.has(senderId)) {
            await this.flushPendingSharePrompt(senderId);
          }

          if (!ambiguousShareDate && hasShareAttachment && this.shareDebounceDelayMs > 0) {
            await this.serializePromptOperation(senderId, async () => {
              if (customDuration || shareCtx.acceptedDuration) return;
              const promptReel = savedReel
                ? { ...savedReel, creator }
                : await Repository.getSavedItemByShortcode(shortcode, senderId);
              if (promptReel) {
                const promptOpId = delivery?.opId;
                const promptRawMid = delivery?.rawMid;
                if (delivery) {
                  delivery.isDeferredReply = true;
                }

                const shareId = shareCtx.shareId;
                const workerWaitUntil = getWorkerWaitUntil();
                let resolveWaitUntil: (() => void) | undefined;
                if (workerWaitUntil) {
                  workerWaitUntil(
                    new Promise<void>((resolve) => {
                      resolveWaitUntil = resolve;
                    }),
                  );
                }
                const timer = setTimeout(async () => {
                  await this.flushPendingSharePrompt(senderId, shareId);
                }, this.shareDebounceDelayMs);

                this.pendingSharePrompts.set(senderId, {
                  timer,
                  reel: promptReel,
                  delivery,
                  promptText: reply,
                  addedHeading,
                  creatorLine,
                  defaultReminderFormatted: '',
                  senderTz,
                  opId: promptOpId,
                  rawMid: promptRawMid,
                  shareId,
                  isAlreadyInWatchLater: true,
                  resolveWaitUntil,
                });
              }
            });
            return;
          }

          await this.deliverReply(senderId, reply, delivery);
        } else {
          // No time provided; wait up to 10 minutes for user choice before defaulting to 10 hours
          if (savedReel) this.recordShareChoice(savedReel, false);
          const defaultTriggerDate = new Date(Date.now() + (10 * 60 + 10 * 3600) * 1000);
          const defaultTriggerStr = formatTargetTime(defaultTriggerDate, new Date(), senderTz);
          const promptQuestion =
            mediaType === 'post'
              ? '⏰ When should I remind you to view this?'
              : '⏰ When should I remind you to watch this?';

          let reply = ambiguousShareDate
            ? `${addedHeading}${creatorLine}\n\nCould not tell whether "${ambiguousShareDate}" is day/month or month/day. Please reply with "YYYY-MM-DD" or e.g. "Jan 12, 2027".`
            : `${addedHeading}${creatorLine}\n\n${promptQuestion}\nReply with a time (e.g. "30m", "2h", "tomorrow at 5pm", or "remind me in 5 days").\n\n⏳ If you don't reply within 10 mins, I'll automatically set a reminder for 10 hours from now (${defaultTriggerStr})!`;
          if (senderTz === 'UTC' && !ambiguousShareDate) {
            reply += `\n\n💡 Tip: Times are in UTC. Reply "tz <city>" (e.g. "tz London" or "tz IST") to set your local timezone.`;
          }

          if (this.pendingSharePrompts.has(senderId)) {
            await this.flushPendingSharePrompt(senderId);
          }

          if (!ambiguousShareDate && hasShareAttachment && this.shareDebounceDelayMs > 0) {
            await this.serializePromptOperation(senderId, async () => {
              if (customDuration || shareCtx.acceptedDuration) return;
              const promptReel = savedReel
                ? { ...savedReel, creator }
                : await Repository.getSavedItemByShortcode(shortcode, senderId);
              if (promptReel) {
                if (promptReel.next_reminder_at && !promptReel.awaiting_reminder_choice_until) {
                  return;
                }
                const promptOpId = delivery?.opId;
                const promptRawMid = delivery?.rawMid;
                if (delivery) {
                  delivery.isDeferredReply = true;
                }

                const shareId = shareCtx.shareId;
                const workerWaitUntil = getWorkerWaitUntil();
                let resolveWaitUntil: (() => void) | undefined;
                if (workerWaitUntil) {
                  workerWaitUntil(
                    new Promise<void>((resolve) => {
                      resolveWaitUntil = resolve;
                    }),
                  );
                }
                const timer = setTimeout(async () => {
                  await this.flushPendingSharePrompt(senderId, shareId);
                }, this.shareDebounceDelayMs);

                this.pendingSharePrompts.set(senderId, {
                  timer,
                  reel: promptReel,
                  delivery,
                  promptText: reply,
                  addedHeading,
                  creatorLine,
                  defaultReminderFormatted: defaultTriggerStr,
                  senderTz,
                  opId: promptOpId,
                  rawMid: promptRawMid,
                  shareId,
                  isAlreadyInWatchLater: false,
                  resolveWaitUntil,
                });
              }
            });
            return;
          }

          await this.deliverReply(senderId, reply, delivery);
        }
      } finally {
        if (this.inFlightShares.get(senderId)?.shareId === currentShareId) {
          this.inFlightShares.delete(senderId);
        }
      }
      return;
    }

    // 0a. If this is an internal retry of a deferred share prompt duration command, process it directly
    // using the pinned deferred prompt context across retries so completion and conflict handling match.
    if (delivery?.retryState?.pinnedDeferredSharePrompt) {
      const promptInfo = delivery.retryState.pinnedDeferredSharePrompt;
      const targetReel = promptInfo.reel;
      const parsedDur = parseDuration(text, new Date(), senderTz);
      const effectiveDur = delivery.retryState.pinnedDuration || parsedDur;
      if (effectiveDur) {
        const applied = await Repository.updateReminderSchedule(
          targetReel.id,
          effectiveDur.targetDate.toISOString(),
          effectiveDur.seconds,
          {
            expectedNextReminderAt: targetReel.next_reminder_at ?? null,
            expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
            expectedAwaitingReminderChoiceUntil: targetReel.awaiting_reminder_choice_until ?? null,
            ...(targetReel.watch_status ? { expectedWatchStatus: targetReel.watch_status } : {}),
          },
        );
        if (!applied) {
          // A newer reminder schedule or watch-status change already updated this Reel before this retry ran.
          const reply = `${promptInfo.addedHeading}${promptInfo.creatorLine}\n\nℹ️ Your reel was saved to Watch Later, but its reminder schedule was updated by a newer command.`;
          await this.deliverReply(senderId, reply, delivery);
          return;
        }
        if (this.pendingSharePrompts.get(senderId)?.shareId === promptInfo.shareId) {
          const pending = this.pendingSharePrompts.get(senderId)!;
          clearTimeout(pending.timer);
          this.pendingSharePrompts.delete(senderId);
          pending.resolveWaitUntil?.();
        }
        delivery.stateMutated = true;
        delivery.retryState.pinnedDurationTargetReel = targetReel;
        delivery.retryState.expectedNextReminderAt = effectiveDur.targetDate.toISOString();
        delivery.retryState.pinnedDurationUpdatesReshare = true;
        if (promptInfo.opId) this.markWebhookMidCompleted(promptInfo.opId);

        const isBeyond24 = isScheduleBeyond24Hours(effectiveDur.targetDate);
        const reminderActionLabel = promptInfo.isAlreadyInWatchLater
          ? 'Reminder updated for:'
          : 'Reminder set for:';
        const baseReply = `${promptInfo.addedHeading}${promptInfo.creatorLine}\n\n⏰ ${reminderActionLabel} ${effectiveDur.label} (${effectiveDur.formattedTarget})\n\nReply "watched" when done, or reply "cancel" to undo!`;
        const tzTip =
          senderTz === 'UTC'
            ? `\n\n💡 Tip: Times are in UTC. Reply "tz <city>" (e.g. "tz New York" or "tz IST") to set your local timezone.`
            : '';
        const { abortedStale, provisioningDeferred } =
          await this.deliverReminderReplyWithCalendarHandoff({
            senderId,
            savedReelId: targetReel.id,
            targetDate: effectiveDur.targetDate,
            timeZone: senderTz,
            delivery,
            buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
              beyond24
                ? this.formatBeyond24hShareReply(baseReply, calendarUrl, noticeOverride, tzTip)
                : `${baseReply}${tzTip}`,
          });
        if (abortedStale) return;
        if (isBeyond24 && !provisioningDeferred) {
          await this.maybeSendNotificationOptInPrompt(senderId, targetReel.id, senderTz, delivery);
        }
        return;
      }
    }

    // 0b. If this is an internal retry of a pinned duration command for an existing reel,
    // process it directly without consuming or clearing any newer pending share prompt.
    if (delivery?.retryState?.pinnedDurationTargetReel) {
      const targetReel = delivery.retryState.pinnedDurationTargetReel;
      const parsedDur = parseDuration(text, new Date(), senderTz);
      const effectiveDur = delivery.retryState.pinnedDuration || parsedDur;
      if (effectiveDur) {
        const pendingCreator = delivery.retryState.pinnedPendingNewCreator;
        const applied = await Repository.updateReminderSchedule(
          targetReel.id,
          effectiveDur.targetDate.toISOString(),
          effectiveDur.seconds,
          {
            expectedNextReminderAt: targetReel.next_reminder_at ?? null,
            expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
            expectedAwaitingReminderChoiceUntil: targetReel.awaiting_reminder_choice_until ?? null,
            ...(targetReel.watch_status ? { expectedWatchStatus: targetReel.watch_status } : {}),
            ...(pendingCreator ? { newCreatorId: pendingCreator.id } : {}),
          },
        );
        if (!applied) {
          // A newer reminder schedule or watch-status change already updated this Reel before this retry ran.
          return;
        }
        if (pendingCreator) {
          targetReel.creator_id = pendingCreator.id;
          targetReel.creator = pendingCreator;
        }
        delivery.stateMutated = true;
        delivery.retryState.pinnedDurationTargetReel = targetReel;
        delivery.retryState.expectedNextReminderAt = effectiveDur.targetDate.toISOString();
        delivery.retryState.pinnedDurationUpdatesReshare = true;
        if (delivery.retryState.pinnedTargetedCreator) {
          this.recordReshareInteraction(targetReel.id);
        }
        const isBeyond24 = isScheduleBeyond24Hours(effectiveDur.targetDate);
        const tzTip =
          senderTz === 'UTC'
            ? `\n\n💡 Tip: Times are in UTC. Reply "tz <city>" (e.g. "tz New York" or "tz IST") to set your local timezone.`
            : '';
        const { abortedStale, provisioningDeferred } =
          await this.deliverReminderReplyWithCalendarHandoff({
            senderId,
            savedReelId: targetReel.id,
            targetDate: effectiveDur.targetDate,
            timeZone: senderTz,
            delivery,
            buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
              formatReminderSetMessage(
                targetReel,
                effectiveDur.label,
                effectiveDur.formattedTarget,
                delivery.retryState.pinnedDurationUpdatesReshare,
                beyond24,
                calendarUrl,
                noticeOverride,
                tzTip,
              ),
          });
        if (abortedStale) return;
        if (isBeyond24 && !provisioningDeferred) {
          await this.maybeSendNotificationOptInPrompt(senderId, targetReel.id, senderTz, delivery);
        }
        return;
      }
    }

    // 0.0 Interactive quick-reply disambiguation pick (REEL_PICK:<reelId>:<seconds>:<targetIso>)
    const disambiguationPick = this.parseDisambiguationPickPayload(text);
    if (disambiguationPick) {
      const targetDate = new Date(disambiguationPick.targetIso);
      if (targetDate.getTime() <= Date.now()) {
        await this.deliverReply(
          senderId,
          '⏰ That reminder time has already passed. Please reply with a new time (e.g. "2h" or "tomorrow 9am").',
          delivery,
        );
        return;
      }
      const pickedReel = await Repository.getSavedItemById(disambiguationPick.reelId);
      if (
        !pickedReel ||
        pickedReel.instagram_sender_id !== senderId ||
        pickedReel.watch_status !== 'watch_later'
      ) {
        await this.deliverReply(
          senderId,
          'ℹ️ That post is no longer in your active Watch Later queue.',
          delivery,
        );
        return;
      }
      const applied = await Repository.updateReminderSchedule(
        pickedReel.id,
        targetDate.toISOString(),
        disambiguationPick.seconds,
        {
          expectedNextReminderAt: pickedReel.next_reminder_at ?? null,
          expectedIntervalSeconds: pickedReel.reminder_interval_seconds ?? null,
          expectedAwaitingReminderChoiceUntil: pickedReel.awaiting_reminder_choice_until ?? null,
          ...(pickedReel.watch_status ? { expectedWatchStatus: pickedReel.watch_status } : {}),
        },
      );
      if (!applied) {
        await this.deliverReply(
          senderId,
          'ℹ️ Reminder schedule for that post was already updated by a newer command.',
          delivery,
        );
        return;
      }
      this.recentReshareReelIds.delete(pickedReel.id);
      if (delivery) delivery.stateMutated = true;
      const isBeyond24 = isScheduleBeyond24Hours(targetDate);
      const formattedTarget = formatTargetTime(targetDate, new Date(), senderTz);
      const label = `${Math.round(disambiguationPick.seconds / 60)}m`;
      const tzTip =
        senderTz === 'UTC'
          ? `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`
          : '';
      const { abortedStale, provisioningDeferred } =
        await this.deliverReminderReplyWithCalendarHandoff({
          senderId,
          savedReelId: pickedReel.id,
          targetDate,
          timeZone: senderTz,
          delivery,
          buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
            formatReminderSetMessage(
              pickedReel,
              label,
              formattedTarget,
              true,
              beyond24,
              calendarUrl,
              noticeOverride,
              tzTip,
            ),
        });
      if (abortedStale) return;
      if (isBeyond24 && !provisioningDeferred) {
        await this.maybeSendNotificationOptInPrompt(senderId, pickedReel.id, senderTz, delivery);
      }
      return;
    }

    // 0. Check if a share prompt is currently pending debounce for this sender
    if (this.pendingSharePrompts.has(senderId)) {
      const pending = this.pendingSharePrompts.get(senderId)!;
      const pendingCancel = parseCancelCommand(text);

      if (pendingCancel) {
        if (
          pendingCancel.isCancelAddition &&
          !pendingCancel.targetCreator &&
          !pendingCancel.invalidCreatorTarget
        ) {
          // Only untargeted cancel shortcuts to recent addition deletion
          let targetReelId = delivery?.retryState?.pinnedCancelTargetReelId;
          const latestConfirmed = this.lastConfirmedAdditionReelId.get(senderId);
          if (!targetReelId && latestConfirmed && latestConfirmed !== pending.reel.id) {
            targetReelId = latestConfirmed;
            if (delivery) delivery.retryState.pinnedCancelTargetReelId = targetReelId;
            await this.flushPendingSharePrompt(senderId);
          } else if (targetReelId && pending.reel.id !== targetReelId) {
            // A newer share arrived while an earlier cancel attempt was pending retry.
            // Flush the newer share's prompt so it is not lost!
            await this.flushPendingSharePrompt(senderId);
          } else if (!targetReelId) {
            targetReelId = pending.reel.id;
            if (delivery) delivery.retryState.pinnedCancelTargetReelId = targetReelId;
          }

          // Cancellation write may fail if DB is unavailable; keep prompt and timer active across retries
          const cancelled = await Repository.cancelRecentAdditionForSender(senderId, {
            targetReelId,
          });

          if (
            cancelled &&
            this.pendingSharePrompts.get(senderId)?.reel.id === cancelled.cancelledReel.id
          ) {
            const currentPending = this.pendingSharePrompts.get(senderId)!;
            clearTimeout(currentPending.timer);
            this.pendingSharePrompts.delete(senderId);
            currentPending.resolveWaitUntil?.();
            if (currentPending.opId) this.markWebhookMidCompleted(currentPending.opId);
          }
          if (
            cancelled &&
            this.lastConfirmedAdditionReelId.get(senderId) === cancelled.cancelledReel.id
          ) {
            this.lastConfirmedAdditionReelId.delete(senderId);
          }
          if (delivery) delivery.stateMutated = true;

          const replyText = cancelled
            ? `❌ Cancelled! Removed ${formatHumanReelLabel(cancelled.cancelledReel, 40)} from your Watch Later.`
            : `ℹ️ No recent item found in your Watch Later to cancel.`;
          await this.deliverReply(senderId, replyText, delivery);
          return;
        } else {
          // Creator-targeted cancel or cancel-reminder command: flush prompt and fall through
          await this.flushPendingSharePrompt(senderId);
        }
      } else {
        const targetedWatched = parseTargetedWatchedCommand(text);
        const { isCommand: isWatchedCmd } = parseWatchedStopCommand(text);
        const isCreatorQuery = Boolean(extractCreatorQuery(text));
        const targetedReminderUpdate = parseTargetedReminderUpdateCommand(
          text,
          new Date(),
          senderTz,
        );
        const isQueueCmd = parseQueueCommand(text);
        if (
          targetedWatched ||
          isWatchedCmd ||
          isCreatorQuery ||
          targetedReminderUpdate ||
          isQueueCmd
        ) {
          // Watched command, stop command, creator search, targeted reminder update, or queue command: flush prompt and fall through
          await this.flushPendingSharePrompt(senderId);
        } else if (this.inFlightShares.has(senderId)) {
          // An active share is currently being ingested for this sender.
          // Flush the older share prompt so this duration applies to the incoming active share.
          await this.flushPendingSharePrompt(senderId);
        } else {
          // Not a recognized command; now evaluate whether text is a duration expression
          const parsedDur = parseDuration(text, new Date(), senderTz);
          if (parsedDur) {
            const targetReel = pending.reel;
            if (delivery) {
              delivery.retryState.pinnedDeferredSharePrompt = {
                reel: pending.reel,
                addedHeading: pending.addedHeading,
                creatorLine: pending.creatorLine,
                opId: pending.opId,
                rawMid: pending.rawMid,
                shareId: pending.shareId,
                isAlreadyInWatchLater: pending.isAlreadyInWatchLater,
              };
              delivery.retryState.pinnedDurationTargetReel = targetReel;
              delivery.retryState.pinnedDuration = parsedDur;
            }

            const effectiveDur = delivery?.retryState?.pinnedDuration || parsedDur;

            // Apply conditional schedule update to guard against concurrent watch-status mutation
            const applied = await Repository.updateReminderSchedule(
              targetReel.id,
              effectiveDur.targetDate.toISOString(),
              effectiveDur.seconds,
              {
                expectedNextReminderAt: targetReel.next_reminder_at ?? null,
                expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
                expectedAwaitingReminderChoiceUntil:
                  targetReel.awaiting_reminder_choice_until ?? null,
                ...(targetReel.watch_status
                  ? { expectedWatchStatus: targetReel.watch_status }
                  : {}),
              },
            );
            if (this.pendingSharePrompts.get(senderId)?.shareId === pending.shareId) {
              clearTimeout(pending.timer);
              this.pendingSharePrompts.delete(senderId);
              pending.resolveWaitUntil?.();
            }
            if (!applied) {
              const reply = `${pending.addedHeading}${pending.creatorLine}\n\nℹ️ Your reel was saved to Watch Later, but its reminder schedule was updated by a newer command.`;
              await this.deliverReply(senderId, reply, delivery);
              return;
            }
            if (delivery) {
              delivery.stateMutated = true;
              delivery.retryState.pinnedDurationTargetReel = targetReel;
              delivery.retryState.expectedNextReminderAt = effectiveDur.targetDate.toISOString();
              delivery.retryState.pinnedDurationUpdatesReshare = true;
            }
            if (pending.opId) this.markWebhookMidCompleted(pending.opId);

            const isBeyond24 = isScheduleBeyond24Hours(effectiveDur.targetDate);
            const reminderActionLabel = pending.isAlreadyInWatchLater
              ? 'Reminder updated for:'
              : 'Reminder set for:';
            const baseReply = `${pending.addedHeading}${pending.creatorLine}\n\n⏰ ${reminderActionLabel} ${effectiveDur.label} (${effectiveDur.formattedTarget})\n\nReply "watched" when done, or reply "cancel" to undo!`;
            const tzTip =
              senderTz === 'UTC'
                ? `\n\n💡 Tip: Times are in UTC. Reply "tz <city>" (e.g. "tz New York" or "tz IST") to set your local timezone.`
                : '';
            const { abortedStale, provisioningDeferred } =
              await this.deliverReminderReplyWithCalendarHandoff({
                senderId,
                savedReelId: targetReel.id,
                targetDate: effectiveDur.targetDate,
                timeZone: senderTz,
                delivery,
                buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
                  beyond24
                    ? this.formatBeyond24hShareReply(baseReply, calendarUrl, noticeOverride, tzTip)
                    : `${baseReply}${tzTip}`,
              });
            if (abortedStale) return;
            if (isBeyond24 && !provisioningDeferred) {
              await this.maybeSendNotificationOptInPrompt(
                senderId,
                targetReel.id,
                senderTz,
                delivery,
              );
            }
            return;
          } else {
            // Unrecognized text or greeting or search query: flush prompt and proceed
            await this.flushPendingSharePrompt(senderId);
          }
        }
      }
    }

    // 1. Cancel / Undo commands (e.g. "cancel", "undo", "cancel reminder", "clear @[creator]")
    const cancelCmd = parseCancelCommand(text);
    if (cancelCmd) {
      if (cancelCmd.invalidCreatorTarget) {
        const example = cancelCmd.isCancelAddition
          ? 'clear @[creator]'
          : 'cancel reminder for @[creator]';
        await this.deliverReply(
          senderId,
          `ℹ️ Could not find a valid creator handle in "${cancelCmd.invalidCreatorTarget}". Reply e.g. "${example}".`,
          delivery,
        );
        return;
      }

      if (cancelCmd.isCancelReminder) {
        const result = await Repository.cancelReminderForSender(senderId, {
          targetCreator: cancelCmd.targetCreator,
        });
        if (delivery) delivery.stateMutated = true;
        if (result) {
          const label = formatHumanReelLabel(result.updatedReel, 40);
          await this.deliverReply(
            senderId,
            `⏰ Reminder cancelled for ${label}. It will remain saved in your Watch Later list without alerts.`,
            delivery,
          );
        } else {
          await this.deliverReply(senderId, `ℹ️ No active reminder found to cancel.`, delivery);
        }
        return;
      }

      if (cancelCmd.isCancelAddition) {
        if (cancelCmd.targetCreator) {
          if (delivery && !delivery.retryState.pinnedClearCreatorState) {
            delivery.retryState.pinnedClearCreatorState = {
              toDeleteIds: [],
              toRevertIds: [],
              reels: [],
              deletedIds: [],
              revertedIds: [],
            };
          }
          const result = await Repository.clearWatchLaterForCreator(
            senderId,
            cancelCmd.targetCreator,
            {
              pinnedState: delivery?.retryState.pinnedClearCreatorState,
              onPartialProgress: (mutated) => {
                if (delivery && mutated) delivery.stateMutated = true;
              },
            },
          );
          if (delivery) delivery.stateMutated = true;
          if (result.clearedReels.length > 0) {
            this.lastConfirmedAdditionReelId.delete(senderId);
            await this.deliverReply(
              senderId,
              `❌ Cleared ${result.clearedReels.length} item(s) by @${cancelCmd.targetCreator} from your Watch Later.`,
              delivery,
            );
          } else {
            await this.deliverReply(
              senderId,
              `ℹ️ No Watch Later items found from @${cancelCmd.targetCreator}.`,
              delivery,
            );
          }
          return;
        }

        let targetReelId = delivery?.retryState?.pinnedCancelTargetReelId;
        if (!targetReelId) {
          targetReelId = this.lastConfirmedAdditionReelId.get(senderId);
          if (!targetReelId) {
            const lastReel = await Repository.getLastReelForInstagramSender(senderId);
            if (lastReel?.watch_status === 'watch_later') {
              targetReelId = lastReel.id;
            }
          }
          if (targetReelId && delivery) {
            delivery.retryState.pinnedCancelTargetReelId = targetReelId;
          }
        }
        const result = await Repository.cancelRecentAdditionForSender(senderId, { targetReelId });
        if (result) {
          this.lastConfirmedAdditionReelId.delete(senderId);
        }
        if (delivery) {
          delivery.stateMutated = true;
          if (!delivery.retryState.pinnedCancelTargetReelId && result) {
            delivery.retryState.pinnedCancelTargetReelId = result.cancelledReel.id;
          }
        }
        if (result) {
          const label = formatHumanReelLabel(result.cancelledReel, 40);
          await this.deliverReply(
            senderId,
            `❌ Cancelled! Removed ${label} from your Watch Later.`,
            delivery,
          );
        } else {
          await this.deliverReply(
            senderId,
            `ℹ️ No recent item found in your Watch Later to cancel.`,
            delivery,
          );
        }
        return;
      }
    }

    // 1b. Targeted Watched command: e.g. "watched @[creator]", "done @[creator]"
    const targetedWatched = parseTargetedWatchedCommand(text);
    if (targetedWatched) {
      if (targetedWatched.invalidCreatorTarget) {
        await this.deliverReply(
          senderId,
          `ℹ️ Could not find a valid creator username in "${targetedWatched.invalidCreatorTarget}". To mark items by creator, use e.g. "watched @[creator]".`,
          delivery,
        );
        return;
      }
      if (targetedWatched.targetCreator) {
        if (delivery && delivery.retryState.pinnedWatchedCreatorTargetIds === undefined) {
          delivery.retryState.pinnedWatchedCreatorTargetIds =
            await Repository.selectWatchLaterTargetIdsForCreator(
              senderId,
              targetedWatched.targetCreator,
            );
        }
        if (delivery && delivery.retryState.pinnedWatchedCreatorCompletedIds === undefined) {
          delivery.retryState.pinnedWatchedCreatorCompletedIds = [];
        }
        const result = await Repository.markWatchedForCreator(
          senderId,
          targetedWatched.targetCreator,
          {
            targetReelIds: delivery?.retryState.pinnedWatchedCreatorTargetIds,
            completedReelIds: delivery?.retryState.pinnedWatchedCreatorCompletedIds,
            onPartialProgress: (mutated) => {
              if (delivery && mutated) delivery.stateMutated = true;
            },
          },
        );
        if (delivery) delivery.stateMutated = true;
        const totalCount =
          delivery?.retryState.pinnedWatchedCreatorCompletedIds?.length ||
          result.totalMarkedCount ||
          result.updatedReels.length;
        if (totalCount > 0) {
          await this.deliverReply(
            senderId,
            `✅ Marked ${totalCount} item(s) by @${targetedWatched.targetCreator} as watched! Reminders stopped.`,
            delivery,
          );
        } else {
          await this.deliverReply(
            senderId,
            `ℹ️ No Watch Later items found from @${targetedWatched.targetCreator}.`,
            delivery,
          );
        }
        return;
      }
    }

    // 1c. Greeting / Help / Instructions command (e.g. "hi", "hello", "hey", "sup", "help", "commands")
    if (isGreetingOrHelpMessage(text)) {
      const reply = isHelpCommandMessage(text)
        ? formatBotHelpMessage()
        : formatBotGreetingMessage();
      await this.deliverReply(senderId, reply, delivery);
      return;
    }

    // 1d. Watch Later Queue / Reminders command (e.g. "queue", "reminders", "my queue", "list", "upcoming")
    if (parseQueueCommand(text)) {
      const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
      const now = new Date();
      const queueItems = await Repository.getActiveWatchLaterReelsForSender(senderId, {
        includeUnattributedFallback: isSenderAdmin,
        upcomingOnly: true,
        now,
      });
      const reply = formatWatchLaterQueueMessage(queueItems, senderTz, now);
      await this.deliverReply(senderId, reply, delivery);
      return;
    }

    // 1e. Mark as watched / stop command
    // Handles single ("watched", "done", "stop") and bulk ("stop all", "watched all", "clear all", "unsub")
    const { isCommand, markAll } = parseWatchedStopCommand(text);
    if (isCommand) {
      let targetReelIds: string[] | undefined;
      if (delivery) {
        if (delivery.retryState.pinnedWatchedTargetIds === undefined) {
          delivery.retryState.pinnedWatchedTargetIds =
            await Repository.selectWatchLaterTargetIdsForSender(senderId, { markAll });
        }
        targetReelIds = delivery.retryState.pinnedWatchedTargetIds;
      }
      const { updatedReels, remainingCount, remainingReels } =
        await Repository.markWatchedForInstagramSender(senderId, {
          markAll,
          ...(targetReelIds !== undefined ? { targetReelIds } : {}),
        });
      if (delivery) delivery.stateMutated = true;
      if (updatedReels.length > 0) {
        this.lastConfirmedAdditionReelId.delete(senderId);
      }
      const reply = formatWatchedConfirmationMessage(
        updatedReels,
        remainingCount,
        markAll,
        remainingReels,
      );
      await this.deliverReply(senderId, reply, delivery);
      return;
    }

    // 1b. User data deletion command (e.g. "delete my data", "delete account", "purge data", "erase my data")
    const normalizedText = text.trim().toLowerCase();
    if (
      [
        'delete my data',
        'delete account',
        'purge data',
        'purge my data',
        'erase my data',
        'delete all my data',
      ].includes(normalizedText)
    ) {
      try {
        const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
        const deletedCount = await Repository.deleteUserDataForSender(senderId, {
          preserveActiveEventId: delivery?.activeWebhookEventId,
          preserveClaimToken: delivery?.activeClaimToken,
          includeUnattributed: isSenderAdmin,
        });
        this.lastConfirmedAdditionReelId.delete(senderId);
        if (delivery) {
          delivery.stateMutated = true;
          delivery.skipCheckpoint = true;
        }
        const reply =
          `🗑️ Your data deletion request has been processed.\n\n` +
          `Permanently removed ${deletedCount} saved item(s) and cleared your user records from our systems.`;
        await this.deliverReply(senderId, reply, delivery);
      } catch (error) {
        console.error('[MetaIG] Data deletion failed for sender %s:', senderId, error);
        await this.deliverReply(
          senderId,
          `⚠️ We encountered an issue processing your data deletion request. Please try again or email saurabhk0205@gmail.com for manual assistance.`,
          delivery,
        );
      }
      return;
    }

    // 2. Personal Vault / Web library link request (e.g. "vault", "library", "web", "dashboard", "link")
    if (['vault', 'library', 'web', 'dashboard', 'link', 'my vault'].includes(normalizedText)) {
      const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
      const session = isSenderAdmin
        ? { role: 'admin' as const }
        : { role: 'user' as const, senderId };
      const { token } = await createMagicTokenDurable(session);
      const baseUrl =
        process.env.APP_URL ||
        process.env.RENDER_EXTERNAL_URL ||
        process.env.PUBLIC_URL ||
        'https://reeler.er-reeler.workers.dev';
      const vaultUrl = `${baseUrl.replace(/\/+$/, '')}/vault/unlock?token=${encodeURIComponent(token)}`;

      const reply =
        `🎬 Your Personal Vault Link:\n${vaultUrl}\n\n` +
        `Tap to unlock your saved items in your browser (expires in 2 minutes and burns on first open for your privacy).\n\n` +
        `Tip: If opening on a PC or laptop, you can also message "code" to get a 6-digit login code.\n\n` +
        `Note: The web library is an optional companion. You can manage reminders and searches entirely here in DMs.`;
      await this.deliverReply(senderId, reply, delivery);
      return;
    }

    // 2b. 6-Digit Login Code request for PC / Laptop browser vault access (e.g. "code", "otp", "login")
    if (['code', 'otp', 'login', 'login code', 'get code', 'passcode'].includes(normalizedText)) {
      const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
      const session = isSenderAdmin
        ? { role: 'admin' as const }
        : { role: 'user' as const, senderId };
      let otpCode: string;
      try {
        const created = await createOtpDurable(session);
        otpCode = created.code;
      } catch (error) {
        if (error instanceof OtpCapacityError) {
          await this.deliverReply(
            senderId,
            `⏳ Too many login codes are active right now. Please try again in a minute.`,
            delivery,
          );
          return;
        }
        throw error;
      }
      if (delivery) {
        delivery.stateMutated = true;
        delivery.issuedOtpCode = otpCode;
      }

      const reply =
        `🔐 Your Reeler Login Code:\n${otpCode}\n\n` +
        `Enter this 6-digit code on your PC or laptop browser to unlock your private vault (valid for 10 minutes).`;
      await this.deliverReply(senderId, reply, delivery);
      return;
    }

    // 2c. Timezone check command (e.g. "tz", "timezone", "my timezone", "what is my timezone")
    if (
      ['tz', 'timezone', 'my timezone', 'what is my timezone', 'time zone', 'my time'].includes(
        normalizedText,
      )
    ) {
      const tzSummary = getTimeZoneSummary(senderTz);
      const isDefault = senderTz === 'UTC';
      const reply =
        `🕒 Your timezone is currently set to: ${tzSummary}\n\n` +
        (isDefault
          ? `You are currently using default UTC.\nTo set your local timezone, reply with your city or timezone code:\n• "tz New York" or "tz EST"\n• "tz London" or "tz GMT"\n• "tz IST" or "tz Mumbai"\n• "tz Tokyo" or "tz Sydney"\n• "tz +5:30" or "tz -5"`
          : `To update your timezone anytime, reply e.g.:\n• "tz New York"\n• "tz London"\n• "tz IST"\n• "tz +5:30"`);
      await this.deliverReply(senderId, reply, delivery);
      return;
    }

    // 2d. Timezone set command (e.g. "tz IST", "tz America/New_York", "tz London", "timezone +5:30")
    let rawInput: string | null = null;
    const lowerTrimmed = text.trim().toLowerCase();
    if (lowerTrimmed.startsWith('tz ')) {
      rawInput = text.trim().slice(3).trim();
    } else if (lowerTrimmed.startsWith('timezone ')) {
      rawInput = text.trim().slice(9).trim();
    } else if (lowerTrimmed.startsWith('set tz ')) {
      rawInput = text.trim().slice(7).trim();
    } else if (lowerTrimmed.startsWith('set timezone ')) {
      rawInput = text.trim().slice(13).trim();
    }

    if (rawInput) {
      const cmdSeq = delivery?.retryState.timezoneCommandSeq ?? ++this.timezoneCommandSeq;
      if (delivery && delivery.retryState.timezoneCommandSeq === undefined) {
        delivery.retryState.timezoneCommandSeq = cmdSeq;
      }
      const lastCommittedSeq = this.lastCommittedTimezoneSeqBySender.get(senderId) ?? 0;
      if (cmdSeq < lastCommittedSeq) {
        // A newer timezone command already committed for this sender; discard stale retry.
        return;
      }

      const updatedTz = await Repository.setSenderTimezone(senderId, rawInput);
      if (updatedTz) {
        this.recordCommittedTimezoneSeq(senderId, cmdSeq);
        if (delivery) delivery.stateMutated = true;
        const tzSummary = getTimeZoneSummary(updatedTz);
        const reply =
          `✅ Timezone updated to ${tzSummary}!\n\n` +
          `All your reminders and scheduling choices will now be formatted and calculated in your local time.`;
        await this.deliverReply(senderId, reply, delivery);
      } else {
        const reply =
          `❌ Could not recognize timezone "${rawInput}".\n\n` +
          `Try replying with a major city, country, or offset, e.g.:\n• "tz Mumbai" / "tz Delhi" / "tz IST"\n• "tz New York" / "tz London" / "tz Tokyo"\n• "tz +5:30"`;
        await this.deliverReply(senderId, reply, delivery);
      }
      return;
    }

    // 2b. Creator-targeted reminder update command (e.g. "remind @creator in 2h", "update reminder for @[creator] to 5pm", "snooze @creator 1h")
    const targetedUpdate = parseTargetedReminderUpdateCommand(text, new Date(), senderTz);
    if (targetedUpdate) {
      if (targetedUpdate.invalidCreatorTarget) {
        this.pendingTargetedDateClarifications.delete(senderId);
        await this.deliverReply(
          senderId,
          `ℹ️ Could not find a valid creator handle in "${targetedUpdate.invalidCreatorTarget}". Reply e.g. "update reminder for @[creator] to 2h".`,
          delivery,
        );
        return;
      }
      if (targetedUpdate.invalidDurationText) {
        const ambiguousTarget = isAmbiguousNumericDate(targetedUpdate.invalidDurationText);
        if (ambiguousTarget) {
          if (targetedUpdate.targetCreator) {
            this.setPendingTargetedDateClarification(senderId, targetedUpdate.targetCreator);
          } else {
            this.pendingTargetedDateClarifications.delete(senderId);
          }
          await this.deliverReply(
            senderId,
            `Could not tell whether "${ambiguousTarget}" is day/month or month/day. Please reply with "YYYY-MM-DD" or e.g. "Jan 12, 2027".`,
            delivery,
          );
          return;
        }
        this.pendingTargetedDateClarifications.delete(senderId);
        await this.deliverReply(
          senderId,
          `ℹ️ Could not understand reminder time "${targetedUpdate.invalidDurationText}". Reply with a valid time (e.g. "30m", "2h", "tomorrow at 5pm").`,
          delivery,
        );
        return;
      }

      if (targetedUpdate.targetCreator && targetedUpdate.duration) {
        this.pendingTargetedDateClarifications.delete(senderId);
        const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
        let targetReel: SavedReel | null = delivery?.retryState?.pinnedDurationTargetReel ?? null;
        if (!targetReel) {
          targetReel = await Repository.getActiveWatchLaterReelForCreator(
            senderId,
            targetedUpdate.targetCreator,
            {
              includeUnattributedFallback: isSenderAdmin,
              fallbackToUnattributedItem: true,
              preferredReelId: this.lastConfirmedAdditionReelId.get(senderId),
            },
          );
          if (targetReel && delivery) {
            delivery.retryState.pinnedDurationTargetReel = targetReel;
            delivery.retryState.pinnedDuration = targetedUpdate.duration;
            delivery.retryState.pinnedDurationUpdatesReshare = true;
            delivery.retryState.pinnedTargetedCreator = targetedUpdate.targetCreator;
            if ((targetReel as any).pendingNewCreator) {
              delivery.retryState.pinnedPendingNewCreator = (targetReel as any).pendingNewCreator;
            }
          }
        }

        if (targetReel) {
          const effectiveDur = delivery?.retryState?.pinnedDuration || targetedUpdate.duration;
          const pendingCreator =
            (targetReel as any).pendingNewCreator || delivery?.retryState?.pinnedPendingNewCreator;
          const applied = await Repository.updateReminderSchedule(
            targetReel.id,
            effectiveDur.targetDate.toISOString(),
            effectiveDur.seconds,
            {
              expectedNextReminderAt: targetReel.next_reminder_at ?? null,
              expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
              expectedAwaitingReminderChoiceUntil:
                targetReel.awaiting_reminder_choice_until ?? null,
              ...(targetReel.watch_status ? { expectedWatchStatus: targetReel.watch_status } : {}),
              ...(pendingCreator ? { newCreatorId: pendingCreator.id } : {}),
            },
          );
          if (applied) {
            if (pendingCreator) {
              targetReel.creator_id = pendingCreator.id;
              targetReel.creator = pendingCreator;
            }
            this.recordReshareInteraction(targetReel.id);
            if (delivery) {
              delivery.stateMutated = true;
              delivery.retryState.pinnedDurationTargetReel = targetReel;
              delivery.retryState.expectedNextReminderAt = effectiveDur.targetDate.toISOString();
              delivery.retryState.pinnedDurationUpdatesReshare = true;
            }
            const isBeyond24 = isScheduleBeyond24Hours(effectiveDur.targetDate);
            const tzTip =
              senderTz === 'UTC'
                ? `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`
                : '';
            const { abortedStale, provisioningDeferred } =
              await this.deliverReminderReplyWithCalendarHandoff({
                senderId,
                savedReelId: targetReel.id,
                targetDate: effectiveDur.targetDate,
                timeZone: senderTz,
                delivery,
                buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
                  formatReminderSetMessage(
                    targetReel,
                    effectiveDur.label,
                    effectiveDur.formattedTarget,
                    true,
                    beyond24,
                    calendarUrl,
                    noticeOverride,
                    tzTip,
                  ),
              });
            if (abortedStale) return;
            if (isBeyond24 && !provisioningDeferred) {
              await this.maybeSendNotificationOptInPrompt(
                senderId,
                targetReel.id,
                senderTz,
                delivery,
              );
            }
            return;
          } else {
            const creatorDisplay =
              formatCreatorDisplayLabel(targetReel.creator, { includeProfileUrl: false }) ||
              `@${targetedUpdate.targetCreator}`;
            await this.deliverReply(
              senderId,
              `ℹ️ Reminder schedule for ${creatorDisplay} was updated by a newer command.`,
              delivery,
            );
            return;
          }
        } else {
          await this.deliverReply(
            senderId,
            `ℹ️ Could not find an active Watch Later reel from @${targetedUpdate.targetCreator}. Share a reel from @${targetedUpdate.targetCreator} first to set a reminder!`,
            delivery,
          );
          return;
        }
      }
    }

    // 3. Custom duration command (e.g. "5s", "remind me in 5 days", "tomorrow at 5pm", "12 nov", etc.)
    const customDuration =
      delivery && delivery.retryState.pinnedDuration !== undefined
        ? delivery.retryState.pinnedDuration
        : parseDuration(text, new Date(), senderTz);
    if (delivery && delivery.retryState.pinnedDuration === undefined) {
      delivery.retryState.pinnedDuration = customDuration;
    }
    if (customDuration) {
      const activeShare = this.inFlightShares.get(senderId);
      const pinnedTargetId = delivery?.retryState?.pinnedTargetReelId;
      if (!activeShare && !pinnedTargetId) {
        const pendingClarification = this.pendingTargetedDateClarifications.get(senderId);
        const clarifiedCreator =
          delivery?.retryState?.pinnedTargetedClarificationCreator ??
          (pendingClarification && pendingClarification.expiresAt > Date.now()
            ? pendingClarification.targetCreator
            : null);
        if (clarifiedCreator) {
          this.pendingTargetedDateClarifications.delete(senderId);
          const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
          let targetReel: SavedReel | null =
            delivery?.retryState?.pinnedDurationTargetReel !== undefined
              ? delivery.retryState.pinnedDurationTargetReel
              : null;
          if (delivery && delivery.retryState.pinnedDurationTargetReel === undefined) {
            targetReel = await Repository.getActiveWatchLaterReelForCreator(
              senderId,
              clarifiedCreator,
              {
                includeUnattributedFallback: isSenderAdmin,
                fallbackToUnattributedItem: true,
                preferredReelId: this.lastConfirmedAdditionReelId.get(senderId),
              },
            );
            delivery.retryState.pinnedDurationTargetReel = targetReel;
            delivery.retryState.pinnedDuration = customDuration;
            delivery.retryState.pinnedDurationUpdatesReshare = true;
            delivery.retryState.pinnedTargetedCreator = clarifiedCreator;
            delivery.retryState.pinnedTargetedClarificationCreator = clarifiedCreator;
            if (targetReel && (targetReel as any).pendingNewCreator) {
              delivery.retryState.pinnedPendingNewCreator = (targetReel as any).pendingNewCreator;
            }
          }
          if (!targetReel) {
            await this.deliverReply(
              senderId,
              `ℹ️ Could not find an active Watch Later reel from @${clarifiedCreator}. Share a reel from @${clarifiedCreator} first to set a reminder!`,
              delivery,
            );
            return;
          }
          const effectiveDur = delivery?.retryState?.pinnedDuration || customDuration;
          const pendingCreator =
            (targetReel as any).pendingNewCreator || delivery?.retryState?.pinnedPendingNewCreator;
          const applied = await Repository.updateReminderSchedule(
            targetReel.id,
            effectiveDur.targetDate.toISOString(),
            effectiveDur.seconds,
            {
              expectedNextReminderAt: targetReel.next_reminder_at ?? null,
              expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
              expectedAwaitingReminderChoiceUntil:
                targetReel.awaiting_reminder_choice_until ?? null,
              ...(targetReel.watch_status ? { expectedWatchStatus: targetReel.watch_status } : {}),
              ...(pendingCreator ? { newCreatorId: pendingCreator.id } : {}),
            },
          );
          if (applied) {
            if (pendingCreator) {
              targetReel.creator_id = pendingCreator.id;
              targetReel.creator = pendingCreator;
            }
            this.recordReshareInteraction(targetReel.id);
            if (delivery) {
              delivery.stateMutated = true;
              delivery.retryState.pinnedDurationTargetReel = targetReel;
              delivery.retryState.expectedNextReminderAt = effectiveDur.targetDate.toISOString();
              delivery.retryState.pinnedDurationUpdatesReshare = true;
            }
            const isBeyond24 = isScheduleBeyond24Hours(effectiveDur.targetDate);
            const tzTip =
              senderTz === 'UTC'
                ? `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`
                : '';
            const { abortedStale, provisioningDeferred } =
              await this.deliverReminderReplyWithCalendarHandoff({
                senderId,
                savedReelId: targetReel.id,
                targetDate: effectiveDur.targetDate,
                timeZone: senderTz,
                delivery,
                buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
                  formatReminderSetMessage(
                    targetReel,
                    effectiveDur.label,
                    effectiveDur.formattedTarget,
                    true,
                    beyond24,
                    calendarUrl,
                    noticeOverride,
                    tzTip,
                  ),
              });
            if (abortedStale) return;
            if (isBeyond24 && !provisioningDeferred) {
              await this.maybeSendNotificationOptInPrompt(
                senderId,
                targetReel.id,
                senderTz,
                delivery,
              );
            }
            return;
          }
          const creatorDisplay =
            formatCreatorDisplayLabel(targetReel.creator, { includeProfileUrl: false }) ||
            `@${clarifiedCreator}`;
          await this.deliverReply(
            senderId,
            `ℹ️ Reminder schedule for ${creatorDisplay} was updated by a newer command.`,
            delivery,
          );
          return;
        }
      }
      if (activeShare || pinnedTargetId) {
        if (activeShare && !activeShare.saveCompleted && !pinnedTargetId) {
          activeShare.acceptedDuration = customDuration;
          if (activeShare.delivery) {
            activeShare.delivery.retryState.pinnedShareDuration = customDuration;
            activeShare.delivery.retryState.acceptedDurationSeconds = customDuration.seconds;
          }
          if (delivery) delivery.stateMutated = true;
          let reply = `⏰ Got it! Duration set to ${customDuration.label} (${customDuration.formattedTarget}). Applying to your shared reel!`;
          if (senderTz === 'UTC') {
            reply += `\n\n💡 Tip: Times are in UTC. Reply "tz <your city>" to use your local time.`;
          }
          await this.deliverReply(senderId, reply, delivery);
          return;
        }

        let targetReel: SavedReel | null = null;
        if (pinnedTargetId) {
          targetReel = await Repository.getSavedItemById(pinnedTargetId);
          if (!targetReel) {
            // Target was cancelled or deleted; end pinned operation rather than retargeting another reel
            if (delivery?.opId) this.markWebhookMidCompleted(delivery.opId);
            return;
          }
        } else if (activeShare?.savedReel) {
          targetReel = activeShare.savedReel;
          if (delivery) {
            delivery.retryState.pinnedTargetReelId = targetReel.id;
            delivery.retryState.expectedNextReminderAt = targetReel.next_reminder_at ?? null;
            delivery.retryState.expectedAwaitingReminderChoiceUntil =
              targetReel.awaiting_reminder_choice_until ?? null;
            delivery.retryState.pinnedDuration = customDuration;
            if (!delivery.retryState.pinnedScheduleExpectation) {
              delivery.retryState.pinnedScheduleExpectation = {
                expectedNextReminderAt: targetReel.next_reminder_at ?? null,
                expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
                expectedAwaitingUntil: targetReel.awaiting_reminder_choice_until ?? null,
                expectedWatchStatus: targetReel.watch_status,
              };
            }
          }
        }

        if (targetReel) {
          if (delivery && !delivery.retryState.pinnedScheduleExpectation) {
            delivery.retryState.pinnedScheduleExpectation = {
              expectedNextReminderAt: targetReel.next_reminder_at ?? null,
              expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
              expectedAwaitingUntil: targetReel.awaiting_reminder_choice_until ?? null,
              expectedWatchStatus: targetReel.watch_status,
            };
          }
          const schedSnap = delivery?.retryState?.pinnedScheduleExpectation;
          const expectedNextReminderAt = schedSnap
            ? schedSnap.expectedNextReminderAt
            : (targetReel.next_reminder_at ?? null);
          const expectedAwaitingReminderChoiceUntil = schedSnap
            ? schedSnap.expectedAwaitingUntil
            : (targetReel.awaiting_reminder_choice_until ?? null);
          const expectedIntervalSeconds = schedSnap
            ? schedSnap.expectedIntervalSeconds
            : (targetReel.reminder_interval_seconds ?? null);
          const expectedWatchStatus = schedSnap?.expectedWatchStatus ?? targetReel.watch_status;

          const nextDate = customDuration.targetDate.toISOString();
          const applied = await Repository.updateReminderSchedule(
            targetReel.id,
            nextDate,
            customDuration.seconds,
            {
              expectedNextReminderAt,
              expectedIntervalSeconds,
              expectedAwaitingReminderChoiceUntil,
              ...(expectedWatchStatus ? { expectedWatchStatus } : {}),
            },
          );
          if (applied) {
            if (delivery) {
              delivery.stateMutated = true;
              delivery.retryState.pinnedDurationTargetReel = targetReel;
              delivery.retryState.expectedNextReminderAt = nextDate;
              delivery.retryState.pinnedDurationUpdatesReshare = true;
            }
            if (this.pendingSharePrompts.has(senderId)) {
              const pending = this.pendingSharePrompts.get(senderId)!;
              if (
                pending.reel.id === targetReel.id ||
                (activeShare && pending.shareId === activeShare.shareId)
              ) {
                clearTimeout(pending.timer);
                this.pendingSharePrompts.delete(senderId);
                pending.resolveWaitUntil?.();
                if (pending.opId) this.markWebhookMidCompleted(pending.opId);
              }
            }
            const isBeyond24 = isScheduleBeyond24Hours(customDuration.targetDate);
            const tzTip =
              senderTz === 'UTC'
                ? `\n\n💡 Tip: Times are in UTC. Reply "tz <your city>" to use your local time.`
                : '';
            const { abortedStale, provisioningDeferred } =
              await this.deliverReminderReplyWithCalendarHandoff({
                senderId,
                savedReelId: targetReel.id,
                targetDate: customDuration.targetDate,
                timeZone: senderTz,
                delivery,
                buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
                  formatReminderSetMessage(
                    targetReel,
                    customDuration.label,
                    customDuration.formattedTarget,
                    false,
                    beyond24,
                    calendarUrl,
                    noticeOverride,
                    tzTip,
                  ),
              });
            if (abortedStale) return;
            if (isBeyond24 && !provisioningDeferred) {
              await this.maybeSendNotificationOptInPrompt(
                senderId,
                targetReel.id,
                senderTz,
                delivery,
              );
            }
            return;
          }
          const effectivePinnedTargetId =
            pinnedTargetId || delivery?.retryState?.pinnedTargetReelId;
          if (effectivePinnedTargetId) {
            // CAS failed on targeted/pinned reel; do not fall through to generic selector
            if (delivery?.opId) this.markWebhookMidCompleted(delivery.opId);
            return;
          }
        }
      }

      let targetReel: SavedReel | null;
      if (delivery && delivery.retryState.pinnedDurationTargetReel !== undefined) {
        // Reuse the exact Reel snapshot resolved on the initial attempt so an internal retry never
        // retargets a newer Reel saved after the first attempt failed.
        targetReel = delivery.retryState.pinnedDurationTargetReel;
      } else {
        const lastConfirmedId = this.lastConfirmedAdditionReelId.get(senderId);
        let resolved: SavedReel | null = null;
        if (lastConfirmedId && this.isRecentReshare(lastConfirmedId)) {
          const candidate = await Repository.getSavedItemById(lastConfirmedId);
          if (
            candidate &&
            candidate.watch_status === 'watch_later' &&
            candidate.instagram_sender_id === senderId
          ) {
            resolved = candidate;
          }
        }

        // Milestone 3: If no attributed recent reshare is active and multiple unattributed posts
        // are awaiting a reminder choice, ask the user via interactive quick-reply pills.
        if (!resolved || isPlaceholderCreator(resolved.creator)) {
          const unattributedAwaiting = await Repository.getUnattributedAwaitingReelsForSender(
            senderId,
            5,
          );
          if (unattributedAwaiting.length >= 2) {
            const targetIso = customDuration.targetDate.toISOString();
            const quickReplies: DirectMessageQuickReply[] = unattributedAwaiting.map(
              (item, idx) => ({
                content_type: 'text',
                title: this.formatDisambiguationPillTitle(item, idx),
                payload: `REEL_PICK:${item.id}:${customDuration.seconds}:${targetIso}`,
              }),
            );
            const promptText = 'Which post would you like to set a reminder for?';
            const hasCustomWrapper =
              this.sendDirectMessage !== MetaInstagramBotService.prototype.sendDirectMessage;
            if (hasCustomWrapper) {
              await this.deliverReply(senderId, promptText, delivery);
            } else {
              const qrResult = await this.sendDirectMessageWithResult(senderId, promptText, {
                quickReplies,
              });
              if (!qrResult.delivered && delivery) {
                delivery.anyDeliveryFailed = true;
                if (qrResult.retryable) {
                  delivery.unsentMessages.push(promptText);
                }
              }
            }
            return;
          }
        }

        if (!resolved) {
          resolved = await Repository.getActiveAwaitingReelForSender(senderId);
        }
        if (!resolved && lastConfirmedId) {
          const candidate = await Repository.getSavedItemById(lastConfirmedId);
          if (
            candidate &&
            candidate.watch_status === 'watch_later' &&
            candidate.instagram_sender_id === senderId
          ) {
            resolved = candidate;
          }
        }
        if (!resolved) {
          resolved = await Repository.getLastReelForInstagramSender(senderId);
        }
        targetReel = resolved ? { ...resolved } : null;
        if (delivery) {
          delivery.retryState.pinnedDurationTargetReel = targetReel;
        }
      }

      if (targetReel) {
        const updatesReshare =
          this.isRecentReshare(targetReel.id) || this.isAwaitingReshareChoice(targetReel);
        if (delivery) delivery.retryState.pinnedDurationUpdatesReshare = updatesReshare;
        const nextDate = customDuration.targetDate.toISOString();
        const applied = await Repository.updateReminderSchedule(
          targetReel.id,
          nextDate,
          customDuration.seconds,
          {
            // Compare schedule & watch-status fields only so metadata-only updates (e.g. archive
            // promotion updating is_saved_on_instagram/updated_at) do not falsely discard durations.
            expectedNextReminderAt: targetReel.next_reminder_at ?? null,
            expectedIntervalSeconds: targetReel.reminder_interval_seconds ?? null,
            expectedAwaitingReminderChoiceUntil: targetReel.awaiting_reminder_choice_until ?? null,
            ...(targetReel.watch_status ? { expectedWatchStatus: targetReel.watch_status } : {}),
          },
        );
        if (!applied) {
          // A newer reminder schedule or watch-status change already updated this Reel before this retry ran.
          return;
        }
        this.recentReshareReelIds.delete(targetReel.id);
        if (delivery) {
          delivery.stateMutated = true;
          delivery.retryState.pinnedDurationTargetReel = targetReel;
          delivery.retryState.expectedNextReminderAt = nextDate;
          delivery.retryState.pinnedDurationUpdatesReshare = true;
        }
        const isBeyond24 = isScheduleBeyond24Hours(customDuration.targetDate);
        const tzTip =
          senderTz === 'UTC'
            ? `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`
            : '';
        const { abortedStale, provisioningDeferred } =
          await this.deliverReminderReplyWithCalendarHandoff({
            senderId,
            savedReelId: targetReel.id,
            targetDate: customDuration.targetDate,
            timeZone: senderTz,
            delivery,
            buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
              formatReminderSetMessage(
                targetReel,
                customDuration.label,
                customDuration.formattedTarget,
                updatesReshare,
                beyond24,
                calendarUrl,
                noticeOverride,
                tzTip,
              ),
          });
        if (abortedStale) return;
        if (isBeyond24 && !provisioningDeferred) {
          await this.maybeSendNotificationOptInPrompt(senderId, targetReel.id, senderTz, delivery);
        }
      } else if (/^(?:reschedule|snooze|update)\b/i.test(text.trim())) {
        const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
        const latestRes = await Repository.getReels({
          ...(isSenderAdmin ? {} : { instagramSenderId: senderId }),
          limit: 1,
          sortBy: 'newest_saved',
        });
        const latestReel = latestRes.reels[0];
        if (!latestReel) {
          await this.deliverReply(
            senderId,
            `ℹ️ You don't have any saved Reels or Posts to reschedule yet. Share one here first!`,
            delivery,
          );
          return;
        }
        const nextDate = customDuration.targetDate.toISOString();
        const applied = await Repository.updateReminderSchedule(
          latestReel.id,
          nextDate,
          customDuration.seconds,
          {
            expectedNextReminderAt: latestReel.next_reminder_at ?? null,
            expectedIntervalSeconds: latestReel.reminder_interval_seconds ?? null,
            expectedAwaitingReminderChoiceUntil: latestReel.awaiting_reminder_choice_until ?? null,
            ...(latestReel.watch_status ? { expectedWatchStatus: latestReel.watch_status } : {}),
          },
        );
        if (!applied) {
          return;
        }
        if (delivery) {
          delivery.stateMutated = true;
          delivery.retryState.pinnedDurationTargetReel = latestReel;
          delivery.retryState.expectedNextReminderAt = nextDate;
          delivery.retryState.pinnedDurationUpdatesReshare = true;
        }
        const isBeyond24 = isScheduleBeyond24Hours(customDuration.targetDate);
        const tzTip =
          senderTz === 'UTC'
            ? `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`
            : '';
        const { abortedStale, provisioningDeferred } =
          await this.deliverReminderReplyWithCalendarHandoff({
            senderId,
            savedReelId: latestReel.id,
            targetDate: customDuration.targetDate,
            timeZone: senderTz,
            delivery,
            buildReply: ({ isBeyond24: beyond24, calendarUrl, noticeOverride }) =>
              formatReminderSetMessage(
                latestReel,
                customDuration.label,
                customDuration.formattedTarget,
                true,
                beyond24,
                calendarUrl,
                noticeOverride,
                tzTip,
              ),
          });
        if (abortedStale) return;
        if (isBeyond24 && !provisioningDeferred) {
          await this.maybeSendNotificationOptInPrompt(senderId, latestReel.id, senderTz, delivery);
        }
      } else {
        this.recordRecentDurationHint(senderId, customDuration);
        if (delivery) delivery.stateMutated = true;
        let reply = `⏰ Got it! Duration set to ${customDuration.label} (${customDuration.formattedTarget}). Share any Reel or Post to track it!`;
        if (isScheduleBeyond24Hours(customDuration.targetDate)) {
          reply += `\n\n${format24HourWindowNotice()}`;
        }
        if (senderTz === 'UTC') {
          reply += `\n\n💡 Tip: Times are in UTC. Reply "tz <your city>" to use your local time.`;
        }
        await this.deliverReply(senderId, reply, delivery);
      }
      return;
    }

    // 2b. Ambiguous numeric date clarification (e.g. "12/01/2027")
    const ambiguousDate = isAmbiguousNumericDate(text);
    if (ambiguousDate) {
      const pendingTargeted = this.pendingTargetedDateClarifications.get(senderId);
      if (pendingTargeted && pendingTargeted.expiresAt > Date.now()) {
        this.setPendingTargetedDateClarification(senderId, pendingTargeted.targetCreator);
      } else {
        this.pendingTargetedDateClarifications.delete(senderId);
      }
      await this.deliverReply(
        senderId,
        `Could not tell whether "${ambiguousDate}" is day/month or month/day. Please reply with "YYYY-MM-DD" or e.g. "Jan 12, 2027".`,
        delivery,
      );
      return;
    }

    this.pendingTargetedDateClarifications.delete(senderId);

    // 3. Creator reels & posts search (e.g. "@_docthor_", "reels by @_docthor_", "posts by @the_political_compass")
    const creatorQuery = extractCreatorQueryWithFilter(text);
    if (creatorQuery) {
      const isSenderAdmin = Boolean(this.adminUserId && senderId === this.adminUserId);
      const { creator, reels, totalReelsCount, totalPostsCount } =
        await Repository.getReelsByCreatorUsername(creatorQuery.username, {
          mediaType: creatorQuery.mediaFilter,
          instagramSenderId: isSenderAdmin ? undefined : senderId,
        });
      const cleanHandle = creatorQuery.username.replace(/^@/, '').trim();
      const resolvedUsername = creator?.username || cleanHandle;

      const reelItems = reels.filter(
        (r) => classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }) === 'reel',
      );
      const postItems = reels.filter(
        (r) => classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }) === 'post',
      );

      const isMixed =
        creatorQuery.mediaFilter === 'all' && totalReelsCount > 0 && totalPostsCount > 0;
      const reelsToSend = isMixed
        ? reelItems.slice(0, 3)
        : creatorQuery.mediaFilter === 'post'
          ? []
          : reelItems.slice(0, 5);
      const postsToSend = isMixed
        ? postItems.slice(0, 3)
        : creatorQuery.mediaFilter === 'reel'
          ? []
          : postItems.slice(0, 5);

      const searchCopy = formatCreatorSearchMessages({
        username: resolvedUsername,
        displayName: creator?.display_name,
        totalReelsCount,
        totalPostsCount,
        shownReelsCount: reelsToSend.length,
        shownPostsCount: postsToSend.length,
        mediaFilter: creatorQuery.mediaFilter,
      });

      if (!creator || (reelsToSend.length === 0 && postsToSend.length === 0)) {
        await this.deliverReply(senderId, searchCopy.notFound, delivery);
        return;
      }

      // Build ordered sequence so if a partial batch fails mid-way, only unsent trailing messages are queued
      const plannedMessages: string[] = [searchCopy.header];
      if (reelsToSend.length > 0) {
        if (searchCopy.reelsSectionHeader) plannedMessages.push(searchCopy.reelsSectionHeader);
        for (const r of reelsToSend) {
          plannedMessages.push(formatCanonicalInstagramUrl(r.shortcode, r.media_type, r.reel_url));
        }
      }
      if (postsToSend.length > 0) {
        if (searchCopy.postsSectionHeader) plannedMessages.push(searchCopy.postsSectionHeader);
        for (const r of postsToSend) {
          plannedMessages.push(formatCanonicalInstagramUrl(r.shortcode, r.media_type, r.reel_url));
        }
      }
      if (searchCopy.footer) {
        plannedMessages.push(searchCopy.footer);
      }

      for (let i = 0; i < plannedMessages.length; i++) {
        if (i > 0) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
        const sent = await this.sendDirectMessage(senderId, plannedMessages[i]);
        if (!sent) {
          console.warn(`[MetaIG] Failed to send creator query message #${i + 1} to ${senderId}`);
          if (delivery) {
            delivery.anyDeliveryFailed = true;
            if (i > 0) {
              // Header/earlier items already reached the user; queue only unsent remainder on retry
              delivery.stateMutated = true;
              delivery.unsentMessages.push(...plannedMessages.slice(i));
            }
          }
          return;
        }
      }
      return;
    }

    // Default fallback: if the sender is an existing active user, give a concise unrecognized command notice.
    // If they are brand new, introduce the bot with the full instructions.
    const isExistingUser = await Repository.hasSenderActivity(senderId);
    if (isExistingUser) {
      await this.deliverReply(
        senderId,
        `ℹ️ I didn't recognize that command. Reply "help" to see available commands, or share a Reel or Post anytime!`,
        delivery,
      );
    } else {
      await this.deliverReply(senderId, formatBotGreetingMessage(), delivery);
    }
  }
}
