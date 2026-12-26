import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  createRateLimiter,
  getClientIp,
  safeStringEqual,
  securityHeadersMiddleware,
} from '../src/middleware/security.ts';
import {
  clearIdempotencyStoreForTesting,
  computePayloadFingerprint,
  createIdempotencyMiddleware,
  idempotencyMiddleware,
} from '../src/middleware/idempotency.ts';
import {
  clearOtpRateLimitsForTesting,
  clearOtpsForTesting,
  createOtp,
  generateUserVaultKey,
  getAdminVaultKey,
  getVaultSecret,
  OtpCapacityError,
  requestOtpForUsername,
  requireAdminVaultMiddleware,
  resolveConfiguredVaultSecret,
  vaultAuthMiddleware,
  verifyOtp,
} from '../src/services/vaultAuthService.ts';
import { apiRouter, resetApiRateLimitersForTesting } from '../src/api/router.ts';
import { resetFeedMetaResolverStateForTests } from '../src/services/reelMetadataResolver.ts';
import { createApp, resolveListenHost } from '../src/server.ts';
import { MetaInstagramBotService } from '../src/services/metaInstagramBotService.ts';
import { Repository } from '../src/db/repository.ts';

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          clearTimeout(forceCloseTimer);
          resolve();
        }
      };
      const forceCloseTimer = setTimeout(() => {
        server.closeAllConnections?.();
        finish();
      }, 1000);
      forceCloseTimer.unref();
      server.close(() => finish());
      server.closeIdleConnections?.();
    });
  }
}

test('Security - local development server binds loopback while hosted server remains externally reachable', () => {
  const envKeys = [
    'NODE_ENV',
    'APP_ENV',
    'RENDER',
    'RENDER_EXTERNAL_URL',
    'FLY_APP_NAME',
    'HEROKU_APP_ID',
    'DYNO',
    'RAILWAY_ENVIRONMENT',
    'VERCEL',
    'AWS_EXECUTION_ENV',
    'ECS_CONTAINER_METADATA_URI',
    'KUBERNETES_SERVICE_HOST',
  ];
  const original = new Map(envKeys.map((key) => [key, process.env[key]]));
  try {
    for (const key of envKeys) delete process.env[key];
    process.env.NODE_ENV = 'development';
    assert.equal(resolveListenHost(), '127.0.0.1');

    process.env.NODE_ENV = 'production';
    assert.equal(resolveListenHost(), '0.0.0.0');
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Security - safeStringEqual performs constant-time comparison across lengths and UTF-8 strings', () => {
  assert.equal(safeStringEqual('abc123', 'abc123'), true);
  assert.equal(safeStringEqual('abc123', 'abc124'), false);
  assert.equal(safeStringEqual('short', 'much-longer-string'), false);
  assert.equal(safeStringEqual('café', 'cafe'), false);
});

test('Security - securityHeadersMiddleware sets CSP, nosniff, frame deny, and HSTS on HTTPS', async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(securityHeadersMiddleware);
  app.get('/ping', (_req, res) => res.json({ ok: true }));

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/ping`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.match(res.headers.get('content-security-policy') || '', /script-src 'self'/);
    const csp = res.headers.get('content-security-policy') || '';
    const directive = (name: string) =>
      csp.split(';').map((value) => value.trim()).find((value) => value.startsWith(`${name} `)) || '';
    assert.equal(
      directive('img-src'),
      "img-src 'self' data: blob: https://cdninstagram.com https://*.cdninstagram.com https://fbcdn.net https://*.fbcdn.net https://fbsbx.com https://*.fbsbx.com",
    );
    assert.equal(directive('style-src'), "style-src 'self'");
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/);
  });
});

test('Security - createRateLimiter enforces limits and evicts oldest keys under IP rotation instead of locking out users', async () => {
  const limiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxTrackedKeys: 10,
    errorCode: 'TEST_RATE_LIMITED',
    keyGenerator: (req) => String(req.headers['x-test-ip'] || 'default'),
  });

  const app = express();
  app.use(limiter.middleware);
  app.get('/data', (_req, res) => res.json({ ok: true }));

  await withServer(app, async (baseUrl) => {
    // 1. Standard per-key enforcement
    const r1 = await fetch(`${baseUrl}/data`, { headers: { 'x-test-ip': '10.0.0.1' } });
    const r2 = await fetch(`${baseUrl}/data`, { headers: { 'x-test-ip': '10.0.0.1' } });
    const r3 = await fetch(`${baseUrl}/data`, { headers: { 'x-test-ip': '10.0.0.1' } });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(r3.headers.get('retry-after'), '429 must include Retry-After header');
    const body3 = (await r3.json()) as any;
    assert.equal(body3.error, 'TEST_RATE_LIMITED');

    // 2. Flood 25 rotating attacker IPs beyond maxTrackedKeys=10
    for (let i = 0; i < 25; i++) {
      const res = await fetch(`${baseUrl}/data`, { headers: { 'x-test-ip': `198.51.100.${i}` } });
      assert.equal(res.status, 200, 'Rotating IPs must evict oldest entries instead of locking out new visitors');
    }
    assert.ok(limiter.size() <= 10, `Rate limiter map must stay bounded (got ${limiter.size()})`);
  });
});

test('Security - vaultAuthMiddleware rejects spoofed /meta paths and requireAdminVaultMiddleware blocks non-admins before body parsing', async () => {
  const origEnv = process.env.NODE_ENV;
  const origVaultSecret = process.env.VAULT_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.VAULT_SECRET = 'test-production-vault-secret';
  try {
    // 1. Spoofed /meta paths must NOT bypass auth
    for (const spoofPath of ['/stats/meta', '/reels/a/b/meta', '/meta', '/user/meta']) {
      let status = 200;
      const req: any = { path: spoofPath, headers: {}, query: {} };
      const res: any = {
        status: (code: number) => {
          status = code;
          return { json: () => {} };
        },
      };
      let nextCalled = false;
      vaultAuthMiddleware(req, res, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, false, `Spoofed path ${spoofPath} must NOT bypass vaultAuthMiddleware`);
      assert.equal(status, 401);
    }

    // 2. requireAdminVaultMiddleware blocks anonymous (401) and regular user (403) before body parsing
    const app = express();
    let parserCalled = false;
    app.post(
      '/import',
      requireAdminVaultMiddleware,
      (_req, _res, next) => {
        parserCalled = true;
        next();
      },
      (_req, res) => res.json({ imported: true })
    );

    await withServer(app, async (baseUrl) => {
      const anonRes = await fetch(`${baseUrl}/import`, { method: 'POST' });
      assert.equal(anonRes.status, 401);
      assert.equal(parserCalled, false, 'Unauthenticated request must be rejected before body parser');

      const userKey = generateUserVaultKey('non_admin_user', Date.now());
      const userRes = await fetch(`${baseUrl}/import`, {
        method: 'POST',
        headers: { 'X-Vault-Key': userKey },
      });
      assert.equal(userRes.status, 403);
      assert.equal(parserCalled, false, 'Non-admin user must be rejected before body parser');

      const adminRes = await fetch(`${baseUrl}/import`, {
        method: 'POST',
        headers: { 'X-Vault-Key': getAdminVaultKey() },
      });
      assert.equal(adminRes.status, 200);
      assert.equal(parserCalled, true, 'Verified admin must proceed to body parser');
    });
  } finally {
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origVaultSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origVaultSecret;
  }
});

test('Security - getVaultSecret fails closed in production without non-blank VAULT_SECRET or SUPABASE_SERVICE_ROLE_KEY', () => {
  const origEnv = process.env.NODE_ENV;
  const origVaultSecret = process.env.VAULT_SECRET;
  const origServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.VAULT_SECRET;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    assert.equal(resolveConfiguredVaultSecret(), null);
    assert.throws(
      () => getVaultSecret(),
      /VAULT_SECRET|SUPABASE_SERVICE_ROLE_KEY/,
      'Production must never fall back to the public default vault secret'
    );

    // Whitespace-only VAULT_SECRET must not mask SUPABASE_SERVICE_ROLE_KEY
    process.env.VAULT_SECRET = '   ';
    assert.equal(resolveConfiguredVaultSecret(), null);
    assert.throws(() => getVaultSecret(), /VAULT_SECRET|SUPABASE_SERVICE_ROLE_KEY/);

    process.env.SUPABASE_SERVICE_ROLE_KEY = '  svc-role-secret-123  ';
    assert.equal(resolveConfiguredVaultSecret(), 'svc-role-secret-123');
    assert.equal(getVaultSecret(), 'svc-role-secret-123');

    process.env.VAULT_SECRET = '  explicit-vault-secret  ';
    assert.equal(resolveConfiguredVaultSecret(), 'explicit-vault-secret');
    assert.equal(getVaultSecret(), 'explicit-vault-secret');
  } finally {
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origVaultSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origVaultSecret;
    if (origServiceRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origServiceRole;
  }
});

test('Idempotency - replays deterministic POST/PUT/PATCH responses, rejects conflicts (422), concurrent duplicates (409), malformed keys (400), and isolates principals', async () => {
  clearIdempotencyStoreForTesting();

  // Verify canonical payload fingerprinting ignores key order and preserves own __proto__ keys
  assert.equal(
    computePayloadFingerprint({ a: 1, b: { x: 2, y: 3 } }),
    computePayloadFingerprint({ b: { y: 3, x: 2 }, a: 1 })
  );
  assert.notEqual(
    computePayloadFingerprint(JSON.parse('{"__proto__":[]}')),
    computePayloadFingerprint({}),
    'Own __proto__ keys must not be dropped during canonicalization'
  );

  let executions = 0;
  let shouldFailServer = false;
  let releaseSlowRequest: (() => void) | null = null;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const user = req.headers['x-test-user'];
    if (user === 'admin') req.vaultUser = { role: 'admin' };
    else if (typeof user === 'string') req.vaultUser = { role: 'user', senderId: user };
    next();
  });
  app.use(idempotencyMiddleware);

  app.post('/items', (req, res) => {
    executions++;
    if (shouldFailServer) {
      res.status(500).json({ error: 'TRANSIENT_FAILURE' });
      return;
    }
    res.status(201).json({ execution: executions, echo: req.body });
  });

  app.put('/slow', async (_req, res) => {
    executions++;
    await new Promise<void>((resolve) => {
      releaseSlowRequest = resolve;
    });
    res.status(200).json({ done: true, execution: executions });
  });

  await withServer(app, async (baseUrl) => {
    // 1. Malformed key -> 400
    const badRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'bad key with spaces' },
      body: JSON.stringify({ name: 'a' }),
    });
    assert.equal(badRes.status, 400);
    assert.equal(((await badRes.json()) as any).error, 'INVALID_IDEMPOTENCY_KEY');

    // 2. First call executes; second call with reordered keys replays exact cached body without re-executing
    const r1 = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-001',
        'x-test-user': 'user_a',
      },
      body: JSON.stringify({ first: 1, second: 2 }),
    });
    assert.equal(r1.status, 201);
    assert.equal(r1.headers.get('idempotency-replayed'), null);
    const body1 = (await r1.json()) as any;
    assert.equal(body1.execution, 1);

    const r2 = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-001',
        'x-test-user': 'user_a',
      },
      body: JSON.stringify({ second: 2, first: 1 }),
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('idempotency-replayed'), 'true');
    const body2 = (await r2.json()) as any;
    assert.equal(body2.execution, 1, 'Replayed request must not execute handler twice');

    // 3. Same key with DIFFERENT payload -> 422
    const conflictRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-001',
        'x-test-user': 'user_a',
      },
      body: JSON.stringify({ first: 999, second: 2 }),
    });
    assert.equal(conflictRes.status, 422);
    assert.equal(((await conflictRes.json()) as any).error, 'IDEMPOTENCY_KEY_CONFLICT');

    // 4. Different principal reusing the same key executes independently (strict isolation)
    const userBRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-001',
        'x-test-user': 'user_b',
      },
      body: JSON.stringify({ first: 1, second: 2 }),
    });
    assert.equal(userBRes.status, 201);
    assert.equal(userBRes.headers.get('idempotency-replayed'), null);
    assert.equal(((await userBRes.json()) as any).execution, 2);

    // 5. Transient 500 error is NOT cached, so retry succeeds cleanly
    shouldFailServer = true;
    const errRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-retry',
        'x-test-user': 'user_a',
      },
      body: JSON.stringify({ retry: true }),
    });
    assert.equal(errRes.status, 500);

    shouldFailServer = false;
    const retryRes = await fetch(`${baseUrl}/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-retry',
        'x-test-user': 'user_a',
      },
      body: JSON.stringify({ retry: true }),
    });
    assert.equal(retryRes.status, 201);
    assert.equal(retryRes.headers.get('idempotency-replayed'), null);

    // 6. Concurrent in-flight request with identical key -> 409 Conflict
    const slowPromise = fetch(`${baseUrl}/slow`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-inflight',
        'x-test-user': 'user_a',
      },
      body: JSON.stringify({ slow: true }),
    });
    try {
      // Wait briefly until handler is in-flight
      while (!releaseSlowRequest) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const dupRes = await fetch(`${baseUrl}/slow`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-key-inflight',
          'x-test-user': 'user_a',
        },
        body: JSON.stringify({ slow: true }),
      });
      assert.equal(dupRes.status, 409);
      assert.equal(((await dupRes.json()) as any).error, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');
      assert.equal(dupRes.headers.get('retry-after'), '2');
    } finally {
      releaseSlowRequest?.();
    }
    const slowFinal = await slowPromise;
    assert.equal(slowFinal.status, 200);
  });
});

