import assert from 'node:assert';
import { test } from 'node:test';
import {
  MetaInstagramBotService,
  isMetaMessagingWindowError,
} from '../src/services/metaInstagramBotService.ts';
import { Repository } from '../src/db/repository.ts';
import {
  parseTargetedWatchedCommand,
  parseCancelCommand,
  parseWatchedStopCommand,
  formatBotHelpMessage,
  parseQueueCommand,
  formatWatchLaterQueueMessage,
  isScheduleBeyond24Hours,
  format24HourWindowNotice,
} from '../src/utils/reelMessages.ts';
import { extractCreatorQueryWithFilter, extractCreatorQuery } from '../src/utils/creatorQuery.ts';
import { isSameInstant, parseDuration } from '../src/utils/duration.ts';

async function withIsolatedMemoryStore<T>(fn: () => Promise<T>): Promise<T> {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  Repository.resetMemoryStoreForTests();
  try {
    return await fn();
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    else delete process.env.SUPABASE_URL;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (prevAnon !== undefined) process.env.SUPABASE_ANON_KEY = prevAnon;
    else delete process.env.SUPABASE_ANON_KEY;
    Repository.resetMemoryStoreForTests();
  }
}

test('MetaInstagramBotService - splitMessageIntoChunks handles short and empty text', () => {
  const service = new MetaInstagramBotService();

  assert.deepStrictEqual(service.splitMessageIntoChunks('', 100), []);
  assert.deepStrictEqual(service.splitMessageIntoChunks('hello world', 100), ['hello world']);
});

test('MetaInstagramBotService - splitMessageIntoChunks splits multi-paragraph messages cleanly', () => {
  const service = new MetaInstagramBotService();
  const p1 = 'Paragraph 1: ' + 'A'.repeat(50);
  const p2 = 'Paragraph 2: ' + 'B'.repeat(50);
  const p3 = 'Paragraph 3: ' + 'C'.repeat(50);
  const text = `${p1}\n\n${p2}\n\n${p3}`;

  const chunks = service.splitMessageIntoChunks(text, 90);
  assert.ok(chunks.length >= 3, `Expected at least 3 chunks, got ${chunks.length}`);
  for (const c of chunks) {
    assert.ok(c.length <= 90, `Chunk exceeds maxLen: length ${c.length} > 90`);
    assert.ok(c.trim().length > 0, 'Chunk should not be empty or whitespace');
  }
});

test('MetaInstagramBotService - splitMessageIntoChunks handles huge single paragraph and leading whitespace', () => {
  const service = new MetaInstagramBotService();
  const hugePara = '   \n\n   ' + 'Word '.repeat(300);
  const trailingPara = 'Final short note';
  const text = `${hugePara}\n\n${trailingPara}`;

  const chunks = service.splitMessageIntoChunks(text, 200);
  assert.ok(chunks.length > 1);
  for (const c of chunks) {
    assert.ok(c.length <= 200, `Chunk length ${c.length} exceeds 200`);
    assert.ok(c.trim().length > 0, 'Chunk should not be empty');
  }
  assert.ok(chunks[chunks.length - 1].includes('Final short note'));
});

test('MetaInstagramBotService - splitMessageIntoChunks handles unbroken string without spaces or newlines', () => {
  const service = new MetaInstagramBotService();
  const unbroken = 'X'.repeat(500);

  const chunks = service.splitMessageIntoChunks(unbroken, 100);
  assert.strictEqual(chunks.length, 5);
  for (const c of chunks) {
    assert.strictEqual(c.length, 100);
  }
});

test('MetaInstagramBotService - splitMessageIntoChunks preserves UTF-16 surrogate pairs without splitting', () => {
  const service = new MetaInstagramBotService();

  function hasUnpairedSurrogates(str: string): boolean {
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF) {
        if (i + 1 >= str.length) return true;
        const next = str.charCodeAt(i + 1);
        if (next < 0xDC00 || next > 0xDFFF) return true;
        i++;
      } else if (code >= 0xDC00 && code <= 0xDFFF) {
        return true;
      }
    }
    return false;
  }

  // 1. Unbroken string where split boundary lands directly between high and low surrogate
  // '1234' is 4 chars. '🚀' is 2 chars (high + low surrogate).
  // With maxLen = 5, char 4 is high surrogate, char 5 is low surrogate.
  const strWithEmojiAtBoundary = '1234' + '🚀';
  const chunks1 = service.splitMessageIntoChunks(strWithEmojiAtBoundary, 5);
  assert.strictEqual(chunks1.length, 2);
  assert.strictEqual(chunks1[0], '1234');
  assert.strictEqual(chunks1[1], '🚀');
  assert.ok(!hasUnpairedSurrogates(chunks1[0]));
  assert.ok(!hasUnpairedSurrogates(chunks1[1]));

  // 2. Continuous 950-character block ending with multiple emoji surrogates
  const prefix = 'A'.repeat(949);
  const emoji = '🔥';
  const suffix = 'B'.repeat(20);
  const text = `${prefix}${emoji}${suffix}`;

  const chunks2 = service.splitMessageIntoChunks(text, 950);
  assert.ok(chunks2.length >= 2);
  for (const chunk of chunks2) {
    assert.ok(chunk.length <= 950, `Chunk length ${chunk.length} exceeds 950`);
    assert.ok(!hasUnpairedSurrogates(chunk), `Chunk contains orphaned surrogate: ${chunk.slice(-10)}`);
  }
  assert.strictEqual(chunks2[0], prefix);
  assert.ok(chunks2[1].startsWith(emoji));
});

test('extractCreatorQuery - extracts handles accurately including underscores and actions', async () => {
  const { extractCreatorQuery } = await import('../src/utils/creatorQuery.ts');

  assert.strictEqual(extractCreatorQuery('@_docthor_'), '_docthor_');
  assert.strictEqual(extractCreatorQuery('@stop.motion'), 'stop.motion');
  assert.strictEqual(extractCreatorQuery('reels by @_docthor_'), '_docthor_');
  assert.strictEqual(extractCreatorQuery('reels by @stop.motion'), 'stop.motion');
  assert.strictEqual(extractCreatorQuery('reels from _docthor_'), '_docthor_');
  assert.strictEqual(extractCreatorQuery('_docthor_'), '_docthor_');
  assert.strictEqual(extractCreatorQuery('hello'), null);
  assert.strictEqual(extractCreatorQuery('watched'), null);
  assert.strictEqual(extractCreatorQuery('unsub'), null);
  assert.strictEqual(extractCreatorQuery('unsubscribe'), null);
  assert.strictEqual(extractCreatorQuery('show all'), null);
  assert.strictEqual(extractCreatorQuery('find help'), null);
  assert.strictEqual(extractCreatorQuery('show 2h'), null);
  assert.strictEqual(extractCreatorQuery('@..'), null);
  assert.strictEqual(extractCreatorQuery('..'), null);
  assert.strictEqual(extractCreatorQuery('.'), null);
  assert.strictEqual(extractCreatorQuery('looking..game'), null);
});

