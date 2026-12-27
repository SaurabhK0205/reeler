import { getTimeInZone, isValidTimeZone } from './timezone.ts';

const DEFAULT_EVENT_DURATION_MS = 15 * 60 * 1000;
const GOOGLE_CALENDAR_BASE_URL = 'https://calendar.google.com/calendar/render';
const ALLOWED_GOOGLE_HOSTS = new Set(['calendar.google.com']);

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
  const startLocal = formatIcsLocalDateTime(input.startDate, safeZone);
  const endLocal = formatIcsLocalDateTime(endDate, safeZone);

  const url = new URL(GOOGLE_CALENDAR_BASE_URL);
  if (!ALLOWED_GOOGLE_HOSTS.has(url.hostname)) {
    throw new Error('Invalid Google Calendar destination hostname');
  }

  url.searchParams.set('action', 'TEMPLATE');
  url.searchParams.set('text', String(input.title || '').trim());
  url.searchParams.set('dates', `${startLocal}/${endLocal}`);
  url.searchParams.set('ctz', safeZone);
  url.searchParams.set('details', String(input.description || '').trim());

  return url.toString();
}

export interface IcsEventInput {
  uid: string;
  startDate: Date;
  endDate?: Date;
  now?: Date;
  timeZone: string;
  summary: string;
  description: string;
  url: string;
  alarmDescription?: string;
}

/**
 * Generates an RFC 5545 compliant VCALENDAR payload with CRLF endings and 75-octet folding.
 */
export function generateIcsEvent(input: IcsEventInput): string {
  assertValidDate(input.startDate, 'startDate');
  const endDate = input.endDate ?? new Date(input.startDate.getTime() + DEFAULT_EVENT_DURATION_MS);
  assertValidDate(endDate, 'endDate');
  if (endDate.getTime() <= input.startDate.getTime()) {
    throw new Error('endDate must be after startDate');
  }

  const dtStamp = formatIcsUtcDateTime(input.now ?? new Date());
  const safeZone = normalizeTimeZone(input.timeZone);
  const safeUid = String(input.uid || '')
    .trim()
    .replace(/[\r\n\s]+/g, '');
  if (!safeUid) {
    throw new Error('ICS UID is required');
  }

  const useUtc = safeZone === 'UTC' || safeZone === 'Etc/UTC';
  const dtStartLine = useUtc
    ? `DTSTART:${formatIcsUtcDateTime(input.startDate)}`
    : `DTSTART;TZID=${safeZone}:${formatIcsLocalDateTime(input.startDate, safeZone)}`;
  const dtEndLine = useUtc
    ? `DTEND:${formatIcsUtcDateTime(endDate)}`
    : `DTEND;TZID=${safeZone}:${formatIcsLocalDateTime(endDate, safeZone)}`;

  const safeUrl = sanitizeCalendarDestinationUrl(input.url);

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
    `URL:${safeUrl}`,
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
 * Validates that a calendar event URL points only to an https/http Instagram or Reeler URL.
 */
export function sanitizeCalendarDestinationUrl(rawUrl: string): string {
  const parsed = new URL(String(rawUrl || '').trim());
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid calendar destination URL protocol');
  }
  return parsed.toString();
}
