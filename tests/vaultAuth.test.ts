import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateUserVaultKey,
  verifyVaultKey,
  getAdminVaultKey,
  getVaultSecret,
  vaultAuthMiddleware,
  createOtp,
  verifyOtp,
  clearOtpsForTesting,
  clearOtpRateLimitsForTesting,
  requestOtpForUsername,
  isHostedOrProductionEnvironment,
} from '../src/services/vaultAuthService.ts';
import { Repository } from '../src/db/repository.ts';

test('VaultAuthService - generateUserVaultKey produces URL-safe deterministic keys', () => {
  const senderId = 'instagram_sender_998877';
  const key1 = generateUserVaultKey(senderId);
  const key2 = generateUserVaultKey(senderId);

  assert.equal(key1, key2, 'Keys for identical senderId should be identical');
  assert.ok(!key1.includes('+') && !key1.includes('/') && !key1.includes('='), 'Key must be URL-safe (base64url)');

  assert.throws(() => generateUserVaultKey(''), /Cannot generate vault key for empty senderId/);
});

test('VaultAuthService - verifyVaultKey authenticates valid user key and extracts senderId', () => {
  const senderId = 'sender_user_alpha';
  const key = generateUserVaultKey(senderId, Date.now());

  const result = verifyVaultKey(key);
  assert.equal(result.valid, true);
  assert.equal(result.session?.role, 'user');
  assert.equal(result.session?.senderId, senderId);
});

test('VaultAuthService - timestamped user keys are verified and expired keys are rejected', () => {
  const senderId = 'sender_timestamped_user';
  const now = Date.now();
  const validKey = generateUserVaultKey(senderId, now);

  const validResult = verifyVaultKey(validKey);
  assert.equal(validResult.valid, true);
  assert.equal(validResult.session?.role, 'user');
  assert.equal(validResult.session?.senderId, senderId);

  // Expired token (older than 14 days)
  const expiredIssuedAt = now - (15 * 24 * 60 * 60 * 1000);
  const expiredKey = generateUserVaultKey(senderId, expiredIssuedAt);
  const expiredResult = verifyVaultKey(expiredKey);
  assert.equal(expiredResult.valid, false, 'Expired token must be rejected');

  // Far-future token (beyond 60s clock skew)
  const futureIssuedAt = now + (10 * 60 * 1000);
  const futureKey = generateUserVaultKey(senderId, futureIssuedAt);
  const futureResult = verifyVaultKey(futureKey);
  assert.equal(futureResult.valid, false, 'Future token beyond clock skew must be rejected');
});

test('VaultAuthService - verifyVaultKey authenticates admin key', () => {
  const adminKey = getAdminVaultKey();
  const result = verifyVaultKey(adminKey);

  assert.equal(result.valid, true);
  assert.equal(result.session?.role, 'admin');
  assert.equal(result.session?.senderId, undefined);
});

test('VaultAuthService - verifyVaultKey rejects tampered, empty, or forged keys', () => {
  assert.equal(verifyVaultKey('').valid, false);
  assert.equal(verifyVaultKey('not-a-valid-key').valid, false);

  // Tamper with valid key payload
  const validKey = generateUserVaultKey('real_sender', Date.now());
  const tamperedKey = validKey.slice(0, -4) + 'zzzz';
  assert.equal(verifyVaultKey(tamperedKey).valid, false);

  // Forged admin prefix with invalid signature
  const forgedAdmin = Buffer.from('admin.admin.invalid_fake_signature').toString('base64url');
  assert.equal(verifyVaultKey(forgedAdmin).valid, false);
});

test('VaultAuthService - vaultAuthMiddleware permits public endpoints without keys', () => {
  const publicPaths = ['/health', '/instagram/webhook', '/reels/D123xyz/meta'];

  for (const path of publicPaths) {
    let nextCalled = false;
    const req: any = { path, headers: {}, query: {} };
    const res: any = {
      status: () => {
        throw new Error(`Should not call status on public path: ${path}`);
      },
    };

    vaultAuthMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, `Path ${path} must bypass vault auth gate`);
  }
});

test('VaultAuthService - vaultAuthMiddleware enforces authentication in production and parses valid keys', () => {
  const origEnv = process.env.NODE_ENV;
  const origVaultSecret = process.env.VAULT_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.VAULT_SECRET = 'test-production-vault-secret';

  try {
    // 1. Missing key -> 401
    let statusSent = 0;
    let jsonSent: any = null;
    const reqWithoutKey: any = { path: '/reels', headers: {}, query: {} };
    const resWithoutKey: any = {
      status: (code: number) => {
        statusSent = code;
        return {
          json: (body: any) => {
            jsonSent = body;
          },
        };
      },
    };

    vaultAuthMiddleware(reqWithoutKey, resWithoutKey, () => {
      assert.fail('next() should not be called when key is missing in production');
    });

    assert.equal(statusSent, 401);
    assert.equal(jsonSent?.code, 'VAULT_KEY_REQUIRED');

    // 2. Valid user key in header -> 200 next()
    let nextCalled = false;
    const userKey = generateUserVaultKey('sender_bob', Date.now());
    const reqWithKey: any = {
      path: '/reels',
      headers: { 'x-vault-key': userKey },
      query: {},
    };

    vaultAuthMiddleware(reqWithKey, {} as any, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true);
    assert.equal(reqWithKey.vaultUser?.role, 'user');
    assert.equal(reqWithKey.vaultUser?.senderId, 'sender_bob');
  } finally {
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origVaultSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origVaultSecret;
  }
});

test('VaultAuthService - rejects non-timestamped legacy tokens by default and in hosted environments', () => {
  const origLegacy = process.env.ALLOW_LEGACY_VAULT_TOKENS;
  const origRequire = process.env.REQUIRE_TIMESTAMPED_VAULT_TOKENS;
  const origSecret = process.env.VAULT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  process.env.VAULT_SECRET = 'test-prod-secret';

  try {
    const legacyKey = generateUserVaultKey('legacy_sender');
    delete process.env.ALLOW_LEGACY_VAULT_TOKENS;
    delete process.env.REQUIRE_TIMESTAMPED_VAULT_TOKENS;
    process.env.NODE_ENV = 'development';
    assert.equal(verifyVaultKey(legacyKey).valid, false, 'Legacy non-timestamped token must be rejected by default');

    process.env.ALLOW_LEGACY_VAULT_TOKENS = 'true';
    assert.equal(verifyVaultKey(legacyKey).valid, true, 'Explicit dev-only ALLOW_LEGACY_VAULT_TOKENS=true should work in development');

    process.env.NODE_ENV = 'production';
    assert.equal(verifyVaultKey(legacyKey).valid, false, 'Production must always reject legacy non-timestamped tokens');

    process.env.NODE_ENV = 'staging';
    assert.equal(verifyVaultKey(legacyKey).valid, false, 'Staging must always reject legacy non-timestamped tokens');

    process.env.NODE_ENV = 'development';
    process.env.REQUIRE_TIMESTAMPED_VAULT_TOKENS = 'true';
    assert.equal(verifyVaultKey(legacyKey).valid, false, 'REQUIRE_TIMESTAMPED_VAULT_TOKENS=true must reject legacy tokens');
  } finally {
    if (origLegacy === undefined) delete process.env.ALLOW_LEGACY_VAULT_TOKENS;
    else process.env.ALLOW_LEGACY_VAULT_TOKENS = origLegacy;
    if (origRequire === undefined) delete process.env.REQUIRE_TIMESTAMPED_VAULT_TOKENS;
    else process.env.REQUIRE_TIMESTAMPED_VAULT_TOKENS = origRequire;
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
  }
});

test('VaultAuthService - revokes prior vault tokens upon user data deletion', async () => {
  const deletedSender = 'sender_deleted_user_99';
  const issuedAt = Date.now();
  const timestampedKey = generateUserVaultKey(deletedSender, issuedAt);
  const origLegacy = process.env.ALLOW_LEGACY_VAULT_TOKENS;
  process.env.ALLOW_LEGACY_VAULT_TOKENS = 'true';
  try {
    const legacyKey = generateUserVaultKey(deletedSender);

    // Both keys are valid prior to deletion (with explicit dev opt-in for legacy)
    assert.equal(verifyVaultKey(timestampedKey).valid, true);
    assert.equal(verifyVaultKey(legacyKey).valid, true);

    // Small delay to ensure strictly greater timestamp for post-deletion key
    await new Promise((r) => setTimeout(r, 10));

    // Permanently delete user data
    await Repository.deleteUserDataForSender(deletedSender);

    // Both prior keys are now revoked and rejected
    assert.equal(verifyVaultKey(timestampedKey).valid, false, 'Prior timestamped key must be revoked post-deletion');
    assert.equal(verifyVaultKey(legacyKey).valid, false, 'Prior legacy key must be revoked post-deletion');

    // Small delay to ensure strictly greater issuance epoch for post-deletion key
    await new Promise((r) => setTimeout(r, 15));

    // Any new token issued AFTER deletion remains valid (new account creation)
    const newPostDeletionKey = generateUserVaultKey(deletedSender, Date.now());
    assert.equal(verifyVaultKey(newPostDeletionKey).valid, true, 'New token issued after deletion must be valid');
  } finally {
    if (origLegacy === undefined) delete process.env.ALLOW_LEGACY_VAULT_TOKENS;
    else process.env.ALLOW_LEGACY_VAULT_TOKENS = origLegacy;
    Repository.resetDeletionTimestampsForTesting();
  }
});

test('VaultAuthService - isHostedOrProductionEnvironment detects staged or hosted platforms and fails closed', () => {
  const envKeys = ['NODE_ENV', 'APP_ENV', 'RENDER', 'FLY_APP_NAME', 'HEROKU_APP_ID', 'RAILWAY_ENVIRONMENT', 'VERCEL', 'VAULT_SECRET', 'SUPABASE_SERVICE_ROLE_KEY'];
  const snapshot: Record<string, string | undefined> = {};
  for (const k of envKeys) snapshot[k] = process.env[k];

  try {
    for (const k of envKeys) delete process.env[k];

    // Clean local development
    process.env.NODE_ENV = 'development';
    assert.equal(isHostedOrProductionEnvironment(), false);

    // Staging or production NODE_ENV
    process.env.NODE_ENV = 'staging';
    assert.equal(isHostedOrProductionEnvironment(), true);

    process.env.NODE_ENV = 'production';
    assert.equal(isHostedOrProductionEnvironment(), true);

    // Hosted platform flags
    process.env.NODE_ENV = 'development';
    process.env.RENDER = 'true';
    assert.equal(isHostedOrProductionEnvironment(), true);
    delete process.env.RENDER;

    process.env.FLY_APP_NAME = 'reeler-fly';
    assert.equal(isHostedOrProductionEnvironment(), true);
    delete process.env.FLY_APP_NAME;

    // Fail closed in hosted/staging environment without vault secret
    process.env.NODE_ENV = 'staging';
    assert.throws(
      () => getVaultSecret(),
      /Production and hosted environments require a non-blank VAULT_SECRET/,
      'Must throw when vault secret is absent in staged/hosted environments'
    );

    // vaultAuthMiddleware must reject unauthenticated requests in hosted environments
    let statusSent = 0;
    let jsonSent: any = null;
    const req: any = { path: '/reels', headers: {}, query: {} };
    const res: any = {
      status: (code: number) => {
        statusSent = code;
        return {
          json: (body: any) => {
            jsonSent = body;
          },
        };
      },
    };
    vaultAuthMiddleware(req, res, () => {
      assert.fail('Must not permit unauthenticated bypass when hosted flag is active');
    });
    assert.equal(statusSent, 401);
    assert.equal(jsonSent?.code, 'VAULT_KEY_REQUIRED');
  } finally {
    for (const k of envKeys) {
      if (snapshot[k] === undefined) delete process.env[k];
      else process.env[k] = snapshot[k];
    }
  }
});

