import type {
  Creator,
  SavedReel,
  SavedMediaType,
  SavedCollectionSource,
  ReelQueryFilters,
  LibraryStats,
  WatchStatus,
  DateFilterPreset,
  BatchReelsResult,
  ReminderDeliveryStatus,
  WebhookEventRecord,
  WebhookEventStatus,
  SenderNotificationToken,
  CalendarExportToken,
  NotificationTokenType,
  NotificationTokenStatus,
} from '../types.ts';
import { classifySavedMediaType } from '../utils/mediaType.ts';
import { isPlaceholderCreator } from '../utils/reelMessages.ts';
import {
  redactCalendarExportUrlsInMessages,
  parseScheduleRevision,
  nextScheduleRevisionString,
} from '../utils/calendarExport.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolveTimeZone } from '../utils/timezone.ts';
import { isAuthorizedStagingTestSender, isStagingEnvironment } from '../config.ts';
import { notifyReminderScheduleChanged } from '../utils/workerContext.ts';
import type { NextScheduledReminderInfo } from '../services/senderReminderScheduler.ts';
import { getSupabase, isSupabaseConfigured } from './client.ts';
import {
  revokeTokensForSender,
  revokeTokensForSenderDurable,
  clearOtpsForSender,
  clearMagicAndPinForSender,
  clearTokenRevocationsForTesting,
} from '../services/vaultAuthService.ts';

/**
 * Error thrown when a different Instagram sender attempts to schedule or overwrite
 * an active Watch Later reminder already owned by another sender on the same item.
 */
export class SenderReminderConflictError extends Error {
  readonly shortcode: string;

  /**
   * Creates a conflict error identifying the shortcode whose active reminder is owned by another sender.
   */
  constructor(shortcode: string) {
    super(`Watch Later reminder already active for another sender on ${shortcode}`);
    this.name = 'SenderReminderConflictError';
    this.shortcode = shortcode;
  }
}

/**
 * Error thrown when a reel write is attempted for a sender whose account data was recently deleted,
 * preventing race-condition re-creation from in-flight webhook requests.
 */
export class SenderDeletionBarrierError extends Error {
  readonly senderId: string;

  constructor(senderId: string) {
    super(`Cannot save reel for sender ${senderId} during active deletion barrier window`);
    this.name = 'SenderDeletionBarrierError';
    this.senderId = senderId;
  }
}

function isCreatorForeignKeyViolation(
  err: { code?: string; message?: string; details?: string } | null | undefined,
): boolean {
  return Boolean(
    err &&
    err.code === '23503' &&
    (err.message?.includes('saved_reels_creator_id_fkey') ||
      err.message?.includes('creator_id') ||
      err.details?.includes('creator_id') ||
      err.details?.includes('creators')),
  );
}

/**
 * Error thrown when an archive import exceeds its bounded execution deadline so the single
 * import execution slot cannot be held indefinitely by a stalled upstream database call.
 */
export class ArchiveImportTimeoutError extends Error {
  constructor(message = 'Archive import exceeded execution deadline') {
    super(message);
    this.name = 'ArchiveImportTimeoutError';
  }
}

function assertImportNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof ArchiveImportTimeoutError
      ? signal.reason
      : new ArchiveImportTimeoutError();
  }
}

function applyAbortSignal<T>(query: T, signal?: AbortSignal): T {
  if (signal && query && typeof (query as any).abortSignal === 'function') {
    return (query as any).abortSignal(signal);
  }
  return query;
}

/**
 * Escapes and quotes a literal string value for inclusion inside a PostgREST filter expression.
 */
function quotePostgrestLiteral(value: string): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Returns true when an incoming write would clobber another owner's saved reel:
 * - An unattributed (admin/legacy) write targeting a sender-owned row always conflicts.
 * - An incoming Instagram sender targeting an active `watch_later` reminder owned by a
 *   different sender (or unattributed admin/UI queue) conflicts.
 */
function isConflictingActiveSenderReminder(
  existing: Pick<SavedReel, 'watch_status' | 'instagram_sender_id'>,
  incomingSenderId?: string | null,
): boolean {
  const incoming = String(incomingSenderId || '').trim();
  const owner = String(existing.instagram_sender_id || '').trim();
  if (!incoming) {
    return Boolean(owner);
  }
  if (existing.watch_status !== 'watch_later') return false;
  return owner !== incoming;
}

/**
 * Resolves the authoritative save timestamp for sorting and date filtering (`saved_at` with `first_detected_at` fallback).
 */
export function resolveEffectiveSavedAt(reel: {
  saved_at?: string | null;
  first_detected_at?: string | null;
  taken_at?: string | null;
}): string {
  return reel.saved_at || reel.first_detected_at || reel.taken_at || '';
}

/**
 * Determines whether an archive-import `saved_at` timestamp should backfill an existing record
 * that lacks `saved_at` or has a later fallback DM-ingestion timestamp.
 */
export function shouldBackfillSavedAt(
  existing: { instagram_media_id?: string | null; saved_at?: string | null },
  incomingSavedAt?: string | null,
): boolean {
  if (!incomingSavedAt) return false;
  const incomingMs = Date.parse(incomingSavedAt);
  if (!Number.isFinite(incomingMs)) return false;
  if (!existing.saved_at) return true;

  const isDmIngested =
    Boolean(existing.instagram_media_id?.startsWith('dm_')) ||
    Boolean(existing.instagram_media_id?.startsWith('shortcode_')) ||
    Boolean(existing.instagram_media_id?.startsWith('id_'));
  if (!isDmIngested) return false;

  const existingMs = Date.parse(existing.saved_at);
  return !Number.isFinite(existingMs) || incomingMs < existingMs;
}

// In-Memory store for offline/demo/development fallback
export interface WebhookOperationCheckpointRecord {
  op_id: string;
  sender_id: string;
  state_mutated: boolean;
  mutation_committed_at?: string | null;
  pending_replies?: {
    recipientId: string;
    messages: string[];
    otpCode?: string;
    targetReelId?: string;
    expectedAwaitingUntil?: string | null;
    isStatusReply?: boolean;
    expectedNextReminderAt?: string | null;
    calendarExportRef?: {
      savedReelId: string;
      senderId: string;
      targetIso: string;
      timeZone: string;
    } | null;
  } | null;
  reply_expires_at?: string | null;
  created_at: string;
  updated_at: string;
}

class InMemoryStore {
  creators: Map<string, Creator> = new Map();
  deletedCreatorIds: Set<string> = new Set();
  reels: Map<string, SavedReel> = new Map();
  latestAdditionReelIdBySender: Map<string, string> = new Map();
  webhookEvents: Map<string, WebhookEventRecord & { seq?: number }> = new Map();
  webhookOperationCheckpoints: Map<string, WebhookOperationCheckpointRecord> = new Map();
  senderDeletionTombstones: Map<string, { deleted_at: string; generation: number }> = new Map();
  notificationTokens: Map<string, SenderNotificationToken> = new Map();
  calendarExportTokens: Map<string, CalendarExportToken> = new Map();
  webhookEventSeq = 0;