test('reelMessages - parseWatchedStopCommand separates single vs bulk commands without capturing creator lookups or durations', async () => {
  const { parseWatchedStopCommand } = await import('../src/utils/reelMessages.ts');

  assert.deepStrictEqual(parseWatchedStopCommand('Watched'), { isCommand: true, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('watched!'), { isCommand: true, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('done with it'), { isCommand: true, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('stop'), { isCommand: true, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('stop reminder'), { isCommand: true, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('watch'), { isCommand: true, markAll: false });

  assert.deepStrictEqual(parseWatchedStopCommand('stop all'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('watched all'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('watched them all'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('mark all as watched'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('mark everything as watched'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('clear all'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('clear everything'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('stop reminders'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('cancel reminders'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('unsub'), { isCommand: true, markAll: true });
  assert.deepStrictEqual(parseWatchedStopCommand('unsubscribe'), { isCommand: true, markAll: true });

  // Single-reel completions mentioning "all" incidentally must NOT wipe the entire Watch Later queue
  assert.deepStrictEqual(parseWatchedStopCommand('Watched! Thanks for all the reminders'), { isCommand: true, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('done with it all'), { isCommand: true, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('all done'), { isCommand: true, markAll: false });

  // Creator-lookup handles must NOT be misclassified as watched/stop commands
  assert.deepStrictEqual(parseWatchedStopCommand('@stop.motion'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('stop.motion'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('reels by @done'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('show @done'), { isCommand: false, markAll: false });

  assert.deepStrictEqual(parseWatchedStopCommand('watch in 5m'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('remind me in 10 minutes'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('hello'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand(''), { isCommand: false, markAll: false });
});

test('reelMessages - clickable creator profile URL & Reel preview priority', async () => {
  const {
    extractPublicCreatorUsername,
    formatWatchLaterReminderMessage,
    formatCreatorSearchMessages,
    formatReminderSetMessage,
  } = await import('../src/utils/reelMessages.ts');

  assert.strictEqual(extractPublicCreatorUsername({ username: '@lookingforgame', display_name: 'Looking For Game' }), 'lookingforgame');
  assert.strictEqual(extractPublicCreatorUsername({ username: 'a', display_name: null }), 'a');
  assert.strictEqual(extractPublicCreatorUsername({ username: '_docthor_', display_name: null }), '_docthor_');
  assert.strictEqual(extractPublicCreatorUsername({ username: '.', display_name: null }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: '..', display_name: null }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: '@..', display_name: null }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: '@.', display_name: null }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: '.leading', display_name: null }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: 'trailing.', display_name: null }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: 'Instagram Creator', display_name: 'Instagram Creator' }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: 'instagram_creator', display_name: null }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: 'instagram_user', display_name: 'instagram_user' }), null);
  assert.strictEqual(extractPublicCreatorUsername({ username: 'Invalid Space', display_name: 'Invalid Space' }), null);

  const reminderText = formatWatchLaterReminderMessage({
    reel_url: 'https://www.instagram.com/reel/Dfi55BqRIxb/',
    caption: 'Five indie video games you need to play this week before GTA 6 including Casualties 🎮🔥',
    creator: {
      id: 'c1',
      instagram_user_id: 'ig1',
      username: 'lookingforgame',
      display_name: 'Looking For Game',
      created_at: '2026-11-10T00:00:00Z',
      updated_at: '2026-11-10T00:00:00Z',
    },
  });

  const reelUrlIndex = reminderText.indexOf('https://www.instagram.com/reel/Dfi55BqRIxb/');
  assert.ok(reelUrlIndex !== -1, 'Reminder must contain Reel URL');
  assert.ok(!reminderText.includes('https://www.instagram.com/lookingforgame/'), 'Reminder must not contain raw profile URL to avoid duplicate preview cards');
  assert.ok(reminderText.includes('Creator: @lookingforgame'), 'Reminder must contain clean Creator: @username for native tap support');
  assert.ok(reminderText.length <= 950, `Reminder length ${reminderText.length} exceeds safe DM limit`);

  const placeholderReminder = formatWatchLaterReminderMessage({
    reel_url: 'https://www.instagram.com/reel/Dfi55BqRIxb/',
    caption: null,
    creator: {
      id: 'c2',
      instagram_user_id: 'ig2',
      username: 'Instagram Creator',
      display_name: 'Instagram Creator',
      created_at: '2026-11-10T00:00:00Z',
      updated_at: '2026-11-10T00:00:00Z',
    },
  });
  assert.ok(!placeholderReminder.includes('instagram.com/Instagram'), 'Must never construct invalid profile URLs for placeholders');

  const setReply = formatReminderSetMessage(
    {
      caption: 'Sample caption',
      creator: {
        id: 'c1',
        instagram_user_id: 'ig1',
        username: 'lookingforgame',
        display_name: 'Looking For Game',
        created_at: '2026-11-10T00:00:00Z',
        updated_at: '2026-11-10T00:00:00Z',
      },
    },
    '30 seconds',
    'today at 10:10:55 AM'
  );
  assert.ok(setReply.includes('@lookingforgame'));
  assert.ok(!setReply.includes('https://www.instagram.com/lookingforgame/'), 'Reminder set DM must omit raw profile URL');

  const searchCopy = formatCreatorSearchMessages({
    username: 'lookingforgame',
    displayName: 'Looking For Game',
    totalCount: 8,
    limit: 5,
  });
  assert.ok(searchCopy.header.includes('Creator: @lookingforgame'));
  assert.ok(!searchCopy.header.includes('https://www.instagram.com/lookingforgame/'), 'Search header must omit raw profile URL');
  assert.ok(!searchCopy.footer.includes('https://www.instagram.com/lookingforgame/'), 'Search footer must omit raw profile URL');
  assert.ok(!searchCopy.notFound.includes('https://www.instagram.com/lookingforgame/'), 'Search notFound must omit raw profile URL');
});

test('reelMessages - confirmation messages never expose shortcodes & split UTF-16 surrogates safely', async () => {
  const { formatWatchedConfirmationMessage, formatHumanCaptionSnippet } = await import('../src/utils/reelMessages.ts');

  const emojiCaption = 'Top games '.padEnd(42, 'a') + ' 🎮🔥🕹️✨';
  const snippet = formatHumanCaptionSnippet(emojiCaption, 46);
  assert.ok(snippet);
  assert.ok(!/[\uD800-\uDBFF]$/.test(snippet.replace(/\.\.\.$/, '')), 'Must not truncate mid-surrogate pair');

  const reelMock = {
    id: 'r1',
    instagram_media_id: 'shortcode_Dfi55BqRIxb',
    shortcode: 'Dfi55BqRIxb',
    reel_url: 'https://www.instagram.com/reel/Dfi55BqRIxb/',
    creator_id: 'c1',
    caption: 'Five indie video games you need to play this week',
    taken_at: '2026-11-10T00:00:00Z',
    first_detected_at: '2026-11-10T00:00:00Z',
    save_order_rank: 1,
    watch_status: 'watched' as const,
    reminders_sent_count: 1,
    is_saved_on_instagram: true,
    is_unavailable: false,
    created_at: '2026-11-10T00:00:00Z',
    updated_at: '2026-11-10T00:00:00Z',
    creator: {
      id: 'c1',
      instagram_user_id: 'ig1',
      username: 'lookingforgame',
      created_at: '2026-11-10T00:00:00Z',
      updated_at: '2026-11-10T00:00:00Z',
    },
  };

  const singleWithRemaining = formatWatchedConfirmationMessage([reelMock], 2, false);
  assert.ok(!singleWithRemaining.includes('Dfi55BqRIxb'), 'Must never leak shortcode in watched confirmation');
  assert.ok(singleWithRemaining.includes('@lookingforgame'));
  assert.ok(singleWithRemaining.includes('2 other Watch Later reminders active'));
  assert.ok(singleWithRemaining.includes('stop all'));

  const singleWithDetailedRemaining = formatWatchedConfirmationMessage(
    [reelMock],
    1,
    false,
    [
      {
        ...reelMock,
        id: 'r_other',
        shortcode: 'OtherCode123',
        creator: {
          id: 'c_other',
          username: 'cool_creator',
          display_name: 'Cool Creator',
          created_at: '2026-11-10T00:00:00Z',
          updated_at: '2026-11-10T00:00:00Z',
        },
      },
    ]
  );
  assert.ok(singleWithDetailedRemaining.includes('1 other Watch Later reminder active: @cool_creator'));
  assert.ok(!singleWithDetailedRemaining.includes('OtherCode123'), 'Must not leak remaining shortcode');

  const unattributedNoCaption = formatWatchedConfirmationMessage(
    [
      {
        ...reelMock,
        shortcode: 'Da1iWbSMAOz',
        caption: null,
        creator: undefined,
      },
    ],
    0,
    false
  );
  assert.ok(!unattributedNoCaption.includes('Da1iWbSMAOz'), 'Fallback confirmation must not leak shortcode');
  assert.ok(unattributedNoCaption.includes('your saved reel'));

  const secondReelMock = {
    ...reelMock,
    id: 'r2',
    shortcode: 'SECONDREEL1',
  };
  const partialMarkAll = formatWatchedConfirmationMessage([reelMock, secondReelMock], 3, true);
  assert.ok(partialMarkAll.includes('Marked 2 pending reels as watched'));
  assert.ok(partialMarkAll.includes('3 other Watch Later reminders remain active'));
  assert.ok(!partialMarkAll.includes('Marked all'));

  const longDisplayCreator = {
    id: 'c_long',
    instagram_user_id: 'ig_long',
    username: 'Instagram Creator',
    display_name: 'Very Long Studio Collective '.repeat(6),
    created_at: '2026-11-10T00:00:00Z',
    updated_at: '2026-11-10T00:00:00Z',
  };
  const longDisplayConfirm = formatWatchedConfirmationMessage(
    [{ ...reelMock, creator: longDisplayCreator, caption: 'Long display name test' }],
    0,
    false
  );
  assert.ok(longDisplayConfirm.length <= 950, `Expected <= 950 chars, got ${longDisplayConfirm.length}`);
  assert.ok(!longDisplayConfirm.includes('Dfi55BqRIxb'));
});

test('Repository + MetaInstagramBotService - marks most recently reminded reel instead of older pending reel and avoids sender leakage', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const { Repository } = await import('../src/db/repository.ts');
    Repository.resetMemoryStoreForTests();

    const oldCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_old',
      username: 'oldercreator',
      display_name: 'Older Creator',
    });
    const newCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_lookingforgame',
      username: 'lookingforgame',
      display_name: 'Looking For Game',
    });
    const otherCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_other',
      username: 'someoneelse',
      display_name: 'Someone Else',
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_Da1iWbSMAOz',
      shortcode: 'Da1iWbSMAOz',
      reel_url: 'https://www.instagram.com/reel/Da1iWbSMAOz/',
      creator_id: oldCreator.id,
      caption: 'Old pending reel from yesterday',
      taken_at: '2026-11-09T10:00:00Z',
      first_detected_at: '2026-11-09T10:00:00Z',
      save_order_rank: 2,
      watch_status: 'watch_later',
      next_reminder_at: '2026-11-10T18:00:00Z',
      instagram_sender_id: 'sender_123',
    });

    // Wait briefly or record reminder later so Dfi55BqRIxb has strictly newer reminder/update timestamp
    await new Promise((r) => setTimeout(r, 15));

    const recentReel = await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_Dfi55BqRIxb',
      shortcode: 'Dfi55BqRIxb',
      reel_url: 'https://www.instagram.com/reel/Dfi55BqRIxb/',
      creator_id: newCreator.id,
      caption: 'Five indie video games you need to play this week',
      taken_at: '2026-11-10T10:00:00Z',
      first_detected_at: '2026-11-10T10:00:00Z',
      save_order_rank: 1,
      watch_status: 'watch_later',
      next_reminder_at: '2026-11-10T10:10:55Z',
      instagram_sender_id: 'sender_123',
    });
    assert.ok(recentReel);
    await Repository.recordReminderSent(recentReel.id, null);

    // Another user's active Watch Later reel must remain isolated
    await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_OTHER999999',
      shortcode: 'OTHER999999',
      reel_url: 'https://www.instagram.com/reel/OTHER999999/',
      creator_id: otherCreator.id,
      caption: 'Belongs to another sender',
      taken_at: '2026-11-10T10:05:00Z',
      first_detected_at: '2026-11-10T10:05:00Z',
      save_order_rank: 1,
      watch_status: 'watch_later',
      next_reminder_at: '2026-11-10T20:00:00Z',
      instagram_sender_id: 'sender_999',
    });

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    Object.defineProperty(bot, 'isConfigured', { get: () => true });
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    // 1. User replies "Watched" -> should mark ONLY Dfi55BqRIxb and mention remaining count (1)
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_123' },
              message: { text: 'Watched' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    const firstReply = sentMessages[0].text;
    assert.ok(firstReply.includes('@lookingforgame'), `Expected @lookingforgame in "${firstReply}"`);
    assert.ok(!firstReply.includes('Da1iWbSMAOz'), `Must not mention older shortcode Da1iWbSMAOz in "${firstReply}"`);
    assert.ok(!firstReply.includes('Dfi55BqRIxb'), `Must not leak shortcode Dfi55BqRIxb in "${firstReply}"`);
    assert.ok(firstReply.includes('1 other Watch Later reminder active'), `Expected remaining hint in "${firstReply}"`);

    // 2. User replies "stop all" -> marks the remaining older reel without touching sender_999
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_123' },
              message: { text: 'stop all' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 2);
    const secondReply = sentMessages[1].text;
    assert.ok(secondReply.includes('@oldercreator'));
    assert.ok(!secondReply.includes('Da1iWbSMAOz'));

    // 3. Another reply "Watched" from sender_123 when queue is empty must NOT touch sender_999
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_123' },
              message: { text: 'Watched' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 3);
    assert.ok(sentMessages[2].text.includes('No pending reels right now'));

    const otherCheck = await Repository.markWatchedForInstagramSender('sender_999');
    assert.strictEqual(otherCheck.updatedReels.length, 1);
    assert.strictEqual(otherCheck.updatedReels[0].shortcode, 'OTHER999999');

    // 4. Custom duration DM reply targets newly awaiting reel & includes clickable profile link cleanly
    await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_Dfi55BqRIxb',
      shortcode: 'Dfi55BqRIxb',
      reel_url: 'https://www.instagram.com/reel/Dfi55BqRIxb/',
      creator_id: newCreator.id,
      caption: 'Five indie video games you need to play this week',
      taken_at: '2026-11-10T10:15:00Z',
      first_detected_at: '2026-11-10T10:15:00Z',
      save_order_rank: 1,
      watch_status: 'watch_later',
      awaiting_reminder_choice_until: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      instagram_sender_id: 'sender_123',
    });

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_123' },
              message: { text: '5m' },
            },
          ],
        },
      ],
    });
    assert.strictEqual(sentMessages.length, 4);
    assert.ok(sentMessages[3].text.includes('@lookingforgame'));
    assert.ok(!sentMessages[3].text.includes('https://www.instagram.com/lookingforgame/'));

    // 5. Creator query DM includes clean native @handle
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_123' },
              message: { text: '@lookingforgame' },
            },
          ],
        },
      ],
    });
    assert.ok(sentMessages.length >= 6);
    assert.ok(sentMessages[4].text.includes('Creator: @lookingforgame'));
    assert.ok(!sentMessages[4].text.includes('https://www.instagram.com/lookingforgame/'));
    assert.strictEqual(sentMessages[5].text, 'https://www.instagram.com/reel/Dfi55BqRIxb/');

    Repository.resetMemoryStoreForTests();
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('Repository.getLastReelForInstagramSender - ignores non-watch_later archive rows & respects sender isolation', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const { Repository } = await import('../src/db/repository.ts');
    Repository.resetMemoryStoreForTests();

    const c = await Repository.upsertCreator({
      instagram_user_id: 'creator_iso',
      username: 'iso_creator',
      display_name: 'Iso Creator',
    });

    // Newer archived/unwatched and watched rows must NOT shadow an active watch_later reel
    await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_UNWATCHED1',
      shortcode: 'UNWATCHED1',
      reel_url: 'https://www.instagram.com/reel/UNWATCHED1/',
      creator_id: c.id,
      caption: 'Unwatched archive item',
      taken_at: '2026-11-10T11:00:00Z',
      first_detected_at: '2026-11-10T11:00:00Z',
      save_order_rank: 1,
      watch_status: 'unwatched',
      instagram_sender_id: 'sender_alpha',
    });

    const olderWatchLater = await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_WLOLDER1',
      shortcode: 'WLOLDER1',
      reel_url: 'https://www.instagram.com/reel/WLOLDER1/',
      creator_id: c.id,
      caption: 'Older active queue item',
      taken_at: '2026-11-10T09:00:00Z',
      first_detected_at: '2026-11-10T09:00:00Z',
      save_order_rank: 2,
      watch_status: 'watch_later',
      instagram_sender_id: 'sender_alpha',
    });

    await new Promise((r) => setTimeout(r, 15));

    const newerWatchLater = await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_WLNEWER1',
      shortcode: 'WLNEWER1',
      reel_url: 'https://www.instagram.com/reel/WLNEWER1/',
      creator_id: c.id,
      caption: 'Newer active queue item',
      taken_at: '2026-11-10T10:00:00Z',
      first_detected_at: '2026-11-10T10:00:00Z',
      save_order_rank: 1,
      watch_status: 'watch_later',
      instagram_sender_id: 'sender_alpha',
    });
    assert.ok(olderWatchLater && newerWatchLater);
    await Repository.recordReminderSent(olderWatchLater.id, null);

    // Most recently reminded reel (olderWatchLater) wins over earlier saved newerWatchLater
    const lastForAlpha = await Repository.getLastReelForInstagramSender('sender_alpha');
    assert.strictEqual(lastForAlpha?.shortcode, 'WLOLDER1');

    // Empty senderId must NEVER touch sender_alpha's attributed rows or unattributed rows without explicit opt-in
    const emptySenderResult = await Repository.getLastReelForInstagramSender('');
    assert.strictEqual(emptySenderResult, null);

    // Unattributed watch_later reel must NOT be accessible or modifiable by external webhook senders
    await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_WLUNATTR',
      shortcode: 'WLUNATTR',
      reel_url: 'https://www.instagram.com/reel/WLUNATTR/',
      creator_id: c.id,
      caption: 'Unattributed admin watch later',
      taken_at: '2026-11-10T12:00:00Z',
      first_detected_at: '2026-11-10T12:00:00Z',
      save_order_rank: 1,
      watch_status: 'watch_later',
      instagram_sender_id: null,
    });

    assert.strictEqual(await Repository.getLastReelForInstagramSender('external_sender_without_queue'), null);
    const blockedMark = await Repository.markWatchedForInstagramSender('external_sender_without_queue', { markAll: true });
    assert.strictEqual(blockedMark.updatedReels.length, 0);

    // Webhook duration or "stop all" from a user with no queue must NOT reschedule or disclose unattributed admin reels
    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    Object.defineProperty(bot, 'isConfigured', { get: () => true });
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'external_sender_without_queue' }, message: { text: 'stop all' } },
            { sender: { id: 'external_sender_without_queue' }, message: { text: '5m' } },
          ],
        },
      ],
    });
    assert.ok(!sentMessages.some((m) => m.text.includes('Unattributed admin watch later')));
    assert.ok(!sentMessages.some((m) => m.text.includes('@iso_creator')));

    // Explicit opt-in (used by ReminderWorker.handleAdminMessage) still finds and marks unattributed admin reels
    const unattrResult = await Repository.getLastReelForInstagramSender('', { includeUnattributedFallback: true });
    assert.strictEqual(unattrResult?.shortcode, 'WLUNATTR');
    const adminMarked = await Repository.markWatchedForInstagramSender('', {
      markAll: true,
      includeUnattributedFallback: true,
    });
    assert.strictEqual(adminMarked.updatedReels.length, 1);
    assert.strictEqual(adminMarked.updatedReels[0].shortcode, 'WLUNATTR');

    // sender_alpha's attributed reels remain completely untouched
    const alphaStillActive = await Repository.getLastReelForInstagramSender('sender_alpha');
    assert.strictEqual(alphaStillActive?.shortcode, 'WLOLDER1');

    Repository.resetMemoryStoreForTests();
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('MetaInstagramBotService.handleWebhookPayload - displayName-only metadata stores Instagram Creator placeholder and omits profile URL', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalFetch = globalThis.fetch;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const { Repository } = await import('../src/db/repository.ts');
    Repository.resetMemoryStoreForTests();

    globalThis.fetch = async () =>
      new Response(
        `<html><head>
          <meta property="og:url" content="https://www.instagram.com/reel/DNoUser1234/" />
          <meta property="og:title" content="Creative Studio on Instagram" />
          <meta property="og:description" content="120 likes: &quot;Short demo clip&quot;." />
        </head></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      );

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    Object.defineProperty(bot, 'isConfigured', { get: () => true });
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_meta_only' },
              message: { text: 'https://www.instagram.com/reel/DNoUser1234/ 10m' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    const reply = sentMessages[0].text;
    assert.ok(reply.includes('Creator: Creative Studio'), `Expected clean display name in "${reply}"`);
    assert.ok(!reply.includes('instagram.com/Creative'), `Must never emit invalid profile URL for displayName in "${reply}"`);
    assert.ok(!reply.includes('👤 Profile:'), `Must omit profile line when no public username exists in "${reply}"`);

    const stored = await Repository.getReels({ page: 1, limit: 10 });
    assert.strictEqual(stored.reels.length, 1);
    assert.strictEqual(stored.reels[0].creator?.username, 'Instagram Creator');
    assert.strictEqual(stored.reels[0].creator?.display_name, 'Creative Studio');
    assert.strictEqual(stored.reels[0].creator?.instagram_user_id, 'creator_unattributed_DNoUser1234');

    // A second handle-less reel (e.g. non-ASCII display name) must NOT collide or overwrite Creative Studio
    globalThis.fetch = async () =>
      new Response(
        `<html><head>
          <meta property="og:url" content="https://www.instagram.com/reel/DNonAscii123/" />
          <meta property="og:title" content="ज़रणेश on Instagram" />
          <meta property="og:description" content="50 likes: &quot;Second clip&quot;." />
        </head></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      );

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_meta_only' },
              message: { text: 'https://www.instagram.com/reel/DNonAscii123/ 15m' },
            },
          ],
        },
      ],
    });

    const bothStored = await Repository.getReels({ page: 1, limit: 10 });
    assert.strictEqual(bothStored.reels.length, 2);
    const firstReel = bothStored.reels.find((r) => r.shortcode === 'DNoUser1234');
    const secondReel = bothStored.reels.find((r) => r.shortcode === 'DNonAscii123');
    assert.strictEqual(firstReel?.creator?.display_name, 'Creative Studio');
    assert.strictEqual(secondReel?.creator?.display_name, 'ज़रणेश');
    assert.notStrictEqual(firstReel?.creator_id, secondReel?.creator_id);

    Repository.resetMemoryStoreForTests();
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('extractCreatorQueryWithFilter & parseWatchedStopCommand isolate reels vs posts queries', async () => {
  const { extractCreatorQueryWithFilter } = await import('../src/utils/creatorQuery.ts');
  const { parseWatchedStopCommand } = await import('../src/utils/reelMessages.ts');

  assert.deepStrictEqual(extractCreatorQueryWithFilter('the_political_compass'), {
    username: 'the_political_compass',
    mediaFilter: 'all',
  });
  assert.deepStrictEqual(extractCreatorQueryWithFilter('@the_political_compass'), {
    username: 'the_political_compass',
    mediaFilter: 'all',
  });
  assert.deepStrictEqual(extractCreatorQueryWithFilter('reels by @the_political_compass'), {
    username: 'the_political_compass',
    mediaFilter: 'reel',
  });
  assert.deepStrictEqual(extractCreatorQueryWithFilter('posts by @the_political_compass'), {
    username: 'the_political_compass',
    mediaFilter: 'post',
  });
  assert.deepStrictEqual(extractCreatorQueryWithFilter('the_political_compass posts'), {
    username: 'the_political_compass',
    mediaFilter: 'post',
  });
  assert.deepStrictEqual(extractCreatorQueryWithFilter('the_political_compass reels'), {
    username: 'the_political_compass',
    mediaFilter: 'reel',
  });
  assert.deepStrictEqual(extractCreatorQueryWithFilter('show posts from the_political_compass'), {
    username: 'the_political_compass',
    mediaFilter: 'post',
  });

  // Ensure post queries for handle "done" route to creator search rather than watch-stop
  assert.deepStrictEqual(parseWatchedStopCommand('posts by @done'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('done posts'), { isCommand: false, markAll: false });
});

test('MetaInstagramBotService isolates /p/ posts vs /reel/ reels across save, reminder, watched, and creator search', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const originalFetch = globalThis.fetch;
  try {
    const { Repository } = await import('../src/db/repository.ts');
    const { ReminderWorker } = await import('../src/services/reminderWorker.ts');
    Repository.resetMemoryStoreForTests();

    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes('/p/DS1goOmjhUi/')) {
        return new Response(
          `<html><head>
            <meta property="og:url" content="https://www.instagram.com/the_political_compass/p/DS1goOmjhUi/" />
            <meta property="og:title" content="The Political Compass (@the_political_compass) on Instagram" />
            <meta property="og:description" content="120 likes: &quot;Quadrant meme post&quot;." />
          </head></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (target.includes('/reel/DT_x3F4Dj3-/')) {
        return new Response(
          `<html><head>
            <meta property="og:url" content="https://www.instagram.com/the_political_compass/reel/DT_x3F4Dj3-/" />
            <meta property="og:title" content="The Political Compass (@the_political_compass) on Instagram" />
            <meta property="og:description" content="340 likes: &quot;Compass video reel&quot;." />
          </head></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    Object.defineProperty(bot, 'isConfigured', { get: () => true });
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    // 1. Share a /p/ post and reply "5m" to set a reminder
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: 'https://www.instagram.com/p/DS1goOmjhUi/' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🖼️ Added post to your Watch Later!'), `Got: ${sentMessages[0].text}`);

    const savedAfterPost = await Repository.getReels({ limit: 10 });
    assert.strictEqual(savedAfterPost.reels.length, 1);
    assert.strictEqual(savedAfterPost.reels[0].media_type, 'post');
    assert.strictEqual(savedAfterPost.reels[0].reel_url, 'https://www.instagram.com/p/DS1goOmjhUi/');

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: '5m' },
            },
          ],
        },
      ],
    });
    assert.strictEqual(sentMessages.length, 2);
    assert.ok(sentMessages[1].text.includes('⏰ Reminder set for @the_political_compass:'), `Got: ${sentMessages[1].text}`);

    // 2. Make the reminder due and run ReminderWorker.checkDueReminders()
    const currentPost = (await Repository.getReels({ limit: 10 })).reels[0];
    await Repository.upsertSavedReel({
      ...currentPost,
      next_reminder_at: new Date(Date.now() - 1000).toISOString(),
    });
    const worker = new ReminderWorker();
    (worker as any).metaBot = bot;
    await worker.checkDueReminders();

    assert.strictEqual(sentMessages.length, 3);
    const reminderText = sentMessages[2].text;
    assert.ok(reminderText.includes('Creator: @the_political_compass'), `Got: ${reminderText}`);
    assert.ok(reminderText.includes('👉 View Post: https://www.instagram.com/p/DS1goOmjhUi/'), `Got: ${reminderText}`);
    assert.ok(!reminderText.includes('/reel/DS1goOmjhUi/'), `Must never rewrite /p/ to /reel/: ${reminderText}`);
    assert.ok(!reminderText.includes('https://www.instagram.com/the_political_compass/'), 'Must not include raw profile URL');

    // 3. Mark watched and verify post-specific confirmation wording
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: 'watched' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 4);
    assert.ok(sentMessages[3].text.includes("@the_political_compass's post"), `Got: ${sentMessages[3].text}`);

    // 4. Also save a /reel/ from the same creator so creator library has both Reels and Posts
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: 'https://www.instagram.com/reel/DT_x3F4Dj3-/ 2h' },
            },
          ],
        },
      ],
    });

    // 5. Query bare username "the_political_compass" -> split Saved Library into Latest Reels & Latest Posts
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: 'the_political_compass' },
            },
          ],
        },
      ],
    });

    const combinedMixedReply = sentMessages.map((m) => m.text).join('\n---\n');
    assert.ok(combinedMixedReply.includes('📂 Saved Library'), `Expected split library header: ${combinedMixedReply}`);
    assert.ok(combinedMixedReply.includes('1 reel · 1 post'), `Expected split breakdown: ${combinedMixedReply}`);
    assert.ok(combinedMixedReply.includes('🎬 Saved Reel (1):'), `Expected Reels section: ${combinedMixedReply}`);
    assert.ok(combinedMixedReply.includes('🖼️ Saved Post (1):'), `Expected Posts section: ${combinedMixedReply}`);
    assert.ok(combinedMixedReply.includes('https://www.instagram.com/reel/DT_x3F4Dj3-/'));
    assert.ok(combinedMixedReply.includes('https://www.instagram.com/p/DS1goOmjhUi/'));
    assert.ok(!combinedMixedReply.includes('/reel/DS1goOmjhUi/'));

    // 6. Query "posts by @the_political_compass" -> returns ONLY Posts
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: 'posts by @the_political_compass' },
            },
          ],
        },
      ],
    });
    const postsOnlyReply = sentMessages.map((m) => m.text).join('\n---\n');
    assert.ok(postsOnlyReply.includes('🖼️ Saved Posts'), `Got: ${postsOnlyReply}`);
    assert.ok(postsOnlyReply.includes('https://www.instagram.com/p/DS1goOmjhUi/'));
    assert.ok(!postsOnlyReply.includes('DT_x3F4Dj3-'));

    // 7. Query "reels by @the_political_compass" -> returns ONLY Reels
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: 'reels by @the_political_compass' },
            },
          ],
        },
      ],
    });
    const reelsOnlyReply = sentMessages.map((m) => m.text).join('\n---\n');
    assert.ok(reelsOnlyReply.includes('🎬 Saved Reels'), `Got: ${reelsOnlyReply}`);
    assert.ok(reelsOnlyReply.includes('https://www.instagram.com/reel/DT_x3F4Dj3-/'));
    assert.ok(!reelsOnlyReply.includes('DS1goOmjhUi'));

    // 8. Cross-type 0-match hint when a creator has only reels and user asks for posts
    const reelOnlyCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_reel_only',
      username: 'reel_only_creator',
      display_name: 'Reel Only',
    });
    await Repository.upsertSavedReel({
      creator_id: reelOnlyCreator.id,
      shortcode: 'DReelOnly01',
      reel_url: 'https://www.instagram.com/reel/DReelOnly01/',
      instagram_sender_id: 'sender_media_isolation',
      media_type: 'reel',
      caption: 'Only a reel',
      thumbnail_url: null,
      saved_at: new Date().toISOString(),
    });

    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_media_isolation' },
              message: { text: 'posts by @reel_only_creator' },
            },
          ],
        },
      ],
    });
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('No saved posts found for Creator: @reel_only_creator'));
    assert.ok(sentMessages[0].text.includes('They do have 1 saved reel. Reply "reels by @reel_only_creator"'));

    Repository.resetMemoryStoreForTests();
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('MetaInstagramBotService preserves recovered post classification on inconclusive legacy /reel/ resends while allowing conclusive updates', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const originalFetch = globalThis.fetch;
  try {
    const { Repository } = await import('../src/db/repository.ts');
    Repository.resetMemoryStoreForTests();

    const creator = await Repository.upsertCreator({
      instagram_user_id: 'export_creator_compass',
      username: 'the_political_compass',
      display_name: 'The Political Compass',
    });

    // Recovered legacy post already repaired to media_type='post' & /p/ URL
    await Repository.upsertSavedReel({
      instagram_media_id: 'export_DS1goOmjhUi',
      shortcode: 'DS1goOmjhUi',
      reel_url: 'https://www.instagram.com/p/DS1goOmjhUi/',
      media_type: 'post',
      creator_id: creator.id,
      caption: 'Preserved quadrant post',
      thumbnail_url: 'https://scontent.cdninstagram.com/v/t51.2885-15/saved-post.jpg',
      taken_at: '2026-11-10T09:00:00Z',
      first_detected_at: '2026-11-10T09:00:00Z',
      save_order_rank: 1,
    });

    // Existing row whose metadata will conclusively classify it as CLIPS/reel
    await Repository.upsertSavedReel({
      instagram_media_id: 'export_DUpgradeReel',
      shortcode: 'DUpgradeReel',
      reel_url: 'https://www.instagram.com/p/DUpgradeReel/',
      media_type: 'post',
      creator_id: creator.id,
      caption: 'Upgraded clip item',
      taken_at: '2026-11-10T08:00:00Z',
      first_detected_at: '2026-11-10T08:00:00Z',
      save_order_rank: 2,
    });

    // Legacy misclassified row whose metadata conclusively identifies it as a /p/ post (and omits @handle)
    await Repository.upsertSavedReel({
      instagram_media_id: 'export_DRetroPost',
      shortcode: 'DRetroPost',
      reel_url: 'https://www.instagram.com/reel/DRetroPost/',
      media_type: 'reel',
      creator_id: creator.id,
      caption: 'Legacy misclassified post',
      taken_at: '2026-11-10T07:00:00Z',
      first_detected_at: '2026-11-10T07:00:00Z',
      save_order_rank: 3,
    });

    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes('DUpgradeReel')) {
        return new Response(
          `<html><head>
            <meta property="og:url" content="https://www.instagram.com/the_political_compass/reel/DUpgradeReel/" />
            <meta property="og:title" content="The Political Compass (@the_political_compass) on Instagram" />
            <meta property="og:description" content="50 likes: &quot;Upgraded clip item&quot;." />
          </head></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (target.includes('DRetroPost')) {
        return new Response(
          `<html><head>
            <meta property="og:url" content="https://www.instagram.com/the_political_compass/p/DRetroPost/" />
            <meta property="og:title" content="The Political Compass on Instagram: &quot;Retro post&quot;" />
          </head></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      // Inconclusive / empty response simulating rate-limited or login-walled Instagram fetch
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    // 1. Resend legacy /reel/ URL for DS1goOmjhUi when metadata is unavailable
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_preserve' },
              message: { text: 'https://www.instagram.com/reel/DS1goOmjhUi/ 30m' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🖼️ Added post to your Watch Later!'), `Got: ${sentMessages[0].text}`);
    assert.ok(sentMessages[0].text.includes('Creator: @the_political_compass'), `Got: ${sentMessages[0].text}`);

    const preserved = await Repository.getSavedItemByShortcode('DS1goOmjhUi', 'sender_preserve');
    assert.ok(preserved);
    assert.strictEqual(preserved.media_type, 'post');
    assert.strictEqual(preserved.reel_url, 'https://www.instagram.com/p/DS1goOmjhUi/');
    assert.strictEqual(preserved.instagram_media_id, 'dm_sender_preserve_DS1goOmjhUi');
    assert.strictEqual(preserved.caption, 'Preserved quadrant post');

    // Original unattributed archive row must remain completely intact
    const originalArchivePost = await Repository.getSavedItemByShortcode('DS1goOmjhUi', null);
    assert.ok(originalArchivePost);
    assert.strictEqual(originalArchivePost.instagram_media_id, 'export_DS1goOmjhUi');
    assert.strictEqual(originalArchivePost.taken_at, '2026-11-10T09:00:00Z');
    assert.strictEqual(originalArchivePost.first_detected_at, '2026-11-10T09:00:00Z');

    const postFiltered = await Repository.getReels({ mediaType: 'post', limit: 10 });
    assert.strictEqual(postFiltered.reels.some((r) => r.shortcode === 'DS1goOmjhUi'), true);

    // 2. Resend /reel/ URL for DUpgradeReel when metadata conclusively identifies CLIPS
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_preserve' },
              message: { text: 'https://www.instagram.com/reel/DUpgradeReel/ 30m' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 2);
    assert.ok(sentMessages[1].text.includes('🎬 Added to your Watch Later!'), `Got: ${sentMessages[1].text}`);

    const upgraded = await Repository.getSavedItemByShortcode('DUpgradeReel', 'sender_preserve');
    assert.ok(upgraded);
    assert.strictEqual(upgraded.media_type, 'reel');
    assert.strictEqual(upgraded.reel_url, 'https://www.instagram.com/reel/DUpgradeReel/');

    // 3. Resend legacy /reel/ URL for DRetroPost when metadata conclusively resolves /p/ without @handle
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_preserve' },
              message: { text: 'https://www.instagram.com/reel/DRetroPost/ 30m' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 3);
    assert.ok(sentMessages[2].text.includes('🖼️ Added post to your Watch Later!'), `Got: ${sentMessages[2].text}`);
    assert.ok(sentMessages[2].text.includes('Creator: @the_political_compass'), `Got: ${sentMessages[2].text}`);

    const retroFixed = await Repository.getSavedItemByShortcode('DRetroPost', 'sender_preserve');
    assert.ok(retroFixed);
    assert.strictEqual(retroFixed.media_type, 'post');
    assert.strictEqual(retroFixed.reel_url, 'https://www.instagram.com/p/DRetroPost/');
    assert.strictEqual(retroFixed.creator?.username, 'the_political_compass');

    // 4. New unknown /reel/ link with unavailable metadata still defaults to reel
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_preserve' },
              message: { text: 'https://www.instagram.com/reel/DBrandNewReel/ 30m' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 4);
    assert.ok(sentMessages[3].text.includes('🎬 Added to your Watch Later!'), `Got: ${sentMessages[3].text}`);
    const freshReel = await Repository.getSavedItemByShortcode('DBrandNewReel', 'sender_preserve');
    assert.ok(freshReel);
    assert.strictEqual(freshReel.media_type, 'reel');
    assert.strictEqual(freshReel.reel_url, 'https://www.instagram.com/reel/DBrandNewReel/');

    Repository.resetMemoryStoreForTests();
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('Repository.getSavedItemByShortcode throws on Supabase query errors so MetaInstagramBotService fails closed per-event while continuing batch processing', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevAnonKey = process.env.SUPABASE_ANON_KEY;
  const originalFetch = globalThis.fetch;

  const { resetSupabaseClientForTests } = await import('../src/db/client.ts');
  const { Repository } = await import('../src/db/repository.ts');

  try {
    resetSupabaseClientForTests();
    process.env.SUPABASE_URL = 'https://mock-reeler-test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
    delete process.env.SUPABASE_ANON_KEY;

    const failedShortcodes = new Set(['DS1goOmjhUi', 'DFailChange1']);
    const savedWrites: string[] = [];
    let mode: 'error' | 'empty' = 'error';

    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith('https://mock-reeler-test.supabase.co/rest/v1/')) {
        const method = (init?.method || 'GET').toUpperCase();
        const bodyText = typeof init?.body === 'string' ? init.body : '';

        if (method === 'GET' && target.includes('/saved_reels?')) {
          if (mode === 'error') {
            for (const failCode of failedShortcodes) {
              if (target.includes(failCode)) {
                return new Response(
                  JSON.stringify({ code: 'XX000', message: 'connection terminated unexpectedly' }),
                  { status: 500, headers: { 'Content-Type': 'application/json' } }
                );
              }
            }
          }
          return new Response(JSON.stringify(null), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (target.includes('/creators')) {
          if (method === 'POST') {
            return new Response(
              JSON.stringify({
                id: 'creator_mock_1',
                instagram_user_id: 'creator_unattributed',
                username: 'Instagram Creator',
                display_name: 'Instagram Creator',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (method !== 'GET' && target.includes('/saved_reels')) {
          savedWrites.push(bodyText);
          let parsed: any = {};
          try {
            parsed = JSON.parse(bodyText);
          } catch {}
          return new Response(
            JSON.stringify({
              id: `reel_${parsed.shortcode || 'ok'}`,
              ...parsed,
              creator: { id: 'creator_mock_1', username: 'Instagram Creator', display_name: 'Instagram Creator' },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // Inconclusive Instagram metadata fetch
      return new Response('', { status: 404 });
    }) as typeof fetch;

    await assert.rejects(
      () => Repository.getSavedItemByShortcode('DS1goOmjhUi'),
      /Failed to look up saved item DS1goOmjhUi: connection terminated unexpectedly/
    );

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    // Failing items in both `messaging` and `changes` must fail closed while later items in each batch still process
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_supabase_error' },
              message: { text: 'https://www.instagram.com/reel/DS1goOmjhUi/ 30m' },
            },
            {
              sender: { id: 'sender_batch_ok' },
              message: { text: 'https://www.instagram.com/reel/DBatchOk1/ 30m' },
            },
          ],
          changes: [
            {
              field: 'messages',
              value: {
                sender: { id: 'sender_change_error' },
                message: { text: 'https://www.instagram.com/reel/DFailChange1/ 30m' },
              },
            },
            {
              field: 'messages',
              value: {
                sender: { id: 'sender_change_ok' },
                message: { text: 'https://www.instagram.com/p/DChangeOk1/ 20m' },
              },
            },
          ],
        },
      ],
    });

    assert.strictEqual(
      savedWrites.some((w) => w.includes('DS1goOmjhUi') || w.includes('DFailChange1')),
      false,
      'Failed lookups must fail closed without writing to Supabase'
    );
    assert.strictEqual(
      savedWrites.some((w) => w.includes('DBatchOk1')),
      true,
      'Subsequent messaging event after a failure must still be saved'
    );
    assert.strictEqual(
      savedWrites.some((w) => w.includes('DChangeOk1')),
      true,
      'Subsequent change event after a failure must still be saved'
    );
    assert.deepStrictEqual(
      sentMessages.map((m) => m.recipientId),
      ['sender_batch_ok', 'sender_change_ok'],
      'Only successfully processed events receive confirmation DMs'
    );

    mode = 'empty';
    const missing = await Repository.getSavedItemByShortcode('DMissingShortcode');
    assert.strictEqual(missing, null);
  } finally {
    resetSupabaseClientForTests();
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    else delete process.env.SUPABASE_URL;
    if (prevServiceKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (prevAnonKey !== undefined) process.env.SUPABASE_ANON_KEY = prevAnonKey;
    else delete process.env.SUPABASE_ANON_KEY;
  }
});

test('ReminderWorker.pollInboundDMs bounds failed admin DM retries, ignores bot replies without tracking, and prunes stale IDs', async () => {
  const prevAdminUsername = process.env.ADMIN_USERNAME;
  const prevIgUserId = process.env.INSTAGRAM_USER_ID;

  try {
    process.env.ADMIN_USERNAME = 'admin_tester';
    process.env.INSTAGRAM_USER_ID = 'bot_user_999';

    const { ReminderWorker } = await import('../src/services/reminderWorker.ts');
    const worker = new ReminderWorker();
    const internal = worker as any;
    internal.adminThreadId = 'thread_1';
    internal.adminUserId = 'admin_1';

    let currentMessages = [
      { itemId: 'bot_msg_1', userId: 'bot_user_999', timestamp: 1, itemType: 'text', text: 'bot echo' },
      { itemId: 'transient_msg', userId: 'admin_1', timestamp: 2, itemType: 'text', text: 'transient' },
      { itemId: 'perm_fail_msg', userId: 'admin_1', timestamp: 3, itemType: 'text', text: 'broken' },
    ];

    internal.actionClient = {
      getThreadMessages: async () => ({ success: true, data: currentMessages }),
    };

    const callCounts = new Map<string, number>();
    let transientShouldFail = true;

    internal.handleAdminMessage = async (msg: { itemId: string }) => {
      callCounts.set(msg.itemId, (callCounts.get(msg.itemId) ?? 0) + 1);
      if (msg.itemId === 'perm_fail_msg') {
        throw new Error('permanent error');
      }
      if (msg.itemId === 'transient_msg' && transientShouldFail) {
        throw new Error('transient error');
      }
    };

    // Poll 1: transient fails (1), perm fails (1), bot reply ignored without being tracked
    await worker.pollInboundDMs();
    assert.strictEqual(callCounts.get('bot_msg_1'), undefined);
    assert.strictEqual(internal.processedItemIds.has('bot_msg_1'), false);
    assert.strictEqual(internal.failedItemAttempts.get('transient_msg'), 1);
    assert.strictEqual(internal.failedItemAttempts.get('perm_fail_msg'), 1);

    // Poll 2: transient succeeds and clears failures; perm fails (2)
    transientShouldFail = false;
    await worker.pollInboundDMs();
    assert.strictEqual(callCounts.get('transient_msg'), 2);
    assert.strictEqual(internal.processedItemIds.has('transient_msg'), true);
    assert.strictEqual(internal.failedItemAttempts.has('transient_msg'), false);
    assert.strictEqual(internal.failedItemAttempts.get('perm_fail_msg'), 2);

    // Poll 3: transient skipped; perm fails attempt 3 -> marked processed & removed from failure map
    await worker.pollInboundDMs();
    assert.strictEqual(callCounts.get('transient_msg'), 2);
    assert.strictEqual(callCounts.get('perm_fail_msg'), 3);
    assert.strictEqual(internal.processedItemIds.has('perm_fail_msg'), true);
    assert.strictEqual(internal.failedItemAttempts.has('perm_fail_msg'), false);

    // Poll 4: permanent failure is not retried again
    await worker.pollInboundDMs();
    assert.strictEqual(callCounts.get('perm_fail_msg'), 3);

    // Poll 5: stale IDs outside latest window are pruned, keeping processedItemIds bounded
    currentMessages = [
      { itemId: 'fresh_msg', userId: 'admin_1', timestamp: 4, itemType: 'text', text: 'fresh' },
    ];
    await worker.pollInboundDMs();
    assert.strictEqual(internal.processedItemIds.has('transient_msg'), false);
    assert.strictEqual(internal.processedItemIds.has('perm_fail_msg'), false);
    assert.strictEqual(internal.processedItemIds.has('fresh_msg'), true);
    assert.strictEqual(internal.processedItemIds.size, 1);

    // Bounded capacity safeguard even if active thread payload exceeds 1000 items
    const largeBatch = Array.from({ length: 1005 }, (_, i) => ({
      itemId: `bulk_${i}`,
      userId: 'admin_1',
      timestamp: 100 + i,
      itemType: 'text',
      text: `msg ${i}`,
    }));
    currentMessages = largeBatch;
    await worker.pollInboundDMs();
    assert.ok(internal.processedItemIds.size <= 1000, `Expected <= 1000, got ${internal.processedItemIds.size}`);
  } finally {
    if (prevAdminUsername !== undefined) process.env.ADMIN_USERNAME = prevAdminUsername;
    else delete process.env.ADMIN_USERNAME;
    if (prevIgUserId !== undefined) process.env.INSTAGRAM_USER_ID = prevIgUserId;
    else delete process.env.INSTAGRAM_USER_ID;
  }
});

test('MetaInstagramBotService marks new DM shares as bot-sent (is_saved_on_instagram=false, saved_at=null) while preserving IG-saved items', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const originalFetch = globalThis.fetch;
  try {
    const { Repository, resolveEffectiveSavedAt } = await import('../src/db/repository.ts');
    Repository.resetMemoryStoreForTests();

    const creator = await Repository.upsertCreator({
      instagram_user_id: 'creator_dm_saved_at',
      username: 'saved_date_creator',
      display_name: 'Saved Date Creator',
    });

    await Repository.upsertSavedReel({
      instagram_media_id: '4023660617817200517_76670992220',
      shortcode: 'DSyncedNoDate',
      reel_url: 'https://www.instagram.com/reel/DSyncedNoDate/',
      media_type: 'reel',
      creator_id: creator.id,
      caption: 'Synced item without saved_at',
      taken_at: '2026-11-05T11:22:28Z',
      saved_at: null,
      first_detected_at: '2026-11-06T14:45:00Z',
      save_order_rank: 1,
      is_saved_on_instagram: true,
    });

    globalThis.fetch = (async () =>
      new Response(
        `<html><head>
          <meta property="og:url" content="https://www.instagram.com/saved_date_creator/reel/DFreshDmSave/" />
          <meta property="og:title" content="Saved Date Creator (@saved_date_creator) on Instagram" />
          <meta property="og:description" content="10 likes: &quot;Fresh DM&quot;." />
        </head></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      )) as typeof fetch;

    const dmReplies: string[] = [];
    const bot = new MetaInstagramBotService();
    Object.defineProperty(bot, 'isConfigured', { get: () => true });
    bot.sendDirectMessage = async (_recipientId: string, text: string) => {
      dmReplies.push(text);
      return true;
    };

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_dm_date' }, message: { text: 'https://www.instagram.com/reel/DFreshDmSave/ 2h' } },
            { sender: { id: 'sender_dm_date' }, message: { text: 'https://www.instagram.com/reel/DSyncedNoDate/ 2h' } },
          ],
        },
      ],
    });

    const freshItem = await Repository.getSavedItemByShortcode('DFreshDmSave');
    assert.ok(freshItem, 'Fresh DM item must be tracked in repository');
    assert.strictEqual(freshItem.is_saved_on_instagram, false, 'Brand-new DM webhook item belongs to Sent to Bot, not Saved on IG');
    assert.strictEqual(freshItem.saved_at, null, 'Brand-new DM item must leave archive saved_at null until imported from saved_posts.json');
    assert.ok(resolveEffectiveSavedAt(freshItem), 'Effective timestamp must fall back to first_detected_at for sorting and filters');
    assert.ok(dmReplies[0]?.includes('Added to your Watch Later!'), `Expected honest Watch Later reply, got: ${dmReplies[0]}`);
    assert.ok(!/instagram saved/i.test(dmReplies[0] || ''), `Must not claim IG Saved bookmark for DM webhook: ${dmReplies[0]}`);

    const syncedItem = await Repository.getSavedItemByShortcode('DSyncedNoDate');
    assert.strictEqual(syncedItem?.is_saved_on_instagram, true, 'Existing IG-saved item must remain Saved on IG when shared via DM');
    assert.strictEqual(syncedItem?.saved_at, null, 'Existing synced item must preserve null saved_at for future archive backfill');

    // Verify ReminderWorker honesty: saveMedia=false keeps is_saved_on_instagram=false; saveMedia=true promotes cleanly
    const { ReminderWorker } = await import('../src/services/reminderWorker.ts');
    const worker = new ReminderWorker();
    const workerAny = worker as any;
    const workerMessages: string[] = [];
    let shouldNativeSaveSucceed = false;
    workerAny.actionClient = {
      saveMedia: async () => ({ success: shouldNativeSaveSucceed, data: shouldNativeSaveSucceed }),
      sendDirectMessage: async (_uid: string, text: string) => {
        workerMessages.push(text);
        return true;
      },
    };
    workerAny.adminUserId = 'admin_1';

    await Repository.upsertSavedReel({
      instagram_media_id: '18084562202349999',
      shortcode: 'DArchivedWorker',
      reel_url: 'https://www.instagram.com/reel/DArchivedWorker/',
      media_type: 'reel',
      creator_id: creator.id,
      caption: 'Archived in 2024',
      taken_at: '2024-05-01T10:00:00.000Z',
      saved_at: '2024-05-02T12:00:00.000Z',
      first_detected_at: '2024-05-02T12:00:00.000Z',
      save_order_rank: 42,
      is_saved_on_instagram: true,
    });

    await workerAny.handleAdminMessage({
      itemId: 'rich_archive_msg',
      userId: 'admin_1',
      timestamp: Date.now(),
      itemType: 'reel_share',
      reel: {
        mediaId: '999999999999',
        shortcode: 'DArchivedWorker',
        authorUsername: 'saved_date_creator',
        caption: 'Archived in 2024',
        thumbnailUrl: null,
        mediaType: 'reel',
        reelUrl: 'https://www.instagram.com/reel/DArchivedWorker/',
      },
    });

    const afterWorker = await Repository.getSavedItemByShortcode('DArchivedWorker');
    assert.strictEqual(afterWorker?.saved_at, '2024-05-02T12:00:00.000Z', 'Worker must preserve original archive saved_at even when mediaId is present');
    assert.strictEqual(afterWorker?.instagram_media_id, '18084562202349999', 'Worker must preserve existing instagram_media_id');
    assert.strictEqual(afterWorker?.is_saved_on_instagram, true, 'Worker must preserve IG-saved membership');

    // New item through ReminderWorker when saveMedia fails -> Sent to Bot + honest reply without Instagram Saved claim
    await workerAny.handleAdminMessage({
      itemId: 'rich_worker_nosave',
      userId: 'admin_1',
      timestamp: Date.now(),
      itemType: 'reel_share',
      reel: {
        mediaId: '888888888881',
        shortcode: 'DBotWorkerNoSave',
        authorUsername: 'saved_date_creator',
        caption: 'Bot worker unsaved',
        thumbnailUrl: null,
        mediaType: 'reel',
        reelUrl: 'https://www.instagram.com/reel/DBotWorkerNoSave/',
      },
    });

    const workerUnsaved = await Repository.getSavedItemByShortcode('DBotWorkerNoSave');
    assert.strictEqual(workerUnsaved?.is_saved_on_instagram, false);
    assert.strictEqual(workerUnsaved?.saved_at, null);
    assert.ok(workerMessages[1]?.includes('🎬 Added to your Watch Later!'), `Got: ${workerMessages[1]}`);
    assert.ok(!workerMessages[1]?.includes('bookmarked to your Instagram Saved'), `Must not lie when saveMedia failed: ${workerMessages[1]}`);

    // New item through ReminderWorker when saveMedia succeeds -> Saved on IG + saved_at + bookmark confirmation
    shouldNativeSaveSucceed = true;
    await workerAny.handleAdminMessage({
      itemId: 'rich_worker_saved',
      userId: 'admin_1',
      timestamp: Date.now(),
      itemType: 'reel_share',
      reel: {
        mediaId: '888888888882',
        shortcode: 'DIgSavedWorker',
        authorUsername: 'saved_date_creator',
        caption: 'Native IG save succeeded',
        thumbnailUrl: null,
        mediaType: 'post',
        reelUrl: 'https://www.instagram.com/p/DIgSavedWorker/',
      },
    });

    const workerSaved = await Repository.getSavedItemByShortcode('DIgSavedWorker');
    assert.strictEqual(workerSaved?.is_saved_on_instagram, true);
    assert.ok(workerSaved?.saved_at, 'Successful native IG save must record saved_at');
    assert.ok(workerMessages[2]?.includes('bookmarked to your Instagram Saved!'), `Got: ${workerMessages[2]}`);

    Repository.resetMemoryStoreForTests();
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('Sent to Bot items preserve full Watch Later, Reminder, Watched parity & honest DM copy', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const originalFetch = globalThis.fetch;
  try {
    const { Repository } = await import('../src/db/repository.ts');
    const { ReminderWorker } = await import('../src/services/reminderWorker.ts');
    const { formatHumanReelLabel, formatWatchLaterReminderMessage } = await import('../src/utils/reelMessages.ts');
    Repository.resetMemoryStoreForTests();

    // Unit check DM wording honesty when is_saved_on_instagram === false vs true
    assert.strictEqual(
      formatHumanReelLabel({ caption: null, creator: null, media_type: 'reel', reel_url: 'https://www.instagram.com/reel/X1/', is_saved_on_instagram: false }),
      'that reel'
    );
    assert.strictEqual(
      formatHumanReelLabel({ caption: null, creator: null, media_type: 'post', reel_url: 'https://www.instagram.com/p/X2/', is_saved_on_instagram: true }),
      'your saved post'
    );

    const botReminderHeader = formatWatchLaterReminderMessage({
      reel_url: 'https://www.instagram.com/p/X3/',
      caption: null,
      creator: null,
      media_type: 'post',
      is_saved_on_instagram: false,
    });
    assert.ok(botReminderHeader.includes('🖼️ Watch Later Post'), `Got: ${botReminderHeader}`);
    assert.ok(!botReminderHeader.includes('Saved Post'), `Must not label bot-only item as Saved Post: ${botReminderHeader}`);

    globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

    const sentMessages: string[] = [];
    const bot = new MetaInstagramBotService();
    Object.defineProperty(bot, 'isConfigured', { get: () => true });
    bot.sendDirectMessage = async (_recipientId: string, text: string) => {
      sentMessages.push(text);
      return true;
    };

    // Share a bot-only post with reminder schedule via webhook
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_bot_parity' }, message: { text: 'https://www.instagram.com/p/DBotParity1/?igsh=testToken123 30m' } },
          ],
        },
      ],
    });

    const botItem = await Repository.getSavedItemByShortcode('DBotParity1');
    assert.ok(botItem);
    assert.strictEqual(botItem.is_saved_on_instagram, false);
    assert.strictEqual(botItem.watch_status, 'watch_later');
    assert.ok(botItem.next_reminder_at);

    // Due reminder dispatches cleanly for bot item
    await Repository.updateReminderSchedule(botItem.id, new Date(Date.now() - 1000).toISOString(), 1800);
    const worker = new ReminderWorker();
    (worker as any).metaBot = bot;
    await worker.checkDueReminders();

    assert.strictEqual(sentMessages.length, 2);
    assert.ok(sentMessages[1].includes('🔔 Watch Later Reminder!'));
    assert.ok(sentMessages[1].includes('https://www.instagram.com/p/DBotParity1/'));

    // Replying "watched" marks the bot item watched while staying in Sent to Bot category
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_bot_parity' }, message: { text: 'watched' } },
          ],
        },
      ],
    });

    const afterWatched = await Repository.getSavedItemByShortcode('DBotParity1');
    assert.strictEqual(afterWatched?.watch_status, 'watched');
    assert.strictEqual(afterWatched?.is_saved_on_instagram, false);
    assert.strictEqual(afterWatched?.next_reminder_at, null);
    assert.ok(sentMessages[2]?.includes('that post'), `Expected honest "that post" label, got: ${sentMessages[2]}`);
    assert.ok(!/saved post/i.test(sentMessages[2] || ''), `Got: ${sentMessages[2]}`);

    // Monotonic source ownership: stale bot write after archive promotion never demotes true -> false or wipes saved_at
    const raceCreator = await Repository.upsertCreator({
      instagram_user_id: 'ig_race_creator',
      username: 'race_creator',
      display_name: 'Race Creator',
    });
    const archiveSavedIso = '2026-11-08T10:00:00.000Z';
    await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_DMonoRace1',
      shortcode: 'DMonoRace1',
      reel_url: 'https://www.instagram.com/reel/DMonoRace1/',
      media_type: 'reel',
      creator_id: raceCreator.id,
      caption: 'archive promoted mid-flight',
      thumbnail_url: null,
      taken_at: '2026-11-07T08:00:00.000Z',
      saved_at: archiveSavedIso,
      first_detected_at: archiveSavedIso,
      save_order_rank: 1,
      is_saved_on_instagram: true,
    });
    const afterStaleBotWrite = await Repository.upsertSavedReel({
      instagram_media_id: 'shortcode_DMonoRace1',
      shortcode: 'DMonoRace1',
      reel_url: 'https://www.instagram.com/reel/DMonoRace1/',
      media_type: 'reel',
      creator_id: raceCreator.id,
      caption: 'archive promoted mid-flight',
      thumbnail_url: null,
      taken_at: archiveSavedIso,
      saved_at: null,
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      reminder_interval_seconds: 1800,
      next_reminder_at: new Date(Date.now() + 1800 * 1000).toISOString(),
      is_saved_on_instagram: false,
      instagram_sender_id: 'sender_bot_parity',
    });
    assert.strictEqual(afterStaleBotWrite?.is_saved_on_instagram, true, 'Stale bot write must never demote IG-saved item');
    assert.strictEqual(afterStaleBotWrite?.saved_at, archiveSavedIso, 'Stale bot write must preserve archive saved_at');
    assert.strictEqual(afterStaleBotWrite?.watch_status, 'watch_later', 'Scheduling fields still update cleanly');

    Repository.resetMemoryStoreForTests();
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  }
});

test('MetaInstagramBotService and Repository preserve existing sender Watch Later reminder when a conflicting sender shares the same item (sequential and concurrent Supabase guard)', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevAnonKey = process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;

  const originalFetch = globalThis.fetch;
  const { resetSupabaseClientForTests } = await import('../src/db/client.ts');
  const { Repository, SenderReminderConflictError } = await import('../src/db/repository.ts');
  try {
    Repository.resetMemoryStoreForTests();

    globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    // 1. Sender A adds a reel with a 30m custom reminder and a post awaiting choice (10m prompt)
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_alpha' }, message: { text: 'https://www.instagram.com/reel/DConflictReel1/ 30m' } },
            { sender: { id: 'sender_alpha' }, message: { text: 'https://www.instagram.com/p/DConflictPost1/' } },
          ],
        },
      ],
    });

    const reelBefore = await Repository.getSavedItemByShortcode('DConflictReel1', 'sender_alpha');
    const postBefore = await Repository.getSavedItemByShortcode('DConflictPost1', 'sender_alpha');
    assert.strictEqual(reelBefore?.instagram_sender_id, 'sender_alpha');
    assert.strictEqual(postBefore?.instagram_sender_id, 'sender_alpha');
    assert.ok(reelBefore?.next_reminder_at);
    assert.ok(postBefore?.awaiting_reminder_choice_until);

    sentMessages.length = 0;

    // 2. Sender B shares the exact same items with different schedules -> gets isolated per-sender rows without collision
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_beta' }, message: { text: 'https://www.instagram.com/reel/DConflictReel1/ 2h' } },
            { sender: { id: 'sender_beta' }, message: { text: 'https://www.instagram.com/p/DConflictPost1/' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 2);
    assert.strictEqual(sentMessages[0].recipientId, 'sender_beta');
    assert.ok(sentMessages[0].text.includes('Added to your Watch Later'));
    assert.ok(!sentMessages[0].text.includes('DConflictReel1'));

    assert.strictEqual(sentMessages[1].recipientId, 'sender_beta');
    assert.ok(sentMessages[1].text.includes('Added post to your Watch Later'));
    assert.ok(!sentMessages[1].text.includes('DConflictPost1'));

    // Sender A's schedule & ownership remain completely untouched
    const reelAfter = await Repository.getSavedItemByShortcode('DConflictReel1', 'sender_alpha');
    const postAfter = await Repository.getSavedItemByShortcode('DConflictPost1', 'sender_alpha');
    assert.strictEqual(reelAfter?.instagram_sender_id, 'sender_alpha');
    assert.strictEqual(reelAfter?.next_reminder_at, reelBefore?.next_reminder_at);
    assert.strictEqual(reelAfter?.reminder_interval_seconds, reelBefore?.reminder_interval_seconds);
    assert.strictEqual(postAfter?.instagram_sender_id, 'sender_alpha');
    assert.strictEqual(postAfter?.awaiting_reminder_choice_until, postBefore?.awaiting_reminder_choice_until);

    // Sender B has independent rows with its own schedule
    const betaReel = await Repository.getSavedItemByShortcode('DConflictReel1', 'sender_beta');
    const betaPost = await Repository.getSavedItemByShortcode('DConflictPost1', 'sender_beta');
    assert.strictEqual(betaReel?.instagram_sender_id, 'sender_beta');
    assert.strictEqual(betaReel?.reminder_interval_seconds, 7200);
    assert.notStrictEqual(betaReel?.id, reelAfter?.id);
    assert.strictEqual(betaPost?.instagram_sender_id, 'sender_beta');
    assert.notStrictEqual(betaPost?.id, postAfter?.id);

    // Same sender resending updates only their own schedule cleanly
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_alpha' }, message: { text: 'https://www.instagram.com/reel/DConflictReel1/ 45m' } },
          ],
        },
      ],
    });
    assert.ok(sentMessages[0]?.text.includes('Already added to your Watch Later!'));
    assert.ok(sentMessages[0]?.text.includes('Reminder updated for: 45 minutes'));
    const reelRescheduled = await Repository.getSavedItemByShortcode('DConflictReel1', 'sender_alpha');
    assert.strictEqual(reelRescheduled?.reminder_interval_seconds, 2700);
    assert.strictEqual((await Repository.getSavedItemByShortcode('DConflictReel1', 'sender_beta'))?.reminder_interval_seconds, 7200);

    // Sender A stopping all reminders does NOT cancel Sender B's active reminder
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_alpha' }, message: { text: 'stop all' } },
          ],
        },
      ],
    });
    const alphaAfterStop = await Repository.getSavedItemByShortcode('DConflictReel1', 'sender_alpha');
    const betaAfterAlphaStop = await Repository.getSavedItemByShortcode('DConflictReel1', 'sender_beta');
    assert.strictEqual(alphaAfterStop?.watch_status, 'watched');
    assert.strictEqual(betaAfterAlphaStop?.watch_status, 'watch_later');
    assert.strictEqual(betaAfterAlphaStop?.reminder_interval_seconds, 7200);

    Repository.resetMemoryStoreForTests();

    // 3. Concurrent TOCTOU race in Supabase path: atomic .or() guard rejects conflicting sender without confirmation
    resetSupabaseClientForTests();
    process.env.SUPABASE_URL = 'https://mock-reeler-test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

    let rowGetCount = 0;
    let sawAtomicGuardOrFilter = false;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith('https://mock-reeler-test.supabase.co/rest/v1/')) {
        const method = (init?.method || 'GET').toUpperCase();
        if (target.includes('/creators')) {
          return new Response(
            JSON.stringify({
              id: 'creator_race_1',
              instagram_user_id: 'creator_unattributed_DRaceConflict1',
              username: 'Instagram Creator',
              display_name: 'Instagram Creator',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (target.includes('/saved_reels')) {
          // 1) insert(ignoreDuplicates=true) returns empty -> conflict exists
          if (method === 'POST') {
            return new Response(JSON.stringify(null), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          // 2) Initial lookups see unattributed 'unwatched', final ownership check after guarded PATCH sees sender_alpha active
          if (method === 'GET') {
            rowGetCount++;
            if (rowGetCount <= 2) {
              return new Response(
                JSON.stringify({
                  id: 'uuid_race_1',
                  instagram_media_id: 'export_race_1',
                  shortcode: 'DRaceConflict1',
                  reel_url: 'https://www.instagram.com/reel/DRaceConflict1/',
                  media_type: 'reel',
                  creator_id: 'creator_race_1',
                  watch_status: 'unwatched',
                  instagram_sender_id: null,
                  is_saved_on_instagram: true,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              );
            }
            return new Response(
              JSON.stringify({
                id: 'uuid_race_1',
                watch_status: 'watch_later',
                instagram_sender_id: 'sender_alpha',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          // 3) Guarded PATCH includes strict atomic `.or(...)` ownership filter (rejects unattributed active too) and matches 0 rows (null)
          if (method === 'PATCH') {
            if (
              target.includes('watch_status.neq.watch_later') &&
              target.includes('sender_beta') &&
              !target.includes('instagram_sender_id.is.null') &&
              !target.includes('instagram_sender_id.eq.%22%22')
            ) {
              sawAtomicGuardOrFilter = true;
            }
            return new Response(JSON.stringify(null), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
        }
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'sender_beta' }, message: { text: 'https://www.instagram.com/reel/DRaceConflict1/ 30m' } },
          ],
        },
      ],
    });

    assert.strictEqual(sawAtomicGuardOrFilter, true, 'Supabase update must include atomic PostgREST sender ownership guard');
    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0].recipientId, 'sender_beta');
    assert.ok(sentMessages[0].text.includes('already has an active reminder'));
    assert.ok(!sentMessages[0].text.includes('Added to your Watch Later'));

    await assert.rejects(
      () =>
        Repository.upsertSavedReel({
          instagram_media_id: 'export_race_1',
          shortcode: 'DRaceConflict1',
          reel_url: 'https://www.instagram.com/reel/DRaceConflict1/',
          media_type: 'reel',
          creator_id: 'creator_race_1',
          taken_at: new Date().toISOString(),
          first_detected_at: new Date().toISOString(),
          save_order_rank: 1,
          watch_status: 'watch_later',
          instagram_sender_id: 'sender_beta',
        }),
      (e: unknown) => e instanceof SenderReminderConflictError
    );
  } finally {
    resetSupabaseClientForTests();
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    else delete process.env.SUPABASE_URL;
    if (prevServiceKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (prevAnonKey !== undefined) process.env.SUPABASE_ANON_KEY = prevAnonKey;
    else delete process.env.SUPABASE_ANON_KEY;
  }
});

test('Repository and MetaInstagramBotService protect unattributed active reminders while preserving admin rescheduling, post-watched claiming, and scoped stop updates', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevAnonKey = process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;

  const originalFetch = globalThis.fetch;
  const { resetSupabaseClientForTests } = await import('../src/db/client.ts');
  const { Repository, SenderReminderConflictError } = await import('../src/db/repository.ts');
  try {
    Repository.resetMemoryStoreForTests();
    globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService();
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    const creator = await Repository.upsertCreator({
      instagram_user_id: 'admin_creator_1',
      username: 'admin_creator',
      display_name: 'Admin Creator',
    });

    const initialAdminReminderAt = new Date(Date.now() + 10 * 3600 * 1000).toISOString();
    await Repository.upsertSavedReel({
      instagram_media_id: 'admin_media_1',
      shortcode: 'DAdminActive1',
      reel_url: 'https://www.instagram.com/reel/DAdminActive1/',
      media_type: 'reel',
      creator_id: creator.id,
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      reminder_interval_hours: 10,
      next_reminder_at: initialAdminReminderAt,
      is_saved_on_instagram: true,
    });

    // 1. Outside sender sharing the same shortcode gets their own isolated row without altering admin's unattributed reminder or ownership
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'outside_sender_1' }, message: { text: 'https://www.instagram.com/reel/DAdminActive1/ 15m' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0].recipientId, 'outside_sender_1');
    assert.ok(sentMessages[0].text.includes('Added to your Watch Later'));

    const untouchedAdminItem = await Repository.getSavedItemByShortcode('DAdminActive1', null);
    assert.strictEqual(untouchedAdminItem?.watch_status, 'watch_later');
    assert.strictEqual(untouchedAdminItem?.instagram_sender_id, undefined);
    assert.strictEqual(untouchedAdminItem?.next_reminder_at, initialAdminReminderAt);

    const isolatedOutsideItem = await Repository.getSavedItemByShortcode('DAdminActive1', 'outside_sender_1');
    assert.strictEqual(isolatedOutsideItem?.watch_status, 'watch_later');
    assert.strictEqual(isolatedOutsideItem?.instagram_sender_id, 'outside_sender_1');
    assert.strictEqual(isolatedOutsideItem?.reminder_interval_seconds, 900);
    assert.notStrictEqual(isolatedOutsideItem?.id, untouchedAdminItem?.id);

    // Direct Repository upsert targeting admin's exact instagram_media_id must still fail closed on unattributed active reminder
    await assert.rejects(
      () =>
        Repository.upsertSavedReel({
          instagram_media_id: 'admin_media_1',
          shortcode: 'DAdminActive1',
          reel_url: 'https://www.instagram.com/reel/DAdminActive1/',
          media_type: 'reel',
          creator_id: creator.id,
          taken_at: new Date().toISOString(),
          first_detected_at: new Date().toISOString(),
          save_order_rank: 1,
          watch_status: 'watch_later',
          instagram_sender_id: 'outside_sender_1',
        }),
      (e: unknown) => e instanceof SenderReminderConflictError
    );

    // Direct unattributed/admin write targeting a sender-owned instagram_media_id must fail closed without clobbering sender's row
    await assert.rejects(
      () =>
        Repository.upsertSavedReel({
          instagram_media_id: isolatedOutsideItem!.instagram_media_id,
          shortcode: 'DAdminActive1',
          reel_url: 'https://www.instagram.com/reel/DAdminActive1/',
          media_type: 'reel',
          creator_id: creator.id,
          taken_at: new Date().toISOString(),
          first_detected_at: new Date().toISOString(),
          save_order_rank: 1,
          watch_status: 'watched',
          reminder_interval_hours: 10,
        }),
      (e: unknown) => e instanceof SenderReminderConflictError
    );
    assert.strictEqual(
      (await Repository.getSavedItemByShortcode('DAdminActive1', 'outside_sender_1'))?.watch_status,
      'watch_later',
      'Sender-owned row must remain untouched after rejected unattributed write'
    );

    // 2. Admin rescheduling (no incoming sender) still works on unattributed active reminder
    const rescheduledAdminAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const adminUpdated = await Repository.upsertSavedReel({
      instagram_media_id: 'admin_media_1',
      shortcode: 'DAdminActive1',
      reel_url: 'https://www.instagram.com/reel/DAdminActive1/',
      media_type: 'reel',
      creator_id: creator.id,
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      reminder_interval_hours: 2,
      next_reminder_at: rescheduledAdminAt,
      is_saved_on_instagram: true,
    });
    assert.strictEqual(adminUpdated?.next_reminder_at, rescheduledAdminAt);
    assert.strictEqual(adminUpdated?.reminder_interval_hours, 2);

    // 3. Admin stopping unattributed reminders only stops admin's row, leaving outside_sender_1's row active
    const adminStop = await Repository.markWatchedForInstagramSender('', { includeUnattributedFallback: true });
    assert.strictEqual(adminStop.updatedReels.length, 1);
    assert.strictEqual((await Repository.getSavedItemByShortcode('DAdminActive1', null))?.watch_status, 'watched');
    assert.strictEqual((await Repository.getSavedItemByShortcode('DAdminActive1', 'outside_sender_1'))?.watch_status, 'watch_later');

    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'outside_sender_1' }, message: { text: 'https://www.instagram.com/reel/DAdminActive1/ 45m' } },
          ],
        },
      ],
    });
    const updatedOutsideItem = await Repository.getSavedItemByShortcode('DAdminActive1', 'outside_sender_1');
    assert.strictEqual(updatedOutsideItem?.watch_status, 'watch_later');
    assert.strictEqual(updatedOutsideItem?.instagram_sender_id, 'outside_sender_1');
    assert.strictEqual(updatedOutsideItem?.reminder_interval_seconds, 2700);
    assert.ok(sentMessages[0]?.text.includes('Already added to your Watch Later!'));
    assert.ok(sentMessages[0]?.text.includes('Reminder updated for: 45 minutes'));

    Repository.resetMemoryStoreForTests();

    // 4. Supabase atomic guard rejects concurrent unattributed active takeover AND scopes markWatched PATCH by sender
    resetSupabaseClientForTests();
    process.env.SUPABASE_URL = 'https://mock-reeler-test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

    let sawUnattrStrictGuard = false;
    const stopPatchUrls: string[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      const method = (init?.method || 'GET').toUpperCase();
      if (target.startsWith('https://mock-reeler-test.supabase.co/rest/v1/saved_reels')) {
        if (method === 'POST') {
          return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (
          method === 'GET' &&
          (target.includes('instagram_media_id=eq.unattr_media_1') || target.includes('shortcode=eq.DUnattrRace'))
        ) {
          return new Response(
            JSON.stringify({
              id: 'uuid_unattr_1',
              instagram_media_id: 'unattr_media_1',
              shortcode: 'DUnattrRace',
              reel_url: 'https://www.instagram.com/reel/DUnattrRace/',
              media_type: 'reel',
              creator_id: 'creator_1',
              watch_status: 'unwatched',
              instagram_sender_id: null,
              is_saved_on_instagram: true,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (method === 'GET' && target.includes('id=eq.uuid_unattr_1')) {
          return new Response(
            JSON.stringify({
              id: 'uuid_unattr_1',
              watch_status: 'watch_later',
              instagram_sender_id: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (method === 'PATCH' && target.includes('id=eq.uuid_unattr_1')) {
          if (
            target.includes('watch_status.neq.watch_later') &&
            target.includes('outside_sender_1') &&
            !target.includes('instagram_sender_id.is.null')
          ) {
            sawUnattrStrictGuard = true;
          }
          return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'GET' && target.includes('watch_status=eq.watch_later')) {
          return new Response(
            JSON.stringify([
              {
                id: 'uuid_stop_1',
                shortcode: 'DStopGuard1',
                reel_url: 'https://www.instagram.com/reel/DStopGuard1/',
                media_type: 'reel',
                watch_status: 'watch_later',
                instagram_sender_id: target.includes('instagram_sender_id=eq.sender_alpha') ? 'sender_alpha' : null,
                updated_at: new Date().toISOString(),
                created_at: new Date().toISOString(),
                creator: { id: 'c1', instagram_user_id: 'u1', username: 'creator1' },
              },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (method === 'PATCH' && target.includes('watch_status=eq.watch_later')) {
          stopPatchUrls.push(target);
          return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        Repository.upsertSavedReel({
          instagram_media_id: 'unattr_media_1',
          shortcode: 'DUnattrRace',
          reel_url: 'https://www.instagram.com/reel/DUnattrRace/',
          media_type: 'reel',
          creator_id: 'creator_1',
          taken_at: new Date().toISOString(),
          first_detected_at: new Date().toISOString(),
          save_order_rank: 1,
          watch_status: 'watch_later',
          instagram_sender_id: 'outside_sender_1',
        }),
      (e: unknown) => e instanceof SenderReminderConflictError
    );
    assert.strictEqual(sawUnattrStrictGuard, true, 'Supabase update must reject active unattributed takeover atomically');

    await Repository.markWatchedForInstagramSender('sender_alpha', { markAll: true });
    await Repository.markWatchedForInstagramSender('', { markAll: true, includeUnattributedFallback: true });

    assert.strictEqual(stopPatchUrls.length, 2);
    assert.ok(
      stopPatchUrls[0].includes('instagram_sender_id=eq.sender_alpha'),
      'Exact-sender stop UPDATE must retain sender predicate so a concurrently reclaimed item cannot be cleared'
    );
    assert.ok(
      stopPatchUrls[1].includes('instagram_sender_id.is.null') && stopPatchUrls[1].includes('instagram_sender_id.eq.'),
      'Unattributed fallback stop UPDATE must retain unattributed predicate'
    );
  } finally {
    resetSupabaseClientForTests();
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    else delete process.env.SUPABASE_URL;
    if (prevServiceKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (prevAnonKey !== undefined) process.env.SUPABASE_ANON_KEY = prevAnonKey;
    else delete process.env.SUPABASE_ANON_KEY;
  }
});

test('isMetaMessagingWindowError accurately recognizes 24h messaging window errors', () => {
  assert.strictEqual(isMetaMessagingWindowError(null), false);
  assert.strictEqual(isMetaMessagingWindowError(undefined), false);
  assert.strictEqual(isMetaMessagingWindowError({}), false);
  assert.strictEqual(isMetaMessagingWindowError({ error: { code: 190, message: 'Invalid token' } }), false);

  assert.strictEqual(
    isMetaMessagingWindowError({
      error: { code: 10, error_subcode: 2018278, message: 'This message is sent outside of allowed window.' },
    }),
    true
  );

  assert.strictEqual(
    isMetaMessagingWindowError({
      error: { code: 10, message: 'Cannot message user outside the 24 hour window' },
    }),
    true
  );
});

test('MetaInstagramBotService.sendDirectMessageWithResult enforces standard 24h window without HUMAN_AGENT fallback and classifies errors', async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.META_PAGE_ACCESS_TOKEN;
  const originalGraphVersion = process.env.META_GRAPH_API_VERSION;
  process.env.META_PAGE_ACCESS_TOKEN = 'test_meta_token';
  delete process.env.META_GRAPH_API_VERSION;

  try {
    const service = new MetaInstagramBotService();

    // 1. Standard success scenario uses centralized v27.0 endpoint
    const sentUrls: string[] = [];
    const sentBodies: any[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      sentUrls.push(String(url));
      sentBodies.push(JSON.parse((init?.body as string) || '{}'));
      return new Response(JSON.stringify({ recipient_id: 'user_1', message_id: 'mid_1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const res1 = await service.sendDirectMessageWithResult('user_1', 'Hello standard');
    assert.strictEqual(res1.delivered, true);
    assert.strictEqual(res1.errorCategory, 'none');
    assert.strictEqual(res1.graphApiVersion, 'v27.0');
    assert.strictEqual(sentUrls[0], 'https://graph.facebook.com/v27.0/me/messages');
    assert.strictEqual(sentBodies.length, 1);
    assert.strictEqual(sentBodies[0].recipient.id, 'user_1');
    assert.strictEqual(sentBodies[0].tag, undefined);

    // 2. Window expired scenario -> MUST NOT fall back to HUMAN_AGENT tag
    const windowCalls: any[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      windowCalls.push(JSON.parse((init?.body as string) || '{}'));
      return new Response(
        JSON.stringify({
          error: {
            code: 10,
            error_subcode: 2018278,
            message: 'This message is sent outside of allowed window.',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const res2 = await service.sendDirectMessageWithResult('user_2', 'Reminder after 24h');
    assert.strictEqual(res2.delivered, false);
    assert.strictEqual(res2.errorCategory, 'window_expired');
    assert.strictEqual(res2.retryable, false);
    assert.strictEqual(windowCalls.length, 1, 'Must never retry automated messages with HUMAN_AGENT');
    assert.strictEqual(windowCalls[0].tag, undefined);
    assert.strictEqual(await service.sendDirectMessage('user_2', 'Reminder after 24h'), false);
    assert.strictEqual(windowCalls.length, 2, 'Compatibility wrapper must also make only 1 request without HUMAN_AGENT');
    assert.strictEqual(windowCalls[1].tag, undefined);

    // 3. Invalid token / auth failure
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { code: 190, message: 'Invalid OAuth access token.' } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;
    const authRes = await service.sendDirectMessageWithResult('user_3', 'Auth check');
    assert.strictEqual(authRes.delivered, false);
    assert.strictEqual(authRes.errorCategory, 'auth_failed');
    assert.strictEqual(authRes.retryable, false);

    // 4. Rate limiting (HTTP 429)
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { code: 4, message: 'Application request limit reached' } }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;
    const rateRes = await service.sendDirectMessageWithResult('user_4', 'Rate check');
    assert.strictEqual(rateRes.delivered, false);
    assert.strictEqual(rateRes.errorCategory, 'rate_limited');
    assert.strictEqual(rateRes.retryable, true);

    // 5. Temporary Graph API 5xx failure
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 2, message: 'Service temporarily unavailable' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const transientRes = await service.sendDirectMessageWithResult('user_5', 'Transient check');
    assert.strictEqual(transientRes.delivered, false);
    assert.strictEqual(transientRes.errorCategory, 'transient');
    assert.strictEqual(transientRes.retryable, true);

    // 6. Malformed/unexpected HTTP 200 response (missing message_id) must not claim success
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const malformedRes = await service.sendDirectMessageWithResult('user_6', 'Malformed check');
    assert.strictEqual(malformedRes.delivered, false);
    assert.strictEqual(malformedRes.errorCategory, 'api_error');

    // 7. META_GRAPH_API_VERSION env override + invalid fallback
    process.env.META_GRAPH_API_VERSION = 'v28.0';
    let overrideUrl = '';
    globalThis.fetch = (async (url: string | URL | Request) => {
      overrideUrl = String(url);
      return new Response(JSON.stringify({ recipient_id: 'user_7', message_id: 'mid_7' }), { status: 200 });
    }) as typeof fetch;
    const overrideRes = await service.sendDirectMessageWithResult('user_7', 'Version override');
    assert.strictEqual(overrideRes.delivered, true);
    assert.strictEqual(overrideRes.graphApiVersion, 'v28.0');
    assert.strictEqual(overrideUrl, 'https://graph.facebook.com/v28.0/me/messages');

    process.env.META_GRAPH_API_VERSION = 'invalid-ver';
    const fallbackRes = await service.sendDirectMessageWithResult('user_7', 'Invalid version fallback');
    assert.strictEqual(fallbackRes.graphApiVersion, 'v27.0');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = originalToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (originalGraphVersion !== undefined) process.env.META_GRAPH_API_VERSION = originalGraphVersion;
    else delete process.env.META_GRAPH_API_VERSION;
  }
});

test('MetaInstagramBotService - responds to "vault" DM command with personalized access link', async () => {
  const service = new MetaInstagramBotService();
  const sentMessages: { recipientId: string; text: string }[] = [];
  (service as any).sendDirectMessage = async (recipientId: string, text: string) => {
    sentMessages.push({ recipientId, text });
    return true;
  };

  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'sender_vault_requester_123' },
            message: { text: 'vault' },
          },
        ],
      },
    ],
  });

  assert.strictEqual(sentMessages.length, 1);
  assert.strictEqual(sentMessages[0].recipientId, 'sender_vault_requester_123');
  assert.ok(sentMessages[0].text.includes('Your Personal Vault Link:'), `Got: ${sentMessages[0].text}`);
  assert.ok(sentMessages[0].text.includes('/vault/unlock?token='), `Must contain burn-on-read magic link: ${sentMessages[0].text}`);
  assert.ok(sentMessages[0].text.includes('optional companion'), `Should remind that web is optional: ${sentMessages[0].text}`);
});

test('MetaInstagramBotService - responds to "code" / "login" DM command with 6-digit OTP code', async () => {
  const service = new MetaInstagramBotService();
  const sentMessages: { recipientId: string; text: string }[] = [];
  (service as any).sendDirectMessage = async (recipientId: string, text: string) => {
    sentMessages.push({ recipientId, text });
    return true;
  };

  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'sender_code_requester_456' },
            message: { text: 'code' },
          },
        ],
      },
    ],
  });

  assert.strictEqual(sentMessages.length, 1);
  assert.strictEqual(sentMessages[0].recipientId, 'sender_code_requester_456');
  assert.ok(sentMessages[0].text.includes('Your Reeler Login Code:'), `Got: ${sentMessages[0].text}`);
  assert.ok(/\b\d{6}\b/.test(sentMessages[0].text), `Must contain 6-digit numeric OTP: ${sentMessages[0].text}`);
  assert.ok(sentMessages[0].text.includes('valid for 10 minutes'), `Must state validity: ${sentMessages[0].text}`);
});

test('MetaInstagramBotService - admin sender receiving "code" yields admin session upon verification', async () => {
  const adminSenderId = 'admin_instagram_sender_777';
  const service = new MetaInstagramBotService({ adminUserId: adminSenderId });
  const sentMessages: { recipientId: string; text: string }[] = [];
  (service as any).sendDirectMessage = async (recipientId: string, text: string) => {
    sentMessages.push({ recipientId, text });
    return true;
  };

  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: adminSenderId },
            message: { text: 'code' },
          },
        ],
      },
    ],
  });

  assert.strictEqual(sentMessages.length, 1);
  const match = sentMessages[0].text.match(/\b\d{6}\b/);
  assert.ok(match, 'Must find 6-digit OTP code in admin DM');

  const { verifyOtp } = await import('../src/services/vaultAuthService.ts');
  const verification = verifyOtp(match[0]);
  assert.strictEqual(verification.valid, true);
  assert.strictEqual(verification.session?.role, 'admin', 'Admin sender must receive admin role OTP');
});

test('MetaInstagramBotService - "delete my data" permanently erases sender records and replies', async () => {
  const { Repository } = await import('../src/db/repository.ts');
  const purgeSenderId = 'purge_test_sender_888';
  const service = new MetaInstagramBotService();
  const sentMessages: { recipientId: string; text: string }[] = [];
  (service as any).sendDirectMessage = async (recipientId: string, text: string) => {
    sentMessages.push({ recipientId, text });
    return true;
  };

  // Seed a reel for this sender
  await Repository.upsertSavedReel({
    instagram_media_id: 'shortcode_Cpurge123',
    shortcode: 'Cpurge123',
    reel_url: 'https://www.instagram.com/reel/Cpurge123/',
    instagram_sender_id: purgeSenderId,
    watch_status: 'watch_later',
  });

  // Verify reel exists
  const lastReelBefore = await Repository.getLastReelForInstagramSender(purgeSenderId);
  assert.ok(lastReelBefore, 'Reel must exist before deletion');

  // Send deletion command
  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: purgeSenderId },
            message: { text: 'delete my data' },
          },
        ],
      },
    ],
  });

  assert.strictEqual(sentMessages.length, 1);
  assert.ok(sentMessages[0].text.includes('data deletion request has been processed'));
  assert.ok(sentMessages[0].text.includes('Permanently removed'));

  // Verify reel was eradicated
  const lastReelAfter = await Repository.getLastReelForInstagramSender(purgeSenderId);
  assert.strictEqual(lastReelAfter, null, 'Reel must be permanently deleted');

  // Verify deletion barrier throws SenderDeletionBarrierError
  const { SenderDeletionBarrierError } = await import('../src/db/repository.ts');
  await assert.rejects(
    () =>
      Repository.upsertSavedReel({
        instagram_media_id: 'shortcode_CpurgeRaced',
        shortcode: 'CpurgeRaced',
        reel_url: 'https://www.instagram.com/reel/CpurgeRaced/',
        instagram_sender_id: purgeSenderId,
        watch_status: 'watch_later',
      }),
    SenderDeletionBarrierError
  );

  // Verify bot sends helpful retry notification if user shares a reel during barrier
  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: purgeSenderId },
            message: { text: 'https://www.instagram.com/reel/CpurgeRaced/' },
          },
        ],
      },
    ],
  });
  assert.strictEqual(sentMessages.length, 2);
  assert.ok(sentMessages[1].text.includes('Please wait 60 seconds'));
});

test('MetaInstagramBotService - "delete my data" sends error reply when deletion throws', async () => {
  const { Repository } = await import('../src/db/repository.ts');
  const failingSenderId = 'failing_deletion_sender_999';
  const service = new MetaInstagramBotService();
  const sentMessages: { recipientId: string; text: string }[] = [];
  (service as any).sendDirectMessage = async (recipientId: string, text: string) => {
    sentMessages.push({ recipientId, text });
    return true;
  };

  const originalDelete = Repository.deleteUserDataForSender;
  try {
    Repository.deleteUserDataForSender = async () => {
      throw new Error('Simulated database network failure');
    };

    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: failingSenderId },
              message: { text: 'delete my data' },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('encountered an issue processing your data deletion request'));
  } finally {
    Repository.deleteUserDataForSender = originalDelete;
  }
});

test('MetaInstagramBotService captures webhook attachment payload.title as fallback caption when HTML metadata is blocked', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  const prevMetaToken = process.env.META_PAGE_ACCESS_TOKEN;
  const prevProxy = process.env.METADATA_PROXY_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.META_PAGE_ACCESS_TOKEN;
  delete process.env.METADATA_PROXY_URL;

  const originalFetch = globalThis.fetch;
  const { Repository } = await import('../src/db/repository.ts');
  const { resetFeedMetaResolverStateForTests } = await import('../src/services/reelMetadataResolver.ts');
  try {
    Repository.resetMemoryStoreForTests();
    resetFeedMetaResolverStateForTests();
    // Simulate Instagram login wall returning HTML without OG tags
    globalThis.fetch = (async () => new Response('<html><head><title>Login • Instagram</title></head></html>', { status: 200 })) as typeof fetch;

    const bot = new MetaInstagramBotService();
    bot.sendDirectMessage = async () => true;

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_title_fallback' },
              message: {
                attachments: [
                  {
                    type: 'ig_reel',
                    payload: {
                      reel_video_id: '18105532976531077',
                      title: 'Thank you Akira Toriyama #dragonball',
                      url: 'https://www.instagram.com/reel/DTitleFallback1/',
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const saved = await Repository.getSavedItemByShortcode('DTitleFallback1', 'sender_title_fallback');
    assert.ok(saved, 'Reel should be saved for sender');
    assert.strictEqual(saved.caption, 'Thank you Akira Toriyama #dragonball');
    assert.strictEqual(saved.instagram_media_id, 'dm_sender_title_fallback_DTitleFallback1');

    // Also verify entry.changes path preserves payload.title
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                sender: { id: 'sender_changes_title' },
                message: {
                  attachments: [
                    {
                      type: 'ig_reel',
                      payload: {
                        title: 'Changes event title fallback',
                        url: 'https://www.instagram.com/reel/DChangesTitle1/',
                      },
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    });
    const savedFromChanges = await Repository.getSavedItemByShortcode('DChangesTitle1', 'sender_changes_title');
    assert.ok(savedFromChanges, 'Changes reel should be saved for sender');
    assert.strictEqual(savedFromChanges.caption, 'Changes event title fallback');
    Repository.resetMemoryStoreForTests();
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    if (prevAnon !== undefined) process.env.SUPABASE_ANON_KEY = prevAnon;
    if (prevMetaToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = prevMetaToken;
    if (prevProxy !== undefined) process.env.METADATA_PROXY_URL = prevProxy;
  }
});

test('fetchReelMetadata supports Meta oEmbed fallback with code-10 cooldown and METADATA_PROXY_URL relay', async () => {
  const prevMetaToken = process.env.META_PAGE_ACCESS_TOKEN;
  const prevProxy = process.env.METADATA_PROXY_URL;
  const prevProxyToken = process.env.METADATA_PROXY_TOKEN;
  const originalFetch = globalThis.fetch;

  const { fetchReelMetadata, resetFeedMetaResolverStateForTests } = await import('../src/services/reelMetadataResolver.ts');

  try {
    // 1. Meta oEmbed success path
    resetFeedMetaResolverStateForTests();
    process.env.META_PAGE_ACCESS_TOKEN = 'test_oembed_token';
    delete process.env.METADATA_PROXY_URL;

    globalThis.fetch = (async (url: unknown) => {
      const target = String(url);
      if (target.includes('graph.facebook.com/v27.0/instagram_oembed')) {
        return new Response(
          JSON.stringify({
            author_name: 'OEmbedCreator',
            thumbnail_url: 'https://scontent.cdninstagram.com/v/thumb.jpg',
            title: 'Official oEmbed caption',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('<html><title>Login</title></html>', { status: 200 });
    }) as typeof fetch;

    const oEmbedMeta = await fetchReelMetadata('DOEmbedOk1', undefined, 'reel');
    assert.strictEqual(oEmbedMeta.username, 'oembedcreator');
    assert.strictEqual(oEmbedMeta.thumbnailUrl, 'https://scontent.cdninstagram.com/v/thumb.jpg');
    assert.strictEqual(oEmbedMeta.caption, 'Official oEmbed caption');
    assert.strictEqual(oEmbedMeta.isClips, null, 'oEmbed without EFG must not assume isClips from preferredPath');
    assert.strictEqual(oEmbedMeta.mediaKind, 'UNKNOWN');

    // 2. Meta oEmbed code-10 cooldown + METADATA_PROXY_URL relay fallback even after direct network error
    resetFeedMetaResolverStateForTests();
    process.env.METADATA_PROXY_URL = 'https://proxy.example.workers.dev/';
    process.env.METADATA_PROXY_TOKEN = 'secret_proxy_tok';
    let oEmbedCalls = 0;
    let proxyAuthHeader = '';

    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('graph.facebook.com/v27.0/instagram_oembed')) {
        oEmbedCalls++;
        return new Response(
          JSON.stringify({ error: { code: 10, message: 'Meta oEmbed Read requires review' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (target.startsWith('https://proxy.example.workers.dev/')) {
        proxyAuthHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
        return new Response(
          `<html><head>
            <meta property="og:url" content="https://www.instagram.com/relay_creator/reel/DProxyOk1/" />
            <meta property="og:title" content="Relay Creator (@relay_creator) on Instagram" />
            <meta property="og:image" content="https://scontent.cdninstagram.com/v/proxy_thumb.jpg" />
            <meta property="og:description" content="10 likes: &quot;Proxy caption&quot;." />
          </head></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      throw new TypeError('Simulated direct network timeout');
    }) as typeof fetch;

    const proxied1 = await fetchReelMetadata('DProxyOk1', undefined, 'reel');
    assert.strictEqual(proxied1.username, 'relay_creator');
    assert.strictEqual(proxied1.thumbnailUrl, 'https://scontent.cdninstagram.com/v/proxy_thumb.jpg');
    assert.strictEqual(proxyAuthHeader, 'Bearer secret_proxy_tok');
    assert.strictEqual(oEmbedCalls, 1);

    // Second call must skip oEmbed due to 1h cooldown after code 10
    await fetchReelMetadata('DProxyOk2', undefined, 'reel');
    assert.strictEqual(oEmbedCalls, 1, 'oEmbed should remain paused during cooldown after code 10');
  } finally {
    globalThis.fetch = originalFetch;
    resetFeedMetaResolverStateForTests();
    if (prevMetaToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = prevMetaToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    if (prevProxy !== undefined) process.env.METADATA_PROXY_URL = prevProxy;
    else delete process.env.METADATA_PROXY_URL;
    if (prevProxyToken !== undefined) process.env.METADATA_PROXY_TOKEN = prevProxyToken;
    else delete process.env.METADATA_PROXY_TOKEN;
  }
});

test('MetaInstagramBotService - parseCancelCommand, parseTargetedWatchedCommand, and isGreetingOrHelpMessage parsing', async () => {
  const {
    parseCancelCommand,
    parseTargetedWatchedCommand,
    isGreetingOrHelpMessage,
    formatBotHelpMessage,
  } = await import('../src/utils/reelMessages.ts');

  // Cancel commands
  assert.deepStrictEqual(parseCancelCommand('cancel'), { isCancelAddition: true, isCancelReminder: false });
  assert.deepStrictEqual(parseCancelCommand('undo'), { isCancelAddition: true, isCancelReminder: false });
  assert.deepStrictEqual(parseCancelCommand('undo that!'), { isCancelAddition: true, isCancelReminder: false });
  assert.deepStrictEqual(parseCancelCommand('remove that'), { isCancelAddition: true, isCancelReminder: false });
  assert.deepStrictEqual(parseCancelCommand('cancel reminder'), {
    isCancelAddition: false,
    isCancelReminder: true,
    targetCreator: undefined,
  });
  assert.deepStrictEqual(parseCancelCommand('stop reminder for @creator123'), {
    isCancelAddition: false,
    isCancelReminder: true,
    targetCreator: 'creator123',
  });
  assert.deepStrictEqual(parseCancelCommand('cancel reminder for ann'), {
    isCancelAddition: false,
    isCancelReminder: true,
    targetCreator: 'ann',
  });
  assert.deepStrictEqual(parseCancelCommand('cancel reminder for @ann.'), {
    isCancelAddition: false,
    isCancelReminder: true,
    targetCreator: 'ann',
  });
  assert.deepStrictEqual(parseCancelCommand('cancel reminder for a'), {
    isCancelAddition: false,
    isCancelReminder: true,
    invalidCreatorTarget: 'a',
  });
  assert.deepStrictEqual(parseCancelCommand('clear @badcreator'), {
    isCancelAddition: true,
    isCancelReminder: false,
    targetCreator: 'badcreator',
  });
  assert.deepStrictEqual(parseCancelCommand('clear ann'), {
    isCancelAddition: true,
    isCancelReminder: false,
    targetCreator: 'ann',
  });
  // Bulk commands should not be parsed as single cancel addition
  assert.strictEqual(parseCancelCommand('cancel all'), null);
  assert.strictEqual(parseCancelCommand('stop all'), null);
  assert.strictEqual(parseCancelCommand('stop reminders'), null);

  // Targeted watched commands
  assert.deepStrictEqual(parseTargetedWatchedCommand('watched @creator123'), { targetCreator: 'creator123' });
  assert.deepStrictEqual(parseTargetedWatchedCommand('watched ann'), { targetCreator: 'ann' });
  assert.deepStrictEqual(parseTargetedWatchedCommand('done @creator123'), { targetCreator: 'creator123' });
  assert.deepStrictEqual(parseTargetedWatchedCommand('mark @creator123 as watched'), { targetCreator: 'creator123' });
  assert.strictEqual(parseTargetedWatchedCommand('watched'), null);

  // Greetings and help: @mentions must NOT trigger greeting
  assert.strictEqual(isGreetingOrHelpMessage('@help'), false);
  assert.strictEqual(isGreetingOrHelpMessage('@hi'), false);

  // Greetings and help
  const greetings = [
    'hi', 'hello', 'hey', 'heya', 'yo', 'sup', 'wassup', "what's up", 'whats up',
    'bro', 'sup bro', 'hey buddy', 'sup dude', 'yo homie',
    'help', 'commands', 'command', 'instructions', 'guide', 'how to use',
    'what can you do', 'what do you do', 'how does this work',
    'hi!', 'hello?', 'yo...', 'hey bot', 'sup dude!'
  ];
  for (const g of greetings) {
    assert.strictEqual(isGreetingOrHelpMessage(g), true, `Expected "${g}" to be recognized as greeting or help`);
  }
  assert.strictEqual(isGreetingOrHelpMessage('https://instagram.com/reel/123'), false);
  assert.strictEqual(isGreetingOrHelpMessage('30m'), false);
  assert.strictEqual(isGreetingOrHelpMessage('watched'), false);

  // Help message length fits within single-bubble 950 char threshold
  const help = formatBotHelpMessage();
  assert.ok(help.length <= 950, `formatBotHelpMessage exceeds 950 chars: ${help.length}`);
  assert.ok(help.includes('Save & Reminders'));
  assert.ok(help.includes('cancel'));
  assert.ok(help.includes('vault'));
  assert.ok(help.includes('code'));
});

test('MetaInstagramBotService - greeting and help queries return unified help message', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();

  const service = new MetaInstagramBotService();
  const sentMessages: string[] = [];
  service.sendDirectMessage = async (_recipientId: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  try {
    const { formatBotGreetingMessage, formatBotHelpMessage } = await import('../src/utils/reelMessages.ts');
    const expectedGreeting = formatBotGreetingMessage();
    const expectedHelp = formatBotHelpMessage();

    // "hi" returns concise minimal greeting
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [{ sender: { id: 'sender_greeting_1' }, recipient: { id: 'page_123' }, timestamp: Date.now(), message: { mid: 'm1', text: 'hi' } }],
        },
      ],
    });
    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0], expectedGreeting);

    // "sup bro" returns concise minimal greeting
    sentMessages.length = 0;
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [{ sender: { id: 'sender_greeting_1' }, recipient: { id: 'page_123' }, timestamp: Date.now(), message: { mid: 'm2', text: 'sup bro' } }],
        },
      ],
    });
    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0], expectedGreeting);

    // "help" returns full command reference
    sentMessages.length = 0;
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [{ sender: { id: 'sender_greeting_1' }, recipient: { id: 'page_123' }, timestamp: Date.now(), message: { mid: 'm3', text: 'help' } }],
        },
      ],
    });
    assert.strictEqual(sentMessages.length, 1);
    assert.strictEqual(sentMessages[0], expectedHelp);
  } finally {
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
  }
});

