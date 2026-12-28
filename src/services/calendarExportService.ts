import crypto from 'node:crypto';
import { Repository } from '../db/repository.ts';
import { isSameInstant } from '../utils/duration.ts';
import { isPlaceholderCreator } from '../utils/reelMessages.ts';
import { isValidTimeZone } from '../utils/timezone.ts';
import {
  CALENDAR_EXPORT_URL_PLACEHOLDER,
  generateGoogleCalendarUrl,
  generateIcsEvent,
  redactCalendarExportUrls,
  redactCalendarExportUrlsInMessages,
  resolveSafeCalendarDestinationUrl,
  parseScheduleRevision,
} from '../utils/calendarExport.ts';
export {
  CALENDAR_EXPORT_URL_PLACEHOLDER,
  redactCalendarExportUrls,
  redactCalendarExportUrlsInMessages,
};

const reelIssueLocks = new Map<string, Promise<unknown>>();

async function serializeReelExportOp<T>(reelId: string, op: () => Promise<T>): Promise<T> {
  const prev = reelIssueLocks.get(reelId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  reelIssueLocks.set(reelId, chained);
  await prev;
  try {
    return await op();
  } finally {
    release();
    if (reelIssueLocks.get(reelId) === chained) {
      reelIssueLocks.delete(reelId);
    }
  }
}

const EXPORT_TOKEN_BYTES = 32; // 256 bits of entropy
const MIN_EXPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const POST_EVENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export class CalendarExportStaleScheduleError extends Error {
  constructor(message = 'Stale reminder schedule; skipping calendar export token issuance') {
    super(message);
    this.name = 'CalendarExportStaleScheduleError';
  }
}

export class CalendarExportUnavailableError extends Error {
  public readonly reason: 'senderless' | 'owner_mismatch';

  constructor(reason: 'senderless' | 'owner_mismatch', message?: string) {
    super(
      message ||
        (reason === 'senderless'
          ? 'Calendar export is unavailable for senderless Watch Later items'
          : 'Calendar export is unavailable for items owned by another sender'),
    );
    this.name = 'CalendarExportUnavailableError';
    this.reason = reason;
  }
}

export type CalendarExportErrorReason = 'invalid' | 'expired' | 'revoked' | 'unavailable';

export interface ResolvedCalendarExport {
  ok: true;
  mediaType: 'reel' | 'post';
  mediaNoun: 'Reel' | 'Post';
  creatorHandle: string | null;
  captionSnippet: string | null;
  reminderTargetAt: string;
  formattedReminderTime: string;
  timeZone: string;
  title: string;
  canonicalInstagramUrl: string | null;
  googleCalendarUrl: string;
  icsPayload: string;
}

export interface RejectedCalendarExport {
  ok: false;
  reason: CalendarExportErrorReason;
}

export type CalendarExportResolution = ResolvedCalendarExport | RejectedCalendarExport;

export function hashCalendarExportToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function isValidCalendarExportTokenFormat(rawToken: string): boolean {
  return OPAQUE_TOKEN_PATTERN.test(rawToken);
}

function resolvePublicBaseUrl(): string {
  const raw =
    process.env.APP_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.PUBLIC_URL ||
    'https://reeler.er-reeler.workers.dev';
  return raw.replace(/\/+$/, '');
}

function buildSafeCaptionSnippet(rawCaption?: string | null): string | null {
  if (!rawCaption || typeof rawCaption !== 'string') return null;
  const cleaned = rawCaption
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
}

function formatFriendlyReminderTime(targetDate: Date, timeZone: string): string {
  const safeZone = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  return targetDate.toLocaleString('en-US', {
    weekday: 'short',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: safeZone,
    timeZoneName: 'short',
  });
}

export class CalendarExportService {
  /**
   * Issues a new 256-bit opaque calendar export token, revoking prior tokens for the same reel
   * so rescheduled reminders do not leave stale calendar links active.
   */
  static async issueExportForReminder(params: {
    savedReelId: string;
    senderId: string;
    targetDate: Date;
    timeZone: string;
    revokeExistingForReel?: boolean;
  }): Promise<{ token: string; exportUrl: string; expiresAt: string }> {
    const cleanReelId = String(params.savedReelId || '').trim();
    const cleanSenderId = String(params.senderId || '').trim();
    if (!cleanReelId || !cleanSenderId) {
      throw new Error('savedReelId and senderId are required to issue a calendar export token');
    }
    if (!(params.targetDate instanceof Date) || Number.isNaN(params.targetDate.getTime())) {
      throw new Error('Valid targetDate is required to issue a calendar export token');
    }

    const safeZone = isValidTimeZone(params.timeZone) ? params.timeZone : 'UTC';
    const targetIso = params.targetDate.toISOString();

    return serializeReelExportOp(cleanReelId, async () => {
      if (Repository.isSenderDeletionActive(cleanSenderId)) {
        throw new CalendarExportStaleScheduleError();
      }
      const currentReel = await Repository.getSavedItemById(cleanReelId);
      if (
        !currentReel ||
        currentReel.watch_status !== 'watch_later' ||
        !currentReel.next_reminder_at ||
        !isSameInstant(currentReel.next_reminder_at, targetIso)
      ) {
        throw new CalendarExportStaleScheduleError();
      }
      if (!currentReel.instagram_sender_id) {
        throw new CalendarExportUnavailableError('senderless');
      }
      if (currentReel.instagram_sender_id !== cleanSenderId) {
        throw new CalendarExportUnavailableError('owner_mismatch');
      }

      const token = crypto.randomBytes(EXPORT_TOKEN_BYTES).toString('base64url');
      const tokenHash = hashCalendarExportToken(token);
      const nowMs = Date.now();
      const expiresAtMs = Math.max(
        nowMs + MIN_EXPORT_TTL_MS,
        params.targetDate.getTime() + POST_EVENT_GRACE_MS,
      );
      const expiresAt = new Date(expiresAtMs).toISOString();
      const eventUid = `${crypto.randomUUID()}@reeler.er-reeler.workers.dev`;

      // Atomically insert replacement token and revoke prior tokens under a per-reel lock.
      // In-memory store also inserts before revoking so insertion failure never invalidates prior tokens.
      try {
        await Repository.replaceCalendarExportToken(
          {
            token_hash: tokenHash,
            saved_reel_id: cleanReelId,
            instagram_sender_id: cleanSenderId,
            reminder_target_at: targetIso,
            timezone: safeZone,
            event_uid: eventUid,
            expires_at: expiresAt,
          },
          params.revokeExistingForReel !== false,
        );
      } catch (err: any) {
        const msg = String(err?.message || '');
        if (msg.includes('CALENDAR_EXPORT_STALE_SCHEDULE')) {
          throw new CalendarExportStaleScheduleError();
        }
        if (msg.includes('CALENDAR_EXPORT_UNAVAILABLE_SENDERLESS')) {
          throw new CalendarExportUnavailableError('senderless');
        }
        if (msg.includes('CALENDAR_EXPORT_UNAVAILABLE_OWNER')) {
          throw new CalendarExportUnavailableError('owner_mismatch');
        }
        throw err;
      }

      const exportUrl = `${resolvePublicBaseUrl()}/calendar/reminder/${encodeURIComponent(token)}`;
      return { token, exportUrl, expiresAt };
    });
  }

  /**
   * Resolves an opaque calendar export token strictly verifying hash, expiration, revocation,
   * sender tombstone state, and saved-item ownership.
   */
  static async resolveExport(rawToken: string): Promise<CalendarExportResolution> {
    const cleanToken = String(rawToken || '').trim();
    if (!isValidCalendarExportTokenFormat(cleanToken)) {
      return { ok: false, reason: 'invalid' };
    }

    const tokenHash = hashCalendarExportToken(cleanToken);
    const record = await Repository.getCalendarExportTokenByHash(tokenHash);
    if (!record) {
      return { ok: false, reason: 'invalid' };
    }
    if (record.revoked_at) {
      return { ok: false, reason: 'revoked' };
    }
    const expiresMs = Date.parse(record.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      return { ok: false, reason: 'expired' };
    }

    if (
      await Repository.isTokenBlockedBySenderDeletion(record.instagram_sender_id, record.created_at)
    ) {
      return { ok: false, reason: 'revoked' };
    }

    const reel = await Repository.getSavedItemById(record.saved_reel_id);
    if (
      !reel ||
      !reel.instagram_sender_id ||
      reel.instagram_sender_id !== record.instagram_sender_id
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    const targetMs = Date.parse(record.reminder_target_at);
    const deliveryStatus = reel.reminder_delivery_status || '';
    const reelRev = parseScheduleRevision(reel.schedule_revision);
    const tokenRev = parseScheduleRevision(record.schedule_revision);
    const sameScheduleRevision = reelRev !== null && tokenRev !== null && reelRev === tokenRev;
    const deliveryAttemptedAfterDue =
      sameScheduleRevision &&
      Number.isFinite(targetMs) &&
      targetMs <= Date.now() &&
      ((!reel.next_reminder_at &&
        ['delivered', 'window_blocked', 'failed', 'ambiguous'].includes(deliveryStatus)) ||
        deliveryStatus === 'retry_scheduled');
    const advancedRecurringReminder =
      sameScheduleRevision &&
      Number.isFinite(targetMs) &&
      targetMs <= Date.now() &&
      deliveryStatus === 'scheduled' &&
      Boolean(reel.next_reminder_at) &&
      Boolean(reel.last_reminded_at) &&
      Date.parse(reel.last_reminded_at!) >= targetMs;

    if (
      reel.watch_status !== 'watch_later' ||
      !sameScheduleRevision ||
      (!deliveryAttemptedAfterDue &&
        !advancedRecurringReminder &&
        (!reel.next_reminder_at ||
          !isSameInstant(reel.next_reminder_at, record.reminder_target_at)))
    ) {
      return { ok: false, reason: 'revoked' };
    }

    const startDate = new Date(record.reminder_target_at);
    if (Number.isNaN(startDate.getTime())) {
      return { ok: false, reason: 'unavailable' };
    }

    const mediaType: 'reel' | 'post' = reel.media_type === 'post' ? 'post' : 'reel';
    const mediaNoun: 'Reel' | 'Post' = mediaType === 'post' ? 'Post' : 'Reel';
    const title = `Reeler: Your saved Instagram ${mediaNoun} is ready`;
    const canonicalInstagramUrl = resolveSafeCalendarDestinationUrl({
      rawUrl: reel.reel_url,
      shortcode: reel.shortcode,
      mediaType,
    });
    const description = canonicalInstagramUrl
      ? `You asked Reeler to remind you about this saved Instagram ${mediaNoun}. Open the original content: ${canonicalInstagramUrl}`
      : `You asked Reeler to remind you about this saved Instagram ${mediaNoun}.`;
    const safeZone = isValidTimeZone(record.timezone) ? record.timezone : 'UTC';

    const creatorHandle =
      reel.creator && !isPlaceholderCreator(reel.creator) && reel.creator.username
        ? `@${reel.creator.username.replace(/^@+/, '')}`
        : null;

    const googleCalendarUrl = generateGoogleCalendarUrl({
      title,
      startDate,
      description,
      timeZone: safeZone,
    });

    const icsPayload = generateIcsEvent({
      uid: record.event_uid,
      startDate,
      timeZone: safeZone,
      summary: title,
      description,
      url: canonicalInstagramUrl ?? undefined,
      alarmDescription: `Reeler: Saved Instagram ${mediaNoun} reminder`,
    });

    return {
      ok: true,
      mediaType,
      mediaNoun,
      creatorHandle,
      captionSnippet: buildSafeCaptionSnippet(reel.caption),
      reminderTargetAt: record.reminder_target_at,
      formattedReminderTime: formatFriendlyReminderTime(startDate, safeZone),
      timeZone: safeZone,
      title,
      canonicalInstagramUrl,
      googleCalendarUrl,
      icsPayload,
    };
  }
}