test('API Router - end-to-end idempotency on PATCH /reels/:id/status, POST /auth/otp/verify, and rate limit on POST /auth/otp/request', async () => {
  clearIdempotencyStoreForTesting();
  clearOtpsForTesting();
  clearOtpRateLimitsForTesting();
  resetApiRateLimitersForTesting();
  Repository.resetMemoryStoreForTests();

  const creator = await Repository.upsertCreator({
    instagram_user_id: 'creator_idem_test',
    username: 'creator_idem_test',
  });
  const now = new Date().toISOString();
  const reel = await Repository.upsertSavedReel({
    instagram_media_id: 'media_idem_01',
    creator_id: creator.id,
    shortcode: 'IdemShort01',
    reel_url: 'https://www.instagram.com/reel/IdemShort01/',
    instagram_sender_id: 'sender_idem_user',
    is_saved_on_instagram: false,
    taken_at: now,
    first_detected_at: now,
    save_order_rank: 1,
  });

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);

  await withServer(app, async (baseUrl) => {
    const userKey = generateUserVaultKey('sender_idem_user', Date.now());

    // 1. PATCH /api/reels/:id/status with Idempotency-Key replays cleanly
    const patch1 = await fetch(`${baseUrl}/api/reels/${encodeURIComponent(reel.id)}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Vault-Key': userKey,
        'Idempotency-Key': 'status-idem-1',
      },
      body: JSON.stringify({ status: 'watched' }),
    });
    assert.equal(patch1.status, 200);
    assert.equal(((await patch1.json()) as any).watch_status, 'watched');

    const patch2 = await fetch(`${baseUrl}/api/reels/${encodeURIComponent(reel.id)}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Vault-Key': userKey,
        'Idempotency-Key': 'status-idem-1',
      },
      body: JSON.stringify({ status: 'watched' }),
    });
    assert.equal(patch2.status, 200);
    assert.equal(patch2.headers.get('idempotency-replayed'), 'true');

    // 2. Retrying POST /api/auth/otp/verify with the SAME Idempotency-Key replays the vaultKey safely
    // (handles dropped network response after single-use OTP consumption)
    const otpCode = createOtp({ role: 'user', senderId: 'sender_idem_user' });
    const otp1 = await fetch(`${baseUrl}/api/auth/otp/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'otp-idem-1',
      },
      body: JSON.stringify({ code: otpCode }),
    });
    assert.equal(otp1.status, 200);
    const otpBody1 = (await otp1.json()) as any;
    const { verifyVaultKey } = await import('../src/services/vaultAuthService.ts');
    const verifiedOtpKey = verifyVaultKey(otpBody1.vaultKey);
    assert.equal(verifiedOtpKey.valid, true);
    assert.equal(verifiedOtpKey.session?.senderId, 'sender_idem_user');

    const otpRetrySameKey = await fetch(`${baseUrl}/api/auth/otp/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'otp-idem-1',
      },
      body: JSON.stringify({ code: otpCode }),
    });
    assert.equal(otpRetrySameKey.status, 200);
    assert.equal(otpRetrySameKey.headers.get('idempotency-replayed'), 'true');
    assert.equal(otpRetrySameKey.headers.get('cache-control'), 'no-store', 'Replayed OTP response must preserve Cache-Control: no-store');
    assert.equal(((await otpRetrySameKey.json()) as any).vaultKey, otpBody1.vaultKey);

    // Reusing the consumed OTP WITHOUT the same Idempotency-Key is still rejected as single-use!
    const otpReuseNoKey = await fetch(`${baseUrl}/api/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: otpCode }),
    });
    assert.equal(otpReuseNoKey.status, 400);
    assert.equal(((await otpReuseNoKey.json()) as any).error, 'INVALID_OR_EXPIRED_CODE');

    // 3. POST /api/auth/otp/request is rate-limited after 5 calls per IP
    for (let i = 0; i < 5; i++) {
      const reqRes = await fetch(`${baseUrl}/api/auth/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'unknown_user' }),
      });
      assert.equal(reqRes.status, 200);
    }
    const throttled = await fetch(`${baseUrl}/api/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'unknown_user' }),
    });
    assert.equal(throttled.status, 429);
    assert.equal(((await throttled.json()) as any).error, 'TOO_MANY_OTP_REQUESTS');
  });
});

test('MetaInstagramBotService - deduplicates repeated webhook deliveries by message ID (mid)', async () => {
  const bot = new MetaInstagramBotService();
  let dmCalls = 0;
  bot.sendDirectMessage = async () => {
    dmCalls++;
    return true;
  };

  const webhookBody = {
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'sender_dedup_test' },
            message: { mid: 'mid.duplicate_12345', text: 'help' },
          },
        ],
        changes: [
          {
            field: 'messages',
            value: {
              sender: { id: 'sender_dedup_test' },
              message: { mid: 'mid.duplicate_12345', text: 'help' },
            },
          },
        ],
      },
    ],
  };

  // Dispatch identical payload twice (and with both messaging + changes containing same mid)
  await bot.handleWebhookPayload(webhookBody);
  await bot.handleWebhookPayload(webhookBody);

  assert.equal(dmCalls, 1, 'Identical webhook mid across messaging/changes and retries must execute only once');
});

test('Security - Supabase migration 015 locks down over-permissive RLS policies on creators and saved_reels', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const sql = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/015_lock_down_rls_policies.sql'),
    'utf8'
  );

  assert.ok(sql.includes('DROP POLICY IF EXISTS "Allow public read on creators" ON public.creators;'));
  assert.ok(sql.includes('DROP POLICY IF EXISTS "Allow service_role all on creators" ON public.creators;'));
  assert.ok(sql.includes('DROP POLICY IF EXISTS "Allow public read on saved_reels" ON public.saved_reels;'));
  assert.ok(sql.includes('DROP POLICY IF EXISTS "Allow service_role all on saved_reels" ON public.saved_reels;'));
  assert.ok(sql.includes('REVOKE ALL ON public.creators FROM anon, authenticated;'));
  assert.ok(sql.includes('REVOKE ALL ON public.saved_reels FROM anon, authenticated;'));
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public.search_saved_reels(TEXT) FROM PUBLIC, anon, authenticated;'));

  const { loadConfig } = await import('../src/config.ts');
  const origUrl = process.env.SUPABASE_URL;
  const origServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origAnonKey = process.env.SUPABASE_ANON_KEY;
  try {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.SUPABASE_ANON_KEY = 'anon-only-key';
    const anonOnlyCfg = loadConfig();
    assert.equal(anonOnlyCfg.supabase.isConfigured, false, 'loadConfig must not accept SUPABASE_ANON_KEY alone');
    assert.equal(anonOnlyCfg.supabase.key, undefined);

    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
    const serviceCfg = loadConfig();
    assert.equal(serviceCfg.supabase.isConfigured, true);
    assert.equal(serviceCfg.supabase.key, 'service-role-secret');
  } finally {
    if (origUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origUrl;
    if (origServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origServiceKey;
    if (origAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = origAnonKey;
  }
});

test('Security - ArchiveImportService rejects oversized item arrays (> 50,000 items) with too_large status before DB processing', async () => {
  const { ArchiveImportService } = await import('../src/services/archiveImportService.ts');
  const hugePayload = Array.from({ length: 50_001 }, () => ({}));
  const result = await ArchiveImportService.importArchive(hugePayload);
  assert.equal(result.status, 'too_large');
  assert.equal(result.reelsImported, 0);
  assert.match(result.errors[0] || '', /50,000/);
});

test('Security - Meta oEmbed metadata lookup passes token in Authorization Bearer header, never URL query string', async () => {
  const { fetchReelMetadata, resetFeedMetaResolverStateForTests } = await import(
    '../src/services/reelMetadataResolver.ts'
  );
  const origFetch = globalThis.fetch;
  const origOEmbedToken = process.env.META_OEMBED_ACCESS_TOKEN;
  const origAppId = process.env.META_APP_ID;
  const origAppSecret = process.env.META_APP_SECRET;
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origProxy = process.env.METADATA_PROXY_URL;
  resetFeedMetaResolverStateForTests();
  delete process.env.META_OEMBED_ACCESS_TOKEN;
  delete process.env.META_APP_ID;
  delete process.env.META_APP_SECRET;
  process.env.META_PAGE_ACCESS_TOKEN = 'secret_bearer_token_xyz';
  delete process.env.METADATA_PROXY_URL;

  let seenUrl = '';
  let seenAuth = '';
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('graph.facebook.com/v27.0/instagram_oembed')) {
        seenUrl = target;
        seenAuth = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
        return new Response(
          JSON.stringify({
            author_name: 'HeaderAuthCreator',
            thumbnail_url: 'https://scontent.cdninstagram.com/v/t.jpg',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('<html><title>Login</title></html>', { status: 200 });
    }) as typeof fetch;

    const meta = await fetchReelMetadata('DBearerAuth1', undefined, 'reel');
    assert.equal(meta.username, 'headerauthcreator');
    assert.equal(seenAuth, 'Bearer secret_bearer_token_xyz');
    assert.ok(!seenUrl.includes('access_token='), 'Meta access token must never be placed in URL query string');
  } finally {
    globalThis.fetch = origFetch;
    if (origOEmbedToken === undefined) delete process.env.META_OEMBED_ACCESS_TOKEN;
    else process.env.META_OEMBED_ACCESS_TOKEN = origOEmbedToken;
    if (origAppId === undefined) delete process.env.META_APP_ID;
    else process.env.META_APP_ID = origAppId;
    if (origAppSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = origAppSecret;
    if (origToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
    else process.env.META_PAGE_ACCESS_TOKEN = origToken;
    if (origProxy === undefined) delete process.env.METADATA_PROXY_URL;
    else process.env.METADATA_PROXY_URL = origProxy;
    resetFeedMetaResolverStateForTests();
  }
});

test('Idempotency - keeps active entries locked on client disconnect and rejects overflow with 503 instead of evicting active locks', async () => {
  const managed = createIdempotencyMiddleware({ maxActiveEntries: 1, maxCompletedEntries: 2 });
  let executions = 0;
  let releaseHandler: (() => void) | null = null;

  const app = express();
  app.use(express.json());
  app.use(managed.middleware);
  app.post('/mutate', async (req, res) => {
    executions++;
    await new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    res.status(200).json({ ok: true, execution: executions, payload: req.body });
  });

  await withServer(app, async (baseUrl) => {
    // 1. Start a mutation and abort the client socket mid-flight
    const ac = new AbortController();
    const firstReq = fetch(`${baseUrl}/mutate`, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'active-lock-1' },
      body: JSON.stringify({ step: 1 }),
    }).catch(() => null);

    try {
      while (!releaseHandler) {
        await new Promise((r) => setTimeout(r, 5));
      }

      // Disconnect client while handler is still running
      ac.abort();
      await firstReq;
      await new Promise((r) => setTimeout(r, 25));

      // 2. Retry with the SAME key must still receive 409 (lock NOT prematurely dropped on disconnect)
      const dupRes = await fetch(`${baseUrl}/mutate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'active-lock-1' },
        body: JSON.stringify({ step: 1 }),
      });
      assert.equal(dupRes.status, 409);
      assert.equal(executions, 1);

      // 3. New distinct key while maxActiveEntries=1 is full must return 503 instead of evicting active-lock-1
      const overflowRes = await fetch(`${baseUrl}/mutate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'active-lock-2' },
        body: JSON.stringify({ step: 2 }),
      });
      assert.equal(overflowRes.status, 503);
      assert.equal(((await overflowRes.json()) as any).error, 'IDEMPOTENCY_CAPACITY_EXCEEDED');
    } finally {
      // 4. Always release the original mutation so teardown never hangs on assertion failure
      releaseHandler?.();
    }
    await new Promise((r) => setTimeout(r, 25));

    const replayRes = await fetch(`${baseUrl}/mutate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'active-lock-1' },
      body: JSON.stringify({ step: 1 }),
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.headers.get('idempotency-replayed'), 'true');
    assert.equal(((await replayRes.json()) as any).execution, 1);
    assert.equal(executions, 1, 'Mutation must have executed strictly once');
  });
});