test('MetaInstagramBotService - share debouncing unifies share-sheet attachment and duration text into one message', async (t) => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const service = new MetaInstagramBotService({ shareDebounceDelayMs: 60 });
  const sentMessages: string[] = [];
  service.sendDirectMessage = async (_recipientId: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  try {
    // Event 1: Share-sheet attachment arrives with no duration
    const payload1 = {
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_debounce_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_att_1',
                attachments: [
                  {
                    type: 'share',
                    payload: {
                      url: 'https://www.instagram.com/reel/DDebounce01/',
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    // Event 2: Accompanying text arrives 15ms later
    const payload2 = {
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_debounce_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'mid_txt_1',
                text: '20 seconds',
              },
            },
          ],
        },
      ],
    };

    await service.handleWebhookPayload(payload1);
    // At this moment, Event 1 is buffered, so no prompt was sent yet!
    assert.strictEqual(sentMessages.length, 0);

    // Advance controlled clock by 15ms (within 60ms debounce buffer)
    t.mock.timers.tick(15);
    await service.handleWebhookPayload(payload2);

    // Advance controlled clock past the debounce deadline
    t.mock.timers.tick(80);

    // Must have sent exactly 1 message combining addition confirmation + reminder confirmation
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes('Added to your Watch Later!'));
    assert.ok(sentMessages[0].includes('Reminder set for: 20 seconds'));
    assert.ok(!sentMessages[0].includes('When should I remind you to watch this?'));

    // Check DB state: reel is saved with 20 second reminder
    const saved = await Repository.getSavedItemByShortcode('DDebounce01', 'sender_debounce_1');
    assert.ok(saved);
    assert.strictEqual(saved.watch_status, 'watch_later');
    assert.strictEqual(saved.reminder_interval_seconds, 20);
  } finally {
    service.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    globalThis.fetch = originalFetch;
    t.mock.timers.reset();
  }
});