test('Repository - enforces sender isolation when querying reels', async () => {
  const { Repository } = await import('../src/db/repository.ts');

  const creator = await Repository.upsertCreator({
    instagram_user_id: 'creator_iso_test',
    username: 'creator_iso_test',
  });

  const now = new Date().toISOString();

  // User 1 reel
  await Repository.upsertSavedReel({
    instagram_media_id: 'media_test_111',
    creator_id: creator.id,
    shortcode: 'UserOneReel01',
    reel_url: 'https://www.instagram.com/reel/UserOneReel01/',
    instagram_sender_id: 'user_111',
    is_saved_on_instagram: false,
    taken_at: now,
    first_detected_at: now,
    save_order_rank: 1,
  });

  // User 2 reel
  await Repository.upsertSavedReel({
    instagram_media_id: 'media_test_222',
    creator_id: creator.id,
    shortcode: 'UserTwoReel01',
    reel_url: 'https://www.instagram.com/reel/UserTwoReel01/',
    instagram_sender_id: 'user_222',
    is_saved_on_instagram: false,
    taken_at: now,
    first_detected_at: now,
    save_order_rank: 2,
  });

  // User 1 query: must see ONLY user 1's reel
  const user1Results = await Repository.getReels({ instagramSenderId: 'user_111' });
  const user1Codes = user1Results.reels.map((r) => r.shortcode);
  assert.ok(user1Codes.includes('UserOneReel01'), 'User 1 must see their own reel');
  assert.ok(!user1Codes.includes('UserTwoReel01'), 'User 1 must NEVER see User 2 reel');

  // User 2 query: must see ONLY user 2's reel
  const user2Results = await Repository.getReels({ instagramSenderId: 'user_222' });
  const user2Codes = user2Results.reels.map((r) => r.shortcode);
  assert.ok(user2Codes.includes('UserTwoReel01'), 'User 2 must see their own reel');
  assert.ok(!user2Codes.includes('UserOneReel01'), 'User 2 must NEVER see User 1 reel');

  // Admin query (instagramSenderId === 'admin' or undefined): can see all reels
  const adminResults = await Repository.getReels({ instagramSenderId: 'admin' });
  const adminCodes = adminResults.reels.map((r) => r.shortcode);
  assert.ok(adminCodes.includes('UserOneReel01'), 'Admin can see User 1 reel');
  assert.ok(adminCodes.includes('UserTwoReel01'), 'Admin can see User 2 reel');
});

test('Repository - scopes stats, creators, and watch status to senderId for strict data isolation and deletion', async () => {
  const { Repository } = await import('../src/db/repository.ts');
  Repository.resetMemoryStoreForTests();

  const creatorA = await Repository.upsertCreator({
    instagram_user_id: 'creator_iso_a',
    username: 'creator_iso_a',
  });
  const creatorB = await Repository.upsertCreator({
    instagram_user_id: 'creator_iso_b',
    username: 'creator_iso_b',
  });

  const now = new Date().toISOString();

  const reel1 = await Repository.upsertSavedReel({
    instagram_media_id: 'media_scope_111',
    creator_id: creatorA.id,
    shortcode: 'UserOneScoped01',
    reel_url: 'https://www.instagram.com/reel/UserOneScoped01/',
    instagram_sender_id: 'user_scope_1',
    is_saved_on_instagram: false,
    taken_at: now,
    first_detected_at: now,
    save_order_rank: 1,
  });

  const reel2 = await Repository.upsertSavedReel({
    instagram_media_id: 'media_scope_222',
    creator_id: creatorB.id,
    shortcode: 'UserTwoScoped01',
    reel_url: 'https://www.instagram.com/reel/UserTwoScoped01/',
    instagram_sender_id: 'user_scope_2',
    is_saved_on_instagram: true,
    taken_at: now,
    first_detected_at: now,
    save_order_rank: 2,
  });

  // 1. User 1 stats: should show total 1, 0 savedOnInstagram, 1 botSent, 1 creator (creatorA)
  const user1Stats = await Repository.getStats('user_scope_1');
  assert.equal(user1Stats.totalReels, 1);
  assert.equal(user1Stats.savedOnInstagramCount, 0);
  assert.equal(user1Stats.botSentCount, 1);
  assert.equal(user1Stats.totalCreators, 1);
  assert.equal(user1Stats.topCreators.length, 1);
  assert.equal(user1Stats.topCreators[0].username, 'creator_iso_a');

  // 2. User 1 creators: should return only creatorA
  const user1Creators = await Repository.getCreators('user_scope_1');
  assert.equal(user1Creators.length, 1);
  assert.equal(user1Creators[0].username, 'creator_iso_a');

  // 3. User 1 queryCreators: should return only creatorA
  const user1Queried = await Repository.queryCreators({ instagramSenderId: 'user_scope_1' });
  assert.equal(user1Queried.creators.length, 1);
  assert.equal(user1Queried.creators[0].username, 'creator_iso_a');

  // 4. Admin stats: should see all 2 reels and both creators
  const adminStats = await Repository.getStats('admin');
  assert.equal(adminStats.totalReels, 2);
  assert.equal(adminStats.totalCreators, 2);

  // 5. Watch status update isolation: user 2 cannot update user 1 reel
  const crossUpdate = await Repository.updateWatchStatus(reel1.id, 'watched', 'user_scope_2');
  assert.equal(crossUpdate, null, 'Updating another user reel must return null');

  const validUpdate = await Repository.updateWatchStatus(reel1.id, 'watched', 'user_scope_1');
  assert.ok(validUpdate, 'Updating own reel must succeed');
  assert.equal(validUpdate.watch_status, 'watched');

  // 6. Strict Deletion: deleting user 1 data purges stats and creators to 0
  const deletedCount = await Repository.deleteUserDataForSender('user_scope_1');
  assert.equal(deletedCount, 1);

  const postDeletionStats = await Repository.getStats('user_scope_1');
  assert.equal(postDeletionStats.totalReels, 0);
  assert.equal(postDeletionStats.totalCreators, 0);
  assert.equal(postDeletionStats.savedOnInstagramCount, 0);
  assert.equal(postDeletionStats.botSentCount, 0);
  assert.equal(postDeletionStats.topCreators.length, 0);

  const postDeletionCreators = await Repository.getCreators('user_scope_1');
  assert.equal(postDeletionCreators.length, 0);

  const postDeletionQuery = await Repository.queryCreators({ instagramSenderId: 'user_scope_1' });
  assert.equal(postDeletionQuery.creators.length, 0);
  assert.equal(postDeletionQuery.totalCount, 0);

  // User 2's data remains untouched
  const user2Stats = await Repository.getStats('user_scope_2');
  assert.equal(user2Stats.totalReels, 1);
  assert.equal(user2Stats.savedOnInstagramCount, 1);
});

test('VaultAuthService - OTP generation, verification, and single-use invalidation', () => {
  clearOtpsForTesting();

  const userSession = { role: 'user' as const, senderId: 'user_otp_test_123' };
  const code = createOtp(userSession);

  assert.match(code, /^\d{6}$/, 'OTP must be a 6-digit numeric string');

  // First verification: must succeed and return vault key and session
  const verify1 = verifyOtp(code);
  assert.equal(verify1.valid, true);
  assert.equal(verify1.session?.role, 'user');
  assert.equal(verify1.session?.senderId, 'user_otp_test_123');
  assert.ok(verify1.vaultKey, 'Must return vault key');

  // Verify that the issued vault key is valid
  const keyCheck = verifyVaultKey(verify1.vaultKey!);
  assert.equal(keyCheck.valid, true);
  assert.equal(keyCheck.session?.senderId, 'user_otp_test_123');

  // Second verification of same code: must fail (single-use consumption)
  const verify2 = verifyOtp(code);
  assert.equal(verify2.valid, false, 'OTP must be invalid after first use');
});

test('VaultAuthService - OTP expiration and invalid input rejection', async () => {
  clearOtpsForTesting();

  // Test invalid codes
  assert.equal(verifyOtp('').valid, false);
  assert.equal(verifyOtp('12345').valid, false);
  assert.equal(verifyOtp('abcdef').valid, false);
  assert.equal(verifyOtp('999999').valid, false);

  // Test expiration with 1ms TTL
  const fastCode = createOtp({ role: 'admin' }, 1);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const verifyExpired = verifyOtp(fastCode);
  assert.equal(verifyExpired.valid, false, 'Expired OTP must be rejected');
});

test('VaultAuthService - vaultAuthMiddleware permits /auth/otp endpoints without existing vault key', () => {
  const otpPaths = ['/auth/otp/verify', '/auth/otp/request'];

  for (const path of otpPaths) {
    let nextCalled = false;
    const req: any = { path, headers: {}, query: {} };
    const res: any = {
      status: () => {
        throw new Error(`Should not call status on public path: ${path}`);
      },
    };

    vaultAuthMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, `Path ${path} must bypass vault auth middleware`);
  }
});

test('API Router - /auth/otp/verify verifies code and issues permanent vault key', async () => {
  const { apiRouter } = await import('../src/api/router.ts');
  clearOtpsForTesting();

  const code = createOtp({ role: 'user', senderId: 'user_http_test_99' });

  // 1. Verify with valid OTP code
  let statusSent = 200;
  let jsonSent: any = null;
  const mockReq: any = {
    method: 'POST',
    url: '/auth/otp/verify',
    body: { code },
    headers: {},
  };
  const mockRes: any = {
    status: (code: number) => {
      statusSent = code;
      return mockRes;
    },
    json: (body: any) => {
      jsonSent = body;
    },
  };

  // Find the router stack layer for /auth/otp/verify
  const routeLayer = (apiRouter.stack as any[]).find(
    (layer) => layer.route?.path === '/auth/otp/verify' && layer.route?.methods?.post
  );
  assert.ok(routeLayer, 'Must find POST /auth/otp/verify route in apiRouter');

  await routeLayer.route.stack[0].handle(mockReq, mockRes, async () => {
    await routeLayer.route.stack[1].handle(mockReq, mockRes, () => {});
  });

  assert.equal(statusSent, 200);
  assert.equal(jsonSent?.success, true);
  assert.equal(jsonSent?.role, 'user');
  assert.equal(jsonSent?.senderId, 'user_http_test_99');
  assert.ok(jsonSent?.vaultKey, 'Must receive vaultKey');

  // Verify that the returned key is legitimate
  const verification = verifyVaultKey(jsonSent.vaultKey);
  assert.equal(verification.valid, true);
  assert.equal(verification.session?.senderId, 'user_http_test_99');

  // 2. Immediate re-use of same code: must return 400 INVALID_OR_EXPIRED_CODE
  let reuseStatus = 200;
  let reuseJson: any = null;
  const reuseRes: any = {
    status: (c: number) => {
      reuseStatus = c;
      return reuseRes;
    },
    json: (b: any) => {
      reuseJson = b;
    },
  };

  await routeLayer.route.stack[0].handle(mockReq, reuseRes, async () => {
    await routeLayer.route.stack[1].handle(mockReq, reuseRes, () => {});
  });
  assert.equal(reuseStatus, 400);
  assert.equal(reuseJson?.error, 'INVALID_OR_EXPIRED_CODE');
});

test('VaultAuthService - createOtp resolves collisions and never overwrites active sessions', () => {
  clearOtpsForTesting();

  // Create first session OTP
  const sessionA = { role: 'user' as const, senderId: 'user_session_A' };
  const codeA = createOtp(sessionA);

  // Create second session OTP
  const sessionB = { role: 'admin' as const };
  const codeB = createOtp(sessionB);

  assert.notEqual(codeA, codeB, 'Consecutive OTP codes must be unique');

  // Verify first session is intact and not replaced
  const verifyA = verifyOtp(codeA);
  assert.equal(verifyA.valid, true);
  assert.equal(verifyA.session?.senderId, 'user_session_A');

  // Verify second session is also intact
  const verifyB = verifyOtp(codeB);
  assert.equal(verifyB.valid, true);
  assert.equal(verifyB.session?.role, 'admin');
});