test('MetaInstagramBotService - automatically retries post-200 transient failures internally without repeating committed mutations', async () => {
  const bot = new MetaInstagramBotService({ retryDelaysMs: [15] });
  const origGetTz = Repository.getSenderTimezone;
  const origMarkWatched = Repository.markWatchedForInstagramSender;

  try {
    // 1. Transient DB exception before side effects -> internal retry executes cleanly without a second webhook call
    let tzAttempts = 0;
    Repository.getSenderTimezone = (async () => {
      tzAttempts++;
      if (tzAttempts === 1) throw new Error('Transient DB blip');
      return 'UTC';
    }) as typeof Repository.getSenderTimezone;

    let helpDeliveries = 0;
    bot.sendDirectMessage = async () => {
      helpDeliveries++;
      return true;
    };

    const helpPayload = {
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_retry_db' },
              message: { mid: 'mid.retry_db_err', text: 'help' },
            },
          ],
        },
      ],
    };

    await bot.handleWebhookPayload(helpPayload);
    assert.equal(helpDeliveries, 0);
    // Wait for scheduled internal retry (15ms)
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(helpDeliveries, 1, 'Internal retry after transient DB error must succeed without external redelivery');
    await bot.handleWebhookPayload(helpPayload);
    assert.equal(helpDeliveries, 1, 'Subsequent duplicate after completion must be deduplicated');

    // 2. DM delivery returning false AFTER a state mutation -> internal retry redelivers DM WITHOUT repeating mutation!
    Repository.getSenderTimezone = async () => 'UTC';
    let markWatchedCalls = 0;
    Repository.markWatchedForInstagramSender = (async () => {
      markWatchedCalls++;
      return { updatedReels: [], remainingCount: 0 };
    }) as typeof Repository.markWatchedForInstagramSender;

    let dmAttempts = 0;
    bot.sendDirectMessage = async () => {
      dmAttempts++;
      return dmAttempts >= 2; // 1st delivery fails, internal retry succeeds
    };

    const watchedPayload = {
      object: 'instagram',
      entry: [
        {
          messaging: [
            {
              sender: { id: 'sender_retry_dm' },
              message: { mid: 'mid.retry_dm_fail', text: 'watched' },
            },
          ],
        },
      ],
    };

    await bot.handleWebhookPayload(watchedPayload);
    assert.equal(markWatchedCalls, 1);
    assert.equal(dmAttempts, 1);

    // Wait for scheduled internal retry (15ms) -> must NOT call markWatchedForInstagramSender again, only redeliver DM
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(markWatchedCalls, 1, 'Internal retry after reply failure must NOT repeat committed state mutation');
    assert.equal(dmAttempts, 2, 'Internal retry must redeliver the failed confirmation DM');

    // Duplicate delivery after completion -> completely deduplicated
    await bot.handleWebhookPayload(watchedPayload);
    assert.equal(markWatchedCalls, 1);
    assert.equal(dmAttempts, 2);

    // 3. Mid-less event still gets an isolated per-event opId so internal retry preserves mutation checkpoint
    let midlessWatchedCalls = 0;
    Repository.markWatchedForInstagramSender = (async () => {
      midlessWatchedCalls++;
      return { updatedReels: [], remainingCount: 0 };
    }) as typeof Repository.markWatchedForInstagramSender;

    let midlessDmAttempts = 0;
    bot.sendDirectMessage = async () => {
      midlessDmAttempts++;
      return midlessDmAttempts >= 2;
    };

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: 'sender_midless' }, message: { text: 'watched' } }] }],
    });
    assert.equal(midlessWatchedCalls, 1);
    assert.equal(midlessDmAttempts, 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(midlessWatchedCalls, 1, 'Mid-less internal retry must NOT repeat committed mutation');
    assert.equal(midlessDmAttempts, 2, 'Mid-less internal retry must redeliver failed DM');

    // 4. Duration command internal retry stays pinned to the ORIGINAL Reel and ORIGINAL target timestamp
    const origGetAwaiting = Repository.getActiveAwaitingReelForSender;
    const origGetLast = Repository.getLastReelForInstagramSender;
    const origUpdateSchedule = Repository.updateReminderSchedule;
    try {
      let currentLatestReelId = 'reel_original_1';
      Repository.getActiveAwaitingReelForSender = (async () => ({
        id: currentLatestReelId,
        shortcode: 'OrigReel1',
        reel_url: 'https://www.instagram.com/reel/OrigReel1/',
        media_type: 'reel',
        watch_status: 'watch_later',
        next_reminder_at: null,
        reminder_interval_seconds: null,
        updated_at: '2026-01-01T00:00:00.000Z',
      })) as any;
      Repository.getLastReelForInstagramSender = async () => null;

      const updatedTargets: string[] = [];
      const updatedTimestamps: string[] = [];
      let scheduleAttempts = 0;
      Repository.updateReminderSchedule = (async (reelId: string, nextReminderAt: string) => {
        scheduleAttempts++;
        updatedTargets.push(reelId);
        updatedTimestamps.push(nextReminderAt);
        if (scheduleAttempts === 1) {
          // Simulate a brand-new Reel arriving before internal retry runs
          currentLatestReelId = 'reel_newer_2';
          throw new Error('Transient DB write timeout');
        }
        return true;
      }) as typeof Repository.updateReminderSchedule;
      bot.sendDirectMessage = async () => true;

      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            messaging: [
              { sender: { id: 'sender_duration_pin' }, message: { mid: 'mid.duration_pin', text: '30m' } },
            ],
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(
        updatedTargets,
        ['reel_original_1', 'reel_original_1'],
        'Duration retry must stay pinned to original Reel instead of retargeting newer Reel'
      );
      assert.equal(
        updatedTimestamps[0],
        updatedTimestamps[1],
        'Duration retry must preserve the originally parsed target timestamp instead of reparsing from retry time'
      );
    } finally {
      Repository.getActiveAwaitingReelForSender = origGetAwaiting;
      Repository.getLastReelForInstagramSender = origGetLast;
      Repository.updateReminderSchedule = origUpdateSchedule;
    }

    // 5. Stale duration retry MUST NOT overwrite a newer schedule committed on the same Reel (CAS guard)
    const realUpdateSchedule = Repository.updateReminderSchedule.bind(Repository);
    const casSender = 'sender_duration_cas';
    const casCreator = await Repository.upsertCreator({
      instagram_user_id: 'ig_cas_creator_1',
      username: 'cas_creator',
    });
    const casReel = await Repository.upsertSavedReel({
      instagram_media_id: 'media_cas_1',
      shortcode: 'CasReel01',
      reel_url: 'https://www.instagram.com/reel/CasReel01/',
      media_type: 'reel',
      creator_id: casCreator.id,
      taken_at: new Date().toISOString(),
      first_detected_at: new Date().toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      awaiting_reminder_choice_until: new Date(Date.now() + 60_000).toISOString(),
      instagram_sender_id: casSender,
    });
    assert.ok(casReel, 'CAS test reel must be created');

    const sentReplies: string[] = [];
    bot.sendDirectMessage = async (_recipientId: string, text: string) => {
      sentReplies.push(text);
      return true;
    };

    let failFirst30m = true;
    Repository.updateReminderSchedule = (async (id, nextReminderAt, intervalSeconds, options) => {
      if (intervalSeconds === 1800 && failFirst30m) {
        failFirst30m = false;
        throw new Error('Transient DB blip on first 30m attempt');
      }
      return realUpdateSchedule(id, nextReminderAt, intervalSeconds, options);
    }) as typeof Repository.updateReminderSchedule;

    try {
      // First command "30m" fails transiently and schedules an internal retry in 15ms
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            messaging: [
              { sender: { id: casSender }, message: { mid: 'mid.cas_30m', text: '30m' } },
            ],
          },
        ],
      });

      // Before the retry fires, user sends a newer command "2h" which commits immediately!
      await bot.handleWebhookPayload({
        object: 'instagram',
        entry: [
          {
            messaging: [
              { sender: { id: casSender }, message: { mid: 'mid.cas_2h', text: '2h' } },
            ],
          },
        ],
      });

      // Wait for the stale "30m" retry to run and be rejected by the CAS guard
      await new Promise((r) => setTimeout(r, 60));

      const finalReel = await Repository.getLastReelForInstagramSender(casSender);
      assert.equal(
        finalReel?.reminder_interval_seconds,
        7200,
        'Newer 2h reminder schedule must NOT be overwritten by stale 30m retry'
      );
      assert.equal(
        sentReplies.length,
        1,
        'Stale 30m retry must NOT send a misleading confirmation DM after losing CAS'
      );
      assert.match(sentReplies[0] || '', /2 hours/i);
    } finally {
      Repository.updateReminderSchedule = origUpdateSchedule;
    }
  } finally {
    bot.clearPendingRetriesForTesting();
    Repository.getSenderTimezone = origGetTz;
    Repository.markWatchedForInstagramSender = origMarkWatched;
  }
});

test('Security - OTP store enforces 1 active code per principal and refuses cross-user eviction at capacity (CWE-400)', async () => {
  clearOtpsForTesting();
  try {
    // 1. Admin and Victim user receive valid OTPs
    const adminCode = createOtp({ role: 'admin' });
    const victimCode = createOtp({ role: 'user', senderId: 'victim_sender_1' });

    // 2. Attacker repeatedly requests 600 codes -> replaces only attacker's own OTP, never evicts victim or admin
    let attackerFirstCode = '';
    let attackerLastCode = '';
    for (let i = 0; i < 600; i++) {
      const nextCode = createOtp({ role: 'user', senderId: 'attacker_sender_flood' });
      if (i === 0) attackerFirstCode = nextCode;
      attackerLastCode = nextCode;
    }

    assert.equal(verifyOtp(attackerFirstCode).valid, false, 'Attacker prior OTP must be superseded by their latest OTP');
    assert.equal(verifyOtp(victimCode).valid, true, 'Victim OTP must remain valid despite attacker flooding');
    assert.equal(verifyOtp(adminCode).valid, true, 'Admin OTP must remain valid despite attacker flooding');
    assert.equal(verifyOtp(attackerLastCode).valid, true, 'Attacker latest OTP must be valid');

    // 3. Fill capacity with 500 distinct principals -> 501st principal must get OtpCapacityError instead of evicting others
    clearOtpsForTesting();
    const firstPrincipalCode = createOtp({ role: 'user', senderId: 'distinct_user_0' });
    for (let i = 1; i < 500; i++) {
      createOtp({ role: 'user', senderId: `distinct_user_${i}` });
    }

    assert.throws(
      () => createOtp({ role: 'user', senderId: 'distinct_user_500' }),
      (err: unknown) => err instanceof OtpCapacityError && err.code === 'OTP_CAPACITY_REACHED',
      '501st distinct principal must fail closed with OtpCapacityError rather than evicting another user'
    );

    // Existing principal can still rotate their own OTP even at global capacity
    const rotatedCode = createOtp({ role: 'user', senderId: 'distinct_user_1' });
    assert.match(rotatedCode, /^\d{6}$/);

    // Bot webhook handles OtpCapacityError gracefully with a user-facing DM instead of throwing/retrying
    const bot = new MetaInstagramBotService({ retryDelaysMs: [15] });
    const botReplies: string[] = [];
    bot.sendDirectMessage = async (_recipientId, text) => {
      botReplies.push(text);
      return true;
    };
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [
        {
          messaging: [
            { sender: { id: 'overflow_dm_user' }, message: { mid: 'mid.otp_cap', text: 'code' } },
          ],
        },
      ],
    });
    assert.equal(botReplies.length, 1);
    assert.match(botReplies[0], /too many login codes/i);

    // requestOtpForUsername returns structured OTP_CAPACITY_REACHED without throwing
    const origAdminUsername = process.env.ADMIN_USERNAME;
    process.env.ADMIN_USERNAME = 'cap_admin';
    try {
      const capResult = await requestOtpForUsername('cap_admin', async () => true, 'admin_sender_cap');
      assert.equal(capResult.success, false);
      assert.equal(capResult.code, 'OTP_CAPACITY_REACHED');
    } finally {
      if (origAdminUsername === undefined) delete process.env.ADMIN_USERNAME;
      else process.env.ADMIN_USERNAME = origAdminUsername;
    }

    // First principal's original live OTP was NEVER evicted throughout capacity pressure
    assert.equal(verifyOtp(firstPrincipalCode).valid, true, 'Original live OTP must never be evicted at capacity');
  } finally {
    clearOtpsForTesting();
  }
});

test('Security - OTP trailing-slash allowlist, failed resend rollback, and superseded OTP reply discard', async () => {
  clearOtpsForTesting();
  const origEnv = process.env.NODE_ENV;
  const origVaultSecret = process.env.VAULT_SECRET;
  const origAdminUsername = process.env.ADMIN_USERNAME;
  process.env.NODE_ENV = 'production';
  process.env.VAULT_SECRET = 'test-prod-otp-secret';
  process.env.ADMIN_USERNAME = 'otp_admin';

  const bot = new MetaInstagramBotService({ retryDelaysMs: [20] });
  try {
    // 1. Trailing-slash OTP routes bypass vaultAuthMiddleware; extra segments stay 401
    for (const allowedPath of ['/auth/otp/verify', '/auth/otp/verify/', '/auth/otp/request', '/auth/otp/request/']) {
      let nextCalled = false;
      vaultAuthMiddleware(
        { path: allowedPath, headers: {}, query: {} } as any,
        { status: () => ({ json: () => {} }) } as any,
        () => {
          nextCalled = true;
        }
      );
      assert.equal(nextCalled, true, `${allowedPath} must bypass vault auth`);
    }
    for (const blockedPath of ['/auth/otp/verify/extra', '/auth/otp/request/extra', '/auth/otp/verify//']) {
      let status = 200;
      let nextCalled = false;
      vaultAuthMiddleware(
        { path: blockedPath, headers: {}, query: {} } as any,
        {
          status: (code: number) => {
            status = code;
            return { json: () => {} };
          },
        } as any,
        () => {
          nextCalled = true;
        }
      );
      assert.equal(nextCalled, false, `${blockedPath} must NOT bypass vault auth`);
      assert.equal(status, 401);
    }

    // 2. requestOtpForUsername preserves previous unexpired admin OTP when replacement delivery fails
    const existingAdminCode = createOtp({ role: 'admin' });
    const failedResend = await requestOtpForUsername('otp_admin', async () => false, 'admin_sender_1');
    assert.equal(failedResend.success, false);
    assert.equal(failedResend.code, 'DELIVERY_FAILED');

    let sentReplacementCode = '';
    const okResend = await requestOtpForUsername(
      'otp_admin',
      async (_id, msg) => {
        const match = msg.match(/\b(\d{6})\b/);
        sentReplacementCode = match ? match[1] : '';
        return true;
      },
      'admin_sender_1'
    );
    assert.equal(okResend.success, true);
    assert.match(sentReplacementCode, /^\d{6}$/);
    assert.equal(verifyOtp(existingAdminCode).valid, false, 'Successful replacement must supersede prior OTP');
    assert.equal(verifyOtp(sentReplacementCode).valid, true, 'Delivered replacement OTP must be valid');

    // Verify rollback itself keeps existing code valid if we check before any successful replacement
    const preservedCode = createOtp({ role: 'admin' });
    await requestOtpForUsername('otp_admin', async () => false, 'admin_sender_1');
    assert.equal(verifyOtp(preservedCode).valid, true, 'Failed replacement delivery must leave previous unexpired OTP usable');

    // 3. Superseded OTP reply is discarded on retry so invalid C1 is never delivered after valid C2
    const deliveredCodes: string[] = [];
    let attemptNum = 0;
    bot.sendDirectMessage = async (_recipientId, text) => {
      attemptNum++;
      const match = text.match(/\b(\d{6})\b/);
      if (attemptNum === 1) {
        // C1 first attempt fails -> queued for retry in 20ms
        return false;
      }
      if (match) deliveredCodes.push(match[1]);
      return true;
    };

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: 'sender_otp_sup' }, message: { mid: 'mid.otp_c1', text: 'code' } }] }],
    });
    // Before C1 retry runs, user requests a fresh code C2 which succeeds and supersedes C1
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: 'sender_otp_sup' }, message: { mid: 'mid.otp_c2', text: 'code' } }] }],
    });
    // Wait for C1's retry timer to fire -> must be discarded!
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(deliveredCodes.length, 1, 'Superseded C1 reply must be discarded instead of delivered after C2');
    assert.equal(verifyOtp(deliveredCodes[0]).valid, true, 'The single delivered code must be the active C2');
  } finally {
    bot.clearPendingRetriesForTesting();
    clearOtpsForTesting();
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origVaultSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origVaultSecret;
    if (origAdminUsername === undefined) delete process.env.ADMIN_USERNAME;
    else process.env.ADMIN_USERNAME = origAdminUsername;
  }
});