test('MetaInstagramBotService - duration delivered while share upsert is in flight applies cleanly without prompt', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

  const service = new MetaInstagramBotService({ shareDebounceDelayMs: 60 });
  const sentMessages: string[] = [];
  service.sendDirectMessage = async (_recipientId: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  const origUpsert = Repository.upsertSavedReel;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  let saveIntercepted = false;

  let notifySaveStarted!: () => void;
  const saveStarted = new Promise<void>((resolve) => {
    notifySaveStarted = resolve;
  });

  (Repository as any).upsertSavedReel = async function (...args: any[]) {
    if (!saveIntercepted && args[0]?.shortcode === 'DConcurrent01') {
      saveIntercepted = true;
      notifySaveStarted();
      await saveGate;
    }
    return origUpsert.apply(this, args as any);
  };

  let sharePromise: Promise<void> | undefined;
  try {
    const payload1 = {
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_conc_1' },
              message: {
                mid: 'mid.conc_share_1',
                attachments: [{ type: 'share', payload: { url: 'https://www.instagram.com/reel/DConcurrent01/' } }],
              },
            },
          ],
        },
      ],
    };

    const payload2 = {
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_conc_1' },
              message: {
                mid: 'mid.conc_dur_1',
                text: '45 seconds',
              },
            },
          ],
        },
      ],
    };

    sharePromise = service.handleWebhookPayload(payload1);
    await Promise.race([saveStarted, sharePromise]);
    assert.ok(saveIntercepted, 'share handler settled before the upsert was intercepted');
    await service.handleWebhookPayload(payload2);
    releaseSave();
    await sharePromise;

      service.clearTimersForTesting();

      const saved = await Repository.getSavedItemByShortcode('DConcurrent01', 'sender_conc_1');
      assert.ok(saved);
      assert.strictEqual(saved.watch_status, 'watch_later');
      assert.strictEqual(saved.reminder_interval_seconds, 45);
      assert.ok(saved.next_reminder_at);
      assert.ok(!sentMessages.some((msg) => msg.includes('When should I remind you to watch this?')));
    } finally {
      releaseSave();
      await sharePromise?.catch(() => {});
      (Repository as any).upsertSavedReel = origUpsert;
      service.clearTimersForTesting();
      Repository.resetMemoryStoreForTests();
      if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
      globalThis.fetch = originalFetch;
    }
});

