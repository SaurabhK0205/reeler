import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'node:http';
import {
  escapeIcsText,
  foldIcsLine,
  formatIcsLocalDateTime,
  formatIcsUtcDateTime,
  generateGoogleCalendarUrl,
  generateIcsEvent,
  resolveSafeCalendarDestinationUrl,
  sanitizeCalendarDestinationUrl,
} from '../src/utils/calendarExport.ts';
import { zonedDateTimeToUtc } from '../src/utils/timezone.ts';
import {
  CALENDAR_EXPORT_URL_PLACEHOLDER,
  CalendarExportService,
  CalendarExportStaleScheduleError,
  CalendarExportUnavailableError,
  hashCalendarExportToken,
  isValidCalendarExportTokenFormat,
  redactCalendarExportUrls,
} from '../src/services/calendarExportService.ts';
import {
  formatReminderSetMessage,
  formatSenderlessCalendarLimitationNotice,
} from '../src/utils/reelMessages.ts';
import { Repository } from '../src/db/repository.ts';
import { MetaInstagramBotService } from '../src/services/metaInstagramBotService.ts';
import { ReminderWorker } from '../src/services/reminderWorker.ts';
import { createApp } from '../src/server.ts';
import { verifyVaultKey } from '../src/services/vaultAuthService.ts';

function httpGet(
  serverUrl: string,
  path: string,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = request.get(`${serverUrl}${path}`, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on('error', reject);
  });
}

test('ICS escaping, UTF-8 75-octet line folding, and RFC 5545 event generation', () => {
  const escaped = escapeIcsText('Line1\nLine2;semi,comma\\slash');
  assert.strictEqual(escaped, 'Line1\\nLine2\\;semi\\,comma\\\\slash');

  // UTF-8 multi-byte characters (4-byte emoji + accented chars) must never split mid-character
  const longUnicode = `SUMMARY:${'é'.repeat(30)}${'🎬'.repeat(12)}`;
  const folded = foldIcsLine(longUnicode);
  const parts = folded.split('\r\n');
  assert.ok(parts.length > 1, 'Expected long line to fold');
  const encoder = new TextEncoder();
  for (let i = 0; i < parts.length; i++) {
    assert.ok(encoder.encode(parts[i]).length <= 75, `Line ${i} exceeds 75 octets`);
    if (i > 0) {
      assert.ok(parts[i].startsWith(' '), `Continuation line ${i} must start with single space`);
    }
    // Re-encoding/decoding must not produce replacement chars
    const roundTrip = new TextDecoder('utf-8', { fatal: true }).decode(encoder.encode(parts[i]));
    assert.strictEqual(roundTrip, parts[i]);
  }

  const startDate = new Date('2027-02-02T03:30:00.000Z'); // 9:00 AM IST
  const now = new Date('2026-12-27T16:00:00.000Z');
  const ics = generateIcsEvent({
    uid: 'uid-stable-123@reeler.er-reeler.workers.dev',
    startDate,
    now,
    timeZone: 'Asia/Kolkata',
    summary: 'Reeler: Your saved Instagram Reel, with comma; and \\slash',
    description: 'Open: https://www.instagram.com/reel/ABC123/',
    url: 'https://www.instagram.com/reel/ABC123/',
  });

  assert.ok(ics.includes('\r\n'), 'ICS must use CRLF line endings');
  assert.ok(!ics.replace(/\r\n/g, '').includes('\n'), 'ICS must not contain bare LF');
  assert.ok(ics.includes('BEGIN:VCALENDAR\r\n'));
  assert.ok(ics.includes('VERSION:2.0\r\n'));
  assert.ok(ics.includes('UID:uid-stable-123@reeler.er-reeler.workers.dev\r\n'));
  assert.ok(ics.includes(`DTSTAMP:${formatIcsUtcDateTime(now)}\r\n`));
  // RFC 5545 compliance: emit UTC DTSTART/DTEND without TZID when no VTIMEZONE is present
  assert.ok(!ics.includes('TZID='), 'ICS must not emit TZID without VTIMEZONE');
  assert.ok(ics.includes('DTSTART:20270202T033000Z\r\n'));
  assert.ok(ics.includes('DTEND:20270202T034500Z\r\n'));
  assert.ok(ics.includes('BEGIN:VALARM\r\n'));
  assert.ok(ics.includes('ACTION:DISPLAY\r\n'));
  assert.ok(ics.includes('TRIGGER:PT0S\r\n'));
  assert.ok(ics.includes('END:VEVENT\r\nEND:VCALENDAR\r\n'));

  // UTC timezone uses Z suffix
  const utcIcs = generateIcsEvent({
    uid: 'uid-utc-1@reeler.er-reeler.workers.dev',
    startDate,
    now,
    timeZone: 'UTC',
    summary: 'Reeler: UTC Event',
    description: 'Open: https://www.instagram.com/p/XYZ/',
    url: 'https://www.instagram.com/p/XYZ/',
  });
  assert.ok(utcIcs.includes('DTSTART:20270202T033000Z\r\n'));
  assert.ok(utcIcs.includes('DTEND:20270202T034500Z\r\n'));

  // DST transitions (America/New_York & Europe/London), month/year boundary, leap-year
  const nySpring = zonedDateTimeToUtc(
    { year: 2027, month: 2, day: 14, hour: 3, minute: 30, second: 0 },
    'America/New_York',
  ); // 3:30 AM EDT = 07:30Z
  const nySpringIcs = generateIcsEvent({
    uid: 'uid-ny-spring@reeler.er-reeler.workers.dev',
    startDate: nySpring,
    now,
    timeZone: 'America/New_York',
    summary: 'NY Spring DST',
    description: 'DST check',
  });
  assert.ok(nySpringIcs.includes('DTSTART:20270314T073000Z\r\n'));
  assert.ok(nySpringIcs.includes('DTEND:20270314T074500Z\r\n'));
  assert.ok(!nySpringIcs.includes('URL:'), 'Omitted URL must omit URL property');

  const londonFall = zonedDateTimeToUtc(
    { year: 2027, month: 9, day: 31, hour: 9, minute: 0, second: 0 },
    'Europe/London',
  ); // 9:00 AM GMT = 09:00Z
  const londonFallIcs = generateIcsEvent({
    uid: 'uid-london-fall@reeler.er-reeler.workers.dev',
    startDate: londonFall,
    now,
    timeZone: 'Europe/London',
    summary: 'London Fall DST',
    description: 'DST check',
  });
  assert.ok(londonFallIcs.includes('DTSTART:20271031T090000Z\r\n'));
  assert.ok(londonFallIcs.includes('DTEND:20271031T091500Z\r\n'));

  // Year boundary & leap-day rollover
  const yearBoundary = new Date('2026-12-31T23:50:00.000Z');
  const yearIcs = generateIcsEvent({
    uid: 'uid-year-end@reeler.er-reeler.workers.dev',
    startDate: yearBoundary,
    now,
    timeZone: 'UTC',
    summary: 'Year Boundary',
    description: 'New year',
  });
  assert.ok(yearIcs.includes('DTSTART:20261231T235000Z\r\n'));
  assert.ok(yearIcs.includes('DTEND:20270101T000500Z\r\n'));

  const leapDay = new Date('2028-02-29T23:50:00.000Z');
  const leapIcs = generateIcsEvent({
    uid: 'uid-leap-day@reeler.er-reeler.workers.dev',
    startDate: leapDay,
    now,
    timeZone: 'UTC',
    summary: 'Leap Day',
    description: 'Leap year',
  });
  assert.ok(leapIcs.includes('DTSTART:20280229T235000Z\r\n'));
  assert.ok(leapIcs.includes('DTEND:20280301T000500Z\r\n'));
});

test('Destination URL validation enforces HTTPS, strict Instagram host allowlist, and safe shortcode fallback', () => {
  for (const goodUrl of [
    'https://www.instagram.com/reel/Abc123/',
    'https://instagram.com/p/Xyz456/',
    'https://m.instagram.com/reel/Mob123/',
    'https://instagr.am/p/Short1/',
  ]) {
    assert.strictEqual(sanitizeCalendarDestinationUrl(goodUrl), goodUrl);
  }

  for (const badUrl of [
    '',
    'not-a-url',
    'http://www.instagram.com/reel/Abc123/',
    'javascript:alert(1)',
    'https://evil.com/reel/Abc123/',
    'https://instagram.com.evil.com/reel/Abc123/',
    'https://evilinstagram.com/reel/Abc123/',
    'https://1nstagram.com/reel/Abc123/',
    'https://user:pass@www.instagram.com/reel/Abc123/',
    'https://www.instagram.com:8443/reel/Abc123/',
  ]) {
    assert.throws(
      () => sanitizeCalendarDestinationUrl(badUrl),
      `Expected rejection for: ${badUrl}`,
    );
  }

  // Canonical fallback on unsafe stored URL when shortcode is valid
  assert.strictEqual(
    resolveSafeCalendarDestinationUrl({
      rawUrl: 'https://evil.com/phish',
      shortcode: 'ValidCode_12',
      mediaType: 'post',
    }),
    'https://www.instagram.com/p/ValidCode_12/',
  );

  // Invalid shortcode + unsafe URL omits destination cleanly
  assert.strictEqual(
    resolveSafeCalendarDestinationUrl({
      rawUrl: 'http://evil.com/phish',
      shortcode: '../admin?x=1',
      mediaType: 'reel',
    }),
    null,
  );
});

test('Google Calendar URL generation preserves timezone, encoding, DST intervals, and rejects invalid dates', () => {
  const start = new Date('2027-02-02T03:30:00.000Z'); // 2027-02-02 09:00:00 IST
  const urlStr = generateGoogleCalendarUrl({
    title: 'Reeler: Saved Reel & Notes',
    startDate: start,
    description: 'Open original: https://www.instagram.com/reel/Test123/',
    timeZone: 'Asia/Kolkata',
  });
  const parsed = new URL(urlStr);
  assert.strictEqual(parsed.hostname, 'calendar.google.com');
  assert.strictEqual(parsed.searchParams.get('action'), 'TEMPLATE');
  assert.strictEqual(parsed.searchParams.get('text'), 'Reeler: Saved Reel & Notes');
  assert.strictEqual(parsed.searchParams.get('dates'), '20270202T033000Z/20270202T034500Z');
  assert.strictEqual(parsed.searchParams.get('ctz'), 'Asia/Kolkata');
  assert.ok(
    parsed.searchParams.get('details')?.includes('https://www.instagram.com/reel/Test123/'),
  );

  // Fall-back DST transition in America/New_York (01:55 EDT -> 01:10 EST) must keep UTC start < end
  const nyFall = new Date('2027-11-07T05:55:00.000Z');
  const nyFallUrl = new URL(
    generateGoogleCalendarUrl({
      title: 'Reeler: Fall DST',
      startDate: nyFall,
      description: 'Open original: https://www.instagram.com/reel/DstFall1/',
      timeZone: 'America/New_York',
    }),
  );
  assert.strictEqual(nyFallUrl.searchParams.get('dates'), '20271107T055500Z/20271107T061000Z');
  assert.strictEqual(nyFallUrl.searchParams.get('ctz'), 'America/New_York');

  assert.strictEqual(formatIcsLocalDateTime(start, 'Asia/Kolkata'), '20270202T090000');
  assert.throws(() =>
    generateGoogleCalendarUrl({
      title: 'Bad',
      startDate: new Date('invalid'),
      description: 'desc',
      timeZone: 'UTC',
    }),
  );
});