test('API Router - /auth/otp/verify enforces rate limiting after multiple failed attempts', async () => {
  const { apiRouter } = await import('../src/api/router.ts');
  clearOtpsForTesting();
  clearOtpRateLimitsForTesting();

  const ip = '198.51.100.42';
  const mockReq: any = {
    method: 'POST',
    url: '/auth/otp/verify',
    ip,
    body: { code: '000000' },
    headers: {},
  };

  let lastStatus = 200;
  let lastJson: any = null;
  const mockRes: any = {
    status: (code: number) => {
      lastStatus = code;
      return mockRes;
    },
    json: (body: any) => {
      lastJson = body;
    },
    set: () => {},
  };

  const routeLayer = (apiRouter.stack as any[]).find(
    (layer) => layer.route?.path === '/auth/otp/verify' && layer.route?.methods?.post
  );
  assert.ok(routeLayer, 'Must find POST /auth/otp/verify route');

  // Trigger 5 failed attempts
  for (let i = 0; i < 5; i++) {
    await routeLayer.route.stack[0].handle(mockReq, mockRes, async () => {
      await routeLayer.route.stack[1].handle(mockReq, mockRes, () => {});
    });
    assert.equal(lastStatus, 400);
  }

  // 6th attempt: middleware must trigger 429 TOO_MANY_ATTEMPTS
  let rateLimited = false;
  await routeLayer.route.stack[0].handle(mockReq, mockRes, () => {
    rateLimited = false;
  });
  assert.equal(lastStatus, 429);
  assert.equal(lastJson?.error, 'TOO_MANY_ATTEMPTS');
});

test('API Router - /auth/otp/verify rejects non-string payloads with 400', async () => {
  const { apiRouter } = await import('../src/api/router.ts');
  clearOtpRateLimitsForTesting();

  const mockReq: any = {
    method: 'POST',
    url: '/auth/otp/verify',
    body: { code: 123456 }, // number instead of string
    headers: {},
  };

  let statusSent = 200;
  let jsonSent: any = null;
  const mockRes: any = {
    status: (code: number) => {
      statusSent = code;
      return mockRes;
    },
    json: (body: any) => {
      jsonSent = body;
    },
  };

  const routeLayer = (apiRouter.stack as any[]).find(
    (layer) => layer.route?.path === '/auth/otp/verify' && layer.route?.methods?.post
  );

  await routeLayer.route.stack[0].handle(mockReq, mockRes, async () => {
    await routeLayer.route.stack[1].handle(mockReq, mockRes, () => {});
  });

  assert.equal(statusSent, 400);
  assert.equal(jsonSent?.error, 'INVALID_REQUEST');
});

test('VaultAuthService - requestOtpForUsername checks delivery and returns structured outcome', async () => {
  const origAdmin = process.env.ADMIN_USERNAME;
  process.env.ADMIN_USERNAME = 'sybaurabh';

  try {
    // 1. Delivery failure
    const failResult = await requestOtpForUsername(
      'sybaurabh',
      async () => false, // DM delivery returns false
      'admin_sender_test'
    );
    assert.equal(failResult.success, false);
    assert.equal(failResult.code, 'DELIVERY_FAILED');

    // 2. Successful delivery
    let deliveredMsg = '';
    const successResult = await requestOtpForUsername(
      'sybaurabh',
      async (_id, msg) => {
        deliveredMsg = msg;
        return true;
      },
      'admin_sender_test'
    );
    assert.equal(successResult.success, true);
    assert.ok(deliveredMsg.includes('Your Reeler Login Code:'));

    // 3. Unknown / unmapped user
    const unknownResult = await requestOtpForUsername(
      'random_stranger',
      async () => true,
      null
    );
    assert.equal(unknownResult.success, false);
    assert.equal(unknownResult.code, 'DM_THE_BOT_DIRECTLY');
  } finally {
    process.env.ADMIN_USERNAME = origAdmin;
  }
});