test('MetaInstagramBotService - cancel command removes recently added reel from Watch Later', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

  const service = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
  const sentMessages: string[] = [];
  service.sendDirectMessage = async (_recipientId: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  try {
    // 1. Share a reel
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_cancel_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_cancel_add',
                text: 'https://www.instagram.com/reel/DCancelMe1/',
              },
            },
          ],
        },
      ],
    });

    const itemBeforeCancel = await Repository.getSavedItemByShortcode('DCancelMe1', 'sender_cancel_1');
    assert.ok(itemBeforeCancel);
    assert.strictEqual(itemBeforeCancel.watch_status, 'watch_later');

    // 2. User says "cancel"
    sentMessages.length = 0;
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_cancel_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_cancel_cmd',
                text: 'cancel',
              },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes('Cancelled! Removed'));

    // DB: item is completely deleted since is_saved_on_instagram === false
    const itemAfterCancel = await Repository.getSavedItemByShortcode('DCancelMe1', 'sender_cancel_1');
    assert.strictEqual(itemAfterCancel, null);
  } finally {
    service.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    globalThis.fetch = originalFetch;
  }
});

test('MetaInstagramBotService - cancel reminder clears reminder schedule while keeping item in Watch Later', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

  const service = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
  const sentMessages: string[] = [];
  service.sendDirectMessage = async (_recipientId: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  try {
    // 1. Share a reel with duration
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_rem_cancel_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_rem_add',
                text: 'https://www.instagram.com/reel/DRemCancel1/ 30m',
              },
            },
          ],
        },
      ],
    });

    const itemBefore = await Repository.getSavedItemByShortcode('DRemCancel1', 'sender_rem_cancel_1');
    assert.ok(itemBefore);
    assert.ok(itemBefore.next_reminder_at);

    // 2. User says "cancel reminder"
    sentMessages.length = 0;
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_rem_cancel_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_rem_cmd',
                text: 'cancel reminder',
              },
            },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes('Reminder cancelled'));
    assert.ok(sentMessages[0].includes('It will remain saved in your Watch Later list without alerts.'));

    // DB: item is still in Watch Later, but next_reminder_at is null
    const itemAfter = await Repository.getSavedItemByShortcode('DRemCancel1', 'sender_rem_cancel_1');
    assert.ok(itemAfter);
    assert.strictEqual(itemAfter.watch_status, 'watch_later');
    assert.strictEqual(itemAfter.next_reminder_at, null);
  } finally {
    service.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    globalThis.fetch = originalFetch;
  }
});

test('MetaInstagramBotService & Repository - creator commands use exact handle matching and avoid substring collisions', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();

  try {
    const creatorAnn = await Repository.upsertCreator({
      instagram_user_id: 'c_ann',
      username: 'ann',
      display_name: 'Ann Original',
    });
    const creatorAnna = await Repository.upsertCreator({
      instagram_user_id: 'c_anna',
      username: 'anna',
      display_name: 'Anna Other',
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'media_ann_1',
      shortcode: 'DShortAnn1',
      reel_url: 'https://instagram.com/reel/DShortAnn1/',
      creator_id: creatorAnn.id,
      taken_at: '2026-11-20T10:00:00Z',
      first_detected_at: '2026-11-20T10:00:00Z',
      save_order_rank: 1,
      instagram_sender_id: 'sender_handle_isolation',
      watch_status: 'watch_later',
      is_saved_on_instagram: false,
    });
    await Repository.upsertSavedReel({
      instagram_media_id: 'media_anna_1',
      shortcode: 'DShortAnna1',
      reel_url: 'https://instagram.com/reel/DShortAnna1/',
      creator_id: creatorAnna.id,
      taken_at: '2026-11-20T10:00:00Z',
      first_detected_at: '2026-11-20T10:00:00Z',
      save_order_rank: 2,
      instagram_sender_id: 'sender_handle_isolation',
      watch_status: 'watch_later',
      is_saved_on_instagram: false,
    });

    // Clear only @ann
    const clearResult = await Repository.clearWatchLaterForCreator('sender_handle_isolation', 'ann');
    assert.strictEqual(clearResult.clearedReels.length, 1);
    assert.strictEqual(clearResult.clearedReels[0].shortcode, 'DShortAnn1');

    // Ann's reel must be completely removed from the sender's Watch Later
    const annReel = await Repository.getSavedItemByShortcode('DShortAnn1', 'sender_handle_isolation');
    assert.strictEqual(annReel, null);

    // Anna's reel must still be preserved in Watch Later
    const annaReel = await Repository.getSavedItemByShortcode('DShortAnna1', 'sender_handle_isolation');
    assert.ok(annaReel);
    assert.strictEqual(annaReel.watch_status, 'watch_later');
  } finally {
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) {
      process.env.SUPABASE_URL = prevUrl;
    }
  }
});

test('MetaInstagramBotService - consecutive shares flush prior pending prompt without dropping it', async (t) => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const service = new MetaInstagramBotService({ shareDebounceDelayMs: 200 });
  const sentMessages: string[] = [];
  service.sendDirectMessage = async (_recipientId: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  try {
    const c1 = await Repository.upsertCreator({
      instagram_user_id: 'c_consec_1',
      username: 'creator_first',
      display_name: 'Creator First',
    });
    const c2 = await Repository.upsertCreator({
      instagram_user_id: 'c_consec_2',
      username: 'creator_second',
      display_name: 'Creator Second',
    });
    await Repository.upsertSavedReel({
      instagram_media_id: 'm_consec_1',
      shortcode: 'DConsec1',
      reel_url: 'https://instagram.com/reel/DConsec1/',
      creator_id: c1.id,
      taken_at: '2026-11-20T10:00:00Z',
      first_detected_at: '2026-11-20T10:00:00Z',
      save_order_rank: 1,
      instagram_sender_id: 'sender_consec_1',
      watch_status: 'watch_later',
      is_saved_on_instagram: false,
    });
    await Repository.upsertSavedReel({
      instagram_media_id: 'm_consec_2',
      shortcode: 'DConsec2',
      reel_url: 'https://instagram.com/reel/DConsec2/',
      creator_id: c2.id,
      taken_at: '2026-11-20T10:00:00Z',
      first_detected_at: '2026-11-20T10:00:00Z',
      save_order_rank: 2,
      instagram_sender_id: 'sender_consec_1',
      watch_status: 'watch_later',
      is_saved_on_instagram: false,
    });

    // Share Reel 1
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_consec_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_consec_1',
                attachments: [{ type: 'share', payload: { url: 'https://instagram.com/reel/DConsec1/' } }],
              },
            },
          ],
        },
      ],
    });

    // Assert that the first prompt is still pending debounce before the second share
    assert.strictEqual(sentMessages.length, 0);

    // Share Reel 2 immediately while Reel 1 is pending debounce
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_consec_1' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_consec_2',
                attachments: [{ type: 'share', payload: { url: 'https://instagram.com/reel/DConsec2/' } }],
              },
            },
          ],
        },
      ],
    });

    // Reel 1's prompt must have been flushed immediately when Reel 2 arrived without time advancing
    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].includes('@creator_first'));

    // Advance mock timers to let Reel 2 debounce settle
    t.mock.timers.tick(250);
    await new Promise((resolve) => setImmediate(resolve));

    // Now Reel 2's prompt must also have been sent
    assert.strictEqual(sentMessages.length, 2);
    assert.ok(sentMessages[1].includes('@creator_second'));
  } finally {
    service.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    globalThis.fetch = originalFetch;
    t.mock.timers.reset();
  }
});

test('MetaInstagramBotService - cancel reminder for handle containing time keyword reaches cancel handler instead of scheduling duration', async (t) => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const service = new MetaInstagramBotService({ shareDebounceDelayMs: 200 });
  const sentMessages: string[] = [];
  service.sendDirectMessage = async (_recipientId: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  try {
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'c_tomorrow',
      username: 'tomorrowland',
      display_name: 'Tomorrowland',
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'media_tomorrow_1',
      shortcode: 'DTomorrow1',
      reel_url: 'https://instagram.com/reel/DTomorrow1/',
      creator_id: creator.id,
      taken_at: '2026-11-20T10:00:00Z',
      first_detected_at: '2026-11-20T10:00:00Z',
      save_order_rank: 1,
      instagram_sender_id: 'sender_tomorrow_cmd',
      watch_status: 'watch_later',
      next_reminder_at: '2026-11-25T10:00:00Z',
      is_saved_on_instagram: false,
    });

    // Share a new reel (it enters debounce)
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_tomorrow_cmd' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_share_new',
                attachments: [{ type: 'share', payload: { url: 'https://instagram.com/reel/DNewShare1/' } }],
              },
            },
          ],
        },
      ],
    });

    // Hold mock clock before debounce deadline and send "cancel reminder for @tomorrowland"
    assert.strictEqual(sentMessages.length, 0);
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: Date.now(),
          messaging: [
            {
              sender: { id: 'sender_tomorrow_cmd' },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: {
                mid: 'm_cancel_tomorrow',
                text: 'cancel reminder for @tomorrowland',
              },
            },
          ],
        },
      ],
    });

    // Must flush pending prompt for the new share AND confirm cancellation without time advancing
    assert.strictEqual(sentMessages.length, 2);
    assert.ok(sentMessages[0].includes('Added to your Watch Later!'));
    assert.ok(sentMessages[1].includes('Reminder cancelled for @tomorrowland'));

    const updated = await Repository.getSavedItemByShortcode('DTomorrow1', 'sender_tomorrow_cmd');
    assert.ok(updated);
    assert.strictEqual(updated.next_reminder_at, null);
  } finally {
    service.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    globalThis.fetch = originalFetch;
    t.mock.timers.reset();
  }
});

test('MetaInstagramBotService - creator watched & clear commands accept trailing punctuation and reject invalid targets safely', async (t) => {
  const { Repository } = await import('../src/db/repository.ts');
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 404 });

  const service = new MetaInstagramBotService();
  const sentMessages: string[] = [];
  (service as any).sendDirectMessage = async (_to: string, text: string) => {
    sentMessages.push(text);
    return true;
  };

  try {
    Repository.resetMemoryStoreForTests();
    const sender = 'punct_test_sender';

    const creatorAnn = await Repository.upsertCreator({
      instagram_user_id: 'c_ann',
      username: 'ann',
      display_name: 'Ann',
    });
    const creatorAnna = await Repository.upsertCreator({
      instagram_user_id: 'c_anna',
      username: 'anna',
      display_name: 'Anna',
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'm_ann_1',
      shortcode: 'DAnn1',
      reel_url: 'https://instagram.com/reel/DAnn1/',
      creator_id: creatorAnn.id,
      instagram_sender_id: sender,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 3600000).toISOString(),
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'm_anna_1',
      shortcode: 'DAnna1',
      reel_url: 'https://instagram.com/reel/DAnna1/',
      creator_id: creatorAnna.id,
      instagram_sender_id: sender,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 3600000).toISOString(),
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 2,
    });

    // 1. Send "watched @ann," (with trailing comma)
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: 0,
          messaging: [
            {
              sender: { id: sender },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: { mid: 'm_punct_1', text: 'watched @ann,' },
            },
          ],
        },
      ],
    });

    assert.ok(sentMessages[0].includes('Marked 1 item(s) by @ann as watched'));
    const annReel = await Repository.getSavedItemByShortcode('DAnn1', sender);
    const annaReel = await Repository.getSavedItemByShortcode('DAnna1', sender);
    assert.strictEqual(annReel?.watch_status, 'watched');
    assert.strictEqual(annaReel?.watch_status, 'watch_later'); // Anna remains unwatched!

    // 2. Send invalid creator target: "watched @invalid---name"
    await service.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          id: 'page_123',
          time: 0,
          messaging: [
            {
              sender: { id: sender },
              recipient: { id: 'page_123' },
              timestamp: Date.now(),
              message: { mid: 'm_punct_2', text: 'watched @invalid---name' },
            },
          ],
        },
      ],
    });

    assert.ok(sentMessages[1].includes('Could not find a valid creator username'));
    const annaReelAfter = await Repository.getSavedItemByShortcode('DAnna1', sender);
    assert.strictEqual(annaReelAfter?.watch_status, 'watch_later'); // Anna STILL remains unwatched!
  } finally {
    service.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    globalThis.fetch = originalFetch;
  }
});