test('CalendarExportService enforces 256-bit hashed tokens, expiration, revocation, sender isolation, and vault isolation', async () => {
  await Repository.resetMemoryStoreForTests();
  const senderA = 'sender_cal_a';
  const senderB = 'sender_cal_b';

  const creator = await Repository.upsertCreator({
    instagram_user_id: 'cr_cal_1',
    username: 'calcreator',
  });
  const reelA = await Repository.upsertSavedReel({
    instagram_media_id: 'ig_cal_a',
    shortcode: 'CalShortA',
    reel_url: 'https://www.instagram.com/reel/CalShortA/',
    media_type: 'reel',
    creator_id: creator.id,
    caption: 'Test caption for calendar export',
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    is_saved_on_instagram: false,
    watch_status: 'watch_later',
    instagram_sender_id: senderA,
  });

  const targetDate = new Date(Date.now() + 10 * 24 * 3600 * 1000);
  await Repository.updateReminderSchedule(reelA.id, targetDate.toISOString(), 10 * 86400);
  const issued = await CalendarExportService.issueExportForReminder({
    savedReelId: reelA.id,
    senderId: senderA,
    targetDate,
    timeZone: 'Asia/Kolkata',
  });

  assert.ok(isValidCalendarExportTokenFormat(issued.token));
  assert.ok(issued.token.length >= 43, '256-bit base64url token must be >= 43 chars');
  // Export token must NEVER authenticate as a Vault key
  assert.strictEqual(verifyVaultKey(issued.token).valid, false);

  const stored = await Repository.getCalendarExportTokenByHash(
    hashCalendarExportToken(issued.token),
  );
  assert.ok(stored);
  assert.notStrictEqual(stored.token_hash, issued.token);

  const okRes = await CalendarExportService.resolveExport(issued.token);
  assert.strictEqual(okRes.ok, true);
  if (okRes.ok) {
    assert.strictEqual(okRes.creatorHandle, '@calcreator');
    assert.strictEqual(okRes.mediaNoun, 'Reel');
    assert.ok(!okRes.icsPayload.includes(senderA), 'ICS must not leak sender ID');
    assert.ok(!okRes.icsPayload.includes(reelA.id), 'ICS must not leak internal reel UUID');
  }

  // Random/guessed token fails
  assert.deepStrictEqual(await CalendarExportService.resolveExport('bad-short'), {
    ok: false,
    reason: 'invalid',
  });
  assert.deepStrictEqual(await CalendarExportService.resolveExport('A'.repeat(43)), {
    ok: false,
    reason: 'invalid',
  });

  // Rescheduling updates schedule, revokes old token, and rejects stale issuers
  const newTargetDate = new Date(Date.now() + 20 * 24 * 3600 * 1000);
  await Repository.updateReminderSchedule(reelA.id, newTargetDate.toISOString(), 20 * 86400);
  const issued2 = await CalendarExportService.issueExportForReminder({
    savedReelId: reelA.id,
    senderId: senderA,
    targetDate: newTargetDate,
    timeZone: 'Asia/Kolkata',
  });
  await assert.rejects(() =>
    CalendarExportService.issueExportForReminder({
      savedReelId: reelA.id,
      senderId: senderA,
      targetDate,
      timeZone: 'Asia/Kolkata',
    }),
  );
  assert.deepStrictEqual(await CalendarExportService.resolveExport(issued.token), {
    ok: false,
    reason: 'revoked',
  });
  assert.strictEqual((await CalendarExportService.resolveExport(issued2.token)).ok, true);

  // Cross-sender mismatch on token record fails
  const mismatchedHash = hashCalendarExportToken('B'.repeat(43));
  await Repository.createCalendarExportToken({
    token_hash: mismatchedHash,
    saved_reel_id: reelA.id,
    instagram_sender_id: senderB,
    reminder_target_at: targetDate.toISOString(),
    timezone: 'UTC',
    event_uid: 'mismatch@reeler.er-reeler.workers.dev',
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.deepStrictEqual(await CalendarExportService.resolveExport('B'.repeat(43)), {
    ok: false,
    reason: 'unavailable',
  });

  // Expired token fails
  const expiredHash = hashCalendarExportToken('C'.repeat(43));
  await Repository.createCalendarExportToken({
    token_hash: expiredHash,
    saved_reel_id: reelA.id,
    instagram_sender_id: senderA,
    reminder_target_at: targetDate.toISOString(),
    timezone: 'UTC',
    event_uid: 'expired@reeler.er-reeler.workers.dev',
    expires_at: new Date(Date.now() - 1000).toISOString(),
  });
  assert.deepStrictEqual(await CalendarExportService.resolveExport('C'.repeat(43)), {
    ok: false,
    reason: 'expired',
  });

  // Cancelled or watched reminder revokes export resolution even if token row exists
  await Repository.updateWatchStatus(reelA.id, 'unwatched');
  assert.deepStrictEqual(await CalendarExportService.resolveExport(issued2.token), {
    ok: false,
    reason: 'revoked',
  });
  await Repository.updateWatchStatus(reelA.id, 'watch_later');
  await Repository.updateReminderSchedule(reelA.id, newTargetDate.toISOString(), 20 * 86400, {
    preserveScheduleRevision: true,
  });
  assert.strictEqual((await CalendarExportService.resolveExport(issued2.token)).ok, true);

  // Sender deletion hard-deletes export tokens so access is completely invalidated
  await Repository.deleteUserDataForSender(senderA);
  assert.deepStrictEqual(await CalendarExportService.resolveExport(issued2.token), {
    ok: false,
    reason: 'invalid',
  });
});

test('End-to-end Instagram webhook >24h reminder -> Add to Calendar DM -> export page -> ICS download -> deletion', async () => {
  await Repository.resetMemoryStoreForTests();
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origAppUrl = process.env.APP_URL;
  const origFetch = globalThis.fetch;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-cal-bot-token';
  process.env.APP_URL = 'https://reeler.er-reeler.workers.dev';

  const sentDms: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/me/messages')) {
      const body = JSON.parse(String(init?.body || '{}'));
      if (typeof body?.message?.text === 'string' && body.message.text) {
        sentDms.push(body.message.text);
      }
      return new Response(JSON.stringify({ message_id: 'mid_cal_dm' }), { status: 200 });
    }
    return new Response(
      '<html><meta property="og:url" content="https://www.instagram.com/cal_author/reel/CalE2E1/"><meta property="og:title" content="Test Reel"></html>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
  }) as typeof fetch;

  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
  const app = createApp({ serveStatic: false, enableCleanupIntervals: false });
  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const senderId = 'sender_cal_e2e';
    await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

    // Share reel + "in 2 months" (>24h)
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: senderId },
              message: {
                mid: 'mid_cal_e2e_share',
                text: 'https://www.instagram.com/reel/CalE2E1/ in 2 months',
              },
            },
          ],
        },
      ],
    });

    assert.ok(sentDms.length >= 1);
    const dm = sentDms[0];
    assert.ok(
      dm.includes('Add to Calendar: https://reeler.er-reeler.workers.dev/calendar/reminder/'),
    );
    assert.ok(!dm.includes('\u2014'), 'DM copy must not contain em-dashes');
    assert.ok(dm.length < 950, 'DM must fit under 950 chars');

    const tokenMatch = dm.match(/\/calendar\/reminder\/([A-Za-z0-9_-]+)/);
    assert.ok(tokenMatch, 'Expected opaque calendar token in DM URL');
    const token = tokenMatch[1];

    // Fetch HTML export page
    const pageRes = await httpGet(baseUrl, `/calendar/reminder/${token}`);
    assert.strictEqual(pageRes.status, 200);
    assert.strictEqual(pageRes.headers['cache-control'], 'no-store');
    assert.strictEqual(pageRes.headers['referrer-policy'], 'no-referrer');
    assert.ok(String(pageRes.headers['x-robots-tag'] || '').includes('noindex'));
    assert.ok(pageRes.body.includes('https://calendar.google.com/calendar/render'));
    assert.ok(pageRes.body.includes(`/calendar/reminder/${token}.ics`));
    assert.ok(pageRes.body.includes('Asia/Kolkata'));

    // Fetch ICS download repeatedly (must not burn on first read)
    const icsRes1 = await httpGet(baseUrl, `/calendar/reminder/${token}.ics`);
    const icsRes2 = await httpGet(baseUrl, `/calendar/reminder/${token}.ics`);
    assert.strictEqual(icsRes1.status, 200);
    assert.strictEqual(icsRes2.status, 200);
    assert.ok(String(icsRes1.headers['content-type'] || '').includes('text/calendar'));
    assert.strictEqual(
      icsRes1.headers['content-disposition'],
      'attachment; filename="reeler-reminder.ics"',
    );
    assert.ok(icsRes1.body.includes('BEGIN:VCALENDAR\r\n'));
    assert.ok(icsRes1.body.includes('VALARM\r\n'));

    // 1 day reminder continues to use 23h58m clamp and MUST NOT include Add to Calendar URL
    sentDms.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: senderId },
              message: {
                mid: 'mid_cal_e2e_1day',
                text: 'https://www.instagram.com/reel/CalOneDay1/ 1 day',
              },
            },
          ],
        },
      ],
    });
    assert.ok(sentDms.length >= 1);
    assert.ok(
      !sentDms[0].includes('/calendar/reminder/'),
      '1 day must stay inside 24h without calendar URL',
    );

    // Sender deletion hard-deletes export tokens and invalidates access
    await Repository.deleteUserDataForSender(senderId);
    const afterDelPage = await httpGet(baseUrl, `/calendar/reminder/${token}`);
    const afterDelIcs = await httpGet(baseUrl, `/calendar/reminder/${token}.ics`);
    assert.strictEqual(afterDelPage.status, 404);
    assert.strictEqual(afterDelIcs.status, 404);
  } finally {
    server.close();
    bot.clearTimersForTesting();
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    await Repository.resetMemoryStoreForTests();
  }
});