test('MetaInstagramBotService - pins watched targets and guards timezone preference ordering across retries', async () => {
  const bot = new MetaInstagramBotService({ retryDelaysMs: [20] });
  const origMarkWatched = Repository.markWatchedForInstagramSender;
  const origSetTz = Repository.setSenderTimezone;

  try {
    // 1. Watched command retry stays pinned to original Reel A even if Reel B is saved before retry
    const sender = 'sender_watched_pin';
    const creator = await Repository.upsertCreator({
      instagram_user_id: 'ig_watched_pin_creator',
      username: 'watched_pin_creator',
    });
    const reelA = await Repository.upsertSavedReel({
      instagram_media_id: 'media_watched_a',
      shortcode: 'WatchedPinA',
      reel_url: 'https://www.instagram.com/reel/WatchedPinA/',
      media_type: 'reel',
      creator_id: creator.id,
      taken_at: new Date(Date.now() - 10_000).toISOString(),
      first_detected_at: new Date(Date.now() - 10_000).toISOString(),
      save_order_rank: 1,
      watch_status: 'watch_later',
      instagram_sender_id: sender,
    });
    assert.ok(reelA);

    const realMarkWatched = Repository.markWatchedForInstagramSender.bind(Repository);
    let failFirstWatched = true;
    Repository.markWatchedForInstagramSender = (async (sid, opts) => {
      if (sid === sender && failFirstWatched) {
        failFirstWatched = false;
        // Simulate Reel B arriving before the internal retry runs
        await Repository.upsertSavedReel({
          instagram_media_id: 'media_watched_b',
          shortcode: 'WatchedPinB',
          reel_url: 'https://www.instagram.com/reel/WatchedPinB/',
          media_type: 'reel',
          creator_id: creator.id,
          taken_at: new Date().toISOString(),
          first_detected_at: new Date().toISOString(),
          save_order_rank: 2,
          watch_status: 'watch_later',
          instagram_sender_id: sender,
        });
        throw new Error('Transient DB blip on watched update');
      }
      return realMarkWatched(sid, opts);
    }) as typeof Repository.markWatchedForInstagramSender;

    bot.sendDirectMessage = async () => true;

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: sender }, message: { mid: 'mid.watched_pin', text: 'watched' } }] }],
    });
    await new Promise((r) => setTimeout(r, 70));

    const remainingActive = await Repository.getLastReelForInstagramSender(sender);
    assert.equal(
      remainingActive?.shortcode,
      'WatchedPinB',
      'Retried watched command must mark original Reel A watched and leave newly saved Reel B untouched'
    );

    // 2. Older failed timezone retry ("tz London") must NOT overwrite newer committed preference ("tz Tokyo")
    const tzSender = 'sender_tz_order';
    const realSetTz = Repository.setSenderTimezone.bind(Repository);
    let failLondonOnce = true;
    Repository.setSenderTimezone = (async (sid, tzInput) => {
      if (sid === tzSender && /london/i.test(tzInput) && failLondonOnce) {
        failLondonOnce = false;
        throw new Error('Transient DB blip on tz London');
      }
      return realSetTz(sid, tzInput);
    }) as typeof Repository.setSenderTimezone;

    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: tzSender }, message: { mid: 'mid.tz_london', text: 'tz London' } }] }],
    });
    await bot.handleWebhookPayload({
      object: 'instagram',
      entry: [{ messaging: [{ sender: { id: tzSender }, message: { mid: 'mid.tz_tokyo', text: 'tz Tokyo' } }] }],
    });
    await new Promise((r) => setTimeout(r, 70));

    const finalTz = await Repository.getSenderTimezone(tzSender);
    assert.equal(finalTz, 'Asia/Tokyo', 'Stale tz London retry must NOT overwrite newer committed tz Tokyo');
  } finally {
    bot.clearPendingRetriesForTesting();
    Repository.markWatchedForInstagramSender = origMarkWatched;
    Repository.setSenderTimezone = origSetTz;
  }
});

test('MetadataResolver - falls back to secondary crawler User-Agent when primary UA receives login-walled HTML', async () => {
  const { fetchReelMetadata, resetFeedMetaResolverStateForTests } = await import(
    '../src/services/reelMetadataResolver.ts'
  );
  const origFetch = globalThis.fetch;
  const origToken = process.env.META_PAGE_ACCESS_TOKEN;
  const origProxy = process.env.METADATA_PROXY_URL;
  resetFeedMetaResolverStateForTests();
  delete process.env.META_PAGE_ACCESS_TOKEN;
  delete process.env.METADATA_PROXY_URL;

  const seenRequests: Array<{ pathname: string; ua: string }> = [];
  try {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const ua = String((init?.headers as Record<string, string> | undefined)?.['User-Agent'] || '');
      seenRequests.push({ pathname: parsed.pathname, ua });
      if (ua.startsWith('facebookexternalhit')) {
        // Generic login-wall shell with og:title="Instagram" must NOT falsely pass as item metadata
        return new Response(
          '<html><head><meta property="og:title" content="Instagram" /></head></html>',
          { status: 200 }
        );
      }
      return new Response(
        '<html><head>' +
          '<meta property="og:url" content="https://www.instagram.com/shiadanni/reel/DFallbackUA1/" />' +
          '<meta name="twitter:title" content="S H I A D A N N I (&#064;shiadanni) &#x2022; Instagram reel" />' +
          '<meta property="og:image" content="https://scontent.cdninstagram.com/v/thumb.jpg" />' +
          '</head></html>',
        { status: 200 }
      );
    }) as typeof fetch;

    const meta = await fetchReelMetadata('DFallbackUA1', undefined, 'reel');
    assert.equal(meta.username, 'shiadanni');
    assert.equal(meta.thumbnailUrl, 'https://scontent.cdninstagram.com/v/thumb.jpg');
    assert.equal(
      seenRequests.length,
      3,
      'Should probe /reel/ and /p/ with primary UA, then fall back to secondary crawler UA on /reel/'
    );
    assert.equal(seenRequests[0].pathname, '/reel/DFallbackUA1/');
    assert.match(seenRequests[0].ua, /^facebookexternalhit/);
    assert.equal(seenRequests[1].pathname, '/p/DFallbackUA1/');
    assert.match(seenRequests[1].ua, /^facebookexternalhit/);
    assert.equal(seenRequests[2].pathname, '/reel/DFallbackUA1/');
    assert.match(seenRequests[2].ua, /^WhatsApp\//);

    // Mismatched og:url shortcode (including reversed content/property attribute order) must be rejected
    globalThis.fetch = (async () =>
      new Response(
        '<html><head>' +
          '<meta content="https://www.instagram.com/wronguser/reel/DFallbackUA12/"\tproperty="og:url" />' +
          '<meta property="og:image"\tcontent="https://scontent.cdninstagram.com/v/wrong.jpg" />' +
          '</head></html>',
        { status: 200 }
      )) as typeof fetch;

    const mismatched = await fetchReelMetadata('DFallbackUA1', undefined, 'reel');
    assert.equal(mismatched.username, undefined, 'Mismatched shortcode og:url (reversed attrs) must be rejected');
    assert.equal(mismatched.thumbnailUrl, undefined, 'Mismatched shortcode og:image must be rejected');

    // Matching og:url preceded by Unicode İ (which expands under toLowerCase) must preserve tag offsets
    globalThis.fetch = (async () =>
      new Response(
        '<html><head><title>İ</title>' +
          '<meta content="https://www.instagram.com/rightuser/reel/DFallbackUA1/" property="og:url" />' +
          '<meta property="og:description" content="5 likes: &quot;A > B comparison clip&quot;" />' +
          '<meta content="https://scontent.cdninstagram.com/v/right.jpg" property="og:image" />' +
          '</head></html>',
        { status: 200 }
      )) as typeof fetch;

    const reversedMatch = await fetchReelMetadata('DFallbackUA1', undefined, 'reel');
    assert.equal(reversedMatch.username, 'rightuser');
    assert.equal(reversedMatch.thumbnailUrl, 'https://scontent.cdninstagram.com/v/right.jpg');
    assert.match(reversedMatch.caption || '', /A > B/);

    // Commented-out matching og:url + entity-encoded property=og&#58;url mismatch must be rejected
    globalThis.fetch = (async () =>
      new Response(
        '<html><head>' +
          '<!-- <meta content="https://www.instagram.com/fake/reel/DFallbackUA1/" property="og:url" /> -->' +
          '<meta data-note="A > B" property=og&#58;url content=https://www.instagram.com/wronguser/reel/DFallbackUA12/ />' +
          '<meta property="og:image" content="https://scontent.cdninstagram.com/v/wrong2.jpg" />' +
          '</head></html>',
        { status: 200 }
      )) as typeof fetch;

    const quotedGtMismatch = await fetchReelMetadata('DFallbackUA1', undefined, 'reel');
    assert.equal(quotedGtMismatch.username, undefined, 'Commented og:url and encoded/unquoted mismatch must be rejected');
    assert.equal(quotedGtMismatch.thumbnailUrl, undefined, 'Mismatched og:image must not leak on commented/encoded og:url');
  } finally {
    globalThis.fetch = origFetch;
    if (origToken === undefined) delete process.env.META_PAGE_ACCESS_TOKEN;
    else process.env.META_PAGE_ACCESS_TOKEN = origToken;
    if (origProxy === undefined) delete process.env.METADATA_PROXY_URL;
    else process.env.METADATA_PROXY_URL = origProxy;
    resetFeedMetaResolverStateForTests();
  }
});