test('Repository - creator filter scoping fallback, markWatched completed exclusion, and safe promotion revert', async (t) => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;

  t.mock.timers.enable({ apis: ['Date'] });

  try {
    Repository.resetMemoryStoreForTests();

    const sender = 'sender_filter_test';
    const creatorAnn = await Repository.upsertCreator({
      instagram_user_id: 'c_ann_scope',
      username: 'ann',
      display_name: 'Ann',
    });
    const creatorAnna = await Repository.upsertCreator({
      instagram_user_id: 'c_anna_scope',
      username: 'anna',
      display_name: 'Anna',
    });

    // Sender owns reel from Ann
    const reelAnn = await Repository.upsertSavedReel({
      instagram_media_id: 'm_ann_scope',
      shortcode: 'AnnScope',
      reel_url: 'https://instagram.com/reel/AnnScope/',
      creator_id: creatorAnn.id,
      instagram_sender_id: sender,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 3600000).toISOString(),
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
    });

    // Unattributed reel from Anna
    const reelAnna = await Repository.upsertSavedReel({
      instagram_media_id: 'm_anna_scope',
      shortcode: 'AnnaScope',
      reel_url: 'https://instagram.com/reel/AnnaScope/',
      creator_id: creatorAnna.id,
      instagram_sender_id: undefined,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 3600000).toISOString(),
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 2,
    });

    // 1. cancelReminderForSender: sender targets creator 'anna' (owned is 'ann', unattributed is 'anna')
    // Candidate filtering by creator must occur BEFORE deciding whether to use unattributed fallback
    const cancelReminderRes = await Repository.cancelReminderForSender(sender, {
      targetCreator: 'anna',
      includeUnattributedFallback: true,
    });
    assert.ok(cancelReminderRes, 'Expected unattributed reminder for anna to be cancelled');
    assert.strictEqual(cancelReminderRes.updatedReel.id, reelAnna.id);
    assert.strictEqual(cancelReminderRes.updatedReel.next_reminder_at, null);

    // Ann's reminder should remain active
    const freshAnn = await Repository.getSavedItemById(reelAnn.id);
    assert.ok(freshAnn?.next_reminder_at, 'Ann reminder should still be active');

    // 2. cancelRecentAdditionForSender: same scoping check
    const cancelAdditionRes = await Repository.cancelRecentAdditionForSender(sender, {
      targetCreator: 'anna',
      includeUnattributedFallback: true,
    });
    assert.ok(cancelAdditionRes, 'Expected unattributed addition for anna to be cancelled');
    assert.strictEqual(cancelAdditionRes.cancelledReel.id, reelAnna.id);

    // 3. markWatchedForCreator: completedReelIds exclusion
    const r1 = await Repository.upsertSavedReel({
      instagram_media_id: 'm_r1',
      shortcode: 'R1Code',
      reel_url: 'https://instagram.com/reel/R1Code/',
      creator_id: creatorAnn.id,
      instagram_sender_id: sender,
      watch_status: 'watch_later',
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 3,
    });
    const r2 = await Repository.upsertSavedReel({
      instagram_media_id: 'm_r2',
      shortcode: 'R2Code',
      reel_url: 'https://instagram.com/reel/R2Code/',
      creator_id: creatorAnn.id,
      instagram_sender_id: sender,
      watch_status: 'watch_later',
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 4,
    });

    const completedIds = [r1.id];
    const markRes = await Repository.markWatchedForCreator(sender, 'ann', {
      completedReelIds: completedIds,
    });
    // r1 was already in completedReelIds, so only remaining Watch Later reels for Ann (reelAnn and r2) are mutated
    assert.strictEqual(markRes.totalMarkedCount, 3); // 1 completed + 2 newly marked
    assert.strictEqual(markRes.updatedReels.some((r) => r.id === r1.id), false); // r1 not mutated again

    // 4. clearWatchLaterForCreator: safe promotion revert
    const botReel = await Repository.upsertSavedReel({
      instagram_media_id: 'm_bot_promo',
      shortcode: 'BotPromo',
      reel_url: 'https://instagram.com/reel/BotPromo/',
      creator_id: creatorAnna.id,
      instagram_sender_id: sender,
      watch_status: 'watch_later',
      is_saved_on_instagram: false,
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 5,
    });

    const pinnedClearState = {
      toDeleteIds: [botReel.id],
      toRevertIds: [],
      reels: [botReel],
      deletedIds: [] as string[],
      revertedIds: [] as string[],
      targetUpdatedAts: { [botReel.id]: botReel.updated_at || botReel.created_at || '' },
    };

    // Advance controlled clock before promoting to guarantee updated_at differs from pinned version
    t.mock.timers.tick(2000);

    // Simulate archive promotion in between pin and clear execution
    await Repository.upsertSavedReel({
      instagram_media_id: 'm_bot_promo',
      shortcode: 'BotPromo',
      reel_url: 'https://instagram.com/reel/BotPromo/',
      creator_id: creatorAnna.id,
      instagram_sender_id: sender,
      watch_status: 'watch_later',
      is_saved_on_instagram: true,
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 5,
    });

    const clearRes = await Repository.clearWatchLaterForCreator(sender, 'anna', {
      pinnedState: pinnedClearState,
    });
    assert.strictEqual(clearRes.clearedReels.length, 1);
    const cleared = await Repository.getSavedItemById(botReel.id);
    assert.strictEqual(cleared?.watch_status, 'unwatched', 'Promoted reel must be reverted to unwatched, not deleted');
  } finally {
    t.mock.timers.reset();
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
  }
});

test('Routing and Undo - done posts search routing and addition-order undo selection', async () => {
  // 1. parseTargetedWatchedCommand returns null for done posts/reels
  assert.strictEqual(parseTargetedWatchedCommand('done posts'), null);
  assert.strictEqual(parseTargetedWatchedCommand('done reels'), null);
  assert.strictEqual(parseTargetedWatchedCommand('watched posts'), null);

  // 2. extractCreatorQueryWithFilter routes done posts to creator search
  const extracted = extractCreatorQueryWithFilter('done posts');
  assert.deepStrictEqual(extracted, { username: 'done', mediaFilter: 'post' });

  // 3. cancelRecentAdditionForSender chooses most recently added item (created_at DESC), not archive rank
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;

  try {
    Repository.resetMemoryStoreForTests();
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'c_undo_order',
      username: 'undo_artist',
      display_name: 'Undo Artist',
    });

    // Older item added first, but with higher archive rank
    await Repository.upsertSavedReel({
      instagram_media_id: 'm_undo_older',
      shortcode: 'UndoOlder',
      reel_url: 'https://instagram.com/reel/UndoOlder/',
      creator_id: creator.id,
      instagram_sender_id: 'undo_user',
      watch_status: 'watch_later',
      is_saved_on_instagram: false,
      created_at: '2026-11-20T10:00:00Z',
      taken_at: '2026-11-20T10:00:00Z',
      first_detected_at: '2026-11-20T10:00:00Z',
      save_order_rank: 10,
    });

    // Newer item added second, with lower archive rank
    const newerReel = await Repository.upsertSavedReel({
      instagram_media_id: 'm_undo_newer',
      shortcode: 'UndoNewer',
      reel_url: 'https://instagram.com/reel/UndoNewer/',
      creator_id: creator.id,
      instagram_sender_id: 'undo_user',
      watch_status: 'watch_later',
      is_saved_on_instagram: false,
      created_at: '2026-11-21T10:00:00Z',
      taken_at: '2026-11-21T10:00:00Z',
      first_detected_at: '2026-11-21T10:00:00Z',
      save_order_rank: 1,
    });

    const undone = await Repository.cancelRecentAdditionForSender('undo_user');
    assert.ok(undone);
    assert.strictEqual(undone.cancelledReel.id, newerReel.id, 'Must cancel the most recently added item, ignoring archive rank');
  } finally {
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
  }
});

test('parseCancelCommand strips trailing punctuation and matches creator queries', () => {
  const p1 = parseCancelCommand('clear @ykittois.');
  assert.ok(p1);
  assert.strictEqual(p1.isCancelAddition, true);
  assert.strictEqual(p1.targetCreator, 'ykittois');

  const p2 = parseCancelCommand('clear @ykittois,');
  assert.ok(p2);
  assert.strictEqual(p2.targetCreator, 'ykittois');

  const p3 = parseCancelCommand('cancel reminder for @ykittois.');
  assert.ok(p3);
  assert.strictEqual(p3.isCancelReminder, true);
  assert.strictEqual(p3.targetCreator, 'ykittois');
});

test('Repository.updateReminderSchedule guards recurring intervals with expectedIntervalHours & expectedIntervalSeconds', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  delete process.env.SUPABASE_URL;
  try {
    Repository.resetMemoryStoreForTests();
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'c_interval_guard',
      username: 'interval_guard',
    });
    const reel = await Repository.upsertSavedReel({
      instagram_media_id: 'm_interval_guard',
      shortcode: 'IntGuard1',
      reel_url: 'https://instagram.com/reel/IntGuard1/',
      creator_id: creator.id,
      instagram_sender_id: 'interval_user',
      watch_status: 'watch_later',
      reminder_interval_seconds: 7200,
      reminder_interval_hours: 2,
      next_reminder_at: '2026-11-21T12:00:00Z',
    });
    assert.ok(reel);

    // Mismatched expectedIntervalSeconds returns false
    const okWrongSec = await Repository.updateReminderSchedule(
      reel.id,
      '2026-11-21T14:00:00Z',
      3600,
      { expectedIntervalSeconds: 3600 }
    );
    assert.strictEqual(okWrongSec, false);

    // Mismatched expectedIntervalHours returns false
    const okWrongHrs = await Repository.updateReminderSchedule(
      reel.id,
      '2026-11-21T14:00:00Z',
      3600,
      { expectedIntervalHours: 1 }
    );
    assert.strictEqual(okWrongHrs, false);

    // Matching expectations returns true
    const okMatching = await Repository.updateReminderSchedule(
      reel.id,
      '2026-11-21T14:00:00Z',
      3600,
      { expectedIntervalSeconds: 7200, expectedIntervalHours: 2 }
    );
    assert.strictEqual(okMatching, true);
  } finally {
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
  }
});

test('MetaInstagramBotService - reshares distinguish active Watch Later items ("Already added") vs watched items re-entering Watch Later ("Added to")', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevAnonKey = process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;

  const originalFetch = globalThis.fetch;
  const { Repository } = await import('../src/db/repository.ts');
  try {
    Repository.resetMemoryStoreForTests();
    globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

    const sentMessages: Array<{ recipientId: string; text: string }> = [];
    const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
    bot.sendDirectMessage = async (recipientId: string, text: string) => {
      sentMessages.push({ recipientId, text });
      return true;
    };

    const senderId = 'sender_reshare_test';

    // 1. First-time share of a Reel: enters Watch Later as a new item
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: 'https://www.instagram.com/reel/DReshareReel1/' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🎬 Added to your Watch Later!'), `Got: ${sentMessages[0].text}`);
    assert.ok(sentMessages[0].text.includes('When should I remind you to watch this?'));

    const item1 = await Repository.getSavedItemByShortcode('DReshareReel1', senderId);
    assert.ok(item1);
    assert.strictEqual(item1.watch_status, 'watch_later');

    // 2. Resharing the exact same Reel while it is still in Watch Later:
    // Bot must say "Already added to your Watch Later!" and offer to set/update a reminder
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: 'https://www.instagram.com/reel/DReshareReel1/' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🎬 Already added to your Watch Later!'), `Got: ${sentMessages[0].text}`);
    assert.ok(
      sentMessages[0].text.includes('No active reminder is set for this item') ||
      sentMessages[0].text.includes('Reminder is currently set for:'),
      `Got: ${sentMessages[0].text}`
    );

    // Responding to the prompt with a time updates the reminder
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: '2h' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /Reminder updated for: 2 hours/);

    const item1Updated = await Repository.getSavedItemByShortcode('DReshareReel1', senderId);
    assert.strictEqual(item1Updated?.reminder_interval_seconds, 7200);

    // 3. Resharing with duration in the message directly:
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: 'https://www.instagram.com/reel/DReshareReel1/ 3h' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🎬 Already added to your Watch Later!'), `Got: ${sentMessages[0].text}`);
    assert.ok(sentMessages[0].text.includes('⏰ Reminder updated for: 3 hours'), `Got: ${sentMessages[0].text}`);

    const item1ThreeHrs = await Repository.getSavedItemByShortcode('DReshareReel1', senderId);
    assert.strictEqual(item1ThreeHrs?.reminder_interval_seconds, 10800);

    // 4. Marking as watched: leaves Watch Later
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: 'watched' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('Marked'), `Got: ${sentMessages[0].text}`);
    assert.ok(sentMessages[0].text.includes('watched'), `Got: ${sentMessages[0].text}`);

    const item1Watched = await Repository.getSavedItemByShortcode('DReshareReel1', senderId);
    assert.strictEqual(item1Watched?.watch_status, 'watched');

    // 5. Resharing AFTER being marked watched: re-enters Watch Later as a newly added item
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: 'https://www.instagram.com/reel/DReshareReel1/ 30m' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🎬 Added to your Watch Later!'), `Got: ${sentMessages[0].text}`);
    assert.ok(sentMessages[0].text.includes('⏰ Reminder set for: 30 minutes'), `Got: ${sentMessages[0].text}`);

    const item1ReAdded = await Repository.getSavedItemByShortcode('DReshareReel1', senderId);
    assert.strictEqual(item1ReAdded?.watch_status, 'watch_later');
    assert.strictEqual(item1ReAdded?.reminder_interval_seconds, 1800);

    // 6. Post reshare parity:
    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: 'https://www.instagram.com/p/DResharePost1/' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🖼️ Added post to your Watch Later!'), `Got: ${sentMessages[0].text}`);

    sentMessages.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: senderId }, message: { text: 'https://www.instagram.com/p/DResharePost1/' } },
          ],
        },
      ],
    });

    assert.strictEqual(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('🖼️ Already added to your Watch Later!'), `Got: ${sentMessages[0].text}`);
  } finally {
    globalThis.fetch = originalFetch;
    Repository.resetMemoryStoreForTests();
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevServiceKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
    if (prevAnonKey !== undefined) process.env.SUPABASE_ANON_KEY = prevAnonKey;
  }
});

test('MetaInstagramBotService retains reshare wording after an attachment prompt flushes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  Repository.resetMemoryStoreForTests();
  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 60 });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  t.after(() => {
    bot.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
  });

  const senderId = 'sender_flushed_reshare';
  const url = 'https://www.instagram.com/reel/DFlushedReshare/';
  const replies: string[] = [];
  let receivePrompt: ((text: string) => void) | undefined;
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    receivePrompt?.(text);
    return true;
  };
  const share = async () => {
    replies.length = 0;
    const prompt = new Promise<string>((resolve) => { receivePrompt = resolve; });
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message: { attachments: [{ type: 'share', payload: { url } }] } }] }],
    });
    assert.strictEqual(replies.length, 0);
    t.mock.timers.tick(60);
    const text = await prompt;
    receivePrompt = undefined;
    return text;
  };

  const replyWithTime = async (text: string) => {
    replies.length = 0;
    await bot.handleWebhookPayload({ object: 'instagram', entry: [{ messaging: [{ sender: { id: senderId }, message: { text } }] }] });
    assert.strictEqual(replies.length, 1);
    return replies[0];
  };

  assert.match(await share(), /🎬 Added to your Watch Later!/);
  assert.match(await replyWithTime('30m'), /Reminder set for/);
  assert.match(await share(), /Already added to your Watch Later!/);
  assert.match(await replyWithTime('2h'), /Reminder updated for: 2 hours/);
  assert.strictEqual((await Repository.getSavedItemByShortcode('DFlushedReshare', senderId))?.reminder_interval_seconds, 7200);
  assert.match(await replyWithTime('3h'), /Reminder set for/);
});

test('formatBotHelpMessage uses non-linking @[creator] placeholders and fits within Instagram DM limits', () => {
  const helpMsg = formatBotHelpMessage();
  assert.ok(!helpMsg.includes('@creator'), 'Help message must not contain live @creator mention');
  assert.ok(helpMsg.includes('@[creator]'), 'Help message should use non-mentionable @[creator] placeholder');
  assert.ok(helpMsg.length <= 950, `Help message length ${helpMsg.length} exceeds 950-character single-bubble threshold`);
});

test('Creator query and command parsers accept bracketed @[username] syntax', () => {
  assert.strictEqual(extractCreatorQuery('@[oliver_stotts]'), 'oliver_stotts');
  assert.strictEqual(extractCreatorQuery('@<oliver_stotts>'), 'oliver_stotts');
  assert.deepStrictEqual(extractCreatorQueryWithFilter('reels by @[oliver_stotts]'), {
    username: 'oliver_stotts',
    mediaFilter: 'reel',
  });

  const cancelAddition = parseCancelCommand('clear @[oliver_stotts]');
  assert.deepStrictEqual(cancelAddition, {
    isCancelAddition: true,
    isCancelReminder: false,
    targetCreator: 'oliver_stotts',
  });

  const cancelReminder = parseCancelCommand('cancel reminder for @[oliver_stotts]');
  assert.deepStrictEqual(cancelReminder, {
    isCancelAddition: false,
    isCancelReminder: true,
    targetCreator: 'oliver_stotts',
  });

  const targetedWatched = parseTargetedWatchedCommand('watched @[oliver_stotts]');
  assert.deepStrictEqual(targetedWatched, {
    targetCreator: 'oliver_stotts',
  });

  // Verify parseWatchedStopCommand excludes bracketed creator handles like @[done]
  assert.deepStrictEqual(parseWatchedStopCommand('reels by @[done]'), { isCommand: false, markAll: false });
  assert.deepStrictEqual(parseWatchedStopCommand('done'), { isCommand: true, markAll: false });
});

test('MetaInstagramBotService - resolveMediaPermalinkFromId resolves canonical permalink or falls back gracefully', async (t) => {
  const bot = new MetaInstagramBotService();
  (bot as any).accessToken = 'test_token';

  // 1. Graph API succeeds with permalink
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (String(url).includes('18120410743994731')) {
      return new Response(
        JSON.stringify({
          permalink: 'https://www.instagram.com/p/C-ResolvedShortcode/',
          shortcode: 'C-ResolvedShortcode',
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ error: { message: 'Unsupported get request' } }), { status: 400 });
  });

  const resolved = await bot.resolveMediaPermalinkFromId('18120410743994731');
  assert.strictEqual(resolved, 'https://www.instagram.com/p/C-ResolvedShortcode/');

  // 2. Graph API fails or returns 400 (e.g. third-party permissions)
  const failed = await bot.resolveMediaPermalinkFromId('unauthorized_id');
  assert.strictEqual(failed, null);
});

test('MetaInstagramBotService processes ig_post attachment format (payload.ig_post_media_id + CDN url)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  Repository.resetMemoryStoreForTests();
  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 60 });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  t.after(() => {
    bot.clearTimersForTesting();
    Repository.resetMemoryStoreForTests();
  });

  const senderId = 'sender_ig_post_user';
  const replies: string[] = [];
  let receivePrompt: ((text: string) => void) | undefined;
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    receivePrompt?.(text);
    return true;
  };

  const promptPromise = new Promise<string>((resolve) => { receivePrompt = resolve; });
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: {
              attachments: [
                {
                  type: 'ig_post',
                  payload: {
                    ig_post_media_id: '18120410743994731',
                    title: 'Relive the journey before you experience the epic conclusion. Dune: Part One & Two return to cinemas.',
                    url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=18120410743994731&signature=mock_sig',
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  t.mock.timers.tick(60);
  const prompt = await promptPromise;
  assert.ok(
    prompt.includes('Added post to your Watch Later!') || prompt.includes('Added to your Watch Later!'),
    `Got unexpected prompt: ${prompt}`
  );
  assert.ok(prompt.includes('When should I remind you to'));

  const saved = await Repository.getSavedItemByShortcode('18120410743994731', senderId);
  assert.ok(saved, 'Post must be saved in database');
  assert.strictEqual(saved.media_type, 'post');
  assert.strictEqual(saved.caption, 'Relive the journey before you experience the epic conclusion. Dune: Part One & Two return to cinemas.');
  assert.strictEqual(saved.thumbnail_url, 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=18120410743994731&signature=mock_sig');
});

test('MetaInstagramBotService rejects unresolvable share attachments with friendly notice rather than welcome message', async (t) => {
  Repository.resetMemoryStoreForTests();
  const bot = new MetaInstagramBotService();
  t.after(() => {
    Repository.resetMemoryStoreForTests();
  });

  const senderId = 'sender_unresolvable_share';
  const replies: string[] = [];
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    return true;
  };

  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: {
              attachments: [
                {
                  type: 'share',
                  payload: {
                    unsupported_field: true,
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes("I couldn't access that shared item"), `Expected access error, got: ${replies[0]}`);
  assert.ok(!replies[0].includes('Welcome to Reeler'), 'Must not send welcome message on broken share');
});

test('MetaInstagramBotService distinguishes existing users from first-time users on unrecognized input', async (t) => {
  Repository.resetMemoryStoreForTests();
  const bot = new MetaInstagramBotService();
  t.after(() => {
    Repository.resetMemoryStoreForTests();
  });

  const replies: string[] = [];
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    return true;
  };

  // 1. First-time user sending unrecognized text gets full welcome/help instructions
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'brand_new_sender' },
            message: { text: 'random unrecognized message' },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Welcome to Reeler.') && replies[0].includes('Reply "help" anytime'), `Expected welcome, got: ${replies[0]}`);
  replies.length = 0;

  // 2. Active user with saved item sending unrecognized text gets concise command reminder
  const creator = await Repository.upsertCreator({
    instagram_user_id: 'creator_active',
    username: 'active_creator',
    display_name: 'Active Creator',
  });
  await Repository.upsertSavedReel({
    instagram_media_id: 'dm_active_sender_D123',
    shortcode: 'DActive123',
    reel_url: 'https://www.instagram.com/reel/DActive123/',
    creator_id: creator.id,
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    save_order_rank: 1,
    instagram_sender_id: 'active_sender',
  });

  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'active_sender' },
            message: { text: 'random unrecognized message' },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes("I didn't recognize that command"), `Expected unrecognized notice, got: ${replies[0]}`);
  assert.ok(!replies[0].includes('Welcome to Reeler! Your Reels & Posts Vault.'), 'Active user must not receive welcome greeting');
});

test('MetaInstagramBotService - Path A: reshares preserve scheduled reminder time, display current time, and allow duration updates', async () => {
  await withIsolatedMemoryStore(async () => {
  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
  const replies: string[] = [];
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    return true;
  };

  const senderId = 'sender_path_a_test';
  await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

  const creator = await Repository.upsertCreator({
    instagram_user_id: 'wb_india_123',
    username: 'warnerbrosindia',
    display_name: 'Warner Bros India',
  });

  const scheduledIso = new Date(Date.now() + 3600 * 1000 * 5).toISOString(); // 5 hours in future
  const reel = await Repository.upsertSavedReel({
    instagram_media_id: 'wb_post_dune_123',
    shortcode: 'DuneWB123',
    reel_url: 'https://www.instagram.com/p/DuneWB123/',
    media_type: 'post',
    creator_id: creator.id,
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    save_order_rank: 1,
    watch_status: 'watch_later',
    reminder_interval_seconds: 18000,
    next_reminder_at: scheduledIso,
    awaiting_reminder_choice_until: null,
    instagram_sender_id: senderId,
  });

  // User reshares the exact post without duration in text
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: {
              text: 'https://www.instagram.com/p/DuneWB123/',
            },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('🖼️ Already added to your Watch Later!'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('warnerbrosindia'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('⏰ Reminder is currently set for:'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('Reply with a new time'), `Got: ${replies[0]}`);

  // Crucial check: schedule MUST be preserved and not wiped or reset to 10h from now!
  const reelAfterReshare = await Repository.getSavedItemById(reel!.id);
  assert.strictEqual(reelAfterReshare?.next_reminder_at, scheduledIso);
  assert.strictEqual(reelAfterReshare?.awaiting_reminder_choice_until, null);

  // Now user replies with new duration "2h"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: {
              text: '2h',
            },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: 2 hours'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('warnerbrosindia'), `Got: ${replies[0]}`);

  const reelAfterUpdate = await Repository.getSavedItemById(reel!.id);
  assert.strictEqual(reelAfterUpdate?.reminder_interval_seconds, 7200);
  });
});

test('MetaInstagramBotService - Path A: reshares of item without active reminder inform user and allow setting one', async () => {
  await withIsolatedMemoryStore(async () => {
  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
  const replies: string[] = [];
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    return true;
  };

  const senderId = 'sender_path_a_no_rem';
  const creator = await Repository.upsertCreator({
    instagram_user_id: 'creator_no_rem_1',
    username: 'peaceful_creator',
  });

  const reel = await Repository.upsertSavedReel({
    instagram_media_id: 'peaceful_post_1',
    shortcode: 'Peaceful1',
    reel_url: 'https://www.instagram.com/reel/Peaceful1/',
    media_type: 'reel',
    creator_id: creator.id,
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    save_order_rank: 1,
    watch_status: 'watch_later',
    next_reminder_at: null,
    awaiting_reminder_choice_until: null,
    instagram_sender_id: senderId,
  });

  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: {
              text: 'https://www.instagram.com/reel/Peaceful1/',
            },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('🎬 Already added to your Watch Later!'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('⏰ No active reminder is set for this item.'), `Got: ${replies[0]}`);

  // User sets duration to "30m"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: {
              text: '30m',
            },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder set for') || replies[0].includes('⏰ Reminder updated for'), `Got: ${replies[0]}`);
  const reelAfter = await Repository.getSavedItemById(reel!.id);
  assert.strictEqual(reelAfter?.reminder_interval_seconds, 1800);
  });
});

test('MetaInstagramBotService - Path B: creator-targeted reminder update commands', async () => {
  await withIsolatedMemoryStore(async () => {
  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
  const replies: string[] = [];
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    return true;
  };

  const senderId = 'sender_path_b_test';
  await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

  const wbCreator = await Repository.upsertCreator({
    instagram_user_id: 'wb_user_456',
    username: 'warnerbrosindia',
  });
  const marvelCreator = await Repository.upsertCreator({
    instagram_user_id: 'marvel_user_789',
    username: 'marvelstudios',
  });

  const wbReel = await Repository.upsertSavedReel({
    instagram_media_id: 'wb_reel_456',
    shortcode: 'DWB456',
    reel_url: 'https://www.instagram.com/reel/DWB456/',
    creator_id: wbCreator.id,
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    save_order_rank: 1,
    watch_status: 'watch_later',
    instagram_sender_id: senderId,
  });

  const marvelReel = await Repository.upsertSavedReel({
    instagram_media_id: 'marvel_reel_789',
    shortcode: 'DMarvel789',
    reel_url: 'https://www.instagram.com/reel/DMarvel789/',
    creator_id: marvelCreator.id,
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    save_order_rank: 2,
    watch_status: 'watch_later',
    instagram_sender_id: senderId,
  });

  // 1. "remind @warnerbrosindia in 2h"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'remind @warnerbrosindia in 2h' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: 2 hours'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('warnerbrosindia'), `Got: ${replies[0]}`);
  const freshWb = await Repository.getSavedItemById(wbReel!.id);
  assert.strictEqual(freshWb?.reminder_interval_seconds, 7200);

  // 2. "update reminder for @[marvelstudios] to 4h"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'update reminder for @[marvelstudios] to 4h' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: 4 hours'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('marvelstudios'), `Got: ${replies[0]}`);
  const freshMarvel = await Repository.getSavedItemById(marvelReel!.id);
  assert.strictEqual(freshMarvel?.reminder_interval_seconds, 14400);

  // 3. "snooze @warnerbrosindia 1h"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'snooze @warnerbrosindia 1h' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: 1 hour'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('warnerbrosindia'), `Got: ${replies[0]}`);

  // 4. "snooze 30m for @marvelstudios"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'snooze 30m for @marvelstudios' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: 30 minutes'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('marvelstudios'), `Got: ${replies[0]}`);

  // 5. Creator not found in Watch Later
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'remind @nonexistent_user in 2h' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Could not find an active Watch Later reel from @nonexistent_user'), `Got: ${replies[0]}`);

  // 6. Invalid handle
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'remind @invalid..handle in 2h' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Could not find a valid creator handle'), `Got: ${replies[0]}`);

  // 7. Invalid duration
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'update reminder for @warnerbrosindia to not_a_time' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Could not understand reminder time'), `Got: ${replies[0]}`);

  // 8. Bare creator target with temporal token like "update warnerbrosindia tomorrow"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'update warnerbrosindia tomorrow' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for:'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('warnerbrosindia'), `Got: ${replies[0]}`);

  // 9. "reschedule @warnerbrosindia tomorrow"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'reschedule @warnerbrosindia tomorrow' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for:'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('warnerbrosindia'), `Got: ${replies[0]}`);

  // 10. "reschedule 45m for @marvelstudios"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'reschedule 45m for @marvelstudios' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: 45 minutes'), `Got: ${replies[0]}`);
  assert.ok(replies[0].includes('marvelstudios'), `Got: ${replies[0]}`);

  // 11. Malformed explicit creator target like "@bad-name" must not fall through to generic duration
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'update @bad-name tomorrow' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Could not find a valid creator handle'), `Got: ${replies[0]}`);

  // 12. Unsigned temporal word "reschedule next monday" falls through to generic duration rather than targeting @next
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'reschedule next monday' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder set for') || replies[0].includes('⏰ Reminder updated for'), `Got: ${replies[0]}`);
  assert.ok(!replies[0].includes('Could not find an active Watch Later reel from @next'), `Should not target @next, got: ${replies[0]}`);

  // 13. Explicit "@next" targets the creator @next
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'reschedule @next tomorrow' } }] }],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Could not find an active Watch Later reel from @next'), `Got: ${replies[0]}`);
  });
});