test('Finding A: webhook checkpoints redact raw calendar bearer tokens and mint fresh links on retry', async () => {
  await Repository.resetMemoryStoreForTests();
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origAppUrl = process.env.APP_URL;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-cal-bot-token';
  process.env.APP_URL = 'https://reeler.er-reeler.workers.dev';

  const bot = new MetaInstagramBotService();
  const sentDms: string[] = [];
  let failSend = true;
  (bot as any).sendDirectMessageWithResult = async (_recipientId: string, text: string) => {
    if (failSend) {
      return { delivered: false, ambiguous: false, retryable: true, errorCategory: 'transient' };
    }
    sentDms.push(text);
    return { delivered: true, ambiguous: false, retryable: false, errorCategory: 'none' };
  };
  // Prevent background timer race so we can inspect durable checkpoint & trigger deterministic retry
  (bot as any).scheduleWebhookRetry = () => {};

  try {
    const senderId = 'sender_ckpt_redact';
    const opId = 'mid_ckpt_redact_1';
    await bot.dispatchWebhookMessage(
      senderId,
      opId,
      'https://www.instagram.com/reel/CkptRedact1/ 3 days',
    );

    assert.strictEqual(sentDms.length, 0);
    const checkpoint = await Repository.getWebhookOperationCheckpoint(opId);
    assert.ok(checkpoint, 'Checkpoint should be persisted');
    assert.strictEqual(checkpoint.state_mutated, true);
    assert.ok(checkpoint.pending_replies, 'Pending replies should be persisted');
    assert.ok(
      checkpoint.pending_replies.calendarExportRef,
      'Non-secret calendarExportRef should be stored',
    );

    const serializedCheckpoint = JSON.stringify(checkpoint.pending_replies);
    assert.ok(
      !serializedCheckpoint.includes('/calendar/reminder/'),
      'Checkpoint MUST NOT persist any raw /calendar/reminder/<token> bearer URL',
    );
    assert.ok(
      serializedCheckpoint.includes(CALENDAR_EXPORT_URL_PLACEHOLDER),
      'Checkpoint should store placeholder instead of raw token',
    );

    // Simulate process restart by clearing in-memory pendingRepliesByMid & completedMids, then retry
    (bot as any).pendingRepliesByMid.clear();
    (bot as any).inFlightMessageIds.clear();
    (bot as any).completedMessageIds.clear();
    failSend = false;

    await bot.dispatchWebhookMessage(
      senderId,
      opId,
      'https://www.instagram.com/reel/CkptRedact1/ 3 days',
    );

    assert.strictEqual(sentDms.length, 1);
    assert.ok(sentDms[0].length <= 940, 'Retried DM must respect 940-char ceiling');
    const urlMatch = sentDms[0].match(
      /https:\/\/reeler\.er-reeler\.workers\.dev\/calendar\/reminder\/([A-Za-z0-9_-]+)/,
    );
    assert.ok(urlMatch, 'Retried DM must contain a fresh Add to Calendar URL');
    const resolved = await CalendarExportService.resolveExport(urlMatch[1]);
    assert.strictEqual(resolved.ok, true);

    const clearedCheckpoint = await Repository.getWebhookOperationCheckpoint(opId);
    assert.strictEqual(clearedCheckpoint?.pending_replies, null);
  } finally {
    bot.clearTimersForTesting();
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    await Repository.resetMemoryStoreForTests();
  }
});

test('Finding B: token revocation and replacement insertion failures preserve prior tokens and recover on retry', async () => {
  await Repository.resetMemoryStoreForTests();
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origAppUrl = process.env.APP_URL;
  const origCreate = Repository.createCalendarExportToken;
  const origRevoke = Repository.revokeCalendarExportTokensForReel;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-cal-bot-token';
  process.env.APP_URL = 'https://reeler.er-reeler.workers.dev';

  const bot = new MetaInstagramBotService();
  const sentDms: string[] = [];
  (bot as any).sendDirectMessageWithResult = async (_recipientId: string, text: string) => {
    if (text) sentDms.push(text);
    return { delivered: true, ambiguous: false, retryable: false, errorCategory: 'none' };
  };
  (bot as any).scheduleWebhookRetry = () => {};

  try {
    const senderId = 'sender_atomic_handoff';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'creator_atomic',
      username: 'atomiccreator',
    });
    const initialTarget = new Date(Date.now() + 5 * 86400 * 1000);
    const reel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_atomic_1',
      reel_url: 'https://www.instagram.com/reel/AtomicFail1/',
      shortcode: 'AtomicFail1',
      creator_id: creator.id,
      instagram_sender_id: senderId,
      watch_status: 'watch_later',
      next_reminder_at: initialTarget.toISOString(),
      reminder_interval_seconds: 5 * 86400,
    });
    const priorIssued = await CalendarExportService.issueExportForReminder({
      savedReelId: reel.id,
      senderId,
      targetDate: initialTarget,
      timeZone: 'UTC',
    });

    // 1. Replacement insertion failure during reschedule must NOT revoke prior token or send false-success DM
    Repository.createCalendarExportToken = async () => {
      throw new Error('simulated DB insert failure');
    };
    const opId = 'mid_resched_fail_1';
    await bot.dispatchWebhookMessage(senderId, opId, 'reschedule 7 days');

    assert.strictEqual(
      sentDms.length,
      0,
      'Bot must NOT send a false-success linkless DM when calendar provisioning fails',
    );
    // Prior token row itself was NOT revoked in the DB
    const priorRecord = await Repository.getCalendarExportTokenByHash(
      hashCalendarExportToken(priorIssued.token),
    );
    assert.strictEqual(
      priorRecord?.revoked_at ?? null,
      null,
      'Prior token must not be revoked on insert failure',
    );

    // Duplicate webhook delivery while provisioning is still failing must NOT duplicate reels or send false DM
    await bot.dispatchWebhookMessage(senderId, opId, 'reschedule 7 days');
    assert.strictEqual(sentDms.length, 0);

    // 2. Recover on retry once DB insertion succeeds
    Repository.createCalendarExportToken = origCreate;
    (bot as any).inFlightMessageIds.clear();
    (bot as any).completedMessageIds.clear();
    await bot.dispatchWebhookMessage(senderId, opId, 'reschedule 7 days');

    assert.strictEqual(sentDms.length, 1);
    const urlMatch = sentDms[0].match(
      /https:\/\/reeler\.er-reeler\.workers\.dev\/calendar\/reminder\/([A-Za-z0-9_-]+)/,
    );
    assert.ok(urlMatch, 'Recovered DM must include a valid calendar URL');
    const recoveredResolved = await CalendarExportService.resolveExport(urlMatch[1]);
    assert.strictEqual(recoveredResolved.ok, true);
    assert.deepStrictEqual(await CalendarExportService.resolveExport(priorIssued.token), {
      ok: false,
      reason: 'revoked',
    });
    const senderReels = await Repository.getReels({ instagramSenderId: senderId, limit: 10 });
    assert.strictEqual(senderReels.reels.length, 1, 'Retries must never duplicate the saved reel');

    // 3. Token revocation failure after insert must atomically roll back new token and preserve prior state
    Repository.revokeCalendarExportTokensForReel = async () => {
      throw new Error('simulated revoke failure');
    };
    const newTarget = new Date(Date.now() + 10 * 86400 * 1000);
    await Repository.updateReminderSchedule(reel.id, newTarget.toISOString(), 10 * 86400);
    await assert.rejects(() =>
      CalendarExportService.issueExportForReminder({
        savedReelId: reel.id,
        senderId,
        targetDate: newTarget,
        timeZone: 'UTC',
      }),
    );
  } finally {
    Repository.createCalendarExportToken = origCreate;
    Repository.revokeCalendarExportTokensForReel = origRevoke;
    bot.clearTimersForTesting();
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    await Repository.resetMemoryStoreForTests();
  }
});

test('Finding C: senderless Watch Later items reject token issuance and admin reschedule explains limitation', async () => {
  await Repository.resetMemoryStoreForTests();
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origAppUrl = process.env.APP_URL;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-cal-bot-token';
  process.env.APP_URL = 'https://reeler.er-reeler.workers.dev';

  const adminSenderId = 'admin_sender_1';
  const otherSenderId = 'other_sender_2';
  const bot = new MetaInstagramBotService({ adminUserId: adminSenderId });
  const sentDms: string[] = [];
  (bot as any).sendDirectMessageWithResult = async (_recipientId: string, text: string) => {
    if (text) sentDms.push(text);
    return { delivered: true, ambiguous: false, retryable: false, errorCategory: 'none' };
  };

  try {
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'creator_senderless',
      username: 'senderlesscreator',
    });
    const targetDate = new Date(Date.now() + 4 * 86400 * 1000);
    const senderlessReel = await Repository.upsertSavedReel({
      instagram_media_id: 'ui_senderless_1',
      reel_url: 'https://www.instagram.com/reel/Senderless1/',
      shortcode: 'Senderless1',
      creator_id: creator.id,
      instagram_sender_id: null,
      watch_status: 'watch_later',
      next_reminder_at: targetDate.toISOString(),
      reminder_interval_seconds: 4 * 86400,
    });

    // Direct issuance for a senderless reel fails explicitly with CalendarExportUnavailableError('senderless')
    await assert.rejects(
      () =>
        CalendarExportService.issueExportForReminder({
          savedReelId: senderlessReel.id,
          senderId: adminSenderId,
          targetDate,
          timeZone: 'UTC',
        }),
      (err: unknown) =>
        err instanceof CalendarExportUnavailableError && err.reason === 'senderless',
    );

    // Unauthorized sender attempt against a sender-owned reel fails with owner_mismatch
    const ownedReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_owned_1',
      reel_url: 'https://www.instagram.com/reel/OwnedReel1/',
      shortcode: 'OwnedReel1',
      creator_id: creator.id,
      instagram_sender_id: otherSenderId,
      watch_status: 'watch_later',
      next_reminder_at: targetDate.toISOString(),
      reminder_interval_seconds: 4 * 86400,
    });
    await assert.rejects(
      () =>
        CalendarExportService.issueExportForReminder({
          savedReelId: ownedReel.id,
          senderId: adminSenderId,
          targetDate,
          timeZone: 'UTC',
        }),
      (err: unknown) =>
        err instanceof CalendarExportUnavailableError && err.reason === 'owner_mismatch',
    );

    // Admin rescheduling the senderless item via DM commits the schedule and explains limitation without broken link
    // Delete otherSenderId's data first so senderlessReel is the newest_saved item
    await Repository.deleteUserDataForSender(otherSenderId);
    await bot.dispatchWebhookMessage(adminSenderId, 'mid_admin_senderless_1', 'reschedule 6 days');

    assert.strictEqual(sentDms.length, 1);
    assert.ok(
      !sentDms[0].includes('/calendar/reminder/'),
      'Must not issue unusable calendar URL for senderless reel',
    );
    assert.ok(
      sentDms[0]
        .toLowerCase()
        .includes('calendar export links are only available for items shared directly in dms'),
      'Must clearly explain the senderless calendar export limitation',
    );
  } finally {
    bot.clearTimersForTesting();
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    await Repository.resetMemoryStoreForTests();
  }
});

test('Adversarial Review A: concurrent issuance leaves exactly one valid token and cancelled reminders revoke tokens', async () => {
  await Repository.resetMemoryStoreForTests();
  const senderId = 'sender_concurrent_issue';
  const creator = await Repository.upsertCreator({
    instagram_user_id: 'creator_concurrent_issue',
    username: 'concurrentcreator',
  });
  const targetDate = new Date(Date.now() + 5 * 86400 * 1000);
  const reel = await Repository.upsertSavedReel({
    instagram_media_id: 'dm_conc_1',
    reel_url: 'https://www.instagram.com/reel/ConcIssue1/',
    shortcode: 'ConcIssue1',
    creator_id: creator.id,
    instagram_sender_id: senderId,
    watch_status: 'watch_later',
    next_reminder_at: targetDate.toISOString(),
    reminder_interval_seconds: 5 * 86400,
  });

  // Fire 5 concurrent issuances for the exact same reel & schedule
  const issuedList = await Promise.all(
    Array.from({ length: 5 }, () =>
      CalendarExportService.issueExportForReminder({
        savedReelId: reel.id,
        senderId,
        targetDate,
        timeZone: 'UTC',
      }),
    ),
  );
  const resolutions = await Promise.all(
    issuedList.map((item) => CalendarExportService.resolveExport(item.token)),
  );
  const validCount = resolutions.filter((res) => res.ok).length;
  const revokedCount = resolutions.filter((res) => !res.ok && res.reason === 'revoked').length;
  assert.strictEqual(validCount, 1, 'Exactly one concurrent token must remain valid');
  assert.strictEqual(revokedCount, 4, 'All 4 superseded concurrent tokens must be revoked');

  // Cancelling only the reminder (next_reminder_at -> null, watch_status stays watch_later) must revoke & block issuance
  await Repository.cancelReminderForSender(senderId, { targetReelId: reel.id });
  const latestIssued = issuedList[issuedList.length - 1];
  assert.deepStrictEqual(await CalendarExportService.resolveExport(latestIssued.token), {
    ok: false,
    reason: 'revoked',
  });
  await assert.rejects(
    () =>
      CalendarExportService.issueExportForReminder({
        savedReelId: reel.id,
        senderId,
        targetDate,
        timeZone: 'UTC',
      }),
    (err: unknown) => err instanceof CalendarExportStaleScheduleError,
  );
});

