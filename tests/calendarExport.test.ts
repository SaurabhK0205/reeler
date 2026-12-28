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
} from '../src/services/calendarExportService.ts';
import { Repository } from '../src/db/repository.ts';
import { MetaInstagramBotService } from '../src/services/metaInstagramBotService.ts';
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
  await Repository.updateReminderSchedule(reelA.id, newTargetDate.toISOString(), 20 * 86400);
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

    // 3. Token revocation failure after successful insert must still return the newly created working token
    Repository.revokeCalendarExportTokensForReel = async () => {
      throw new Error('simulated revoke failure');
    };
    const newTarget = new Date(Date.now() + 10 * 86400 * 1000);
    await Repository.updateReminderSchedule(reel.id, newTarget.toISOString(), 10 * 86400);
    const issuedWithRevokeErr = await CalendarExportService.issueExportForReminder({
      savedReelId: reel.id,
      senderId,
      targetDate: newTarget,
      timeZone: 'UTC',
    });
    assert.strictEqual(
      (await CalendarExportService.resolveExport(issuedWithRevokeErr.token)).ok,
      true,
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
      sentDms[0].includes(
        'Calendar export links are only available for items shared directly in DMs',
      ),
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