test('Vault UI exposes reversible Switch Vault, explicit Sign Out, and Idempotency-Key wiring', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(process.cwd());

  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');

  assert.ok(html.includes('id="switch-vault-btn"'), 'Header must include Switch Vault button');
  assert.ok(html.includes('id="vault-gate-cancel-btn"'), 'Vault gate must include Back to Current Vault cancel button');
  assert.ok(html.includes('id="vault-gate-signout-btn"'), 'Vault gate must include explicit Sign out button');

  const switchFnMatch = js.match(/function handleSwitchVault\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(switchFnMatch, 'app.js must define handleSwitchVault');
  assert.ok(!switchFnMatch[0].includes('setVaultAccessKey(null)'), 'handleSwitchVault must NOT wipe active vault key before switching succeeds');
  assert.ok(switchFnMatch[0].includes('preserveWorkspace: true'), 'handleSwitchVault must preserve active workspace so user can cancel cleanly');

  const cancelFnMatch = js.match(/function cancelSwitchVault\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(cancelFnMatch, 'app.js must define cancelSwitchVault');
  assert.ok(cancelFnMatch[0].includes('hideVaultGateScreen()'), 'cancelSwitchVault must return directly to the active vault');
  assert.ok(cancelFnMatch[0].includes('invalidatePendingVaultAuth()'), 'cancelSwitchVault must invalidate any pending auth request');

  assert.ok(js.includes('if (!isSwitchingVault) {\n      hideVaultGateScreen();'), 'Background fetchReels must not close an active Switch Vault gate');
  assert.ok(js.includes('getOtpAttemptIdempotencyKey(entered)'), 'OTP verification must reuse the attempt Idempotency-Key across network retries');
  assert.ok(js.includes('await Promise.all([loadStats(), loadCreators(), fetchReels()]);'), 'Authenticated vault commit must kick off all catalog loads together independent of later switch attempts');

  const resetFnMatch = js.match(/function resetVaultSessionState\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(resetFnMatch, 'app.js must define resetVaultSessionState');
  const resetBody = resetFnMatch[0];
  assert.ok(resetBody.includes('fetchReelsAbortController.abort()'), 'resetVaultSessionState must cancel in-flight reels fetches');
  assert.ok(resetBody.includes('creatorsFetchController.abort()'), 'resetVaultSessionState must cancel in-flight creator fetches');
  assert.ok(resetBody.includes('statsFetchController.abort()'), 'resetVaultSessionState must cancel in-flight stats fetches');
  assert.ok(resetBody.includes('state.creators = []'), 'resetVaultSessionState must clear previous vault creators');
  assert.ok(resetBody.includes('state.topCreators = []'), 'resetVaultSessionState must clear previous vault topCreators');
  assert.ok(resetBody.includes('state.selectedCreator = null'), 'resetVaultSessionState must clear selectedCreator');
  assert.ok(resetBody.includes("state.filters.creatorId = ''"), 'resetVaultSessionState must clear creator filter');
  assert.ok(resetBody.includes('state.filters.page = 1'), 'resetVaultSessionState must reset pagination to page 1');
  assert.ok(resetBody.includes('syncUrlState()'), 'resetVaultSessionState must sync reset filters to URL');
  assert.ok(resetBody.includes("reelsGrid.innerHTML = ''"), 'resetVaultSessionState must clear previous catalog grid DOM on commit/sign-out');
  assert.ok(resetBody.includes("reelsTableBody.innerHTML = ''"), 'resetVaultSessionState must clear previous catalog table DOM on commit/sign-out');

  const signOutFnMatch = js.match(/function confirmSignOutVault\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(signOutFnMatch, 'app.js must define confirmSignOutVault');
  assert.ok(signOutFnMatch[0].includes('setVaultAccessKey(null)'), 'confirmSignOutVault must clear stored vault key');
  assert.ok(signOutFnMatch[0].includes('resetVaultSessionState()'), 'confirmSignOutVault must reset vault session state');

  assert.ok(js.includes("'Idempotency-Key'"), 'app.js must send Idempotency-Key headers on mutating requests');
  assert.ok(js.includes('syncSwitchVaultButtonVisibility()'), 'app.js must sync Switch Vault visibility with auth state');
  assert.ok(css.includes('.nav-btn:active:not(:disabled)'), 'style.css must provide tactile :active feedback for nav buttons');
  assert.ok(css.includes('.nav-btn:active'), 'style.css must respect prefers-reduced-motion for nav buttons');
});

test('Frontend CSS tokens, locked workspace isolation, and optical craft invariants hold', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(process.cwd());

  const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');

  // 1. Every var(--token) referenced in style.css must be defined in style.css (prevents silent fallback breakage)
  const definedTokens = new Set([...css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
  const referencedTokens = [...css.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
  const undefinedTokens = [...new Set(referencedTokens.filter((token) => !definedTokens.has(token)))];
  assert.deepEqual(undefinedTokens, [], `Found undefined CSS custom properties in public/style.css: ${undefinedTokens.join(', ')}`);

  // 2. Locked workspace isolation: showVaultGateScreen / hideVaultGateScreen must toggle .is-vault-locked
  assert.ok(js.includes("vaultContainerEl.classList.add('is-vault-locked')"), 'showVaultGateScreen must lock workspace container');
  assert.ok(js.includes("vaultContainerEl.classList.remove('is-vault-locked')"), 'hideVaultGateScreen must unlock workspace container');
  assert.ok(css.includes('.vault-container.is-vault-locked .stats-bar'), 'style.css must hide stats-bar while vault is locked');

  // 3. Performance & craft invariants (Emil Kowalski + Benji Taylor)
  assert.ok(css.includes('contain: layout paint;'), 'Poster cards must apply layout/paint containment');
  assert.ok(css.includes('transform: translateX(1px);'), 'Play triangle icons must be optically centered');
  assert.ok(css.includes('.metric-filter-btn:active'), 'Stat filter cards must include tactile :active feedback and reduced-motion override');

  // Cascade-aware reduced-motion check: the @media (prefers-reduced-motion: reduce) rule disabling
  // .vault-gate-card animation and .vault-tab-btn transforms/transitions must appear AFTER the base
  // declarations so equal-specificity rules cannot override reduced motion.
  const gateAnimMatches = [...css.matchAll(/\.vault-gate-card\s*\{[^}]*animation\s*:\s*vaultGateEnter[^}]*\}/g)];
  assert.equal(gateAnimMatches.length, 1, 'Expected exactly one base .vault-gate-card animation declaration');
  const lastGateAnimEnd = (gateAnimMatches[0].index ?? 0) + gateAnimMatches[0][0].length;

  const tabBaseMatches = [...css.matchAll(/\.vault-tab-btn\s*\{[^}]*transition\s*:[^}]*\}/g)];
  assert.ok(tabBaseMatches.length >= 1, 'Expected base .vault-tab-btn transition declaration');
  const lastTabBaseEnd = Math.max(...tabBaseMatches.map((m) => (m.index ?? 0) + m[0].length));

  const reducedMotionIndex = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(reducedMotionIndex > lastGateAnimEnd, '@media (prefers-reduced-motion: reduce) must appear after .vault-gate-card animation declaration');
  assert.ok(reducedMotionIndex > lastTabBaseEnd, '@media (prefers-reduced-motion: reduce) must appear after .vault-tab-btn transition declaration');

  const reducedMotionBlock = css.slice(reducedMotionIndex);
  assert.match(
    reducedMotionBlock,
    /\.vault-gate-card\s*\{[^}]*animation\s*:\s*none\s*;/,
    'Reduced-motion block must disable .vault-gate-card animation after its base rule'
  );
  assert.match(
    reducedMotionBlock,
    /\.vault-tab-btn[\s\S]*?transition-property\s*:\s*opacity\s*;/,
    'Reduced-motion block must override .vault-tab-btn transition-property after its base rule'
  );

  // 4. HTML cache-busting query versions and PWA manifest stay aligned
  assert.ok(html.includes('style.css?v=5.0'), 'index.html must reference style.css?v=5.0');
  assert.ok(html.includes('vaultCrypto.js?v=1.0'), 'index.html must reference vaultCrypto.js?v=1.0');
  assert.ok(html.includes('app.js?v=5.0'), 'index.html must reference app.js?v=5.0');
  assert.ok(html.includes('rel="manifest" href="/manifest.json"'), 'index.html must reference /manifest.json');
  assert.ok(html.includes('name="apple-mobile-web-app-capable"'), 'index.html must support standalone iOS web app mode');

  // 5. Emil Kowalski + Benji Taylor motion craft invariants hold
  assert.ok(css.includes('--ease-out: cubic-bezier(0.23, 1, 0.32, 1);'), 'style.css must define custom --ease-out token');
  const easeInTransitionRe = /transition(?:-timing-function)?\s*:[^;}]*(?:^|[\s:,])ease-in(?=$|[\s,;}])/;
  assert.doesNotMatch(
    css,
    easeInTransitionRe,
    'style.css must not use sluggish ease-in on UI transitions (ease-in-out remains permitted)'
  );
  assert.match('.test { transition: opacity 120ms ease-in}', easeInTransitionRe);
  assert.match('.test { transition-timing-function: ease-in; }', easeInTransitionRe);
  assert.doesNotMatch('.test { transition: opacity 120ms ease-in-out}', easeInTransitionRe);
  assert.doesNotMatch('.test { transition-timing-function: ease-in-out; }', easeInTransitionRe);

  /**
   * Extracts effective CSS transition property names across all rules whose selector subject
   * matches a given class selector, applying per-rule declaration precedence and expanding
   * omitted shorthand properties to `all`.
   */
  const extractEffectiveTransitionProperties = (stylesheet: string, targetClass: string): string[] => {
    const props: string[] = [];
    const cleaned = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');
    const ruleRe = /([^{}@]+)\{([^{}]+)\}/g;

    const extractSubjectCompound = (selector: string): string => {
      let depth = 0;
      let lastCombinatorIdx = -1;
      for (let i = 0; i < selector.length; i++) {
        const ch = selector[i];
        if (ch === '[' || ch === '(') depth++;
        else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
        else if (depth === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '>' || ch === '+' || ch === '~')) {
          lastCombinatorIdx = i;
        }
      }
      return selector.slice(lastCombinatorIdx + 1).trim();
    };

    const subjectHasClass = (selector: string, className: string): boolean => {
      const subject = extractSubjectCompound(selector);
      const classes = subject.match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g) || [];
      return classes.includes(className);
    };

    let match: RegExpExecArray | null;
    while ((match = ruleRe.exec(cleaned)) !== null) {
      const selectors = match[1].split(',').map((s) => s.trim());
      if (!selectors.some((sel) => subjectHasClass(sel, targetClass))) continue;
      const decls = match[2].split(';');
      let ruleProps: string[] | null = null;
      let rulePropsImportant = false;
      for (const decl of decls) {
        const colonIdx = decl.indexOf(':');
        if (colonIdx === -1) continue;
        const propName = decl.slice(0, colonIdx).trim().toLowerCase();
        if (propName !== 'transition' && propName !== 'transition-property') continue;
        const rawDeclVal = decl.slice(colonIdx + 1);
        const isImportant = /!important\b/i.test(rawDeclVal);
        if (rulePropsImportant && !isImportant) continue;
        const rawValue = rawDeclVal.replace(/!important\b/gi, '').trim();
        if (!rawValue) continue;
        if (propName === 'transition-property') {
          const parsed = rawValue
            .split(',')
            .map((item) => item.trim().toLowerCase())
            .filter(Boolean);
          if (parsed.length > 0) {
            ruleProps = parsed;
            rulePropsImportant = isImportant;
          }
        } else {
          const items: string[] = [];
          let depth = 0;
          let buf = '';
          for (const ch of rawValue) {
            if (ch === '(') depth++;
            else if (ch === ')') depth = Math.max(0, depth - 1);
            if (ch === ',' && depth === 0) {
              items.push(buf.trim());
              buf = '';
            } else {
              buf += ch;
            }
          }
          if (buf.trim()) items.push(buf.trim());
          const parsed: string[] = [];
          for (const item of items) {
            const stripped = item
              .replace(/[a-z-]+\([^)]*\)/gi, ' ')
              .replace(/\b\d*\.?\d+(?:m?s)\b/gi, ' ')
              .trim();
            const tokens = stripped
              .split(/\s+/)
              .map((t) => t.toLowerCase())
              .filter(
                (t) =>
                  t &&
                  ![
                    'ease',
                    'ease-in',
                    'ease-out',
                    'ease-in-out',
                    'linear',
                    'step-start',
                    'step-end',
                    'normal',
                    'allow-discrete',
                  ].includes(t)
              );
            parsed.push(tokens[0] || 'all');
          }
          if (parsed.length > 0) {
            ruleProps = parsed;
            rulePropsImportant = isImportant;
          }
        }
      }
      if (ruleProps) {
        props.push(...ruleProps);
      }
    }
    return props;
  };

  const forbiddenViewportProps = new Set(['width', 'height', 'all']);
  const viewportTransitionProps = extractEffectiveTransitionProperties(css, '.reel-media-viewport');
  assert.ok(
    viewportTransitionProps.every((p) => !forbiddenViewportProps.has(p)),
    `.reel-media-viewport must not animate width/height/all (found: ${viewportTransitionProps.join(', ')})`
  );
  assert.deepEqual(
    extractEffectiveTransitionProperties('.reel-media-viewport { transition: 120ms linear; }', '.reel-media-viewport'),
    ['all'],
    'Shorthand transition without explicit property must resolve to implicit all'
  );
  assert.deepEqual(
    extractEffectiveTransitionProperties(
      '.reel-media-viewport { transition: 120ms linear; transition-property: opacity; }',
      '.reel-media-viewport'
    ),
    ['opacity'],
    'Explicit transition-property declaration must override preceding shorthand transition property in the same rule'
  );
  assert.deepEqual(
    extractEffectiveTransitionProperties(
      '.reel-media-viewport { transition: opacity 0.12s linear; }',
      '.reel-media-viewport'
    ),
    ['opacity'],
    'Opacity-only transition on .reel-media-viewport must remain permitted'
  );
  assert.deepEqual(
    extractEffectiveTransitionProperties(
      '.active.reel-media-viewport { transition: width 120ms linear; }',
      '.reel-media-viewport'
    ),
    ['width'],
    'Compound subject selector .active.reel-media-viewport must be checked'
  );
  assert.deepEqual(
    extractEffectiveTransitionProperties(
      '.reel-media-viewport .reel-poster-underlay { transition: width 120ms linear; }',
      '.reel-media-viewport'
    ),
    [],
    'Descendant selector targeting child element must not be treated as a viewport rule'
  );
  assert.match(
    css,
    /\.shortcuts-popover\s*\{[^}]*transform-origin\s*:\s*top right\s*;/,
    '.shortcuts-popover must scale from top right trigger origin'
  );
  assert.match(
    reducedMotionBlock,
    /\.shortcuts-popover[\s\S]*?animation\s*:\s*none\s*;/,
    'Reduced-motion block must disable .shortcuts-popover animation'
  );

  // 6. Lazy grid thumbnail hydration is wired cleanly in app.js
  assert.ok(js.includes('function observeGridCardsForThumbnails()'), 'app.js must wire lazy viewport grid thumbnail hydration');
  assert.ok(js.includes('function resetGridThumbnailHydration()'), 'app.js must cancel stale grid thumbnail lookups on navigation/reset');
  assert.ok(js.includes('MAX_GRID_THUMB_CONCURRENCY'), 'app.js must bound concurrent grid thumbnail lookups');

  // 7. 1-hour privacy auto-logout and inactivity tracking invariants
  assert.ok(js.includes('VAULT_INACTIVITY_TIMEOUT_MS = 60 * 60 * 1000'), 'app.js must define 1-hour inactivity timeout');
  assert.ok(js.includes('VAULT_LAST_ACTIVE_STORAGE'), 'app.js must track last active storage key');
  assert.ok(js.includes('function checkVaultInactivity'), 'app.js must implement checkVaultInactivity');

  // 8. FTUE onboarding and empty state invariants
  assert.ok(js.includes('ftue-onboarding-card'), 'app.js must define ftue-onboarding-card in empty state');
  assert.ok(js.includes('copy-bot-handle'), 'app.js must support copying bot handle in onboarding');
  assert.ok(css.includes('.ftue-onboarding-card'), 'style.css must style .ftue-onboarding-card');
  assert.ok(css.includes('.ftue-steps-grid'), 'style.css must style .ftue-steps-grid');

  // 9. Real-time search and creator filter enhancements
  assert.ok(html.includes('id="search-input"'), 'index.html must define search-input');
  assert.ok(html.includes('id="clear-search"'), 'index.html must define clear-search');
  assert.ok(js.includes("e.key === 'Escape' && searchInput.value"), 'app.js must clear search on Escape key');
  assert.ok(js.includes("e.key === 'Escape' && creatorFilterInput.value"), 'app.js must clear creator filter on Escape key');
  assert.ok(js.includes('state.filters.creatorId === id && id'), 'app.js must support 1-tap creator filter toggle-off');

  // 10. Continuous infinite scrolling and feed pagination invariants
  assert.ok(html.includes('id="catalog-sentinel"'), 'index.html must include catalog-sentinel for continuous scrolling');
  assert.ok(html.includes('id="catalog-scroll-spinner"'), 'index.html must include catalog-scroll-spinner');
  assert.ok(css.includes('.catalog-sentinel'), 'style.css must style .catalog-sentinel');
  assert.ok(css.includes('.catalog-scroll-spinner'), 'style.css must style .catalog-scroll-spinner');
  assert.ok(js.includes('function createFeedSlide('), 'app.js must extract createFeedSlide for modular slide rendering');
  assert.ok(js.includes('function appendFeedSlides('), 'app.js must implement appendFeedSlides to append slides without disrupting playback');
  assert.ok(js.includes('function loadMoreFeedReels('), 'app.js must implement loadMoreFeedReels for vertical feed pagination');
  assert.ok(js.includes('function loadMoreCatalogReels('), 'app.js must implement loadMoreCatalogReels for catalog continuous scroll');
  assert.ok(js.includes('function setupCatalogInfiniteObserver('), 'app.js must wire setupCatalogInfiniteObserver on catalog-sentinel');
  assert.ok(js.includes('index >= state.reels.length - 3 && state.reels.length < state.total'), 'app.js must prefetch next feed page before reaching the end');
});