test('Archive Import - authenticated vault users import into isolated sender vaults while blocking anonymous, subpath bypasses, shared creator overwrites, and deleting senders', async () => {
  const origEnv = process.env.NODE_ENV;
  const origVaultSecret = process.env.VAULT_SECRET;
  const origSupabaseUrl = process.env.SUPABASE_URL;
  const origSupabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.NODE_ENV = 'production';
  process.env.VAULT_SECRET = 'test-archive-import-secret';
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  Repository.resetMemoryStoreForTests();
  Repository.resetDeletionTimestampsForTesting();
  resetApiRateLimitersForTesting();
  clearIdempotencyStoreForTesting();

  try {
    let preParseCalls = 0;
    let resolveSlowUploadAdmitted: (() => void) | null = null;
    const slowUploadAdmittedPromise = new Promise<void>((res) => {
      resolveSlowUploadAdmitted = res;
    });
    const app = createApp({
      onArchiveImportPreParse: (req) => {
        preParseCalls++;
        if (req.vaultUser?.senderId === 'user_slow_upload') {
          resolveSlowUploadAdmitted?.();
        }
      },
    });

    const payload = {
      saved_saved_media: [
        {
          title: 'creator_one',
          string_map_data: {
            'Saved on': {
              href: 'https://www.instagram.com/reel/SharedUserImp1/',
              timestamp: 1700000100,
            },
          },
        },
        {
          label_values: [
            { label: 'URL', href: 'https://www.instagram.com/p/SharedPostImp2/' },
            {
              title: 'Owner',
              dict: [
                {
                  dict: [
                    { label: 'Username', value: 'creator_one' },
                    { label: 'Name', value: 'Spoofed Display Name' },
                  ],
                },
              ],
            },
          ],
          timestamp: 1700000200,
        },
      ],
    };

    // Seed shared creator with an authoritative display name + a bot-sent DM reel for user A
    const seedCreator = await Repository.upsertCreator({
      instagram_user_id: 'creator_creator_one',
      username: 'creator_one',
      display_name: 'Official Creator Name',
    });
    await Repository.upsertSavedReel({
      instagram_media_id: 'dm_user_import_a_SharedUserImp1',
      shortcode: 'SharedUserImp1',
      reel_url: 'https://www.instagram.com/reel/SharedUserImp1/',
      media_type: 'reel',
      creator_id: seedCreator.id,
      taken_at: '2026-01-01T00:00:00.000Z',
      saved_at: null,
      first_detected_at: '2026-01-01T00:00:00.000Z',
      save_order_rank: 1,
      watch_status: 'unwatched',
      is_saved_on_instagram: false,
      instagram_sender_id: 'user_import_a',
    });

    await withServer(app, async (baseUrl) => {
      // 1a. Anonymous POST /api/archive/import rejected with 401 BEFORE guard/50MB parser runs
      const anonRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(anonRes.status, 401);
      assert.equal(preParseCalls, 0, 'Anonymous archive import must be rejected before guard/body parser');

      // 1b. Anonymous subpath probe /api/archive/import/health must NOT bypass auth or hit import guard
      const subpathBypassRes = await fetch(`${baseUrl}/api/archive/import/health`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(subpathBypassRes.status, 401);
      assert.equal(preParseCalls, 0, 'Subpath /api/archive/import/health must not reach archive import guard/parser');

      const userAKey = generateUserVaultKey('user_import_a', Date.now());
      const userBKey = generateUserVaultKey('user_import_b', Date.now());
      const user123Key = generateUserVaultKey('123', Date.now());
      const deletingKey = generateUserVaultKey('user_import_deleting', Date.now());

      // 2. User A imports archive: promotes their DM reel + imports second item without overwriting shared creator name
      const userARes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': userAKey },
        body: JSON.stringify(payload),
      });
      assert.equal(userARes.status, 200);
      assert.equal(preParseCalls, 1);
      const userABody = await userARes.json();
      assert.equal(userABody.success, true);
      assert.equal(userABody.reelsImported, 1);
      assert.equal(userABody.alreadyPresent, 1);
      assert.equal(userABody.promotedToSaved, 1);
      assert.equal(userABody.savedAtBackfilled, 1);

      const creatorsAfterUserA = await Repository.getCreators();
      const creatorOne = creatorsAfterUserA.find((c) => c.username === 'creator_one');
      assert.equal(
        creatorOne?.display_name,
        'Official Creator Name',
        'Regular user archive import must not overwrite existing shared creator display_name'
      );

      // 2b. Brand-new creator in regular user archive must not store user-supplied Owner.Name in shared creators
      const brandNewCreatorRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': userAKey },
        body: JSON.stringify({
          saved_saved_media: [
            {
              label_values: [
                { label: 'URL', href: 'https://www.instagram.com/reel/BrandNewCreator1/' },
                {
                  title: 'Owner',
                  dict: [
                    {
                      dict: [
                        { label: 'Username', value: 'brand_new_creator' },
                        { label: 'Name', value: 'Untrusted Spoofed Name' },
                      ],
                    },
                  ],
                },
              ],
              timestamp: 1700000250,
            },
          ],
        }),
      });
      assert.equal(brandNewCreatorRes.status, 200);
      const brandNewCreator = (await Repository.getCreators()).find((c) => c.username === 'brand_new_creator');
      assert.ok(brandNewCreator, 'Brand new creator placeholder should be created');
      assert.equal(
        brandNewCreator?.display_name,
        null,
        'User-supplied archive Owner.Name must not populate shared creator display_name'
      );

      // User B sees 0 items before importing
      const userBReelsBefore = await (await fetch(`${baseUrl}/api/reels`, {
        headers: { 'X-Vault-Key': userBKey },
      })).json();
      assert.equal(userBReelsBefore.total, 0, 'User A archive import must not leak into User B vault');

      // 3. User B imports the SAME shortcodes independently without colliding with User A
      const userBRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': userBKey },
        body: JSON.stringify(payload),
      });
      assert.equal(userBRes.status, 200);
      const userBBody = await userBRes.json();
      assert.equal(userBBody.success, true);
      assert.equal(userBBody.reelsImported, 2);
      assert.equal(userBBody.alreadyPresent, 0);

      const userBReelsAfter = await (await fetch(`${baseUrl}/api/reels`, {
        headers: { 'X-Vault-Key': userBKey },
      })).json();
      assert.equal(userBReelsAfter.total, 2);
      assert.ok(userBReelsAfter.reels.every((r: any) => r.instagram_sender_id === 'user_import_b'));

      // 4. Disjoint media ID namespace: unattributed shortcode "123_Clip" vs sender "123" shortcode "Clip"
      const adminUnderscoreRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': getAdminVaultKey() },
        body: JSON.stringify({
          saved_saved_media: [
            {
              title: 'creator_one',
              string_map_data: {
                'Saved on': { href: 'https://www.instagram.com/reel/123_Clip/', timestamp: 1700000300 },
              },
            },
          ],
        }),
      });
      assert.equal(adminUnderscoreRes.status, 200);

      const user123Res = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': user123Key },
        body: JSON.stringify({
          saved_saved_media: [
            {
              title: 'creator_one',
              string_map_data: {
                'Saved on': { href: 'https://www.instagram.com/reel/Clip/', timestamp: 1700000400 },
              },
            },
          ],
        }),
      });
      assert.equal(user123Res.status, 200);
      const user123Body = await user123Res.json();
      assert.equal(user123Body.reelsImported, 1, 'Sender 123 importing Clip must not collide with unattributed 123_Clip');

      const user123Reels = await (await fetch(`${baseUrl}/api/reels`, {
        headers: { 'X-Vault-Key': user123Key },
      })).json();
      assert.equal(user123Reels.total, 1);
      assert.equal(user123Reels.reels[0].instagram_media_id, 'user_export:123:Clip');

      // 5. Sender under active deletion barrier receives 409, no rows are inserted, AND 409 is NOT cached by idempotency
      Repository.recordSenderDeletion('user_import_deleting');
      const deletingIdemKey = 'archive-idem-deleting-retry-1';
      const deletingRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vault-Key': deletingKey,
          'Idempotency-Key': deletingIdemKey,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(deletingRes.status, 409);

      const deletingReels = await (await fetch(`${baseUrl}/api/reels`, {
        headers: { 'X-Vault-Key': deletingKey },
      })).json();
      assert.equal(deletingReels.total, 0);

      // Once barrier clears, retrying with the SAME Idempotency-Key must succeed (not replay cached 409)
      Repository.resetDeletionTimestampsForTesting();
      const retryAfterBarrierRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vault-Key': deletingKey,
          'Idempotency-Key': deletingIdemKey,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(retryAfterBarrierRes.status, 200, 'Deletion-barrier 409 must not be replayed from idempotency cache');
      assert.equal(retryAfterBarrierRes.headers.get('idempotency-replayed'), null);

      // 6a. Real deferred-promise race test: deleteUserDataForSender waits for in-flight memory write, fulfills, and leaves 0 rows
      const raceSender = 'user_import_race_del';
      await Repository.upsertSavedReel({
        instagram_media_id: `dm_${raceSender}_PreExisting`,
        shortcode: 'PreExisting',
        reel_url: 'https://www.instagram.com/reel/PreExisting/',
        media_type: 'reel',
        creator_id: seedCreator.id,
        taken_at: '2026-01-01T00:00:00.000Z',
        saved_at: null,
        first_detected_at: '2026-01-01T00:00:00.000Z',
        save_order_rank: 1,
        watch_status: 'unwatched',
        is_saved_on_instagram: false,
        instagram_sender_id: raceSender,
      });

      let enteredMemoryWrite!: () => void;
      const enteredPromise = new Promise<void>((res) => { enteredMemoryWrite = res; });
      let releaseMemoryWrite!: () => void;
      const holdPromise = new Promise<void>((res) => { releaseMemoryWrite = res; });

      const preDeletionGen = Repository.getSenderDeletionGeneration(raceSender);
      const batchWritePromise = Repository.upsertSavedReelsBatch(
        [
          {
            instagram_media_id: `user_export:${raceSender}:RaceClip1`,
            shortcode: 'RaceClip1',
            reel_url: 'https://www.instagram.com/reel/RaceClip1/',
            media_type: 'reel',
            creator_id: seedCreator.id,
            taken_at: '2026-01-01T00:00:00.000Z',
            saved_at: '2026-01-01T00:00:00.000Z',
            first_detected_at: '2026-01-01T00:00:00.000Z',
            save_order_rank: 2,
            watch_status: 'unwatched',
            is_saved_on_instagram: true,
            instagram_sender_id: raceSender,
          },
        ],
        {
          ignoreDuplicates: true,
          expectedDeletionGeneration: preDeletionGen,
          onBeforeMemoryWriteForTesting: async () => {
            enteredMemoryWrite();
            await holdPromise;
          },
        }
      );

      let deletePromise: Promise<number> | null = null;
      try {
        let entryTimer: NodeJS.Timeout | undefined;
        const entryOutcome = await Promise.race([
          enteredPromise.then(() => 'entered' as const),
          batchWritePromise.then(
            () => 'settled_early' as const,
            () => 'rejected_early' as const
          ),
          new Promise<'timeout'>((res) => {
            entryTimer = setTimeout(() => res('timeout'), 2000);
          }),
        ]);
        if (entryTimer) clearTimeout(entryTimer);
        assert.equal(entryOutcome, 'entered', 'Batch write must reach memory write hook before deadline');

        deletePromise = Repository.deleteUserDataForSender(raceSender);
        await new Promise((r) => setTimeout(r, 20));

        // Deletion must NOT have removed the pre-existing row while the in-flight archive write is still open
        const whileHeld = await Repository.getReels({ instagramSenderId: raceSender, page: 1, limit: 20 });
        assert.equal(whileHeld.total, 1, 'deleteUserDataForSender must wait for in-flight archive write before deleting rows');

        releaseMemoryWrite();
        const deletedCount = await deletePromise;
        assert.ok(deletedCount >= 1, 'deleteUserDataForSender must fulfill and delete sender rows');
      } finally {
        releaseMemoryWrite();
        await Promise.allSettled([batchWritePromise, ...(deletePromise ? [deletePromise] : [])]);
      }

      const surviving = await Repository.getReels({ instagramSenderId: raceSender, page: 1, limit: 20 });
      assert.equal(surviving.total, 0, 'Zero sender rows may survive concurrent archive import + deletion');

      // 6b. Stale admission deletion generation must reject even after the 60s cooldown map is cleared
      const postDeletionGen = Repository.getSenderDeletionGeneration(raceSender);
      assert.ok(postDeletionGen > preDeletionGen, 'Completed deletion must increment sender deletion generation');
      (Repository as any).senderDeletionTimestamps.delete(raceSender);
      await assert.rejects(
        () =>
          Repository.upsertSavedReelsBatch(
            [
              {
                instagram_media_id: `user_export:${raceSender}:StaleGenClip`,
                shortcode: 'StaleGenClip',
                reel_url: 'https://www.instagram.com/reel/StaleGenClip/',
                media_type: 'reel',
                creator_id: seedCreator.id,
                taken_at: '2026-01-01T00:00:00.000Z',
                saved_at: '2026-01-01T00:00:00.000Z',
                first_detected_at: '2026-01-01T00:00:00.000Z',
                save_order_rank: 3,
                watch_status: 'unwatched',
                is_saved_on_instagram: true,
                instagram_sender_id: raceSender,
              },
            ],
            { ignoreDuplicates: true, expectedDeletionGeneration: preDeletionGen }
          ),
        /deletion barrier/i,
        'Stale deletion generation from pre-deletion admission must be rejected even after 60s window expires'
      );

      // 6c. Slow upload by one vault must NOT block another vault's archive import, while same vault gets 429
      const slowUserKey = generateUserVaultKey('user_slow_upload', Date.now());
      const fastUserKey = generateUserVaultKey('user_fast_upload', Date.now());
      const parsedUrl = new URL(baseUrl);
      const slowReq = http.request({
        hostname: parsedUrl.hostname,
        port: Number(parsedUrl.port),
        path: '/api/archive/import',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vault-Key': slowUserKey,
          'Transfer-Encoding': 'chunked',
        },
      });
      slowReq.on('error', () => {
        // Expected ECONNRESET when test aborts the intentionally stalled upload
      });
      slowReq.write('{"saved_saved_media":[');
      // Wait deterministically for the server to admit slowReq before issuing concurrent probes
      let slowAdmitTimer: NodeJS.Timeout | undefined;
      const slowAdmitOutcome = await Promise.race([
        slowUploadAdmittedPromise.then(() => 'admitted' as const),
        new Promise<'timeout'>((res) => {
          slowAdmitTimer = setTimeout(() => res('timeout'), 2000);
        }),
      ]);
      if (slowAdmitTimer) clearTimeout(slowAdmitTimer);
      assert.equal(slowAdmitOutcome, 'admitted', 'Slow upload request must be admitted before sending concurrent requests');

      try {
        // Same principal attempting a 2nd concurrent upload is rejected with 429
        const dupSlowRes = await fetch(`${baseUrl}/api/archive/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Vault-Key': slowUserKey },
          body: JSON.stringify(payload),
        });
        assert.equal(dupSlowRes.status, 429, 'Same vault must not hold multiple concurrent upload slots');

        // A different vault can still upload and complete its import cleanly while slowUserKey is mid-upload
        const fastRes = await fetch(`${baseUrl}/api/archive/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Vault-Key': fastUserKey },
          body: JSON.stringify(payload),
        });
        assert.equal(fastRes.status, 200, 'Another vault must not be blocked by a slow upload from a different vault');
      } finally {
        slowReq.destroy();
        await new Promise((r) => setTimeout(r, 20));
      }

      // 7. Admin import continues to work cleanly into the unattributed admin vault
      const adminRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': getAdminVaultKey() },
        body: JSON.stringify(payload),
      });
      assert.equal(adminRes.status, 200);
      const adminBody = await adminRes.json();
      assert.equal(adminBody.success, true);
      assert.equal(adminBody.reelsImported, 2);

      // 8. GET /api/reels/:shortcode/meta uses its own rate-limit bucket so heavy grid thumbnail hydration never starves /api/stats
      const origFetchMeta = globalThis.fetch;
      const origMetaProxy = process.env.METADATA_PROXY_URL;
      delete process.env.METADATA_PROXY_URL;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) {
          return origFetchMeta(input, init);
        }
        return new Response(
          '<html><head>' +
            '<meta property="og:url" content="https://www.instagram.com/u/reel/MetaRateIso1/" />' +
            '<meta property="og:image" content="https://scontent.cdninstagram.com/v/cover.jpg" />' +
            '</head></html>',
          { status: 200 }
        );
      }) as typeof fetch;
      try {
        resetApiRateLimitersForTesting();
        resetFeedMetaResolverStateForTests();
        // Exhaust metaRateLimiter (all 120 requests must succeed across GET, HEAD, and percent-encoded shortcodes)
        const probeUrls = [
          { method: 'GET', url: `${baseUrl}/api/reels/MetaRateIso1/meta` },
          { method: 'HEAD', url: `${baseUrl}/api/reels/MetaRateIso1/meta` },
          { method: 'GET', url: `${baseUrl}/api/reels/Meta%5FRate1/meta` },
        ];
        for (let i = 0; i < 120; i++) {
          const probe = probeUrls[i % probeUrls.length];
          const r = await origFetchMeta(probe.url, { method: probe.method });
          assert.equal(
            r.status,
            200,
            `Dedicated metaRateLimiter must allow probe ${i + 1}/120 (${probe.method} ${probe.url})`
          );
        }

        // Probe 121 (distinct GET) must hit dedicated metaRateLimiter with META_RATE_LIMITED
        const overLimitRes = await origFetchMeta(`${baseUrl}/api/reels/MetaRateIso1/meta`, { method: 'GET' });
        assert.equal(overLimitRes.status, 429, 'Dedicated metaRateLimiter must cap probe 121 at 429');
        const overLimitBody = (await overLimitRes.json()) as { error?: string };
        assert.equal(
          overLimitBody.error,
          'META_RATE_LIMITED',
          'Metadata 429 must come specifically from dedicated metaRateLimiter'
        );

        // Core vault API endpoints must still have full untouched quota (119 remaining after 1 call)
        const statsRes = await origFetchMeta(`${baseUrl}/api/stats`, {
          headers: { 'X-Vault-Key': userAKey },
        });
        assert.equal(statsRes.status, 200, 'Core /api/stats must not be rate-limited by /meta thumbnail hydration');
        assert.equal(
          statsRes.headers.get('ratelimit-remaining'),
          '119',
          'Supported GET/HEAD/encoded /meta probes must not consume any core apiRateLimiter quota'
        );

        // Trailing-slash /meta/ must NOT bypass vaultAuthMiddleware or apiRateLimiter
        const trailingSlashRes = await origFetchMeta(`${baseUrl}/api/reels/MetaRateIso1/meta/`);
        assert.equal(trailingSlashRes.status, 401, 'Trailing-slash /meta/ must not bypass vaultAuthMiddleware');

        // Non-string refresh query parameter must be rejected with HTTP 400
        resetApiRateLimitersForTesting();
        const invalidRefreshRes = await origFetchMeta(`${baseUrl}/api/reels/MetaRateIso1/meta?refresh[]=1`);
        assert.equal(invalidRefreshRes.status, 400, 'Non-string refresh query parameter must return HTTP 400');

        // ?refresh=1 bypasses cached metadata and responds with Cache-Control: no-store
        const refreshRes = await origFetchMeta(`${baseUrl}/api/reels/MetaRateIso1/meta?refresh=1`);
        assert.equal(refreshRes.status, 200);
        assert.equal(refreshRes.headers.get('cache-control'), 'no-store');
      } finally {
        globalThis.fetch = origFetchMeta;
        if (origMetaProxy === undefined) delete process.env.METADATA_PROXY_URL;
        else process.env.METADATA_PROXY_URL = origMetaProxy;
        resetFeedMetaResolverStateForTests();
      }
    });
  } finally {
    Repository.resetMemoryStoreForTests();
    Repository.resetDeletionTimestampsForTesting();
    resetApiRateLimitersForTesting();
    clearIdempotencyStoreForTesting();
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origVaultSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origVaultSecret;
    if (origSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupabaseUrl;
    if (origSupabaseKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origSupabaseKey;
  }
});