test('Adversarial Review B: stale, deleted, rescheduled, and malformed checkpoints never mint tokens or leak placeholders', async () => {
  await Repository.resetMemoryStoreForTests();
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origAppUrl = process.env.APP_URL;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-cal-bot-token';
  process.env.APP_URL = 'https://reeler.er-reeler.workers.dev';

  const bot = new MetaInstagramBotService();
  const sentDms: string[] = [];
  (bot as any).sendDirectMessageWithResult = async (_recipientId: string, text: string) => {
    if (text) sentDms.push(text);
    return { delivered: true, ambiguous: false, retryable: false, errorCategory: 'none' };
  };
  (bot as any).scheduleWebhookRetry = () => {};

  try {
    const senderA = 'sender_adv_a';
    const senderB = 'sender_adv_b';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'creator_adv_b',
      username: 'advcreator',
    });
    const targetOld = new Date(Date.now() + 4 * 86400 * 1000);
    const targetNew = new Date(Date.now() + 8 * 86400 * 1000);
    const reelA = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_adv_a',
      reel_url: 'https://www.instagram.com/reel/AdvReelA1/',
      shortcode: 'AdvReelA1',
      creator_id: creator.id,
      instagram_sender_id: senderA,
      watch_status: 'watch_later',
      next_reminder_at: targetOld.toISOString(),
      reminder_interval_seconds: 4 * 86400,
    });
    const reelB = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_adv_b',
      reel_url: 'https://www.instagram.com/reel/AdvReelB1/',
      shortcode: 'AdvReelB1',
      creator_id: creator.id,
      instagram_sender_id: senderB,
      watch_status: 'watch_later',
      next_reminder_at: targetOld.toISOString(),
      reminder_interval_seconds: 4 * 86400,
    });

    // 1. Rescheduled reminder: old checkpoint must be discarded without minting or sending
    const opResched = 'mid_adv_resched';
    await Repository.saveWebhookOperationPendingReplies(opResched, senderA, {
      recipientId: senderA,
      messages: [`⏰ Reminder set!\n\nAdd to Calendar: ${CALENDAR_EXPORT_URL_PLACEHOLDER}`],
      targetReelId: reelA.id,
      isStatusReply: true,
      expectedNextReminderAt: targetOld.toISOString(),
      calendarExportRef: {
        savedReelId: reelA.id,
        senderId: senderA,
        targetIso: targetOld.toISOString(),
        timeZone: 'UTC',
      },
    });
    await Repository.updateReminderSchedule(reelA.id, targetNew.toISOString(), 8 * 86400);
    await bot.dispatchWebhookMessage(senderA, opResched, 'reschedule 4 days');
    assert.strictEqual(sentDms.length, 0);
    assert.strictEqual(
      (await Repository.getWebhookOperationCheckpoint(opResched))?.pending_replies,
      null,
    );

    // 2. Malformed / cross-sender calendarExportRef in checkpoint must be discarded without sending placeholder
    const opCrossSender = 'mid_adv_cross';
    await Repository.saveWebhookOperationPendingReplies(opCrossSender, senderA, {
      recipientId: senderA,
      messages: [`⏰ Reminder set!\n\nAdd to Calendar: ${CALENDAR_EXPORT_URL_PLACEHOLDER}`],
      calendarExportRef: {
        savedReelId: reelB.id,
        senderId: senderB,
        targetIso: targetOld.toISOString(),
        timeZone: 'UTC',
      },
    });
    await bot.dispatchWebhookMessage(senderA, opCrossSender, 'reschedule 4 days');
    assert.strictEqual(sentDms.length, 0);
    assert.strictEqual(
      (await Repository.getWebhookOperationCheckpoint(opCrossSender))?.pending_replies,
      null,
    );

    const opMalformedDate = 'mid_adv_bad_date';
    await Repository.saveWebhookOperationPendingReplies(opMalformedDate, senderA, {
      recipientId: senderA,
      messages: [`⏰ Reminder set!\n\nAdd to Calendar: ${CALENDAR_EXPORT_URL_PLACEHOLDER}`],
      calendarExportRef: {
        savedReelId: reelA.id,
        senderId: senderA,
        targetIso: 'not-a-valid-date',
        timeZone: 'UTC',
      },
    });
    await bot.dispatchWebhookMessage(senderA, opMalformedDate, 'reschedule 4 days');
    assert.strictEqual(sentDms.length, 0);
    assert.strictEqual(
      (await Repository.getWebhookOperationCheckpoint(opMalformedDate))?.pending_replies,
      null,
    );

    // 3a. Deleted reminder with in-process pending reply: must be discarded without minting or sending
    const opDeletedInMem = 'mid_adv_deleted_mem';
    (bot as any).pendingRepliesByMid.set(opDeletedInMem, {
      recipientId: senderA,
      messages: [`⏰ Reminder set!\n\nAdd to Calendar: ${CALENDAR_EXPORT_URL_PLACEHOLDER}`],
      expiresAt: Date.now() + 60_000,
      calendarExportRef: {
        savedReelId: reelA.id,
        senderId: senderA,
        targetIso: targetNew.toISOString(),
        timeZone: 'UTC',
      },
    });
    await Repository.deleteUserDataForSender(senderA);
    await bot.dispatchWebhookMessage(senderA, opDeletedInMem, 'reschedule 8 days');
    assert.strictEqual(sentDms.length, 0);

    // 3b. Redelivery after deleteUserDataForSender cleared durable checkpoint must never mint a token or leak placeholder
    const opDeletedDurable = 'mid_adv_deleted_durable';
    await bot.dispatchWebhookMessage(senderA, opDeletedDurable, 'reschedule 8 days');
    assert.ok(
      sentDms.every(
        (dm) =>
          !dm.includes('/calendar/reminder/') && !dm.includes(CALENDAR_EXPORT_URL_PLACEHOLDER),
      ),
    );
    sentDms.length = 0;

    // 4. Expired checkpoint (ttlMs < 0) must not replay
    const opExpired = 'mid_adv_expired';
    await Repository.saveWebhookOperationPendingReplies(
      opExpired,
      senderB,
      {
        recipientId: senderB,
        messages: [`⏰ Reminder set!\n\nAdd to Calendar: ${CALENDAR_EXPORT_URL_PLACEHOLDER}`],
        calendarExportRef: {
          savedReelId: reelB.id,
          senderId: senderB,
          targetIso: targetOld.toISOString(),
          timeZone: 'UTC',
        },
      },
      -5000,
    );
    await bot.dispatchWebhookMessage(senderB, opExpired, 'reschedule 4 days');
    assert.strictEqual(sentDms.length, 0);
  } finally {
    bot.clearTimersForTesting();
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    await Repository.resetMemoryStoreForTests();
  }
});

test('CodeQL linear-time URL redaction handles adversarial inputs without backtracking', () => {
  const adversarialPrefix = 'http://'.repeat(5000) + 'not-calendar';
  const start = Date.now();
  const redactedAdv = redactCalendarExportUrls(adversarialPrefix);
  const elapsedMs = Date.now() - start;
  assert.strictEqual(redactedAdv, adversarialPrefix);
  assert.ok(elapsedMs < 200, `Expected linear-time redaction (<200ms), took ${elapsedMs}ms`);

  const validUrl = 'https://reeler.er-reeler.workers.dev/calendar/reminder/' + 'A'.repeat(43);
  const mixed = `prefix http://foo http://bar ${validUrl} suffix`;
  assert.strictEqual(
    redactCalendarExportUrls(mixed),
    `prefix http://foo http://bar ${CALENDAR_EXPORT_URL_PLACEHOLDER} suffix`,
  );
});

test('Major PRRT_kwDOVm_E4s7JdbBb: ambiguous date on a new share preserves item B and never mutates existing item A', async () => {
  await Repository.resetMemoryStoreForTests();
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origAppUrl = process.env.APP_URL;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-cal-bot-token';
  process.env.APP_URL = 'https://reeler.er-reeler.workers.dev';

  const bot = new MetaInstagramBotService();
  const sentDms: string[] = [];
  (bot as any).sendDirectMessageWithResult = async (_recipientId: string, text: string) => {
    if (text) sentDms.push(text);
    return { delivered: true, ambiguous: false, retryable: false, errorCategory: 'none' };
  };

  try {
    const senderId = 'sender_ambig_share_b';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'creator_ambig_share',
      username: 'ambigshare',
    });
    const itemATarget = new Date('2027-03-01T10:00:00.000Z').toISOString();
    const itemA = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_ambig_item_a',
      reel_url: 'https://www.instagram.com/reel/AmbigItemA/',
      shortcode: 'AmbigItemA',
      creator_id: creator.id,
      instagram_sender_id: senderId,
      watch_status: 'watch_later',
      next_reminder_at: itemATarget,
      reminder_interval_seconds: 864000,
    });

    // Share new item B with ambiguous numeric date
    await bot.dispatchWebhookMessage(
      senderId,
      'mid_ambig_share_b',
      'https://www.instagram.com/reel/AmbigItemB/ 12/01/2027',
    );
    assert.strictEqual(sentDms.length, 1);
    assert.ok(sentDms[0].includes('12/01/2027'));

    const itemB = await Repository.getSavedItemByShortcode('AmbigItemB', senderId);
    assert.ok(itemB, 'New item B must be saved even when date is ambiguous');
    assert.strictEqual(itemB.watch_status, 'watch_later');

    // Clarify with unambiguous ISO date -> must schedule item B and leave item A untouched
    await bot.dispatchWebhookMessage(senderId, 'mid_ambig_clarify_b', '2027-01-12');
    const itemAAfter = await Repository.getSavedItemById(itemA.id);
    const itemBAfter = await Repository.getSavedItemById(itemB.id);
    assert.strictEqual(
      itemAAfter?.next_reminder_at,
      itemATarget,
      'Existing item A must NOT be mutated by clarification for item B',
    );
    assert.ok(
      itemBAfter?.next_reminder_at?.startsWith('2027-01-12'),
      'Clarified date must schedule item B',
    );
  } finally {
    bot.clearTimersForTesting();
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    await Repository.resetMemoryStoreForTests();
  }
});

