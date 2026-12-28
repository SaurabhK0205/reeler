import { getTimeInZone, isValidTimeZone } from './timezone.ts';

const DEFAULT_EVENT_DURATION_MS = 15 * 60 * 1000;
const GOOGLE_CALENDAR_BASE_URL = 'https://calendar.google.com/calendar/render';
const ALLOWED_GOOGLE_HOSTS = new Set(['calendar.google.com']);
const ALLOWED_INSTAGRAM_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
  'instagr.am',
  'www.instagr.am',
]);
const VALID_SHORTCODE_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
export const CALENDAR_EXPORT_URL_PLACEHOLDER = '{{REELER_CALENDAR_EXPORT_URL}}';

/**
 * Parses a PostgreSQL BIGINT or in-memory schedule revision into an exact bigint.
 * Returns null if a non-nullish value is malformed so comparisons fail closed.
 */
export function parseScheduleRevision(value: unknown): bigint | null {
  if (value === undefined || value === null) return 1n;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return null;
}

/**
 * Computes the next schedule revision string using exact 64-bit integer arithmetic.
 */
export function nextScheduleRevisionString(current: unknown): string {
  const parsed = parseScheduleRevision(current);
  return ((parsed ?? 1n) + 1n).toString();
}

/**
 * Redacts replayable calendar bearer URLs from text in strict O(n) linear time
 * across arbitrary APP_URL path depths before durable checkpoint persistence.
 */
export function redactCalendarExportUrls(text: string): string {
  const raw = String(text || '');
  if (!raw.toLowerCase().includes('/calendar/reminder/')) return raw;
  return raw.replace(/https?:\/\/\S+/gi, (match) => {
    const schemeEnd = match.indexOf('://');
    if (schemeEnd === -1) return match;
    const lowerMatch = match.toLowerCase();
    const marker = '/calendar/reminder/';
    let searchFrom = schemeEnd + 3;
    let lastValidEnd = -1;
    while (searchFrom < lowerMatch.length) {
      const markerIdx = lowerMatch.indexOf(marker, searchFrom);
      if (markerIdx === -1) break;
      if (markerIdx > schemeEnd + 3) {
        const tokenStart = markerIdx + marker.length;
        const tokenMatch = match.slice(tokenStart).match(/^[A-Za-z0-9_-]+/);
        if (tokenMatch) {
          lastValidEnd = tokenStart + tokenMatch[0].length;
        }
      }
      searchFrom = markerIdx + marker.length;
    }
    if (lastValidEnd === -1) return match;
    const trailing = match.slice(lastValidEnd);
    return `${CALENDAR_EXPORT_URL_PLACEHOLDER}${trailing}`;
  });
}

/**
 * Redacts replayable calendar bearer URLs across an array of DM strings.
 */