test('Archive Import - rejects non-JSON media types with 415, enforces bounded execution deadline, and sanitizes batch DB errors', async () => {
  const origEnv = process.env.NODE_ENV;
  const origVaultSecret = process.env.VAULT_SECRET;
  const origSupabaseUrl = process.env.SUPABASE_URL;
  const origSupabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.NODE_ENV = 'test';
  process.env.VAULT_SECRET = 'archive-hardening-secret-key';
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  Repository.resetMemoryStoreForTests();
  Repository.resetDeletionTimestampsForTesting();
  resetApiRateLimitersForTesting();
  clearIdempotencyStoreForTesting();

  let preParseHits = 0;
  const app = createApp({
    archiveImportExecutionTimeoutMs: 120,
    onArchiveImportPreParse: () => {
      preParseHits++;
    },
  });

  const payload = {
    saved_saved_media: [
      {
        title: 'hardening_creator',
        string_map_data: {
          'Saved on': {
            href: 'https://www.instagram.com/reel/HardenReel01/',
            timestamp: 1710000000,
          },
        },
      },
    ],
  };

  const user1Key = generateUserVaultKey('user_harden_1', Date.now());
  const user2Key = generateUserVaultKey('user_harden_2', Date.now());
  const user3Key = generateUserVaultKey('user_harden_3', Date.now());
  const origUpsertBatch = Repository.upsertSavedReelsBatch;

  try {
    await withServer(app, async (baseUrl) => {
      // 1. Non-JSON Content-Type (and suffix types not parsed by express.json) rejected with sanitized 415 BEFORE admission
      const textPlainRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'X-Vault-Key': user1Key },
        body: JSON.stringify(payload),
      });
      assert.equal(textPlainRes.status, 415, 'text/plain archive import must return HTTP 415');
      const vndJsonRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.archive+json', 'X-Vault-Key': user1Key },
        body: JSON.stringify(payload),
      });
      assert.equal(vndJsonRes.status, 415, 'application/vnd.archive+json must return HTTP 415 to match express.json');
      assert.equal(preParseHits, 0, 'Unsupported media type must be rejected before admission/scheduler');

      // 2. Stalled DB work hits execution deadline -> 504, cancels work, releases slot only after abort settles
      let stalledAborted = false;
      let stallOnce = true;
      Repository.upsertSavedReelsBatch = (async (reels, opts) => {
        if (stallOnce) {
          stallOnce = false;
          await new Promise<void>((resolve, reject) => {
            if (opts?.signal?.aborted) {
              stalledAborted = true;
              resolve();
              return;
            }
            const watchdog = setTimeout(
              () => reject(new Error('Expected archive execution abort signal never arrived')),
              3000
            );
            opts?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(watchdog);
                stalledAborted = true;
                resolve();
              },
              { once: true }
            );
          });
        }
        return origUpsertBatch.call(Repository, reels, opts);
      }) as typeof Repository.upsertSavedReelsBatch;

      const timedOutRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': user1Key },
        body: JSON.stringify(payload),
      });
      assert.equal(timedOutRes.status, 504, 'Stalled archive import must time out with HTTP 504');
      assert.equal(stalledAborted, true, 'Execution deadline must signal abort to active DB work before releasing slot');

      // Next vault must immediately succeed once the timed-out import settles and releases its slot
      const followUpRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': user2Key },
        body: JSON.stringify(payload),
      });
      assert.equal(followUpRes.status, 200, 'Follow-up vault import must succeed after timed-out import releases slot');

      // 3. Batch DB error must be sanitized and never leak internal Postgres table/column details
      Repository.upsertSavedReelsBatch = (async () => {
        throw new Error('Failed to query existing shortcodes: relation "saved_reels" column "internal_secret_col" does not exist');
      }) as typeof Repository.upsertSavedReelsBatch;

      const errRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vault-Key': user3Key },
        body: JSON.stringify(payload),
      });
      assert.equal(errRes.status, 500);
      const errBody = await errRes.json();
      const serialized = JSON.stringify(errBody);
      assert.equal(serialized.includes('saved_reels'), false, 'Response must not leak internal table names');
      assert.equal(serialized.includes('internal_secret_col'), false, 'Response must not leak internal column names');

      // 4. Partial import result must NOT be cached by Idempotency-Key so retries can recover failed items
      let partialAttempts = 0;
      Repository.upsertSavedReelsBatch = (async (reels, opts) => {
        partialAttempts++;
        if (partialAttempts === 1) {
          return {
            newlyImported: 1,
            alreadyPresent: 0,
            savedAtBackfilled: 0,
            promotedToSaved: 0,
            failedCount: 1,
            failedShortcodes: ['HardenReel01'],
          };
        }
        return origUpsertBatch.call(Repository, reels, opts);
      }) as typeof Repository.upsertSavedReelsBatch;

      const partialIdemKey = 'idem-partial-retry-001';
      const firstPartialRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vault-Key': user3Key,
          'Idempotency-Key': partialIdemKey,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(firstPartialRes.status, 200);
      const firstPartialBody = (await firstPartialRes.json()) as { status?: string };
      assert.equal(firstPartialBody.status, 'partial');

      const retryPartialRes = await fetch(`${baseUrl}/api/archive/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Vault-Key': user3Key,
          'Idempotency-Key': partialIdemKey,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(retryPartialRes.status, 200);
      const retryPartialBody = (await retryPartialRes.json()) as { status?: string };
      assert.equal(retryPartialBody.status, 'success', 'Retry after partial import must execute instead of replaying partial');
      assert.equal(partialAttempts, 2, 'Partial result must not be cached by idempotencyMiddleware');
    });
  } finally {
    Repository.upsertSavedReelsBatch = origUpsertBatch;
    Repository.resetMemoryStoreForTests();
    Repository.resetDeletionTimestampsForTesting();
    resetApiRateLimitersForTesting();
    clearIdempotencyStoreForTesting();
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origVaultSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origVaultSecret;
    if (origSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupabaseUrl;
    if (origSupabaseKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origSupabaseKey;
  }
});

test('Security - Repository.getReelsByCreatorUsername safely handles PostgREST control and injection characters', async () => {
  Repository.resetMemoryStoreForTests();
  try {
    // Malformed strings with commas, parens, quotes, wildcards must not throw or produce invalid search clauses
    const result1 = await Repository.getReelsByCreatorUsername('injection,id.eq.bar()');
    assert.equal(result1.creator, null);
    assert.deepEqual(result1.reels, []);

    const result2 = await Repository.getReelsByCreatorUsername('@test%_wildcard*');
    assert.equal(result2.creator, null);
    assert.deepEqual(result2.reels, []);

    const resultEmpty = await Repository.getReelsByCreatorUsername('   ,,,()""  ');
    assert.equal(resultEmpty.creator, null);
    assert.deepEqual(resultEmpty.reels, []);
  } finally {
    Repository.resetMemoryStoreForTests();
  }
});

test('Security - Repository.activateDefaultReminder enforces atomic CAS on awaiting_reminder_choice_until', async () => {
  Repository.resetMemoryStoreForTests();
  try {
    const creator = await Repository.upsertCreator({ username: 'cas_creator' });
    const deadline = new Date(Date.now() - 60_000).toISOString();
    const reel = await Repository.upsertSavedReel({
      shortcode: 'CasReelShortcode1',
      reel_url: 'https://www.instagram.com/reel/CasReelShortcode1/',
      creator_id: creator.id,
      media_type: 'reel',
      watch_status: 'watch_later',
      awaiting_reminder_choice_until: deadline,
    });

    // Activation with stale/mismatched deadline returns null (e.g. sender re-shared reel with newer window)
    const staleActivation = await Repository.activateDefaultReminder(reel.id, '2020-01-01T00:00:00.000Z', 10);
    assert.equal(staleActivation.reel, null);

    // First activation with matching deadline succeeds and returns reel with cleared awaiting choice
    const firstActivation = await Repository.activateDefaultReminder(reel.id, deadline, 10);
    assert.ok(firstActivation.reel !== null);
    assert.equal(firstActivation.reel?.awaiting_reminder_choice_until, null);
    assert.equal(firstActivation.reel?.reminder_interval_hours, 10);

    // Second activation on already-cleared reel returns null reel (CAS lost, prevents duplicate DMs)
    const secondActivation = await Repository.activateDefaultReminder(reel.id, deadline, 10);
    assert.equal(secondActivation.reel, null);
  } finally {
    Repository.resetMemoryStoreForTests();
  }
});

test('Security - apiRouter returns 404 JSON for unrecognized API endpoints and 400 for malformed date filters', async () => {
  const origEnv = process.env.NODE_ENV;
  const origSecret = process.env.VAULT_SECRET;
  process.env.NODE_ENV = 'production';
  process.env.VAULT_SECRET = 'test-secret-vault-key-404-check';

  const app = createApp();
  const adminKey = getAdminVaultKey();

  try {
    await withServer(app, async (baseUrl) => {
      // 1. Unrecognized API route returns 404 JSON instead of falling through to SPA index.html
      const unknownApiRes = await fetch(`${baseUrl}/api/nonexistent/subpath`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(unknownApiRes.status, 404);
      assert.equal(unknownApiRes.headers.get('content-type')?.includes('application/json'), true);
      const unknownBody = (await unknownApiRes.json()) as { error?: string };
      assert.equal(unknownBody.error, 'NOT_FOUND');

      // 2. GET /api/reels with invalid startDate returns 400 Bad Request
      const invalidStartRes = await fetch(`${baseUrl}/api/reels?startDate=not-a-valid-date`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(invalidStartRes.status, 400);
      const invalidStartBody = (await invalidStartRes.json()) as { error?: string };
      assert.equal(invalidStartBody.error, 'INVALID_DATE_FORMAT');

      // 3. GET /api/reels with invalid endDate returns 400 Bad Request
      const invalidEndRes = await fetch(`${baseUrl}/api/reels?endDate=invalid-end-date`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(invalidEndRes.status, 400);
      const invalidEndBody = (await invalidEndRes.json()) as { error?: string };
      assert.equal(invalidEndBody.error, 'INVALID_DATE_FORMAT');

      // 4. Non-string query objects (Express 4 extended query parsing) return 400 Bad Request
      const objectStartRes = await fetch(`${baseUrl}/api/reels?startDate[invalid]=value`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(objectStartRes.status, 400);
      const objectStartBody = (await objectStartRes.json()) as { error?: string };
      assert.equal(objectStartBody.error, 'INVALID_DATE_FORMAT');

      const objectEndRes = await fetch(`${baseUrl}/api/reels?endDate[invalid]=value`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(objectEndRes.status, 400);
      const objectEndBody = (await objectEndRes.json()) as { error?: string };
      assert.equal(objectEndBody.error, 'INVALID_DATE_FORMAT');

      // 5. Impossible calendar dates (e.g. Feb 30, April 31) return 400 Bad Request
      const feb30Res = await fetch(`${baseUrl}/api/reels?startDate=2026-02-30T00:00:00.000Z`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(feb30Res.status, 400);
      const feb30Body = (await feb30Res.json()) as { error?: string };
      assert.equal(feb30Body.error, 'INVALID_DATE_FORMAT');

      const apr31Res = await fetch(`${baseUrl}/api/reels?endDate=2026-04-31`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(apr31Res.status, 400);
      const apr31Body = (await apr31Res.json()) as { error?: string };
      assert.equal(apr31Body.error, 'INVALID_DATE_FORMAT');

      // 6. Expanded year impossible date (+002026-02-30) returns 400 Bad Request
      const expandedFeb30Res = await fetch(`${baseUrl}/api/reels?startDate=%2B002026-02-30T00:00:00.000Z`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(expandedFeb30Res.status, 400);
      const expandedFeb30Body = (await expandedFeb30Res.json()) as { error?: string };
      assert.equal(expandedFeb30Body.error, 'INVALID_DATE_FORMAT');

      // 7. Trailing junk or length limit excess returns 400 Bad Request
      const trailingJunkRes = await fetch(`${baseUrl}/api/reels?startDate=${encodeURIComponent('2026-01-01T00:00:00.000Z                junk')}`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(trailingJunkRes.status, 400);
      const trailingJunkBody = (await trailingJunkRes.json()) as { error?: string };
      assert.equal(trailingJunkBody.error, 'INVALID_DATE_FORMAT');

      // 8. Valid ISO date parameters proceed normally (both standard 4-digit and 6-digit expanded year)
      const validDateRes = await fetch(`${baseUrl}/api/reels?startDate=2026-01-01T00:00:00.000Z`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(validDateRes.status, 200);

      const validExpandedRes = await fetch(`${baseUrl}/api/reels?startDate=%2B002026-02-28T00:00:00.000Z`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(validExpandedRes.status, 200);

      // Expanded year 0 leap day (+000000-02-29) is valid proleptic Gregorian leap day
      const validYear0LeapRes = await fetch(`${baseUrl}/api/reels?startDate=%2B000000-02-29T00:00:00.000Z`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(validYear0LeapRes.status, 200);

      // Expanded year 0 impossible day (+000000-02-30) returns 400 Bad Request
      const invalidYear0Res = await fetch(`${baseUrl}/api/reels?startDate=%2B000000-02-30T00:00:00.000Z`, {
        headers: { 'X-Vault-Key': adminKey },
      });
      assert.equal(invalidYear0Res.status, 400);
      const invalidYear0Body = (await invalidYear0Res.json()) as { error?: string };
      assert.equal(invalidYear0Body.error, 'INVALID_DATE_FORMAT');
    });
  } finally {
    resetApiRateLimitersForTesting();
    clearIdempotencyStoreForTesting();
    if (origEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnv;
    if (origSecret === undefined) delete process.env.VAULT_SECRET;
    else process.env.VAULT_SECRET = origSecret;
  }
});

test('Security - getClientIp normalizes IPv4-mapped IPv6 and falls back safely', () => {
  // Standard IPv4
  assert.equal(getClientIp({ ip: '198.51.100.1' } as any), '198.51.100.1');

  // IPv4-mapped IPv6
  assert.equal(getClientIp({ ip: '::ffff:198.51.100.1' } as any), '198.51.100.1');

  // Whitespace-padded IPv4-mapped IPv6
  assert.equal(getClientIp({ ip: '  ::ffff:198.51.100.1  ' } as any), '198.51.100.1');

  // Fallback to socket remoteAddress
  assert.equal(getClientIp({ socket: { remoteAddress: '::ffff:203.0.113.5' } } as any), '203.0.113.5');

  // Hexadecimal IPv4-mapped IPv6 (e.g. ::ffff:c000:201 -> 192.0.2.1, ::ffff:7f00:1 -> 127.0.0.1)
  assert.equal(getClientIp({ ip: '::ffff:c000:201' } as any), '192.0.2.1');
  assert.equal(getClientIp({ ip: '::ffff:7f00:1' } as any), '127.0.0.1');
  assert.equal(getClientIp({ ip: '::FFFF:c000:0201' } as any), '192.0.2.1');

  // Invalid mapped addresses avoid being treated as normalized IPv4
  assert.equal(getClientIp({ ip: '::ffff:invalid:extra:parts' } as any), '::ffff:invalid:extra:parts');
  assert.equal(getClientIp({ ip: '::ffff:999.999.999.999' } as any), '::ffff:999.999.999.999');

  // Unknown fallback
  assert.equal(getClientIp({} as any), 'unknown');
});

test('MetaInstagramBotService - resilient webhook handling for passive events, postbacks, and target attachments', async () => {
  const dispatched: Array<{ senderId: string; rawMid: unknown; text: string }> = [];

  const service = new MetaInstagramBotService({} as any, {
    PAGE_ACCESS_TOKEN: 'mock_token',
    INSTAGRAM_ACCOUNT_ID: 'mock_page_id',
    APP_SECRET: 'mock_secret',
  });

  // Spy on dispatchWebhookMessage private method
  (service as any).dispatchWebhookMessage = async (
    senderId: string,
    rawMid: unknown,
    text: string,
    attachments: any[] | undefined
  ) => {
    dispatched.push({ senderId, rawMid, text });
  };

  // 1. Passive read, delivery, and reaction events are ignored silently
  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          { sender: { id: 'sender_passive' }, read: { watermark: 12345 } },
          { sender: { id: 'sender_passive' }, delivery: { mids: ['mid_1'] } },
          { sender: { id: 'sender_passive' }, reaction: { reaction: 'love', emoji: '❤️' } },
        ],
      },
    ],
  });
  assert.equal(dispatched.length, 0, 'Passive events must not trigger dispatch');

  // 2. Postback event is dispatched with postback payload and preserves postback mid
  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'sender_postback' },
            postback: { mid: 'mid.postback_123', payload: 'help', title: 'Help Menu' },
          },
        ],
      },
    ],
  });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].senderId, 'sender_postback');
  assert.equal(dispatched[0].rawMid, 'mid.postback_123');
  assert.equal(dispatched[0].text, 'help');
  dispatched.length = 0;

  // 2b. Changes subscription with messaging_postbacks field dispatches correctly
  await service.handleWebhookPayload({
    object: 'instagram',
    entry: [
      {
        changes: [
          {
            field: 'messaging_postbacks',
            value: {
              sender: { id: 'sender_change_postback' },
              postback: { mid: 'mid.change_postback_456', payload: 'watched' },
            },
          },
        ],
      },
    ],
  });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].senderId, 'sender_change_postback');
  assert.equal(dispatched[0].rawMid, 'mid.change_postback_456');
  assert.equal(dispatched[0].text, 'watched');
  dispatched.length = 0;

  // 3. Attachment with target.url is parsed
  const testService = new MetaInstagramBotService({} as any, {
    PAGE_ACCESS_TOKEN: 'mock_token',
    INSTAGRAM_ACCOUNT_ID: 'mock_page_id',
    APP_SECRET: 'mock_secret',
  });

  let processedText = '';
  (testService as any).processIncomingText = async (
    senderId: string,
    text: string
  ) => {
    processedText = text;
    return { stateMutated: false, anyDeliveryFailed: false };
  };

  await (testService as any).dispatchWebhookMessage(
    'sender_att_target',
    'mid_target_1',
    '',
    [{ type: 'share', payload: { target: { url: 'https://www.instagram.com/reel/Ctarget123/' } } }],
    'messaging'
  );
  assert.equal(processedText, 'https://www.instagram.com/reel/Ctarget123/');

  // 4. Attachment with title containing reel URL
  processedText = '';
  await (testService as any).dispatchWebhookMessage(
    'sender_att_title',
    'mid_title_1',
    '',
    [{ type: 'share', payload: { title: 'Shared: https://www.instagram.com/reel/Ctitle456/?utm_source=ig_web' } }],
    'messaging'
  );
  assert.ok(processedText.startsWith('https://www.instagram.com/reel/Ctitle456'));

  // 4b. Attachment with title containing /creator/reel/ and /reels/ URLs
  processedText = '';
  await (testService as any).dispatchWebhookMessage(
    'sender_att_title_creator',
    'mid_title_creator',
    '',
    [{ type: 'share', payload: { title: 'Look at this https://www.instagram.com/creator/reel/Ctitle456/' } }],
    'messaging'
  );
  assert.ok(processedText.includes('https://www.instagram.com/creator/reel/Ctitle456/'));

  processedText = '';
  await (testService as any).dispatchWebhookMessage(
    'sender_att_title_reels',
    'mid_title_reels',
    '',
    [{ type: 'share', payload: { title: 'Check https://www.instagram.com/reels/Creels789/' } }],
    'messaging'
  );
  assert.ok(processedText.includes('https://www.instagram.com/reels/Creels789/'));
});

test('PR Review Router - rejects reasoning-only JSON/SSE responses and fails closed', async () => {
  const http = await import('node:http');
  const { callOpenAICompatibleStream, runOpenAICompatibleCascade } = await import('../scripts/pr-review-router.mjs');

  let mode = 'json_reasoning_only';
  const server = http.createServer((_req, res) => {
    if (mode === 'json_reasoning_only') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '', reasoning_content: '**Verdict**: APPROVE' } }] }));
    } else if (mode === 'sse_reasoning_only') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '**Verdict**: APPROVE' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    } else if (mode === 'sse_incomplete') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '**Verdict**: APPROVE' } }] })}\n\n`);
    } else if (mode === 'json_content_filter') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'content_filter', message: { content: '**Verdict**: APPROVE' } }] }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '**Verdict**: APPROVE' } }] }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const url = `http://127.0.0.1:${addr.port}/v1/chat/completions`;

  try {
    mode = 'json_reasoning_only';
    await assert.rejects(
      callOpenAICompatibleStream({ name: 'mock', url, apiKey: 'k', model: 'm', systemPrompt: 's', userPrompt: 'u' }),
      /empty final content/
    );

    mode = 'sse_reasoning_only';
    await assert.rejects(
      callOpenAICompatibleStream({ name: 'mock', url, apiKey: 'k', model: 'm', systemPrompt: 's', userPrompt: 'u' }),
      /empty final content/
    );

    mode = 'sse_incomplete';
    await assert.rejects(
      callOpenAICompatibleStream({ name: 'mock', url, apiKey: 'k', model: 'm', systemPrompt: 's', userPrompt: 'u' }),
      /without a completion signal/
    );

    mode = 'json_content_filter';
    await assert.rejects(
      callOpenAICompatibleStream({ name: 'mock', url, apiKey: 'k', model: 'm', systemPrompt: 's', userPrompt: 'u' }),
      /content_filter/
    );

    mode = 'json_reasoning_only';
    const cascadeFail = await runOpenAICompatibleCascade({
      providers: [{ name: 'mock', url, apiKey: 'k', model: 'm' }],
      systemPrompt: 's',
      userPrompt: 'u',
    });
    assert.strictEqual(cascadeFail.reviewBody, null, 'Reasoning-only response must not produce a reviewBody');

    mode = 'valid_json';
    const cascadeOk = await runOpenAICompatibleCascade({
      providers: [{ name: 'mock', url, apiKey: 'k', model: 'm' }],
      systemPrompt: 's',
      userPrompt: 'u',
    });
    assert.ok(cascadeOk.reviewBody.includes('APPROVE'));
  } finally {
    server.close();
  }
});