test('Minors B, D, E, G: post-delivery resolution, expired token cleanup, 940-char DM cap with tzTip, and senderless notice', async () => {
  await Repository.resetMemoryStoreForTests();
  const senderId = 'sender_minors_bdeg';
  const creator = await Repository.upsertCreator({
    instagram_user_id: 'creator_minors_bdeg',
    username: 'minorcreator_' + 'x'.repeat(18),
  });
  const pastDue = new Date(Date.now() - 60_000);
  const reel = await Repository.upsertSavedReel({
    instagram_media_id: 'dm_minors_1',
    reel_url: 'https://www.instagram.com/reel/MinorTest1/',
    shortcode: 'MinorTest1',
    creator_id: creator.id,
    instagram_sender_id: senderId,
    watch_status: 'watch_later',
    next_reminder_at: pastDue.toISOString(),
    reminder_interval_seconds: 86400 * 3,
  });
  const issued = await CalendarExportService.issueExportForReminder({
    savedReelId: reel.id,
    senderId,
    targetDate: pastDue,
    timeZone: 'UTC',
  });

  // Minor B: delivered reminder (next_reminder_at cleared with status 'delivered') remains resolvable
  await Repository.recordReminderSent(reel.id, null);
  assert.strictEqual((await CalendarExportService.resolveExport(issued.token)).ok, true);

  // Minor D: cleanupProcessedWebhookEvents purges >7d expired tokens while retaining <7d expired tokens
  const oldExpiredTok = 'D'.repeat(43);
  const recentExpiredTok = 'E'.repeat(43);
  await Repository.createCalendarExportToken({
    token_hash: hashCalendarExportToken(oldExpiredTok),
    saved_reel_id: reel.id,
    instagram_sender_id: senderId,
    reminder_target_at: pastDue.toISOString(),
    timezone: 'UTC',
    event_uid: 'old-exp@reeler.er-reeler.workers.dev',
    expires_at: new Date(Date.now() - 8 * 86400 * 1000).toISOString(),
  });
  await Repository.createCalendarExportToken({
    token_hash: hashCalendarExportToken(recentExpiredTok),
    saved_reel_id: reel.id,
    instagram_sender_id: senderId,
    reminder_target_at: pastDue.toISOString(),
    timezone: 'UTC',
    event_uid: 'recent-exp@reeler.er-reeler.workers.dev',
    expires_at: new Date(Date.now() - 2 * 86400 * 1000).toISOString(),
  });
  await Repository.cleanupProcessedWebhookEvents();
  assert.strictEqual(
    await Repository.getCalendarExportTokenByHash(hashCalendarExportToken(oldExpiredTok)),
    null,
  );
  assert.ok(
    await Repository.getCalendarExportTokenByHash(hashCalendarExportToken(recentExpiredTok)),
  );

  // Minor E: formatReminderSetMessage enforces <=940 chars with trailingTip and keeps calendar link
  const longTzTip = `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`;
  const longCalendarUrl = `https://reeler.er-reeler.workers.dev/calendar/reminder/${'F'.repeat(43)}`;
  const formattedMsg = formatReminderSetMessage(
    reel,
    '3 months',
    'Mon, Mar 29, 2027, 10:00 AM UTC',
    true,
    true,
    longCalendarUrl,
    undefined,
    longTzTip,
  );
  assert.ok(formattedMsg.length <= 940, `Expected <=940 chars, got ${formattedMsg.length}`);
  assert.ok(formattedMsg.includes(longCalendarUrl));

  // Minor G: senderless notice preserves 24h DM restriction warning
  const senderlessNotice = formatSenderlessCalendarLimitationNotice();
  assert.ok(senderlessNotice.includes('24 hours'));
  assert.ok(senderlessNotice.includes('shared directly in DMs'));
});