test('VaultAuth Durable Hardening - issuance-scoped rollback, monotonic revocation fail-closed, and ledger rate limiter', async () => {
  const { resetSupabaseClientForTests } = await import('../src/db/client.ts');
  const {
    createOtpDurable,
    rollbackOtpDurable,
    requestOtpForUsername,
    revokeTokensForSenderDurable,
    isTokenRevokedForSenderDurable,
    otpVerifyRateLimiter,
    releaseOtpAttemptDurable,
    clearTokenRevocationsForTesting,
  } = await import('../src/services/vaultAuthService.ts');
  const { Repository } = await import('../src/db/repository.ts');

  const origUrl = process.env.SUPABASE_URL;
  const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origAdminUser = process.env.ADMIN_USERNAME;
  const origIgUser = process.env.INSTAGRAM_USER_ID;
  const origFetch = globalThis.fetch;

  type RpcBody = Record<string, unknown>;
  let rpcHandler: (rpcName: string, body: RpcBody) => Response = () =>
    new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });

  try {
    resetSupabaseClientForTests();
    clearTokenRevocationsForTesting();
    process.env.SUPABASE_URL = 'https://mock-reeler-test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
    process.env.ADMIN_USERNAME = 'admin_test';
    process.env.INSTAGRAM_USER_ID = 'admin_sender_1';

    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith('https://mock-reeler-test.supabase.co/rest/v1/rpc/')) {
        const rpcName = target.split('/rpc/')[1].split('?')[0];
        const parsed: RpcBody = typeof init?.body === 'string' && init.body ? (JSON.parse(init.body) as RpcBody) : {};
        return rpcHandler(rpcName, parsed);
      }
      if (target.startsWith('https://mock-reeler-test.supabase.co/rest/v1/vault_token_revocations')) {
        return rpcHandler('select_vault_token_revocations', {});
      }
      return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    // 1. Rollback distinguishes rolled_back, superseded, and genuine DB error
    let observedRollbackArgs: RpcBody | null = null;
    rpcHandler = (name, body) => {
      if (name === 'issue_vault_otp') {
        return new Response(JSON.stringify('11111111-1111-4111-8111-111111111111'), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (name === 'rollback_vault_otp') {
        observedRollbackArgs = body;
        return new Response(JSON.stringify('superseded'), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const issued = await createOtpDurable({ role: 'user', senderId: 'sender_rb_test' });
    assert.equal(issued.issuanceId, '11111111-1111-4111-8111-111111111111');
    const rbSuperseded = await rollbackOtpDurable(issued.principalKey, issued.issuanceId);
    assert.equal(rbSuperseded.status, 'superseded');
    assert.deepEqual(observedRollbackArgs, {
      p_principal_key: issued.principalKey,
      p_issuance_id: issued.issuanceId,
    });

    // Genuine rollback DB error must propagate through both rollbackOtpDurable and requestOtpForUsername
    rpcHandler = (name) => {
      if (name === 'issue_vault_otp') {
        return new Response(JSON.stringify('22222222-2222-4222-8222-222222222222'), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (name === 'rollback_vault_otp') {
        return new Response(JSON.stringify({ message: 'connection lost' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    await assert.rejects(
      requestOtpForUsername('admin_test', async () => false, 'admin_sender_1'),
      /Failed to roll back durable OTP/
    );

    // 2. Monotonic token revocation + fail-closed lookup + deleteUserDataForSender abort on revocation failure
    const tNew = Date.parse('2026-12-01T12:00:00.000Z');
    const tOld = Date.parse('2026-12-01T10:00:00.000Z');
    rpcHandler = (name) => {
      if (name === 'revoke_vault_tokens_for_sender') {
        return new Response(JSON.stringify('2026-12-01T12:00:00.000Z'), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const effective = await revokeTokensForSenderDurable('rev_unit_1', tOld);
    assert.equal(effective, tNew, 'Local cache must adopt greatest persisted revocation timestamp');

    rpcHandler = (name) => {
      if (name === 'select_vault_token_revocations') {
        return new Response(JSON.stringify({ message: 'db timeout' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    await assert.rejects(
      isTokenRevokedForSenderDurable('rev_lookup_fail', tNew),
      /Failed to verify token revocation state/
    );

    rpcHandler = (name) => {
      if (name === 'revoke_vault_tokens_for_sender') {
        return new Response(JSON.stringify({ message: 'revocation write failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    await assert.rejects(
      Repository.deleteUserDataForSender('rev_delete_fail'),
      /Failed to persist durable token revocation/
    );

    // 3. Ledger rate limiter fails closed on DB error and attaches attemptId on reservation
    rpcHandler = (name) => {
      if (name === 'reserve_rate_limit_attempt') {
        return new Response(JSON.stringify({ message: 'pg unavailable' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (name === 'release_rate_limit_attempt') {
        return new Response(JSON.stringify({ message: 'release failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    interface MockRateLimitResponse {
      status: (c: number) => MockRateLimitResponse;
      json: (b: { error?: string }) => void;
      setHeader: () => void;
    }
    let rlStatus = 200;
    let rlJson: { error?: string } | null = null;
    let rlNextCalled = false;
    const rlReq = { method: 'POST', url: '/auth/otp/verify', ip: '203.0.113.9', headers: {} } as unknown as import('express').Request;
    const rlRes: MockRateLimitResponse = {
      status: (c: number) => {
        rlStatus = c;
        return rlRes;
      },
      json: (b: { error?: string }) => {
        rlJson = b;
      },
      setHeader: () => {},
    };
    await new Promise<void>((resolve) => {
      const origJson = rlRes.json;
      rlRes.json = (b: { error?: string }) => {
        origJson(b);
        resolve();
      };
      otpVerifyRateLimiter(rlReq, rlRes as unknown as import('express').Response, () => {
        rlNextCalled = true;
        resolve();
      });
    });
    assert.equal(rlNextCalled, false, 'DB error during rate-limit reservation must fail closed');
    assert.equal(rlStatus, 503);
    assert.equal(rlJson?.error, 'AUTH_UNAVAILABLE');

    await assert.rejects(
      releaseOtpAttemptDurable('33333333-3333-4333-8333-333333333333'),
      /Failed to release durable OTP rate-limit attempt/
    );

    // 4. In-memory multi-issuance OTP history preserves A when B and C both fail delivery
    clearOtpsForTesting();
    const {
      createOtp: createSyncOtp,
      createOtpDurable: createInMemOtpDurable,
      rollbackOtpDurable: rollbackInMemOtpDurable,
      verifyOtp: verifySyncOtp,
    } = await import('../src/services/vaultAuthService.ts');
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    resetSupabaseClientForTests();
    const otpA = createSyncOtp({ role: 'user', senderId: 'hist_mem_user' });
    const otpB = await createInMemOtpDurable({ role: 'user', senderId: 'hist_mem_user' });
    const otpC = await createInMemOtpDurable({ role: 'user', senderId: 'hist_mem_user' });
    assert.equal((await rollbackInMemOtpDurable(otpC.principalKey, otpC.issuanceId)).status, 'rolled_back');
    assert.equal((await rollbackInMemOtpDurable(otpB.principalKey, otpB.issuanceId)).status, 'rolled_back');
    assert.equal(verifySyncOtp(otpA).valid, true, 'Original delivered OTP A must remain valid after B and C fail');
  } finally {
    globalThis.fetch = origFetch;
    if (origUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origUrl;
    if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
    if (origAdminUser === undefined) delete process.env.ADMIN_USERNAME;
    else process.env.ADMIN_USERNAME = origAdminUser;
    if (origIgUser === undefined) delete process.env.INSTAGRAM_USER_ID;
    else process.env.INSTAGRAM_USER_ID = origIgUser;
    clearTokenRevocationsForTesting();
    resetSupabaseClientForTests();
  }
});

test('Milestone 6 - burn-on-read magic link (/vault/unlock), HttpOnly cookie session, and optional Vault PIN gate', async () => {
  const {
    createMagicTokenDurable,
    consumeMagicTokenDurable,
    setVaultPinDurable,
    verifyVaultPinDurable,
    hasVaultPinDurable,
    removeVaultPinDurable,
    clearMagicAndPinsForTesting,
    generateUserVaultKey,
  } = await import('../src/services/vaultAuthService.ts');
  const { createApp } = await import('../src/server.ts');

  clearMagicAndPinsForTesting();

  // 1. Magic token is single-use burn-on-read and respects TTL
  const issued = await createMagicTokenDurable({ role: 'user', senderId: 'm6_user_1' }, 120_000);
  const firstUse = await consumeMagicTokenDurable(issued.token);
  assert.equal(firstUse.valid, true);
  assert.equal(firstUse.session?.senderId, 'm6_user_1');
  const secondUse = await consumeMagicTokenDurable(issued.token);
  assert.equal(secondUse.valid, false, 'Magic token must burn on first read');

  const expired = await createMagicTokenDurable({ role: 'user', senderId: 'm6_user_1' }, 10);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await consumeMagicTokenDurable(expired.token)).valid, false, 'Expired magic token must fail');

  // 2. HTTP /vault/unlock sets HttpOnly cookie, redirects to /, and second click returns 401
  const httpIssued = await createMagicTokenDurable({ role: 'user', senderId: 'm6_http_user' }, 120_000);
  const app = createApp();
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // GET /vault/unlock (including IG in-app browser & crawlers) must NOT burn the token
    const crawlerRes = await fetch(`${baseUrl}/vault/unlock?token=${encodeURIComponent(httpIssued.token)}`, {
      headers: { 'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' },
      redirect: 'manual',
    });
    assert.equal(crawlerRes.status, 200, 'Link-preview crawler should receive 200 HTML without burning token');

    const getUnlockRes = await fetch(`${baseUrl}/vault/unlock?token=${encodeURIComponent(httpIssued.token)}`, {
      redirect: 'manual',
    });
    assert.equal(getUnlockRes.status, 200, 'GET /vault/unlock renders 1-tap POST form so Open in Chrome preserves token');
    const getHtml = await getUnlockRes.text();
    assert.ok(getHtml.includes('action="/vault/unlock"'), 'Unlock page must submit via POST');

    const unlockRes = await fetch(`${baseUrl}/vault/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(httpIssued.token)}`,
      redirect: 'manual',
    });
    assert.equal(unlockRes.status, 302);
    assert.equal(unlockRes.headers.get('location'), '/?magic=1');
    const setCookie = unlockRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('reeler_vault_session='), 'Must set HttpOnly session cookie');
    assert.ok(setCookie.toLowerCase().includes('httponly'), 'Session cookie must be HttpOnly');

    const replayRes = await fetch(`${baseUrl}/vault/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(httpIssued.token)}`,
      redirect: 'manual',
    });
    assert.equal(replayRes.status, 401, 'Replaying burned magic link must return 401');

    // Cookie authenticates /api/session
    const cookiePair = setCookie.split(';')[0];
    const sessRes = await fetch(`${baseUrl}/api/session`, { headers: { Cookie: cookiePair } });
    const sessJson = (await sessRes.json()) as { authenticated: boolean; senderId: string; pinEnabled: boolean };
    assert.equal(sessJson.authenticated, true);
    assert.equal(sessJson.senderId, 'm6_http_user');
    assert.equal(sessJson.pinEnabled, false);

    // 3. Optional Vault PIN gates /api/reels until verified
    const pinUserSession = { role: 'user' as const, senderId: 'm6_pin_user' };
    const pinSetRes = await setVaultPinDurable(pinUserSession, '2580');
    assert.equal(pinSetRes.ok, true);
    assert.equal(await hasVaultPinDurable(pinUserSession), true);
    assert.equal(await verifyVaultPinDurable(pinUserSession, '2580'), true);
    assert.equal(await verifyVaultPinDurable(pinUserSession, '0000'), false);

    const pinUserKey = generateUserVaultKey('m6_pin_user', Date.now());
    const gatedRes = await fetch(`${baseUrl}/api/reels`, {
      headers: { 'X-Vault-Key': pinUserKey },
    });
    assert.equal(gatedRes.status, 403, 'PIN-protected vault must return 403 before PIN verification');

    const pinVerifyRes = await fetch(`${baseUrl}/api/auth/pin/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vault-Key': pinUserKey },
      body: JSON.stringify({ pin: '2580' }),
    });
    assert.equal(pinVerifyRes.status, 200);
    const pinCookie = (pinVerifyRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(pinCookie.includes('reeler_pin_verified='));

    const unlockedRes = await fetch(`${baseUrl}/api/reels`, {
      headers: { 'X-Vault-Key': pinUserKey, Cookie: pinCookie },
    });
    assert.equal(unlockedRes.status, 200, 'Verified PIN cookie must unlock /api/reels');

    assert.equal(await removeVaultPinDurable(pinUserSession, '2580'), true);
    assert.equal(await hasVaultPinDurable(pinUserSession), false);

    // 4. Logout succeeds even with expired/invalid session cookie and clears cookies
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: 'reeler_vault_session=invalid_expired_token' },
    });
    assert.equal(logoutRes.status, 200);
    const logoutCookies = logoutRes.headers.getSetCookie
      ? logoutRes.headers.getSetCookie()
      : (logoutRes.headers.get('set-cookie') || '').split(/,(?=\s*[^;=]+=)/);
    const sessionLogout = logoutCookies.find((c) => c.trim().startsWith('reeler_vault_session='));
    const pinLogout = logoutCookies.find((c) => c.trim().startsWith('reeler_pin_verified='));
    assert.ok(sessionLogout && sessionLogout.includes('Max-Age=0'), 'Logout must expire reeler_vault_session');
    assert.ok(pinLogout && pinLogout.includes('Max-Age=0'), 'Logout must expire reeler_pin_verified');

    // 5. Concurrent in-memory magic token consumption allows only 1 winner
    const raceTok = await createMagicTokenDurable({ role: 'user', senderId: 'm6_race_user' }, 120_000);
    const [raceA, raceB] = await Promise.all([
      consumeMagicTokenDurable(raceTok.token),
      consumeMagicTokenDurable(raceTok.token),
    ]);
    assert.equal([raceA.valid, raceB.valid].filter(Boolean).length, 1, 'Only one concurrent consumer may win');

    // 6. Worker iconv-lite shim implements synchronous StringDecoder write/end contract for raw-body and strips leading BOM
    const { getDecoder, decode } = await import('../src/utils/iconvLiteShim.ts');
    const dec = getDecoder('utf-8');
    const fullUtf8 = Buffer.from('{"ok":true,"emoji":"🎬"}', 'utf8');
    const splitAt = fullUtf8.length - 3; // split inside multi-byte emoji
    const decoded = dec.write(fullUtf8.subarray(0, splitAt)) + dec.write(fullUtf8.subarray(splitAt)) + dec.end();
    assert.equal(decoded, '{"ok":true,"emoji":"🎬"}');

    const bomDec = getDecoder('utf-8');
    const bomBytes = Buffer.from('\uFEFF{"ok":true,"inner":"\uFEFF"}', 'utf8');
    const bomDecoded = bomDec.write(bomBytes.subarray(0, 2)) + bomDec.write(bomBytes.subarray(2)) + bomDec.end();
    assert.equal(bomDecoded, '{"ok":true,"inner":"\uFEFF"}');
    assert.equal(decode(bomBytes, 'utf-8'), '{"ok":true,"inner":"\uFEFF"}');
  } finally {
    clearMagicAndPinsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Milestone 6 Phase 3: Client-side Web Crypto AES-GCM-256 note encryption & PUT /api/reels/:id/encrypted-note', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const vm = await import('node:vm');
  const { webcrypto } = await import('node:crypto');

  // 1. Load public/vaultCrypto.js in a browser-like sandbox with Web Crypto API
  const cryptoScript = fs.readFileSync(path.join(process.cwd(), 'public', 'vaultCrypto.js'), 'utf8');
  const sandbox: Record<string, any> = {
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    btoa: (str: string) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    window: undefined as any,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(cryptoScript, sandbox);

  const ReelerCrypto = sandbox.ReelerCrypto;
  assert.ok(ReelerCrypto && ReelerCrypto.isSupported(), 'ReelerCrypto should initialize with Web Crypto');
  assert.equal(ReelerCrypto.isUnlocked(), false);

  ReelerCrypto.unlockWithPin('2580');
  assert.equal(ReelerCrypto.isUnlocked(), true);

  const envelope = await ReelerCrypto.encryptNote({
    note: 'Try this pasta recipe tonight',
    tags: ['cooking', 'dinner'],
  });
  const parsedEnvelope = JSON.parse(envelope);
  assert.equal(parsedEnvelope.v, 1);
  assert.equal(parsedEnvelope.alg, 'AES-GCM');
  assert.equal(parsedEnvelope.kdf, 'PBKDF2-SHA256');
  assert.ok(!envelope.includes('pasta'), 'Ciphertext envelope must never contain plaintext');

  const decrypted = await ReelerCrypto.decryptNote(envelope);
  assert.equal(decrypted.note, 'Try this pasta recipe tonight');
  assert.deepEqual(Array.from(decrypted.tags), ['cooking', 'dinner']);

  // Wrong PIN must fail AES-GCM authentication tag verification
  ReelerCrypto.unlockWithPin('9999');
  await assert.rejects(() => ReelerCrypto.decryptNote(envelope), /DECRYPT_FAILED/);

  ReelerCrypto.lock();
  assert.equal(ReelerCrypto.isUnlocked(), false);
  await assert.rejects(() => ReelerCrypto.decryptNote(envelope), /CRYPTO_LOCKED/);

  // Race guard: lock() during in-flight encrypt/decrypt must reject with CRYPTO_LOCKED
  ReelerCrypto.unlockWithPin('2580');
  const inFlightDecrypt = ReelerCrypto.decryptNote(envelope);
  ReelerCrypto.lock();
  await assert.rejects(() => inFlightDecrypt, /CRYPTO_LOCKED/);

  // Multi-byte UTF-8 4000-char note + tags envelope fits within server validation bounds
  ReelerCrypto.unlockWithPin('2580');
  const utf8Envelope = await ReelerCrypto.encryptNote({
    note: '界'.repeat(4000),
    tags: ['unicode', 'long'],
  });
  ReelerCrypto.lock();

  // 2. Test API endpoint PUT /api/reels/:id/encrypted-note
  const { clearMagicAndPinsForTesting, generateUserVaultKey } = await import('../src/services/vaultAuthService.ts');
  const { createApp } = await import('../src/server.ts');
  const origNodeEnv = process.env.NODE_ENV;
  const origVaultAccessKey = process.env.VAULT_ACCESS_KEY;
  const origVaultSecret = process.env.VAULT_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.VAULT_ACCESS_KEY = 'test-e2e-admin-secret';
  process.env.VAULT_SECRET = 'test-e2e-vault-secret';
  await Repository.resetMemoryStoreForTests();
  clearMagicAndPinsForTesting();

  const reelA = await Repository.upsertSavedReel(
    {
      instagram_media_id: 'e2e_media_a',
      shortcode: 'e2e_sc_a',
      reel_url: 'https://www.instagram.com/reel/e2e_sc_a/',
      creator_id: 'creator_a',
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      instagram_sender_id: 'e2e_sender_a',
    },
    'creator_a_handle',
    'Creator A'
  );
  const reelB = await Repository.upsertSavedReel(
    {
      instagram_media_id: 'e2e_media_b',
      shortcode: 'e2e_sc_b',
      reel_url: 'https://www.instagram.com/reel/e2e_sc_b/',
      creator_id: 'creator_b',
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 2,
      instagram_sender_id: 'e2e_sender_b',
    },
    'creator_b_handle',
    'Creator B'
  );

  const keyA = generateUserVaultKey('e2e_sender_a', Date.now());
  const app = createApp();
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;

  try {
    // Unauthenticated request rejected
    const unauthRes = await fetch(`${baseUrl}/reels/${reelA.id}/encrypted-note`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ encryptedNote: envelope }),
    });
    assert.equal(unauthRes.status, 401);

    // Plaintext note rejected by envelope validator
    const plaintextRes = await fetch(`${baseUrl}/reels/${reelA.id}/encrypted-note`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-vault-key': keyA,
      },
      body: JSON.stringify({ encryptedNote: 'not encrypted plaintext' }),
    });
    assert.equal(plaintextRes.status, 400);
    const plaintextBody = await plaintextRes.json();
    assert.equal(plaintextBody.error, 'INVALID_ENCRYPTED_NOTE');

    // Cross-sender isolation enforced
    const crossSenderRes = await fetch(`${baseUrl}/reels/${reelB.id}/encrypted-note`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-vault-key': keyA,
      },
      body: JSON.stringify({ encryptedNote: envelope }),
    });
    assert.equal(crossSenderRes.status, 404);

    // Valid ciphertext envelope persisted and returned
    const saveRes = await fetch(`${baseUrl}/reels/${reelA.id}/encrypted-note`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-vault-key': keyA,
      },
      body: JSON.stringify({ encryptedNote: envelope }),
    });
    assert.equal(saveRes.status, 200);
    const savedBody = await saveRes.json();
    assert.equal(savedBody.id, reelA.id);
    assert.equal(savedBody.encrypted_note, envelope);

    // 4000-char multi-byte UTF-8 note envelope is also accepted
    const utf8SaveRes = await fetch(`${baseUrl}/reels/${reelA.id}/encrypted-note`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-vault-key': keyA,
      },
      body: JSON.stringify({ encryptedNote: utf8Envelope }),
    });
    assert.equal(utf8SaveRes.status, 200);

    // Clearing with null succeeds
    const clearRes = await fetch(`${baseUrl}/reels/${reelA.id}/encrypted-note`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-vault-key': keyA,
      },
      body: JSON.stringify({ encryptedNote: null }),
    });
    assert.equal(clearRes.status, 200);
    const clearedBody = await clearRes.json();
    assert.equal(clearedBody.encrypted_note, null);
  } finally {
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    if (origVaultAccessKey === undefined) delete process.env.VAULT_ACCESS_KEY;
    else process.env.VAULT_ACCESS_KEY = origVaultAccessKey;
    if (origVaultSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origVaultSecret;
    await Repository.resetMemoryStoreForTests();
    clearMagicAndPinsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('VaultAuthService - per-principal PIN limiter blocks multi-IP brute force without locking unrelated users', async () => {
  const { clearMagicAndPinsForTesting } = await import('../src/services/vaultAuthService.ts');
  clearOtpRateLimitsForTesting();
  clearMagicAndPinsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  const origSecret = process.env.VAULT_SECRET;
  process.env.VAULT_SECRET = 'test-pin-limiter-secret';

  try {
    const keyVictim = generateUserVaultKey('pin_victim_user', Date.now());
    const keyOther = generateUserVaultKey('pin_other_user', Date.now());

    // Set PIN for both users
    const set1 = await fetch(`${baseUrl}/auth/pin/set`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vault-key': keyVictim, 'x-forwarded-for': '10.1.1.1' },
      body: JSON.stringify({ pin: '4829' }),
    });
    assert.equal(set1.status, 200);
    const set2 = await fetch(`${baseUrl}/auth/pin/set`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vault-key': keyOther, 'x-forwarded-for': '10.2.2.1' },
      body: JSON.stringify({ pin: '7391' }),
    });
    assert.equal(set2.status, 200);

    // Rotate 5 different attacker IPs against victim's PIN -> 6th attempt from a brand-new IP must be 429
    for (let i = 1; i <= 5; i++) {
      const res = await fetch(`${baseUrl}/auth/pin/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-vault-key': keyVictim, 'x-forwarded-for': `203.0.113.${i}` },
        body: JSON.stringify({ pin: `000${i}` }),
      });
      assert.equal(res.status, 401);
    }

    const blockedRes = await fetch(`${baseUrl}/auth/pin/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vault-key': keyVictim, 'x-forwarded-for': '198.51.100.77' },
      body: JSON.stringify({ pin: '4829' }),
    });
    assert.equal(blockedRes.status, 429, '6th attempt against same principal across rotated IPs must be 429');
    assert.ok(blockedRes.headers.get('retry-after'), '429 response must include Retry-After');

    // Unrelated user must NOT be locked out
    const otherRes = await fetch(`${baseUrl}/auth/pin/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vault-key': keyOther, 'x-forwarded-for': '198.51.100.88' },
      body: JSON.stringify({ pin: '7391' }),
    });
    assert.equal(otherRes.status, 200, 'Unrelated user must not be affected by victim PIN lockout');
  } finally {
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    clearOtpRateLimitsForTesting();
    clearMagicAndPinsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('VaultAuthService - distributed OTP code-guess and subnet limiters block spraying without global DoS', async () => {
  clearOtpRateLimitsForTesting();
  const { checkOtpCodeGuessAllowed, getClientSubnet } = await import('../src/services/vaultAuthService.ts');
  assert.equal(getClientSubnet('::ffff:192.0.2.44'), 'v4:192.0.2.0/24');
  assert.equal(getClientSubnet('2001:0db8:85a3:0000:0000:8a2e:0370:7334'), 'v6:2001:0db8:85a3::/48');

  // 3 guesses for the same candidate code succeed; 4th is blocked, while a different code is unaffected
  for (let i = 0; i < 3; i++) {
    const r = await checkOtpCodeGuessAllowed('123456');
    assert.equal(r.allowed, true);
  }
  const fourth = await checkOtpCodeGuessAllowed('123456');
  assert.equal(fourth.allowed, false, '4th distributed guess for same candidate OTP must be blocked');
  const otherCode = await checkOtpCodeGuessAllowed('654321');
  assert.equal(otherCode.allowed, true, 'Other candidate OTP codes must not be globally locked out');
  clearOtpRateLimitsForTesting();
});

test('VaultAuthService - POST /api/auth/key/exchange issues HttpOnly cookie, rejects expired keys, and clears on logout', async () => {
  clearOtpRateLimitsForTesting();
  const { clearMagicAndPinsForTesting, setVaultPinDurable } = await import('../src/services/vaultAuthService.ts');
  clearMagicAndPinsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', vaultAuthMiddleware, apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  const origSecret = process.env.VAULT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  process.env.VAULT_SECRET = 'test-exchange-secret';
  process.env.NODE_ENV = 'staging';

  try {
    const validKey = generateUserVaultKey('exchange_user_1', Date.now());
    const expiredKey = generateUserVaultKey('exchange_user_1', Date.now() - 16 * 24 * 60 * 60 * 1000);
    await setVaultPinDurable({ role: 'user', senderId: 'exchange_user_1' }, '2468');

    // Expired key rejected with 401
    const badRes = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: expiredKey }),
    });
    assert.equal(badRes.status, 401);

    // Valid key exchanges for HttpOnly cookie even under hosted vaultAuthMiddleware, and accurately reports pinUnlocked=false
    const okRes = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: validKey }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    const setCookie = okRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('reeler_vault_session='), 'Exchange must set HttpOnly session cookie');
    assert.ok(/httponly/i.test(setCookie), 'Session cookie must be HttpOnly');
    const body = (await okRes.json()) as any;
    assert.equal(body.authenticated, true);
    assert.equal(body.pinEnabled, true);
    assert.equal(body.pinUnlocked, false, 'Unverified PIN must report pinUnlocked=false');
    assert.equal(body.vaultKey, undefined, 'Key exchange must not echo raw vaultKey back to JS');

    const cookiePair = setCookie.split(';')[0];
    const sessRes = await fetch(`${baseUrl}/session`, { headers: { Cookie: cookiePair } });
    assert.equal(sessRes.status, 200);
    const sessBody = (await sessRes.json()) as any;
    assert.equal(sessBody.authenticated, true);
    assert.equal(sessBody.senderId, 'exchange_user_1');
    assert.equal(sessBody.pinUnlocked, false);

    const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookiePair },
    });
    assert.equal(logoutRes.status, 200);
    const logoutCookie = logoutRes.headers.get('set-cookie') || '';
    assert.ok(/max-age=0/i.test(logoutCookie) || /expires=thu, 01 jan 1970/i.test(logoutCookie));
  } finally {
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    clearOtpRateLimitsForTesting();
    clearMagicAndPinsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Frontend URL-key auth (?key= and ?vault_key=) exchanges for HttpOnly cookie and fails closed on invalid/expired keys', async () => {
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  const appJs = fsMod.readFileSync(pathMod.resolve('public/app.js'), 'utf8');

  // Verify static wiring in public/app.js: no direct setVaultAccessKey(keyFromUrl), strips URL, calls exchangeVaultKeyForCookie
  assert.ok(appJs.includes('let pendingUrlVaultKey = \'\';'));
  assert.ok(!appJs.includes('setVaultAccessKey(keyFromUrl.trim())'), 'Must never mark session active before cookie exchange');
  assert.ok(appJs.includes('await exchangeVaultKeyForCookie(urlKey)'));
  assert.ok(appJs.includes('showVaultGateScreen(urlKeyExchangeError, { preserveWorkspace: false })'));

  // End-to-end HTTP simulation of ?key= and ?vault_key= flows against live router + vaultAuthMiddleware
  clearOtpRateLimitsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', vaultAuthMiddleware, apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  const origSecret = process.env.VAULT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  process.env.VAULT_SECRET = 'test-url-key-secret';
  process.env.NODE_ENV = 'staging';

  try {
    const validKey = generateUserVaultKey('url_user_1', Date.now());
    const expiredKey = generateUserVaultKey('url_user_1', Date.now() - 16 * 24 * 60 * 60 * 1000);

    for (const param of ['key', 'vault_key'] as const) {
      const url = new URL(`https://reeler.example/?${param}=${encodeURIComponent(validKey)}&view=grid`);
      const captured = url.searchParams.get('key') || url.searchParams.get('vault_key') || '';
      url.searchParams.delete('key');
      url.searchParams.delete('vault_key');
      assert.equal(captured, validKey);
      assert.equal(url.search, '?view=grid', `Sensitive ${param} param must be stripped from URL`);

      const exRes = await fetch(`${baseUrl}/auth/key/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: captured }),
      });
      assert.equal(exRes.status, 200, `Valid ${param} exchange must succeed`);
      const cookie = (exRes.headers.get('set-cookie') || '').split(';')[0];
      assert.ok(cookie.startsWith('reeler_vault_session='));

      const sessRes = await fetch(`${baseUrl}/session`, { headers: { Cookie: cookie } });
      assert.equal(sessRes.status, 200);
      const sess = (await sessRes.json()) as any;
      assert.equal(sess.authenticated, true);
      assert.equal(sess.senderId, 'url_user_1');
    }

    // Invalid and expired URL keys must fail exchange and leave /session unauthenticated
    for (const badKey of ['tampered.bad.key', expiredKey]) {
      const badEx = await fetch(`${baseUrl}/auth/key/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: badKey }),
      });
      assert.equal(badEx.status, 401);
      assert.equal(badEx.headers.get('set-cookie'), null, 'Failed exchange must not set session cookie');
      const unauthSess = await fetch(`${baseUrl}/session`);
      assert.equal(unauthSess.status, 401);
      assert.notEqual(((await unauthSess.json()) as any).authenticated, true);
    }
  } finally {
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    clearOtpRateLimitsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /api/auth/otp/verify fails closed (503) on DB timeout, connection failure, or unexpected response without leaking DB details', async () => {
  clearOtpRateLimitsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', vaultAuthMiddleware, apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;

  const origSupaUrl = process.env.SUPABASE_URL;
  const origSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origFetch = globalThis.fetch;
  process.env.SUPABASE_URL = 'https://failclosed-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';

  try {
    const scenarios = [
      {
        name: 'connection failure on otp_guess RPC',
        handler: async (url: string) => {
          if (url.includes('/rpc/reserve_rate_limit_attempt')) {
            // Allow first 2 calls (IP + subnet) then fail on 3rd (otp_guess)
            return null;
          }
          return new Response('{}', { status: 200 });
        },
        failMode: 'throw_on_3rd' as const,
      },
      {
        name: 'timeout error on otp_guess RPC',
        failMode: 'timeout_on_3rd' as const,
      },
      {
        name: 'malformed 500 JSON from Supabase on otp_guess RPC',
        failMode: 'unexpected_500_on_3rd' as const,
      },
    ];

    for (const sc of scenarios) {
      let rpcCount = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) {
          return origFetch(input, init);
        }
        if (url.includes('/rpc/reserve_rate_limit_attempt')) {
          rpcCount++;
          if (rpcCount <= 2) {
            return new Response(JSON.stringify([{ allowed: true, attempt_id: `att_${rpcCount}`, attempt_count: 1 }]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (sc.failMode === 'throw_on_3rd') {
            throw new Error('ECONNREFUSED postgres internal_secret_host:5432');
          }
          if (sc.failMode === 'timeout_on_3rd') {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          }
          return new Response('unexpected_internal_db_stack_trace', { status: 500 });
        }
        if (url.includes('/rpc/release_rate_limit_attempt')) {
          return new Response('true', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;

      const res = await fetch(`${baseUrl}/auth/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456' }),
      });
      assert.equal(res.status, 503, `${sc.name} must fail closed with 503`);
      const body = (await res.json()) as any;
      assert.equal(body.error, 'AUTH_UNAVAILABLE');
      assert.ok(!JSON.stringify(body).includes('internal_secret_host'), 'Must not leak DB error details');
      assert.ok(!JSON.stringify(body).includes('unexpected_internal_db_stack_trace'));
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupaUrl;
    if (origSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origSupaKey;
    clearOtpRateLimitsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Frontend syncBrowserTimezone works for HttpOnly cookie sessions without JS-readable vault key', async () => {
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');
  const vmMod = await import('node:vm');
  const appJs = fsMod.readFileSync(pathMod.resolve('public/app.js'), 'utf8');

  const syncMatch = appJs.match(/function syncBrowserTimezone\(\) \{[\s\S]*?\n\}/);
  assert.ok(syncMatch, 'syncBrowserTimezone function must exist in public/app.js');
  assert.ok(!syncMatch[0].includes('getVaultAccessKey'), 'syncBrowserTimezone must not require JS-readable vault key');
  assert.ok(!syncMatch[0].includes('X-Vault-Key'), 'syncBrowserTimezone must rely on HttpOnly cookie, not X-Vault-Key');
  assert.ok(syncMatch[0].includes('isVaultAuthenticated()'), 'syncBrowserTimezone must check isVaultAuthenticated()');

  clearOtpRateLimitsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', vaultAuthMiddleware, apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  const origSecret = process.env.VAULT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  process.env.VAULT_SECRET = 'test-tz-sync-secret';
  process.env.NODE_ENV = 'staging';

  try {
    const validKey = generateUserVaultKey('tz_cookie_user_1', Date.now());
    const exchangeRes = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: validKey }),
    });
    assert.equal(exchangeRes.status, 200);
    const cookiePair = (exchangeRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookiePair.includes('reeler_vault_session='));

    const runSyncHarness = async (opts: {
      authenticated: boolean;
      cookie?: string;
    }): Promise<{ fetchCount: number; lastStatus: number | null; sentXVaultKey: boolean }> => {
      let fetchCount = 0;
      let lastStatus: number | null = null;
      let sentXVaultKey = false;
      const pending: Array<Promise<void>> = [];

      const ctx = vmMod.createContext({
        Intl,
        isVaultAuthenticated: () => opts.authenticated,
        getVaultAccessKey: () => '',
        generateIdempotencyKey: () => `tz_idem_${Date.now()}`,
        fetch: (url: string, init: RequestInit) => {
          fetchCount++;
          const headers = (init?.headers || {}) as Record<string, string>;
          if ('X-Vault-Key' in headers || 'x-vault-key' in headers) {
            sentXVaultKey = true;
          }
          const targetUrl = url.startsWith('/api/') ? `${baseUrl}${url.slice(4)}` : url;
          const p = fetch(targetUrl, {
            ...init,
            headers: {
              ...headers,
              ...(opts.cookie ? { Cookie: opts.cookie } : {}),
            },
          }).then((r) => {
            lastStatus = r.status;
          });
          pending.push(p);
          return p;
        },
      });
      vmMod.runInContext(`${syncMatch[0]}\nsyncBrowserTimezone();`, ctx);
      await Promise.all(pending);
      return { fetchCount, lastStatus, sentXVaultKey };
    };

    // 1 & 4. Authenticated cookie session with no JS-readable vault key
    const authRes = await runSyncHarness({ authenticated: true, cookie: cookiePair });
    assert.equal(authRes.fetchCount, 1);
    assert.equal(authRes.sentXVaultKey, false);
    assert.equal(authRes.lastStatus, 200, 'Cookie-authenticated timezone sync must succeed with 200');

    // 2. Unauthenticated visitor must not dispatch timezone PATCH
    const unauthRes = await runSyncHarness({ authenticated: false });
    assert.equal(unauthRes.fetchCount, 0);

    // 3. Failed/expired session (authenticated flag stale, no valid cookie) fails non-fatally with 401
    const failedSessionRes = await runSyncHarness({ authenticated: true, cookie: 'reeler_vault_session=invalid.sig' });
    assert.equal(failedSessionRes.fetchCount, 1);
    assert.equal(failedSessionRes.lastStatus, 401);
  } finally {
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    clearOtpRateLimitsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Two-phase POST /api/auth/key/exchange preserves existing vault cookie on cancel, wrong PIN, or 503, and switches atomically on commit', async () => {
  const { setVaultPinDurable, clearMagicAndPinsForTesting } = await import('../src/services/vaultAuthService.ts');
  clearOtpRateLimitsForTesting();
  clearMagicAndPinsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', vaultAuthMiddleware, apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  const origSecret = process.env.VAULT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  process.env.VAULT_SECRET = 'test-two-phase-switch-secret';
  process.env.NODE_ENV = 'staging';

  try {
    const keyA = generateUserVaultKey('switch_user_a', Date.now());
    const keyB = generateUserVaultKey('switch_user_b_pin', Date.now());
    await setVaultPinDurable({ role: 'user', senderId: 'switch_user_b_pin' }, '9876');

    // Initial login to Vault A (no PIN)
    const loginA = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: keyA, commit: true }),
    });
    assert.equal(loginA.status, 200);
    const cookieA = (loginA.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookieA.includes('reeler_vault_session='));

    // Scenario C: Phase 1 preview (commit: false) for Vault B does NOT set or overwrite cookie A
    const previewB = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ key: keyB, commit: false }),
    });
    assert.equal(previewB.status, 200);
    assert.equal(previewB.headers.get('set-cookie'), null, 'Phase 1 preview must never mutate browser cookies');
    const previewBody = (await previewB.json()) as any;
    assert.equal(previewBody.pendingCommit, true);
    assert.equal(previewBody.pinEnabled, true);
    assert.equal(previewBody.senderId, 'switch_user_b_pin');

    // Scenario E: Phase 2 with wrong PIN for Vault B returns 401 and does NOT overwrite cookie A
    const badPinB = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ key: keyB, pin: '0000', commit: true }),
    });
    assert.equal(badPinB.status, 401);
    assert.equal(badPinB.headers.get('set-cookie'), null, 'Wrong PIN must never overwrite active session cookie');

    // Verify cookie A still authenticates as switch_user_a
    const stillARes = await fetch(`${baseUrl}/session`, { headers: { Cookie: cookieA } });
    assert.equal(stillARes.status, 200);
    assert.equal(((await stillARes.json()) as any).senderId, 'switch_user_a');

    // Scenario A/F: Phase 2 with valid PIN for Vault B commits both session + PIN cookies atomically
    const commitB = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ key: keyB, pin: '9876', commit: true }),
    });
    assert.equal(commitB.status, 200);
    const setCookiesB = commitB.headers.getSetCookie ? commitB.headers.getSetCookie() : [commitB.headers.get('set-cookie') || ''];
    const cookieHeaderB = setCookiesB.map((c) => c.split(';')[0]).join('; ');
    assert.ok(cookieHeaderB.includes('reeler_vault_session='));
    assert.ok(cookieHeaderB.includes('reeler_pin_verified='));

    const sessB = await fetch(`${baseUrl}/session`, { headers: { Cookie: cookieHeaderB } });
    assert.equal(sessB.status, 200);
    const sessBBody = (await sessB.json()) as any;
    assert.equal(sessBBody.senderId, 'switch_user_b_pin');
    assert.equal(sessBBody.pinUnlocked, true);

    // Scenario F reverse: Switching back to non-PIN Vault A clears stale reeler_vault_pin cookie
    const commitBackA = await fetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeaderB },
      body: JSON.stringify({ key: keyA, commit: true }),
    });
    assert.equal(commitBackA.status, 200);
    const setCookiesBackA = commitBackA.headers.getSetCookie ? commitBackA.headers.getSetCookie() : [commitBackA.headers.get('set-cookie') || ''];
    assert.ok(setCookiesBackA.some((c) => c.includes('reeler_pin_verified=;') && /max-age=0/i.test(c)), 'Switching to non-PIN vault must clear stale PIN cookie');
  } finally {
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    clearOtpRateLimitsForTesting();
    clearMagicAndPinsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /api/auth/key/exchange async pinVerifyRateLimiter handles mocked Supabase 429, 503, success, early finish, and client close without hanging', async () => {
  clearOtpRateLimitsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', vaultAuthMiddleware, apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  const origSecret = process.env.VAULT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  const origSupaUrl = process.env.SUPABASE_URL;
  const origSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origFetch = globalThis.fetch;

  process.env.VAULT_SECRET = 'test-async-pin-limiter-secret';
  process.env.NODE_ENV = 'staging';
  process.env.SUPABASE_URL = 'https://mock-async-pin.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock_service_role_key';

  try {
    const cryptoMod = await import('node:crypto');
    const pinSalt = '0123456789abcdef0123456789abcdef';
    const pinHash = `scrypt$${pinSalt}$${cryptoMod.scryptSync('4321', pinSalt, 64).toString('hex')}`;
    const keyUser = generateUserVaultKey('async_pin_u', Date.now());

    const makeMockFetch = (mode: '429' | '503' | 'success' | 'slow_success') =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) {
          return origFetch(input, init);
        }
        if (url.includes('/rest/v1/vault_token_revocations')) {
          return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/rest/v1/vault_pins')) {
          return new Response(JSON.stringify({ pin_hash: pinHash }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/rpc/reserve_rate_limit_attempt')) {
          if (mode === 'slow_success') {
            await new Promise((r) => setTimeout(r, 80));
          }
          if (mode === '503') {
            return new Response('db down', { status: 500 });
          }
          if (mode === '429') {
            return new Response(JSON.stringify([{ allowed: false, attempt_id: null, attempt_count: 5, retry_after_sec: 30 }]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify([{ allowed: true, attempt_id: 'att_pin_1', attempt_count: 1 }]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/rpc/release_rate_limit_attempt')) {
          return new Response('true', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;

    // 1. Async 429 from durable reservation does NOT hang and returns 429 without setting session cookie
    globalThis.fetch = makeMockFetch('429');
    const res429 = await origFetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.42' },
      body: JSON.stringify({ key: keyUser, pin: '4321', commit: true }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(res429.status, 429);
    assert.equal(res429.headers.get('set-cookie'), null);

    // 2. Async 503 from durable reservation failure does NOT hang and returns 503 without setting session cookie
    globalThis.fetch = makeMockFetch('503');
    const res503 = await origFetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.42' },
      body: JSON.stringify({ key: keyUser, pin: '4321', commit: true }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(res503.status, 503);
    assert.equal(res503.headers.get('set-cookie'), null);

    // 3. Successful async durable reservation + valid PIN returns 200 and sets both cookies
    globalThis.fetch = makeMockFetch('success');
    const resOk = await origFetch(`${baseUrl}/auth/key/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.42' },
      body: JSON.stringify({ key: keyUser, pin: '4321', commit: true }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(resOk.status, 200);
    const cookiesOk = resOk.headers.getSetCookie ? resOk.headers.getSetCookie() : [resOk.headers.get('set-cookie') || ''];
    assert.ok(cookiesOk.some((c) => c.includes('reeler_vault_session=')));
    assert.ok(cookiesOk.some((c) => c.includes('reeler_pin_verified=')));

    // 4. Response finishes early before slow async reservation settles -> settles once without calling next() or leaking listeners
    const { EventEmitter } = await import('node:events');
    const { pinVerifyRateLimiter } = await import('../src/services/vaultAuthService.ts');
    globalThis.fetch = makeMockFetch('slow_success');
    const mockReq: any = {
      vaultUser: { role: 'user', senderId: 'async_pin_u' },
      ip: '198.51.100.43',
      headers: {},
      socket: { remoteAddress: '198.51.100.43' },
    };
    const mockRes: any = new EventEmitter();
    mockRes.headersSent = false;
    mockRes.writableEnded = false;
    mockRes.setHeader = () => {};
    mockRes.status = () => mockRes;
    mockRes.json = () => mockRes;
    let nextCalls = 0;
    const earlyFinishPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const onResponseEnd = () => settle(false);
      const settle = (passed: boolean) => {
        if (settled) return;
        settled = true;
        mockRes.removeListener('finish', onResponseEnd);
        mockRes.removeListener('close', onResponseEnd);
        resolve(passed);
      };
      mockRes.once('finish', onResponseEnd);
      mockRes.once('close', onResponseEnd);
      pinVerifyRateLimiter(mockReq, mockRes, () => {
        nextCalls++;
        settle(!mockRes.headersSent && !mockRes.writableEnded);
      });
    });
    mockRes.headersSent = true;
    mockRes.writableEnded = true;
    mockRes.emit('finish');
    assert.equal(await earlyFinishPromise, false);
    assert.equal(mockRes.listenerCount('finish'), 0, 'finish listener must be cleaned up');
    assert.equal(mockRes.listenerCount('close'), 0, 'close listener must be cleaned up');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(nextCalls, 1, 'async next() fires only after finish; settle guard prevents double-resolve');

    // 5. Client connection closes before slow async reservation settles -> settles cleanly without hanging
    globalThis.fetch = makeMockFetch('slow_success');
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 15);
    await assert.rejects(
      () =>
        origFetch(`${baseUrl}/auth/key/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.42' },
          body: JSON.stringify({ key: keyUser, pin: '4321', commit: true }),
          signal: abortCtrl.signal,
        }),
      /abort/i,
    );
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    globalThis.fetch = origFetch;
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    if (origSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupaUrl;
    if (origSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origSupaKey;
    clearOtpRateLimitsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /api/auth/otp/verify with commit: false returns vaultKey without mutating existing session cookie', async () => {
  clearOtpRateLimitsForTesting();
  clearOtpsForTesting();
  const expressMod = await import('express');
  const testApp = expressMod.default();
  testApp.set('trust proxy', true);
  testApp.use(expressMod.default.json());
  const { apiRouter } = await import('../src/api/router.ts');
  testApp.use('/api', vaultAuthMiddleware, apiRouter);

  const server = testApp.listen(0);
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  const origSecret = process.env.VAULT_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  process.env.VAULT_SECRET = 'test-otp-preview-secret';
  process.env.NODE_ENV = 'staging';

  try {
    const otpCode = createOtp({ role: 'user', senderId: 'otp_preview_user' });
    const otpPreviewRes = await fetch(`${baseUrl}/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.44' },
      body: JSON.stringify({ code: otpCode, commit: false }),
    });
    assert.equal(otpPreviewRes.status, 200);
    assert.equal(otpPreviewRes.headers.get('set-cookie'), null, 'OTP commit:false must not set cookie');
    const otpPreviewBody = (await otpPreviewRes.json()) as any;
    assert.ok(otpPreviewBody.vaultKey);
    assert.equal(otpPreviewBody.senderId, 'otp_preview_user');
  } finally {
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    clearOtpRateLimitsForTesting();
    clearOtpsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