  async upsertCreator(data: {
    instagram_user_id: string;
    username: string;
    display_name?: string | null;
    profile_picture_url?: string | null;
  }): Promise<Creator> {
    let existing: Creator | undefined;
    for (const c of this.creators.values()) {
      if (c.instagram_user_id === data.instagram_user_id) {
        existing = c;
        break;
      }
    }

    const now = new Date().toISOString();
    if (existing) {
      existing.username = data.username;
      existing.display_name = data.display_name ?? existing.display_name;
      existing.profile_picture_url = data.profile_picture_url ?? existing.profile_picture_url;
      existing.updated_at = now;
      return existing;
    }

    const newCreator: Creator = {
      id: `creator_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      instagram_user_id: data.instagram_user_id,
      username: data.username,
      display_name: data.display_name,
      profile_picture_url: data.profile_picture_url,
      created_at: now,
      updated_at: now,
    };
    this.creators.set(newCreator.id, newCreator);
    return newCreator;
  }

  /**
   * Inserts or updates a saved reel/post in the in-memory store, preserving existing `saved_at` when appropriate.
   */
  async upsertSavedReel(
    data: {
      instagram_media_id: string;
      shortcode: string;
      reel_url: string;
      media_type?: SavedMediaType;
      creator_id: string;
      caption?: string | null;
      thumbnail_url?: string | null;
      taken_at: string;
      saved_at?: string | null;
      first_detected_at: string;
      save_order_rank: number;
      watch_status?: WatchStatus;
      duration_seconds?: number | null;
      reminder_interval_hours?: number | null;
      reminder_interval_seconds?: number | null;
      next_reminder_at?: string | null;
      is_saved_on_instagram?: boolean;
      instagram_sender_id?: string | null;
      awaiting_reminder_choice_until?: string | null;
      is_staging_test?: boolean;
    },
    options?: {
      ignoreDuplicates?: boolean;
      skipReturn?: boolean;
      preserveExistingSchedule?: boolean;
      resolveCreator?: () => Promise<string>;
      onInsertResult?: (inserted: boolean) => void;
    },
  ): Promise<SavedReel | null> {
    const hasCreatorId = (creatorId: string): boolean => {
      if (!creatorId) return false;
      if (this.creators.has(creatorId)) return true;
      for (const c of this.creators.values()) {
        if (c.id === creatorId) return true;
      }
      return false;
    };

    const MAX_CREATOR_FK_RETRIES = 3;
    let currentCreatorId = data.creator_id;
    const ensureValidCreatorId = async (_requireNonEmpty: boolean): Promise<void> => {
      if (!currentCreatorId) return;
      const shouldEnforce =
        Boolean(options?.resolveCreator) || this.deletedCreatorIds.has(currentCreatorId);
      if (!shouldEnforce) return;
      for (let attempt = 0; attempt <= MAX_CREATOR_FK_RETRIES; attempt++) {
        if (hasCreatorId(currentCreatorId)) return;
        if (!options?.resolveCreator || attempt >= MAX_CREATOR_FK_RETRIES) {
          throw new Error(
            `insert or update on table "saved_reels" violates foreign key constraint "saved_reels_creator_id_fkey"`,
          );
        }
        currentCreatorId = await options.resolveCreator();
      }
    };
    let existing: SavedReel | undefined;
    for (const r of this.reels.values()) {
      if (r.instagram_media_id === data.instagram_media_id) {
        existing = r;
        break;
      }
    }
    if (!existing) {
      const incomingSender = data.instagram_sender_id
        ? String(data.instagram_sender_id).trim() || null
        : null;
      for (const r of this.reels.values()) {
        const rowSender = r.instagram_sender_id
          ? String(r.instagram_sender_id).trim() || null
          : null;
        if (r.shortcode === data.shortcode && rowSender === incomingSender) {
          existing = r;
          break;
        }
      }
    }

    const now = new Date().toISOString();

    if (existing) {
      if (options?.ignoreDuplicates) {
        options.onInsertResult?.(false);
        return options.skipReturn ? null : existing;
      }
      if (isConflictingActiveSenderReminder(existing, data.instagram_sender_id)) {
        throw new SenderReminderConflictError(data.shortcode);
      }
      await ensureValidCreatorId(false);
      if (data.reel_url) existing.reel_url = data.reel_url;
      existing.media_type = classifySavedMediaType({
        mediaType: data.media_type ?? existing.media_type,
        reelUrl: data.reel_url || existing.reel_url,
      });
      existing.creator_id = currentCreatorId || existing.creator_id;
      existing.caption = data.caption ?? existing.caption;
      existing.thumbnail_url = data.thumbnail_url ?? existing.thumbnail_url;
      existing.save_order_rank = data.save_order_rank;
      const shouldPreserveSchedule = Boolean(
        options?.preserveExistingSchedule && existing.watch_status === 'watch_later',
      );
      if (data.watch_status) existing.watch_status = data.watch_status;
      if (!shouldPreserveSchedule) {
        if (data.next_reminder_at !== undefined) {
          existing.next_reminder_at = data.next_reminder_at;
          existing.reminder_delivery_status = data.next_reminder_at ? 'scheduled' : 'idle';
          existing.reminder_claim_token = null;
          existing.reminder_claimed_at = null;
          existing.reminder_claim_expires_at = null;
          existing.reminder_attempt_count = 0;
          existing.reminder_last_error_category = null;
          existing.reminder_last_error = null;
          existing.schedule_revision = nextScheduleRevisionString(existing.schedule_revision);
        }
        if (data.awaiting_reminder_choice_until !== undefined)
          existing.awaiting_reminder_choice_until = data.awaiting_reminder_choice_until;
        if (data.reminder_interval_hours !== undefined && data.reminder_interval_hours !== null) {
          existing.reminder_interval_hours = data.reminder_interval_hours;
        }
        if (
          data.reminder_interval_seconds !== undefined &&
          data.reminder_interval_seconds !== null
        ) {
          existing.reminder_interval_seconds = data.reminder_interval_seconds;
          existing.reminder_interval_hours = Math.round(data.reminder_interval_seconds / 3600);
        }
      }
      if (data.saved_at !== undefined && data.saved_at !== null) {
        if (existing.saved_at == null || shouldBackfillSavedAt(existing, data.saved_at)) {
          existing.saved_at = data.saved_at;
        }
      }
      if (data.first_detected_at) {
        existing.first_detected_at = existing.first_detected_at || data.first_detected_at;
      }
      // Monotonic source ownership: never demote Instagram-saved -> Bot-sent on stale bot writes
      if (data.is_saved_on_instagram === true) {
        existing.is_saved_on_instagram = true;
      }
      existing.effective_saved_at = resolveEffectiveSavedAt(existing);
      if (data.instagram_sender_id !== undefined)
        existing.instagram_sender_id = data.instagram_sender_id;
      existing.updated_at = now;
      if (existing.watch_status === 'watch_later') {
        if (existing.instagram_sender_id) {
          this.latestAdditionReelIdBySender.set(
            String(existing.instagram_sender_id).trim(),
            existing.id,
          );
        } else {
          this.latestAdditionReelIdBySender.set('__unattributed__', existing.id);
        }
      }
      options?.onInsertResult?.(false);
      return options?.skipReturn
        ? null
        : { ...existing, creator: this.creators.get(existing.creator_id) };
    }

    await ensureValidCreatorId(true);
    // Re-check duplicates after async creator validation to preserve single-row-per-media-id parity
    let postResolveExisting: SavedReel | undefined;
    for (const r of this.reels.values()) {
      if (r.instagram_media_id === data.instagram_media_id) {
        postResolveExisting = r;
        break;
      }
    }
    if (!postResolveExisting) {
      const incomingSender = data.instagram_sender_id
        ? String(data.instagram_sender_id).trim() || null
        : null;
      for (const r of this.reels.values()) {
        const rowSender = r.instagram_sender_id
          ? String(r.instagram_sender_id).trim() || null
          : null;
        if (r.shortcode === data.shortcode && rowSender === incomingSender) {
          postResolveExisting = r;
          break;
        }
      }
    }
    if (postResolveExisting) {
      if (options?.ignoreDuplicates) {
        options.onInsertResult?.(false);
        return options.skipReturn ? null : postResolveExisting;
      }
      if (isConflictingActiveSenderReminder(postResolveExisting, data.instagram_sender_id)) {
        throw new SenderReminderConflictError(data.shortcode);
      }
      postResolveExisting.creator_id = currentCreatorId || postResolveExisting.creator_id;
      postResolveExisting.updated_at = new Date().toISOString();
      options?.onInsertResult?.(false);
      return options?.skipReturn
        ? null
        : { ...postResolveExisting, creator: this.creators.get(postResolveExisting.creator_id) };
    }

    const resolvedMediaType = classifySavedMediaType({
      mediaType: data.media_type,
      reelUrl: data.reel_url,
    });

    const newReel: SavedReel = {
      id: `reel_${Date.now()}_${randomBytes(4).toString('hex')}`,
      instagram_media_id: data.instagram_media_id,
      shortcode: data.shortcode,
      reel_url: data.reel_url,
      media_type: resolvedMediaType,
      creator_id: currentCreatorId,
      caption: data.caption,
      thumbnail_url: data.thumbnail_url,
      taken_at: data.taken_at,
      saved_at: data.saved_at,
      first_detected_at: data.first_detected_at,
      effective_saved_at: resolveEffectiveSavedAt(data),
      save_order_rank: data.save_order_rank,
      watch_status: data.watch_status || 'unwatched',
      duration_seconds: data.duration_seconds,
      reminder_interval_hours: data.reminder_interval_seconds
        ? Math.round(data.reminder_interval_seconds / 3600)
        : (data.reminder_interval_hours ?? 10),
      reminder_interval_seconds: data.reminder_interval_seconds ?? undefined,
      reminders_sent_count: 0,
      next_reminder_at: data.next_reminder_at,
      awaiting_reminder_choice_until: data.awaiting_reminder_choice_until,
      is_saved_on_instagram: data.is_saved_on_instagram ?? true,
      instagram_sender_id: data.instagram_sender_id,
      is_staging_test: data.is_staging_test ?? false,
      is_unavailable: false,
      created_at: now,
      updated_at: now,
      creator: this.creators.get(currentCreatorId),
    };

    this.reels.set(newReel.id, newReel);
    if (newReel.watch_status === 'watch_later') {
      if (newReel.instagram_sender_id) {
        this.latestAdditionReelIdBySender.set(
          String(newReel.instagram_sender_id).trim(),
          newReel.id,
        );
      } else {
        this.latestAdditionReelIdBySender.set('__unattributed__', newReel.id);
      }
    }
    options?.onInsertResult?.(true);
    return options?.skipReturn ? null : newReel;
  }

  async upsertCreatorsBatch(
    creators: Array<{
      instagram_user_id: string;
      username: string;
      display_name?: string | null;
      profile_picture_url?: string | null;
    }>,
    options?: { preserveExisting?: boolean },
  ): Promise<Map<string, Creator>> {
    const result = new Map<string, Creator>();
    for (const c of creators) {
      if (options?.preserveExisting) {
        let existing: Creator | undefined;
        for (const existingCreator of this.creators.values()) {
          if (existingCreator.instagram_user_id === c.instagram_user_id) {
            existing = existingCreator;
            break;
          }
        }
        if (existing) {
          result.set(c.username, existing);
          continue;
        }
      }
      const creator = await this.upsertCreator(c);
      result.set(creator.username, creator);
    }
    return result;
  }

  /**
   * Batch-upserts saved items into the in-memory store with duplicate-skipping,
   * bot-to-IG promotion, and missing `saved_at` backfill.
   */
  async upsertSavedReelsBatch(
    reels: Array<{
      instagram_media_id: string;
      shortcode: string;
      reel_url: string;
      media_type?: SavedMediaType;
      creator_id: string;
      caption?: string | null;
      thumbnail_url?: string | null;
      taken_at: string;
      saved_at?: string | null;
      first_detected_at: string;
      save_order_rank: number;
      watch_status?: WatchStatus;
      duration_seconds?: number | null;
      reminder_interval_hours?: number | null;
      reminder_interval_seconds?: number | null;
      next_reminder_at?: string | null;
      awaiting_reminder_choice_until?: string | null;
      is_saved_on_instagram?: boolean;
      instagram_sender_id?: string | null;
    }>,
    options?: {
      ignoreDuplicates?: boolean;
      backfillMissingSavedAt?: boolean;
      signal?: AbortSignal;
      resolveMissingCreators?: (missingCreatorIds: string[]) => Promise<Map<string, string>>;
      onBeforeMemoryWriteForTesting?: (signal?: AbortSignal) => Promise<void>;
    },
  ): Promise<BatchReelsResult> {
    let newlyImported = 0;
    let alreadyPresent = 0;
    let savedAtBackfilled = 0;
    let promotedToSaved = 0;
    let failedCount = 0;
    const failedShortcodes: string[] = [];

    for (const r of reels) {
      try {
        assertImportNotAborted(options?.signal);
        if (options?.onBeforeMemoryWriteForTesting) {
          await options.onBeforeMemoryWriteForTesting(options.signal);
          assertImportNotAborted(options?.signal);
        }
        let existing: SavedReel | undefined;
        const incomingSender = r.instagram_sender_id
          ? String(r.instagram_sender_id).trim() || null
          : null;
        if (incomingSender && Repository.isSenderInRecentDeletion(incomingSender)) {
          throw new SenderDeletionBarrierError(incomingSender);
        }
        for (const existingReel of this.reels.values()) {
          const rowSender = existingReel.instagram_sender_id
            ? String(existingReel.instagram_sender_id).trim() || null
            : null;
          if (
            existingReel.instagram_media_id === r.instagram_media_id &&
            rowSender === incomingSender
          ) {
            existing = existingReel;
            break;
          }
        }
        if (!existing) {
          for (const existingReel of this.reels.values()) {
            const rowSender = existingReel.instagram_sender_id
              ? String(existingReel.instagram_sender_id).trim() || null
              : null;
            if (existingReel.shortcode === r.shortcode && rowSender === incomingSender) {
              existing = existingReel;
              break;
            }
          }
        }

        if (existing && options?.ignoreDuplicates) {
          alreadyPresent++;
          const shouldPromote =
            r.is_saved_on_instagram !== false && existing.is_saved_on_instagram === false;
          const shouldBackfill = Boolean(
            options.backfillMissingSavedAt &&
            r.saved_at &&
            shouldBackfillSavedAt(existing, r.saved_at),
          );
          if (shouldPromote || shouldBackfill) {
            if (shouldPromote) {
              existing.is_saved_on_instagram = true;
              promotedToSaved++;
            }
            if (shouldBackfill) {
              existing.saved_at = r.saved_at;
              existing.effective_saved_at = resolveEffectiveSavedAt(existing);
              existing.save_order_rank = r.save_order_rank;
              savedAtBackfilled++;
            }
            existing.updated_at = new Date().toISOString();
          }
          continue;
        }

        if (options?.ignoreDuplicates) {
          // Detect incompatible-owner media ID collision (matches Supabase owner-scoped reconciliation)
          let foreignOwnerCollision = false;
          for (const existingReel of this.reels.values()) {
            const rowSender = existingReel.instagram_sender_id
              ? String(existingReel.instagram_sender_id).trim() || null
              : null;
            if (
              existingReel.instagram_media_id === r.instagram_media_id &&
              rowSender !== incomingSender
            ) {
              foreignOwnerCollision = true;
              break;
            }
          }
          if (foreignOwnerCollision) {
            failedCount++;
            failedShortcodes.push(r.shortcode);
            continue;
          }
        }

        let itemInserted = false;
        await this.upsertSavedReel(r, {
          ignoreDuplicates: options?.ignoreDuplicates,
          skipReturn: true,
          resolveCreator: options?.resolveMissingCreators
            ? async () => {
                const remapped = await options.resolveMissingCreators!([r.creator_id]);
                const nextId = remapped.get(r.creator_id) || r.creator_id;
                r.creator_id = nextId;
                return nextId;
              }
            : undefined,
          onInsertResult: (inserted) => {
            itemInserted = inserted;
          },
        });
        if (itemInserted || !options?.ignoreDuplicates) {
          newlyImported++;
        } else {
          failedCount++;
          failedShortcodes.push(r.shortcode);
        }
      } catch (err: any) {
        if (err instanceof SenderDeletionBarrierError || err instanceof ArchiveImportTimeoutError) {
          throw err;
        }
        failedCount++;
        failedShortcodes.push(r.shortcode);
      }
    }

    return {
      newlyImported,
      alreadyPresent,
      savedAtBackfilled,
      promotedToSaved,
      failedCount,
      failedShortcodes,
    };
  }

  /**
   * Filters and sorts in-memory saved reels across collection source, media type, creator handles, captions, and shortcodes.
   */
  async getReels(filters: ReelQueryFilters) {
    let list = Array.from(this.reels.values()).map((r) => ({
      ...r,
      media_type: classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }),
      creator: this.creators.get(r.creator_id),
    }));

    // Filter by Instagram Sender ID (for non-admin scoped vaults)
    if (filters.instagramSenderId && filters.instagramSenderId !== 'admin') {
      list = list.filter((r) => r.instagram_sender_id === filters.instagramSenderId);
    }

    // Filter by Creator
    if (filters.creatorId) {
      list = list.filter((r) => r.creator_id === filters.creatorId);
    }

    // Filter by Collection Source (Instagram Saved vs Bot-Sent)
    if (filters.source === 'instagram') {
      list = list.filter((r) => r.is_saved_on_instagram !== false);
    } else if (filters.source === 'bot') {
      list = list.filter((r) => r.is_saved_on_instagram === false);
    }

    // Filter by Watch Status
    if (filters.watchStatus && filters.watchStatus !== 'all') {
      list = list.filter((r) => r.watch_status === filters.watchStatus);
    }

    // Filter by Media Type (Reel vs Post)
    if (filters.mediaType && filters.mediaType !== 'all') {
      list = list.filter((r) => r.media_type === filters.mediaType);
    }

    // Filter by Date Preset or Range (uses effective save timestamp)
    const { startDate, endDate } = resolveDateRange(
      filters.datePreset,
      filters.startDate,
      filters.endDate,
    );
    if (startDate) {
      const startMs = parseTimestampMs(startDate);
      list = list.filter((r) => parseTimestampMs(resolveEffectiveSavedAt(r)) >= startMs);
    }
    if (endDate) {
      const endMs = parseTimestampMs(endDate);
      list = list.filter((r) => parseTimestampMs(resolveEffectiveSavedAt(r)) <= endMs);
    }

    // Search query (captions, creator handles, creator display names, and shortcodes)
    if (filters.search?.trim()) {
      const q = filters.search.toLowerCase().trim();
      const handleQ = q.replace(/^@+/, '');
      list = list.filter((r) => {
        const captionMatch = r.caption?.toLowerCase().includes(q) ?? false;
        const shortcodeMatch = r.shortcode?.toLowerCase().includes(q) ?? false;
        const usernameMatch = r.creator?.username.toLowerCase().includes(handleQ) ?? false;
        const nameMatch =
          (r.creator?.display_name?.toLowerCase().includes(q) ||
            (handleQ !== q &&
              Boolean(handleQ) &&
              r.creator?.display_name?.toLowerCase().includes(handleQ))) ??
          false;
        return captionMatch || shortcodeMatch || usernameMatch || nameMatch;
      });
    }

    // Sorting with deterministic tie-breakers
    const sort = filters.sortBy || 'newest_saved';
    list.sort((a, b) => {
      if (sort === 'newest_saved') {
        const savedDiff =
          parseTimestampMs(resolveEffectiveSavedAt(b)) -
          parseTimestampMs(resolveEffectiveSavedAt(a));
        if (savedDiff !== 0) return savedDiff;
        const rankDiff = (a.save_order_rank || 0) - (b.save_order_rank || 0);
        if (rankDiff !== 0) return rankDiff;
      } else if (sort === 'oldest_saved') {
        const savedDiff =
          parseTimestampMs(resolveEffectiveSavedAt(a)) -
          parseTimestampMs(resolveEffectiveSavedAt(b));
        if (savedDiff !== 0) return savedDiff;
        const rankDiff = (b.save_order_rank || 0) - (a.save_order_rank || 0);
        if (rankDiff !== 0) return rankDiff;
      } else if (sort === 'newest_published') {
        const pubDiff = parseTimestampMs(b.taken_at) - parseTimestampMs(a.taken_at);
        if (pubDiff !== 0) return pubDiff;
        const savedDiff =
          parseTimestampMs(resolveEffectiveSavedAt(b)) -
          parseTimestampMs(resolveEffectiveSavedAt(a));
        if (savedDiff !== 0) return savedDiff;
      } else if (sort === 'oldest_published') {
        const pubDiff = parseTimestampMs(a.taken_at) - parseTimestampMs(b.taken_at);
        if (pubDiff !== 0) return pubDiff;
        const savedDiff =
          parseTimestampMs(resolveEffectiveSavedAt(b)) -
          parseTimestampMs(resolveEffectiveSavedAt(a));
        if (savedDiff !== 0) return savedDiff;
      }
      const detectedDiff =
        parseTimestampMs(b.first_detected_at) - parseTimestampMs(a.first_detected_at);
      if (detectedDiff !== 0) return detectedDiff;
      return String(a.id).localeCompare(String(b.id));
    });

    const total = list.length;
    const page = Math.max(1, filters.page || 1);
    const limit = Math.max(1, Math.min(100, filters.limit || 24));
    const offset = (page - 1) * limit;
    const paged = list.slice(offset, offset + limit);

    return { reels: paged, total, page, limit };
  }

  async getCreators(senderId?: string): Promise<Creator[]> {
    const trimmedSender = String(senderId || '').trim();
    const activeReels =
      trimmedSender && trimmedSender !== 'admin'
        ? Array.from(this.reels.values()).filter((r) => r.instagram_sender_id === trimmedSender)
        : Array.from(this.reels.values());

    const counts = new Map<string, number>();
    for (const r of activeReels) {
      counts.set(r.creator_id, (counts.get(r.creator_id) || 0) + 1);
    }

    const list = Array.from(this.creators.values())
      .filter((c) => counts.has(c.id))
      .map((c) => ({
        ...c,
        saved_count: counts.get(c.id) || 0,
      }));

    list.sort(
      (a, b) => (b.saved_count || 0) - (a.saved_count || 0) || a.username.localeCompare(b.username),
    );
    return list;
  }

  /**
   * Computes library totals, weekly/monthly save counts via `effective_saved_at`, and top creators from memory.
   */
  async getStats(senderId?: string): Promise<LibraryStats> {
    const trimmedSender = String(senderId || '').trim();
    const allReels =
      trimmedSender && trimmedSender !== 'admin'
        ? Array.from(this.reels.values()).filter((r) => r.instagram_sender_id === trimmedSender)
        : Array.from(this.reels.values());

    const now = Date.now();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;

    let reelsCount = 0;
    let postsCount = 0;
    let savedOnInstagramCount = 0;
    let botSentCount = 0;
    let savedThisWeek = 0;
    let savedThisMonth = 0;
    let unwatchedCount = 0;
    let watchedCount = 0;
    let watchLaterCount = 0;

    for (const r of allReels) {
      if (r.is_saved_on_instagram === false) {
        botSentCount++;
      } else {
        savedOnInstagramCount++;
      }

      if (classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }) === 'post') {
        postsCount++;
      } else {
        reelsCount++;
      }

      const effectiveSavedMs = parseTimestampMs(resolveEffectiveSavedAt(r));
      if (effectiveSavedMs >= sevenDaysAgo) savedThisWeek++;
      if (effectiveSavedMs >= thirtyDaysAgo) savedThisMonth++;

      if (r.watch_status === 'unwatched') unwatchedCount++;
      else if (r.watch_status === 'watched') watchedCount++;
      else if (r.watch_status === 'watch_later') watchLaterCount++;
    }

    const creators = await this.getCreators(senderId);
    const topCreators = creators.slice(0, 5).map((c) => ({
      id: c.id,
      username: c.username,
      display_name: c.display_name,
      profile_picture_url: c.profile_picture_url,
      count: c.saved_count || 0,
    }));

    return {
      totalReels: allReels.length,
      savedOnInstagramCount,
      botSentCount,
      reelsCount,
      postsCount,
      totalCreators: creators.length,
      savedThisWeek,
      savedThisMonth,
      unwatchedCount,
      watchedCount,
      watchLaterCount,
      topCreators,
    };
  }

  async updateWatchStatus(
    id: string,
    status: WatchStatus,
    senderId?: string,
  ): Promise<SavedReel | null> {
    const reel = this.reels.get(id);
    if (!reel || Boolean(reel.is_staging_test) !== isStagingEnvironment()) return null;
    const trimmedSender = String(senderId || '').trim();
    if (trimmedSender && trimmedSender !== 'admin' && reel.instagram_sender_id !== trimmedSender) {
      return null;
    }
    reel.watch_status = status;
    if (status !== 'watch_later') {
      reel.next_reminder_at = null;
      reel.awaiting_reminder_choice_until = null;
      reel.reminder_delivery_status = 'idle';
      reel.reminder_claim_token = null;
      reel.reminder_claimed_at = null;
      reel.reminder_claim_expires_at = null;
    }
    reel.updated_at = new Date().toISOString();
    return { ...reel, creator: this.creators.get(reel.creator_id) };
  }

  async updateEncryptedNoteForReel(
    id: string,
    encryptedNote: string | null,
    senderId?: string,
  ): Promise<SavedReel | null> {
    const reel = this.reels.get(id);
    if (!reel || Boolean(reel.is_staging_test) !== isStagingEnvironment()) return null;
    const trimmedSender = String(senderId || '').trim();
    if (trimmedSender && trimmedSender !== 'admin' && reel.instagram_sender_id !== trimmedSender) {
      return null;
    }
    reel.encrypted_note = encryptedNote;
    reel.updated_at = new Date().toISOString();
    return { ...reel, creator: this.creators.get(reel.creator_id) };
  }
}

export interface MarkWatchedResult {
  updatedReels: SavedReel[];
  remainingCount: number;
  remainingReels?: SavedReel[];
}

export interface LegacyReelUrlCandidate {
  id: string;
  shortcode: string;
  reel_url: string;
  media_type: SavedMediaType;
}

function parseTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Orders active Watch Later reels so the most recently reminded or updated reel always comes first,
 * preventing older queued reels from being selected or reported ahead of a just-reminded reel.
 */
export function sortWatchLaterReelsMostRecentFirst(reels: SavedReel[]): SavedReel[] {
  return [...reels].sort((a, b) => {
    const bInteraction = Math.max(
      parseTimestampMs(b.last_reminded_at),
      parseTimestampMs(b.updated_at),
    );
    const aInteraction = Math.max(
      parseTimestampMs(a.last_reminded_at),
      parseTimestampMs(a.updated_at),
    );
    if (bInteraction !== aInteraction) return bInteraction - aInteraction;

    const bReminded = parseTimestampMs(b.last_reminded_at);
    const aReminded = parseTimestampMs(a.last_reminded_at);
    if (bReminded !== aReminded) return bReminded - aReminded;

    const bUpdated = parseTimestampMs(b.updated_at);
    const aUpdated = parseTimestampMs(a.updated_at);
    if (bUpdated !== aUpdated) return bUpdated - aUpdated;

    const bCreated = parseTimestampMs(b.created_at);
    const aCreated = parseTimestampMs(a.created_at);
    if (bCreated !== aCreated) return bCreated - aCreated;

    return String(a.id).localeCompare(String(b.id));
  });
}

/**
 * Orders active Watch Later reels for queue display:
 * Soonest upcoming reminders first, followed by items without active reminders (newest additions first).
 */
export function sortWatchLaterQueueReels(reels: SavedReel[]): SavedReel[] {
  return [...reels].sort((a, b) => {
    const timeA = a.next_reminder_at ? parseTimestampMs(a.next_reminder_at) : null;
    const timeB = b.next_reminder_at ? parseTimestampMs(b.next_reminder_at) : null;

    if (timeA !== null && timeB !== null) {
      if (timeA !== timeB) return timeA - timeB;
    } else if (timeA !== null) {
      return -1;
    } else if (timeB !== null) {
      return 1;
    }

    const createdB = Math.max(
      parseTimestampMs(b.created_at),
      parseTimestampMs(b.taken_at),
      parseTimestampMs(b.updated_at),
    );
    const createdA = Math.max(
      parseTimestampMs(a.created_at),
      parseTimestampMs(a.taken_at),
      parseTimestampMs(a.updated_at),
    );
    if (createdB !== createdA) return createdB - createdA;

    return String(a.id).localeCompare(String(b.id));
  });
}

const memoryStore = new InMemoryStore();

function resolveDateRange(preset?: DateFilterPreset, customStart?: string, customEnd?: string) {
  if (preset === 'custom' || (!preset && (customStart || customEnd))) {
    return { startDate: customStart, endDate: customEnd };
  }

  if (!preset || preset === 'all') {
    return { startDate: undefined, endDate: undefined };
  }

  const now = new Date();
  const start = new Date(now);

  switch (preset) {
    case 'today':
      start.setHours(0, 0, 0, 0);
      break;
    case 'yesterday': {
      start.setDate(now.getDate() - 1);
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setHours(23, 59, 59, 999);
      return { startDate: start.toISOString(), endDate: end.toISOString() };
    }
    case '7d':
      start.setDate(now.getDate() - 7);
      break;
    case '30d':
      start.setDate(now.getDate() - 30);
      break;
    case '3m':
      start.setMonth(now.getMonth() - 3);
      break;
    case '6m':
      start.setMonth(now.getMonth() - 6);
      break;
    case 'year':
      start.setFullYear(now.getFullYear(), 0, 1);
      start.setHours(0, 0, 0, 0);
      break;
  }

  return { startDate: start.toISOString(), endDate: undefined };
}

/**
 * Sanitizes user search text before interpolating into PostgREST `.or()` / `ilike` filter expressions.
 */
export function sanitizePostgrestSearchTerm(raw: string): { text: string; handle: string } {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[,()\\"*]/g, ' ')
    .replace(/[\\%_]/g, '\\$&')
    .replace(/\s+/g, ' ')
    .trim();
  const handle = cleaned.replace(/^@+/, '').trim();
  return { text: cleaned, handle };
}

/**
 * Detects Supabase PostgREST 416 / PGRST103 errors returned when a paginated `.range()` offset
 * extends past the last available matching row.
 */
export function isPostgrestRangeNotSatisfiableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errObj = error as { code?: unknown; status?: unknown; message?: unknown };
  if (errObj.code === 'PGRST103' || errObj.status === 416) {
    return true;
  }
  return typeof errObj.message === 'string' && /range not satisfiable/i.test(errObj.message);
}

/**
 * Applies resolved reel query predicates onto a Supabase query builder for data and count queries.
 */
function applyReelQueryFilters(
  query: any,
  params: {
    creatorId?: string;
    instagramSenderId?: string | null;
    source?: SavedCollectionSource | 'all';
    watchStatus?: WatchStatus | 'all';
    mediaType?: SavedMediaType | 'all';
    startDate?: string;
    endDate?: string;
    searchClauses: string[];
  },
): any {
  let next = query;
  if (params.instagramSenderId && params.instagramSenderId !== 'admin') {
    next = next.eq('instagram_sender_id', params.instagramSenderId);
  }
  if (params.creatorId) {
    next = next.eq('creator_id', params.creatorId);
  }
  if (params.source === 'instagram') {
    next = next.eq('is_saved_on_instagram', true);
  } else if (params.source === 'bot') {
    next = next.eq('is_saved_on_instagram', false);
  }
  if (params.watchStatus && params.watchStatus !== 'all') {
    next = next.eq('watch_status', params.watchStatus);
  }
  if (params.mediaType && params.mediaType !== 'all') {
    next = next.eq('media_type', params.mediaType);
  }
  if (params.startDate) {
    next = next.gte('effective_saved_at', params.startDate);
  }
  if (params.endDate) {
    next = next.lte('effective_saved_at', params.endDate);
  }
  if (params.searchClauses.length > 0) {
    next = next.or(params.searchClauses.join(','));
  }
  return next;
}

export interface CreatorQueryOptions {
  q?: string;
  limit?: number;
  includeId?: string;
  instagramSenderId?: string;
}

export interface CreatorQueryResult {
  creators: Creator[];
  totalCount: number;
  matchCount: number;
}

const CREATORS_CACHE_TTL_MS = 30_000;

export class Repository {
  private static creatorsCache: Creator[] | null = null;
  private static creatorsCacheAt = 0;
  private static creatorsCacheGeneration = 0;
  private static creatorsInFlight: Promise<Creator[]> | null = null;

  /**
   * Clears cached creator directory state and bumps generation so pre-mutation in-flight reads cannot repopulate stale data.
   */
  static invalidateCreatorsCache(): void {
    Repository.creatorsCacheGeneration++;
    Repository.creatorsCache = null;
    Repository.creatorsCacheAt = 0;
    Repository.creatorsInFlight = null;
  }

  static async upsertCreator(
    data: {
      instagram_user_id: string;
      username: string;
      display_name?: string | null;
      profile_picture_url?: string | null;
    },
    options?: { signal?: AbortSignal },
  ): Promise<Creator> {
    assertImportNotAborted(options?.signal);
    Repository.invalidateCreatorsCache();
    if (!isSupabaseConfigured()) {
      return memoryStore.upsertCreator(data);
    }

    const supabase = getSupabase();
    try {
      const { data: creator, error } = await applyAbortSignal(
        supabase
          .from('creators')
          .upsert(
            {
              instagram_user_id: data.instagram_user_id,
              username: data.username,
              display_name: data.display_name,
              profile_picture_url: data.profile_picture_url,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'instagram_user_id' },
          )
          .select()
          .single(),
        options?.signal,
      );
      assertImportNotAborted(options?.signal);

      if (error || !creator) {
        throw new Error(`Supabase upsertCreator failed: ${error?.message || 'unknown error'}`);
      }

      return creator as Creator;
    } finally {
      Repository.invalidateCreatorsCache();
    }
  }

  /**
   * Inserts a new saved reel/post or updates an existing row in Supabase while preserving monotonic
   * `is_saved_on_instagram` provenance, `saved_at` timestamps, and active sender reminder ownership.
   */
  static async upsertSavedReel(
    data: {
      instagram_media_id: string;
      shortcode: string;
      reel_url: string;
      media_type?: SavedMediaType;
      creator_id: string;
      caption?: string | null;
      thumbnail_url?: string | null;
      taken_at: string;
      saved_at?: string | null;
      first_detected_at: string;
      save_order_rank: number;
      watch_status?: WatchStatus;
      duration_seconds?: number | null;
      reminder_interval_hours?: number | null;
      reminder_interval_seconds?: number | null;
      next_reminder_at?: string | null;
      awaiting_reminder_choice_until?: string | null;
      is_saved_on_instagram?: boolean;
      instagram_sender_id?: string | null;
      is_staging_test?: boolean;
    },
    options?: {
      ignoreDuplicates?: boolean;
      skipReturn?: boolean;
      preserveExistingSchedule?: boolean;
      resolveCreator?: () => Promise<string>;
    },
  ): Promise<SavedReel | null> {
    const sender = String(data.instagram_sender_id || '').trim();
    const barrierKey = sender || '__unattributed_admin__';
    if (Repository.isSenderInRecentDeletion(barrierKey)) {
      console.warn(
        `[Repository] Rejecting reel upsert for ${sender ? `sender ${sender}` : 'unattributed admin vault'} due to active deletion window`,
      );
      throw new SenderDeletionBarrierError(barrierKey);
    }

    let resolveInFlight!: () => void;
    const inFlightPromise = new Promise<void>((res) => {
      resolveInFlight = res;
    });
    Repository.trackInFlightReelWrite(barrierKey, inFlightPromise);

    try {
      Repository.invalidateCreatorsCache();
      const savedResult = await (async (): Promise<SavedReel | null> => {
        if (!isSupabaseConfigured()) {
          return await memoryStore.upsertSavedReel(data, options);
        }

        const supabase = getSupabase();
        const isCreatorFkViolation = isCreatorForeignKeyViolation;

        const MAX_CREATOR_FK_RETRIES = 3;
        const retryDelaysMs = [15, 45, 90];
        let currentCreatorId = data.creator_id;

        for (let fkAttempt = 0; fkAttempt <= MAX_CREATOR_FK_RETRIES; fkAttempt++) {
          try {
            const intervalSeconds =
              data.reminder_interval_seconds ??
              (data.reminder_interval_hours ? data.reminder_interval_hours * 3600 : 36000);
            const mediaType = classifySavedMediaType({
              mediaType: data.media_type,
              reelUrl: data.reel_url,
            });
            const resolvedSavedOnIg = data.is_saved_on_instagram ?? true;
            const nowIso = new Date().toISOString();
            const insertPayload = {
              instagram_media_id: data.instagram_media_id,
              shortcode: data.shortcode,
              reel_url: data.reel_url,
              media_type: mediaType,
              creator_id: currentCreatorId,
              caption: data.caption,
              thumbnail_url: data.thumbnail_url,
              taken_at: data.taken_at,
              saved_at: data.saved_at ?? null,
              first_detected_at: data.first_detected_at,
              save_order_rank: data.save_order_rank,
              watch_status: data.watch_status || 'unwatched',
              duration_seconds: data.duration_seconds,
              reminder_interval_hours: Math.round(intervalSeconds / 3600),
              reminder_interval_seconds: intervalSeconds,
              next_reminder_at: data.next_reminder_at,
              awaiting_reminder_choice_until: data.awaiting_reminder_choice_until ?? null,
              is_saved_on_instagram: resolvedSavedOnIg,
              instagram_sender_id: data.instagram_sender_id,
              is_staging_test: data.is_staging_test ?? false,
              updated_at: nowIso,
            };

            const isConflictError = (err: { code?: string; message?: string } | null | undefined) =>
              Boolean(
                err &&
                (err.code === '23505' ||
                  err.message?.includes('duplicate key') ||
                  err.message?.includes('shortcode') ||
                  err.message?.includes('instagram_media_id')),
              );

            // Atomic insert-if-absent so stale bot writes never demote a concurrently promoted IG row via ON CONFLICT DO UPDATE
            const insertQuery = supabase
              .from('saved_reels')
              .upsert(insertPayload, { onConflict: 'instagram_media_id', ignoreDuplicates: true });

            const { data: insertedReel, error } = options?.skipReturn
              ? await insertQuery.select('id').maybeSingle()
              : await insertQuery.select('*, creator:creators(*)').maybeSingle();

            if (
              error &&
              isCreatorFkViolation(error) &&
              options?.resolveCreator &&
              fkAttempt < MAX_CREATOR_FK_RETRIES
            ) {
              await new Promise((r) => setTimeout(r, retryDelaysMs[fkAttempt] ?? 90));
              currentCreatorId = await options.resolveCreator();
              continue;
            }

            if (error && !isConflictError(error)) {
              throw new Error(`Supabase upsertSavedReel failed: ${error.message}`);
            }

            if (insertedReel) {
              return options?.skipReturn ? null : (insertedReel as SavedReel);
            }

            if (options?.ignoreDuplicates && options.skipReturn) {
              return null;
            }

            const incomingSender = String(data.instagram_sender_id || '').trim();
            const fetchExisting = async () => {
              const byMedia = await supabase
                .from('saved_reels')
                .select('*, creator:creators(*)')
                .eq('instagram_media_id', data.instagram_media_id)
                .maybeSingle();
              if (byMedia.error) {
                throw new Error(`Supabase fetch conflicting reel failed: ${byMedia.error.message}`);
              }
              if (byMedia.data) return byMedia.data as SavedReel;

              let byShortcodeQuery = supabase
                .from('saved_reels')
                .select('*, creator:creators(*)')
                .eq('shortcode', data.shortcode);
              byShortcodeQuery = incomingSender
                ? byShortcodeQuery.eq('instagram_sender_id', incomingSender)
                : byShortcodeQuery.is('instagram_sender_id', null);

              const byShortcode = await byShortcodeQuery.maybeSingle();
              if (byShortcode.error) {
                throw new Error(
                  `Supabase fetch existing reel failed: ${byShortcode.error.message}`,
                );
              }
              return (byShortcode.data as SavedReel | null) ?? null;
            };

            const existing = await fetchExisting();
            if (!existing) {
              throw new Error('Supabase upsertSavedReel could not locate existing record');
            }

            if (options?.ignoreDuplicates) {
              return existing;
            }

            if (isConflictingActiveSenderReminder(existing, incomingSender)) {
              throw new SenderReminderConflictError(data.shortcode);
            }

            const updatePayload: Record<string, any> = {
              reel_url: data.reel_url,
              media_type: mediaType,
              creator_id: currentCreatorId || existing.creator_id,
              caption: data.caption ?? existing.caption,
              thumbnail_url: data.thumbnail_url ?? existing.thumbnail_url,
              save_order_rank: data.save_order_rank,
              duration_seconds: data.duration_seconds,
              updated_at: nowIso,
            };
            const shouldPreserveSchedule = Boolean(
              options?.preserveExistingSchedule && existing.watch_status === 'watch_later',
            );
            if (!shouldPreserveSchedule) {
              updatePayload.reminder_interval_hours = Math.round(intervalSeconds / 3600);
              updatePayload.reminder_interval_seconds = intervalSeconds;
              updatePayload.next_reminder_at = data.next_reminder_at;
              updatePayload.awaiting_reminder_choice_until =
                data.awaiting_reminder_choice_until ?? null;
              updatePayload.reminder_delivery_status = data.next_reminder_at ? 'scheduled' : 'idle';
              updatePayload.reminder_claim_token = null;
              updatePayload.reminder_claimed_at = null;
              updatePayload.reminder_claim_expires_at = null;
              updatePayload.reminder_attempt_count = 0;
              updatePayload.reminder_last_error_category = null;
              updatePayload.reminder_last_error = null;
              if (data.next_reminder_at !== undefined) {
                updatePayload.schedule_revision = nextScheduleRevisionString(
                  existing.schedule_revision,
                );
              }
            }
            if (data.watch_status) {
              updatePayload.watch_status = data.watch_status;
            }
            if (data.instagram_sender_id !== undefined) {
              updatePayload.instagram_sender_id = data.instagram_sender_id;
            }
            // Monotonic transition only (false -> true): never overwrite true -> false or wipe saved_at with null
            if (resolvedSavedOnIg && existing.is_saved_on_instagram === false) {
              updatePayload.is_saved_on_instagram = true;
            }

            const needsNullSafeSavedAtBackfill = Boolean(
              data.saved_at &&
              shouldBackfillSavedAt(existing, data.saved_at) &&
              existing.saved_at == null,
            );
            if (
              data.saved_at &&
              !needsNullSafeSavedAtBackfill &&
              shouldBackfillSavedAt(existing, data.saved_at)
            ) {
              updatePayload.saved_at = data.saved_at;
            }

            const senderOwnershipGuard = incomingSender
              ? `watch_status.neq.watch_later,instagram_sender_id.eq.${quotePostgrestLiteral(incomingSender)}`
              : null;

            let updateQuery = supabase
              .from('saved_reels')
              .update(updatePayload)
              .eq('id', existing.id);
            if (shouldPreserveSchedule) {
              updateQuery = updateQuery.eq('watch_status', 'watch_later');
            }
            if (senderOwnershipGuard) {
              updateQuery = updateQuery.or(senderOwnershipGuard);
            } else {
              // Prevent an unattributed/admin write from racing to overwrite a sender-owned row
              updateQuery = updateQuery.is('instagram_sender_id', null);
            }

            const { data: updatedRow, error: updateErr } = await updateQuery
              .select(options?.skipReturn ? 'id' : '*, creator:creators(*)')
              .maybeSingle();

            if (updateErr) {
              if (
                isCreatorFkViolation(updateErr) &&
                options?.resolveCreator &&
                fkAttempt < MAX_CREATOR_FK_RETRIES
              ) {
                await new Promise((r) => setTimeout(r, retryDelaysMs[fkAttempt] ?? 90));
                currentCreatorId = await options.resolveCreator();
                continue;
              }
              throw new Error(`Supabase upsertSavedReel update failed: ${updateErr.message}`);
            }

            if (!updatedRow) {
              const { data: currentState, error: checkErr } = await supabase
                .from('saved_reels')
                .select('id, watch_status, instagram_sender_id')
                .eq('id', existing.id)
                .maybeSingle();
              if (checkErr) {
                throw new Error(
                  `Supabase upsertSavedReel ownership check failed: ${checkErr.message}`,
                );
              }
              if (
                currentState &&
                isConflictingActiveSenderReminder(currentState as SavedReel, incomingSender)
              ) {
                throw new SenderReminderConflictError(data.shortcode);
              }
              if (
                shouldPreserveSchedule &&
                currentState &&
                currentState.watch_status !== 'watch_later'
              ) {
                // Row was concurrently marked watched/unwatched; commit new schedule rather than leaving Watch Later without schedule
                const retryPayload = {
                  ...updatePayload,
                  reminder_interval_hours: Math.round(intervalSeconds / 3600),
                  reminder_interval_seconds: intervalSeconds,
                  next_reminder_at: data.next_reminder_at,
                  awaiting_reminder_choice_until: data.awaiting_reminder_choice_until ?? null,
                };
                let retryQuery = supabase
                  .from('saved_reels')
                  .update(retryPayload)
                  .eq('id', existing.id)
                  .eq('watch_status', currentState.watch_status);
                if (senderOwnershipGuard) {
                  retryQuery = retryQuery.or(senderOwnershipGuard);
                } else {
                  retryQuery = retryQuery.is('instagram_sender_id', null);
                }
                const { data: retriedRow, error: retryErr } = await retryQuery
                  .select(options?.skipReturn ? 'id' : '*, creator:creators(*)')
                  .maybeSingle();
                if (
                  retryErr &&
                  isCreatorFkViolation(retryErr) &&
                  options?.resolveCreator &&
                  fkAttempt < MAX_CREATOR_FK_RETRIES
                ) {
                  await new Promise((r) => setTimeout(r, retryDelaysMs[fkAttempt] ?? 90));
                  currentCreatorId = await options.resolveCreator();
                  continue;
                }
                if (!retryErr && retriedRow) {
                  return retriedRow as unknown as SavedReel;
                }
              }
              throw new Error('Supabase upsertSavedReel update failed: no record updated');
            }

            if (needsNullSafeSavedAtBackfill && data.saved_at) {
              const { data: backfilledRow, error: backfillErr } = await supabase
                .from('saved_reels')
                .update({ saved_at: data.saved_at, updated_at: nowIso })
                .eq('id', existing.id)
                .is('saved_at', null)
                .select('saved_at')
                .maybeSingle();
              if (backfillErr) {
                throw new Error(`Supabase saved_at backfill failed: ${backfillErr.message}`);
              }
              if (!options?.skipReturn && backfilledRow?.saved_at) {
                (updatedRow as unknown as SavedReel).saved_at = backfilledRow.saved_at;
              }
            }

            return options?.skipReturn ? null : (updatedRow as unknown as SavedReel);
          } finally {
            Repository.invalidateCreatorsCache();
          }
        }
        throw new Error('Supabase upsertSavedReel failed: exhausted creator FK retry attempts');
      })();

      if (!options?.ignoreDuplicates) {
        const senderToSync = String(
          savedResult?.instagram_sender_id || data.instagram_sender_id || '',
        ).trim();
        if (
          senderToSync &&
          (savedResult?.watch_status === 'watch_later' ||
            data.watch_status === 'watch_later' ||
            data.next_reminder_at !== undefined)
        ) {
          await notifyReminderScheduleChanged({
            senderId: senderToSync,
            reason: 'upsert_saved_reel',
            reelId: savedResult?.id ?? null,
            nextReminderAt: savedResult?.next_reminder_at ?? data.next_reminder_at ?? null,
          });
        }
      }
      return savedResult;
    } finally {
      resolveInFlight();
      Repository.untrackInFlightReelWrite(barrierKey, inFlightPromise);
    }
  }

  static async upsertCreatorsBatch(
    creators: Array<{
      instagram_user_id: string;
      username: string;
      display_name?: string | null;
      profile_picture_url?: string | null;
    }>,
    options?: { preserveExisting?: boolean; signal?: AbortSignal },
  ): Promise<Map<string, Creator>> {
    assertImportNotAborted(options?.signal);
    Repository.invalidateCreatorsCache();
    if (!isSupabaseConfigured()) {
      return memoryStore.upsertCreatorsBatch(creators, options);
    }

    const supabase = getSupabase();
    const result = new Map<string, Creator>();
    const CHUNK_SIZE = 400;
    const READ_BATCH_SIZE = 50;
    const preserveExisting = Boolean(options?.preserveExisting);
    const signal = options?.signal;

    const fetchCreatorsSubBatched = async (
      chunkIds: string[],
      requestedUsernameById: Map<string, string>,
      bestEffort: boolean,
    ): Promise<boolean> => {
      let allSucceeded = true;
      for (let j = 0; j < chunkIds.length; j += READ_BATCH_SIZE) {
        assertImportNotAborted(signal);
        const subIds = chunkIds.slice(j, j + READ_BATCH_SIZE);
        const { data: rows, error: fetchErr } = await applyAbortSignal(
          supabase.from('creators').select('*').in('instagram_user_id', subIds),
          signal,
        );
        assertImportNotAborted(signal);
        if (fetchErr) {
          allSucceeded = false;
          if (!bestEffort) {
            console.warn(
              `[Repository] preserveExisting creator sub-batch fetch (${subIds.length} ids) failed:`,
              fetchErr.message,
            );
            return false;
          }
          console.error(
            `[Repository] Failed to recover creator sub-batch (${subIds.length} creators):`,
            fetchErr.message,
          );
          continue;
        }
        if (rows) {
          for (const c of rows) {
            result.set(requestedUsernameById.get(c.instagram_user_id) ?? c.username, c as Creator);
          }
        }
      }
      return allSucceeded;
    };

    try {
      for (let i = 0; i < creators.length; i += CHUNK_SIZE) {
        assertImportNotAborted(signal);
        const chunk = creators.slice(i, i + CHUNK_SIZE).map((c) => ({
          instagram_user_id: c.instagram_user_id,
          username: c.username,
          display_name: c.display_name,
          profile_picture_url: c.profile_picture_url,
          updated_at: new Date().toISOString(),
        }));

        if (preserveExisting) {
          const chunkIds = chunk.map((c) => c.instagram_user_id);
          const requestedUsernameById = new Map(
            chunk.map((c) => [c.instagram_user_id, c.username]),
          );
          const MAX_BULK_ATTEMPTS = 2;
          let resolvedChunk = false;

          for (let attempt = 1; attempt <= MAX_BULK_ATTEMPTS; attempt++) {
            assertImportNotAborted(signal);
            const { error: insertErr } = await applyAbortSignal(
              supabase
                .from('creators')
                .upsert(chunk, { onConflict: 'instagram_user_id', ignoreDuplicates: true }),
              signal,
            );
            assertImportNotAborted(signal);

            if (insertErr) {
              console.warn(
                `[Repository] preserveExisting creator batch insert attempt ${attempt}/${MAX_BULK_ATTEMPTS} failed:`,
                insertErr.message,
              );
              continue;
            }

            if (await fetchCreatorsSubBatched(chunkIds, requestedUsernameById, false)) {
              resolvedChunk = true;
              break;
            }
          }

          if (!resolvedChunk) {
            // Best-effort bounded sub-batch reads for already-existing creators without ever calling merge upsertCreator
            await fetchCreatorsSubBatched(chunkIds, requestedUsernameById, true);
          }
          continue;
        }

        const { data, error } = await applyAbortSignal(
          supabase.from('creators').upsert(chunk, { onConflict: 'instagram_user_id' }).select(),
          signal,
        );
        assertImportNotAborted(signal);

        if (error) {
          for (const c of chunk) {
            assertImportNotAborted(signal);
            try {
              const single = await this.upsertCreator(c, { signal });
              result.set(single.username, single);
            } catch (err: any) {
              if (err instanceof ArchiveImportTimeoutError) throw err;
              console.error(`[Repository] Failed to upsert creator ${c.username}:`, err.message);
            }
          }
        } else if (data) {
          for (const c of data) {
            result.set(c.username, c as Creator);
          }
        }
      }

      return result;
    } finally {
      Repository.invalidateCreatorsCache();
    }
  }

  /**
   * Batch-upserts saved reels/posts and optionally promotes bot-sent items to IG-saved and backfills `saved_at`.
   */
  static async upsertSavedReelsBatch(
    reels: Array<{
      instagram_media_id: string;
      shortcode: string;
      reel_url: string;
      media_type?: SavedMediaType;
      creator_id: string;
      caption?: string | null;
      thumbnail_url?: string | null;
      taken_at: string;
      saved_at?: string | null;
      first_detected_at: string;
      save_order_rank: number;
      watch_status?: WatchStatus;
      duration_seconds?: number | null;
      reminder_interval_hours?: number | null;
      reminder_interval_seconds?: number | null;
      next_reminder_at?: string | null;
      awaiting_reminder_choice_until?: string | null;
      is_saved_on_instagram?: boolean;
      instagram_sender_id?: string | null;
    }>,
    options?: {
      ignoreDuplicates?: boolean;
      backfillMissingSavedAt?: boolean;
      expectedDeletionGeneration?: number;
      signal?: AbortSignal;
      resolveMissingCreators?: (missingCreatorIds: string[]) => Promise<Map<string, string>>;
      onBeforeMemoryWriteForTesting?: (signal?: AbortSignal) => Promise<void>;
    },
  ): Promise<BatchReelsResult> {
    const signal = options?.signal;
    assertImportNotAborted(signal);
    const distinctSenders = new Set<string | null>();
    const nonNullSenders: string[] = [];
    for (const r of reels) {
      const normalized = r.instagram_sender_id
        ? String(r.instagram_sender_id).trim() || null
        : null;
      if (!distinctSenders.has(normalized)) {
        distinctSenders.add(normalized);
        if (normalized) {
          nonNullSenders.push(normalized);
        }
      }
    }

    const assertNoActiveDeletion = () => {
      for (const sender of nonNullSenders) {
        if (
          Repository.isSenderInRecentDeletion(sender) ||
          (options?.expectedDeletionGeneration !== undefined &&
            Repository.getSenderDeletionGeneration(sender) !== options.expectedDeletionGeneration)
        ) {
          console.warn(
            `[Repository] Rejecting batch reel upsert for sender ${sender} due to active or completed deletion`,
          );
          throw new SenderDeletionBarrierError(sender);
        }
      }
    };

    // Register in-flight reel write BEFORE checking the deletion barrier so concurrent deletion waits for
    // any write that cleared the barrier (zero TOCTOU window between check and commit).
    let resolveInFlight!: () => void;
    const inFlightPromise = new Promise<void>((res) => {
      resolveInFlight = res;
    });
    for (const sender of nonNullSenders) {
      Repository.trackInFlightReelWrite(sender, inFlightPromise);
    }

    try {
      assertNoActiveDeletion();

      Repository.invalidateCreatorsCache();
      if (!isSupabaseConfigured()) {
        return await memoryStore.upsertSavedReelsBatch(reels, options);
      }

      const supabase = getSupabase();
      let newlyImported = 0;
      let alreadyPresent = 0;
      let savedAtBackfilled = 0;
      let promotedToSaved = 0;
      let failedCount = 0;
      const failedShortcodes: string[] = [];

      let reelsToInsert = [...reels].sort((a, b) =>
        a.creator_id < b.creator_id ? -1 : a.creator_id > b.creator_id ? 1 : 0,
      );
      type ReconcileRow = {
        id: string;
        instagram_media_id: string;
        saved_at: string | null;
        is_saved_on_instagram: boolean;
      };
      const updatesById = new Map<
        string,
        {
          row: ReconcileRow;
          shortcode: string;
          promoteToSaved: boolean;
          saved_at?: string;
          save_order_rank?: number;
          matchedCount: number;
        }
      >();

      const singleOwner =
        distinctSenders.size === 1 ? distinctSenders.values().next().value : undefined;

      if (options?.ignoreDuplicates) {
        type BatchExistingRow = {
          id: string;
          instagram_media_id: string;
          saved_at: string | null;
          is_saved_on_instagram: boolean;
        };
        const existingByOwnerMediaId = new Map<string, BatchExistingRow>();
        const existingBySenderShortcode = new Map<string, BatchExistingRow>();
        const makeOwnerCompositeKey = (sender: string | null | undefined, value: string) =>
          `${sender ? String(sender).trim() : ''}\u0000${value}`;

        const allShortcodes = Array.from(new Set(reels.map((r) => r.shortcode)));
        const LOOKUP_CHUNK = 500;
        const PAGE_SIZE = 1000;

        for (let i = 0; i < allShortcodes.length; i += LOOKUP_CHUNK) {
          assertImportNotAborted(signal);
          const slice = allShortcodes.slice(i, i + LOOKUP_CHUNK);
          let pageOffset = 0;
          while (true) {
            assertImportNotAborted(signal);
            let lookupQuery = supabase
              .from('saved_reels')
              .select(
                'id, instagram_media_id, shortcode, instagram_sender_id, saved_at, is_saved_on_instagram',
              )
              .in('shortcode', slice);
            if (singleOwner !== undefined) {
              lookupQuery =
                singleOwner === null
                  ? lookupQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.')
                  : lookupQuery.eq('instagram_sender_id', singleOwner);
            }
            const { data: matched, error } = await applyAbortSignal(
              lookupQuery
                .order('id', { ascending: true })
                .range(pageOffset, pageOffset + PAGE_SIZE - 1),
              signal,
            );
            assertImportNotAborted(signal);

            if (error) {
              throw new Error(`Failed to query existing shortcodes: ${error.message}`);
            }
            const pageRows = matched || [];
            for (const row of pageRows) {
              const entry: BatchExistingRow = {
                id: String(row.id),
                instagram_media_id: String(row.instagram_media_id),
                saved_at: row.saved_at ? String(row.saved_at) : null,
                is_saved_on_instagram: row.is_saved_on_instagram !== false,
              };
              existingByOwnerMediaId.set(
                makeOwnerCompositeKey(row.instagram_sender_id, entry.instagram_media_id),
                entry,
              );
              existingBySenderShortcode.set(
                makeOwnerCompositeKey(row.instagram_sender_id, String(row.shortcode)),
                entry,
              );
            }
            if (pageRows.length < PAGE_SIZE) {
              break;
            }
            pageOffset += PAGE_SIZE;
          }
        }

        const freshReels: typeof reels = [];
        for (const r of reels) {
          const existing =
            existingByOwnerMediaId.get(
              makeOwnerCompositeKey(r.instagram_sender_id, r.instagram_media_id),
            ) ||
            existingBySenderShortcode.get(
              makeOwnerCompositeKey(r.instagram_sender_id, r.shortcode),
            );
          if (existing) {
            const shouldPromote =
              r.is_saved_on_instagram !== false && existing.is_saved_on_instagram === false;
            const shouldBackfill = Boolean(
              options.backfillMissingSavedAt &&
              r.saved_at &&
              shouldBackfillSavedAt(existing, r.saved_at),
            );
            if (shouldPromote || shouldBackfill) {
              const prev = updatesById.get(existing.id) || {
                row: {
                  id: existing.id,
                  instagram_media_id: existing.instagram_media_id,
                  saved_at: existing.saved_at,
                  is_saved_on_instagram: existing.is_saved_on_instagram,
                },
                shortcode: r.shortcode,
                promoteToSaved: false,
                matchedCount: 0,
              };
              prev.matchedCount++;
              if (shouldPromote) {
                prev.promoteToSaved = true;
              }
              if (shouldBackfill && r.saved_at && !prev.saved_at) {
                prev.saved_at = r.saved_at;
                prev.save_order_rank = r.save_order_rank;
              }
              updatesById.set(existing.id, prev);
            } else {
              alreadyPresent++;
            }
          } else {
            freshReels.push(r);
          }
        }
        reelsToInsert = freshReels;
      }

      /**
       * Applies archive promotion and/or CAS-guarded saved_at backfill to a matched row.
       * Dispatched write queries are awaited to server-side completion (not aborted client-side)
       * so the sender-deletion barrier cannot release while PostgreSQL may still commit a write.
       */
      const applyArchiveRowUpgradeWithCas = async (
        initialRow: ReconcileRow,
        item: {
          shortcode: string;
          is_saved_on_instagram?: boolean;
          saved_at?: string | null;
          save_order_rank?: number;
        },
      ): Promise<{ ok: boolean; promoted: boolean; backfilled: boolean }> => {
        let currentRow: ReconcileRow = initialRow;
        let promoted = false;
        let backfilled = false;
        let completed = false;

        for (let attempt = 0; attempt < 2; attempt++) {
          assertNoActiveDeletion();
          assertImportNotAborted(signal);
          const shouldPromote =
            item.is_saved_on_instagram !== false && currentRow.is_saved_on_instagram === false;
          const shouldBackfill = Boolean(
            options?.backfillMissingSavedAt &&
            item.saved_at &&
            shouldBackfillSavedAt(currentRow, item.saved_at),
          );
          if (!shouldPromote && !shouldBackfill) {
            completed = true;
            break;
          }

          const payload: Record<string, any> = {
            updated_at: new Date().toISOString(),
          };
          if (shouldPromote) {
            payload.is_saved_on_instagram = true;
          }
          if (shouldBackfill && item.saved_at) {
            payload.saved_at = item.saved_at;
            if (item.save_order_rank !== undefined) {
              payload.save_order_rank = item.save_order_rank;
            }
          }

          const isPromoteOnly = shouldPromote && !shouldBackfill;
          if (isPromoteOnly) {
            const { data: updatedRows, error: updateErr } = await supabase
              .from('saved_reels')
              .update(payload)
              .eq('id', currentRow.id)
              .eq('is_saved_on_instagram', false)
              .select('id');
            assertImportNotAborted(signal);
            if (updateErr) {
              throw new Error(`Failed to promote archive reel: ${updateErr.message}`);
            }
            if ((updatedRows?.length ?? 0) > 0) {
              promoted = true;
            }
            completed = true;
            break;
          }

          let conditionalUpdate = supabase
            .from('saved_reels')
            .update(payload)
            .eq('id', currentRow.id);
          if (shouldPromote) {
            conditionalUpdate = conditionalUpdate.eq('is_saved_on_instagram', false);
          }
          conditionalUpdate =
            currentRow.saved_at === null
              ? conditionalUpdate.is('saved_at', null)
              : conditionalUpdate.eq('saved_at', currentRow.saved_at);

          const { data: updatedRows, error: updateErr } = await conditionalUpdate.select('id');
          assertImportNotAborted(signal);
          if (updateErr) {
            throw new Error(`Failed to backfill archive reel: ${updateErr.message}`);
          }
          if ((updatedRows?.length ?? 0) > 0) {
            if (shouldPromote) promoted = true;
            if (shouldBackfill) backfilled = true;
            completed = true;
            break;
          }

          // Observed saved_at changed concurrently: re-read current row and re-evaluate backfill/promotion
          const { data: refreshed, error: refreshErr } = await applyAbortSignal(
            supabase
              .from('saved_reels')
              .select('id, instagram_media_id, saved_at, is_saved_on_instagram')
              .eq('id', currentRow.id)
              .maybeSingle(),
            signal,
          );
          assertImportNotAborted(signal);
          if (refreshErr) {
            throw new Error(
              `Failed to re-read archive reel during CAS retry: ${refreshErr.message}`,
            );
          }
          if (!refreshed) {
            return { ok: false, promoted: false, backfilled: false };
          }
          currentRow = {
            id: String(refreshed.id),
            instagram_media_id: String(refreshed.instagram_media_id),
            saved_at: refreshed.saved_at ? String(refreshed.saved_at) : null,
            is_saved_on_instagram: refreshed.is_saved_on_instagram !== false,
          };
        }

        if (!completed) {
          const stillNeedsPromote =
            item.is_saved_on_instagram !== false && currentRow.is_saved_on_instagram === false;
          const stillNeedsBackfill = Boolean(
            options?.backfillMissingSavedAt &&
            item.saved_at &&
            shouldBackfillSavedAt(currentRow, item.saved_at),
          );
          if (stillNeedsPromote || stillNeedsBackfill) {
            throw new Error('Concurrent modification prevented archive backfill');
          }
        }

        return { ok: true, promoted, backfilled };
      };

      if (updatesById.size > 0) {
        const upgradeItems = Array.from(updatesById.values());
        const BACKFILL_CONCURRENCY = 20;
        for (let i = 0; i < upgradeItems.length; i += BACKFILL_CONCURRENCY) {
          assertNoActiveDeletion();
          assertImportNotAborted(signal);
          const slice = upgradeItems.slice(i, i + BACKFILL_CONCURRENCY);
          const results = await Promise.all(
            slice.map(async (item) => {
              try {
                const outcome = await applyArchiveRowUpgradeWithCas(item.row, {
                  shortcode: item.shortcode,
                  is_saved_on_instagram: item.promoteToSaved ? true : false,
                  saved_at: item.saved_at ?? null,
                  save_order_rank: item.save_order_rank,
                });
                return { item, outcome, error: null as Error | null };
              } catch (err: any) {
                return { item, outcome: null, error: err };
              }
            }),
          );
          for (const { error } of results) {
            if (
              error instanceof SenderDeletionBarrierError ||
              error instanceof ArchiveImportTimeoutError
            ) {
              throw error;
            }
          }
          assertImportNotAborted(signal);
          for (const { item, outcome, error: updateErr } of results) {
            if (updateErr || !outcome?.ok) {
              if (updateErr) {
                console.error(
                  `[Repository] Failed to update archive metadata for ${item.shortcode}:`,
                  updateErr.message,
                );
              }
              failedCount++;
              failedShortcodes.push(item.shortcode);
            } else {
              alreadyPresent += item.matchedCount;
              if (outcome.promoted) promotedToSaved++;
              if (outcome.backfilled) savedAtBackfilled++;
            }
          }
        }
      }

      const isConflictError = (err: { code?: string; message?: string } | null | undefined) =>
        Boolean(
          err &&
          (err.code === '23505' ||
            err.message?.includes('duplicate key') ||
            err.message?.includes('shortcode') ||
            err.message?.includes('instagram_media_id')),
        );

      const reconcileConflictingArchiveItem = async (item: {
        instagram_media_id: string;
        shortcode: string;
        instagram_sender_id?: string | null;
        is_saved_on_instagram?: boolean;
        saved_at?: string | null;
        save_order_rank: number;
      }): Promise<boolean> => {
        assertNoActiveDeletion();
        assertImportNotAborted(signal);
        const incomingSender = item.instagram_sender_id
          ? String(item.instagram_sender_id).trim() || null
          : null;

        let existingRow: ReconcileRow | null = null;

        const { data: byMedia, error: byMediaErr } = await applyAbortSignal(
          supabase
            .from('saved_reels')
            .select('id, instagram_media_id, instagram_sender_id, saved_at, is_saved_on_instagram')
            .eq('instagram_media_id', item.instagram_media_id)
            .maybeSingle(),
          signal,
        );
        assertImportNotAborted(signal);
        if (byMediaErr) {
          throw new Error(`Failed to resolve conflicting reel by media id: ${byMediaErr.message}`);
        }
        if (byMedia) {
          const rowSender = byMedia.instagram_sender_id
            ? String(byMedia.instagram_sender_id).trim() || null
            : null;
          if (rowSender !== incomingSender) {
            return false;
          }
          existingRow = {
            id: String(byMedia.id),
            instagram_media_id: String(byMedia.instagram_media_id),
            saved_at: byMedia.saved_at ? String(byMedia.saved_at) : null,
            is_saved_on_instagram: byMedia.is_saved_on_instagram !== false,
          };
        } else {
          let bySenderQuery = supabase
            .from('saved_reels')
            .select('id, instagram_media_id, saved_at, is_saved_on_instagram')
            .eq('shortcode', item.shortcode);
          bySenderQuery = incomingSender
            ? bySenderQuery.eq('instagram_sender_id', incomingSender)
            : bySenderQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
          const { data: bySender, error: bySenderErr } = await applyAbortSignal(
            bySenderQuery.maybeSingle(),
            signal,
          );
          assertImportNotAborted(signal);
          if (bySenderErr) {
            throw new Error(
              `Failed to resolve conflicting reel by sender/shortcode: ${bySenderErr.message}`,
            );
          }
          if (bySender) {
            existingRow = {
              id: String(bySender.id),
              instagram_media_id: String(bySender.instagram_media_id),
              saved_at: bySender.saved_at ? String(bySender.saved_at) : null,
              is_saved_on_instagram: bySender.is_saved_on_instagram !== false,
            };
          }
        }

        if (!existingRow) {
          return false;
        }

        const outcome = await applyArchiveRowUpgradeWithCas(existingRow, item);
        if (!outcome.ok) {
          return false;
        }
        if (outcome.promoted) promotedToSaved++;
        if (outcome.backfilled) savedAtBackfilled++;
        alreadyPresent++;
        return true;
      };

      const CHUNK_SIZE = 300;
      const SKIPPED_LOOKUP_BATCH_SIZE = 50;
      for (let i = 0; i < reelsToInsert.length; i += CHUNK_SIZE) {
        assertNoActiveDeletion();
        assertImportNotAborted(signal);
        const chunk = reelsToInsert.slice(i, i + CHUNK_SIZE).map((r) => {
          const intervalSeconds =
            r.reminder_interval_seconds ??
            (r.reminder_interval_hours ? r.reminder_interval_hours * 3600 : 36000);
          return {
            instagram_media_id: r.instagram_media_id,
            shortcode: r.shortcode,
            reel_url: r.reel_url,
            media_type: classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }),
            creator_id: r.creator_id,
            caption: r.caption,
            thumbnail_url: r.thumbnail_url,
            taken_at: r.taken_at,
            saved_at: r.saved_at,
            first_detected_at: r.first_detected_at,
            save_order_rank: r.save_order_rank,
            watch_status: r.watch_status || 'unwatched',
            duration_seconds: r.duration_seconds,
            reminder_interval_hours: Math.round(intervalSeconds / 3600),
            reminder_interval_seconds: intervalSeconds,
            next_reminder_at: r.next_reminder_at,
            awaiting_reminder_choice_until: r.awaiting_reminder_choice_until ?? null,
            is_saved_on_instagram: r.is_saved_on_instagram ?? true,
            instagram_sender_id: r.instagram_sender_id,
            updated_at: new Date().toISOString(),
          };
        });

        const MAX_CREATOR_FK_RETRIES = 3;
        const retryDelaysMs = [15, 45, 90];
        const remapCreatorIds = (
          remapped: Map<string, string>,
          startIdx: number,
          sortChunk = true,
        ) => {
          if (remapped.size === 0) return;
          for (const row of chunk) {
            const nextId = remapped.get(row.creator_id);
            if (nextId) row.creator_id = nextId;
          }
          if (sortChunk) {
            // Maintain ascending creator_id lock order matching 026_creator_cleanup_on_deletion.sql
            chunk.sort((a, b) =>
              a.creator_id < b.creator_id ? -1 : a.creator_id > b.creator_id ? 1 : 0,
            );
          }
          for (let k = startIdx; k < reelsToInsert.length; k++) {
            const nextId = remapped.get(reelsToInsert[k].creator_id);
            if (nextId) reelsToInsert[k].creator_id = nextId;
          }
        };

        // Await dispatched write to server-side completion so the sender-deletion barrier cannot
        // release while PostgreSQL is still executing an upsert; abort checks stop subsequent chunks.
        let insertedRows: Array<{ id: string; instagram_media_id: string }> | null = null;
        let error: { code?: string; message?: string; details?: string } | null = null;
        for (let fkAttempt = 0; fkAttempt <= MAX_CREATOR_FK_RETRIES; fkAttempt++) {
          assertNoActiveDeletion();
          assertImportNotAborted(signal);
          const chunkRes = await supabase
            .from('saved_reels')
            .upsert(chunk, {
              onConflict: 'instagram_media_id',
              ignoreDuplicates: options?.ignoreDuplicates ?? false,
            })
            .select('id, instagram_media_id');
          assertImportNotAborted(signal);
          insertedRows =
            (chunkRes.data as Array<{ id: string; instagram_media_id: string }> | null) ?? null;
          error = chunkRes.error;
          if (
            error &&
            isCreatorForeignKeyViolation(error) &&
            options?.resolveMissingCreators &&
            fkAttempt < MAX_CREATOR_FK_RETRIES
          ) {
            await new Promise((r) => setTimeout(r, retryDelaysMs[fkAttempt] ?? 90));
            assertNoActiveDeletion();
            assertImportNotAborted(signal);
            const candidateIds = Array.from(new Set(chunk.map((c) => c.creator_id)));
            const remapped = await options.resolveMissingCreators(candidateIds);
            remapCreatorIds(remapped, i + CHUNK_SIZE, true);
            continue;
          }
          break;
        }

        if (error) {
          console.warn(
            `[Repository] Batch upsert chunk notice (${error.message}), falling back to item-by-item...`,
          );
          for (const item of [...chunk]) {
            assertNoActiveDeletion();
            assertImportNotAborted(signal);
            try {
              let insertedSingle: { id: string } | null = null;
              let singleErr: { code?: string; message?: string; details?: string } | null = null;
              for (
                let itemFkAttempt = 0;
                itemFkAttempt <= MAX_CREATOR_FK_RETRIES;
                itemFkAttempt++
              ) {
                assertNoActiveDeletion();
                assertImportNotAborted(signal);
                const singleRes = await supabase
                  .from('saved_reels')
                  .upsert(item, {
                    onConflict: 'instagram_media_id',
                    ignoreDuplicates: options?.ignoreDuplicates ?? false,
                  })
                  .select('id')
                  .maybeSingle();
                assertImportNotAborted(signal);
                insertedSingle = (singleRes.data as { id: string } | null) ?? null;
                singleErr = singleRes.error;
                if (
                  singleErr &&
                  isCreatorForeignKeyViolation(singleErr) &&
                  options?.resolveMissingCreators &&
                  itemFkAttempt < MAX_CREATOR_FK_RETRIES
                ) {
                  await new Promise((r) => setTimeout(r, retryDelaysMs[itemFkAttempt] ?? 90));
                  assertNoActiveDeletion();
                  assertImportNotAborted(signal);
                  const remapped = await options.resolveMissingCreators([item.creator_id]);
                  remapCreatorIds(remapped, i + CHUNK_SIZE, false);
                  continue;
                }
                break;
              }

              if (!singleErr && insertedSingle) {
                newlyImported++;
                continue;
              }

              if (!singleErr || isConflictError(singleErr)) {
                const reconciled = await reconcileConflictingArchiveItem(item);
                if (reconciled) {
                  continue;
                }
                console.error(`[Repository] Conflict unresolved for reel ${item.shortcode}`);
                failedCount++;
                failedShortcodes.push(item.shortcode);
                continue;
              }

              throw new Error(singleErr.message);
            } catch (itemErr: any) {
              if (
                itemErr instanceof SenderDeletionBarrierError ||
                itemErr instanceof ArchiveImportTimeoutError
              ) {
                throw itemErr;
              }
              console.error(
                `[Repository] Failed to upsert reel ${item.shortcode}:`,
                itemErr.message,
              );
              failedCount++;
              failedShortcodes.push(item.shortcode);
            }
          }
        } else {
          const insertedMediaIds = new Set(
            (insertedRows || []).map((row: any) => String(row.instagram_media_id)),
          );
          newlyImported += insertedMediaIds.size;
          if (insertedMediaIds.size < chunk.length) {
            const skippedItems = chunk.filter(
              (item) => !insertedMediaIds.has(item.instagram_media_id),
            );
            const matchedByMediaId = new Map<
              string,
              ReconcileRow & { instagram_sender_id: string | null }
            >();

            // Batch-fetch skipped media IDs in bounded .in() sub-batches to avoid N+1 reads
            const skippedMediaIds = Array.from(
              new Set(skippedItems.map((it) => it.instagram_media_id)),
            );
            for (let j = 0; j < skippedMediaIds.length; j += SKIPPED_LOOKUP_BATCH_SIZE) {
              assertImportNotAborted(signal);
              const subIds = skippedMediaIds.slice(j, j + SKIPPED_LOOKUP_BATCH_SIZE);
              const { data: existingSkipped, error: skipLookupErr } = await applyAbortSignal(
                supabase
                  .from('saved_reels')
                  .select(
                    'id, instagram_media_id, instagram_sender_id, saved_at, is_saved_on_instagram',
                  )
                  .in('instagram_media_id', subIds),
                signal,
              );
              assertImportNotAborted(signal);
              if (skipLookupErr) {
                console.warn(
                  `[Repository] Skipped archive-reel batch lookup (${subIds.length} ids) failed, falling back to per-item reconciliation:`,
                  skipLookupErr.message,
                );
                continue;
              }
              for (const row of existingSkipped || []) {
                matchedByMediaId.set(String(row.instagram_media_id), {
                  id: String(row.id),
                  instagram_media_id: String(row.instagram_media_id),
                  instagram_sender_id: row.instagram_sender_id
                    ? String(row.instagram_sender_id).trim() || null
                    : null,
                  saved_at: row.saved_at ? String(row.saved_at) : null,
                  is_saved_on_instagram: row.is_saved_on_instagram !== false,
                });
              }
            }

            for (const item of skippedItems) {
              assertImportNotAborted(signal);
              const incomingSender = item.instagram_sender_id
                ? String(item.instagram_sender_id).trim() || null
                : null;
              const matched = matchedByMediaId.get(item.instagram_media_id);
              if (matched) {
                if (matched.instagram_sender_id !== incomingSender) {
                  failedCount++;
                  failedShortcodes.push(item.shortcode);
                  continue;
                }
                const needsPromote =
                  item.is_saved_on_instagram !== false && matched.is_saved_on_instagram === false;
                const needsBackfill = Boolean(
                  options?.backfillMissingSavedAt &&
                  item.saved_at &&
                  shouldBackfillSavedAt(matched, item.saved_at),
                );
                if (!needsPromote && !needsBackfill) {
                  alreadyPresent++;
                  continue;
                }
                try {
                  const outcome = await applyArchiveRowUpgradeWithCas(matched, item);
                  if (!outcome.ok) {
                    failedCount++;
                    failedShortcodes.push(item.shortcode);
                  } else {
                    if (outcome.promoted) promotedToSaved++;
                    if (outcome.backfilled) savedAtBackfilled++;
                    alreadyPresent++;
                  }
                } catch (reconcileErr: any) {
                  if (
                    reconcileErr instanceof SenderDeletionBarrierError ||
                    reconcileErr instanceof ArchiveImportTimeoutError
                  ) {
                    throw reconcileErr;
                  }
                  console.error(
                    `[Repository] Failed to upgrade skipped reel ${item.shortcode}:`,
                    reconcileErr.message,
                  );
                  failedCount++;
                  failedShortcodes.push(item.shortcode);
                }
                continue;
              }

              try {
                const reconciled = await reconcileConflictingArchiveItem(item);
                if (!reconciled) {
                  failedCount++;
                  failedShortcodes.push(item.shortcode);
                }
              } catch (reconcileErr: any) {
                if (
                  reconcileErr instanceof SenderDeletionBarrierError ||
                  reconcileErr instanceof ArchiveImportTimeoutError
                ) {
                  throw reconcileErr;
                }
                console.error(
                  `[Repository] Failed to reconcile skipped reel ${item.shortcode}:`,
                  reconcileErr.message,
                );
                failedCount++;
                failedShortcodes.push(item.shortcode);
              }
            }
          }
        }
      }

      return {
        newlyImported,
        alreadyPresent,
        savedAtBackfilled,
        promotedToSaved,
        failedCount,
        failedShortcodes,
      };
    } finally {
      for (const sender of nonNullSenders) {
        Repository.untrackInFlightReelWrite(sender, inFlightPromise);
      }
      resolveInFlight();
      Repository.invalidateCreatorsCache();
    }
  }

  static async getReelsDueForReminder(options?: { senderId?: string }): Promise<SavedReel[]> {
    const now = new Date().toISOString();
    const cleanSender = options?.senderId ? String(options.senderId).trim() : undefined;
    const isStaging = isStagingEnvironment();
    if (isStaging && (!cleanSender || !isAuthorizedStagingTestSender(cleanSender))) {
      return [];
    }
    const claimableStatuses: ReminderDeliveryStatus[] = [
      'idle',
      'scheduled',
      'due',
      'retry_scheduled',
      'dispatching',
    ];

    if (!isSupabaseConfigured()) {
      return Array.from(memoryStore.reels.values())
        .filter((r) => {
          if (Boolean(r.is_staging_test) !== isStaging) {
            return false;
          }
          if (cleanSender && r.instagram_sender_id !== cleanSender) {
            return false;
          }
          if (r.watch_status !== 'watch_later' || !r.next_reminder_at || r.next_reminder_at > now) {
            return false;
          }
          const status = r.reminder_delivery_status || 'idle';
          if (!claimableStatuses.includes(status)) {
            return false;
          }
          if (r.reminder_claim_expires_at && r.reminder_claim_expires_at > now) {
            return false;
          }
          return true;
        })
        .sort((a, b) => Date.parse(a.next_reminder_at!) - Date.parse(b.next_reminder_at!))
        .map((r) => ({ ...r, creator: memoryStore.creators.get(r.creator_id) }));
    }

    const supabase = getSupabase();
    let query = supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('watch_status', 'watch_later')
      .eq('is_staging_test', isStaging)
      .lte('next_reminder_at', now)
      .in('reminder_delivery_status', claimableStatuses)
      .or(`reminder_claim_expires_at.is.null,reminder_claim_expires_at.lte.${now}`)
      .order('next_reminder_at', { ascending: true });

    if (cleanSender) {
      query = query.eq('instagram_sender_id', cleanSender);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(`Failed to fetch reminder due reels: ${error.message}`);
    }

    return (data || []) as SavedReel[];
  }

  /**
   * Returns the earliest pending reminder or awaiting-choice wake timestamp for a specific Instagram sender,
   * factoring in any active claim lease expiry so stalled deliveries can be recovered promptly.
   */
  static async getNextScheduledReminderForSender(
    senderId: string,
  ): Promise<NextScheduledReminderInfo | null> {
    const cleanSender = String(senderId || '').trim();
    if (!cleanSender) return null;
    const isStaging = isStagingEnvironment();
    if (isStaging && !isAuthorizedStagingTestSender(cleanSender)) {
      return null;
    }

    const claimableStatuses: ReminderDeliveryStatus[] = [
      'idle',
      'scheduled',
      'due',
      'retry_scheduled',
      'dispatching',
    ];
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const pickEarliestCandidate = (
      reminderCandidates: Array<{
        id: string;
        next_reminder_at?: string | null;
        reminder_claim_expires_at?: string | null;
        schedule_revision?: string | number;
      }>,
      awaitingCandidates: Array<{
        id: string;
        awaiting_reminder_choice_until?: string | null;
        schedule_revision?: string | number;
      }>,
    ): NextScheduledReminderInfo | null => {
      let best: NextScheduledReminderInfo | null = null;
      for (const row of reminderCandidates) {
        if (!row.next_reminder_at) continue;
        const dueMs = Date.parse(row.next_reminder_at);
        if (Number.isNaN(dueMs)) continue;
        const leaseExpiryMs = row.reminder_claim_expires_at
          ? Date.parse(row.reminder_claim_expires_at)
          : Number.NaN;
        const effectiveWakeMs =
          !Number.isNaN(leaseExpiryMs) && leaseExpiryMs > nowMs
            ? Math.max(dueMs, leaseExpiryMs)
            : dueMs;
        if (!best || effectiveWakeMs < best.nextWakeAtMs) {
          best = {
            id: row.id,
            nextReminderAt: row.next_reminder_at,
            nextWakeAtMs: effectiveWakeMs,
            scheduleRevision: row.schedule_revision ?? null,
            kind: 'reminder',
          };
        }
      }
      for (const row of awaitingCandidates) {
        if (!row.awaiting_reminder_choice_until) continue;
        const choiceMs = Date.parse(row.awaiting_reminder_choice_until);
        if (Number.isNaN(choiceMs)) continue;
        if (!best || choiceMs < best.nextWakeAtMs) {
          best = {
            id: row.id,
            nextReminderAt: row.awaiting_reminder_choice_until,
            nextWakeAtMs: choiceMs,
            scheduleRevision: row.schedule_revision ?? null,
            kind: 'awaiting_choice',
          };
        }
      }
      return best;
    };

    if (!isSupabaseConfigured()) {
      const senderReels = Array.from(memoryStore.reels.values()).filter(
        (r) =>
          r.instagram_sender_id === cleanSender &&
          r.watch_status === 'watch_later' &&
          Boolean(r.is_staging_test) === isStaging,
      );
      const reminderCandidates = senderReels.filter(
        (r) =>
          r.next_reminder_at && claimableStatuses.includes(r.reminder_delivery_status || 'idle'),
      );
      const awaitingCandidates = senderReels.filter((r) =>
        Boolean(r.awaiting_reminder_choice_until),
      );
      return pickEarliestCandidate(reminderCandidates, awaitingCandidates);
    }

    const supabase = getSupabase();
    const [unleasedRes, leasedRes, awaitingRes] = await Promise.all([
      supabase
        .from('saved_reels')
        .select('id, next_reminder_at, reminder_claim_expires_at, schedule_revision')
        .eq('instagram_sender_id', cleanSender)
        .eq('watch_status', 'watch_later')
        .eq('is_staging_test', isStaging)
        .not('next_reminder_at', 'is', null)
        .in('reminder_delivery_status', claimableStatuses)
        .or(`reminder_claim_expires_at.is.null,reminder_claim_expires_at.lte.${nowIso}`)
        .order('next_reminder_at', { ascending: true })
        .limit(10),
      supabase
        .from('saved_reels')
        .select('id, next_reminder_at, reminder_claim_expires_at, schedule_revision')
        .eq('instagram_sender_id', cleanSender)
        .eq('watch_status', 'watch_later')
        .eq('is_staging_test', isStaging)
        .not('next_reminder_at', 'is', null)
        .in('reminder_delivery_status', claimableStatuses)
        .gt('reminder_claim_expires_at', nowIso)
        .order('reminder_claim_expires_at', { ascending: true })
        .limit(10),
      supabase
        .from('saved_reels')
        .select('id, awaiting_reminder_choice_until, schedule_revision')
        .eq('instagram_sender_id', cleanSender)
        .eq('watch_status', 'watch_later')
        .eq('is_staging_test', isStaging)
        .not('awaiting_reminder_choice_until', 'is', null)
        .order('awaiting_reminder_choice_until', { ascending: true })
        .limit(5),
    ]);

    const firstError = unleasedRes.error || leasedRes.error || awaitingRes.error;
    if (firstError) {
      throw new Error(
        `Failed to query next scheduled reminder for sender ${cleanSender}: ${firstError.message}`,
      );
    }

    const combinedReminders = new Map<string, SavedReel>();
    for (const row of (unleasedRes.data || []) as SavedReel[]) {
      combinedReminders.set(row.id, row);
    }
    for (const row of (leasedRes.data || []) as SavedReel[]) {
      combinedReminders.set(row.id, row);
    }
    return pickEarliestCandidate(
      Array.from(combinedReminders.values()),
      (awaitingRes.data || []) as SavedReel[],
    );
  }

  /**
   * Atomically acquires a time-bounded lease for dispatching a due reminder.
   * Only one worker instance can acquire the claim while the lease is active;
   * expired leases are automatically recoverable after worker crashes.
   */
  static async claimDueReminder(
    id: string,
    expectedNextReminderAt: string,
    leaseSeconds = 120,
  ): Promise<{ claimed: boolean; claimToken?: string; reel?: SavedReel }> {
    const nowMs = Date.now();
    const claimedAt = new Date(nowMs).toISOString();
    const claimExpiresAt = new Date(nowMs + Math.max(0.01, leaseSeconds) * 1000).toISOString();
    const claimToken = randomUUID();
    const claimableStatuses: ReminderDeliveryStatus[] = [
      'idle',
      'scheduled',
      'due',
      'retry_scheduled',
      'dispatching',
    ];

    const isStaging = isStagingEnvironment();
    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(id);
      if (
        !reel ||
        Boolean(reel.is_staging_test) !== isStaging ||
        (isStaging && !isAuthorizedStagingTestSender(reel.instagram_sender_id)) ||
        reel.watch_status !== 'watch_later' ||
        !reel.next_reminder_at
      ) {
        return { claimed: false };
      }
      const dueMs = new Date(reel.next_reminder_at).getTime();
      const expMs = new Date(expectedNextReminderAt).getTime();
      if (Number.isNaN(dueMs) || Number.isNaN(expMs) || dueMs !== expMs || dueMs > nowMs) {
        return { claimed: false };
      }
      const status = reel.reminder_delivery_status || 'idle';
      if (!claimableStatuses.includes(status)) {
        return { claimed: false };
      }
      if (reel.reminder_claim_expires_at && reel.reminder_claim_expires_at > claimedAt) {
        return { claimed: false };
      }

      reel.reminder_delivery_status = 'dispatching';
      reel.reminder_claim_token = claimToken;
      reel.reminder_claimed_at = claimedAt;
      reel.reminder_claim_expires_at = claimExpiresAt;
      reel.reminder_attempt_count = (reel.reminder_attempt_count || 0) + 1;
      reel.updated_at = claimedAt;
      return {
        claimed: true,
        claimToken,
        reel: { ...reel, creator: memoryStore.creators.get(reel.creator_id) },
      };
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('claim_due_reminder', {
      p_reel_id: id,
      p_expected_next_reminder_at: expectedNextReminderAt,
      p_lease_seconds: Math.max(0.01, leaseSeconds),
      p_is_staging_test: isStaging,
    });

    if (error) {
      throw new Error(`Failed to claim due reminder: ${error.message}`);
    }

    if (!Array.isArray(data) || data.length === 0) {
      return { claimed: false };
    }

    const claimedReel = data[0] as SavedReel;
    if (isStaging && !isAuthorizedStagingTestSender(claimedReel.instagram_sender_id)) {
      if (claimedReel.reminder_claim_token) {
        await Repository.releaseReminderClaim(
          claimedReel.id,
          claimedReel.reminder_claim_token,
          'scheduled',
          { decrementAttempt: true },
        ).catch(() => {});
      }
      return { claimed: false };
    }
    if (claimedReel.creator_id) {
      const { data: creator } = await supabase
        .from('creators')
        .select('*')
        .eq('id', claimedReel.creator_id)
        .maybeSingle();
      if (creator) {
        claimedReel.creator = creator as Creator;
      }
    }

    return {
      claimed: true,
      claimToken: claimedReel.reminder_claim_token || undefined,
      reel: claimedReel,
    };
  }

  /**
   * Releases an active reminder claim without advancing delivery count (e.g., if skipped before send).
   */
  static async releaseReminderClaim(
    id: string,
    claimToken: string,
    status: ReminderDeliveryStatus = 'scheduled',
    options?: { decrementAttempt?: boolean },
  ): Promise<boolean> {
    const decrementAttempt = Boolean(options?.decrementAttempt);
    const now = new Date().toISOString();
    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(id);
      if (!reel || reel.reminder_claim_token !== claimToken) return false;
      reel.reminder_delivery_status = status;
      reel.reminder_claim_token = null;
      reel.reminder_claimed_at = null;
      reel.reminder_claim_expires_at = null;
      if (decrementAttempt) {
        reel.reminder_attempt_count = Math.max(0, (reel.reminder_attempt_count || 0) - 1);
      }
      reel.updated_at = now;
      if (reel.instagram_sender_id) {
        await notifyReminderScheduleChanged({
          senderId: reel.instagram_sender_id,
          reason: `release_reminder_claim_${status}`,
          reelId: reel.id,
          nextReminderAt: reel.next_reminder_at ?? null,
        });
      }
      return true;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('release_reminder_claim', {
      p_id: id,
      p_claim_token: claimToken,
      p_status: status,
      p_decrement_attempt: decrementAttempt,
    });

    if (error) {
      throw new Error(`Failed to release reminder claim: ${error.message}`);
    }
    const released = Boolean(data);
    if (released) {
      const { data: row } = await supabase
        .from('saved_reels')
        .select('instagram_sender_id, next_reminder_at')
        .eq('id', id)
        .eq('is_staging_test', isStagingEnvironment())
        .maybeSingle();
      const releasedSender = (row as { instagram_sender_id?: string | null } | null)
        ?.instagram_sender_id;
      if (releasedSender) {
        await notifyReminderScheduleChanged({
          senderId: releasedSender,
          reason: `release_reminder_claim_${status}`,
          reelId: id,
          nextReminderAt:
            (row as { next_reminder_at?: string | null } | null)?.next_reminder_at ?? null,
        });
      }
    }
    return released;
  }

  /**
   * Records a non-delivered reminder outcome (blocked by 24h window, retry scheduled,
   * permanent failure, or ambiguous send outcome) while preserving the saved reel.
   */
  static async recordReminderDeliveryOutcome(
    id: string,
    claimToken: string,
    outcome: {
      status: 'window_blocked' | 'retry_scheduled' | 'failed' | 'ambiguous';
      errorCategory: string;
      errorMessage?: string;
      nextRetryAt?: string | null;
      expectedNextReminderAt?: string | null;
    },
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const nextReminderAt =
      outcome.status === 'retry_scheduled' ? (outcome.nextRetryAt ?? null) : null;
    const sanitizedError = outcome.errorMessage ? outcome.errorMessage.slice(0, 500) : null;

    const isStaging = isStagingEnvironment();
    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(id);
      if (
        !reel ||
        Boolean(reel.is_staging_test) !== isStaging ||
        reel.watch_status !== 'watch_later' ||
        reel.reminder_claim_token !== claimToken
      ) {
        return false;
      }
      if (
        outcome.expectedNextReminderAt !== undefined &&
        (reel.next_reminder_at ?? null) !== (outcome.expectedNextReminderAt ?? null)
      ) {
        return false;
      }
      reel.reminder_delivery_status = outcome.status;
      reel.reminder_last_error_category = outcome.errorCategory;
      reel.reminder_last_error = sanitizedError;
      reel.next_reminder_at = nextReminderAt;
      reel.reminder_claim_token = null;
      reel.reminder_claimed_at = null;
      reel.reminder_claim_expires_at = null;
      reel.updated_at = now;
      if (reel.instagram_sender_id) {
        await notifyReminderScheduleChanged({
          senderId: reel.instagram_sender_id,
          reason: `delivery_${outcome.status}`,
          reelId: reel.id,
          nextReminderAt,
        });
      }
      return true;
    }

    const supabase = getSupabase();
    let query = supabase
      .from('saved_reels')
      .update({
        reminder_delivery_status: outcome.status,
        reminder_last_error_category: outcome.errorCategory,
        reminder_last_error: sanitizedError,
        next_reminder_at: nextReminderAt,
        reminder_claim_token: null,
        reminder_claimed_at: null,
        reminder_claim_expires_at: null,
        updated_at: now,
      })
      .eq('id', id)
      .eq('is_staging_test', isStaging)
      .eq('watch_status', 'watch_later')
      .eq('reminder_claim_token', claimToken);

    if (outcome.expectedNextReminderAt !== undefined) {
      query =
        outcome.expectedNextReminderAt === null
          ? query.is('next_reminder_at', null)
          : query.eq('next_reminder_at', outcome.expectedNextReminderAt);
    }

    const { data, error } = await query.select('id, instagram_sender_id');

    if (error) {
      throw new Error(`Failed to record reminder delivery outcome: ${error.message}`);
    }
    if (Array.isArray(data) && data.length > 0) {
      const updatedSender = (data[0] as { instagram_sender_id?: string | null })
        ?.instagram_sender_id;
      if (updatedSender) {
        await notifyReminderScheduleChanged({
          senderId: updatedSender,
          reason: `delivery_${outcome.status}`,
          reelId: id,
          nextReminderAt,
        });
      }
      return true;
    }
    return false;
  }

  /**
   * Updates a reel's reminder schedule and resets choice expiration.
   * @param nextReminderAt ISO timestamp string for the next reminder, or null to clear the due schedule (one-time reminder completion).
   */
  static async updateReminderSchedule(
    id: string,
    nextReminderAt: string | null,
    intervalSeconds?: number,
    options?: {
      expectedNextReminderAt?: string | null;
      expectedIntervalSeconds?: number | null;
      expectedIntervalHours?: number | null;
      expectedUpdatedAt?: string | null;
      expectedWatchStatus?: WatchStatus;
      expectedAwaitingReminderChoiceUntil?: string | null;
      expectedClaimToken?: string;
      newCreatorId?: string;
      preserveScheduleRevision?: boolean;
      lastRemindedAt?: string | null;
    },
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const isStaging = isStagingEnvironment();
    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(id);
      if (!reel || Boolean(reel.is_staging_test) !== isStaging) return false;
      if (options) {
        if (
          options.expectedNextReminderAt !== undefined &&
          (reel.next_reminder_at ?? null) !== (options.expectedNextReminderAt ?? null)
        ) {
          return false;
        }
        if (
          options.expectedIntervalSeconds !== undefined &&
          (reel.reminder_interval_seconds ?? null) !== (options.expectedIntervalSeconds ?? null)
        ) {
          return false;
        }
        if (
          options.expectedIntervalHours !== undefined &&
          (reel.reminder_interval_hours ?? null) !== (options.expectedIntervalHours ?? null)
        ) {
          return false;
        }
        if (
          options.expectedUpdatedAt !== undefined &&
          (reel.updated_at ?? null) !== (options.expectedUpdatedAt ?? null)
        ) {
          return false;
        }
        if (
          options.expectedWatchStatus !== undefined &&
          reel.watch_status !== options.expectedWatchStatus
        ) {
          return false;
        }
        if (
          options.expectedAwaitingReminderChoiceUntil !== undefined &&
          (reel.awaiting_reminder_choice_until ?? null) !==
            (options.expectedAwaitingReminderChoiceUntil ?? null)
        ) {
          return false;
        }
        if (
          options.expectedClaimToken !== undefined &&
          reel.reminder_claim_token !== options.expectedClaimToken
        ) {
          return false;
        }
      }
      reel.next_reminder_at = nextReminderAt;
      reel.watch_status = 'watch_later';
      reel.awaiting_reminder_choice_until = null;
      reel.reminder_delivery_status = nextReminderAt ? 'scheduled' : 'idle';
      reel.reminder_claim_token = null;
      reel.reminder_claimed_at = null;
      reel.reminder_claim_expires_at = null;
      reel.reminder_attempt_count = 0;
      reel.reminder_last_error_category = null;
      reel.reminder_last_error = null;
      reel.updated_at = now;
      if (!options?.preserveScheduleRevision) {
        reel.schedule_revision = nextScheduleRevisionString(reel.schedule_revision);
      }
      if (options?.lastRemindedAt !== undefined) {
        reel.last_reminded_at = options.lastRemindedAt;
      }
      if (options?.newCreatorId) {
        reel.creator_id = options.newCreatorId;
      }
      if (intervalSeconds) {
        reel.reminder_interval_seconds = intervalSeconds;
        reel.reminder_interval_hours = Math.round(intervalSeconds / 3600);
      }
      if (reel.instagram_sender_id) {
        await notifyReminderScheduleChanged({
          senderId: reel.instagram_sender_id,
          reason: 'update_reminder_schedule',
          reelId: reel.id,
          nextReminderAt,
        });
      }
      return true;
    }

    const supabase = getSupabase();
    let currentScheduleRevision: string | null = null;
    if (!options?.preserveScheduleRevision) {
      const { data: revRow, error: revErr } = await supabase
        .from('saved_reels')
        .select('schedule_revision')
        .eq('id', id)
        .maybeSingle();
      if (revErr) {
        throw new Error(`Supabase updateReminderSchedule revision check failed: ${revErr.message}`);
      }
      if (!revRow) return false;
      const parsedRev = parseScheduleRevision(revRow.schedule_revision);
      if (parsedRev === null) {
        throw new Error('Supabase updateReminderSchedule encountered invalid schedule_revision');
      }
      currentScheduleRevision = parsedRev.toString();
    }

    const updatePayload: Record<string, any> = {
      next_reminder_at: nextReminderAt,
      watch_status: 'watch_later',
      awaiting_reminder_choice_until: null,
      reminder_delivery_status: nextReminderAt ? 'scheduled' : 'idle',
      reminder_claim_token: null,
      reminder_claimed_at: null,
      reminder_claim_expires_at: null,
      reminder_attempt_count: 0,
      reminder_last_error_category: null,
      reminder_last_error: null,
      updated_at: now,
    };
    if (currentScheduleRevision !== null) {
      updatePayload.schedule_revision = nextScheduleRevisionString(currentScheduleRevision);
    }
    if (options?.lastRemindedAt !== undefined) {
      updatePayload.last_reminded_at = options.lastRemindedAt;
    }
    if (options?.newCreatorId) {
      updatePayload.creator_id = options.newCreatorId;
    }
    if (intervalSeconds) {
      updatePayload.reminder_interval_seconds = intervalSeconds;
      updatePayload.reminder_interval_hours = Math.round(intervalSeconds / 3600);
    }

    let query = supabase
      .from('saved_reels')
      .update(updatePayload)
      .eq('id', id)
      .eq('is_staging_test', isStaging);
    if (options) {
      if (options.expectedNextReminderAt !== undefined) {
        query =
          options.expectedNextReminderAt === null
            ? query.is('next_reminder_at', null)
            : query.eq('next_reminder_at', options.expectedNextReminderAt);
      }
      if (options.expectedIntervalSeconds !== undefined) {
        query =
          options.expectedIntervalSeconds === null
            ? query.is('reminder_interval_seconds', null)
            : query.eq('reminder_interval_seconds', options.expectedIntervalSeconds);
      }
      if (options.expectedIntervalHours !== undefined) {
        query =
          options.expectedIntervalHours === null
            ? query.is('reminder_interval_hours', null)
            : query.eq('reminder_interval_hours', options.expectedIntervalHours);
      }
      if (options.expectedUpdatedAt !== undefined) {
        query =
          options.expectedUpdatedAt === null
            ? query.is('updated_at', null)
            : query.eq('updated_at', options.expectedUpdatedAt);
      }
      if (options.expectedWatchStatus !== undefined) {
        query = query.eq('watch_status', options.expectedWatchStatus);
      }
      if (options.expectedAwaitingReminderChoiceUntil !== undefined) {
        query =
          options.expectedAwaitingReminderChoiceUntil === null
            ? query.is('awaiting_reminder_choice_until', null)
            : query.eq(
                'awaiting_reminder_choice_until',
                options.expectedAwaitingReminderChoiceUntil,
              );
      }
      if (options.expectedClaimToken !== undefined) {
        query = query.eq('reminder_claim_token', options.expectedClaimToken);
      }
    }
    if (currentScheduleRevision !== null) {
      query = query.eq('schedule_revision', currentScheduleRevision);
    }

    const { data, error } = await query.select('id, instagram_sender_id');
    if (error) {
      throw new Error(`Supabase updateReminderSchedule failed: ${error.message}`);
    }
    if (Array.isArray(data) && data.length > 0) {
      const updatedSender = (data[0] as { instagram_sender_id?: string | null })
        ?.instagram_sender_id;
      if (updatedSender) {
        await notifyReminderScheduleChanged({
          senderId: updatedSender,
          reason: 'update_reminder_schedule',
          reelId: id,
          nextReminderAt,
        });
      }
      return true;
    }
    return false;
  }

  static async getActiveAwaitingReelForSender(senderId: string): Promise<SavedReel | null> {
    const isStaging = isStagingEnvironment();
    if (!isSupabaseConfigured()) {
      const match = Array.from(memoryStore.reels.values())
        .filter(
          (r) =>
            r.instagram_sender_id === senderId &&
            r.watch_status === 'watch_later' &&
            Boolean(r.is_staging_test) === isStaging &&
            r.awaiting_reminder_choice_until,
        )
        .sort(
          (a, b) =>
            new Date(b.updated_at || b.created_at).getTime() -
            new Date(a.updated_at || a.created_at).getTime(),
        )[0];
      return match ? { ...match, creator: memoryStore.creators.get(match.creator_id) } : null;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('instagram_sender_id', senderId)
      .eq('watch_status', 'watch_later')
      .eq('is_staging_test', isStaging)
      .not('awaiting_reminder_choice_until', 'is', null)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to fetch active awaiting reel for sender: ${error.message}`);
    }

