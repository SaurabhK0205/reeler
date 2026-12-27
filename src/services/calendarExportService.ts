import crypto from 'node:crypto';
import { Repository } from '../db/repository.ts';
import { isPlaceholderCreator } from '../utils/reelMessages.ts';
import { isValidTimeZone } from '../utils/timezone.ts';
import {
  generateGoogleCalendarUrl,
  generateIcsEvent,
  sanitizeCalendarDestinationUrl,
} from '../utils/calendarExport.ts';

const EXPORT_TOKEN_BYTES = 32; // 256 bits of entropy
const MIN_EXPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const POST_EVENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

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
  canonicalInstagramUrl: string;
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
    if (params.revokeExistingForReel !== false) {
      await Repository.revokeCalendarExportTokensForReel(cleanReelId, cleanSenderId);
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

    await Repository.createCalendarExportToken({
      token_hash: tokenHash,
      saved_reel_id: cleanReelId,
      instagram_sender_id: cleanSenderId,
      reminder_target_at: params.targetDate.toISOString(),
      timezone: safeZone,
      event_uid: eventUid,
      expires_at: expiresAt,
    });

    const exportUrl = `${resolvePublicBaseUrl()}/calendar/reminder/${encodeURIComponent(token)}`;
    return { token, exportUrl, expiresAt };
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
    if (!reel || reel.instagram_sender_id !== record.instagram_sender_id) {
      return { ok: false, reason: 'unavailable' };
    }

    const startDate = new Date(record.reminder_target_at);
    if (Number.isNaN(startDate.getTime())) {
      return { ok: false, reason: 'unavailable' };
    }

    const mediaType: 'reel' | 'post' = reel.media_type === 'post' ? 'post' : 'reel';
    const mediaNoun: 'Reel' | 'Post' = mediaType === 'post' ? 'Post' : 'Reel';
    const title = `Reeler: Your saved Instagram ${mediaNoun} is ready`;
    const canonicalInstagramUrl = sanitizeCalendarDestinationUrl(
      reel.reel_url ||
        `https://www.instagram.com/${mediaType === 'post' ? 'p' : 'reel'}/${encodeURIComponent(reel.shortcode)}/`,
    );
    const description = `You asked Reeler to remind you about this saved Instagram ${mediaNoun}. Open the original content: ${canonicalInstagramUrl}`;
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
      url: canonicalInstagramUrl,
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