test('Priority 1 & 2 fixes: path-prefixed URL redaction, retry ambiguous share date, 940-char replay/fallback, delivery states + HTTP 410, cancel idle, InMemoryStore parity', async () => {
  await Repository.resetMemoryStoreForTests();
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origAppUrl = process.env.APP_URL;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-cal-bot-token';
  process.env.APP_URL = 'https://reeler.er-reeler.workers.dev';

  // 1. Finding 7: Path-prefixed URL redaction stays linear-time
  const pathPrefixedUrl = 'https://example.com/reeler/sub/calendar/reminder/' + 'G'.repeat(43);
  assert.strictEqual(
    redactCalendarExportUrls(`Open ${pathPrefixedUrl} now`),
    `Open ${CALENDAR_EXPORT_URL_PLACEHOLDER} now`,
  );

  // 2. Finding 4: formatReminderSetMessage fallback enforces <=940 chars even when all branches exceed 940
  const hugeCreator = {
    id: 'c_huge',
    instagram_user_id: 'ig_huge',
    username: 'u'.repeat(30),
    display_name: 'D'.repeat(200),
    profile_picture_url: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const hugeReel = {
    caption: 'C'.repeat(400),
    creator: hugeCreator,
    media_type: 'reel' as const,
    reel_url: 'https://www.instagram.com/reel/Huge1/',
    is_saved_on_instagram: false,
  };
  const fallbackMsg = formatReminderSetMessage(
    hugeReel,
    '2 months',
    'Mon, Mar 29, 2027, 10:00 AM UTC',
    true,
    true,
    'https://reeler.er-reeler.workers.dev/calendar/reminder/' + 'H'.repeat(800),
    undefined,
    `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`,
  );
  assert.ok(
    fallbackMsg.length <= 940,
    `Expected <=940 chars on fallback, got ${fallbackMsg.length}`,
  );

  const bot = new MetaInstagramBotService();
  const sentDms: string[] = [];
  (bot as any).sendDirectMessageWithResult = async (_recipientId: string, text: string) => {
    if (text) sentDms.push(text);
    return { delivered: true, ambiguous: false, retryable: false, errorCategory: 'none' };
  };

  try {
    // 3. Finding 3: applyCalendarUrlToPlaceholder & applySenderlessNoticeToPlaceholder <=940 chars
    const longBase = '⏰ Reminder set! ' + 'A'.repeat(815);
    const tipSuffix = `\n\n💡 Tip: Times are currently shown in UTC. Reply e.g. "tz New York" or "tz IST" to set your local time!`;
    const placeholderMsg = `${longBase}\n\nAdd to Calendar: ${CALENDAR_EXPORT_URL_PLACEHOLDER}${tipSuffix}`;
    const replayedCal = (bot as any).applyCalendarUrlToPlaceholder(
      placeholderMsg,
      'https://reeler.er-reeler.workers.dev/calendar/reminder/' + 'J'.repeat(43),
    );
    assert.ok(replayedCal.length <= 940, `Replayed DM exceeded 940: ${replayedCal.length}`);
    assert.ok(replayedCal.includes('/calendar/reminder/'));

    const replayedSenderless = (bot as any).applySenderlessNoticeToPlaceholder(placeholderMsg);
    assert.ok(
      replayedSenderless.length <= 940,
      `Senderless replay exceeded 940: ${replayedSenderless.length}`,
    );
    assert.ok(replayedSenderless.includes('shared directly in DMs'));

    // 4. Finding 2 & 6: Retry restores pinnedAmbiguousShareDate & recentDurationHints does not override it
    const senderAmbig = 'sender_ambig_retry_2';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'creator_ambig_retry_2',
      username: 'ambigretry',
    });
    const reelA = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_ambig_r_a',
      reel_url: 'https://www.instagram.com/reel/AmbigRA/',
      shortcode: 'AmbigRA',
      creator_id: creator.id,
      instagram_sender_id: senderAmbig,
      watch_status: 'watch_later',
      next_reminder_at: new Date('2027-04-01T10:00:00.000Z').toISOString(),
      reminder_interval_seconds: 864000,
    });
    (bot as any).recordRecentDurationHint(senderAmbig, {
      ms: 7200_000,
      seconds: 7200,
      label: '2h',
      targetDate: new Date(Date.now() + 7200_000),
      formattedTarget: 'in 2h',
    });
    const origUpsert = Repository.upsertSavedReel;
    let failFirstUpsert = true;
    Repository.upsertSavedReel = async (...args: Parameters<typeof Repository.upsertSavedReel>) => {
      if (failFirstUpsert) {
        failFirstUpsert = false;
        throw new Error('transient upsert error');
      }
      return origUpsert.apply(Repository, args);
    };
    const retryDelivery: any = {
      stateMutated: false,
      anyDeliveryFailed: false,
      unsentMessages: [],
      retryState: {},
    };
    await assert.rejects(() =>
      (bot as any).processIncomingText(
        senderAmbig,
        'https://www.instagram.com/reel/AmbigRB/ 12/01/2027',
        undefined,
        undefined,
        retryDelivery,
      ),
    );
    Repository.upsertSavedReel = origUpsert;
    await (bot as any).processIncomingText(
      senderAmbig,
      'https://www.instagram.com/reel/AmbigRB/ 12/01/2027',
      undefined,
      undefined,
      retryDelivery,
    );
    assert.strictEqual(sentDms.length, 1);
    assert.ok(sentDms[0].includes('12/01/2027'));
    assert.strictEqual(
      (await Repository.getSavedItemById(reelA.id))?.next_reminder_at,
      '2027-04-01T10:00:00.000Z',
    );

    // 5. Finding 8, 9, & HTTP 410 tests across window_blocked, failed, ambiguous, retry_scheduled, cancel
    const senderStates = 'sender_delivery_states';
    const duePast = new Date(Date.now() - 120_000);
    const stateReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_states_1',
      reel_url: 'https://www.instagram.com/reel/StatesReel1/',
      shortcode: 'StatesReel1',
      creator_id: creator.id,
      instagram_sender_id: senderStates,
      watch_status: 'watch_later',
      next_reminder_at: duePast.toISOString(),
      reminder_interval_seconds: 86400 * 3,
    });
    const issuedStateTok = await CalendarExportService.issueExportForReminder({
      savedReelId: stateReel.id,
      senderId: senderStates,
      targetDate: duePast,
      timeZone: 'UTC',
    });

    for (const outcomeStatus of ['window_blocked', 'failed', 'ambiguous'] as const) {
      await Repository.updateReminderSchedule(stateReel.id, duePast.toISOString(), 86400 * 3, {
        preserveScheduleRevision: true,
      });
      const claim = await Repository.claimDueReminder(stateReel.id, duePast.toISOString());
      assert.ok(
        claim.claimed && claim.claimToken,
        `claimDueReminder should succeed for ${outcomeStatus}`,
      );
      const recorded = await Repository.recordReminderDeliveryOutcome(
        stateReel.id,
        claim.claimToken!,
        {
          status: outcomeStatus,
          expectedNextReminderAt: duePast.toISOString(),
        },
      );
      assert.strictEqual(
        recorded,
        true,
        `recordReminderDeliveryOutcome should accept ${outcomeStatus}`,
      );
      const persisted = await Repository.getSavedItemById(stateReel.id);
      assert.strictEqual(persisted?.reminder_delivery_status, outcomeStatus);
      assert.strictEqual(
        (await CalendarExportService.resolveExport(issuedStateTok.token)).ok,
        true,
        `Status ${outcomeStatus} should remain resolvable during post-event grace`,
      );
    }

    await Repository.updateReminderSchedule(stateReel.id, duePast.toISOString(), 86400 * 3, {
      preserveScheduleRevision: true,
    });
    const retryClaim = await Repository.claimDueReminder(stateReel.id, duePast.toISOString());
    assert.ok(retryClaim.claimed && retryClaim.claimToken);
    const retryRecorded = await Repository.recordReminderDeliveryOutcome(
      stateReel.id,
      retryClaim.claimToken!,
      {
        status: 'retry_scheduled',
        nextRetryAt: new Date(Date.now() + 120_000).toISOString(),
        expectedNextReminderAt: duePast.toISOString(),
      },
    );
    assert.strictEqual(retryRecorded, true);
    assert.strictEqual(
      (await Repository.getSavedItemById(stateReel.id))?.reminder_delivery_status,
      'retry_scheduled',
    );
    assert.strictEqual(
      (await CalendarExportService.resolveExport(issuedStateTok.token)).ok,
      true,
      'retry_scheduled should remain resolvable during post-event grace',
    );

    // Cancel resets reminder_delivery_status = 'idle' and revokes export resolution -> HTTP 410
    await Repository.cancelReminderForSender(senderStates, { targetReelId: stateReel.id });
    const afterCancel = await Repository.getSavedItemById(stateReel.id);
    assert.strictEqual(afterCancel?.reminder_delivery_status, 'idle');
    assert.deepStrictEqual(await CalendarExportService.resolveExport(issuedStateTok.token), {
      ok: false,
      reason: 'revoked',
    });

    const app = createApp();
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const revokedHttp = await httpGet(baseUrl, `/calendar/reminder/${issuedStateTok.token}`);
      assert.strictEqual(revokedHttp.status, 410);
      const expiredTok = 'K'.repeat(43);
      await Repository.createCalendarExportToken({
        token_hash: hashCalendarExportToken(expiredTok),
        saved_reel_id: stateReel.id,
        instagram_sender_id: senderStates,
        reminder_target_at: duePast.toISOString(),
        timezone: 'UTC',
        event_uid: 'http410-exp@reeler.er-reeler.workers.dev',
        expires_at: new Date(Date.now() - 5000).toISOString(),
      });
      const expiredHttp = await httpGet(baseUrl, `/calendar/reminder/${expiredTok}`);
      assert.strictEqual(expiredHttp.status, 410);
    } finally {
      server.close();
    }

    // 6. Finding 10: InMemoryStore.replaceCalendarExportToken rolls back on revoke failure and blocks tombstones
    const senderMem = 'sender_mem_rollback';
    const memTarget = new Date(Date.now() + 5 * 86400 * 1000);
    const memReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_mem_rb_1',
      reel_url: 'https://www.instagram.com/reel/MemRb1/',
      shortcode: 'MemRb1',
      creator_id: creator.id,
      instagram_sender_id: senderMem,
      watch_status: 'watch_later',
      next_reminder_at: memTarget.toISOString(),
      reminder_interval_seconds: 5 * 86400,
    });
    const memTok1 = await CalendarExportService.issueExportForReminder({
      savedReelId: memReel.id,
      senderId: senderMem,
      targetDate: memTarget,
      timeZone: 'UTC',
    });
    const origRevoke = Repository.revokeCalendarExportTokensForReel;
    Repository.revokeCalendarExportTokensForReel = async () => {
      throw new Error('simulated revoke error');
    };
    await assert.rejects(() =>
      Repository.replaceCalendarExportToken({
        token_hash: hashCalendarExportToken('L'.repeat(43)),
        saved_reel_id: memReel.id,
        instagram_sender_id: senderMem,
        reminder_target_at: memTarget.toISOString(),
        timezone: 'UTC',
        event_uid: 'mem-rb@reeler.er-reeler.workers.dev',
        expires_at: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
      }),
    );
    Repository.revokeCalendarExportTokensForReel = origRevoke;
    assert.strictEqual(
      await Repository.getCalendarExportTokenByHash(hashCalendarExportToken('L'.repeat(43))),
      null,
      'Failed replaceCalendarExportToken must roll back newly inserted token in memory',
    );
    assert.strictEqual(
      (await CalendarExportService.resolveExport(memTok1.token)).ok,
      true,
      'Failed replaceCalendarExportToken must preserve prior active token in memory',
    );

    // 7. Area 1 (5 & 10 path segments, malformed URLs) + Repository.saveWebhookOperationPendingReplies
    for (const segments of [0, 1, 4, 5, 10]) {
      const prefix =
        segments === 0 ? '' : '/' + Array.from({ length: segments }, (_, i) => `s${i}`).join('/');
      const url = `https://example.com${prefix}/calendar/reminder/${'M'.repeat(43)}`;
      assert.strictEqual(
        redactCalendarExportUrls(`Link: ${url}`),
        `Link: ${CALENDAR_EXPORT_URL_PLACEHOLDER}`,
      );
      const opSeg = `mid_seg_${segments}`;
      await Repository.saveWebhookOperationPendingReplies(opSeg, senderMem, {
        recipientId: senderMem,
        messages: [`Add to Calendar: ${url}`],
      });
      const ckptSeg = await Repository.getWebhookOperationCheckpoint(opSeg);
      assert.ok(!JSON.stringify(ckptSeg?.pending_replies).includes('M'.repeat(43)));
      assert.ok(JSON.stringify(ckptSeg?.pending_replies).includes(CALENDAR_EXPORT_URL_PLACEHOLDER));
    }
    assert.strictEqual(
      redactCalendarExportUrls('https:///calendar/reminder/' + 'N'.repeat(43)),
      'https:///calendar/reminder/' + 'N'.repeat(43),
    );
    assert.strictEqual(
      redactCalendarExportUrls('https://example.com/calendar/reminder/'),
      'https://example.com/calendar/reminder/',
    );

    // 8. Area 2: Retry of ordinary share with no pinned duration must NOT steal a newer recentDurationHint
    const retryNoDurDelivery: any = {
      stateMutated: false,
      anyDeliveryFailed: false,
      unsentMessages: [],
      retryState: { pinnedShareDuration: null, pinnedAmbiguousShareDate: null },
    };
    const senderRetryNoDur = 'sender_retry_nodur';
    (bot as any).recordRecentDurationHint(senderRetryNoDur, {
      ms: 7200_000,
      seconds: 7200,
      label: '2h',
      targetDate: new Date(Date.now() + 7200_000),
      formattedTarget: 'in 2h',
    });
    await (bot as any).processIncomingText(
      senderRetryNoDur,
      'https://www.instagram.com/reel/NoDurRetry1/',
      undefined,
      undefined,
      retryNoDurDelivery,
    );
    const savedNoDur = await Repository.getSavedItemByShortcode('NoDurRetry1', senderRetryNoDur);
    assert.strictEqual(
      savedNoDur?.next_reminder_at,
      null,
      'Retry without pinned duration must not steal hint',
    );
    assert.ok(
      (bot as any).takeRecentDurationHint(senderRetryNoDur),
      'Hint must remain available for next share',
    );

    // 9. Area 3 / Section 1: Scenarios A-D for InMemoryStore.replaceCalendarExportToken
    // Scenario B: Duplicate token_hash PK rejection
    await assert.rejects(
      () =>
        Repository.replaceCalendarExportToken({
          token_hash: hashCalendarExportToken(memTok1.token),
          saved_reel_id: memReel.id,
          instagram_sender_id: senderMem,
          reminder_target_at: memTarget.toISOString(),
          timezone: 'UTC',
          event_uid: 'dup-pk@reeler.er-reeler.workers.dev',
          expires_at: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
        }),
      /calendar_export_tokens_pkey/,
    );
    assert.strictEqual((await CalendarExportService.resolveExport(memTok1.token)).ok, true);

    // Scenario A: Complete pre-operation snapshot vs revocation failure rollback (including unrelated reel/token)
    const unrelatedSender = 'sender_unrelated_snap';
    const unrelatedReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_unrel_snap',
      reel_url: 'https://www.instagram.com/reel/UnrelSnap1/',
      shortcode: 'UnrelSnap1',
      creator_id: creator.id,
      instagram_sender_id: unrelatedSender,
      watch_status: 'watch_later',
      next_reminder_at: memTarget.toISOString(),
      reminder_interval_seconds: 5 * 86400,
    });
    const unrelatedTok = await CalendarExportService.issueExportForReminder({
      savedReelId: unrelatedReel.id,
      senderId: unrelatedSender,
      targetDate: memTarget,
      timeZone: 'UTC',
    });
    const snapMemTokBefore = await Repository.getCalendarExportTokenByHash(
      hashCalendarExportToken(memTok1.token),
    );
    const snapUnrelTokBefore = await Repository.getCalendarExportTokenByHash(
      hashCalendarExportToken(unrelatedTok.token),
    );
    const snapReelBefore = await Repository.getSavedItemById(memReel.id);

    const origRevokeSnap = Repository.revokeCalendarExportTokensForReel;
    Repository.revokeCalendarExportTokensForReel = async () => {
      throw new Error('simulated revoke failure after insert');
    };
    const newHashSnap = hashCalendarExportToken('P'.repeat(43));
    await assert.rejects(() =>
      Repository.replaceCalendarExportToken({
        token_hash: newHashSnap,
        saved_reel_id: memReel.id,
        instagram_sender_id: senderMem,
        reminder_target_at: memTarget.toISOString(),
        timezone: 'UTC',
        event_uid: 'snap-rb@reeler.er-reeler.workers.dev',
        expires_at: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
      }),
    );
    Repository.revokeCalendarExportTokensForReel = origRevokeSnap;

    assert.strictEqual(await Repository.getCalendarExportTokenByHash(newHashSnap), null);
    assert.deepStrictEqual(
      await Repository.getCalendarExportTokenByHash(hashCalendarExportToken(memTok1.token)),
      snapMemTokBefore,
    );
    assert.deepStrictEqual(
      await Repository.getCalendarExportTokenByHash(hashCalendarExportToken(unrelatedTok.token)),
      snapUnrelTokBefore,
    );
    assert.deepStrictEqual(await Repository.getSavedItemById(memReel.id), snapReelBefore);

    // Scenario C: Tombstone rejection before any token mutation (pinned Date.now avoids 1ms boundary flake)
    const origNow = Date.now;
    const pinnedMs = origNow();
    Date.now = () => pinnedMs;
    try {
      await Repository.deleteUserDataForSender(unrelatedSender);
      await assert.rejects(
        () =>
          Repository.replaceCalendarExportToken({
            token_hash: hashCalendarExportToken('Q'.repeat(43)),
            saved_reel_id: memReel.id,
            instagram_sender_id: unrelatedSender,
            reminder_target_at: memTarget.toISOString(),
            timezone: 'UTC',
            event_uid: 'tomb-rej@reeler.er-reeler.workers.dev',
            expires_at: new Date(pinnedMs + 30 * 86400 * 1000).toISOString(),
          }),
        /CALENDAR_EXPORT_STALE_SCHEDULE/,
      );
    } finally {
      Date.now = origNow;
    }
    assert.strictEqual(
      await Repository.getCalendarExportTokenByHash(hashCalendarExportToken('Q'.repeat(43))),
      null,
    );

    // Scenario D: Overlapping in-memory replacements with controlled promise barrier leave exactly 1 active token
    let releaseBarrier!: () => void;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const origCreateConc = Repository.createCalendarExportToken;
    let firstCreateEntered = false;
    Repository.createCalendarExportToken = async (input) => {
      if (!firstCreateEntered) {
        firstCreateEntered = true;
        await barrierPromise;
      }
      return origCreateConc.call(Repository, input);
    };
    const p1 = CalendarExportService.issueExportForReminder({
      savedReelId: memReel.id,
      senderId: senderMem,
      targetDate: memTarget,
      timeZone: 'UTC',
    });
    const p2 = CalendarExportService.issueExportForReminder({
      savedReelId: memReel.id,
      senderId: senderMem,
      targetDate: memTarget,
      timeZone: 'UTC',
    });
    releaseBarrier();
    const [r1, r2] = await Promise.all([p1, p2]);
    Repository.createCalendarExportToken = origCreateConc;
    const res1 = await CalendarExportService.resolveExport(r1.token);
    const res2 = await CalendarExportService.resolveExport(r2.token);
    assert.strictEqual([res1.ok, res2.ok].filter(Boolean).length, 1);
    assert.deepStrictEqual(await CalendarExportService.resolveExport(memTok1.token), {
      ok: false,
      reason: 'revoked',
    });

    // 7. Phase 1: Multi-marker redaction must never leak final bearer token
    const multiMarker =
      'https://evil.com/calendar/reminder/decoy123/calendar/reminder/REAL_SECRET_TOKEN_987';
    assert.strictEqual(redactCalendarExportUrls(multiMarker), '{{REELER_CALENDAR_EXPORT_URL}}');
    assert.ok(!redactCalendarExportUrls(multiMarker).includes('REAL_SECRET_TOKEN_987'));
    assert.strictEqual(
      redactCalendarExportUrls(
        'https://reeler.er-reeler.workers.dev/calendar/reminder/TOK_ONE/calendar/reminder/TOK_TWO).',
      ),
      '{{REELER_CALENDAR_EXPORT_URL}}).',
    );
    assert.strictEqual(
      redactCalendarExportUrls(
        'First https://reeler.er-reeler.workers.dev/calendar/reminder/A1/calendar/reminder/B2 and second https://reeler.er-reeler.workers.dev/calendar/reminder/C3!',
      ),
      'First {{REELER_CALENDAR_EXPORT_URL}} and second {{REELER_CALENDAR_EXPORT_URL}}!',
    );

    // 8. Phase 3: Targeted update ambiguous date clarification preserves @bob context (never mutates @alice)
    const senderClarify = 'sender_targeted_clarify';
    const aliceCreator = await Repository.upsertCreator({
      instagram_user_id: 'ig_alice_clarify',
      username: 'alice',
      display_name: 'Alice',
    });
    const bobCreator = await Repository.upsertCreator({
      instagram_user_id: 'ig_bob_clarify',
      username: 'bob',
      display_name: 'Bob',
    });
    const bobReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_bob_clarify',
      reel_url: 'https://www.instagram.com/reel/BobClarify1/',
      shortcode: 'BobClarify1',
      creator_id: bobCreator.id,
      instagram_sender_id: senderClarify,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      reminder_interval_seconds: 7200,
    });
    const aliceOrigTarget = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
    const aliceReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_alice_clarify',
      reel_url: 'https://www.instagram.com/reel/AliceClarify1/',
      shortcode: 'AliceClarify1',
      creator_id: aliceCreator.id,
      instagram_sender_id: senderClarify,
      watch_status: 'watch_later',
      next_reminder_at: aliceOrigTarget,
      reminder_interval_seconds: 14400,
    });
    sentDms.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'ig_bot_clarify',
          time: Date.now(),
          messaging: [
            {
              sender: { id: senderClarify },
              recipient: { id: 'ig_bot_clarify' },
              timestamp: Date.now(),
              message: { mid: 'mid_clarify_targeted_1', text: 'update @bob 12/01/2030' },
            },
          ],
        },
      ],
    });
    assert.ok(
      sentDms.some((m) => m.includes('12/01/2030') && m.includes('update @bob')),
      'Targeted ambiguous date must request complete targeted command',
    );
    const bobOrigTarget = (await Repository.getSavedItemById(bobReel.id))?.next_reminder_at;
    sentDms.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'ig_bot_clarify',
          time: Date.now(),
          messaging: [
            {
              sender: { id: senderClarify },
              recipient: { id: 'ig_bot_clarify' },
              timestamp: Date.now(),
              message: { mid: 'mid_clarify_targeted_2', text: '2030-01-12' },
            },
          ],
        },
      ],
    });
    assert.strictEqual(
      (await Repository.getSavedItemById(aliceReel.id))?.next_reminder_at,
      aliceOrigTarget,
      'Bare date must NOT mutate @alice reel',
    );
    assert.strictEqual(
      (await Repository.getSavedItemById(bobReel.id))?.next_reminder_at,
      bobOrigTarget,
      'Bare date must NOT mutate @bob reel without targeted command',
    );
    assert.ok(
      sentDms.some((m) => m.includes('update @[creator] 2030-01-12')),
      'Bare date without awaiting share must ask for creator-targeted command',
    );

    // Bare dates with time suffixes or slashes must also fail closed without mutating @alice or @bob
    for (const bareDateTime of [
      '2030/01/12',
      '2030/01/12 at 5pm',
      '2030-01-12 5pm',
      'Jan 12, 2027 at 5pm',
      '12 January 2027 at 17:00',
    ]) {
      sentDms.length = 0;
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            id: 'ig_bot_clarify',
            time: Date.now(),
            messaging: [
              {
                sender: { id: senderClarify },
                recipient: { id: 'ig_bot_clarify' },
                timestamp: Date.now(),
                message: {
                  mid: `mid_clarify_bare_${bareDateTime.replace(/\W+/g, '_')}`,
                  text: bareDateTime,
                },
              },
            ],
          },
        ],
      });
      assert.strictEqual(
        (await Repository.getSavedItemById(aliceReel.id))?.next_reminder_at,
        aliceOrigTarget,
        `Bare date+time "${bareDateTime}" must NOT mutate @alice reel`,
      );
      assert.strictEqual(
        (await Repository.getSavedItemById(bobReel.id))?.next_reminder_at,
        bobOrigTarget,
        `Bare date+time "${bareDateTime}" must NOT mutate @bob reel`,
      );
      assert.ok(
        sentDms.some((m) => m.includes('update @[creator]')),
        `Bare date+time "${bareDateTime}" must request creator-targeted command`,
      );
    }

    sentDms.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'ig_bot_clarify',
          time: Date.now(),
          messaging: [
            {
              sender: { id: senderClarify },
              recipient: { id: 'ig_bot_clarify' },
              timestamp: Date.now(),
              message: { mid: 'mid_clarify_targeted_3', text: 'update @bob 2030-01-12' },
            },
          ],
        },
      ],
    });
    assert.strictEqual(
      (await Repository.getSavedItemById(aliceReel.id))?.next_reminder_at,
      aliceOrigTarget,
      'Explicit targeted update must NOT mutate @alice reel',
    );
    assert.ok(
      (await Repository.getSavedItemById(bobReel.id))?.next_reminder_at?.startsWith('2030-01-12'),
      'Explicit targeted command must update @bob reel to 2030-01-12',
    );

    // 9. Phase 4A: Deferred calendar provisioning recovers calendar link on retry without emitting opt-in template
    const senderOptIn = 'sender_optin_replay';
    await Repository.upsertSavedReel({
      instagram_media_id: 'dm_optin_replay_1',
      reel_url: 'https://www.instagram.com/reel/OptInReplay1/',
      shortcode: 'OptInReplay1',
      creator_id: creator.id,
      instagram_sender_id: senderOptIn,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      reminder_interval_seconds: 7200,
    });
    const origReplaceTok = Repository.replaceCalendarExportToken;
    let failReplaceOnce = true;
    Repository.replaceCalendarExportToken = async (input, revokeExisting) => {
      if (failReplaceOnce) {
        failReplaceOnce = false;
        throw new Error('transient provisioning failure');
      }
      return origReplaceTok.call(Repository, input, revokeExisting);
    };
    const origSendWithResult = bot.sendDirectMessageWithResult.bind(bot);
    const optInPayloads: any[] = [];
    const recoveredReplyTexts: string[] = [];
    (bot as any).sendDirectMessageWithResult = async (
      recipientId: string,
      msgText: string,
      opts?: any,
    ) => {
      if (opts?.attachment?.payload?.template_type === 'notification_messages') {
        optInPayloads.push({ recipientId, opts });
        return { delivered: true, ambiguous: false, retryable: false };
      }
      const res = await origSendWithResult(recipientId, msgText, opts);
      if (res.delivered && recipientId === senderOptIn && msgText) {
        recoveredReplyTexts.push(msgText);
      }
      return res;
    };
    try {
      await assert.rejects(() =>
        (bot as any).dispatchWebhookMessage(
          senderOptIn,
          'mid_optin_replay_1',
          'remind in 5 days',
          undefined,
          'test',
          0,
          undefined,
          {},
          { persistInInboxMode: true },
        ),
      );
      assert.strictEqual(
        optInPayloads.length,
        0,
        'Opt-in template must never fire on >24h provisioning failure',
      );
      recoveredReplyTexts.length = 0;
      await (bot as any).dispatchWebhookMessage(
        senderOptIn,
        'mid_optin_replay_1',
        'remind in 5 days',
        undefined,
        'test',
        0,
        undefined,
        {},
        { persistInInboxMode: true },
      );
      assert.strictEqual(
        optInPayloads.length,
        0,
        'Deprecated notification_messages opt-in prompt must not fire on retry either',
      );
      assert.ok(
        recoveredReplyTexts.some((txt) =>
          /https?:\/\/\S+\/calendar\/reminder\/[A-Za-z0-9_-]{32,}/.test(txt),
        ),
        'Retry after transient provisioning failure must deliver calendar export URL with token',
      );
    } finally {
      Repository.replaceCalendarExportToken = origReplaceTok;
      (bot as any).sendDirectMessageWithResult = origSendWithResult;
    }

    // 10. Phase 4D: Recurring reminder advancement preserves export link; user reschedule/cancel revokes it
    const senderRec = 'sender_recurring_cal';
    const dueRec = new Date(Date.now() - 60_000);
    const recReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_rec_cal_1',
      reel_url: 'https://www.instagram.com/reel/RecCal1/',
      shortcode: 'RecCal1',
      creator_id: creator.id,
      instagram_sender_id: senderRec,
      watch_status: 'watch_later',
      next_reminder_at: dueRec.toISOString(),
      reminder_interval_seconds: 86400 * 3,
    });
    const recTok = await CalendarExportService.issueExportForReminder({
      savedReelId: recReel.id,
      senderId: senderRec,
      targetDate: dueRec,
      timeZone: 'UTC',
    });
    await Repository.recordReminderSent(
      recReel.id,
      new Date(Date.now() + 86400 * 1000).toISOString(),
    );
    assert.strictEqual(
      (await CalendarExportService.resolveExport(recTok.token)).ok,
      true,
      'Recurring reminder advancement via recordReminderSent must preserve active export link',
    );
    // Unrelated metadata update advancing updated_at must NOT invalidate recurring export
    await Repository.upsertSavedReel({
      instagram_media_id: 'dm_rec_cal_1',
      reel_url: 'https://www.instagram.com/reel/RecCal1/',
      shortcode: 'RecCal1',
      creator_id: creator.id,
      instagram_sender_id: senderRec,
      caption: 'Updated caption metadata',
    });
    assert.strictEqual(
      (await CalendarExportService.resolveExport(recTok.token)).ok,
      true,
      'Metadata update must not affect recurring export validity',
    );
    // Explicit reschedule increments schedule_revision and immediately invalidates old export without timestamp delay
    await Repository.updateReminderSchedule(
      recReel.id,
      new Date(Date.now() + 7200 * 1000).toISOString(),
      7200,
    );
    assert.deepStrictEqual(await CalendarExportService.resolveExport(recTok.token), {
      ok: false,
      reason: 'revoked',
    });

    // Concurrent Repository.updateReminderSchedule mutations: only one wins and old token is revoked
    const concSender = 'sender_conc_sched_rev';
    const concOrig = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
    const concReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_conc_sched_rev_1',
      reel_url: 'https://www.instagram.com/reel/ConcSched1/',
      shortcode: 'ConcSched1',
      creator_id: creator.id,
      instagram_sender_id: concSender,
      watch_status: 'watch_later',
      next_reminder_at: concOrig,
      reminder_interval_seconds: 3 * 86400,
    });
    const concTok = await CalendarExportService.issueExportForReminder({
      savedReelId: concReel.id,
      senderId: concSender,
      targetDate: new Date(concOrig),
      timeZone: 'UTC',
    });
    const [u1, u2] = await Promise.all([
      Repository.updateReminderSchedule(
        concReel.id,
        new Date(Date.now() + 4 * 86400 * 1000).toISOString(),
        4 * 86400,
        { expectedNextReminderAt: concOrig },
      ),
      Repository.updateReminderSchedule(
        concReel.id,
        new Date(Date.now() + 5 * 86400 * 1000).toISOString(),
        5 * 86400,
        { expectedNextReminderAt: concOrig },
      ),
    ]);
    assert.strictEqual([u1, u2].filter(Boolean).length, 1);
    assert.deepStrictEqual(await CalendarExportService.resolveExport(concTok.token), {
      ok: false,
      reason: 'revoked',
    });

    // BIGINT precision test: 9007199254740993 !== 9007199254740992 must not collide
    const bigFuture = new Date(Date.now() + 6 * 86400 * 1000).toISOString();
    await Repository.updateReminderSchedule(concReel.id, bigFuture, 6 * 86400, {
      preserveScheduleRevision: true,
    });
    const bigTok = await CalendarExportService.issueExportForReminder({
      savedReelId: concReel.id,
      senderId: concSender,
      targetDate: new Date(bigFuture),
      timeZone: 'UTC',
    });
    const origGetById = Repository.getSavedItemById;
    const origGetTokByHash = Repository.getCalendarExportTokenByHash;
    let mockReelRev = '9007199254740993';
    const mockTokRev = '9007199254740992';
    Repository.getSavedItemById = async (id: string) => {
      const item = await origGetById.call(Repository, id);
      return item && id === concReel.id ? { ...item, schedule_revision: mockReelRev } : item;
    };
    Repository.getCalendarExportTokenByHash = async (hash: string) => {
      const tok = await origGetTokByHash.call(Repository, hash);
      return tok ? { ...tok, schedule_revision: mockTokRev } : tok;
    };
    try {
      assert.deepStrictEqual(await CalendarExportService.resolveExport(bigTok.token), {
        ok: false,
        reason: 'revoked',
      });
      mockReelRev = '9007199254740992';
      assert.strictEqual((await CalendarExportService.resolveExport(bigTok.token)).ok, true);
    } finally {
      Repository.getSavedItemById = origGetById;
      Repository.getCalendarExportTokenByHash = origGetTokByHash;
    }

    // Actual ReminderWorker execution path when recordReminderSent throws:
    // verifies ReminderWorker passes lastRemindedAt, preserveScheduleRevision, expectedWatchStatus, and expectedClaimToken.
    const dueFallback = new Date(Date.now() - 60_000);
    const fbReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_rec_fb_1',
      reel_url: 'https://www.instagram.com/reel/RecFb1/',
      shortcode: 'RecFb1',
      creator_id: creator.id,
      instagram_sender_id: senderRec,
      watch_status: 'watch_later',
      next_reminder_at: dueFallback.toISOString(),
      reminder_interval_seconds: 86400 * 3,
    });
    const fbTok = await CalendarExportService.issueExportForReminder({
      savedReelId: fbReel.id,
      senderId: senderRec,
      targetDate: dueFallback,
      timeZone: 'UTC',
    });

    const worker = new ReminderWorker();
    const origRecordReminderSent = Repository.recordReminderSent;
    const origWorkerSend = (worker as any).metaBot.sendDirectMessageWithResult;
    let onWorkerSendHook: (() => Promise<void>) | null = null;
    (worker as any).metaBot.sendDirectMessageWithResult = async () => {
      if (onWorkerSendHook) await onWorkerSendHook();
      return {
        delivered: true,
        errorCategory: 'none' as const,
        retryable: false,
        messageId: 'mid_worker_fb_1',
        graphApiVersion: 'v27.0',
      };
    };
    Repository.recordReminderSent = async () => {
      throw new Error('simulated recordReminderSent failure');
    };
    try {
      // 1) Normal worker fallback persistence on recordReminderSent failure
      await worker.checkDueReminders();
      const fbPersisted = await Repository.getSavedItemById(fbReel.id);
      assert.ok(
        fbPersisted?.last_reminded_at,
        'ReminderWorker fallback must persist last_reminded_at',
      );
      assert.strictEqual(
        String(fbPersisted?.schedule_revision ?? 1),
        String(fbReel.schedule_revision ?? 1),
        'ReminderWorker fallback must preserve schedule_revision',
      );
      assert.strictEqual(fbPersisted?.reminder_claim_token, null);
      assert.strictEqual(
        (await CalendarExportService.resolveExport(fbTok.token)).ok,
        true,
        'Calendar export must resolve after ReminderWorker fallback persistence',
      );

      // 2) Cancellation interleaved during worker delivery blocks fallback and revokes export
      const senderCancelFb = 'sender_rec_fb_cancel';
      const dueCancel = new Date(Date.now() - 30_000).toISOString();
      const cancelReel = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_rec_fb_cancel',
        reel_url: 'https://www.instagram.com/reel/RecFbCancel/',
        shortcode: 'RecFbCancel',
        creator_id: creator.id,
        instagram_sender_id: senderCancelFb,
        watch_status: 'watch_later',
        next_reminder_at: dueCancel,
        reminder_interval_seconds: 86400 * 3,
      });
      const cancelTok = await CalendarExportService.issueExportForReminder({
        savedReelId: cancelReel.id,
        senderId: senderCancelFb,
        targetDate: new Date(dueCancel),
        timeZone: 'UTC',
      });
      onWorkerSendHook = async () => {
        await Repository.cancelReminderForSender(senderCancelFb);
      };
      await worker.checkDueReminders();
      onWorkerSendHook = null;
      const afterCancelFb = await Repository.getSavedItemById(cancelReel.id);
      assert.strictEqual(afterCancelFb?.next_reminder_at, null);
      assert.strictEqual(afterCancelFb?.reminder_delivery_status, 'idle');
      assert.strictEqual(afterCancelFb?.last_reminded_at ?? null, null);
      assert.deepStrictEqual(await CalendarExportService.resolveExport(cancelTok.token), {
        ok: false,
        reason: 'revoked',
      });

      // 3) Explicit reschedule interleaved during worker delivery blocks fallback and revokes export
      const dueResched = new Date(Date.now() - 20_000).toISOString();
      const reschedReel = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_rec_fb_resched',
        reel_url: 'https://www.instagram.com/reel/RecFbResched/',
        shortcode: 'RecFbResched',
        creator_id: creator.id,
        instagram_sender_id: senderRec,
        watch_status: 'watch_later',
        next_reminder_at: dueResched,
        reminder_interval_seconds: 86400 * 3,
      });
      const reschedTok = await CalendarExportService.issueExportForReminder({
        savedReelId: reschedReel.id,
        senderId: senderRec,
        targetDate: new Date(dueResched),
        timeZone: 'UTC',
      });
      const newFutureIso = new Date(Date.now() + 5 * 86400 * 1000).toISOString();
      onWorkerSendHook = async () => {
        await Repository.updateReminderSchedule(reschedReel.id, newFutureIso, 5 * 86400);
      };
      await worker.checkDueReminders();
      onWorkerSendHook = null;
      const afterReschedFb = await Repository.getSavedItemById(reschedReel.id);
      assert.strictEqual(afterReschedFb?.next_reminder_at, newFutureIso);
      assert.strictEqual(afterReschedFb?.last_reminded_at ?? null, null);
      assert.deepStrictEqual(await CalendarExportService.resolveExport(reschedTok.token), {
        ok: false,
        reason: 'revoked',
      });

      // 4) Non-watch_later transition during delivery verifies ReminderWorker passes expectedWatchStatus: 'watch_later'
      // Note: every real Repository watch-status API (updateWatchStatus, markWatched, cancelReminderForSender)
      // also clears next_reminder_at and reminder_claim_token, so we capture the options passed by
      // ReminderWorker.checkDueReminders() to Repository.updateReminderSchedule while delegating to the real method.
      const dueWs = new Date(Date.now() - 10_000).toISOString();
      const wsReel = await Repository.upsertSavedReel({
        instagram_media_id: 'dm_rec_fb_ws',
        reel_url: 'https://www.instagram.com/reel/RecFbWs/',
        shortcode: 'RecFbWs',
        creator_id: creator.id,
        instagram_sender_id: 'sender_rec_fb_ws',
        watch_status: 'watch_later',
        next_reminder_at: dueWs,
        reminder_interval_seconds: 86400 * 3,
      });
      const wsTok = await CalendarExportService.issueExportForReminder({
        savedReelId: wsReel.id,
        senderId: 'sender_rec_fb_ws',
        targetDate: new Date(dueWs),
        timeZone: 'UTC',
      });
      const origUpdateSchedule = Repository.updateReminderSchedule;
      let observedFallbackOptions:
        Parameters<typeof Repository.updateReminderSchedule>[3] | undefined;
      let observedFallbackResult: boolean | undefined;
      Repository.updateReminderSchedule = async (id, nextAt, intervalSec, opts) => {
        if (id === wsReel.id) {
          observedFallbackOptions = opts;
        }
        const res = await origUpdateSchedule.call(Repository, id, nextAt, intervalSec, opts);
        if (id === wsReel.id) {
          observedFallbackResult = res;
        }
        return res;
      };
      try {
        onWorkerSendHook = async () => {
          await Repository.updateWatchStatus(wsReel.id, 'watched');
        };
        await worker.checkDueReminders();
        onWorkerSendHook = null;
      } finally {
        Repository.updateReminderSchedule = origUpdateSchedule;
      }
      assert.strictEqual(
        observedFallbackOptions?.expectedWatchStatus,
        'watch_later',
        'ReminderWorker fallback must supply expectedWatchStatus: watch_later',
      );
      assert.strictEqual(observedFallbackResult, false);
      const afterWsFb = await Repository.getSavedItemById(wsReel.id);
      assert.strictEqual(afterWsFb?.watch_status, 'watched');
      assert.strictEqual(afterWsFb?.last_reminded_at ?? null, null);
      assert.deepStrictEqual(await CalendarExportService.resolveExport(wsTok.token), {
        ok: false,
        reason: 'revoked',
      });
    } finally {
      Repository.recordReminderSent = origRecordReminderSent;
      (worker as any).metaBot.sendDirectMessageWithResult = origWorkerSend;
      worker.stop();
    }

    // 11. Phase 4E: Conditional revocation must not revoke a newer >24h token
    const senderCond = 'sender_cond_revoke';
    const shortTarget = new Date(Date.now() + 3600 * 1000);
    const longTarget = new Date(Date.now() + 5 * 86400 * 1000);
    const condReel = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_cond_rev_1',
      reel_url: 'https://www.instagram.com/reel/CondRev1/',
      shortcode: 'CondRev1',
      creator_id: creator.id,
      instagram_sender_id: senderCond,
      watch_status: 'watch_later',
      next_reminder_at: longTarget.toISOString(),
      reminder_interval_seconds: 5 * 86400,
    });
    const condTok = await CalendarExportService.issueExportForReminder({
      savedReelId: condReel.id,
      senderId: senderCond,
      targetDate: longTarget,
      timeZone: 'UTC',
    });
    const staleRevoked = await Repository.revokeCalendarExportTokensIfScheduleMatches(
      condReel.id,
      senderCond,
      shortTarget.toISOString(),
    );
    assert.strictEqual(staleRevoked, 0);
    assert.strictEqual((await CalendarExportService.resolveExport(condTok.token)).ok, true);
  } finally {
    bot.clearTimersForTesting();
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    await Repository.resetMemoryStoreForTests();
  }
});