export function redactCalendarExportUrlsInMessages(messages: string[]): string[] {
  return messages.map(redactCalendarExportUrls);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function assertValidDate(date: Date, label: string): void {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${label} date`);
  }
}

function normalizeTimeZone(timeZone?: string): string {
  if (timeZone && isValidTimeZone(timeZone)) return timeZone;
  return 'UTC';
}

/**
 * Formats a Date into an RFC 5545 UTC timestamp: YYYYMMDDTHHMMSSZ.
 */
export function formatIcsUtcDateTime(date: Date): string {
  assertValidDate(date, 'UTC');
  return (
    `${date.getUTCFullYear()}` +
    `${pad2(date.getUTCMonth() + 1)}` +
    `${pad2(date.getUTCDate())}T` +
    `${pad2(date.getUTCHours())}` +
    `${pad2(date.getUTCMinutes())}` +
    `${pad2(date.getUTCSeconds())}Z`
  );
}

/**
 * Formats a Date into local wall-clock YYYYMMDDTHHMMSS in the given IANA timezone.
 */
export function formatIcsLocalDateTime(date: Date, timeZone: string): string {
  assertValidDate(date, 'local');
  const safeZone = normalizeTimeZone(timeZone);
  const parts = getTimeInZone(date, safeZone);
  return (
    `${parts.year}` +
    `${pad2(parts.month + 1)}` +
    `${pad2(parts.day)}T` +
    `${pad2(parts.hour)}` +
    `${pad2(parts.minute)}` +
    `${pad2(parts.second)}`
  );
}

/**
 * Escapes text fields per RFC 5545 Section 3.3.11 (TEXT).
 */
export function escapeIcsText(raw: string): string {
  return String(raw || '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

/**
 * Folds an iCalendar content line at 75 UTF-8 octets per RFC 5545 Section 3.1,
 * ensuring multi-byte UTF-8 characters are never split across line boundaries.
 */
export function foldIcsLine(line: string): string {
  const cleanLine = String(line || '').replace(/\r\n|\r|\n/g, '');
  const encoder = new TextEncoder();
  if (encoder.encode(cleanLine).length <= 75) {
    return cleanLine;
  }

  const lines: string[] = [];
  let current = '';
  let currentBytes = 0;
  let maxOctets = 75;

  for (const ch of cleanLine) {
    const chBytes = encoder.encode(ch).length;
    if (currentBytes + chBytes > maxOctets && current.length > 0) {
      lines.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      maxOctets = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    lines.push(current);
  }
  return lines.join('\r\n');
}

export interface GoogleCalendarUrlInput {
  title: string;
  startDate: Date;
  endDate?: Date;
  description: string;
  timeZone: string;
}

/**
 * Builds a validated, prefilled Google Calendar event template URL.
 */
export function generateGoogleCalendarUrl(input: GoogleCalendarUrlInput): string {
  assertValidDate(input.startDate, 'startDate');
  const endDate = input.endDate ?? new Date(input.startDate.getTime() + DEFAULT_EVENT_DURATION_MS);
  assertValidDate(endDate, 'endDate');
  if (endDate.getTime() <= input.startDate.getTime()) {
    throw new Error('endDate must be after startDate');
  }

  const safeZone = normalizeTimeZone(input.timeZone);
  const startUtc = formatIcsUtcDateTime(input.startDate);
  const endUtc = formatIcsUtcDateTime(endDate);

  const url = new URL(GOOGLE_CALENDAR_BASE_URL);
  if (!ALLOWED_GOOGLE_HOSTS.has(url.hostname)) {
    throw new Error('Invalid Google Calendar destination hostname');
  }

  url.searchParams.set('action', 'TEMPLATE');
  url.searchParams.set('text', String(input.title || '').trim());
  url.searchParams.set('dates', `${startUtc}/${endUtc}`);
  url.searchParams.set('ctz', safeZone);
  url.searchParams.set('details', String(input.description || '').trim());

  return url.toString();
}

export interface IcsEventInput {
  uid: string;
  startDate: Date;
  endDate?: Date;
  now?: Date;
  timeZone?: string;
  summary: string;
  description: string;
  url?: string;
  alarmDescription?: string;
}

/**
 * Generates an RFC 5545 compliant VCALENDAR payload with UTC DTSTART/DTEND,
 * CRLF endings, and 75-octet UTF-8-safe line folding.
 * Emits UTC timestamps so no VTIMEZONE block is required and the exact instant
 * is preserved across all calendar clients and DST transitions.
 */
export function generateIcsEvent(input: IcsEventInput): string {
  assertValidDate(input.startDate, 'startDate');
  const endDate = input.endDate ?? new Date(input.startDate.getTime() + DEFAULT_EVENT_DURATION_MS);
  assertValidDate(endDate, 'endDate');
  if (endDate.getTime() <= input.startDate.getTime()) {
    throw new Error('endDate must be after startDate');
  }

  const dtStamp = formatIcsUtcDateTime(input.now ?? new Date());
  const safeUid = String(input.uid || '')
    .trim()
    .replace(/[\r\n\s]+/g, '');
  if (!safeUid) {
    throw new Error('ICS UID is required');
  }

  const dtStartLine = `DTSTART:${formatIcsUtcDateTime(input.startDate)}`;
  const dtEndLine = `DTEND:${formatIcsUtcDateTime(endDate)}`;

  const safeUrl = input.url ? sanitizeCalendarDestinationUrl(input.url) : null;

  const rawLines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Reeler//Calendar Reminder//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${safeUid}`,
    `DTSTAMP:${dtStamp}`,
    dtStartLine,
    dtEndLine,
    `SUMMARY:${escapeIcsText(input.summary)}`,
    `DESCRIPTION:${escapeIcsText(input.description)}`,
    ...(safeUrl ? [`URL:${safeUrl}`] : []),
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${escapeIcsText(input.alarmDescription || input.summary)}`,
    'TRIGGER:PT0S',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return rawLines.map((line) => foldIcsLine(line)).join('\r\n') + '\r\n';
}

/**
 * Validates that a calendar destination URL uses HTTPS, has no embedded credentials or
 * explicit port, and targets an explicitly allowlisted Instagram domain.
 */
export function sanitizeCalendarDestinationUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('Calendar destination URL is empty');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:') {
    throw new Error('Invalid calendar destination URL protocol: HTTPS required');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Calendar destination URL must not contain credentials');
  }
  if (parsed.port) {
    throw new Error('Calendar destination URL must not specify a custom port');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_INSTAGRAM_HOSTS.has(hostname)) {
    throw new Error(`Disallowed calendar destination hostname: ${hostname}`);
  }
  return parsed.toString();
}

/**
 * Resolves a safe Instagram destination URL from a stored URL or falls back to a canonical URL
 * built from a validated shortcode. Returns null if neither is safe/valid.
 */
export function resolveSafeCalendarDestinationUrl(params: {
  rawUrl?: string | null;
  shortcode?: string | null;
  mediaType?: 'reel' | 'post';
}): string | null {
  if (params.rawUrl) {
    try {
      return sanitizeCalendarDestinationUrl(params.rawUrl);
    } catch {
      // Fall through to validated shortcode canonical fallback
    }
  }
  const cleanShortcode = String(params.shortcode || '').trim();
  if (VALID_SHORTCODE_PATTERN.test(cleanShortcode)) {
    const segment = params.mediaType === 'post' ? 'p' : 'reel';
    return sanitizeCalendarDestinationUrl(
      `https://www.instagram.com/${segment}/${cleanShortcode}/`,
    );
  }
  return null;
}