test('MetaInstagramBotService prioritizes reshared item over older awaiting item when duration is replied', async () => {
  await withIsolatedMemoryStore(async () => {
  const bot = new MetaInstagramBotService();
  const senderId = 'sender_reshare_priority';
  const replies: string[] = [];
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    return true;
  };

  // Creator 1 & Reel A (awaiting choice)
  const creatorA = await Repository.upsertCreator({ instagram_user_id: 'ig_a', username: 'creator_a', display_name: 'Creator A' });
  const itemA = await Repository.upsertSavedReel({
    instagram_media_id: 'mid_a',
    shortcode: 'ItemA_Shortcode',
    reel_url: 'https://www.instagram.com/reel/ItemA_Shortcode/',
    creator_id: creatorA.id,
    caption: 'Reel A awaiting choice',
    taken_at: '2026-11-20T10:00:00Z',
    first_detected_at: '2026-11-20T10:00:00Z',
    save_order_rank: 1,
    watch_status: 'watch_later',
    instagram_sender_id: senderId,
    awaiting_reminder_choice_until: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });

  // Creator 2 & Reel B (already scheduled in Watch Later)
  const creatorB = await Repository.upsertCreator({ instagram_user_id: 'ig_b', username: 'creator_b', display_name: 'Creator B' });
  const itemB = await Repository.upsertSavedReel({
    instagram_media_id: 'mid_b',
    shortcode: 'ItemB_Shortcode',
    reel_url: 'https://www.instagram.com/reel/ItemB_Shortcode/',
    creator_id: creatorB.id,
    caption: 'Reel B already scheduled',
    taken_at: '2026-11-20T11:00:00Z',
    first_detected_at: '2026-11-20T11:00:00Z',
    save_order_rank: 2,
    watch_status: 'watch_later',
    instagram_sender_id: senderId,
    next_reminder_at: new Date(Date.now() + 5 * 3600 * 1000).toISOString(),
    reminder_interval_seconds: 18000,
  });

  // User reshares Reel B
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          { sender: { id: senderId }, message: { text: 'https://www.instagram.com/reel/ItemB_Shortcode/' } },
        ],
      },
    ],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Already added to your Watch Later!'), `Got: ${replies[0]}`);

  // User replies "2h" to update the reshared reel's reminder
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          { sender: { id: senderId }, message: { text: '2h' } },
        ],
      },
    ],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: 2 hours'), `Got: ${replies[0]}`);

  // Reel B must be updated to 2h (7200s)
  const freshB = await Repository.getSavedItemById(itemB!.id);
  assert.strictEqual(freshB?.reminder_interval_seconds, 7200);

  // Reel A must NOT be affected and still await its choice
  const freshA = await Repository.getSavedItemById(itemA!.id);
  assert.ok(freshA?.awaiting_reminder_choice_until !== null);
  assert.strictEqual(freshA?.reminder_interval_seconds, undefined);
  });
});

test('MetaInstagramBotService - attributes unattributed Watch Later items when user sends targeted update command', async () => {
  await withIsolatedMemoryStore(async () => {
  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
  const replies: string[] = [];
  bot.sendDirectMessage = async (_: string, text: string) => {
    replies.push(text);
    return true;
  };

  const senderId = 'sender_unattributed_test';
  await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

  // Create an unattributed post (e.g. from an ig_post share where public metadata was unavailable)
  const placeholderCreator = await Repository.upsertCreator({
    instagram_user_id: 'creator_unattributed_18120410743994731',
    username: 'Instagram Creator',
    display_name: 'Instagram Creator',
  });

  const post = await Repository.upsertSavedReel({
    instagram_media_id: `dm_${senderId}_18120410743994731`,
    shortcode: '18120410743994731',
    reel_url: 'https://www.instagram.com/p/18120410743994731/',
    creator_id: placeholderCreator.id,
    caption: 'Relive the journey before you experience the epic conclusion. #DuneMovie',
    taken_at: new Date().toISOString(),
    first_detected_at: new Date().toISOString(),
    save_order_rank: 1,
    watch_status: 'watch_later',
    instagram_sender_id: senderId,
    media_type: 'post',
  });

  // User sends "Update @warnerbrosindia tomorrow 10 am"
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: { text: 'Update @warnerbrosindia tomorrow 10 am' },
          },
        ],
      },
    ],
  });

  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('⏰ Reminder updated for: Tomorrow'), `Expected confirmation, got: ${replies[0]}`);
  assert.ok(replies[0].includes('warnerbrosindia'), `Expected attribution to @warnerbrosindia, got: ${replies[0]}`);

  // Database must now have the post re-attributed to warnerbrosindia
  const freshPost = await Repository.getSavedItemById(post!.id);
  assert.ok(freshPost, 'Post must exist');
  assert.strictEqual(freshPost.creator?.username, 'warnerbrosindia');
  assert.ok(freshPost.next_reminder_at !== null);
  const expectedInstant = parseDuration('tomorrow 10 am', new Date(), 'Asia/Kolkata');
  assert.ok(expectedInstant && isSameInstant(freshPost.next_reminder_at, expectedInstant.targetDate.toISOString()));

  // Subsequent creator-scoped command like "watched @warnerbrosindia" must now find and mark it watched
  replies.length = 0;
  await bot.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: senderId },
            message: { text: 'watched @warnerbrosindia' },
          },
        ],
      },
    ],
  });
  assert.strictEqual(replies.length, 1);
  assert.ok(replies[0].includes('Marked 1 item(s) by @warnerbrosindia as watched'), `Got: ${replies[0]}`);
  const watchedPost = await Repository.getSavedItemById(post!.id);
  assert.strictEqual(watchedPost?.watch_status, 'watched');
  });
});

test('MetaInstagramBotService - targeted update command flushes pending debounce share prompt', async (t) => {
  await withIsolatedMemoryStore(async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 60 });
    const replies: string[] = [];
    bot.sendDirectMessage = async (_: string, text: string) => {
      replies.push(text);
      return true;
    };

    const senderId = 'sender_debounce_targeted_test';
    await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

    const creatorA = await Repository.upsertCreator({
      instagram_user_id: 'creator_a',
      username: 'creator_alpha',
    });
    const itemA = await Repository.upsertSavedReel({
      instagram_media_id: 'dm_creator_a_1',
      shortcode: 'ShortcodeA1',
      reel_url: 'https://www.instagram.com/reel/ShortcodeA1/',
      creator_id: creatorA.id,
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      instagram_sender_id: senderId,
    });

    // Step 1: Share a new reel with debounce active
    t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: senderId },
              message: {
                attachments: [
                  {
                    type: 'share',
                    payload: { url: 'https://www.instagram.com/reel/ShortcodeNew/' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    // Verify pendingSharePrompts contains an entry for sender before targeted update
    assert.ok((bot as any).pendingSharePrompts.has(senderId));

    // While debounce prompt is pending, user sends a targeted update command for creator_alpha
    replies.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: senderId },
              message: { text: 'update @creator_alpha 2h' },
            },
          ],
        },
      ],
    });

    // The targeted update should have been processed for creator_alpha, not hijacked by the pending share
    assert.ok(replies.some((r) => r.includes('⏰ Reminder updated for: 2 hours') && r.includes('creator_alpha')), `Replies: ${JSON.stringify(replies)}`);

    const freshA = await Repository.getSavedItemById(itemA!.id);
    assert.strictEqual(freshA?.reminder_interval_seconds, 7200);

    // The newly shared reel should not have received the 2-hour schedule
    const newReel = await Repository.getSavedItemByShortcode('ShortcodeNew', senderId);
    assert.notStrictEqual(newReel?.reminder_interval_seconds, 7200);

    bot.clearTimersForTesting();
  });
});

test('MetaInstagramBotService - targeted update attributes unattributed reel atomically with CAS schedule update', async () => {
  await withIsolatedMemoryStore(async () => {
    const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
    const replies: string[] = [];
    bot.sendDirectMessage = async (_: string, text: string) => {
      replies.push(text);
      return true;
    };

    const senderId = 'sender_unattributed_target_test';
    await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

    // Create an unattributed item in Watch Later for this sender
    const placeholderCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_unattributed_media123',
      username: 'creator_unattributed_media123',
      display_name: 'Instagram Creator',
    });
    const unattributedItem = await Repository.upsertSavedReel({
      instagram_media_id: 'media_dm_post_123',
      shortcode: 'DunePost123',
      reel_url: 'https://www.instagram.com/p/DunePost123/',
      creator_id: placeholderCreator.id,
      caption: 'Relive the journey before you experience the epic conclusion.',
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      instagram_sender_id: senderId,
      next_reminder_at: new Date(Date.now() + 36000000).toISOString(),
    });
    assert.ok(unattributedItem);

    // User sends "Update @warnerbrosindia tomorrow 10 am"
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: senderId },
              message: { text: 'Update @warnerbrosindia tomorrow 10 am' },
            },
          ],
        },
      ],
    });

    // Bot should reply that reminder was updated for warnerbrosindia
    assert.ok(
      replies.some((r) => r.includes('Reminder updated for:') && r.includes('warnerbrosindia')),
      `Expected success reply with warnerbrosindia. Got: ${JSON.stringify(replies)}`
    );

    // Item in database must now be attributed to warnerbrosindia
    const updatedItem = await Repository.getSavedItemById(unattributedItem.id);
    assert.strictEqual(updatedItem?.creator?.username, 'warnerbrosindia');
    assert.strictEqual(updatedItem?.watch_status, 'watch_later');
  });
});

test('Repository.updateReminderSchedule - atomically updates creator_id and preserves old creator if CAS fails', async () => {
  await withIsolatedMemoryStore(async () => {
    const oldCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_old_cas',
      username: 'old_creator',
    });
    const newCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_new_cas',
      username: 'new_creator',
    });
    const reel = await Repository.upsertSavedReel({
      instagram_media_id: 'm_cas_creator_test',
      shortcode: 'CasReel1',
      reel_url: 'https://instagram.com/reel/CasReel1/',
      creator_id: oldCreator.id,
      instagram_sender_id: 'cas_sender',
      watch_status: 'watch_later',
      next_reminder_at: '2026-11-21T12:00:00Z',
    });
    assert.ok(reel);

    // CAS mismatch on expectedNextReminderAt: should return false and NOT update creator_id
    const failedCas = await Repository.updateReminderSchedule(
      reel.id,
      '2026-11-21T18:00:00Z',
      3600,
      {
        expectedNextReminderAt: '2026-11-21T10:00:00Z', // wrong timestamp
        newCreatorId: newCreator.id,
      }
    );
    assert.strictEqual(failedCas, false);

    const unmodifiedReel = await Repository.getSavedItemById(reel.id);
    assert.strictEqual(unmodifiedReel?.creator_id, oldCreator.id);

    // Matching CAS: should return true and update creator_id atomically
    const successCas = await Repository.updateReminderSchedule(
      reel.id,
      '2026-11-21T18:00:00Z',
      3600,
      {
        expectedNextReminderAt: '2026-11-21T12:00:00Z',
        newCreatorId: newCreator.id,
      }
    );
    assert.strictEqual(successCas, true);

    const modifiedReel = await Repository.getSavedItemById(reel.id);
    assert.strictEqual(modifiedReel?.creator_id, newCreator.id);
  });
});

test('MetaInstagramBotService - reminder confirmation retry captures committed next_reminder_at and redelivers unsent reply', async () => {
  await withIsolatedMemoryStore(async () => {
    const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
    const senderId = 'sender_confirmation_retry_test';
    await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

    const creator = await Repository.upsertCreator({
      instagram_user_id: 'creator_retry_test',
      username: 'retry_creator',
    });
    const item = await Repository.upsertSavedReel({
      instagram_media_id: 'm_retry_test',
      shortcode: 'RetryReel1',
      reel_url: 'https://instagram.com/reel/RetryReel1/',
      creator_id: creator.id,
      instagram_sender_id: senderId,
      watch_status: 'watch_later',
      next_reminder_at: '2026-11-21T12:00:00Z',
      awaiting_reminder_choice_until: null,
    });
    assert.ok(item);

    let attempt = 0;
    const deliveredReplies: string[] = [];
    bot.sendDirectMessage = async (_: string, text: string) => {
      attempt++;
      if (attempt === 1) {
        // First attempt fails sending DM
        return false;
      }
      deliveredReplies.push(text);
      return true;
    };

    const opId = 'mid.duration_retry_test_1';
    // Send duration command "2h"
    await bot.dispatchWebhookMessage(
      senderId,
      opId,
      '2h',
      undefined,
      'test_source',
      0,
      opId
    );

    // Initial attempt failed DM delivery, but committed reminder schedule
    const updatedItem = await Repository.getSavedItemById(item.id);
    assert.strictEqual(updatedItem?.reminder_interval_seconds, 7200);

    // Internal retry executes for the pending reply
    await bot.dispatchWebhookMessage(
      senderId,
      opId,
      '2h',
      undefined,
      'internal_retry',
      1,
      opId
    );

    // The confirmation message should have been redelivered successfully, not discarded
    assert.strictEqual(deliveredReplies.length, 1);
    assert.ok(
      deliveredReplies[0].includes('2 hours') &&
        (deliveredReplies[0].includes('Reminder set for') || deliveredReplies[0].includes('Reminder updated for')),
      `Delivered reply: ${deliveredReplies[0]}`
    );
  });
});

test('parseQueueCommand - parses queue, reminders, list, and upcoming variations cleanly', () => {
  assert.strictEqual(parseQueueCommand('queue'), true);
  assert.strictEqual(parseQueueCommand('my queue'), true);
  assert.strictEqual(parseQueueCommand('show queue'), true);
  assert.strictEqual(parseQueueCommand('view queue'), true);
  assert.strictEqual(parseQueueCommand('check queue'), true);
  assert.strictEqual(parseQueueCommand('reminders'), true);
  assert.strictEqual(parseQueueCommand('my reminders'), true);
  assert.strictEqual(parseQueueCommand('all reminders'), true);
  assert.strictEqual(parseQueueCommand('list'), true);
  assert.strictEqual(parseQueueCommand('list reminders'), true);
  assert.strictEqual(parseQueueCommand('upcoming'), true);
  assert.strictEqual(parseQueueCommand('upcoming reminders'), true);
  assert.strictEqual(parseQueueCommand("what's in my queue"), true);
  assert.strictEqual(parseQueueCommand('what is in my queue'), true);
  assert.strictEqual(parseQueueCommand('what reminders do i have'), true);

  // Negative tests
  assert.strictEqual(parseQueueCommand(''), false);
  assert.strictEqual(parseQueueCommand('queue 2h'), false);
  assert.strictEqual(parseQueueCommand('@warnerbrosindia'), false);
  assert.strictEqual(parseQueueCommand('update @warnerbrosindia 2h'), false);
  assert.strictEqual(parseQueueCommand('watched'), false);
  assert.strictEqual(parseQueueCommand('stop all'), false);
  assert.strictEqual(parseQueueCommand('tz London'), false);
  assert.strictEqual(parseQueueCommand('vault'), false);
});

test('formatWatchLaterQueueMessage - filters out passed or unreminded items and formats future upcoming schedules', () => {
  // 1. Empty state
  const emptyMsg = formatWatchLaterQueueMessage([]);
  assert.ok(emptyMsg.includes('You have no upcoming reminders scheduled!'));
  assert.ok(emptyMsg.includes('Share any Reel or Post here'));
  assert.ok(emptyMsg.includes('Type "vault" to view all your saved items.'));

  // 2. Populated items with mixed schedules (future, past, null)
  const now = new Date('2026-11-22T10:00:00Z');
  const items = [
    {
      id: 'item_1',
      instagram_media_id: 'm1',
      shortcode: 'SC1',
      reel_url: 'https://instagram.com/reel/SC1/',
      creator: { username: 'warnerbrosindia', display_name: 'Warner Bros India' },
      caption: 'Relive the journey before you experience the epic conclusion.',
      media_type: 'post' as const,
      watch_status: 'watch_later' as const,
      next_reminder_at: new Date('2026-11-22T14:30:00Z').toISOString(), // Future (today at 8:00 PM IST)
    },
    {
      id: 'item_2',
      instagram_media_id: 'm2',
      shortcode: 'SC2',
      reel_url: 'https://instagram.com/reel/SC2/',
      creator: { username: 'marvelstudios', display_name: 'Marvel Studios' },
      caption: 'Avengers assemble for the newest trailer.',
      media_type: 'reel' as const,
      watch_status: 'watch_later' as const,
      next_reminder_at: new Date('2026-11-21T10:00:00Z').toISOString(), // Past date (already passed)
    },
    {
      id: 'item_3',
      instagram_media_id: 'm3',
      shortcode: 'SC3',
      reel_url: 'https://instagram.com/reel/SC3/',
      creator: { username: 'peaceful_creator', display_name: 'Peaceful Creator' },
      caption: 'Morning meditation routine',
      media_type: 'reel' as const,
      watch_status: 'watch_later' as const,
      next_reminder_at: null, // No active reminder
    },
  ];

  const queueMsg = formatWatchLaterQueueMessage(items as any, 'Asia/Kolkata', now);
  assert.ok(queueMsg.includes('Your Upcoming Reminders (1 item):'), `Got: ${queueMsg}`);
  assert.ok(queueMsg.includes('@warnerbrosindia'));
  assert.ok(!queueMsg.includes('@marvelstudios'), 'Past reminders must not appear in upcoming queue');
  assert.ok(!queueMsg.includes('@peaceful_creator'), 'Items without active reminders must not appear in upcoming queue');
  assert.ok(!queueMsg.includes('Due now!'), 'Must not display "Due now!" in upcoming queue');
  assert.ok(!queueMsg.includes('No active reminder set'), 'Must not display "No active reminder set" in upcoming queue');
  assert.ok(queueMsg.includes('Quick actions:'));
});

test('MetaInstagramBotService - queue command returns active Watch Later items for sender', async () => {
  await withIsolatedMemoryStore(async () => {
    const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
    const replies: string[] = [];
    bot.sendDirectMessage = async (_: string, text: string) => {
      replies.push(text);
      return true;
    };

    const senderId = 'sender_queue_test_user';
    await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

    // Step 1: User sends "queue" when empty
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'queue' } }] }],
    });
    assert.strictEqual(replies.length, 1);
    assert.ok(replies[0].includes('You have no upcoming reminders scheduled!'), `Got: ${replies[0]}`);

    // Step 2: Add 3 items to Watch Later: 1 future upcoming, 1 without reminder, 1 past reminder
    const creator1 = await Repository.upsertCreator({ instagram_user_id: 'wb_user', username: 'warnerbrosindia' });
    const creator2 = await Repository.upsertCreator({ instagram_user_id: 'marvel_user', username: 'marvelstudios' });
    const creator3 = await Repository.upsertCreator({ instagram_user_id: 'dc_user', username: 'dcofficial' });

    await Repository.upsertSavedReel({
      instagram_media_id: 'm_wb_queue',
      shortcode: 'WBQueue1',
      reel_url: 'https://instagram.com/p/WBQueue1/',
      creator_id: creator1.id,
      caption: 'Dune Part Two return to cinemas',
      instagram_sender_id: senderId,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 36000000).toISOString(), // Future
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'm_marvel_queue',
      shortcode: 'MarvelQueue1',
      reel_url: 'https://instagram.com/reel/MarvelQueue1/',
      creator_id: creator2.id,
      caption: 'Avengers assemble',
      instagram_sender_id: senderId,
      watch_status: 'watch_later',
      next_reminder_at: null, // No active reminder
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'm_dc_queue',
      shortcode: 'DCQueue1',
      reel_url: 'https://instagram.com/reel/DCQueue1/',
      creator_id: creator3.id,
      caption: 'The Batman Part II',
      instagram_sender_id: senderId,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() - 3600000).toISOString(), // Past (already passed)
    });

    // Step 3: User sends "reminders": only future upcoming item is returned
    replies.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'reminders' } }] }],
    });

    assert.strictEqual(replies.length, 1);
    assert.ok(replies[0].includes('Your Upcoming Reminders (1 item):'), `Got: ${replies[0]}`);
    assert.ok(replies[0].includes('warnerbrosindia'), `Got: ${replies[0]}`);
    assert.ok(!replies[0].includes('marvelstudios'), `Unreminded items must not appear in queue, got: ${replies[0]}`);
    assert.ok(!replies[0].includes('dcofficial'), `Past reminders must not appear in queue, got: ${replies[0]}`);

    // Step 4: Natural aliases like "my queue", "upcoming", "list"
    for (const cmd of ['my queue', 'upcoming', 'list']) {
      replies.length = 0;
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [{ messaging: [{ sender: { id: senderId }, message: { text: cmd } }] }],
      });
      assert.strictEqual(replies.length, 1);
      assert.ok(replies[0].includes('Your Upcoming Reminders (1 item):'), `Cmd: ${cmd}, Got: ${replies[0]}`);
    }

    // Step 5: Verify Repository.getActiveWatchLaterReelsForSender options & unattributed fallback
    const upcomingOnlyResults = await Repository.getActiveWatchLaterReelsForSender(senderId, { upcomingOnly: true });
    assert.strictEqual(upcomingOnlyResults.length, 1);
    assert.strictEqual(upcomingOnlyResults[0].shortcode, 'WBQueue1');

    const allQueueResults = await Repository.getActiveWatchLaterReelsForSender(senderId, { upcomingOnly: false });
    assert.strictEqual(allQueueResults.length, 3);

    const unattributed = await Repository.upsertSavedReel({
      instagram_media_id: 'm_unattributed_queue',
      shortcode: 'UnattrQueue1',
      reel_url: 'https://instagram.com/reel/UnattrQueue1/',
      creator_id: creator1.id,
      caption: 'Unattributed item in queue',
      instagram_sender_id: null,
      watch_status: 'watch_later',
      next_reminder_at: new Date(Date.now() + 72000000).toISOString(),
    });
    const fallbackResults = await Repository.getActiveWatchLaterReelsForSender('brand_new_admin_sender', {
      includeUnattributedFallback: true,
      upcomingOnly: true,
    });
    assert.strictEqual(fallbackResults.length, 1);
    assert.strictEqual(fallbackResults[0].shortcode, 'UnattrQueue1');
  });
});