test('PR Review Router - splitDiffIntoChunks splits multi-file and oversized hunk diffs cleanly', async () => {
  const { splitDiffIntoChunks, formatChunkPrompt, formatUntrustedDiffWithTag } = await import(
    '../scripts/pr-review-router.mjs'
  );
  const diff = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,2 +1,2 @@',
    '-const a = 1;',
    '+const a = 2;',
    'diff --git a/b.ts b/b.ts',
    '--- a/b.ts',
    '+++ b/b.ts',
    '@@ -1,2 +1,2 @@',
    '-const b = 1;',
    '+const b = 2;',
  ].join('\n');

  const chunks = splitDiffIntoChunks(diff, 140);
  assert.ok(chunks.length >= 2, 'Must split multi-file diff when exceeding maxChars');
  assert.ok(chunks.every((c) => c.length <= 140));
  const framed = formatUntrustedDiffWithTag(chunks[0]);
  const prompt = formatChunkPrompt({ prNumber: 175, index: 1, total: chunks.length, framedDiff: framed.text });
  assert.ok(prompt.includes(`(part 1/${chunks.length})`));
  assert.ok(prompt.includes(`<${framed.tag}>`));
});

test('Config - loadConfig validates numeric bounds, TRUST_PROXY, Graph API version, production DB, and legacy IG isolation', async () => {
  const { loadConfig } = await import('../src/config.ts');
  const keys = [
    'NODE_ENV',
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'DEFAULT_REMINDER_HOURS',
    'DM_POLLING_SECONDS',
    'REMINDER_CHECK_SECONDS',
    'PORT',
    'TRUST_PROXY',
    'META_GRAPH_API_VERSION',
    'INSTAGRAM_SESSION_ID',
    'INSTAGRAM_USER_ID',
    'INSTAGRAM_CSRF_TOKEN',
    'ALLOW_LEGACY_IG_WEB_API',
  ];
  const snap: Record<string, string | undefined> = {};
  for (const k of keys) snap[k] = process.env[k];

  try {
    for (const k of keys) delete process.env[k];
    process.env.NODE_ENV = 'development';
    const def = loadConfig();
    assert.equal(def.reminders.defaultIntervalHours, 10);
    assert.equal(def.server.port, 3000);

    process.env.DEFAULT_REMINDER_HOURS = '-5';
    assert.throws(() => loadConfig(), /DEFAULT_REMINDER_HOURS/);
    process.env.DEFAULT_REMINDER_HOURS = '10';

    process.env.PORT = '99999';
    assert.throws(() => loadConfig(), /PORT/);
    process.env.PORT = '3000';

    process.env.DM_POLLING_SECONDS = 'abc';
    assert.throws(() => loadConfig(), /DM_POLLING_SECONDS/);
    process.env.DM_POLLING_SECONDS = '15';

    process.env.TRUST_PROXY = 'invalid-proxy-mode';
    assert.throws(() => loadConfig(), /TRUST_PROXY/);
    process.env.TRUST_PROXY = '1';

    process.env.META_GRAPH_API_VERSION = 'bad';
    assert.throws(() => loadConfig(), /META_GRAPH_API_VERSION/);
    process.env.META_GRAPH_API_VERSION = 'v27.0';

    // Production must fail closed without Supabase credentials
    process.env.NODE_ENV = 'production';
    assert.throws(
      () => loadConfig({ requireProductionDependencies: true }),
      /SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required/
    );

    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service_role_test';
    process.env.INSTAGRAM_SESSION_ID = 'sess';
    process.env.INSTAGRAM_USER_ID = 'uid';
    process.env.INSTAGRAM_CSRF_TOKEN = 'csrf';
    const prodCfg = loadConfig();
    assert.equal(prodCfg.instagram.isConfigured, false, 'Legacy IG web API must be disabled in production by default');
  } finally {
    for (const k of keys) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
  }
});