    return (data as SavedReel) || null;
  }

  static async getLastReelForInstagramSender(
    senderId: string,
    options?: { includeUnattributedFallback?: boolean },
  ): Promise<SavedReel | null> {
    const trimmedSender = String(senderId || '').trim();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    if (!trimmedSender && !allowUnattributedFallback) {
      return null;
    }

    const isStaging = isStagingEnvironment();
    if (!isSupabaseConfigured()) {
      const activeWatchLater = Array.from(memoryStore.reels.values()).filter(
        (r) => r.watch_status === 'watch_later' && Boolean(r.is_staging_test) === isStaging,
      );
      let candidates = trimmedSender
        ? activeWatchLater.filter((r) => r.instagram_sender_id === trimmedSender)
        : [];

      // Unattributed fallback is strictly opt-in (admin workflow only) so webhook senders cannot access other queues
      if (allowUnattributedFallback && candidates.length === 0) {
        candidates = activeWatchLater.filter((r) => !r.instagram_sender_id);
      }

      if (candidates.length === 0) {
        return null;
      }

      const ordered = sortWatchLaterReelsMostRecentFirst(
        candidates.map((r) => ({
          ...r,
          creator: memoryStore.creators.get(r.creator_id) || r.creator,
        })),
      );
      return ordered[0] || null;
    }

    const supabase = getSupabase();
    if (trimmedSender) {
      const { data: senderCandidates, error } = await supabase
        .from('saved_reels')
        .select('*, creator:creators(*)')
        .eq('instagram_sender_id', trimmedSender)
        .eq('watch_status', 'watch_later')
        .eq('is_staging_test', isStaging)
        .order('updated_at', { ascending: false })
        .order('last_reminded_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(25);
      if (error) {
        throw new Error(`Failed to fetch last Watch Later reel for sender: ${error.message}`);
      }
      if (senderCandidates && senderCandidates.length > 0) {
        return sortWatchLaterReelsMostRecentFirst(senderCandidates as SavedReel[])[0] || null;
      }
    }

    if (!allowUnattributedFallback) {
      return null;
    }

    // Opt-in fallback strictly scoped to unattributed active Watch Later reels
    const { data: fallbackCandidates, error: fbErr } = await supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('watch_status', 'watch_later')
      .or('instagram_sender_id.is.null,instagram_sender_id.eq.')
      .order('updated_at', { ascending: false })
      .order('last_reminded_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(25);
    if (fbErr) {
      throw new Error(`Failed to fetch fallback Watch Later reel: ${fbErr.message}`);
    }
    if (!fallbackCandidates || fallbackCandidates.length === 0) {
      return null;
    }
    return sortWatchLaterReelsMostRecentFirst(fallbackCandidates as SavedReel[])[0] || null;
  }

  /**
   * Fetches all active Watch Later reels for an Instagram sender,
   * Fetches active Watch Later reels for a specific Instagram sender,
   * sorted with soonest upcoming reminders first. By default, restricts to upcoming future reminders.
   */
  static async getActiveWatchLaterReelsForSender(
    senderId: string,
    options?: {
      limit?: number;
      includeUnattributedFallback?: boolean;
      upcomingOnly?: boolean;
      now?: Date;
    },
  ): Promise<SavedReel[]> {
    const trimmedSender = String(senderId || '').trim();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    const upcomingOnly = options?.upcomingOnly ?? true;
    const now = options?.now ?? new Date();
    const nowIso = now.toISOString();
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 100));

    if (!trimmedSender && !allowUnattributedFallback) {
      return [];
    }

    const isStaging = isStagingEnvironment();
    if (!isSupabaseConfigured()) {
      const activeWatchLater = Array.from(memoryStore.reels.values()).filter((r) => {
        if (r.watch_status !== 'watch_later') return false;
        if (Boolean(r.is_staging_test) !== isStaging) return false;
        if (upcomingOnly) {
          if (!r.next_reminder_at) return false;
          const reminderMs = new Date(r.next_reminder_at).getTime();
          if (Number.isNaN(reminderMs) || reminderMs <= now.getTime()) return false;
        }
        return true;
      });
      let candidates = trimmedSender
        ? activeWatchLater.filter((r) => r.instagram_sender_id === trimmedSender)
        : [];

      if (allowUnattributedFallback && candidates.length === 0) {
        candidates = activeWatchLater.filter((r) => !r.instagram_sender_id);
      }

      const attached = candidates.map((r) => ({
        ...r,
        creator: memoryStore.creators.get(r.creator_id) || r.creator,
      }));

      return sortWatchLaterQueueReels(attached).slice(0, limit);
    }

    const supabase = getSupabase();
    if (trimmedSender) {
      let query = supabase
        .from('saved_reels')
        .select('*, creator:creators(*)')
        .eq('watch_status', 'watch_later')
        .eq('is_staging_test', isStaging)
        .eq('instagram_sender_id', trimmedSender);

      if (upcomingOnly) {
        query = query.not('next_reminder_at', 'is', null).gt('next_reminder_at', nowIso);
      }

      const { data: senderData, error: senderError } = await query
        .order('next_reminder_at', { ascending: true, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(limit);

      if (senderError) {
        throw new Error(`Failed to fetch Watch Later queue for sender: ${senderError.message}`);
      }
      if (senderData && senderData.length > 0) {
        return sortWatchLaterQueueReels(senderData as SavedReel[]);
      }
    }

    if (!allowUnattributedFallback) {
      return [];
    }

    let fallbackQuery = supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('watch_status', 'watch_later')
      .or('instagram_sender_id.is.null,instagram_sender_id.eq.');

    if (upcomingOnly) {
      fallbackQuery = fallbackQuery
        .not('next_reminder_at', 'is', null)
        .gt('next_reminder_at', nowIso);
    }

    const { data: fallbackData, error: fallbackError } = await fallbackQuery
      .order('next_reminder_at', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(limit);

    if (fallbackError) {
      throw new Error(`Failed to fetch fallback Watch Later queue: ${fallbackError.message}`);
    }

    return sortWatchLaterQueueReels((fallbackData || []) as SavedReel[]);
  }

  static async recordReminderSent(
    id: string,
    nextReminderAt: string | null,
    options?: {
      expectedNextReminderAt?: string | null;
      expectedIntervalSeconds?: number | null;
      expectedIntervalHours?: number | null;
      claimToken?: string;
    },
  ): Promise<boolean> {
    const now = new Date().toISOString();
    const isStaging = isStagingEnvironment();

    const isSameInstant = (a: string | null | undefined, b: string | null | undefined): boolean => {
      const normA = a ?? null;
      const normB = b ?? null;
      if (normA === null || normB === null) return normA === normB;
      const timeA = new Date(normA).getTime();
      const timeB = new Date(normB).getTime();
      return !isNaN(timeA) && !isNaN(timeB) && timeA === timeB;
    };

    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(id);
      if (reel && Boolean(reel.is_staging_test) === isStaging) {
        if (
          options?.expectedNextReminderAt !== undefined &&
          !isSameInstant(reel.next_reminder_at, options.expectedNextReminderAt)
        ) {
          return false;
        }
        if (
          options?.expectedIntervalSeconds !== undefined &&
          (reel.reminder_interval_seconds ?? null) !== (options.expectedIntervalSeconds ?? null)
        ) {
          return false;
        }
        if (
          options?.expectedIntervalHours !== undefined &&
          (reel.reminder_interval_hours ?? null) !== (options.expectedIntervalHours ?? null)
        ) {
          return false;
        }
        if (options?.claimToken && reel.reminder_claim_token !== options.claimToken) {
          return false;
        }
        reel.reminders_sent_count = (reel.reminders_sent_count || 0) + 1;
        reel.last_reminded_at = now;
        reel.next_reminder_at = nextReminderAt;
        reel.reminder_delivery_status = nextReminderAt ? 'scheduled' : 'delivered';
        reel.reminder_claim_token = null;
        reel.reminder_claimed_at = null;
        reel.reminder_claim_expires_at = null;
        reel.reminder_attempt_count = 0;
        reel.reminder_last_error_category = null;
        reel.reminder_last_error = null;
        reel.updated_at = now;
        if (reel.instagram_sender_id) {
          await notifyReminderScheduleChanged({
            senderId: reel.instagram_sender_id,
            reason: 'record_reminder_sent',
            reelId: reel.id,
            nextReminderAt,
          });
        }
        return true;
      }
      return false;
    }

    const supabase = getSupabase();
    // fetch current count and check expected reminder schedule
    const { data: current, error: getErr } = await supabase
      .from('saved_reels')
      .select(
        'reminders_sent_count, next_reminder_at, reminder_interval_seconds, reminder_interval_hours',
      )
      .eq('id', id)
      .maybeSingle();
    if (getErr) throw new Error(`Failed to fetch current reminder state: ${getErr.message}`);
    if (!current) return false;
    if (
      options?.expectedNextReminderAt !== undefined &&
      !isSameInstant(current.next_reminder_at, options.expectedNextReminderAt)
    ) {
      // Missing or superseded schedule: not a persistence error, leave newer schedule untouched
      return false;
    }
    if (
      options?.expectedIntervalSeconds !== undefined &&
      (current.reminder_interval_seconds ?? null) !== (options.expectedIntervalSeconds ?? null)
    ) {
      return false;
    }
    if (
      options?.expectedIntervalHours !== undefined &&
      (current.reminder_interval_hours ?? null) !== (options.expectedIntervalHours ?? null)
    ) {
      return false;
    }
    const newCount = (current.reminders_sent_count || 0) + 1;

    let upQuery = supabase
      .from('saved_reels')
      .update({
        reminders_sent_count: newCount,
        last_reminded_at: now,
        next_reminder_at: nextReminderAt,
        reminder_delivery_status: nextReminderAt ? 'scheduled' : 'delivered',
        reminder_claim_token: null,
        reminder_claimed_at: null,
        reminder_claim_expires_at: null,
        reminder_attempt_count: 0,
        reminder_last_error_category: null,
        reminder_last_error: null,
        updated_at: now,
      })
      .eq('id', id)
      .eq('is_staging_test', isStaging);
    if (options?.claimToken) {
      upQuery = upQuery.eq('reminder_claim_token', options.claimToken);
    }
    if (options?.expectedNextReminderAt !== undefined) {
      upQuery =
        current.next_reminder_at === null
          ? upQuery.is('next_reminder_at', null)
          : upQuery.eq('next_reminder_at', current.next_reminder_at);
    }
    if (options?.expectedIntervalSeconds !== undefined) {
      upQuery =
        current.reminder_interval_seconds === null
          ? upQuery.is('reminder_interval_seconds', null)
          : upQuery.eq('reminder_interval_seconds', current.reminder_interval_seconds);
    }
    if (options?.expectedIntervalHours !== undefined) {
      upQuery =
        current.reminder_interval_hours === null
          ? upQuery.is('reminder_interval_hours', null)
          : upQuery.eq('reminder_interval_hours', current.reminder_interval_hours);
    }
    const { data, error: upErr } = await upQuery.select('id, instagram_sender_id');
    if (upErr) throw new Error(`Failed to update reminder record: ${upErr.message}`);
    if (Array.isArray(data) && data.length > 0) {
      const updatedSender = (data[0] as { instagram_sender_id?: string | null })
        ?.instagram_sender_id;
      if (updatedSender) {
        await notifyReminderScheduleChanged({
          senderId: updatedSender,
          reason: 'record_reminder_sent',
          reelId: id,
          nextReminderAt,
        });
      }
      return true;
    }
    return false;
  }

  /**
   * Cancels a recently added Watch Later reel for an Instagram sender (e.g. if sent by mistake).
   * For items sent directly to the bot (`is_saved_on_instagram === false`), the row is permanently deleted.
   * For items from Instagram saved posts, it reverts `watch_status` to `'unwatched'` and clears reminders.
   */
  static async cancelRecentAdditionForSender(
    senderId: string,
    options?: {
      targetCreator?: string;
      targetReelId?: string;
      includeUnattributedFallback?: boolean;
    },
  ): Promise<{ cancelledReel: SavedReel; action: 'deleted' | 'reverted' } | null> {
    const trimmedSender = String(senderId || '').trim();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    if (!trimmedSender && !allowUnattributedFallback) return null;

    const targetCreator = options?.targetCreator?.trim()?.toLowerCase();
    const targetReelId = options?.targetReelId;
    const isStaging = isStagingEnvironment();

    const result = await (async (): Promise<{
      cancelledReel: SavedReel;
      action: 'deleted' | 'reverted';
    } | null> => {
      if (!isSupabaseConfigured()) {
        const matchesTarget = (r: SavedReel): boolean => {
          if (Boolean(r.is_staging_test) !== isStaging) return false;
          if (targetReelId) return r.id === targetReelId;
          if (targetCreator) {
            const creator = memoryStore.creators.get(r.creator_id);
            return String(creator?.username || '').toLowerCase() === targetCreator;
          }
          return true;
        };

        let candidates = Array.from(memoryStore.reels.values()).filter(
          (r) =>
            r.watch_status === 'watch_later' &&
            r.instagram_sender_id === trimmedSender &&
            matchesTarget(r),
        );
        if (!targetReelId && !targetCreator) {
          const latestId = memoryStore.latestAdditionReelIdBySender.get(trimmedSender);
          if (latestId && memoryStore.reels.get(latestId)?.watch_status === 'watch_later') {
            candidates = candidates.filter((r) => r.id === latestId);
          }
        }
        if (allowUnattributedFallback && candidates.length === 0) {
          candidates = Array.from(memoryStore.reels.values()).filter(
            (r) => r.watch_status === 'watch_later' && !r.instagram_sender_id && matchesTarget(r),
          );
          if (!targetReelId && !targetCreator) {
            const latestUnattributedId =
              memoryStore.latestAdditionReelIdBySender.get('__unattributed__');
            if (
              latestUnattributedId &&
              memoryStore.reels.get(latestUnattributedId)?.watch_status === 'watch_later'
            ) {
              candidates = candidates.filter((r) => r.id === latestUnattributedId);
            }
          }
        }
        if (candidates.length === 0) return null;

        candidates.sort((a, b) => {
          const timeB = new Date(b.created_at || b.first_detected_at || 0).getTime();
          const timeA = new Date(a.created_at || a.first_detected_at || 0).getTime();
          if (timeB !== timeA) return timeB - timeA;
          return String(b.id || '').localeCompare(String(a.id || ''));
        });
        const target = {
          ...candidates[0],
          creator: memoryStore.creators.get(candidates[0].creator_id),
        };
        const now = new Date().toISOString();

        const stored = memoryStore.reels.get(target.id);
        if (!stored || stored.watch_status !== 'watch_later') return null;
        if (memoryStore.latestAdditionReelIdBySender.get(trimmedSender) === target.id) {
          memoryStore.latestAdditionReelIdBySender.delete(trimmedSender);
        }
        if (memoryStore.latestAdditionReelIdBySender.get('__unattributed__') === target.id) {
          memoryStore.latestAdditionReelIdBySender.delete('__unattributed__');
        }
        if (stored.is_saved_on_instagram === false) {
          memoryStore.reels.delete(target.id);
          Repository.invalidateCreatorsCache();
          return { cancelledReel: target, action: 'deleted' };
        } else {
          stored.watch_status = 'unwatched';
          stored.next_reminder_at = null;
          stored.reminder_interval_seconds = null;
          stored.awaiting_reminder_choice_until = null;
          stored.reminder_delivery_status = 'idle';
          stored.reminder_claim_token = null;
          stored.reminder_claimed_at = null;
          stored.reminder_claim_expires_at = null;
          stored.updated_at = now;
          return {
            cancelledReel: { ...stored, creator: memoryStore.creators.get(stored.creator_id) },
            action: 'reverted',
          };
        }
      }

      const supabase = getSupabase();
      let creatorIds: string[] | null = null;
      if (targetCreator && !targetReelId) {
        const { data: creators, error: cErr } = await supabase
          .from('creators')
          .select('id, username')
          .ilike('username', targetCreator.replace(/[\\_%]/g, '\\$&'));
        if (cErr) throw new Error(`Failed to resolve creator: ${cErr.message}`);
        creatorIds = (creators || [])
          .filter((c: any) => String(c.username || '').toLowerCase() === targetCreator)
          .map((c: any) => c.id);
        if (creatorIds.length === 0) return null;
      }

      const fetchCandidates = async (
        senderFilter: 'exact' | 'unattributed',
      ): Promise<SavedReel[]> => {
        let query = supabase
          .from('saved_reels')
          .select('*, creator:creators(*)')
          .eq('watch_status', 'watch_later')
          .eq('is_staging_test', isStaging);

        if (senderFilter === 'exact') {
          query = query.eq('instagram_sender_id', trimmedSender);
        } else {
          query = query.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
        }

        if (targetReelId) {
          query = query.eq('id', targetReelId);
        } else if (creatorIds) {
          query = query.in('creator_id', creatorIds);
        }

        const { data, error } = await query
          .order('created_at', { ascending: false })
          .order('first_detected_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(10);

        if (error) {
          throw new Error(`Failed to fetch reel to cancel: ${error.message}`);
        }
        return (data || []) as SavedReel[];
      };

      let candidates = trimmedSender ? await fetchCandidates('exact') : [];
      if (allowUnattributedFallback && candidates.length === 0) {
        candidates = await fetchCandidates('unattributed');
      }
      if (candidates.length === 0) return null;

      const target = candidates[0] as SavedReel;
      const now = new Date().toISOString();

      if (target.is_saved_on_instagram === false) {
        let delQuery = supabase
          .from('saved_reels')
          .delete()
          .eq('id', target.id)
          .eq('is_staging_test', isStaging)
          .eq('is_saved_on_instagram', false)
          .eq('watch_status', 'watch_later');

        if (target.instagram_sender_id) {
          delQuery = delQuery.eq('instagram_sender_id', target.instagram_sender_id);
        } else if (allowUnattributedFallback) {
          delQuery = delQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
        }

        const { data: deletedRows, error: delErr } = await delQuery.select('id');
        if (delErr) {
          throw new Error(`Failed to delete cancelled reel: ${delErr.message}`);
        }
        if (deletedRows && deletedRows.length > 0) {
          Repository.invalidateCreatorsCache();
          return { cancelledReel: target, action: 'deleted' };
        }
        // If row was concurrently promoted to is_saved_on_instagram: true, fall through to revert
      }

      let upQuery = supabase
        .from('saved_reels')
        .update({
          watch_status: 'unwatched',
          next_reminder_at: null,
          reminder_interval_seconds: null,
          awaiting_reminder_choice_until: null,
          updated_at: now,
        })
        .eq('id', target.id)
        .eq('is_staging_test', isStaging)
        .eq('watch_status', 'watch_later');

      if (target.instagram_sender_id) {
        upQuery = upQuery.eq('instagram_sender_id', target.instagram_sender_id);
      } else if (allowUnattributedFallback) {
        upQuery = upQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
      }

      const { data: updated, error: upErr } = await upQuery
        .select('*, creator:creators(*)')
        .maybeSingle();
      if (upErr) {
        throw new Error(`Failed to revert cancelled reel: ${upErr.message}`);
      }
      if (!updated) return null;
      return { cancelledReel: updated as SavedReel, action: 'reverted' };
    })();

    const notifySender = result?.cancelledReel.instagram_sender_id || trimmedSender;
    if (result && notifySender) {
      await notifyReminderScheduleChanged({
        senderId: notifySender,
        reason: `cancel_addition_${result.action}`,
        reelId: result.cancelledReel.id,
        nextReminderAt: null,
      });
    }
    return result;
  }

  /**
   * Cancels active reminder alarms on Watch Later reels for an Instagram sender
   * while keeping the item safely in their Watch Later list without alerts.
   */
  static async cancelReminderForSender(
    senderId: string,
    options?: { targetCreator?: string; includeUnattributedFallback?: boolean },
  ): Promise<{ updatedReel: SavedReel } | null> {
    const trimmedSender = String(senderId || '').trim();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    if (!trimmedSender && !allowUnattributedFallback) return null;

    const targetCreator = options?.targetCreator?.trim()?.toLowerCase();
    const isStaging = isStagingEnvironment();

    const result = await (async (): Promise<{ updatedReel: SavedReel } | null> => {
      if (!isSupabaseConfigured()) {
        const matchesTarget = (r: SavedReel): boolean => {
          if (Boolean(r.is_staging_test) !== isStaging) return false;
          if (targetCreator) {
            const creator = memoryStore.creators.get(r.creator_id);
            return String(creator?.username || '').toLowerCase() === targetCreator;
          }
          return true;
        };

        let candidates = Array.from(memoryStore.reels.values()).filter(
          (r) =>
            r.watch_status === 'watch_later' &&
            r.instagram_sender_id === trimmedSender &&
            (r.next_reminder_at || r.awaiting_reminder_choice_until) &&
            matchesTarget(r),
        );
        if (allowUnattributedFallback && candidates.length === 0) {
          candidates = Array.from(memoryStore.reels.values()).filter(
            (r) =>
              r.watch_status === 'watch_later' &&
              !r.instagram_sender_id &&
              (r.next_reminder_at || r.awaiting_reminder_choice_until) &&
              matchesTarget(r),
          );
        }
        if (candidates.length === 0) return null;

        const ordered = sortWatchLaterReelsMostRecentFirst(
          candidates.map((r) => ({ ...r, creator: memoryStore.creators.get(r.creator_id) })),
        );
        const target = ordered[0];
        const now = new Date().toISOString();
        const stored = memoryStore.reels.get(target.id);
        if (!stored || stored.watch_status !== 'watch_later') {
          return null;
        }
        if (
          stored.next_reminder_at !== target.next_reminder_at ||
          stored.awaiting_reminder_choice_until !== target.awaiting_reminder_choice_until
        ) {
          if (!stored.next_reminder_at && !stored.awaiting_reminder_choice_until) {
            return null;
          }
        }
        stored.next_reminder_at = null;
        stored.awaiting_reminder_choice_until = null;
        stored.reminder_delivery_status = 'idle';
        stored.updated_at = now;
        return { updatedReel: { ...stored, creator: memoryStore.creators.get(stored.creator_id) } };
      }

      const supabase = getSupabase();
      let creatorIds: string[] | null = null;
      if (targetCreator) {
        const { data: creators, error: cErr } = await supabase
          .from('creators')
          .select('id, username')
          .ilike('username', targetCreator.replace(/[\\_%]/g, '\\$&'));
        if (cErr) throw new Error(`Failed to resolve creator: ${cErr.message}`);
        creatorIds = (creators || [])
          .filter((c: any) => String(c.username || '').toLowerCase() === targetCreator)
          .map((c: any) => c.id);
        if (creatorIds.length === 0) return null;
      }

      const fetchReminderCandidates = async (
        senderFilter: 'exact' | 'unattributed',
      ): Promise<SavedReel[]> => {
        let query = supabase
          .from('saved_reels')
          .select('*, creator:creators(*)')
          .eq('watch_status', 'watch_later')
          .eq('is_staging_test', isStaging)
          .or('next_reminder_at.not.is.null,awaiting_reminder_choice_until.not.is.null');

        if (senderFilter === 'exact') {
          query = query.eq('instagram_sender_id', trimmedSender);
        } else {
          query = query.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
        }

        if (creatorIds) {
          query = query.in('creator_id', creatorIds);
        }

        const { data, error } = await query
          .order('updated_at', { ascending: false })
          .order('last_reminded_at', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: false })
          .limit(10);

        if (error) {
          throw new Error(`Failed to fetch reminder to cancel: ${error.message}`);
        }
        return (data || []) as SavedReel[];
      };

      let candidates = trimmedSender ? await fetchReminderCandidates('exact') : [];
      if (allowUnattributedFallback && candidates.length === 0) {
        candidates = await fetchReminderCandidates('unattributed');
      }
      if (candidates.length === 0) return null;

      const target = sortWatchLaterReelsMostRecentFirst(candidates as SavedReel[])[0];
      const now = new Date().toISOString();

      let upQuery = supabase
        .from('saved_reels')
        .update({
          next_reminder_at: null,
          awaiting_reminder_choice_until: null,
          reminder_delivery_status: 'idle',
          updated_at: now,
        })
        .eq('id', target.id)
        .eq('watch_status', 'watch_later');

      if (target.instagram_sender_id) {
        upQuery = upQuery.eq('instagram_sender_id', target.instagram_sender_id);
      } else if (allowUnattributedFallback) {
        upQuery = upQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
      }

      if (target.next_reminder_at !== null && target.next_reminder_at !== undefined) {
        upQuery = upQuery.eq('next_reminder_at', target.next_reminder_at);
      } else {
        upQuery = upQuery.is('next_reminder_at', null);
      }

      if (
        target.awaiting_reminder_choice_until !== null &&
        target.awaiting_reminder_choice_until !== undefined
      ) {
        upQuery = upQuery.eq(
          'awaiting_reminder_choice_until',
          target.awaiting_reminder_choice_until,
        );
      } else {
        upQuery = upQuery.is('awaiting_reminder_choice_until', null);
      }

      const { data: updated, error: upErr } = await upQuery
        .select('*, creator:creators(*)')
        .maybeSingle();

      if (upErr) {
        throw new Error(`Failed to cancel reminder: ${upErr.message}`);
      }
      if (!updated) {
        // Re-read target item to distinguish whether reminder became inactive or schedule changed concurrently
        let freshQuery = supabase
          .from('saved_reels')
          .select('*, creator:creators(*)')
          .eq('id', target.id);

        if (target.instagram_sender_id) {
          freshQuery = freshQuery.eq('instagram_sender_id', target.instagram_sender_id);
        } else if (allowUnattributedFallback) {
          freshQuery = freshQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
        }

        const { data: fresh, error: freshErr } = await freshQuery.maybeSingle();
        if (freshErr) {
          throw new Error(
            `Failed to check reminder state on cancellation retry: ${freshErr.message}`,
          );
        }
        if (
          fresh &&
          fresh.watch_status === 'watch_later' &&
          (fresh.next_reminder_at || fresh.awaiting_reminder_choice_until)
        ) {
          let retryUpQuery = supabase
            .from('saved_reels')
            .update({
              next_reminder_at: null,
              awaiting_reminder_choice_until: null,
              reminder_delivery_status: 'idle',
              updated_at: now,
            })
            .eq('id', target.id)
            .eq('watch_status', 'watch_later');

          if (target.instagram_sender_id) {
            retryUpQuery = retryUpQuery.eq('instagram_sender_id', target.instagram_sender_id);
          } else if (allowUnattributedFallback) {
            retryUpQuery = retryUpQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
          }

          const { data: retriedUpdated, error: retryErr } = await retryUpQuery
            .select('*, creator:creators(*)')
            .maybeSingle();

          if (retryErr) {
            throw new Error(`Failed to cancel reminder on retry: ${retryErr.message}`);
          }
          if (retriedUpdated) return { updatedReel: retriedUpdated as SavedReel };
        }
        return null;
      }
      return { updatedReel: updated as SavedReel };
    })();

    const notifySender = result?.updatedReel?.instagram_sender_id || trimmedSender;
    if (result && notifySender) {
      await notifyReminderScheduleChanged({
        senderId: notifySender,
        reason: 'cancel_reminder',
        reelId: result.updatedReel.id,
        nextReminderAt: null,
      });
    }
    return result;
  }

  /**
   * Updates the creator_id of a saved reel (e.g. attributing an unattributed post to a user-provided creator handle).
   */
  static async updateReelCreator(reelId: string, creatorId: string): Promise<boolean> {
    const trimmedReelId = String(reelId || '').trim();
    const trimmedCreatorId = String(creatorId || '').trim();
    if (!trimmedReelId || !trimmedCreatorId) return false;

    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(trimmedReelId);
      if (!reel) return false;
      reel.creator_id = trimmedCreatorId;
      reel.updated_at = new Date().toISOString();
      return true;
    }

    const supabase = getSupabase();
    const { error } = await supabase
      .from('saved_reels')
      .update({ creator_id: trimmedCreatorId, updated_at: new Date().toISOString() })
      .eq('id', trimmedReelId);
    if (error) {
      console.warn(
        `[Repository] Failed to update creator for reel ${trimmedReelId}: ${error.message}`,
      );
      return false;
    }
    return true;
  }

  /**
   * Retrieves the most recently reminded/updated active Watch Later reel for a specific creator
   * scoped to an Instagram sender (with optional unattributed admin fallback and unattributed item matching).
   */
  static async getActiveWatchLaterReelForCreator(
    senderId: string,
    creatorHandle: string,
    options?: {
      includeUnattributedFallback?: boolean;
      fallbackToUnattributedItem?: boolean;
      preferredReelId?: string;
    },
  ): Promise<SavedReel | null> {
    const trimmedSender = String(senderId || '').trim();
    let handle = String(creatorHandle || '')
      .trim()
      .replace(/^[@<(\[]+/, '');
    while (handle.endsWith('>') || handle.endsWith(')') || handle.endsWith(']')) {
      handle = handle.slice(0, -1);
    }
    handle = handle.trim().toLowerCase();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    if ((!trimmedSender && !allowUnattributedFallback) || !handle) return null;

    if (!isSupabaseConfigured()) {
      let candidates = Array.from(memoryStore.reels.values()).filter((r) => {
        if (r.watch_status !== 'watch_later') return false;
        if (r.instagram_sender_id !== trimmedSender) return false;
        const creator = memoryStore.creators.get(r.creator_id);
        return String(creator?.username || '').toLowerCase() === handle;
      });
      if (allowUnattributedFallback && candidates.length === 0) {
        candidates = Array.from(memoryStore.reels.values()).filter((r) => {
          if (r.watch_status !== 'watch_later') return false;
          if (r.instagram_sender_id) return false;
          const creator = memoryStore.creators.get(r.creator_id);
          return String(creator?.username || '').toLowerCase() === handle;
        });
      }
      if (candidates.length > 0) {
        const ordered = sortWatchLaterReelsMostRecentFirst(
          candidates.map((r) => ({
            ...r,
            creator: memoryStore.creators.get(r.creator_id) || r.creator,
          })),
        );
        return ordered[0] || null;
      }

      // If requested, check if the sender has an active Watch Later item with placeholder/unattributed creator
      if (options?.fallbackToUnattributedItem && trimmedSender) {
        const unattributed = Array.from(memoryStore.reels.values()).filter((r) => {
          if (r.watch_status !== 'watch_later') return false;
          if (r.instagram_sender_id !== trimmedSender) return false;
          const creator = memoryStore.creators.get(r.creator_id) || r.creator;
          return isPlaceholderCreator(creator);
        });
        if (unattributed.length > 0) {
          const matched =
            (options.preferredReelId &&
              unattributed.find((r) => r.id === options.preferredReelId)) ||
            unattributed.find((r) =>
              String(r.caption || '')
                .toLowerCase()
                .includes(handle),
            ) ||
            sortWatchLaterReelsMostRecentFirst(
              unattributed.map((r) => ({
                ...r,
                creator: memoryStore.creators.get(r.creator_id) || r.creator,
              })),
            )[0];
          if (matched) {
            const newCreator = await Repository.upsertCreator({
              instagram_user_id: `creator_${handle}`,
              username: handle,
              display_name: handle,
              profile_picture_url: null,
            });
            return {
              ...matched,
              pendingNewCreator: newCreator,
            } as any;
          }
        }
      }

      return null;
    }

    const supabase = getSupabase();
    const { data: creatorRows, error: cErr } = await supabase
      .from('creators')
      .select('id, username, display_name')
      .ilike('username', handle.replace(/[\\_%]/g, '\\$&'));
    if (cErr) {
      throw new Error(`Failed to find creator for handle ${handle}: ${cErr.message}`);
    }
    const creatorIds = (creatorRows || [])
      .filter((c: any) => String(c.username || '').toLowerCase() === handle)
      .map((c: any) => c.id);

    if (creatorIds.length > 0) {
      let query = supabase
        .from('saved_reels')
        .select('*, creator:creators(*)')
        .eq('watch_status', 'watch_later')
        .in('creator_id', creatorIds);

      if (trimmedSender) {
        query = query.eq('instagram_sender_id', trimmedSender);
      } else if (allowUnattributedFallback) {
        query = query.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
      } else {
        return null;
      }

      const { data: reels, error: rErr } = await query
        .order('updated_at', { ascending: false })
        .order('last_reminded_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(10);
      if (rErr) {
        throw new Error(`Failed to fetch active reel for creator ${handle}: ${rErr.message}`);
      }
      if (reels && reels.length > 0) {
        return sortWatchLaterReelsMostRecentFirst(reels as SavedReel[])[0] || null;
      }
      if (trimmedSender && allowUnattributedFallback) {
        const { data: fbReels, error: fbErr } = await supabase
          .from('saved_reels')
          .select('*, creator:creators(*)')
          .eq('watch_status', 'watch_later')
          .in('creator_id', creatorIds)
          .or('instagram_sender_id.is.null,instagram_sender_id.eq.')
          .order('updated_at', { ascending: false })
          .order('last_reminded_at', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: false })
          .limit(10);
        if (fbErr)
          throw new Error(`Failed to fetch fallback reel for creator ${handle}: ${fbErr.message}`);
        if (fbReels && fbReels.length > 0) {
          return sortWatchLaterReelsMostRecentFirst(fbReels as SavedReel[])[0] || null;
        }
      }
    }

    // If requested, check if sender has an active Watch Later item with placeholder/unattributed creator
    if (options?.fallbackToUnattributedItem && trimmedSender) {
      const { data: senderActiveReels, error: saErr } = await supabase
        .from('saved_reels')
        .select('*, creator:creators(*)')
        .eq('watch_status', 'watch_later')
        .eq('instagram_sender_id', trimmedSender)
        .order('updated_at', { ascending: false })
        .order('last_reminded_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false });
      if (saErr) {
        throw new Error(`Failed to fetch active reels for unattributed fallback: ${saErr.message}`);
      }
      const unattributed = (senderActiveReels || []).filter((r: any) =>
        isPlaceholderCreator(r.creator),
      );
      if (unattributed.length > 0) {
        const matched =
          (options.preferredReelId &&
            unattributed.find((r: any) => r.id === options.preferredReelId)) ||
          unattributed.find((r: any) =>
            String(r.caption || '')
              .toLowerCase()
              .includes(handle),
          ) ||
          sortWatchLaterReelsMostRecentFirst(unattributed as SavedReel[])[0];
        if (matched) {
          const newCreator = await Repository.upsertCreator({
            instagram_user_id: `creator_${handle}`,
            username: handle,
            display_name: handle,
            profile_picture_url: null,
          });
          return {
            ...matched,
            pendingNewCreator: newCreator,
          } as any;
        }
      }
    }

    return null;
  }

  /**
   * Clears Watch Later reels from a specific creator for an Instagram sender.
   * If sent directly to the bot, rows are deleted; if from IG Saved, status reverts to unwatched.
   */
  static async clearWatchLaterForCreator(
    senderId: string,
    creatorHandle: string,
    options?: {
      includeUnattributedFallback?: boolean;
      pinnedState?: {
        ownerScope?: 'exact' | 'unattributed';
        toDeleteIds: string[];
        toRevertIds: string[];
        reels: SavedReel[];
        deletedIds: string[];
        revertedIds: string[];
        targetUpdatedAts?: Record<string, string>;
      };
      onPartialProgress?: (mutated: boolean) => void;
    },
  ): Promise<{ clearedReels: SavedReel[] }> {
    const trimmedSender = String(senderId || '').trim();
    const handle = String(creatorHandle || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    if ((!trimmedSender && !allowUnattributedFallback) || !handle) return { clearedReels: [] };

    const res = await (async (): Promise<{ clearedReels: SavedReel[] }> => {
      if (!isSupabaseConfigured()) {
        let state = options?.pinnedState;
        if (
          !state ||
          (state.toDeleteIds.length === 0 &&
            state.toRevertIds.length === 0 &&
            state.deletedIds.length === 0 &&
            state.revertedIds.length === 0)
        ) {
          let candidates = Array.from(memoryStore.reels.values()).filter((r) => {
            if (r.watch_status !== 'watch_later') return false;
            if (r.instagram_sender_id !== trimmedSender) return false;
            const creator = memoryStore.creators.get(r.creator_id);
            return String(creator?.username || '').toLowerCase() === handle;
          });
          if (allowUnattributedFallback && candidates.length === 0) {
            candidates = Array.from(memoryStore.reels.values()).filter((r) => {
              if (r.watch_status !== 'watch_later') return false;
              if (r.instagram_sender_id) return false;
              const creator = memoryStore.creators.get(r.creator_id);
              return String(creator?.username || '').toLowerCase() === handle;
            });
          }
          const initial = {
            toDeleteIds: candidates
              .filter((r) => r.is_saved_on_instagram === false)
              .map((r) => r.id),
            toRevertIds: candidates
              .filter((r) => r.is_saved_on_instagram !== false)
              .map((r) => r.id),
            reels: candidates.map((r) => ({
              ...r,
              creator: memoryStore.creators.get(r.creator_id),
            })),
            deletedIds: [],
            revertedIds: [],
            targetUpdatedAts: Object.fromEntries(
              candidates.map((r) => [r.id, r.updated_at || r.created_at || '']),
            ),
          };
          if (state) {
            Object.assign(state, initial);
          } else {
            state = initial;
          }
        }

        const now = new Date().toISOString();
        for (const id of state.toDeleteIds) {
          if (!state.deletedIds.includes(id)) {
            const reel = memoryStore.reels.get(id);
            const expectedUpdatedAt = state.targetUpdatedAts?.[id];
            const matchesSender =
              reel &&
              (reel.instagram_sender_id === trimmedSender ||
                (allowUnattributedFallback && !reel.instagram_sender_id));
            if (!reel || !matchesSender || reel.watch_status !== 'watch_later') {
              continue;
            }

            if (reel.is_saved_on_instagram !== false) {
              // Row was promoted to IG saved; move to revert instead of deleting
              if (!state.toRevertIds.includes(id)) {
                state.toRevertIds.push(id);
              }
              if (state.targetUpdatedAts) {
                state.targetUpdatedAts[id] = reel.updated_at || reel.created_at || '';
              }
            } else if (
              !expectedUpdatedAt ||
              (reel.updated_at || reel.created_at || '') === expectedUpdatedAt
            ) {
              memoryStore.reels.delete(id);
              Repository.invalidateCreatorsCache();
              state.deletedIds.push(id);
              options?.onPartialProgress?.(true);
            }
          }
        }

        for (const id of state.toRevertIds) {
          if (!state.revertedIds.includes(id)) {
            const reel = memoryStore.reels.get(id);
            const expectedUpdatedAt = state.targetUpdatedAts?.[id];
            const matchesSender =
              reel &&
              (reel.instagram_sender_id === trimmedSender ||
                (allowUnattributedFallback && !reel.instagram_sender_id));
            if (
              reel &&
              matchesSender &&
              reel.watch_status === 'watch_later' &&
              (!expectedUpdatedAt ||
                (reel.updated_at || reel.created_at || '') === expectedUpdatedAt)
            ) {
              reel.watch_status = 'unwatched';
              reel.next_reminder_at = null;
              reel.reminder_interval_seconds = null;
              reel.awaiting_reminder_choice_until = null;
              reel.updated_at = now;
              state.revertedIds.push(id);
              options?.onPartialProgress?.(true);
            }
          }
        }

        const deletedSet = new Set(state.deletedIds);
        const revertedSet = new Set(state.revertedIds);
        const clearedReels: SavedReel[] = state.reels.filter(
          (r) => deletedSet.has(r.id) || revertedSet.has(r.id),
        );
        return { clearedReels };
      }

      const supabase = getSupabase();
      let state = options?.pinnedState;
      if (
        !state ||
        (state.toDeleteIds.length === 0 &&
          state.toRevertIds.length === 0 &&
          state.deletedIds.length === 0 &&
          state.revertedIds.length === 0)
      ) {
        const { data: creators, error: cErr } = await supabase
          .from('creators')
          .select('id, username')
          .ilike('username', handle.replace(/[\\_%]/g, '\\$&'));
        if (cErr) {
          throw new Error(`Failed to resolve creator for clear: ${cErr.message}`);
        }
        const creatorIds = (creators || [])
          .filter((c: any) => String(c.username || '').toLowerCase() === handle)
          .map((c: any) => c.id)
          .filter(Boolean);
        if (creatorIds.length === 0) return { clearedReels: [] };

        const fetchReelsForSender = async (
          senderFilter: 'exact' | 'unattributed',
        ): Promise<any[]> => {
          const PAGE_SIZE = 1000;
          let lastSeenId: string | null = null;
          const res: any[] = [];
          while (true) {
            let pageQuery = supabase
              .from('saved_reels')
              .select('*, creator:creators(*)')
              .eq('watch_status', 'watch_later')
              .in('creator_id', creatorIds)
              .order('id', { ascending: true })
              .limit(PAGE_SIZE);

            if (senderFilter === 'exact') {
              pageQuery = pageQuery.eq('instagram_sender_id', trimmedSender);
            } else {
              pageQuery = pageQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
            }

            if (lastSeenId) {
              pageQuery = pageQuery.gt('id', lastSeenId);
            }
            const { data: page, error: rErr } = await pageQuery;
            if (rErr) {
              throw new Error(`Failed to fetch watch-later reels for creator: ${rErr.message}`);
            }
            if (!page || page.length === 0) break;
            res.push(...page);
            if (page.length < PAGE_SIZE) break;
            lastSeenId = page[page.length - 1].id;
          }
          return res;
        };

        let ownerScope: 'exact' | 'unattributed' = 'exact';
        let reels = trimmedSender ? await fetchReelsForSender('exact') : [];
        if (allowUnattributedFallback && reels.length === 0) {
          reels = await fetchReelsForSender('unattributed');
          ownerScope = 'unattributed';
        }
        if (reels.length === 0) return { clearedReels: [] };

        const initial = {
          ownerScope,
          toDeleteIds: reels.filter((r) => r.is_saved_on_instagram === false).map((r) => r.id),
          toRevertIds: reels.filter((r) => r.is_saved_on_instagram !== false).map((r) => r.id),
          reels: reels as SavedReel[],
          deletedIds: [],
          revertedIds: [],
          targetUpdatedAts: Object.fromEntries(
            reels.map((r: any) => [r.id, r.updated_at || r.created_at || '']),
          ),
        };
        if (state) {
          Object.assign(state, initial);
        } else {
          state = initial;
        }
      }

      const now = new Date().toISOString();
      const applyOwnerFilter = (query: any) => {
        if (state.ownerScope === 'exact' && trimmedSender) {
          return query.eq('instagram_sender_id', trimmedSender);
        }
        return query.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
      };

      const remainingDeleteIds = state.toDeleteIds.filter((id) => !state!.deletedIds.includes(id));
      if (remainingDeleteIds.length > 0) {
        const BATCH_SIZE = 100;
        for (let i = 0; i < remainingDeleteIds.length; i += BATCH_SIZE) {
          const batch = remainingDeleteIds.slice(i, i + BATCH_SIZE);
          let fetchQuery = supabase
            .from('saved_reels')
            .select('id, updated_at, is_saved_on_instagram, watch_status, instagram_sender_id')
            .in('id', batch);
          fetchQuery = applyOwnerFilter(fetchQuery);
          const { data: currentRows, error: fetchErr } = await fetchQuery;
          if (fetchErr) {
            throw new Error(`Failed to verify reel status before clear: ${fetchErr.message}`);
          }

          const validDeleteIds: string[] = [];
          for (const row of (currentRows || []) as any[]) {
            if (row.watch_status !== 'watch_later') continue;
            if (row.is_saved_on_instagram !== false) {
              // Promoted to IG saved: refresh target timestamp and route to revert
              if (!state.toRevertIds.includes(row.id)) {
                state.toRevertIds.push(row.id);
              }
              if (state.targetUpdatedAts) {
                state.targetUpdatedAts[row.id] = row.updated_at || '';
              }
              continue;
            }
            const expectedVersion = state.targetUpdatedAts?.[row.id] || '';
            if (!expectedVersion || row.updated_at === expectedVersion) {
              validDeleteIds.push(row.id);
            }
          }

          if (validDeleteIds.length > 0) {
            const deleteGroups = new Map<string, string[]>();
            for (const id of validDeleteIds) {
              const version = state.targetUpdatedAts?.[id] || '';
              if (!deleteGroups.has(version)) deleteGroups.set(version, []);
              deleteGroups.get(version)!.push(id);
            }

            for (const [version, groupIds] of deleteGroups.entries()) {
              let delQuery = supabase
                .from('saved_reels')
                .delete()
                .in('id', groupIds)
                .eq('is_saved_on_instagram', false)
                .eq('watch_status', 'watch_later');
              if (version) {
                delQuery = delQuery.eq('updated_at', version);
              }
              delQuery = applyOwnerFilter(delQuery);
              const { data: deleted, error: delErr } = await delQuery.select('id');
              if (delErr) {
                throw new Error(`Failed to delete bot-added reels: ${delErr.message}`);
              }
              const confirmedDeletedIds = (deleted || []).map((d: any) => d.id);
              state.deletedIds.push(...confirmedDeletedIds);
              if (confirmedDeletedIds.length > 0) {
                Repository.invalidateCreatorsCache();
                options?.onPartialProgress?.(true);
              }
            }

            // Handle concurrent promotions between prefetch and delete
            const deletedSet = new Set(state.deletedIds);
            const unconfirmedIds = validDeleteIds.filter((id) => !deletedSet.has(id));
            if (unconfirmedIds.length > 0) {
              let recheckQuery = supabase
                .from('saved_reels')
                .select('id, updated_at, is_saved_on_instagram, watch_status')
                .in('id', unconfirmedIds);
              recheckQuery = applyOwnerFilter(recheckQuery);
              const { data: rechecked, error: recheckErr } = await recheckQuery;
              if (recheckErr) {
                throw new Error(
                  `Failed to recheck unconfirmed delete reels: ${recheckErr.message}`,
                );
              }
              for (const row of (rechecked || []) as any[]) {
                if (row.watch_status === 'watch_later' && row.is_saved_on_instagram !== false) {
                  if (!state.toRevertIds.includes(row.id)) {
                    state.toRevertIds.push(row.id);
                  }
                  if (state.targetUpdatedAts) {
                    state.targetUpdatedAts[row.id] = row.updated_at || '';
                  }
                }
              }
            }
          }
        }
      }

      const remainingRevertIds = state.toRevertIds.filter((id) => !state!.revertedIds.includes(id));
      if (remainingRevertIds.length > 0) {
        const BATCH_SIZE = 100;
        for (let i = 0; i < remainingRevertIds.length; i += BATCH_SIZE) {
          const batch = remainingRevertIds.slice(i, i + BATCH_SIZE);
          let fetchQuery = supabase
            .from('saved_reels')
            .select('id, updated_at, watch_status, instagram_sender_id')
            .in('id', batch);
          fetchQuery = applyOwnerFilter(fetchQuery);
          const { data: currentRows, error: fetchErr } = await fetchQuery;
          if (fetchErr) {
            throw new Error(`Failed to verify reel status before revert: ${fetchErr.message}`);
          }

          const validRevertIds: string[] = [];
          for (const row of (currentRows || []) as any[]) {
            if (row.watch_status !== 'watch_later') continue;
            const expectedVersion = state.targetUpdatedAts?.[row.id] || '';
            if (!expectedVersion || row.updated_at === expectedVersion) {
              validRevertIds.push(row.id);
            }
          }

          if (validRevertIds.length > 0) {
            const revertGroups = new Map<string, string[]>();
            for (const id of validRevertIds) {
              const version = state.targetUpdatedAts?.[id] || '';
              if (!revertGroups.has(version)) revertGroups.set(version, []);
              revertGroups.get(version)!.push(id);
            }

            for (const [version, groupIds] of revertGroups.entries()) {
              let revQuery = supabase
                .from('saved_reels')
                .update({
                  watch_status: 'unwatched',
                  next_reminder_at: null,
                  reminder_interval_seconds: null,
                  awaiting_reminder_choice_until: null,
                  updated_at: now,
                })
                .in('id', groupIds)
                .eq('watch_status', 'watch_later');
              if (version) {
                revQuery = revQuery.eq('updated_at', version);
              }
              revQuery = applyOwnerFilter(revQuery);
              const { data: reverted, error: revErr } = await revQuery.select('id');
              if (revErr) {
                throw new Error(`Failed to revert saved reels to unwatched: ${revErr.message}`);
              }
              const confirmedRevertedIds = (reverted || []).map((r: any) => r.id);
              state.revertedIds.push(...confirmedRevertedIds);
              if (confirmedRevertedIds.length > 0) {
                options?.onPartialProgress?.(true);
              }
            }
          }
        }
      }

      const deletedSet = new Set(state.deletedIds);
      const revertedSet = new Set(state.revertedIds);
      const clearedReels = state.reels.filter((r) => deletedSet.has(r.id) || revertedSet.has(r.id));
      return { clearedReels };
    })();

    if (res.clearedReels.length > 0 && trimmedSender) {
      await notifyReminderScheduleChanged({
        senderId: trimmedSender,
        reason: 'clear_watch_later_creator',
      });
    }
    return res;
  }

  /**
   * Resolves the list of active Watch Later reel IDs for a specific creator and Instagram sender
   * prior to attempting mutations, allowing retries to pin and target the original set.
   */
  static async selectWatchLaterTargetIdsForCreator(
    senderId: string,
    creatorHandle: string,
    options?: { includeUnattributedFallback?: boolean },
  ): Promise<string[]> {
    const trimmedSender = String(senderId || '').trim();
    const handle = String(creatorHandle || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    if ((!trimmedSender && !allowUnattributedFallback) || !handle) return [];

    if (!isSupabaseConfigured()) {
      let candidates = Array.from(memoryStore.reels.values()).filter((r) => {
        if (r.watch_status !== 'watch_later') return false;
        if (r.instagram_sender_id !== trimmedSender) return false;
        const creator = memoryStore.creators.get(r.creator_id);
        return String(creator?.username || '').toLowerCase() === handle;
      });
      if (allowUnattributedFallback && candidates.length === 0) {
        candidates = Array.from(memoryStore.reels.values()).filter((r) => {
          if (r.watch_status !== 'watch_later') return false;
          if (r.instagram_sender_id) return false;
          const creator = memoryStore.creators.get(r.creator_id);
          return String(creator?.username || '').toLowerCase() === handle;
        });
      }
      return candidates.map((r) => r.id);
    }

    const supabase = getSupabase();
    const { data: creators, error: cErr } = await supabase
      .from('creators')
      .select('id, username')
      .ilike('username', handle.replace(/[\\_%]/g, '\\$&'));
    if (cErr) throw new Error(`Failed to resolve creator: ${cErr.message}`);
    const creatorIds = (creators || [])
      .filter((c: any) => String(c.username || '').toLowerCase() === handle)
      .map((c: any) => c.id)
      .filter(Boolean);
    if (creatorIds.length === 0) return [];

    const fetchIdsForSender = async (senderFilter: 'exact' | 'unattributed'): Promise<string[]> => {
      const PAGE_SIZE = 1000;
      let lastSeenId: string | null = null;
      const allIds: string[] = [];
      while (true) {
        let pageQuery = supabase
          .from('saved_reels')
          .select('id')
          .eq('watch_status', 'watch_later')
          .in('creator_id', creatorIds)
          .order('id', { ascending: true })
          .limit(PAGE_SIZE);

        if (senderFilter === 'exact') {
          pageQuery = pageQuery.eq('instagram_sender_id', trimmedSender);
        } else {
          pageQuery = pageQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
        }

        if (lastSeenId) {
          pageQuery = pageQuery.gt('id', lastSeenId);
        }
        const { data: page, error: rErr } = await pageQuery;
        if (rErr) throw new Error(`Failed to fetch watch-later reels: ${rErr.message}`);
        if (!page || page.length === 0) break;
        allIds.push(...page.map((r: any) => r.id));
        if (page.length < PAGE_SIZE) break;
        lastSeenId = page[page.length - 1].id;
      }
      return allIds;
    };

    let allIds = trimmedSender ? await fetchIdsForSender('exact') : [];
    if (allowUnattributedFallback && allIds.length === 0) {
      allIds = await fetchIdsForSender('unattributed');
    }
    return allIds;
  }

  /**
   * Marks all Watch Later reels from a specific creator as watched for an Instagram sender.
   */
  static async markWatchedForCreator(
    senderId: string,
    creatorHandle: string,
    options?: {
      targetReelIds?: string[];
      completedReelIds?: string[];
      onPartialProgress?: (mutated: boolean) => void;
      includeUnattributedFallback?: boolean;
    },
  ): Promise<{ updatedReels: SavedReel[]; totalMarkedCount: number }> {
    const trimmedSender = String(senderId || '').trim();
    const handle = String(creatorHandle || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase();
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    const priorCompletedCount = options?.completedReelIds?.length || 0;
    if ((!trimmedSender && !allowUnattributedFallback) || !handle) {
      return { updatedReels: [], totalMarkedCount: priorCompletedCount };
    }

    const res = await (async (): Promise<{
      updatedReels: SavedReel[];
      totalMarkedCount: number;
    }> => {
      if (!isSupabaseConfigured()) {
        let candidates = Array.from(memoryStore.reels.values()).filter((r) => {
          if (r.watch_status !== 'watch_later') return false;
          if (r.instagram_sender_id !== trimmedSender) return false;
          const creator = memoryStore.creators.get(r.creator_id);
          return String(creator?.username || '').toLowerCase() === handle;
        });
        if (allowUnattributedFallback && candidates.length === 0) {
          candidates = Array.from(memoryStore.reels.values()).filter((r) => {
            if (r.watch_status !== 'watch_later') return false;
            if (r.instagram_sender_id) return false;
            const creator = memoryStore.creators.get(r.creator_id);
            return String(creator?.username || '').toLowerCase() === handle;
          });
        }
        if (options?.targetReelIds) {
          const targetSet = new Set(options.targetReelIds);
          candidates = candidates.filter((r) => targetSet.has(r.id));
        }
        if (options?.completedReelIds && options.completedReelIds.length > 0) {
          const completedSet = new Set(options.completedReelIds);
          candidates = candidates.filter((r) => !completedSet.has(r.id));
        }
        const updatedReels: SavedReel[] = [];
        const now = new Date().toISOString();
        for (const reel of candidates) {
          reel.watch_status = 'watched';
          reel.next_reminder_at = null;
          reel.awaiting_reminder_choice_until = null;
          reel.updated_at = now;
          updatedReels.push({ ...reel, creator: memoryStore.creators.get(reel.creator_id) });
          if (options?.completedReelIds && !options.completedReelIds.includes(reel.id)) {
            options.completedReelIds.push(reel.id);
          }
        }
        if (updatedReels.length > 0) {
          options?.onPartialProgress?.(true);
        }
        const totalMarkedCount = priorCompletedCount + updatedReels.length;
        return { updatedReels, totalMarkedCount };
      }

      const supabase = getSupabase();
      const { data: creators, error: cErr } = await supabase
        .from('creators')
        .select('id, username')
        .ilike('username', handle.replace(/[\\_%]/g, '\\$&'));
      if (cErr) {
        throw new Error(`Failed to resolve creator for watch: ${cErr.message}`);
      }
      const creatorIds = (creators || [])
        .filter((c: any) => String(c.username || '').toLowerCase() === handle)
        .map((c: any) => c.id)
        .filter(Boolean);
      if (creatorIds.length === 0) {
        return { updatedReels: [], totalMarkedCount: options?.completedReelIds?.length || 0 };
      }

      let reelIds = options?.targetReelIds;
      if (!reelIds) {
        const fetchReelsForSender = async (
          senderFilter: 'exact' | 'unattributed',
        ): Promise<string[]> => {
          const PAGE_SIZE = 1000;
          let lastSeenId: string | null = null;
          const allReels: string[] = [];
          while (true) {
            let pageQuery = supabase
              .from('saved_reels')
              .select('id')
              .eq('watch_status', 'watch_later')
              .in('creator_id', creatorIds)
              .order('id', { ascending: true })
              .limit(PAGE_SIZE);

            if (senderFilter === 'exact') {
              pageQuery = pageQuery.eq('instagram_sender_id', trimmedSender);
            } else {
              pageQuery = pageQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
            }

            if (lastSeenId) {
              pageQuery = pageQuery.gt('id', lastSeenId);
            }
            const { data: page, error: rErr } = await pageQuery;
            if (rErr) {
              throw new Error(`Failed to fetch watch-later reels for creator: ${rErr.message}`);
            }
            if (!page || page.length === 0) break;
            allReels.push(...page.map((r: any) => r.id));
            if (page.length < PAGE_SIZE) break;
            lastSeenId = page[page.length - 1].id;
          }
          return allReels;
        };

        let fetchedIds = trimmedSender ? await fetchReelsForSender('exact') : [];
        if (allowUnattributedFallback && fetchedIds.length === 0) {
          fetchedIds = await fetchReelsForSender('unattributed');
        }
        if (fetchedIds.length === 0) {
          return { updatedReels: [], totalMarkedCount: options?.completedReelIds?.length || 0 };
        }
        reelIds = fetchedIds;
      }

      if (options?.completedReelIds && options.completedReelIds.length > 0) {
        const completedSet = new Set(options.completedReelIds);
        reelIds = reelIds.filter((id) => !completedSet.has(id));
      }

      if (reelIds.length === 0) {
        return { updatedReels: [], totalMarkedCount: options?.completedReelIds?.length || 0 };
      }

      const now = new Date().toISOString();
      const BATCH_SIZE = 500;
      const updatedReels: SavedReel[] = [];
      for (let i = 0; i < reelIds.length; i += BATCH_SIZE) {
        const batch = reelIds.slice(i, i + BATCH_SIZE);
        const { data: updated, error: upErr } = await supabase
          .from('saved_reels')
          .update({
            watch_status: 'watched',
            next_reminder_at: null,
            awaiting_reminder_choice_until: null,
            updated_at: now,
          })
          .in('id', batch)
          .eq('watch_status', 'watch_later')
          .in('creator_id', creatorIds)
          .select('*, creator:creators(*)');

        if (upErr) {
          throw new Error(`Failed to mark reels watched for creator: ${upErr.message}`);
        }
        if (updated && updated.length > 0) {
          for (const row of updated as SavedReel[]) {
            updatedReels.push(row);
            if (options?.completedReelIds && !options.completedReelIds.includes(row.id)) {
              options.completedReelIds.push(row.id);
            }
          }
          options?.onPartialProgress?.(true);
        }
      }

      const totalMarkedCount = priorCompletedCount + updatedReels.length;
      return { updatedReels, totalMarkedCount };
    })();

    if (res.updatedReels.length > 0 && trimmedSender) {
      await notifyReminderScheduleChanged({
        senderId: trimmedSender,
        reason: 'mark_watched_creator',
      });
    }
    return res;
  }

  /**
   * Fetches paginated reels matching active filters, search across captions/shortcodes/creators,
   * and deterministic sort tie-breakers.
   */
  static async getReels(
    filters: ReelQueryFilters,
  ): Promise<{ reels: SavedReel[]; total: number; page: number; limit: number }> {
    if (!isSupabaseConfigured()) {
      return memoryStore.getReels(filters);
    }

    const supabase = getSupabase();
    const page = Math.max(1, filters.page || 1);
    const limit = Math.max(1, Math.min(100, filters.limit || 24));
    const offset = (page - 1) * limit;

    const { startDate, endDate } = resolveDateRange(
      filters.datePreset,
      filters.startDate,
      filters.endDate,
    );
    const searchClauses: string[] = [];

    if (filters.search?.trim()) {
      const { text, handle } = sanitizePostgrestSearchTerm(filters.search);

      if (text) {
        searchClauses.push(`caption.ilike.%${text}%`);
        searchClauses.push(`shortcode.ilike.%${text}%`);
      }

      if (handle) {
        // PostgREST `.or()` filter capped at 40 deterministically ordered creators so `.in.(...)` stays within URL limits
        const { data: matchedCreators, error: creatorErr } = await supabase
          .from('creators')
          .select('id')
          .or(`username.ilike.%${handle}%,display_name.ilike.%${handle}%`)
          .order('id', { ascending: true })
          .limit(40);
        if (creatorErr) {
          throw new Error(`Supabase creator search failed: ${creatorErr.message}`);
        }
        const creatorIds = (matchedCreators || []).map((c: any) => c.id).filter(Boolean);
        if (creatorIds.length > 0) {
          searchClauses.push(`creator_id.in.(${creatorIds.join(',')})`);
        }
      }
    }

    const filterState = {
      creatorId: filters.creatorId,
      instagramSenderId: filters.instagramSenderId,
      source: filters.source,
      watchStatus: filters.watchStatus,
      mediaType: filters.mediaType,
      startDate,
      endDate,
      searchClauses,
    };

    let query = applyReelQueryFilters(
      supabase.from('saved_reels').select('*, creator:creators(*)', { count: 'exact' }),
      filterState,
    );

    const sort = filters.sortBy || 'newest_saved';
    if (sort === 'newest_saved') {
      query = query
        .order('effective_saved_at', { ascending: false })
        .order('save_order_rank', { ascending: true });
    } else if (sort === 'oldest_saved') {
      query = query
        .order('effective_saved_at', { ascending: true })
        .order('save_order_rank', { ascending: false });
    } else if (sort === 'newest_published') {
      query = query
        .order('taken_at', { ascending: false })
        .order('effective_saved_at', { ascending: false });
    } else if (sort === 'oldest_published') {
      query = query
        .order('taken_at', { ascending: true })
        .order('effective_saved_at', { ascending: false });
    }

    query = query
      .order('first_detected_at', { ascending: false })
      .order('id', { ascending: true })
      .range(offset, offset + limit - 1);

    const { data, count, error } = await query;
    if (error) {
      if (offset > 0 && isPostgrestRangeNotSatisfiableError(error)) {
        const { count: exactCount, error: countErr } = await applyReelQueryFilters(
          supabase.from('saved_reels').select('*', { count: 'exact', head: true }),
          filterState,
        );
        if (countErr) {
          throw new Error(`Supabase getReels count fallback failed: ${countErr.message}`);
        }
        return {
          reels: [],
          total: exactCount || 0,
          page,
          limit,
        };
      }
      throw new Error(`Supabase getReels failed: ${error.message}`);
    }

    return {
      reels: ((data || []) as SavedReel[]).map((r) => ({
        ...r,
        media_type: classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }),
      })),
      total: count || 0,
      page,
      limit,
    };
  }

  /**
   * Fetches all creators across PostgREST 1000-row pages with saved reel counts sorted descending,
   * coalescing concurrent initial scans (`/api/stats` + `/api/creators`) and caching briefly between writes.
   * When `senderId` is provided (non-admin), filters strictly to creators attributed to that sender's reels.
   */
  static async getCreators(senderId?: string): Promise<Creator[]> {
    const trimmedSender = String(senderId || '').trim();
    if (!isSupabaseConfigured()) {
      return memoryStore.getCreators(trimmedSender || undefined);
    }

    if (trimmedSender && trimmedSender !== 'admin') {
      const supabase = getSupabase();
      const counts = new Map<string, number>();
      const PAGE_SIZE = 1000;
      let from = 0;

      while (true) {
        const { data: pageRows, error: reelsErr } = await supabase
          .from('saved_reels')
          .select('creator_id')
          .eq('instagram_sender_id', trimmedSender)
          .order('id', { ascending: true })
          .range(from, from + PAGE_SIZE - 1);

        if (reelsErr) {
          throw new Error(`Supabase getCreators for sender failed: ${reelsErr.message}`);
        }

        if (!pageRows || pageRows.length === 0) {
          break;
        }

        for (const row of pageRows) {
          if (row.creator_id) {
            counts.set(row.creator_id, (counts.get(row.creator_id) || 0) + 1);
          }
        }

        if (pageRows.length < PAGE_SIZE) {
          break;
        }
        from += PAGE_SIZE;
      }

      const creatorIds = Array.from(counts.keys());
      if (creatorIds.length === 0) return [];

      const BATCH_SIZE = 200;
      const creatorRows: any[] = [];
      for (let i = 0; i < creatorIds.length; i += BATCH_SIZE) {
        const batchIds = creatorIds.slice(i, i + BATCH_SIZE);
        const { data: batchData, error: creatorErr } = await supabase
          .from('creators')
          .select('*')
          .in('id', batchIds);

        if (creatorErr) {
          throw new Error(`Supabase getCreators details for sender failed: ${creatorErr.message}`);
        }

        if (batchData) {
          creatorRows.push(...batchData);
        }
      }

      const result: Creator[] = creatorRows.map((c: any) => ({
        id: c.id,
        instagram_user_id: c.instagram_user_id,
        username: c.username,
        display_name: c.display_name,
        profile_picture_url: c.profile_picture_url,
        created_at: c.created_at,
        updated_at: c.updated_at,
        saved_count: counts.get(c.id) || 0,
      }));

      result.sort(
        (a, b) =>
          (b.saved_count || 0) - (a.saved_count || 0) || a.username.localeCompare(b.username),
      );
      return result;
    }

    const now = Date.now();
    if (Repository.creatorsCache && now - Repository.creatorsCacheAt < CREATORS_CACHE_TTL_MS) {
      return Repository.creatorsCache;
    }

    if (Repository.creatorsInFlight) {
      return Repository.creatorsInFlight;
    }

    const generation = Repository.creatorsCacheGeneration;
    const loader = (async () => {
      const supabase = getSupabase();
      const BATCH_SIZE = 1000;
      const {
        data: firstBatch,
        count,
        error,
      } = await supabase
        .from('creators')
        .select('*, saved_reels(count)', { count: 'exact' })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(0, BATCH_SIZE - 1);

      if (error) {
        throw new Error(`Supabase getCreators failed: ${error.message}`);
      }

      const allRows: any[] = [...(firstBatch || [])];
      const totalCount = typeof count === 'number' ? count : allRows.length;
      const MAX_CREATOR_PAGES = 20;

      if (totalCount > BATCH_SIZE && firstBatch && firstBatch.length === BATCH_SIZE) {
        const totalPages = Math.min(MAX_CREATOR_PAGES, Math.ceil(totalCount / BATCH_SIZE));
        if (totalCount > MAX_CREATOR_PAGES * BATCH_SIZE) {
          console.warn(
            `[Repository] Creator directory truncated at ${MAX_CREATOR_PAGES * BATCH_SIZE} of ${totalCount} rows`,
          );
        }
        const CREATOR_PAGE_CONCURRENCY = 4;
        for (let startPage = 1; startPage < totalPages; startPage += CREATOR_PAGE_CONCURRENCY) {
          const endPage = Math.min(totalPages, startPage + CREATOR_PAGE_CONCURRENCY);
          const batchRequests: Promise<any>[] = [];
          for (let p = startPage; p < endPage; p++) {
            const from = p * BATCH_SIZE;
            const to = from + BATCH_SIZE - 1;
            batchRequests.push(
              Promise.resolve(
                supabase
                  .from('creators')
                  .select('*, saved_reels(count)')
                  .order('created_at', { ascending: true })
                  .order('id', { ascending: true })
                  .range(from, to),
              ),
            );
          }
          const responses = await Promise.all(batchRequests);
          for (const res of responses) {
            if (res.error) {
              throw new Error(`Supabase getCreators page failed: ${res.error.message}`);
            }
            if (Array.isArray(res.data)) {
              allRows.push(...res.data);
            }
          }
        }
      }

      const result: Creator[] = allRows.map((c: any) => ({
        id: c.id,
        instagram_user_id: c.instagram_user_id,
        username: c.username,
        display_name: c.display_name,
        profile_picture_url: c.profile_picture_url,
        created_at: c.created_at,
        updated_at: c.updated_at,
        saved_count: c.saved_reels?.[0]?.count || 0,
      }));

      result.sort(
        (a, b) =>
          (b.saved_count || 0) - (a.saved_count || 0) || a.username.localeCompare(b.username),
      );

      if (generation === Repository.creatorsCacheGeneration) {
        Repository.creatorsCache = result;
        Repository.creatorsCacheAt = Date.now();
      }
      return result;
    })();

    Repository.creatorsInFlight = loader;
    try {
      return await loader;
    } finally {
      if (Repository.creatorsInFlight === loader) {
        Repository.creatorsInFlight = null;
      }
    }
  }

  /**
   * Filters and bounds the sorted creator directory for quick-filter UI requests so clients never
   * download thousands of unused creator rows.
   */
  static async queryCreators(opts: CreatorQueryOptions = {}): Promise<CreatorQueryResult> {
    const all = await Repository.getCreators(opts.instagramSenderId);
    const totalCount = all.length;

    const rawQ = String(opts.q || '')
      .trim()
      .toLowerCase();
    const handleQ = rawQ.replace(/^@+/, '');

    const matched = handleQ
      ? all.filter((c) => {
          const handle = String(c.username || '').toLowerCase();
          const display = String(c.display_name || '').toLowerCase();
          return (
            handle.includes(handleQ) ||
            display.includes(rawQ) ||
            (rawQ !== handleQ && display.includes(handleQ))
          );
        })
      : all;

    const matchCount = matched.length;
    const hasValidLimit =
      typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0;
    const boundedLimit = hasValidLimit ? Math.floor(opts.limit!) : matched.length;
    let sliced = hasValidLimit ? matched.slice(0, boundedLimit) : [...matched];

    if (!handleQ && opts.includeId && !sliced.some((c) => c.id === opts.includeId)) {
      const pinned = all.find((c) => c.id === opts.includeId);
      if (pinned) {
        sliced = hasValidLimit ? [pinned, ...sliced].slice(0, boundedLimit) : [pinned, ...sliced];
      }
    }

    return {
      creators: sliced,
      totalCount,
      matchCount,
    };
  }

  /**
   * Retrieves a creator's saved reels and posts ordered chronologically by `effective_saved_at` descending.
   * When `instagramSenderId` is provided (non-admin), filters items strictly to that sender.
   */
  static async getReelsByCreatorUsername(
    username: string,
    options?: { mediaType?: SavedMediaType | 'all'; instagramSenderId?: string },
  ): Promise<{
    creator: Creator | null;
    reels: SavedReel[];
    totalReelsCount: number;
    totalPostsCount: number;
  }> {
    const cleanUsername = username.replace(/^@/, '').trim().toLowerCase();
    const mediaFilter = options?.mediaType ?? 'all';
    const trimmedSender = String(options?.instagramSenderId || '').trim();
    const isScoped = Boolean(trimmedSender && trimmedSender !== 'admin');
    if (!cleanUsername) return { creator: null, reels: [], totalReelsCount: 0, totalPostsCount: 0 };

    const { handle: sanitizedHandle, text: sanitizedText } =
      sanitizePostgrestSearchTerm(cleanUsername);
    const safeTerm = sanitizedHandle || sanitizedText;
    if (!safeTerm) return { creator: null, reels: [], totalReelsCount: 0, totalPostsCount: 0 };

    const sortCreatorItems = (items: SavedReel[]): SavedReel[] =>
      [...items].sort((a, b) => {
        const effectiveSavedDiff =
          parseTimestampMs(resolveEffectiveSavedAt(b)) -
          parseTimestampMs(resolveEffectiveSavedAt(a));
        if (effectiveSavedDiff !== 0) return effectiveSavedDiff;
        const rankDiff = (a.save_order_rank || 0) - (b.save_order_rank || 0);
        if (rankDiff !== 0) return rankDiff;
        const createdDiff =
          parseTimestampMs(b.created_at || b.first_detected_at) -
          parseTimestampMs(a.created_at || a.first_detected_at);
        if (createdDiff !== 0) return createdDiff;
        return String(a.id).localeCompare(String(b.id));
      });

    if (!isSupabaseConfigured()) {
      let matchedCreators = Array.from(memoryStore.creators.values()).filter(
        (c) => c.username.toLowerCase() === cleanUsername,
      );
      if (matchedCreators.length === 0) {
        matchedCreators = Array.from(memoryStore.creators.values()).filter(
          (c) =>
            c.username.toLowerCase().includes(cleanUsername) ||
            (c.display_name && c.display_name.toLowerCase().includes(cleanUsername)),
        );
      }
      if (matchedCreators.length === 0)
        return { creator: null, reels: [], totalReelsCount: 0, totalPostsCount: 0 };

      const creatorIds = new Set(matchedCreators.map((c) => c.id));
      const primaryCreator =
        matchedCreators.find((c) => c.display_name && c.profile_picture_url) ||
        matchedCreators.find((c) => c.display_name) ||
        matchedCreators[0];

      const allItems = sortCreatorItems(
        Array.from(memoryStore.reels.values())
          .filter(
            (r) =>
              creatorIds.has(r.creator_id) &&
              (!isScoped || r.instagram_sender_id === trimmedSender),
          )
          .map((r) => ({
            ...r,
            media_type: classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }),
            creator: primaryCreator,
          })),
      );

      let totalReelsCount = 0;
      let totalPostsCount = 0;
      for (const item of allItems) {
        if (item.media_type === 'post') totalPostsCount++;
        else totalReelsCount++;
      }

      const filtered =
        mediaFilter === 'all' ? allItems : allItems.filter((r) => r.media_type === mediaFilter);

      if (isScoped && totalReelsCount + totalPostsCount === 0) {
        return { creator: null, reels: [], totalReelsCount: 0, totalPostsCount: 0 };
      }

      return { creator: primaryCreator, reels: filtered, totalReelsCount, totalPostsCount };
    }

    const supabase = getSupabase();
    // 1. Try exact match first across all creator records with this username (bounded to 20 rows)
    let { data: creators } = await supabase
      .from('creators')
      .select('*')
      .ilike('username', safeTerm)
      .limit(20);

    // 2. If no exact match, try sanitized partial match on username or display_name
    if (!creators || creators.length === 0) {
      const { data: partialCreators } = await supabase
        .from('creators')
        .select('*')
        .or(`username.ilike.%${safeTerm}%,display_name.ilike.%${safeTerm}%`)
        .limit(10);
      creators = partialCreators || [];
    }

    if (!creators || creators.length === 0) {
      return { creator: null, reels: [], totalReelsCount: 0, totalPostsCount: 0 };
    }

    // Pick best primary creator record for display information
    const primaryCreator =
      creators.find((c) => c.display_name && c.profile_picture_url) ||
      creators.find((c) => c.display_name) ||
      creators[0];

    const creatorIds = creators.map((c) => c.id);

    const applySenderScope = (query: any) => {
      return isScoped ? query.eq('instagram_sender_id', trimmedSender) : query;
    };

    const buildTypeQuery = (type: SavedMediaType) =>
      applySenderScope(
        supabase
          .from('saved_reels')
          .select('*, creator:creators(*)')
          .in('creator_id', creatorIds)
          .eq('media_type', type),
      )
        .order('effective_saved_at', { ascending: false })
        .order('save_order_rank', { ascending: true })
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .limit(25);

    const [reelsCountRes, postsCountRes, reelsRowsRes, postsRowsRes] = await Promise.all([
      applySenderScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .in('creator_id', creatorIds)
          .eq('media_type', 'reel'),
      ),
      applySenderScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .in('creator_id', creatorIds)
          .eq('media_type', 'post'),
      ),
      mediaFilter === 'post' ? Promise.resolve({ data: [], error: null }) : buildTypeQuery('reel'),
      mediaFilter === 'reel' ? Promise.resolve({ data: [], error: null }) : buildTypeQuery('post'),
    ]);

    if (reelsRowsRes.error || postsRowsRes.error) {
      const errMsg = reelsRowsRes.error?.message || postsRowsRes.error?.message || 'unknown error';
      console.error(`[Repository] Error fetching items for creator ${primaryCreator.id}:`, errMsg);
      return {
        creator: primaryCreator as Creator,
        reels: [],
        totalReelsCount: reelsCountRes.count || 0,
        totalPostsCount: postsCountRes.count || 0,
      };
    }

    const totalReels = reelsCountRes.count || 0;
    const totalPosts = postsCountRes.count || 0;
    if (isScoped && totalReels + totalPosts === 0) {
      return { creator: null, reels: [], totalReelsCount: 0, totalPostsCount: 0 };
    }

    const combinedRows = [...(reelsRowsRes.data || []), ...(postsRowsRes.data || [])].map((r) => ({
      ...r,
      media_type: classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }),
      creator: r.creator || primaryCreator,
    })) as SavedReel[];

    return {
      creator: primaryCreator as Creator,
      reels: sortCreatorItems(combinedRows),
      totalReelsCount: totalReels,
      totalPostsCount: totalPosts,
    };
  }

  /**
   * Computes aggregate library counts, weekly/monthly `effective_saved_at` activity, and top creators.
   * When `senderId` is provided (non-admin), scopes all counts and creator rankings strictly to that sender.
   */
  static async getStats(senderId?: string): Promise<LibraryStats> {
    const trimmedSender = String(senderId || '').trim();
    if (!isSupabaseConfigured()) {
      return memoryStore.getStats(trimmedSender || undefined);
    }

    const isScoped = Boolean(trimmedSender && trimmedSender !== 'admin');
    const supabase = getSupabase();
    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

    const applyScope = (query: any) => {
      return isScoped ? query.eq('instagram_sender_id', trimmedSender) : query;
    };

    const [
      totalReelsRes,
      savedOnIgRes,
      botSentRes,
      reelsCountRes,
      postsCountRes,
      creatorsRes,
      weekRes,
      monthRes,
      unwatchedRes,
      watchedRes,
      watchLaterRes,
    ] = await Promise.all([
      applyScope(supabase.from('saved_reels').select('*', { count: 'exact', head: true })),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .eq('is_saved_on_instagram', true),
      ),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .eq('is_saved_on_instagram', false),
      ),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .eq('media_type', 'reel'),
      ),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .eq('media_type', 'post'),
      ),
      Repository.getCreators(trimmedSender || undefined),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .gte('effective_saved_at', sevenDaysAgo),
      ),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .gte('effective_saved_at', thirtyDaysAgo),
      ),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .eq('watch_status', 'unwatched'),
      ),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .eq('watch_status', 'watched'),
      ),
      applyScope(
        supabase
          .from('saved_reels')
          .select('*', { count: 'exact', head: true })
          .eq('watch_status', 'watch_later'),
      ),
    ]);

    const topCreators = creatorsRes.slice(0, 5).map((c) => ({
      id: c.id,
      username: c.username,
      display_name: c.display_name,
      profile_picture_url: c.profile_picture_url,
      count: c.saved_count || 0,
    }));

    return {
      totalReels: totalReelsRes.count || 0,
      savedOnInstagramCount: savedOnIgRes.count || 0,
      botSentCount: botSentRes.count || 0,
      reelsCount: reelsCountRes.count || 0,
      postsCount: postsCountRes.count || 0,
      totalCreators: creatorsRes.length,
      savedThisWeek: weekRes.count || 0,
      savedThisMonth: monthRes.count || 0,
      unwatchedCount: unwatchedRes.count || 0,
      watchedCount: watchedRes.count || 0,
      watchLaterCount: watchLaterRes.count || 0,
      topCreators,
    };
  }

  /**
   * Clears in-memory store state for isolated unit tests (no-op when Supabase is configured).
   */
  static resetMemoryStoreForTests(): void {
    if (!isSupabaseConfigured()) {
      memoryStore.creators.clear();
      memoryStore.reels.clear();
      memoryStore.latestAdditionReelIdBySender.clear();
      memoryStore.webhookEvents.clear();
      memoryStore.webhookOperationCheckpoints.clear();
      memoryStore.senderDeletionTombstones.clear();
      memoryStore.notificationTokens.clear();
      memoryStore.calendarExportTokens.clear();
      memoryStore.webhookEventSeq = 0;
    }
  }

  static async updateWatchStatus(
    id: string,
    status: WatchStatus,
    senderId?: string,
  ): Promise<SavedReel | null> {
    const trimmedSender = String(senderId || '').trim();
    const updatedRow = await (async (): Promise<SavedReel | null> => {
      if (!isSupabaseConfigured()) {
        return memoryStore.updateWatchStatus(id, status, trimmedSender || undefined);
      }

      const supabase = getSupabase();
      const updatePayload: Record<string, any> = {
        watch_status: status,
        updated_at: new Date().toISOString(),
      };
      if (status !== 'watch_later') {
        updatePayload.next_reminder_at = null;
        updatePayload.awaiting_reminder_choice_until = null;
        updatePayload.reminder_delivery_status = 'idle';
        updatePayload.reminder_claim_token = null;
        updatePayload.reminder_claimed_at = null;
        updatePayload.reminder_claim_expires_at = null;
      }

      let query = supabase
        .from('saved_reels')
        .update(updatePayload)
        .eq('id', id)
        .eq('is_staging_test', isStagingEnvironment());
      if (trimmedSender && trimmedSender !== 'admin') {
        query = query.eq('instagram_sender_id', trimmedSender);
      }

      const { data, error } = await query.select('*, creator:creators(*)').maybeSingle();

      if (error) {
        throw new Error(`Failed to update watch status: ${error.message}`);
      }

      return (data as SavedReel) || null;
    })();

    if (updatedRow?.instagram_sender_id) {
      await notifyReminderScheduleChanged({
        senderId: updatedRow.instagram_sender_id,
        reason: `update_watch_status_${status}`,
        reelId: updatedRow.id,
        nextReminderAt: updatedRow.next_reminder_at ?? null,
      });
    }
    return updatedRow;
  }

  /**
   * Stores or clears a client-encrypted Zero-Knowledge note envelope on a saved reel.
   */
  static async updateEncryptedNoteForReel(
    id: string,
    encryptedNote: string | null,
    senderId?: string,
  ): Promise<SavedReel | null> {
    const trimmedSender = String(senderId || '').trim();
    if (!isSupabaseConfigured()) {
      return memoryStore.updateEncryptedNoteForReel(id, encryptedNote, trimmedSender || undefined);
    }

    const supabase = getSupabase();
    let query = supabase
      .from('saved_reels')
      .update({
        encrypted_note: encryptedNote,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id);

    if (trimmedSender && trimmedSender !== 'admin') {
      query = query.eq('instagram_sender_id', trimmedSender);
    }

    const { data, error } = await query.select('*, creator:creators(*)').maybeSingle();

    if (error) {
      throw new Error(`Failed to update encrypted note: ${error.message}`);
    }

    return (data as SavedReel) || null;
  }

  /**
   * Resolves the ordered Watch Later Reel IDs that a watched/stop command targets for an Instagram sender.
   * Callers performing retries can pin these IDs before the first write so newer Reels saved later are never targeted.
   */
  static async selectWatchLaterTargetIdsForSender(
    senderId: string,
    options?: { markAll?: boolean; includeUnattributedFallback?: boolean },
  ): Promise<string[]> {
    const trimmedSender = String(senderId || '').trim();
    const markAll = Boolean(options?.markAll);
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);

    if (!trimmedSender && !allowUnattributedFallback) {
      return [];
    }

    const isStaging = isStagingEnvironment();
    if (!isSupabaseConfigured()) {
      const activeWatchLater = Array.from(memoryStore.reels.values()).filter(
        (r) => r.watch_status === 'watch_later' && Boolean(r.is_staging_test) === isStaging,
      );
      let candidates = trimmedSender
        ? activeWatchLater.filter((r) => r.instagram_sender_id === trimmedSender)
        : [];
      if (allowUnattributedFallback && candidates.length === 0) {
        candidates = activeWatchLater.filter((r) => !String(r.instagram_sender_id || '').trim());
      }
      if (candidates.length === 0) {
        return [];
      }
      const ordered = sortWatchLaterReelsMostRecentFirst(
        candidates.map((r) => ({ ...r, creator: memoryStore.creators.get(r.creator_id) })),
      );
      return (markAll ? ordered : [ordered[0]]).map((r) => r.id);
    }

    const supabase = getSupabase();
    const fetchActiveCandidates = async (
      senderFilter: 'exact' | 'unattributed',
    ): Promise<SavedReel[]> => {
      let query = supabase
        .from('saved_reels')
        .select('id, updated_at, last_reminded_at, created_at, watch_status, instagram_sender_id')
        .eq('watch_status', 'watch_later')
        .order('updated_at', { ascending: false })
        .order('last_reminded_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false });

      if (senderFilter === 'exact') {
        query = query.eq('instagram_sender_id', trimmedSender);
      } else {
        query = query.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
      }

      const { data, error } = await query;
      if (error) {
        throw new Error(`Failed to fetch active watch-later reels: ${error.message}`);
      }
      return (data || []) as SavedReel[];
    };

    let candidates = trimmedSender ? await fetchActiveCandidates('exact') : [];
    if (allowUnattributedFallback && candidates.length === 0) {
      candidates = await fetchActiveCandidates('unattributed');
    }
    if (candidates.length === 0) {
      return [];
    }

    const ordered = sortWatchLaterReelsMostRecentFirst(candidates);
    return (markAll ? ordered : [ordered[0]]).map((r) => r.id);
  }

  /**
   * Marks either the most recently reminded/updated active Watch Later reel (default),
   * all active Watch Later reels (`markAll: true`), or an explicit pinned set (`targetReelIds`)
   * as watched for an Instagram sender.
   */
  static async markWatchedForInstagramSender(
    senderId: string,
    options?: {
      markAll?: boolean;
      includeUnattributedFallback?: boolean;
      targetReelIds?: string[];
    },
  ): Promise<MarkWatchedResult> {
    const trimmedSender = String(senderId || '').trim();
    const markAll = Boolean(options?.markAll);
    const allowUnattributedFallback = Boolean(options?.includeUnattributedFallback);
    const pinnedIdSet =
      options?.targetReelIds !== undefined ? new Set(options.targetReelIds) : null;
    const now = new Date().toISOString();

    if (!trimmedSender && !allowUnattributedFallback) {
      return { updatedReels: [], remainingCount: 0 };
    }

    const res = await (async (): Promise<MarkWatchedResult> => {
      const isStaging = isStagingEnvironment();
      if (!isSupabaseConfigured()) {
        const activeWatchLater = Array.from(memoryStore.reels.values()).filter(
          (r) => r.watch_status === 'watch_later' && Boolean(r.is_staging_test) === isStaging,
        );
        let matchedScope: 'exact' | 'unattributed' = 'exact';
        let candidates = trimmedSender
          ? activeWatchLater.filter((r) => r.instagram_sender_id === trimmedSender)
          : [];

        // Unattributed fallback is strictly opt-in (admin workflow only) so webhook senders cannot mark or view admin/UI reels
        if (allowUnattributedFallback && candidates.length === 0) {
          matchedScope = 'unattributed';
          candidates = activeWatchLater.filter((r) => !String(r.instagram_sender_id || '').trim());
        }

        if (candidates.length === 0) {
          return { updatedReels: [], remainingCount: 0 };
        }

        const ordered = sortWatchLaterReelsMostRecentFirst(
          candidates.map((r) => ({ ...r, creator: memoryStore.creators.get(r.creator_id) })),
        );
        const targets = pinnedIdSet
          ? ordered.filter((r) => pinnedIdSet.has(r.id))
          : markAll
            ? ordered
            : [ordered[0]];
        const updatedReels: SavedReel[] = [];

        for (const target of targets) {
          const stored = memoryStore.reels.get(target.id);
          const currentOwner = String(stored?.instagram_sender_id || '').trim();
          const scopeMatches =
            matchedScope === 'exact' ? currentOwner === trimmedSender : currentOwner === '';
          if (stored && stored.watch_status === 'watch_later' && scopeMatches) {
            stored.watch_status = 'watched';
            stored.next_reminder_at = null;
            stored.awaiting_reminder_choice_until = null;
            stored.updated_at = now;
            updatedReels.push({ ...stored, creator: memoryStore.creators.get(stored.creator_id) });
          }
        }

        const updatedIdSet = new Set(updatedReels.map((r) => r.id));
        const remainingReels = ordered.filter((r) => !updatedIdSet.has(r.id));
        const remainingCount = Math.max(0, ordered.length - updatedReels.length);
        return { updatedReels, remainingCount, remainingReels };
      }

      const supabase = getSupabase();

      const fetchActiveCandidates = async (
        senderFilter: 'exact' | 'unattributed',
      ): Promise<SavedReel[]> => {
        let query = supabase
          .from('saved_reels')
          .select('*, creator:creators(*)')
          .eq('watch_status', 'watch_later')
          .eq('is_staging_test', isStaging)
          .order('updated_at', { ascending: false })
          .order('last_reminded_at', { ascending: false, nullsFirst: false })
          .order('created_at', { ascending: false });

        if (senderFilter === 'exact') {
          query = query.eq('instagram_sender_id', trimmedSender);
        } else {
          query = query.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
        }

        const { data, error } = await query;
        if (error) {
          throw new Error(`Failed to fetch active watch-later reels: ${error.message}`);
        }
        return (data || []) as SavedReel[];
      };

      let matchedScope: 'exact' | 'unattributed' = 'exact';
      let candidates = trimmedSender ? await fetchActiveCandidates('exact') : [];

      if (allowUnattributedFallback && candidates.length === 0) {
        matchedScope = 'unattributed';
        candidates = await fetchActiveCandidates('unattributed');
      }

      if (candidates.length === 0) {
        return { updatedReels: [], remainingCount: 0 };
      }

      const ordered = sortWatchLaterReelsMostRecentFirst(candidates);
      const targets = pinnedIdSet
        ? ordered.filter((r) => pinnedIdSet.has(r.id))
        : markAll
          ? ordered
          : [ordered[0]];
      if (targets.length === 0) {
        return { updatedReels: [], remainingCount: ordered.length };
      }
      const targetIds = targets.map((r) => r.id);
      const orderIndex = new Map(targetIds.map((id, idx) => [id, idx]));

      const UPDATE_CHUNK_SIZE = 100;
      const allUpdatedRows: SavedReel[] = [];
      for (let i = 0; i < targetIds.length; i += UPDATE_CHUNK_SIZE) {
        const idChunk = targetIds.slice(i, i + UPDATE_CHUNK_SIZE);
        let updateQuery = supabase
          .from('saved_reels')
          .update({
            watch_status: 'watched',
            next_reminder_at: null,
            awaiting_reminder_choice_until: null,
            updated_at: now,
          })
          .in('id', idChunk)
          .eq('is_staging_test', isStaging)
          .eq('watch_status', 'watch_later');

        if (matchedScope === 'exact') {
          updateQuery = updateQuery.eq('instagram_sender_id', trimmedSender);
        } else {
          updateQuery = updateQuery.or('instagram_sender_id.is.null,instagram_sender_id.eq.');
        }

        const { data: updatedRows, error: updateErr } =
          await updateQuery.select('*, creator:creators(*)');

        if (updateErr) {
          throw new Error(`Failed to mark watch-later reels as watched: ${updateErr.message}`);
        }
        if (Array.isArray(updatedRows)) {
          allUpdatedRows.push(...(updatedRows as SavedReel[]));
        }
      }

      const updatedReels = allUpdatedRows.sort(
        (a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0),
      );
      const postUpdateRemaining = await fetchActiveCandidates(matchedScope);
      const remainingReels = sortWatchLaterReelsMostRecentFirst(postUpdateRemaining);
      const remainingCount = remainingReels.length;

      return { updatedReels, remainingCount, remainingReels };
    })();

    if (res.updatedReels.length > 0 && trimmedSender) {
      await notifyReminderScheduleChanged({
        senderId: trimmedSender,
        reason: markAll ? 'mark_watched_all' : 'mark_watched',
      });
    }
    return res;
  }

  static async getReelsAwaitingChoiceDue(options?: { senderId?: string }): Promise<SavedReel[]> {
    const now = new Date().toISOString();
    const cleanSender = options?.senderId ? String(options.senderId).trim() : undefined;
    const isStaging = isStagingEnvironment();
    if (isStaging && (!cleanSender || !isAuthorizedStagingTestSender(cleanSender))) {
      return [];
    }

    if (!isSupabaseConfigured()) {
      return Array.from(memoryStore.reels.values())
        .filter(
          (r) =>
            Boolean(r.is_staging_test) === isStaging &&
            (!cleanSender || r.instagram_sender_id === cleanSender) &&
            r.watch_status === 'watch_later' &&
            r.awaiting_reminder_choice_until &&
            r.awaiting_reminder_choice_until <= now,
        )
        .map((r) => ({ ...r, creator: memoryStore.creators.get(r.creator_id) }));
    }

    const supabase = getSupabase();
    let query = supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('watch_status', 'watch_later')
      .eq('is_staging_test', isStaging)
      .not('awaiting_reminder_choice_until', 'is', null)
      .lte('awaiting_reminder_choice_until', now);

    if (cleanSender) {
      query = query.eq('instagram_sender_id', cleanSender);
    }

    const { data, error } = await query;

    if (error || !data) return [];
    return data as SavedReel[];
  }

  static async activateDefaultReminder(
    id: string,
    expectedDeadline: string,
    defaultHours: number = 10,
  ): Promise<{ reel: SavedReel | null; targetTime: Date }> {
    const now = new Date();
    const targetTime = new Date(now.getTime() + defaultHours * 3600 * 1000);
    const targetIso = targetTime.toISOString();
    const isStaging = isStagingEnvironment();

    const activatedResult = await (async (): Promise<{
      reel: SavedReel | null;
      targetTime: Date;
    }> => {
      if (!isSupabaseConfigured()) {
        const reel = memoryStore.reels.get(id);
        if (reel && Boolean(reel.is_staging_test) === isStaging) {
          if (reel.awaiting_reminder_choice_until !== expectedDeadline) {
            return { reel: null, targetTime };
          }
          reel.awaiting_reminder_choice_until = null;
          reel.reminder_interval_hours = defaultHours;
          reel.reminder_interval_seconds = defaultHours * 3600;
          reel.next_reminder_at = targetIso;
          reel.reminder_delivery_status = 'scheduled';
          reel.reminder_claim_token = null;
          reel.reminder_claimed_at = null;
          reel.reminder_claim_expires_at = null;
          reel.reminder_attempt_count = 0;
          reel.reminder_last_error_category = null;
          reel.reminder_last_error = null;
          reel.updated_at = now.toISOString();
          reel.schedule_revision = nextScheduleRevisionString(reel.schedule_revision);
          return {
            reel: { ...reel, creator: memoryStore.creators.get(reel.creator_id) },
            targetTime,
          };
        }
        return { reel: null, targetTime };
      }

      const supabase = getSupabase();
      const { data: revRow, error: revErr } = await supabase
        .from('saved_reels')
        .select('schedule_revision')
        .eq('id', id)
        .maybeSingle();
      if (revErr) {
        throw new Error(`Failed to read schedule revision for default reminder: ${revErr.message}`);
      }
      if (!revRow) {
        return { reel: null, targetTime };
      }
      const currentRev = (parseScheduleRevision(revRow.schedule_revision) ?? 1n).toString();
      const { data, error } = await supabase
        .from('saved_reels')
        .update({
          awaiting_reminder_choice_until: null,
          reminder_interval_hours: defaultHours,
          reminder_interval_seconds: defaultHours * 3600,
          next_reminder_at: targetIso,
          reminder_delivery_status: 'scheduled',
          reminder_claim_token: null,
          reminder_claimed_at: null,
          reminder_claim_expires_at: null,
          reminder_attempt_count: 0,
          reminder_last_error_category: null,
          reminder_last_error: null,
          schedule_revision: nextScheduleRevisionString(currentRev),
          updated_at: now.toISOString(),
        })
        .eq('id', id)
        .eq('is_staging_test', isStaging)
        .eq('awaiting_reminder_choice_until', expectedDeadline)
        .eq('schedule_revision', currentRev)
        .select('*, creator:creators(*)')
        .maybeSingle();

      if (error) {
        throw new Error(`Failed to activate default reminder: ${error.message}`);
      }
      if (!data) {
        return { reel: null, targetTime };
      }

      return { reel: data as SavedReel, targetTime };
    })();

    if (activatedResult.reel?.instagram_sender_id) {
      await notifyReminderScheduleChanged({
        senderId: activatedResult.reel.instagram_sender_id,
        reason: 'activate_default_reminder',
        reelId: activatedResult.reel.id,
        nextReminderAt: activatedResult.reel.next_reminder_at ?? null,
      });
    }
    return activatedResult;
  }

  /**
   * Lists saved items still classified as `'reel'` with legacy `/reel/` URLs so a one-off recovery
   * job can re-check whether any DM-shared items were actually `/p/` posts.
   */
  static async getLegacyReelUrlCandidates(options?: {
    limit?: number;
    offset?: number;
  }): Promise<LegacyReelUrlCandidate[]> {
    const limit = Math.min(Math.max(1, Math.floor(options?.limit ?? 200)), 500);
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));

    if (!isSupabaseConfigured()) {
      const matches = Array.from(memoryStore.reels.values())
        .filter(
          (r) =>
            classifySavedMediaType({ mediaType: r.media_type, reelUrl: r.reel_url }) === 'reel' &&
            /instagram\.com\/(?:[a-zA-Z0-9._]+\/)?reel\//i.test(r.reel_url),
        )
        .sort((a, b) => {
          const cmp = b.first_detected_at.localeCompare(a.first_detected_at);
          return cmp !== 0 ? cmp : String(a.id).localeCompare(String(b.id));
        });

      return matches.slice(offset, offset + limit).map((r) => ({
        id: r.id,
        shortcode: r.shortcode,
        reel_url: r.reel_url,
        media_type: 'reel',
      }));
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('saved_reels')
      .select('id, shortcode, reel_url, media_type')
      .eq('media_type', 'reel')
      .ilike('reel_url', '%/reel/%')
      .order('first_detected_at', { ascending: false })
      .order('id', { ascending: true })
      .range(offset, offset + limit - 1);

    if (error) {
      throw new Error(`Failed to query legacy reel URL candidates: ${error.message}`);
    }

    return (data || []).map((row: any) => ({
      id: String(row.id),
      shortcode: String(row.shortcode),
      reel_url: String(row.reel_url),
      media_type: 'reel',
    }));
  }

  /**
   * Updates both `media_type` and canonical `reel_url` for a recovered saved item so backfill
   * migrations remain idempotent on future reruns.
   */
  static async repairRecoveredMediaClassification(
    id: string,
    mediaType: SavedMediaType,
    canonicalUrl: string,
  ): Promise<boolean> {
    const now = new Date().toISOString();

    if (!isSupabaseConfigured()) {
      const existing = memoryStore.reels.get(id);
      if (!existing) return false;
      existing.media_type = mediaType;
      existing.reel_url = canonicalUrl;
      existing.updated_at = now;
      return true;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('saved_reels')
      .update({
        media_type: mediaType,
        reel_url: canonicalUrl,
        updated_at: now,
      })
      .eq('id', id)
      .select('id')
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to update recovered media classification for ${id}: ${error.message}`,
      );
    }

    return Boolean(data?.id);
  }

  /**
   * Looks up a saved item (with creator attribution) by Instagram shortcode across both
   * Supabase and in-memory fallback storage.
   *
   * - When `senderId` is a non-empty string, matches only that sender's row.
   * - When `senderId` is `null`, matches only an unattributed (admin/archive) row.
   * - When `senderId` is `undefined`, returns a deterministic match (preferring unattributed rows).
   */
  static async getSavedItemByShortcode(
    shortcode: string,
    senderId?: string | null,
  ): Promise<SavedReel | null> {
    const cleanCode = String(shortcode || '').trim();
    if (!cleanCode) return null;

    const hasExplicitScope = senderId !== undefined;
    const normalizedSender =
      senderId === null || senderId === undefined ? null : String(senderId).trim() || null;

    if (!isSupabaseConfigured()) {
      let fallbackMatch: SavedReel | null = null;
      for (const reel of memoryStore.reels.values()) {
        if (reel.shortcode !== cleanCode) continue;
        const rowSender = reel.instagram_sender_id
          ? String(reel.instagram_sender_id).trim() || null
          : null;
        if (hasExplicitScope) {
          if (rowSender === normalizedSender) {
            return {
              ...reel,
              media_type: classifySavedMediaType({
                mediaType: reel.media_type,
                reelUrl: reel.reel_url,
              }),
              creator: memoryStore.creators.get(reel.creator_id),
            };
          }
          continue;
        }
        if (rowSender === null) {
          return {
            ...reel,
            media_type: classifySavedMediaType({
              mediaType: reel.media_type,
              reelUrl: reel.reel_url,
            }),
            creator: memoryStore.creators.get(reel.creator_id),
          };
        }
        if (!fallbackMatch) {
          fallbackMatch = reel;
        }
      }
      if (!fallbackMatch) return null;
      return {
        ...fallbackMatch,
        media_type: classifySavedMediaType({
          mediaType: fallbackMatch.media_type,
          reelUrl: fallbackMatch.reel_url,
        }),
        creator: memoryStore.creators.get(fallbackMatch.creator_id),
      };
    }

    const supabase = getSupabase();
    let query = supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('shortcode', cleanCode);

    if (hasExplicitScope) {
      query = normalizedSender
        ? query.eq('instagram_sender_id', normalizedSender)
        : query.is('instagram_sender_id', null);
    } else {
      query = query.order('instagram_sender_id', { ascending: true, nullsFirst: true }).limit(1);
    }

    const { data, error } = await query.maybeSingle();

    if (error) {
      throw new Error(`Failed to look up saved item ${cleanCode}: ${error.message}`);
    }
    if (!data) {
      return null;
    }

    const row = data as SavedReel;
    return {
      ...row,
      media_type: classifySavedMediaType({ mediaType: row.media_type, reelUrl: row.reel_url }),
    };
  }

  /**
   * Looks up a single saved reel by exact row ID.
   */
  static async getSavedItemById(id: string): Promise<SavedReel | null> {
    const cleanId = String(id || '').trim();
    if (!cleanId) return null;

    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(cleanId);
      if (!reel) return null;
      return {
        ...reel,
        media_type: classifySavedMediaType({ mediaType: reel.media_type, reelUrl: reel.reel_url }),
        creator: memoryStore.creators.get(reel.creator_id),
      };
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('id', cleanId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to look up saved item ${cleanId}: ${error.message}`);
    }
    if (!data) return null;

    const row = data as SavedReel;
    return {
      ...row,
      media_type: classifySavedMediaType({ mediaType: row.media_type, reelUrl: row.reel_url }),
    };
  }

  private static senderDeletionTimestamps = new Map<string, number>();
  private static activeSenderDeletions = new Map<string, number>();
  private static senderDeletionGenerations = new Map<string, number>();
  private static senderTimezones = new Map<string, string>();
  private static senderTimezoneGenerations = new Map<string, number>();
  private static inFlightPreferenceWrites = new Map<string, Set<Promise<any>>>();
  private static inFlightReelWrites = new Map<string, Set<Promise<any>>>();

  /**
   * Clears in-memory caches for testing.
   */
  static resetSenderTimezonesForTesting(): void {
    Repository.senderTimezones.clear();
    Repository.senderTimezoneGenerations.clear();
    Repository.inFlightPreferenceWrites.clear();
    Repository.inFlightReelWrites.clear();
    Repository.activeSenderDeletions.clear();
  }

  private static trackInFlightPreferenceWrite(senderId: string, promise: Promise<any>): void {
    let set = Repository.inFlightPreferenceWrites.get(senderId);
    if (!set) {
      set = new Set();
      Repository.inFlightPreferenceWrites.set(senderId, set);
    }
    set.add(promise);
  }

  private static untrackInFlightPreferenceWrite(senderId: string, promise: Promise<any>): void {
    const set = Repository.inFlightPreferenceWrites.get(senderId);
    if (set) {
      set.delete(promise);
      if (set.size === 0) {
        Repository.inFlightPreferenceWrites.delete(senderId);
      }
    }
  }

  static async waitForInFlightPreferenceWrites(senderId: string): Promise<void> {
    const set = Repository.inFlightPreferenceWrites.get(senderId);
    if (set && set.size > 0) {
      await Promise.allSettled(Array.from(set));
    }
  }

  private static trackInFlightReelWrite(senderId: string, promise: Promise<any>): void {
    let set = Repository.inFlightReelWrites.get(senderId);
    if (!set) {
      set = new Set();
      Repository.inFlightReelWrites.set(senderId, set);
    }
    set.add(promise);
  }

  private static untrackInFlightReelWrite(senderId: string, promise: Promise<any>): void {
    const set = Repository.inFlightReelWrites.get(senderId);
    if (set) {
      set.delete(promise);
      if (set.size === 0) {
        Repository.inFlightReelWrites.delete(senderId);
      }
    }
  }

  static async waitForInFlightReelWrites(senderId: string): Promise<void> {
    const set = Repository.inFlightReelWrites.get(senderId);
    if (set && set.size > 0) {
      await Promise.allSettled(Array.from(set));
    }
  }

  /**
   * Retrieves the configured timezone for an Instagram sender ID, falling back to
   * APP_TIMEZONE or 'UTC'.
   */
  static async getSenderTimezone(senderId: string): Promise<string> {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) {
      return process.env.APP_TIMEZONE || process.env.TZ || 'UTC';
    }

    if (Repository.senderTimezones.has(trimmed)) {
      return Repository.senderTimezones.get(trimmed)!;
    }

    const lookupGen = Repository.senderTimezoneGenerations.get(trimmed) || 0;

    if (isSupabaseConfigured()) {
      try {
        const supabase = getSupabase();
        const { data, error } = await supabase
          .from('sender_preferences')
          .select('timezone')
          .eq('sender_id', trimmed)
          .maybeSingle();

        const currentGen = Repository.senderTimezoneGenerations.get(trimmed) || 0;
        if (currentGen !== lookupGen) {
          return (
            Repository.senderTimezones.get(trimmed) ||
            process.env.APP_TIMEZONE ||
            process.env.TZ ||
            'UTC'
          );
        }

        if (!error && data?.timezone) {
          Repository.senderTimezones.set(trimmed, data.timezone);
          return data.timezone;
        }
      } catch {
        // Table may not exist yet in older Supabase instances; fall back gracefully
      }
    }

    const currentGen = Repository.senderTimezoneGenerations.get(trimmed) || 0;
    if (currentGen !== lookupGen) {
      return (
        Repository.senderTimezones.get(trimmed) ||
        process.env.APP_TIMEZONE ||
        process.env.TZ ||
        'UTC'
      );
    }

    return process.env.APP_TIMEZONE || process.env.TZ || 'UTC';
  }

  /**
   * Checks whether an Instagram sender ID has previous activity (saved items or stored preferences),
   * distinguishing returning users from first-time users.
   */
  static async hasSenderActivity(senderId: string): Promise<boolean> {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return false;

    if (!isSupabaseConfigured()) {
      if (
        Repository.senderTimezones.has(trimmed) ||
        memoryStore.latestAdditionReelIdBySender.has(trimmed)
      ) {
        return true;
      }
      for (const r of memoryStore.reels.values()) {
        if (r.instagram_sender_id === trimmed) return true;
      }
      return false;
    }

    try {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('saved_reels')
        .select('id')
        .eq('instagram_sender_id', trimmed)
        .limit(1);

      if (!error && Array.isArray(data) && data.length > 0) {
        return true;
      }

      const { data: prefData } = await supabase
        .from('sender_preferences')
        .select('sender_id')
        .eq('sender_id', trimmed)
        .limit(1);

      return Array.isArray(prefData) && prefData.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Persists the preferred timezone for an Instagram sender ID.
   * Resolves common abbreviations (e.g. IST, EST, PST, London) to canonical IANA names.
   */
  static async setSenderTimezone(senderId: string, timezoneInput: string): Promise<string | null> {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return null;

    if (Repository.isSenderInRecentDeletion(trimmed)) {
      console.warn(
        `[Repository] Rejecting timezone upsert for sender ${trimmed} due to active deletion barrier window`,
      );
      throw new SenderDeletionBarrierError(trimmed);
    }

    const resolved = resolveTimeZone(timezoneInput);
    if (!resolved) return null;

    let resolveInFlight!: () => void;
    const inFlightPromise = new Promise<void>((res) => {
      resolveInFlight = res;
    });
    Repository.trackInFlightPreferenceWrite(trimmed, inFlightPromise);

    try {
      if (isSupabaseConfigured()) {
        const supabase = getSupabase();
        const { error } = await supabase.from('sender_preferences').upsert(
          {
            sender_id: trimmed,
            timezone: resolved,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'sender_id' },
        );
        if (error) {
          throw new Error(
            `Failed to persist sender timezone preference for ${trimmed}: ${error.message}`,
          );
        }
      }

      if (Repository.isSenderInRecentDeletion(trimmed)) {
        console.warn(
          `[Repository] Rejecting timezone cache commit for sender ${trimmed} due to active deletion barrier window`,
        );
        throw new SenderDeletionBarrierError(trimmed);
      }

      const nextGen = (Repository.senderTimezoneGenerations.get(trimmed) || 0) + 1;
      Repository.senderTimezoneGenerations.set(trimmed, nextGen);
      Repository.senderTimezones.set(trimmed, resolved);

      return resolved;
    } finally {
      Repository.untrackInFlightPreferenceWrite(trimmed, inFlightPromise);
      resolveInFlight();
    }
  }

  static recordSenderDeletion(senderId: string): void {
    const trimmed = String(senderId || '').trim();
    if (trimmed) {
      Repository.senderDeletionTimestamps.set(trimmed, Date.now());
    }
  }

  static isSenderDeletionActive(senderId: string): boolean {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return false;
    return (Repository.activeSenderDeletions.get(trimmed) || 0) > 0;
  }

  static isSenderInRecentDeletion(senderId: string, windowMs = 60_000): boolean {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return false;
    if ((Repository.activeSenderDeletions.get(trimmed) || 0) > 0) {
      return true;
    }
    const ts = Repository.senderDeletionTimestamps.get(trimmed);
    if (!ts) return false;
    if (Date.now() - ts > windowMs) {
      Repository.senderDeletionTimestamps.delete(trimmed);
      return false;
    }
    return true;
  }

  static getSenderDeletionGeneration(senderId: string): number {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return 0;
    return Repository.senderDeletionGenerations.get(trimmed) || 0;
  }

  static resetDeletionTimestampsForTesting(): void {
    Repository.activeSenderDeletions.clear();
    Repository.senderDeletionTimestamps.clear();
    Repository.senderDeletionGenerations.clear();
    memoryStore.senderDeletionTombstones.clear();
    clearTokenRevocationsForTesting();
  }

  /**
   * Permanently deletes all saved reels and data associated with an Instagram sender ID
   * for compliance with Meta User Data Deletion requests.
   */
  static async deleteOtpRecordsForPrincipal(principalKey: string): Promise<void> {
    if (!isSupabaseConfigured()) return;
    const supabase = getSupabase();
    const { error } = await supabase.from('vault_otps').delete().eq('principal_key', principalKey);
    if (error) {
      throw new Error(`Failed to delete durable OTPs for sender: ${error.message}`);
    }
    const { error: histErr } = await supabase
      .from('vault_otp_history')
      .delete()
      .eq('principal_key', principalKey);
    if (histErr) {
      throw new Error(`Failed to delete durable OTP history for sender: ${histErr.message}`);
    }
  }

  static async deleteUserDataForSender(
    senderId: string,
    options?: {
      preserveActiveEventId?: string;
      preserveClaimToken?: string;
      includeUnattributed?: boolean;
    },
  ): Promise<number> {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return 0;

    const currentActive = (Repository.activeSenderDeletions.get(trimmed) || 0) + 1;
    Repository.activeSenderDeletions.set(trimmed, currentActive);
    Repository.recordSenderDeletion(trimmed);
    Repository.senderDeletionGenerations.set(
      trimmed,
      (Repository.senderDeletionGenerations.get(trimmed) || 0) + 1,
    );

    const includeUnattributed = Boolean(options?.includeUnattributed);
    const unattributedKey = '__unattributed_admin__';
    if (includeUnattributed) {
      Repository.activeSenderDeletions.set(
        unattributedKey,
        (Repository.activeSenderDeletions.get(unattributedKey) || 0) + 1,
      );
      Repository.recordSenderDeletion(unattributedKey);
    }

    try {
      await revokeTokensForSenderDurable(trimmed);
      await clearOtpsForSender(trimmed);
      await Promise.all([
        Repository.waitForInFlightPreferenceWrites(trimmed),
        Repository.waitForInFlightReelWrites(trimmed),
        ...(includeUnattributed ? [Repository.waitForInFlightReelWrites(unattributedKey)] : []),
      ]);

      const nextGen = (Repository.senderTimezoneGenerations.get(trimmed) || 0) + 1;
      Repository.senderTimezoneGenerations.set(trimmed, nextGen);
      Repository.senderTimezones.delete(trimmed);

      const preserveId = options?.preserveActiveEventId?.trim();
      const preserveToken = options?.preserveClaimToken?.trim();

      if (!isSupabaseConfigured()) {
        clearMagicAndPinForSender(trimmed);
        const now = new Date(Date.now()).toISOString();
        const prevTombstone = memoryStore.senderDeletionTombstones.get(trimmed);
        memoryStore.senderDeletionTombstones.set(trimmed, {
          deleted_at: now,
          generation: (prevTombstone?.generation || 0) + 1,
        });
        memoryStore.latestAdditionReelIdBySender.delete(trimmed);
        let count = 0;
        const includeUnattributed = Boolean(options?.includeUnattributed);
        const affectedCreatorIds = new Set<string>();
        for (const [id, reel] of memoryStore.reels.entries()) {
          if (
            reel.instagram_sender_id === trimmed ||
            (includeUnattributed &&
              (!reel.instagram_sender_id || !String(reel.instagram_sender_id).trim()))
          ) {
            affectedCreatorIds.add(reel.creator_id);
            memoryStore.reels.delete(id);
            count++;
          }
        }
        if (affectedCreatorIds.size > 0) {
          const stillReferenced = new Set<string>();
          for (const remaining of memoryStore.reels.values()) {
            stillReferenced.add(remaining.creator_id);
          }
          for (const cid of affectedCreatorIds) {
            if (!stillReferenced.has(cid)) {
              memoryStore.deletedCreatorIds.add(cid);
              for (const [uname, c] of memoryStore.creators.entries()) {
                if (c.id === cid) {
                  memoryStore.creators.delete(uname);
                }
              }
            }
          }
        }
        for (const [opId, cp] of memoryStore.webhookOperationCheckpoints.entries()) {
          if (cp.sender_id === trimmed) {
            memoryStore.webhookOperationCheckpoints.delete(opId);
          }
        }
        for (const [k, tok] of memoryStore.notificationTokens.entries()) {
          if (tok.instagram_sender_id === trimmed) {
            memoryStore.notificationTokens.delete(k);
          }
        }
        for (const [k, tok] of memoryStore.calendarExportTokens.entries()) {
          if (tok.instagram_sender_id === trimmed) {
            memoryStore.calendarExportTokens.delete(k);
          }
        }
        for (const [id, evt] of memoryStore.webhookEvents.entries()) {
          if (evt.sender_id === trimmed) {
            if (
              preserveId &&
              preserveToken &&
              evt.id === preserveId &&
              evt.claim_token === preserveToken
            ) {
              evt.sender_id = null;
              evt.payload = {
                object: 'instagram',
                entry: [],
                _reeler_deletion_confirm: { recipientId: trimmed },
              };
              evt.updated_at = now;
            } else {
              memoryStore.webhookEvents.delete(id);
            }
          }
        }
        await notifyReminderScheduleChanged({
          senderId: trimmed,
          reason: 'user_data_deleted',
          nextReminderAt: null,
        });
        return count;
      }

      const supabase = getSupabase();
      const { data: deletedCount, error: atomicDelErr } = await supabase.rpc(
        'delete_sender_data_atomic',
        {
          p_sender_id: trimmed,
          p_preserve_event_id: preserveId && preserveToken ? preserveId : null,
          p_preserve_claim_token: preserveId && preserveToken ? preserveToken : null,
          p_include_unattributed: Boolean(options?.includeUnattributed),
        },
      );
      if (atomicDelErr) {
        throw new Error(
          `Failed to atomically delete user data for sender ${trimmed}: ${atomicDelErr.message}`,
        );
      }

      const postDeleteGen = (Repository.senderTimezoneGenerations.get(trimmed) || 0) + 1;
      Repository.senderTimezoneGenerations.set(trimmed, postDeleteGen);
      Repository.senderTimezones.delete(trimmed);

      const finalDeleted =
        typeof deletedCount === 'number' ? deletedCount : Number(deletedCount || 0);
      await notifyReminderScheduleChanged({
        senderId: trimmed,
        reason: 'user_data_deleted',
        nextReminderAt: null,
      });
      return finalDeleted;
    } finally {
      Repository.recordSenderDeletion(trimmed);
      Repository.senderDeletionGenerations.set(
        trimmed,
        (Repository.senderDeletionGenerations.get(trimmed) || 0) + 1,
      );
      const remainingActive = (Repository.activeSenderDeletions.get(trimmed) || 1) - 1;
      if (remainingActive <= 0) {
        Repository.activeSenderDeletions.delete(trimmed);
      } else {
        Repository.activeSenderDeletions.set(trimmed, remainingActive);
      }
      if (includeUnattributed) {
        Repository.recordSenderDeletion(unattributedKey);
        const remUnattr = (Repository.activeSenderDeletions.get(unattributedKey) || 1) - 1;
        if (remUnattr <= 0) {
          Repository.activeSenderDeletions.delete(unattributedKey);
        } else {
          Repository.activeSenderDeletions.set(unattributedKey, remUnattr);
        }
      }
      const finalGen = (Repository.senderTimezoneGenerations.get(trimmed) || 0) + 1;
      Repository.senderTimezoneGenerations.set(trimmed, finalGen);
      Repository.senderTimezones.delete(trimmed);
    }
  }

  /**
   * Persists an incoming verified Meta webhook event to durable storage before acknowledgment.
   * Duplicate `eventKey` deliveries are idempotently ignored (`inserted: false`).
   */
  static async enqueueWebhookEvent(input: {
    eventKey: string;
    objectType: string;
    senderId?: string | null;
    messageId?: string | null;
    payload: unknown;
  }): Promise<{ inserted: boolean; record: WebhookEventRecord }> {
    const now = new Date().toISOString();
    const cleanKey = String(input.eventKey || '').trim();
    if (!cleanKey) {
      throw new Error('Cannot enqueue webhook event without an eventKey');
    }

    if (!isSupabaseConfigured()) {
      for (const existing of memoryStore.webhookEvents.values()) {
        if (existing.event_key === cleanKey) {
          return { inserted: false, record: { ...existing } };
        }
      }
      const record: WebhookEventRecord & { seq?: number } = {
        id: randomUUID(),
        event_key: cleanKey,
        object_type: input.objectType,
        sender_id: input.senderId ?? null,
        message_id: input.messageId ?? null,
        payload: input.payload,
        status: 'pending',
        attempts: 0,
        next_attempt_at: now,
        claimed_at: null,
        claim_expires_at: null,
        claim_token: null,
        last_error: null,
        processed_at: null,
        seq: ++memoryStore.webhookEventSeq,
        created_at: now,
        updated_at: now,
      };
      memoryStore.webhookEvents.set(record.id, record);
      return { inserted: true, record: { ...record } };
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('webhook_events')
      .upsert(
        {
          event_key: cleanKey,
          object_type: input.objectType,
          sender_id: input.senderId ?? null,
          message_id: input.messageId ?? null,
          payload: input.payload,
          status: 'pending',
          attempts: 0,
          next_attempt_at: now,
          updated_at: now,
        },
        { onConflict: 'event_key', ignoreDuplicates: true },
      )
      .select('*');

    if (error) {
      throw new Error(`Failed to persist webhook event: ${error.message}`);
    }

    if (Array.isArray(data) && data.length > 0) {
      return { inserted: true, record: data[0] as WebhookEventRecord };
    }

    const { data: existing, error: fetchErr } = await supabase
      .from('webhook_events')
      .select('*')
      .eq('event_key', cleanKey)
      .maybeSingle();

    if (fetchErr || !existing) {
      throw new Error(
        `Failed to reload existing duplicate webhook event: ${fetchErr?.message || 'not found'}`,
      );
    }
    return { inserted: false, record: existing as WebhookEventRecord };
  }

  /**
   * Atomically persists an entire webhook envelope's events as an ordered batch in one DB transaction,
   * serializing concurrent envelopes for the same sender while keeping distinct senders independent.
   */
  static async enqueueWebhookEventsBatch(
    inputs: Array<{
      eventKey: string;
      objectType: string;
      senderId?: string | null;
      messageId?: string | null;
      payload: unknown;
    }>,
  ): Promise<Array<{ inserted: boolean; record: WebhookEventRecord }>> {
    if (!Array.isArray(inputs) || inputs.length === 0) return [];
    if (!isSupabaseConfigured()) {
      const staged = inputs.map((item) => {
        const cleanKey = String(item.eventKey || '').trim();
        if (!cleanKey) {
          throw new Error('Webhook event_key must be non-empty');
        }
        const cleanObjectType = String(item.objectType || '').trim() || 'instagram';
        const cleanSender =
          typeof item.senderId === 'string' && item.senderId.trim() ? item.senderId.trim() : null;
        const cleanMsgId =
          typeof item.messageId === 'string' && item.messageId.trim()
            ? item.messageId.trim()
            : null;
        return {
          cleanKey,
          objectType: cleanObjectType,
          senderId: cleanSender,
          messageId: cleanMsgId,
          payload: item.payload,
        };
      });

      const now = new Date().toISOString();
      const results: Array<{ inserted: boolean; record: WebhookEventRecord }> = [];
      for (const item of staged) {
        let existing: (WebhookEventRecord & { seq?: number }) | undefined;
        for (const evt of memoryStore.webhookEvents.values()) {
          if (evt.event_key === item.cleanKey) {
            existing = evt;
            break;
          }
        }
        if (existing) {
          results.push({ inserted: false, record: { ...existing } });
          continue;
        }
        const record: WebhookEventRecord & { seq?: number } = {
          id: randomUUID(),
          event_key: item.cleanKey,
          object_type: item.objectType,
          sender_id: item.senderId,
          message_id: item.messageId,
          payload: item.payload,
          status: 'pending',
          attempts: 0,
          next_attempt_at: now,
          claimed_at: null,
          claim_expires_at: null,
          claim_token: null,
          last_error: null,
          processed_at: null,
          seq: ++memoryStore.webhookEventSeq,
          created_at: now,
          updated_at: now,
        };
        memoryStore.webhookEvents.set(record.id, record);
        results.push({ inserted: true, record: { ...record } });
      }
      return results;
    }

    const supabase = getSupabase();
    const payload = inputs.map((item) => ({
      event_key: String(item.eventKey || '').trim(),
      object_type: item.objectType,
      sender_id: item.senderId ?? null,
      message_id: item.messageId ?? null,
      payload: item.payload,
    }));
    const { data, error } = await supabase.rpc('enqueue_webhook_events_batch', {
      p_events: payload,
    });
    if (error) {
      throw new Error(`Failed to persist webhook event batch: ${error.message}`);
    }
    const rows = Array.isArray(data) ? data : [];
    return rows.map((entry: any) => ({
      inserted: Boolean(entry?.inserted),
      record: entry?.record as WebhookEventRecord,
    }));
  }

  /**
   * Atomically claims due pending, failed, or lease-expired webhook events for processing.
   */
  static async claimPendingWebhookEvents(
    limit = 10,
    leaseSeconds = 120,
  ): Promise<WebhookEventRecord[]> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresIso = new Date(nowMs + Math.max(10, leaseSeconds) * 1000).toISOString();
    const claimableStatuses: WebhookEventStatus[] = ['pending', 'failed', 'processing'];

    if (!isSupabaseConfigured()) {
      const unresolvedStatuses: WebhookEventStatus[] = ['pending', 'failed', 'processing'];
      const allEvents = Array.from(memoryStore.webhookEvents.values());
      const candidates = allEvents
        .filter((e) => {
          if (!claimableStatuses.includes(e.status)) return false;
          if (e.next_attempt_at > nowIso) return false;
          if (e.claim_expires_at && e.claim_expires_at > nowIso) return false;
          if (e.sender_id) {
            const eSeq = e.seq ?? 0;
            const hasEarlierUnresolved = allEvents.some(
              (other) =>
                other.sender_id === e.sender_id &&
                unresolvedStatuses.includes(other.status) &&
                (other.created_at < e.created_at ||
                  (other.created_at === e.created_at && (other.seq ?? 0) < eSeq)),
            );
            if (hasEarlierUnresolved) return false;
          }
          return true;
        })
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || (a.seq ?? 0) - (b.seq ?? 0))
        .slice(0, limit);

      const claimed: WebhookEventRecord[] = [];
      for (const evt of candidates) {
        const claimToken = randomUUID();
        evt.status = 'processing';
        evt.attempts = (evt.attempts || 0) + 1;
        evt.claimed_at = nowIso;
        evt.claim_expires_at = leaseExpiresIso;
        evt.claim_token = claimToken;
        evt.updated_at = nowIso;
        claimed.push({ ...evt });
      }
      return claimed;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('claim_pending_webhook_events', {
      p_limit: limit,
      p_lease_seconds: Math.max(0.01, leaseSeconds),
    });

    if (error) {
      throw new Error(`Failed to claim pending webhook events: ${error.message}`);
    }
    return (data || []) as WebhookEventRecord[];
  }

  /**
   * Marks a claimed webhook event as processed.
   */
  static async markWebhookEventProcessed(id: string, claimToken: string): Promise<boolean> {
    const now = new Date().toISOString();
    if (!isSupabaseConfigured()) {
      const evt = memoryStore.webhookEvents.get(id);
      if (!evt || evt.claim_token !== claimToken) return false;
      if (
        evt.payload &&
        typeof evt.payload === 'object' &&
        '_reeler_deletion_confirm' in (evt.payload as Record<string, unknown>)
      ) {
        evt.payload = { object: 'instagram', entry: [] };
      }
      evt.status = 'processed';
      evt.processed_at = now;
      evt.claim_token = null;
      evt.claimed_at = null;
      evt.claim_expires_at = null;
      evt.last_error = null;
      evt.updated_at = now;
      return true;
    }

    const supabase = getSupabase();
    const { data: existingRow, error: lookupErr } = await supabase
      .from('webhook_events')
      .select('payload')
      .eq('id', id)
      .eq('claim_token', claimToken)
      .maybeSingle();

    if (lookupErr) {
      throw new Error(
        `Failed to inspect webhook event before marking processed: ${lookupErr.message}`,
      );
    }

    const updateFields: Record<string, unknown> = {
      status: 'processed',
      processed_at: now,
      claim_token: null,
      claimed_at: null,
      claim_expires_at: null,
      last_error: null,
      updated_at: now,
    };
    if (
      existingRow?.payload &&
      typeof existingRow.payload === 'object' &&
      '_reeler_deletion_confirm' in (existingRow.payload as Record<string, unknown>)
    ) {
      updateFields.payload = { object: 'instagram', entry: [] };
    }

    const { data, error } = await supabase
      .from('webhook_events')
      .update(updateFields)
      .eq('id', id)
      .eq('claim_token', claimToken)
      .select('id');

    if (error) {
      throw new Error(`Failed to mark webhook event processed: ${error.message}`);
    }
    return Array.isArray(data) && data.length > 0;
  }

  /**
   * Marks a claimed webhook event as failed with exponential backoff, or dead_letter once maxAttempts is reached.
   */
  static async markWebhookEventFailed(
    id: string,
    claimToken: string,
    errorMessage: string,
    options?: { maxAttempts?: number; baseRetryDelayMs?: number },
  ): Promise<'retry_scheduled' | 'dead_letter' | 'not_owner'> {
    const maxAttempts = options?.maxAttempts ?? 5;
    const baseDelayMs = options?.baseRetryDelayMs ?? 15_000;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const sanitizedError = String(errorMessage || 'Unknown error').slice(0, 500);

    if (!isSupabaseConfigured()) {
      const evt = memoryStore.webhookEvents.get(id);
      if (!evt || evt.claim_token !== claimToken) return 'not_owner';
      const isDeadLetter = (evt.attempts || 1) >= maxAttempts;
      evt.status = isDeadLetter ? 'dead_letter' : 'failed';
      evt.last_error = sanitizedError;
      evt.claim_token = null;
      evt.claimed_at = null;
      evt.claim_expires_at = null;
      evt.updated_at = nowIso;
      if (isDeadLetter) {
        evt.processed_at = nowIso;
      } else {
        const delayMs = Math.min(
          3600_000,
          baseDelayMs * Math.pow(2, Math.max(0, (evt.attempts || 1) - 1)),
        );
        evt.next_attempt_at = new Date(nowMs + delayMs).toISOString();
      }
      return isDeadLetter ? 'dead_letter' : 'retry_scheduled';
    }

    const supabase = getSupabase();
    const { data: current, error: fetchErr } = await supabase
      .from('webhook_events')
      .select('attempts, claim_token')
      .eq('id', id)
      .maybeSingle();
    if (fetchErr) {
      throw new Error(`Failed to read webhook event for failure update: ${fetchErr.message}`);
    }
    if (!current || (current as { claim_token?: string | null }).claim_token !== claimToken) {
      return 'not_owner';
    }

    const attempts = (current as { attempts?: number }).attempts || 1;
    const isDeadLetter = attempts >= maxAttempts;
    const delayMs = Math.min(3600_000, baseDelayMs * Math.pow(2, Math.max(0, attempts - 1)));
    const nextAttemptAt = new Date(nowMs + delayMs).toISOString();

    const { data, error } = await supabase
      .from('webhook_events')
      .update({
        status: isDeadLetter ? 'dead_letter' : 'failed',
        last_error: sanitizedError,
        claim_token: null,
        claimed_at: null,
        claim_expires_at: null,
        next_attempt_at: isDeadLetter ? nowIso : nextAttemptAt,
        processed_at: isDeadLetter ? nowIso : null,
        updated_at: nowIso,
      })
      .eq('id', id)
      .eq('claim_token', claimToken)
      .select('id');

    if (error) {
      throw new Error(`Failed to update failed webhook event: ${error.message}`);
    }
    if (!Array.isArray(data) || data.length === 0) return 'not_owner';
    return isDeadLetter ? 'dead_letter' : 'retry_scheduled';
  }

  /**
   * Deletes old processed/dead-letter webhook records past the retention window.
   */
  static async cleanupProcessedWebhookEvents(
    retentionMs = 7 * 24 * 60 * 60 * 1000,
  ): Promise<number> {
    const cutoffIso = new Date(Date.now() - Math.max(60_000, retentionMs)).toISOString();
    if (!isSupabaseConfigured()) {
      let deleted = 0;
      for (const [id, evt] of memoryStore.webhookEvents.entries()) {
        if (
          (evt.status === 'processed' || evt.status === 'dead_letter') &&
          evt.processed_at &&
          evt.processed_at < cutoffIso
        ) {
          memoryStore.webhookEvents.delete(id);
          deleted++;
        }
      }
      const cpCutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      for (const [opId, cp] of memoryStore.webhookOperationCheckpoints.entries()) {
        if (cp.created_at < cpCutoffIso) {
          memoryStore.webhookOperationCheckpoints.delete(opId);
        }
      }
      const calRetentionCutoffIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      for (const [tokHash, tok] of memoryStore.calendarExportTokens.entries()) {
        if (tok.expires_at < calRetentionCutoffIso) {
          memoryStore.calendarExportTokens.delete(tokHash);
        }
      }
      return deleted;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('webhook_events')
      .delete()
      .in('status', ['processed', 'dead_letter'])
      .lt('processed_at', cutoffIso)
      .select('id');

    if (error) {
      throw new Error(`Failed to clean up processed webhook events: ${error.message}`);
    }

    const cpCutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const calRetentionCutoffIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const nowIso = new Date().toISOString();
    await supabase.from('webhook_operation_checkpoints').delete().lt('created_at', cpCutoffIso);
    await supabase.from('calendar_export_tokens').delete().lt('expires_at', calRetentionCutoffIso);
    await supabase.from('vault_rate_limits').delete().lte('reset_at', nowIso);
    await supabase.from('vault_rate_limit_attempts').delete().lte('expires_at', nowIso);
    await supabase.from('vault_otps').delete().lte('expires_at', nowIso);
    await supabase.from('vault_otp_history').delete().lte('expires_at', nowIso);
    return data?.length || 0;
  }

  /**
   * Returns aggregate webhook inbox counts for health/observability endpoints.
   */
  static async getWebhookInboxStats(): Promise<{
    pending: number;
    processing: number;
    failed: number;
    deadLetter: number;
    processed: number;
  }> {
    if (!isSupabaseConfigured()) {
      const counts = { pending: 0, processing: 0, failed: 0, deadLetter: 0, processed: 0 };
      for (const evt of memoryStore.webhookEvents.values()) {
        if (evt.status === 'pending') counts.pending++;
        else if (evt.status === 'processing') counts.processing++;
        else if (evt.status === 'failed') counts.failed++;
        else if (evt.status === 'dead_letter') counts.deadLetter++;
        else if (evt.status === 'processed') counts.processed++;
      }
      return counts;
    }

    const supabase = getSupabase();
    const statuses: Array<{
      status: WebhookEventStatus;
      key: 'pending' | 'processing' | 'failed' | 'deadLetter' | 'processed';
    }> = [
      { status: 'pending', key: 'pending' },
      { status: 'processing', key: 'processing' },
      { status: 'failed', key: 'failed' },
      { status: 'dead_letter', key: 'deadLetter' },
      { status: 'processed', key: 'processed' },
    ];
    const counts = { pending: 0, processing: 0, failed: 0, deadLetter: 0, processed: 0 };
    await Promise.all(
      statuses.map(async ({ status, key }) => {
        const { count, error } = await supabase
          .from('webhook_events')
          .select('*', { count: 'exact', head: true })
          .eq('status', status);
        if (error) {
          throw new Error(`Failed to query webhook_events count for ${status}: ${error.message}`);
        }
        if (typeof count === 'number') {
          counts[key] = count;
        }
      }),
    );
    return counts;
  }

  /**
   * Returns true when another webhook event for the same sender is currently pending or processing.
   */
  static async hasPendingOrProcessingWebhookForSender(
    senderId: string,
    excludeEventId?: string,
  ): Promise<boolean> {
    const cleanSenderId = String(senderId || '').trim();
    if (!cleanSenderId) return false;

    if (!isSupabaseConfigured()) {
      for (const evt of memoryStore.webhookEvents.values()) {
        if (
          evt.sender_id === cleanSenderId &&
          (evt.status === 'pending' || evt.status === 'processing') &&
          (!excludeEventId || evt.id !== excludeEventId)
        ) {
          return true;
        }
      }
      return false;
    }

    const supabase = getSupabase();
    let query = supabase
      .from('webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('sender_id', cleanSenderId)
      .in('status', ['pending', 'processing']);
    if (excludeEventId) {
      query = query.neq('id', excludeEventId);
    }
    const { count, error } = await query;
    if (error) {
      throw new Error(`Failed to check active webhooks for sender: ${error.message}`);
    }
    return Boolean(count && count > 0);
  }

  static async createCalendarExportToken(
    input: Omit<CalendarExportToken, 'created_at' | 'revoked_at'>,
  ): Promise<CalendarExportToken> {
    const nowIso = new Date().toISOString();
    const record: CalendarExportToken = {
      ...input,
      revoked_at: null,
      created_at: nowIso,
    };

    if (!isSupabaseConfigured()) {
      memoryStore.calendarExportTokens.set(record.token_hash, record);
      return { ...record };
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('calendar_export_tokens')
      .insert({
        token_hash: record.token_hash,
        saved_reel_id: record.saved_reel_id,
        instagram_sender_id: record.instagram_sender_id,
        reminder_target_at: record.reminder_target_at,
        timezone: record.timezone,
        event_uid: record.event_uid,
        expires_at: record.expires_at,
      })
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to persist calendar export token: ${error?.message || 'unknown error'}`,
      );
    }
    return data as CalendarExportToken;
  }

  /**
   * Atomically inserts a replacement calendar export token and revokes prior active tokens
   * for the same (saved_reel_id, instagram_sender_id) under a per-reel PostgreSQL advisory lock.
   */
  static async replaceCalendarExportToken(
    input: Omit<CalendarExportToken, 'created_at' | 'revoked_at'>,
    revokeExisting = true,
  ): Promise<CalendarExportToken> {
    if (!isSupabaseConfigured()) {
      if (
        Repository.isSenderDeletionActive(input.instagram_sender_id) ||
        Repository.isBlockedByMemoryTombstone(input.instagram_sender_id)
      ) {
        throw new Error('CALENDAR_EXPORT_STALE_SCHEDULE');
      }
      const reel = memoryStore.reels.get(input.saved_reel_id);
      if (
        !reel ||
        reel.watch_status !== 'watch_later' ||
        !reel.next_reminder_at ||
        Date.parse(reel.next_reminder_at) !== Date.parse(input.reminder_target_at)
      ) {
        throw new Error('CALENDAR_EXPORT_STALE_SCHEDULE');
      }
      if (!reel.instagram_sender_id) {
        throw new Error('CALENDAR_EXPORT_UNAVAILABLE_SENDERLESS');
      }
      if (reel.instagram_sender_id !== input.instagram_sender_id) {
        throw new Error('CALENDAR_EXPORT_UNAVAILABLE_OWNER');
      }
      if (memoryStore.calendarExportTokens.has(input.token_hash)) {
        throw new Error(
          'duplicate key value violates unique constraint "calendar_export_tokens_pkey"',
        );
      }
      const priorRevokedSnapshot = new Map<string, string | null>();
      for (const [hash, tok] of memoryStore.calendarExportTokens.entries()) {
        if (
          tok.saved_reel_id === input.saved_reel_id &&
          tok.instagram_sender_id === input.instagram_sender_id
        ) {
          priorRevokedSnapshot.set(hash, tok.revoked_at);
        }
      }
      const created = await Repository.createCalendarExportToken({
        ...input,
        schedule_revision: (parseScheduleRevision(reel.schedule_revision) ?? 1n).toString(),
      });
      if (revokeExisting) {
        try {
          await Repository.revokeCalendarExportTokensForReel(
            input.saved_reel_id,
            input.instagram_sender_id,
            input.token_hash,
          );
        } catch (revokeErr: any) {
          memoryStore.calendarExportTokens.delete(input.token_hash);
          for (const [hash, prevRevokedAt] of priorRevokedSnapshot.entries()) {
            const existingTok = memoryStore.calendarExportTokens.get(hash);
            if (existingTok) existingTok.revoked_at = prevRevokedAt;
          }
          throw revokeErr;
        }
      }
      return created;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('replace_calendar_export_token', {
      p_token_hash: input.token_hash,
      p_saved_reel_id: input.saved_reel_id,
      p_instagram_sender_id: input.instagram_sender_id,
      p_reminder_target_at: input.reminder_target_at,
      p_timezone: input.timezone,
      p_event_uid: input.event_uid,
      p_expires_at: input.expires_at,
      p_revoke_existing: revokeExisting,
    });

    if (error || !data) {
      throw new Error(
        `Failed to replace calendar export token: ${error?.message || 'unknown error'}`,
      );
    }
    const row = Array.isArray(data) ? data[0] : data;
    return row as CalendarExportToken;
  }

  static async getCalendarExportTokenByHash(
    tokenHash: string,
  ): Promise<CalendarExportToken | null> {
    const cleanHash = String(tokenHash || '').trim();
    if (!cleanHash) return null;

    if (!isSupabaseConfigured()) {
      const existing = memoryStore.calendarExportTokens.get(cleanHash);
      return existing ? { ...existing } : null;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('calendar_export_tokens')
      .select('*')
      .eq('token_hash', cleanHash)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to fetch calendar export token: ${error.message}`);
    }
    return (data as CalendarExportToken | null) ?? null;
  }

  static async revokeCalendarExportTokensForReel(
    savedReelId: string,
    senderId: string,
    excludeTokenHash?: string,
  ): Promise<void> {
    const cleanReelId = String(savedReelId || '').trim();
    const cleanSenderId = String(senderId || '').trim();
    const cleanExcludeHash = String(excludeTokenHash || '').trim();
    if (!cleanReelId || !cleanSenderId) return;

    const nowIso = new Date().toISOString();
    if (!isSupabaseConfigured()) {
      for (const tok of memoryStore.calendarExportTokens.values()) {
        if (
          tok.saved_reel_id === cleanReelId &&
          tok.instagram_sender_id === cleanSenderId &&
          !tok.revoked_at &&
          (!cleanExcludeHash || tok.token_hash !== cleanExcludeHash)
        ) {
          tok.revoked_at = nowIso;
        }
      }
      return;
    }

    const supabase = getSupabase();
    let query = supabase
      .from('calendar_export_tokens')
      .update({ revoked_at: nowIso })
      .eq('saved_reel_id', cleanReelId)
      .eq('instagram_sender_id', cleanSenderId)
      .is('revoked_at', null);
    if (cleanExcludeHash) {
      query = query.neq('token_hash', cleanExcludeHash);
    }
    const { error } = await query;

    if (error) {
      throw new Error(`Failed to revoke calendar export tokens for reel: ${error.message}`);
    }
  }

  static async revokeCalendarExportTokensIfScheduleMatches(
    savedReelId: string,
    senderId: string,
    expectedNextReminderAt: string | null,
  ): Promise<number> {
    const cleanReelId = String(savedReelId || '').trim();
    const cleanSenderId = String(senderId || '').trim();
    if (!cleanReelId || !cleanSenderId) return 0;

    const cleanExpected = expectedNextReminderAt ? String(expectedNextReminderAt).trim() : null;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (!isSupabaseConfigured()) {
      const reel = memoryStore.reels.get(cleanReelId);
      if (!reel || reel.instagram_sender_id !== cleanSenderId) {
        return 0;
      }
      if (cleanExpected !== null) {
        if (reel.watch_status !== 'watch_later' || !reel.next_reminder_at) {
          return 0;
        }
        const actualMs = Date.parse(reel.next_reminder_at);
        const expectedMs = Date.parse(cleanExpected);
        if (!Number.isFinite(actualMs) || !Number.isFinite(expectedMs) || actualMs !== expectedMs) {
          return 0;
        }
      } else if (reel.next_reminder_at !== null && reel.next_reminder_at !== undefined) {
        return 0;
      }
      if (reel.next_reminder_at) {
        const currentMs = Date.parse(reel.next_reminder_at);
        if (Number.isFinite(currentMs) && currentMs > nowMs + 24 * 60 * 60 * 1000) {
          return 0;
        }
      }
      let revoked = 0;
      for (const tok of memoryStore.calendarExportTokens.values()) {
        if (
          tok.saved_reel_id === cleanReelId &&
          tok.instagram_sender_id === cleanSenderId &&
          !tok.revoked_at
        ) {
          tok.revoked_at = nowIso;
          revoked++;
        }
      }
      return revoked;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc(
      'revoke_calendar_export_tokens_if_schedule_matches',
      {
        p_saved_reel_id: cleanReelId,
        p_instagram_sender_id: cleanSenderId,
        p_expected_next_reminder_at: cleanExpected,
      },
    );
    if (error) {
      throw new Error(`Failed to conditionally revoke calendar export tokens: ${error.message}`);
    }
    return typeof data === 'number' ? data : Number(data || 0);
  }

  static async revokeCalendarExportTokensForSender(senderId: string): Promise<void> {
    const cleanSenderId = String(senderId || '').trim();
    if (!cleanSenderId) return;

    const nowIso = new Date().toISOString();
    if (!isSupabaseConfigured()) {
      for (const tok of memoryStore.calendarExportTokens.values()) {
        if (tok.instagram_sender_id === cleanSenderId && !tok.revoked_at) {
          tok.revoked_at = nowIso;
        }
      }
      return;
    }

    const supabase = getSupabase();
    const { error } = await supabase
      .from('calendar_export_tokens')
      .update({ revoked_at: nowIso })
      .eq('instagram_sender_id', cleanSenderId)
      .is('revoked_at', null);

    if (error) {
      throw new Error(`Failed to revoke calendar export tokens for sender: ${error.message}`);
    }
  }

  static async isTokenBlockedBySenderDeletion(
    senderId: string,
    issuedAtIso: string,
  ): Promise<boolean> {
    const cleanSenderId = String(senderId || '').trim();
    if (!cleanSenderId) return false;

    if (!isSupabaseConfigured()) {
      return Repository.isBlockedByMemoryTombstone(cleanSenderId, issuedAtIso);
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('sender_deletion_tombstones')
      .select('deleted_at')
      .eq('sender_id', cleanSenderId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to check sender deletion tombstone: ${error.message}`);
    }
    if (!data?.deleted_at) return false;
    const deletedMs = Date.parse(String(data.deleted_at));
    const issuedMs = Date.parse(issuedAtIso);
    return Number.isFinite(deletedMs) && Number.isFinite(issuedMs) && deletedMs >= issuedMs;
  }

  /**
   * Reads a durable webhook business-operation checkpoint by operation ID.
   */
  static async getWebhookOperationCheckpoint(
    opId: string,
  ): Promise<WebhookOperationCheckpointRecord | null> {
    const cleanOpId = String(opId || '').trim();
    if (!cleanOpId) return null;

    if (!isSupabaseConfigured()) {
      const existing = memoryStore.webhookOperationCheckpoints.get(cleanOpId);
      return existing ? { ...existing } : null;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('webhook_operation_checkpoints')
      .select('*')
      .eq('op_id', cleanOpId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to read webhook operation checkpoint: ${error.message}`);
    }
    return (data as WebhookOperationCheckpointRecord) || null;
  }

  private static isBlockedByMemoryTombstone(senderId: string, eventCreatedAt?: string): boolean {
    const tombstone = memoryStore.senderDeletionTombstones.get(senderId);
    if (!tombstone) return false;
    const effectiveEventAt = eventCreatedAt || new Date(Date.now()).toISOString();
    return tombstone.deleted_at >= effectiveEventAt;
  }

  static async beginWebhookOperation(
    opId: string,
    senderId: string,
    startDeletionGen?: number,
    eventCreatedAt?: string,
  ): Promise<{ allowed: boolean; alreadyMutated: boolean }> {
    const cleanOpId = String(opId || '').trim();
    const cleanSender = String(senderId || '').trim();
    if (!cleanOpId || !cleanSender) return { allowed: true, alreadyMutated: false };
    if (
      Repository.isSenderDeletionActive(cleanSender) ||
      (typeof startDeletionGen === 'number' &&
        Repository.getSenderDeletionGeneration(cleanSender) !== startDeletionGen) ||
      Repository.isBlockedByMemoryTombstone(cleanSender, eventCreatedAt)
    ) {
      return { allowed: false, alreadyMutated: false };
    }

    if (!isSupabaseConfigured()) {
      const existing = memoryStore.webhookOperationCheckpoints.get(cleanOpId);
      if (existing?.state_mutated) {
        return { allowed: true, alreadyMutated: true };
      }
      if (!existing) {
        const now = new Date().toISOString();
        memoryStore.webhookOperationCheckpoints.set(cleanOpId, {
          op_id: cleanOpId,
          sender_id: cleanSender,
          state_mutated: false,
          mutation_committed_at: null,
          pending_replies: null,
          reply_expires_at: null,
          created_at: now,
          updated_at: now,
        });
      }
      return { allowed: true, alreadyMutated: false };
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('begin_webhook_operation', {
      p_op_id: cleanOpId,
      p_sender_id: cleanSender,
      p_event_created_at: eventCreatedAt || new Date().toISOString(),
    });
    if (error) {
      throw new Error(`Failed to begin webhook operation checkpoint: ${error.message}`);
    }
    const row = Array.isArray(data) ? data[0] : data;
    return {
      allowed: row ? Boolean(row.allowed) : true,
      alreadyMutated: row ? Boolean(row.already_mutated) : false,
    };
  }

  /**
   * Durably records that a webhook operation's state mutation committed so retries or
   * overlapping workers never re-execute the mutation. Refuses to resurrect data after sender deletion.
   */
  static async markWebhookOperationMutationCommitted(
    opId: string,
    senderId: string,
    startDeletionGen?: number,
    eventCreatedAt?: string,
  ): Promise<boolean> {
    const cleanOpId = String(opId || '').trim();
    const cleanSender = String(senderId || '').trim();
    if (!cleanOpId || !cleanSender) return false;
    if (
      Repository.isSenderDeletionActive(cleanSender) ||
      (typeof startDeletionGen === 'number' &&
        Repository.getSenderDeletionGeneration(cleanSender) !== startDeletionGen) ||
      Repository.isBlockedByMemoryTombstone(cleanSender, eventCreatedAt)
    ) {
      return false;
    }
    const now = new Date().toISOString();

    if (!isSupabaseConfigured()) {
      const existing = memoryStore.webhookOperationCheckpoints.get(cleanOpId);
      memoryStore.webhookOperationCheckpoints.set(cleanOpId, {
        op_id: cleanOpId,
        sender_id: cleanSender,
        state_mutated: true,
        mutation_committed_at: now,
        pending_replies: existing?.pending_replies ?? null,
        reply_expires_at: existing?.reply_expires_at ?? null,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      });
      return true;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('commit_webhook_operation_checkpoint', {
      p_op_id: cleanOpId,
      p_sender_id: cleanSender,
      p_state_mutated: true,
      p_pending_replies: null,
      p_reply_expires_at: null,
      p_event_created_at: eventCreatedAt || now,
    });

    if (error) {
      throw new Error(`Failed to persist webhook mutation checkpoint: ${error.message}`);
    }
    return Boolean(data);
  }

  /**
   * Durably stores unsent reply DMs for a committed webhook operation.
   */
  static async saveWebhookOperationPendingReplies(
    opId: string,
    senderId: string,
    pending: NonNullable<WebhookOperationCheckpointRecord['pending_replies']>,
    ttlMs = 15 * 60 * 1000,
    startDeletionGen?: number,
    eventCreatedAt?: string,
  ): Promise<boolean> {
    const cleanOpId = String(opId || '').trim();
    const cleanSender = String(senderId || '').trim();
    if (!cleanOpId || !cleanSender) return false;
    if (
      Repository.isSenderDeletionActive(cleanSender) ||
      (typeof startDeletionGen === 'number' &&
        Repository.getSenderDeletionGeneration(cleanSender) !== startDeletionGen) ||
      Repository.isBlockedByMemoryTombstone(cleanSender, eventCreatedAt)
    ) {
      return false;
    }
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    // Never persist raw /calendar/reminder/<token> bearer URLs in durable webhook checkpoints.
    const sanitizedPending: NonNullable<WebhookOperationCheckpointRecord['pending_replies']> = {
      ...pending,
      messages: redactCalendarExportUrlsInMessages(pending.messages),
    };

    if (!isSupabaseConfigured()) {
      const existing = memoryStore.webhookOperationCheckpoints.get(cleanOpId);
      memoryStore.webhookOperationCheckpoints.set(cleanOpId, {
        op_id: cleanOpId,
        sender_id: cleanSender,
        state_mutated: existing?.state_mutated ?? true,
        mutation_committed_at: existing?.mutation_committed_at ?? now,
        pending_replies: sanitizedPending,
        reply_expires_at: expiresAt,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      });
      return true;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('commit_webhook_operation_checkpoint', {
      p_op_id: cleanOpId,
      p_sender_id: cleanSender,
      p_state_mutated: true,
      p_pending_replies: sanitizedPending,
      p_reply_expires_at: expiresAt,
      p_event_created_at: eventCreatedAt || now,
    });

    if (error) {
      throw new Error(`Failed to persist pending webhook replies: ${error.message}`);
    }
    return Boolean(data);
  }

  /**
   * Clears pending reply DMs after successful delivery.
   */
  static async clearWebhookOperationPendingReplies(opId: string): Promise<void> {
    const cleanOpId = String(opId || '').trim();
    if (!cleanOpId) return;
    const now = new Date().toISOString();

    if (!isSupabaseConfigured()) {
      const existing = memoryStore.webhookOperationCheckpoints.get(cleanOpId);
      if (existing) {
        existing.pending_replies = null;
        existing.reply_expires_at = null;
        existing.updated_at = now;
      }
      return;
    }

    const supabase = getSupabase();
    const { error } = await supabase
      .from('webhook_operation_checkpoints')
      .update({
        pending_replies: null,
        reply_expires_at: null,
        updated_at: now,
      })
      .eq('op_id', cleanOpId);

    if (error) {
      throw new Error(`Failed to clear pending webhook replies: ${error.message}`);
    }
  }

  /**
   * Returns active Watch Later items for a sender whose creator is still an unattributed
   * placeholder (e.g. 'Instagram Creator') and are awaiting or unscheduled for a reminder choice.
   */
  static async getUnattributedAwaitingReelsForSender(
    senderId: string,
    limit = 5,
  ): Promise<SavedReel[]> {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return [];
    const safeLimit = Math.max(1, Math.min(13, Math.floor(limit)));
    const nowMs = Date.now();

    const filterEligible = (items: SavedReel[]): SavedReel[] =>
      items
        .filter((r) => {
          if (r.instagram_sender_id !== trimmed || r.watch_status !== 'watch_later') return false;
          if (!isPlaceholderCreator(r.creator)) return false;
          const awaitingUntil = r.awaiting_reminder_choice_until
            ? new Date(r.awaiting_reminder_choice_until).getTime()
            : NaN;
          const isAwaiting = Number.isFinite(awaitingUntil) && awaitingUntil > nowMs;
          const isUnscheduled = !r.next_reminder_at;
          return isAwaiting || isUnscheduled;
        })
        .sort(
          (a, b) =>
            new Date(b.updated_at || b.created_at).getTime() -
            new Date(a.updated_at || a.created_at).getTime(),
        )
        .slice(0, safeLimit);

    if (!isSupabaseConfigured()) {
      const enriched = Array.from(memoryStore.reels.values()).map((r) => ({
        ...r,
        creator: memoryStore.creators.get(r.creator_id) || r.creator,
      }));
      return filterEligible(enriched);
    }

    const supabase = getSupabase();
    const pageSize = 50;
    const collected: SavedReel[] = [];
    for (let offset = 0; collected.length < safeLimit; offset += pageSize) {
      const { data, error } = await supabase
        .from('saved_reels')
        .select('*, creator:creators(*)')
        .eq('instagram_sender_id', trimmed)
        .eq('watch_status', 'watch_later')
        .order('updated_at', { ascending: false })
        .range(offset, offset + pageSize - 1);

      if (error) {
        throw new Error(`Failed to fetch unattributed awaiting reels: ${error.message}`);
      }

      const rows = (data as SavedReel[]) || [];
      if (rows.length === 0) break;
      const eligible = filterEligible(rows);
      for (const item of eligible) {
        collected.push(item);
        if (collected.length >= safeLimit) break;
      }
      if (rows.length < pageSize) break;
    }

    return collected.slice(0, safeLimit);
  }

  /**
   * Persists a Meta Notification Messages or One-Time Notification token received via opt-in webhook.
   * Fenced against durable sender deletion tombstones.
   */
  static async saveSenderNotificationToken(input: {
    senderId: string;
    token: string;
    tokenType?: NotificationTokenType;
    payload?: string | null;
    frequency?: string | null;
    status?: NotificationTokenStatus;
    expiresAt?: string | null;
    eventCreatedAt?: string;
  }): Promise<SenderNotificationToken | null> {
    const senderId = String(input.senderId || '').trim();
    const token = String(input.token || '').trim();
    if (!senderId || !token) return null;

    if (
      Repository.isSenderDeletionActive(senderId) ||
      Repository.isBlockedByMemoryTombstone(senderId, input.eventCreatedAt)
    ) {
      return null;
    }

    const now = new Date().toISOString();
    const tokenType: NotificationTokenType = input.tokenType || 'notification_messages';
    const status: NotificationTokenStatus = input.status || 'ACTIVE';

    if (!isSupabaseConfigured()) {
      const key = `${senderId}::${token}`;
      const existing = memoryStore.notificationTokens.get(key);
      const preservedStatus: NotificationTokenStatus =
        existing?.status === 'USED' && existing?.token_type === 'one_time_notif' ? 'USED' : status;
      const record: SenderNotificationToken = {
        id: existing?.id || randomUUID(),
        instagram_sender_id: senderId,
        token,
        token_type: tokenType,
        payload: input.payload ?? null,
        frequency: input.frequency ?? null,
        status: preservedStatus,
        expires_at: input.expiresAt ?? null,
        last_used_at: existing?.last_used_at ?? null,
        created_at: existing?.created_at || now,
        updated_at: now,
      };
      memoryStore.notificationTokens.set(key, record);
      return { ...record };
    }

    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('save_sender_notification_token', {
      p_sender_id: senderId,
      p_token: token,
      p_token_type: tokenType,
      p_payload: input.payload ?? null,
      p_frequency: input.frequency ?? null,
      p_status: status,
      p_expires_at: input.expiresAt ?? null,
      p_event_created_at: input.eventCreatedAt ?? null,
    });

    if (error) {
      throw new Error(`Failed to save sender notification token: ${error.message}`);
    }

    const rows = Array.isArray(data) ? (data as SenderNotificationToken[]) : [];
    return rows[0] || null;
  }

  /**
   * Returns the most relevant active Meta notification token for a sender (preferring a reel-specific
   * payload match if present, otherwise the most recently updated active token).
   */
  static async getActiveNotificationTokenForSender(
    senderId: string,
    reelId?: string,
  ): Promise<SenderNotificationToken | null> {
    const trimmed = String(senderId || '').trim();
    if (!trimmed) return null;
    const nowMs = Date.now();
    const expectedPayload = reelId ? `REMIND:${reelId}` : null;

    const pickBest = (rows: SenderNotificationToken[]): SenderNotificationToken | null => {
      const active = rows.filter((row) => {
        if (row.instagram_sender_id !== trimmed || row.status !== 'ACTIVE') return false;
        if (row.expires_at) {
          const expMs = new Date(row.expires_at).getTime();
          if (Number.isFinite(expMs) && expMs <= nowMs) return false;
        }
        return true;
      });
      if (active.length === 0) return null;
      active.sort((a, b) => {
        const aMatch = expectedPayload && a.payload === expectedPayload ? 1 : 0;
        const bMatch = expectedPayload && b.payload === expectedPayload ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
        return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
      });
      return { ...active[0] };
    };

    if (!isSupabaseConfigured()) {
      return pickBest(Array.from(memoryStore.notificationTokens.values()));
    }

    const supabase = getSupabase();
    const nowIso = new Date(nowMs).toISOString();
    if (expectedPayload) {
      const { data: exactData, error: exactErr } = await supabase
        .from('sender_notification_tokens')
        .select('*')
        .eq('instagram_sender_id', trimmed)
        .eq('status', 'ACTIVE')
        .eq('payload', expectedPayload)
        .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
        .order('updated_at', { ascending: false })
        .limit(1);
      if (exactErr) {
        throw new Error(`Failed to fetch reel-specific notification token: ${exactErr.message}`);
      }
      const exactBest = pickBest((exactData as SenderNotificationToken[]) || []);
      if (exactBest) return exactBest;
    }

    const { data, error } = await supabase
      .from('sender_notification_tokens')
      .select('*')
      .eq('instagram_sender_id', trimmed)
      .eq('status', 'ACTIVE')
      .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
      .order('updated_at', { ascending: false })
      .limit(1);

    if (error) {
      throw new Error(`Failed to fetch active notification token: ${error.message}`);
    }

    return pickBest((data as SenderNotificationToken[]) || []);
  }

  /**
   * Atomically claims an ACTIVE one-time notification token by transitioning it to USED before send.
   * Returns true if claimed by this worker, false if already claimed/used/revoked.
   */
  static async claimOneTimeNotificationToken(tokenId: string): Promise<boolean> {
    const id = String(tokenId || '').trim();
    if (!id) return false;
    const now = new Date().toISOString();

    if (!isSupabaseConfigured()) {
      for (const tok of memoryStore.notificationTokens.values()) {
        if (tok.id === id) {
          if (tok.status !== 'ACTIVE') return false;
          tok.status = 'USED';
          tok.last_used_at = now;
          tok.updated_at = now;
          return true;
        }
      }
      return false;
    }

    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('sender_notification_tokens')
      .update({
        status: 'USED',
        last_used_at: now,
        updated_at: now,
      })
      .eq('id', id)
      .eq('status', 'ACTIVE')
      .select('id');

    if (error) {
      throw new Error(`Failed to claim one-time notification token: ${error.message}`);
    }
    return Array.isArray(data) && data.length > 0;
  }

  /**
   * Updates the status (e.g. USED, EXPIRED, REVOKED) and/or last_used_at of a notification token.
   */
  static async markNotificationTokenStatus(
    tokenId: string,
    status?: NotificationTokenStatus,
    options?: { markUsedNow?: boolean; expectedStatus?: NotificationTokenStatus },
  ): Promise<void> {
    const id = String(tokenId || '').trim();
    if (!id) return;
    const now = new Date().toISOString();

    if (!isSupabaseConfigured()) {
      for (const tok of memoryStore.notificationTokens.values()) {
        if (tok.id === id) {
          if (options?.expectedStatus && tok.status !== options.expectedStatus) {
            return;
          }
          if (status) {
            tok.status = status;
          }
          tok.updated_at = now;
          if (options?.markUsedNow) {
            tok.last_used_at = now;
          }
          break;
        }
      }
      return;
    }

    const supabase = getSupabase();
    const updatePayload: Record<string, any> = {
      updated_at: now,
    };
    if (status) {
      updatePayload.status = status;
    }
    if (options?.markUsedNow) {
      updatePayload.last_used_at = now;
    }
    let query = supabase.from('sender_notification_tokens').update(updatePayload).eq('id', id);
    if (options?.expectedStatus) {
      query = query.eq('status', options.expectedStatus);
    }
    const { error } = await query;

    if (error) {
      throw new Error(`Failed to update notification token status: ${error.message}`);
    }
  }

  /**
   * Lists staging-isolated test reels (`is_staging_test = true`) for the authorized staging sender only.
   */
  static async listStagingTestReelsForSender(senderId: string): Promise<SavedReel[]> {
    const cleanSender = String(senderId || '').trim();
    if (!isStagingEnvironment() || !isAuthorizedStagingTestSender(cleanSender)) {
      return [];
    }
    if (!isSupabaseConfigured()) {
      return Array.from(memoryStore.reels.values())
        .filter((r) => r.instagram_sender_id === cleanSender && Boolean(r.is_staging_test))
        .map((r) => ({ ...r, creator: memoryStore.creators.get(r.creator_id) }));
    }
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from('saved_reels')
      .select('*, creator:creators(*)')
      .eq('instagram_sender_id', cleanSender)
      .eq('is_staging_test', true)
      .order('created_at', { ascending: false });
    if (error) {
      throw new Error(`Failed to list staging test reels: ${error.message}`);
    }
    return (data || []) as SavedReel[];
  }

  /**
   * Deletes ONLY staging-isolated test reels (`is_staging_test = true`) for the authorized staging sender.
   * Production rows (`is_staging_test = false`) are never modified or deleted.
   */
  static async deleteStagingTestReelsForSender(senderId: string): Promise<number> {
    const cleanSender = String(senderId || '').trim();
    if (!isStagingEnvironment() || !isAuthorizedStagingTestSender(cleanSender)) {
      return 0;
    }
    let deletedCount = 0;
    if (!isSupabaseConfigured()) {
      for (const [id, r] of memoryStore.reels.entries()) {
        if (r.instagram_sender_id === cleanSender && Boolean(r.is_staging_test)) {
          memoryStore.reels.delete(id);
          deletedCount++;
        }
      }
    } else {
      const supabase = getSupabase();
      const { data, error } = await supabase
        .from('saved_reels')
        .delete()
        .eq('instagram_sender_id', cleanSender)
        .eq('is_staging_test', true)
        .select('id');
      if (error) {
        throw new Error(`Failed to delete staging test reels: ${error.message}`);
      }
      deletedCount = Array.isArray(data) ? data.length : 0;
    }
    await notifyReminderScheduleChanged({
      senderId: cleanSender,
      reason: 'staging_test_cleanup',
      nextReminderAt: null,
    });
    return deletedCount;
  }
}