test('isScheduleBeyond24Hours - detects >24h durations and appends 24h window notice to reminder confirmations', async () => {
  await withIsolatedMemoryStore(async () => {
    const now = new Date('2026-11-22T10:00:00Z');
    const within24h = new Date('2026-11-22T18:00:00Z'); // 8h
    const beyond24h = new Date('2026-11-25T10:00:00Z'); // 3 days

    assert.strictEqual(isScheduleBeyond24Hours(within24h, now), false);
    assert.strictEqual(isScheduleBeyond24Hours(beyond24h, now), true);

    const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 0 });
    const replies: string[] = [];
    bot.sendDirectMessage = async (_: string, text: string) => {
      replies.push(text);
      return true;
    };

    const senderId = 'sender_24h_notice_user';
    await Repository.setSenderTimezone(senderId, 'Asia/Kolkata');

    const creator = await Repository.upsertCreator({ instagram_user_id: 'wb_24h', username: 'warnerbrosindia' });
    await Repository.upsertSavedReel({
      instagram_media_id: 'm_wb_24h',
      shortcode: 'WB24h1',
      reel_url: 'https://instagram.com/p/WB24h1/',
      creator_id: creator.id,
      caption: 'Dune Part Two',
      instagram_sender_id: senderId,
      watch_status: 'watch_later',
    });

    // Schedule reminder for 5 days: should include 24h window notice
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'update @warnerbrosindia in 5 days' } }] }],
    });

    assert.strictEqual(replies.length, 1);
    assert.ok(replies[0].includes('⏰ Reminder updated for: 5 days'), `Got: ${replies[0]}`);
    assert.ok(
      replies[0].includes('Instagram limits automated DMs to 24 hours'),
      `Expected 24h window notice, got: ${replies[0]}`
    );

    // Schedule reminder for untargeted duration (e.g. "in 3 days")
    replies.length = 0;
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message: { text: 'in 3 days' } }] }],
    });
    assert.strictEqual(replies.length, 1);
    assert.ok(replies[0].includes('3 days'), `Got: ${replies[0]}`);
    assert.ok(
      replies[0].includes('Instagram limits automated DMs to 24 hours'),
      `Expected 24h window notice, got: ${replies[0]}`
    );
  });

  test('MetaInstagramBotService - verifyWebhook validates tokens and fails closed in hosted environments', () => {
    const origVerifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN;
    const origEnv = process.env.NODE_ENV;
    const origRender = process.env.RENDER;

    try {
      // 1. Configured token match
      process.env.META_WEBHOOK_VERIFY_TOKEN = 'my_super_secret_verify_token';
      delete process.env.RENDER;
      process.env.NODE_ENV = 'test';
      const bot = new MetaInstagramBotService();

      assert.strictEqual(
        bot.verifyWebhook('subscribe', 'my_super_secret_verify_token', 'challenge_123'),
        'challenge_123'
      );
      assert.strictEqual(
        bot.verifyWebhook('subscribe', 'wrong_token', 'challenge_123'),
        null
      );
      assert.strictEqual(
        bot.verifyWebhook('not_subscribe', 'my_super_secret_verify_token', 'challenge_123'),
        null
      );

      // 2. Hosted/Production environment with UNCONFIGURED verify token: MUST FAIL CLOSED
      delete process.env.META_WEBHOOK_VERIFY_TOKEN;
      process.env.RENDER = 'true';
      const hostedBot = new MetaInstagramBotService();

      assert.strictEqual(
        hostedBot.verifyWebhook('subscribe', 'rea_instagram_saved_token', 'challenge_123'),
        null,
        'Must reject dev fallback token in hosted environments'
      );
      assert.strictEqual(
        hostedBot.verifyWebhook('subscribe', 'ig_reels_tracker_webhook_secret_2026', 'challenge_123'),
        null,
        'Must reject legacy hardcoded token in hosted environments'
      );
    } finally {
      if (origVerifyToken !== undefined) process.env.META_WEBHOOK_VERIFY_TOKEN = origVerifyToken;
      else delete process.env.META_WEBHOOK_VERIFY_TOKEN;
      if (origEnv !== undefined) process.env.NODE_ENV = origEnv;
      else delete process.env.NODE_ENV;
      if (origRender !== undefined) process.env.RENDER = origRender;
      else delete process.env.RENDER;
    }
  });

  test('MetaInstagramBotService - redacts sensitive message text and webhook payloads in production logs', async () => {
    const origEnv = process.env.NODE_ENV;
    const origRender = process.env.RENDER;
    process.env.NODE_ENV = 'production';
    process.env.RENDER = 'true';

    const capturedLogs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => {
      capturedLogs.push(args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' '));
    };

    try {
      const bot = new MetaInstagramBotService();
      (bot as any).sendDirectMessage = async () => true;

      const secretUserText = 'my secret confidential private reel note 12345';
      const webhookPayload = {
        object: 'instagram',
        entry: [
          {
            messaging: [
              {
                sender: { id: 'sender_confidential_123' },
                message: { text: secretUserText },
              },
            ],
          },
        ],
      };

      await bot.handleWebhookPayload(webhookPayload);

      const allLogs = capturedLogs.join('\n');
      assert.ok(!allLogs.includes(secretUserText), 'Raw confidential DM text must not appear in production logs');
      assert.ok(allLogs.includes('[MetaIG] Webhook received event object="instagram"'), 'Must log redacted webhook event summary');
      assert.ok(allLogs.includes('chars redacted]'), 'Must log character length redaction for incoming DM');
    } finally {
      console.log = origLog;
      if (origEnv !== undefined) process.env.NODE_ENV = origEnv;
      else delete process.env.NODE_ENV;
      if (origRender !== undefined) process.env.RENDER = origRender;
      else delete process.env.RENDER;
    }
  });
});

test('Milestone 3 - interactive quick-reply creator disambiguation and REEL_PICK scheduling', async () => {
    Repository.resetMemoryStoreForTests();
    const origFetch = globalThis.fetch;
    const origToken = process.env.META_PAGE_ACCESS_TOKEN;
    process.env.META_PAGE_ACCESS_TOKEN = 'test_page_token';

    const sentPayloads: any[] = [];
    globalThis.fetch = (async (_input: any, init?: any) => {
      if (init?.body) {
        sentPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ message_id: `mid_${sentPayloads.length}` }), { status: 200 });
    }) as any;

    try {
      const senderId = 'sender_disambig_1';
      const creatorA = await Repository.upsertCreator({
        instagram_user_id: 'creator_unattributed_P1',
        username: 'Instagram Creator',
        display_name: 'Instagram Creator',
      });
      const creatorB = await Repository.upsertCreator({
        instagram_user_id: 'creator_unattributed_P2',
        username: 'Instagram Creator',
        display_name: 'Instagram Creator',
      });
      const futureChoice = new Date(Date.now() + 300_000).toISOString();
      const reel1 = await Repository.upsertSavedReel({
        instagram_media_id: 'm3_r1',
        shortcode: 'M3POST1',
        creator_id: creatorA.id,
        caption: 'Dune trailer',
        watch_status: 'watch_later',
        instagram_sender_id: senderId,
        awaiting_reminder_choice_until: futureChoice,
      });
      const reel2 = await Repository.upsertSavedReel({
        instagram_media_id: 'm3_r2',
        shortcode: 'M3POST2',
        creator_id: creatorB.id,
        caption: 'Nike drop',
        watch_status: 'watch_later',
        instagram_sender_id: senderId,
        awaiting_reminder_choice_until: futureChoice,
      });

      const bot = new MetaInstagramBotService();
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [{ messaging: [{ sender: { id: senderId }, message: { mid: 'mid_ask', text: '2h' } }] }],
      });

      const qrSend = sentPayloads.find((p) => Array.isArray(p?.message?.quick_replies));
      assert.ok(qrSend, 'Must send quick_replies disambiguation prompt when >=2 unattributed posts await choice');
      assert.equal(qrSend.message.quick_replies.length, 2);
      const pickForReel1 = qrSend.message.quick_replies.find((qr: any) =>
        String(qr.payload).startsWith(`REEL_PICK:${reel1.id}:`)
      );
      assert.ok(pickForReel1, 'Quick reply payload must include REEL_PICK:<reelId>');

      // Wrong sender cannot hijack the quick reply payload
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            messaging: [
              {
                sender: { id: 'other_sender_999' },
                message: { mid: 'mid_hijack', quick_reply: { payload: pickForReel1.payload } },
              },
            ],
          },
        ],
      });
      const reel1AfterHijack = await Repository.getSavedItemById(reel1.id);
      assert.equal(reel1AfterHijack?.next_reminder_at ?? null, null);

      // Actual sender taps quick reply pill (Meta sends both button title in text and payload in quick_reply)
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            messaging: [
              {
                sender: { id: senderId },
                message: {
                  mid: 'mid_pick',
                  text: 'Post 1: Dune trailer',
                  quick_reply: { payload: pickForReel1.payload },
                },
              },
            ],
          },
        ],
      });
      const reel1Scheduled = await Repository.getSavedItemById(reel1.id);
      const reel2Unchanged = await Repository.getSavedItemById(reel2.id);
      assert.ok(reel1Scheduled?.next_reminder_at, 'Picked reel must be scheduled');
      assert.equal(reel2Unchanged?.next_reminder_at ?? null, null, 'Other reel must remain unscheduled');
    } finally {
      globalThis.fetch = origFetch;
      if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
      else delete process.env.META_PAGE_ACCESS_TOKEN;
      Repository.resetMemoryStoreForTests();
    }
  });

  test('Milestone 4 - >24h reminder skips deprecated notification_messages card while messaging_optins persists token cleanly', async () => {
    Repository.resetMemoryStoreForTests();
    const origFetch = globalThis.fetch;
    const origToken = process.env.META_PAGE_ACCESS_TOKEN;
    process.env.META_PAGE_ACCESS_TOKEN = 'test_page_token';

    const sentPayloads: any[] = [];
    globalThis.fetch = (async (_input: any, init?: any) => {
      if (init?.body) {
        sentPayloads.push(JSON.parse(init.body));
      }
      return new Response(JSON.stringify({ message_id: `mid_m4_${sentPayloads.length}` }), { status: 200 });
    }) as any;

    try {
      const senderId = 'sender_m4_optin';
      const creator = await Repository.upsertCreator({
        instagram_user_id: 'c_m4',
        username: 'm4creator',
        display_name: 'M4 Creator',
      });
      const reel = await Repository.upsertSavedReel({
        instagram_media_id: 'm4_r1',
        shortcode: 'M4REEL1',
        creator_id: creator.id,
        watch_status: 'watch_later',
        instagram_sender_id: senderId,
        awaiting_reminder_choice_until: new Date(Date.now() + 300_000).toISOString(),
      });

      const scheduledBeforeMs = Date.now();
      const bot = new MetaInstagramBotService();
      // 1. Schedule >24h reminder -> sends confirmation without deprecated notification_messages opt-in card
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [{ messaging: [{ sender: { id: senderId }, message: { mid: 'mid_3d', text: '3d' } }] }],
      });
      const updatedReel = await Repository.getSavedItemById(reel.id);
      assert.ok(updatedReel?.next_reminder_at, '3d reminder must persist next_reminder_at');
      const diffMs = new Date(updatedReel.next_reminder_at).getTime() - scheduledBeforeMs;
      assert.ok(
        diffMs > 71 * 3600 * 1000 && diffMs < 73 * 3600 * 1000,
        '3d reminder must schedule ~3 days in the future (well beyond 24h)'
      );
      const optInCard = sentPayloads.find(
        (p) => p?.message?.attachment?.payload?.template_type === 'notification_messages'
      );
      assert.equal(optInCard, undefined, '>24h reminder must not emit notification_messages opt-in template');
      assert.ok(
        sentPayloads.some(
          (p) =>
            typeof p?.message?.text === 'string' &&
            p.message.text.includes('Reminder') &&
            /https?:\/\/\S+\/calendar\/reminder\/[A-Za-z0-9_-]{32,}/.test(p.message.text)
        ),
        'Standard >24h confirmation DM must include calendar export URL with token'
      );

      // 2. User taps Notify Me -> Meta sends optin webhook
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            messaging: [
              {
                sender: { id: senderId },
                optin: {
                  type: 'notification_messages',
                  payload: `REMIND:${reel.id}`,
                  notification_messages_token: 'notif_tok_abc123',
                  notification_messages_frequency: 'DAILY',
                  user_token_status: 'ACTIVE',
                  token_expiry_timestamp: Math.floor(Date.now() / 1000) + 86400 * 30,
                },
              },
            ],
          },
        ],
      });

      const stored = await Repository.getActiveNotificationTokenForSender(senderId, reel.id);
      assert.ok(stored, 'Notification token must be persisted');
      assert.equal(stored?.token, 'notif_tok_abc123');
      assert.equal(stored?.token_type, 'notification_messages');

      // 3. Data deletion must purge notification tokens
      await Repository.deleteUserDataForSender(senderId);
      const afterDelete = await Repository.getActiveNotificationTokenForSender(senderId, reel.id);
      assert.equal(afterDelete, null, 'deleteUserDataForSender must purge notification tokens');
    } finally {
      globalThis.fetch = origFetch;
      if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
      else delete process.env.META_PAGE_ACCESS_TOKEN;
      Repository.resetMemoryStoreForTests();
    }
  });

test('Worker context defers share prompt via waitUntil and suppresses prompt when split duration arrives', async () => {
  await Repository.resetMemoryStoreForTests();
  const { runWithWorkerWaitUntil } = await import('../src/utils/workerContext.ts');
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origFetch = globalThis.fetch;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-worker-share-token';

  const sentDms: Array<{ recipient: string; text: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/me/messages')) {
      const body = JSON.parse(String(init?.body || '{}'));
      sentDms.push({
        recipient: body?.recipient?.id || '',
        text: body?.message?.text || '',
      });
      return new Response(JSON.stringify({ message_id: 'mid_worker_reply_1' }), { status: 200 });
    }
    return new Response('<html><title>Test Reel</title></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  }) as typeof fetch;

  const bot = new MetaInstagramBotService({ shareDebounceDelayMs: 120 });
  try {
    // 1. Solo share inside Worker context: waitUntil holds debounce and sends prompt
    const waitUntilSolo: Promise<unknown>[] = [];
    await runWithWorkerWaitUntil(
      (p) => waitUntilSolo.push(p),
      async () => {
        await bot.handleWebhookPayload({
          object: 'instagram',
          entry: [
            {
              messaging: [
                {
                  sender: { id: 'sender_worker_debounce' },
                  message: {
                    mid: 'mid_worker_share_1',
                    attachments: [
                      {
                        type: 'ig_reel',
                        payload: {
                          url: 'https://www.instagram.com/reel/WorkerShare1/',
                          title: 'Test caption',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        });
      }
    );
    await Promise.all(waitUntilSolo);

    assert.equal(sentDms.length, 1, 'Solo share must deliver prompt after waitUntil debounce');
    assert.equal(sentDms[0].recipient, 'sender_worker_debounce');
    assert.ok(sentDms[0].text.includes('When should I remind you'), 'Reply should prompt for reminder duration');

    // 2. Split share + accompanying duration ("1 day") in Worker context: prompt must be suppressed
    sentDms.length = 0;
    const waitUntilSplit: Promise<unknown>[] = [];
    await runWithWorkerWaitUntil(
      (p) => waitUntilSplit.push(p),
      async () => {
        await bot.handleWebhookPayload({
          object: 'instagram',
          entry: [
            {
              messaging: [
                {
                  sender: { id: 'sender_worker_split' },
                  message: {
                    mid: 'mid_worker_split_share',
                    attachments: [
                      {
                        type: 'ig_reel',
                        payload: {
                          url: 'https://www.instagram.com/reel/WorkerSplit1/',
                          title: 'Doom loves banana splits',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        });
        await bot.handleWebhookPayload({
          object: 'instagram',
          entry: [
            {
              messaging: [
                {
                  sender: { id: 'sender_worker_split' },
                  message: {
                    mid: 'mid_worker_split_text',
                    text: '1 day',
                  },
                },
              ],
            },
          ],
        });
      }
    );
    await Promise.all(waitUntilSplit);

    assert.equal(sentDms.length, 1, 'Only reminder confirmation should be sent when duration accompanies share');
    assert.ok(sentDms[0].text.includes('Reminder set'), 'Must confirm the 1 day reminder');
    assert.ok(!sentDms[0].text.includes('When should I remind you'), 'Must suppress duplicate prompt');

    // 3. Failed delivery vs ambiguous delivery in flushPendingSharePrompt:
    // Failed (500) persists pending reply before waitUntil resolves; ambiguous (timeout/abort) does NOT retry.
    const origSavePending = Repository.saveWebhookOperationPendingReplies;
    let savedPendingCalls = 0;
    (Repository as unknown as Record<string, unknown>).saveWebhookOperationPendingReplies = async (
      ...args: unknown[]
    ) => {
      savedPendingCalls += 1;
      return origSavePending.apply(Repository, args as Parameters<typeof origSavePending>);
    };
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/me/messages')) {
          return new Response(JSON.stringify({ error: { message: 'Upstream 500' } }), { status: 500 });
        }
        return new Response('<html><title>Fail Reel</title></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }) as typeof fetch;

      const waitUntilFail: Promise<unknown>[] = [];
      await runWithWorkerWaitUntil(
        (p) => waitUntilFail.push(p),
        async () => {
          await bot.handleWebhookPayload({
            object: 'instagram',
            entry: [
              {
                messaging: [
                  {
                    sender: { id: 'sender_worker_fail_persist' },
                    message: {
                      mid: 'mid_worker_fail_1',
                      attachments: [
                        {
                          type: 'ig_reel',
                          payload: { url: 'https://www.instagram.com/reel/WorkerFail1/' },
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          });
        },
      );
      await Promise.all(waitUntilFail);
      assert.equal(savedPendingCalls, 1, 'Failed deferred share prompt must persist pending replies before waitUntil settles');

      // Ambiguous transport outcome (AbortError) must NOT persist/retry
      savedPendingCalls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/me/messages')) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'AbortError';
          throw err;
        }
        return new Response('<html><title>Ambiguous Reel</title></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }) as typeof fetch;

      const waitUntilAmbiguous: Promise<unknown>[] = [];
      await runWithWorkerWaitUntil(
        (p) => waitUntilAmbiguous.push(p),
        async () => {
          await bot.handleWebhookPayload({
            object: 'instagram',
            entry: [
              {
                messaging: [
                  {
                    sender: { id: 'sender_worker_ambig' },
                    message: {
                      mid: 'mid_worker_ambig_1',
                      attachments: [
                        {
                          type: 'ig_reel',
                          payload: { url: 'https://www.instagram.com/reel/WorkerAmbig1/' },
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          });
        },
      );
      await Promise.all(waitUntilAmbiguous);
      assert.equal(savedPendingCalls, 0, 'Ambiguous deferred share prompt must not persist/schedule auto-retry');

      // 4. Queued follow-up webhook ("1 day" sitting in webhook_events as pending while debounce fires)
      // must cause flushPendingSharePrompt to wait and suppress the prompt once "1 day" finishes.
      sentDms.length = 0;
      const queuedSender = 'sender_worker_queued_followup';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/me/messages')) {
          const body = JSON.parse(String(init?.body || '{}'));
          sentDms.push({
            recipient: body?.recipient?.id || '',
            text: body?.message?.text || '',
          });
          return new Response(JSON.stringify({ message_id: 'mid_queued_reply' }), { status: 200 });
        }
        return new Response('<html><title>Queued Reel</title></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }) as typeof fetch;

      const shareEnqueue = await bot.ingestAndPersistWebhook({
        object: 'instagram',
        entry: [
          {
            messaging: [
              {
                sender: { id: queuedSender },
                message: {
                  mid: 'mid_queued_share',
                  attachments: [
                    { type: 'ig_reel', payload: { url: 'https://www.instagram.com/reel/WorkerQueued1/' } },
                  ],
                },
              },
            ],
          },
        ],
      });
      const followupEnqueue = await bot.ingestAndPersistWebhook({
        object: 'instagram',
        entry: [
          {
            messaging: [
              {
                sender: { id: queuedSender },
                message: { mid: 'mid_queued_duration', text: '1 day' },
              },
            ],
          },
        ],
      });
      assert.ok(shareEnqueue.inserted && followupEnqueue.inserted);

      const waitUntilQueued: Promise<unknown>[] = [];
      await runWithWorkerWaitUntil(
        (p) => waitUntilQueued.push(p),
        async () => {
          // Drain only 1 event first (share), leaving "1 day" pending in webhook_events
          await bot.drainWebhookInbox(1);
          // Drain the follow-up "1 day" event after debounce has already started waiting on it
          setTimeout(() => {
            void bot.drainWebhookInbox(1);
          }, 250);
          await Promise.all(waitUntilQueued);
        },
      );
      assert.equal(sentDms.length, 1, 'Prompt must be suppressed when queued "1 day" webhook finishes');
      assert.ok(sentDms[0].text.includes('Reminder set'), 'Only reminder confirmation should be sent');
    } finally {
      (Repository as unknown as Record<string, unknown>).saveWebhookOperationPendingReplies = origSavePending;
    }
  } finally {
    bot.clearTimersForTesting();
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    await Repository.resetMemoryStoreForTests();
  }
});

test('Explicit reschedule re-arms latest watched reel, status aliases queue, and Indian cities resolve to Asia/Kolkata', async () => {
  await Repository.resetMemoryStoreForTests();
  const { resolveTimeZone } = await import('../src/utils/timezone.ts');
  const { parseQueueCommand } = await import('../src/utils/reelMessages.ts');

  assert.equal(parseQueueCommand('status'), true);
  assert.equal(resolveTimeZone('jodhpur'), 'Asia/Kolkata');
  assert.equal(resolveTimeZone('New Delhi'), 'Asia/Kolkata');

  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origFetch = globalThis.fetch;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-reschedule-token';

  const sentDms: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    if (body?.message?.text) sentDms.push(body.message.text);
    return new Response(JSON.stringify({ message_id: `mid_resched_${sentDms.length}` }), { status: 200 });
  }) as typeof fetch;

  const bot = new MetaInstagramBotService();
  try {
    const senderId = 'sender_resched_watched';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'c_resched',
      username: 'justvarun44',
      display_name: 'Varun',
    });
    const reel = await Repository.upsertSavedReel({
      instagram_media_id: 'resched_m1',
      shortcode: 'DhKC5v8NswF',
      creator_id: creator.id,
      watch_status: 'watched',
      instagram_sender_id: senderId,
    });

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message: { mid: 'mid_resched_cmd', text: 'reschedule 2 mins' } }] }],
    });

    const updated = await Repository.getSavedItemById(reel.id);
    assert.equal(updated?.watch_status, 'watch_later');
    assert.ok(updated?.next_reminder_at, 'Rescheduled watched reel must have next_reminder_at');
    assert.equal(sentDms.length, 1);
    assert.ok(sentDms[0].includes('Reminder updated'), 'Reply should confirm reminder was updated');

    // 2-letter typo "ts" must not trigger creator search or leak another sender's creator handle
    const otherCreator = await Repository.upsertCreator({
      instagram_user_id: 'c_other',
      username: 'swinnylifts',
      display_name: 'Swinny',
    });
    await Repository.upsertSavedReel({
      instagram_media_id: 'other_m1',
      shortcode: 'OtherReel1',
      creator_id: otherCreator.id,
      watch_status: 'watch_later',
      instagram_sender_id: 'different_sender_xyz',
    });

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message: { mid: 'mid_typo_ts', text: 'ts' } }] }],
    });
    assert.equal(sentDms.length, 2);
    assert.ok(!sentDms[1].includes('swinnylifts'), 'Must never leak another sender creator handle');
    assert.ok(sentDms[1].includes("didn't recognize"), '2-letter typo should return unrecognized command');

    // Explicit "@swinnylifts" for a sender with 0 saved items for them must still not leak @swinnylifts display_name
    const scopedLookup = await Repository.getReelsByCreatorUsername('swinnylifts', { instagramSenderId: senderId });
    assert.equal(scopedLookup.creator, null);
  } finally {
    bot.clearTimersForTesting();
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    await Repository.resetMemoryStoreForTests();
  }
});

test('MetaInstagramBotService - delete my data purges unattributed rows only for admin sender', async () => {
  await Repository.resetMemoryStoreForTests();
  const adminId = 'admin_sender_purge';
  const regularId = 'regular_sender_purge';
  const origFetch = globalThis.fetch;
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  process.env.META_PAGE_ACCESS_TOKEN = 'test_token_purge';
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ recipient_id: 'ok', message_id: 'm_ok' }), { status: 200 })) as typeof fetch;

  const bot = new MetaInstagramBotService({ adminUserId: adminId });
  try {
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'c_purge_1',
      username: 'purgecreator',
      display_name: 'Purge Creator',
    });

    await Repository.upsertSavedReel({
      instagram_media_id: 'unattributed_m1',
      shortcode: 'Unattr1',
      creator_id: creator.id,
      watch_status: 'unwatched',
      instagram_sender_id: null,
    });
    await Repository.upsertSavedReel({
      instagram_media_id: 'regular_m1',
      shortcode: 'Reg1',
      creator_id: creator.id,
      watch_status: 'unwatched',
      instagram_sender_id: regularId,
    });
    await Repository.upsertSavedReel({
      instagram_media_id: 'admin_m1',
      shortcode: 'Adm1',
      creator_id: creator.id,
      watch_status: 'unwatched',
      instagram_sender_id: adminId,
    });

    // Regular user deletion must NOT touch unattributed (NULL) rows
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: regularId }, message: { mid: 'mid_del_reg', text: 'delete my data' } }] }],
    });
    const afterRegular = await Repository.getReels({ limit: 10 });
    assert.equal(afterRegular.total, 2);
    assert.ok(afterRegular.reels.some((r) => r.shortcode === 'Unattr1'));
    assert.ok(afterRegular.reels.some((r) => r.shortcode === 'Adm1'));

    // Admin user deletion must purge BOTH admin's own rows AND unattributed (NULL) rows
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: adminId }, message: { mid: 'mid_del_adm', text: 'delete my data' } }] }],
    });
    const afterAdmin = await Repository.getReels({ limit: 10 });
    assert.equal(afterAdmin.total, 0);
  } finally {
    bot.clearTimersForTesting();
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    await Repository.resetMemoryStoreForTests();
  }
});

test('MetaInstagramBotService processes message_edit events and deduplicates same edit revision', async () => {
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origFetch = globalThis.fetch;
  process.env.META_PAGE_ACCESS_TOKEN = 'test-token';

  const replies: string[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.body) {
      const parsed = JSON.parse(String(init.body));
      if (parsed?.message?.text) replies.push(parsed.message.text);
    }
    return new Response(JSON.stringify({ message_id: 'm_out' }), { status: 200 });
  }) as typeof fetch;

  const bot = new MetaInstagramBotService();
  try {
    await Repository.resetMemoryStoreForTests();
    const senderId = 'sender_edit_test';

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message_edit: { mid: 'mid_edit_1', text: 'tz London', num_edit: 1 } }] }],
    });
    assert.ok(replies.some((r) => r.includes('Europe/London')));
    const countAfterFirstEdit = replies.length;

    // Duplicate delivery of the exact same edit revision must be deduplicated
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: senderId }, message_edit: { mid: 'mid_edit_1', text: 'tz London', num_edit: 1 } }] }],
    });
    assert.equal(replies.length, countAfterFirstEdit);
  } finally {
    bot.clearTimersForTesting();
    globalThis.fetch = origFetch;
    if (origToken !== undefined) process.env.META_PAGE_ACCESS_TOKEN = origToken;
    else delete process.env.META_PAGE_ACCESS_TOKEN;
    await Repository.resetMemoryStoreForTests();
  }
});