test('Repository.upsertSavedReel uses currentCreatorId across unchanged, changed, omitted, null, and 23503 FK retry updates', async () => {
  const origSupaUrl = process.env.SUPABASE_URL;
  const origSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-upsert-reel.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock_service_role_key';

  try {
    const scenarios = [
      {
        name: 'creator unchanged',
        inputCreatorId: 'creator-a',
        existingCreatorId: 'creator-a',
        simulateInsert23503Once: false,
        resolvedCreatorId: 'creator-a',
        expectedUpdatedCreatorId: 'creator-a',
      },
      {
        name: 'creator changed',
        inputCreatorId: 'creator-b',
        existingCreatorId: 'creator-a',
        simulateInsert23503Once: false,
        resolvedCreatorId: 'creator-b',
        expectedUpdatedCreatorId: 'creator-b',
      },
      {
        name: 'creator omitted/empty preserves existing creator_id',
        inputCreatorId: '',
        existingCreatorId: 'creator-existing',
        simulateInsert23503Once: false,
        resolvedCreatorId: '',
        expectedUpdatedCreatorId: 'creator-existing',
      },
      {
        name: 'creator null-like preserves existing creator_id',
        inputCreatorId: null as unknown as string,
        existingCreatorId: 'creator-existing-2',
        simulateInsert23503Once: false,
        resolvedCreatorId: null as unknown as string,
        expectedUpdatedCreatorId: 'creator-existing-2',
      },
      {
        name: '23503 retry refreshes currentCreatorId and updatePayload uses refreshed ID instead of stale data.creator_id',
        inputCreatorId: 'creator-stale',
        existingCreatorId: 'creator-old',
        simulateInsert23503Once: true,
        resolvedCreatorId: 'creator-refreshed',
        expectedUpdatedCreatorId: 'creator-refreshed',
      },
    ];

    for (const sc of scenarios) {
      let insertCalls = 0;
      let capturedPatchBody: any = null;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method || 'GET').toUpperCase();

        if (url.includes('/rest/v1/saved_reels') && method === 'POST') {
          insertCalls++;
          if (sc.simulateInsert23503Once && insertCalls === 1) {
            return new Response(
              JSON.stringify({
                code: '23503',
                message: 'insert or update on table "saved_reels" violates foreign key constraint "saved_reels_creator_id_fkey"',
                details: 'Key (creator_id)=(creator-stale) is not present in table "creators".',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } },
            );
          }
          // Return conflict-ignored empty array so upsertSavedReel proceeds to fetchExisting -> PATCH updatePayload
          return new Response(JSON.stringify([]), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.includes('/rest/v1/saved_reels') && method === 'GET') {
          return new Response(
            JSON.stringify({
              id: 'reel-row-1',
              instagram_media_id: 'ig_media_update_test',
              shortcode: 'UpdTest1',
              reel_url: 'https://instagram.com/reel/UpdTest1/',
              media_type: 'reel',
              creator_id: sc.existingCreatorId,
              caption: 'existing caption',
              thumbnail_url: 'https://cdn.example/thumb.jpg',
              taken_at: '2026-01-01T00:00:00.000Z',
              saved_at: null,
              first_detected_at: '2026-01-01T00:00:00.000Z',
              save_order_rank: 1,
              watch_status: 'unwatched',
              duration_seconds: 12,
              reminder_interval_hours: 10,
              reminder_interval_seconds: 36000,
              next_reminder_at: null,
              awaiting_reminder_choice_until: null,
              is_saved_on_instagram: true,
              instagram_sender_id: 'sender_upd_1',
              creator: {
                id: sc.existingCreatorId,
                instagram_user_id: 'ig_u',
                username: 'creator_handle',
                display_name: 'Existing Creator',
                profile_picture_url: null,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.includes('/rest/v1/saved_reels') && method === 'PATCH') {
          capturedPatchBody = JSON.parse(String(init?.body || '{}'));
          return new Response(
            JSON.stringify({
              id: 'reel-row-1',
              instagram_media_id: 'ig_media_update_test',
              shortcode: 'UpdTest1',
              reel_url: 'https://instagram.com/reel/UpdTest1/',
              media_type: 'reel',
              creator_id: capturedPatchBody.creator_id,
              caption: capturedPatchBody.caption,
              thumbnail_url: capturedPatchBody.thumbnail_url,
              watch_status: 'unwatched',
              instagram_sender_id: 'sender_upd_1',
              creator: {
                id: capturedPatchBody.creator_id,
                instagram_user_id: 'ig_u',
                username: 'creator_handle',
                display_name: 'Existing Creator',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;

      const updated = await Repository.upsertSavedReel(
        {
          instagram_media_id: 'ig_media_update_test',
          shortcode: 'UpdTest1',
          reel_url: 'https://instagram.com/reel/UpdTest1/',
          creator_id: sc.inputCreatorId,
          caption: null,
          thumbnail_url: null,
          taken_at: '2026-01-01T00:00:00.000Z',
          first_detected_at: '2026-01-01T00:00:00.000Z',
          save_order_rank: 1,
          instagram_sender_id: 'sender_upd_1',
        },
        {
          resolveCreator: async () => sc.resolvedCreatorId,
        },
      );

      assert.ok(capturedPatchBody, `${sc.name}: expected PATCH updatePayload`);
      assert.equal(
        capturedPatchBody.creator_id,
        sc.expectedUpdatedCreatorId,
        `${sc.name}: updatePayload.creator_id mismatch`,
      );
      assert.equal(updated?.creator_id, sc.expectedUpdatedCreatorId);
      assert.equal(updated?.caption, 'existing caption', 'Existing metadata must be preserved');
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupaUrl;
    if (origSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origSupaKey;
  }
});

test('Repository.upsertSavedReelsBatch retries only creator 23503 FK errors up to bound and never retries unrelated errors', async () => {
  const origSupaUrl = process.env.SUPABASE_URL;
  const origSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origFetch = globalThis.fetch;

  process.env.SUPABASE_URL = 'https://mock-batch-fk.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock_service_role_key';

  try {
    // 1. Creator 23503 FK violation on first chunk attempt -> resolveMissingCreators remaps -> second attempt succeeds
    let resolveCalls = 0;
    let postCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      postCalls++;
      const rows = JSON.parse(String(init?.body || '[]'));
      if (postCalls === 1) {
        return new Response(
          JSON.stringify({
            code: '23503',
            message: 'insert or update on table "saved_reels" violates foreign key constraint "saved_reels_creator_id_fkey"',
            details: 'Key (creator_id)=(old-c1) is not present in table "creators".',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }
      assert.equal(rows[0].creator_id, 'new-c1', 'Remapped creator_id must be sent on retry');
      assert.equal(rows[1].creator_id, 'shared-c2', 'Unaffected shared creator_id must be preserved');
      return new Response(
        JSON.stringify(rows.map((r: any, idx: number) => ({ id: `id_${idx}`, instagram_media_id: r.instagram_media_id }))),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const okRes = await Repository.upsertSavedReelsBatch(
      [
        {
          instagram_media_id: 'm1',
          shortcode: 'S1',
          reel_url: 'https://instagram.com/reel/S1/',
          creator_id: 'old-c1',
          taken_at: '2026-01-01T00:00:00.000Z',
          first_detected_at: '2026-01-01T00:00:00.000Z',
          save_order_rank: 1,
          instagram_sender_id: 'batch_sender_1',
        },
        {
          instagram_media_id: 'm2',
          shortcode: 'S2',
          reel_url: 'https://instagram.com/reel/S2/',
          creator_id: 'shared-c2',
          taken_at: '2026-01-01T00:00:00.000Z',
          first_detected_at: '2026-01-01T00:00:00.000Z',
          save_order_rank: 2,
          instagram_sender_id: 'batch_sender_1',
        },
      ],
      {
        ignoreDuplicates: true,
        resolveMissingCreators: async (ids) => {
          resolveCalls++;
          assert.ok(ids.includes('old-c1'));
          return new Map([['old-c1', 'new-c1']]);
        },
      },
    );
    assert.equal(resolveCalls, 1);
    assert.equal(okRes.newlyImported, 2);
    assert.equal(okRes.failedCount, 0);

    // 2. Retry exhaustion (persistent 23503) stops at MAX_CREATOR_FK_RETRIES (3) on chunk + item fallback without infinite loop
    let exhaustedResolveCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({
          code: '23503',
          message: 'insert or update on table "saved_reels" violates foreign key constraint "saved_reels_creator_id_fkey"',
          details: 'Key (creator_id)=(gone) is not present in table "creators".',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const exhaustedRes = await Repository.upsertSavedReelsBatch(
      [
        {
          instagram_media_id: 'm_ex',
          shortcode: 'S_EX',
          reel_url: 'https://instagram.com/reel/S_EX/',
          creator_id: 'gone',
          taken_at: '2026-01-01T00:00:00.000Z',
          first_detected_at: '2026-01-01T00:00:00.000Z',
          save_order_rank: 1,
          instagram_sender_id: 'batch_sender_2',
        },
      ],
      {
        ignoreDuplicates: true,
        resolveMissingCreators: async () => {
          exhaustedResolveCalls++;
          return new Map();
        },
      },
    );
    assert.equal(exhaustedResolveCalls, 6, 'Bounded 3 retries on chunk + 3 retries on item fallback');
    assert.equal(exhaustedRes.failedCount, 1);
    assert.deepEqual(exhaustedRes.failedShortcodes, ['S_EX']);

    // 3. Unrelated DB error (e.g. 22P02 invalid input syntax) must NOT trigger resolveMissingCreators
    let unrelatedResolveCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({
          code: '22P02',
          message: 'invalid input syntax for type uuid',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const unrelatedRes = await Repository.upsertSavedReelsBatch(
      [
        {
          instagram_media_id: 'm_bad',
          shortcode: 'S_BAD',
          reel_url: 'https://instagram.com/reel/S_BAD/',
          creator_id: 'bad',
          taken_at: '2026-01-01T00:00:00.000Z',
          first_detected_at: '2026-01-01T00:00:00.000Z',
          save_order_rank: 1,
          instagram_sender_id: 'batch_sender_3',
        },
      ],
      {
        ignoreDuplicates: true,
        resolveMissingCreators: async () => {
          unrelatedResolveCalls++;
          return new Map();
        },
      },
    );
    assert.equal(unrelatedResolveCalls, 0);
    assert.equal(unrelatedRes.failedCount, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (origSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupaUrl;
    if (origSupaKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origSupaKey;
  }
});
