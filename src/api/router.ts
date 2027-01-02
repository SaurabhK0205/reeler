import crypto from 'node:crypto';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  ArchiveImportTimeoutError,
  Repository,
  SenderDeletionBarrierError,
} from '../db/repository.ts';
import { isSupabaseConfigured } from '../db/client.ts';
import { ArchiveImportService } from '../services/archiveImportService.ts';
import {
  getAuthorizedStagingTestSenderId,
  isAuthorizedStagingTestSender,
  isStagingEnvironment,
  loadConfig,
} from '../config.ts';
import { getWorkerWaitUntil } from '../utils/workerContext.ts';
import { MetaInstagramBotService } from '../services/metaInstagramBotService.ts';
import { getTimeZoneSummary, resolveTimeZone } from '../utils/timezone.ts';
import { parseDurationOrDateInput } from '../utils/duration.ts';
import {
  feedMetaCacheControl,
  isValidShortcode,
  resolveFeedMediaMetadata,
} from '../services/reelMetadataResolver.ts';
import {
  vaultAuthMiddleware,
  verifyVaultKeyDurable,
  verifyOtp,
  verifyOtpDurable,
  otpVerifyRateLimiter,
  otpRequestRateLimiter,
  recordOtpFailure,
  resetOtpAttempts,
  releaseOtpAttemptDurable,
  requestOtpForUsername,
  setVaultSessionCookie,
  clearVaultAuthCookies,
  hasVaultPinDurable,
  setVaultPinDurable,
  verifyVaultPinDurable,
  removeVaultPinDurable,
  pinVerifyRateLimiter,
  releasePinReservationAttempts,
  resetPinAttemptsForSessionDurable,
  checkOtpCodeGuessAllowed,
  generatePinVerifiedToken,
  setVaultPinVerifiedCookie,
  isVaultPinSatisfiedForRequest,
} from '../services/vaultAuthService.ts';
import { createRateLimiter, getClientIp, setResponseHeader } from '../middleware/security.ts';
import { idempotencyMiddleware } from '../middleware/idempotency.ts';
import type {
  ReelQueryFilters,
  WatchStatus,
  DateFilterPreset,
  SavedMediaType,
  SavedCollectionSource,
} from '../types.ts';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SAFE_REEL_ID_RE = /^[\x21-\x7E]{1,128}$/;
const REEL_META_SEGMENT_RE = /^\/reels\/([^/]+)\/meta$/;

/**
 * Identifies canonical GET/HEAD metadata probe requests (matching Express's decoded shortcode routing
 * and vaultAuthMiddleware's exact non-trailing-slash exemption) so they use only metaRateLimiter.
 */
function isSupportedReelMetaRequest(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const match = REEL_META_SEGMENT_RE.exec(req.path || '');
  if (!match) return false;
  try {
    return isValidShortcode(decodeURIComponent(match[1]));
  } catch {
    return false;
  }
}

const apiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 120,
  maxTrackedKeys: 5000,
  errorCode: 'API_RATE_LIMITED',
  message: 'Too many requests. Please slow down and try again shortly.',
  skip: (req) =>
    req.path === '/health' ||
    req.path.startsWith('/instagram/webhook') ||
    isSupportedReelMetaRequest(req),
});

const metaRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 120,
  maxTrackedKeys: 5000,
  errorCode: 'META_RATE_LIMITED',
  message: 'Too many thumbnail metadata requests. Please retry shortly.',
});

const mutationRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 40,
  maxTrackedKeys: 5000,
  errorCode: 'MUTATION_RATE_LIMITED',
  message: 'Too many write requests. Please wait a moment before trying again.',
  keyGenerator: (req) => {
    const principal =
      req.vaultUser?.role === 'admin'
        ? 'admin'
        : req.vaultUser?.senderId
          ? `user:${req.vaultUser.senderId}`
          : `ip:${getClientIp(req)}`;
    return `${principal}:${getClientIp(req)}`;
  },
  skip: (req) =>
    !MUTATING_METHODS.has(req.method.toUpperCase()) ||
    req.path.startsWith('/instagram/webhook') ||
    req.path.startsWith('/auth/otp'),
});

export function resetApiRateLimitersForTesting(): void {
  apiRateLimiter.resetForTesting();
  metaRateLimiter.resetForTesting();
  mutationRateLimiter.resetForTesting();
}

/**
 * Express API router handling Meta webhooks, vault queries, metadata resolution, status updates, and archive imports.
 */
export const apiRouter = express.Router();
const metaBotService = new MetaInstagramBotService();

apiRouter.use(apiRateLimiter.middleware);
apiRouter.use(vaultAuthMiddleware);

// Enforce optional user-defined Vault PIN on protected vault data endpoints
apiRouter.use(async (req: Request, res: Response, next: NextFunction) => {
  const reqPath = req.path || '';
  if (
    !req.vaultUser ||
    reqPath === '/health' ||
    reqPath === '/session' ||
    reqPath === '/instagram/webhook' ||
    reqPath.startsWith('/instagram/webhook/') ||
    reqPath.startsWith('/auth/') ||
    REEL_META_SEGMENT_RE.test(reqPath)
  ) {
    return next();
  }
  try {
    const satisfied = await isVaultPinSatisfiedForRequest(req);
    if (!satisfied) {
      res.status(403).json({
        error: 'VAULT_PIN_REQUIRED',
        code: 'VAULT_PIN_REQUIRED',
        message: 'Enter your Vault PIN to unlock your saved items.',
      });
      return;
    }
    next();
  } catch (err: any) {
    console.error('[VaultAuth] Failed to check Vault PIN state:', err?.message || err);
    res.status(503).json({
      error: 'AUTH_UNAVAILABLE',
      message: 'Vault PIN verification temporarily unavailable.',
    });
  }
});
apiRouter.use(mutationRateLimiter.middleware);
apiRouter.use(idempotencyMiddleware);

/**
 * Verifies Meta Instagram webhook subscriptions using the configured verify token.
 */
apiRouter.get('/instagram/webhook', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'] as string;
  const token = req.query['hub.verify_token'] as string;
  const challenge = req.query['hub.challenge'] as string;

  const verified = metaBotService.verifyWebhook(mode, token, challenge);
  if (verified) {
    console.log('[MetaIG] Webhook verification succeeded!');
    res.setHeader('Content-Type', 'text/plain');
    res.status(200).send(challenge);
  } else {
    console.warn('[MetaIG] Webhook verification failed. Tokens mismatch.');
    res.sendStatus(403);
  }
});

/**
 * Verifies X-Hub-Signature-256 on incoming Meta webhook events and dispatches asynchronous handling.
 */
apiRouter.post('/instagram/webhook', async (req: Request, res: Response) => {
  const signature = req.headers['x-hub-signature-256'] as string | undefined;
  const rawBody = (req as any).rawBody;

  if (!metaBotService.verifySignature(rawBody, signature)) {
    console.warn('[MetaIG] Webhook signature verification failed. Unauthorized request.');
    res.status(401).send('Invalid signature');
    return;
  }

  const WEBHOOK_PERSIST_DEADLINE_MS = 4000;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const ingestResult = await Promise.race([
      metaBotService.ingestAndPersistWebhook(req.body),
      new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(
          () =>
            reject(
              new Error(`Webhook persistence exceeded ${WEBHOOK_PERSIST_DEADLINE_MS}ms deadline`),
            ),
          WEBHOOK_PERSIST_DEADLINE_MS,
        );
      }),
    ]);
    if (!ingestResult.valid) {
      console.warn('[MetaIG] Rejected malformed webhook payload:', ingestResult.reason);
      res.status(400).json({
        error: 'INVALID_WEBHOOK_PAYLOAD',
        message: ingestResult.reason || 'Malformed webhook payload',
      });
      return;
    }

    // Acknowledge only after durable persistence succeeds
    res.status(200).send('EVENT_RECEIVED');

    // Trigger asynchronous inbox drain immediately without blocking HTTP response
    const runDrain = () =>
      metaBotService.drainWebhookInbox().catch((err: any) => {
        console.error('[MetaIG] Async webhook inbox drain failed:', err?.message || err);
      });
    const waitUntil = getWorkerWaitUntil();
    if (waitUntil) {
      waitUntil(runDrain());
    } else {
      setImmediate(runDrain);
    }
  } catch (err: any) {
    console.error('[MetaIG] Failed to durably persist webhook event:', err?.message || err);
    res.status(503).send('Webhook persistence unavailable');
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
});

/**
 * Returns server health and active storage/Instagram configuration status.
 * Kept free of database queries so container health probes never stall on DB latency.
 */
apiRouter.get('/health', (_req: Request, res: Response) => {
  const config = loadConfig();
  res.json({
    status: 'ok',
    database: config.supabase.isConfigured ? 'supabase' : 'in-memory-demo',
    instagramConfigured: config.instagram.isConfigured,
    metaBotConfigured: Boolean(process.env.META_PAGE_ACCESS_TOKEN),
    graphApiVersion: config.meta.graphApiVersion,
  });
});

/**
 * Returns authenticated webhook inbox queue counts for operational diagnostics.
 */
apiRouter.get('/webhook/inbox/stats', async (req: Request, res: Response) => {
  if (!req.vaultUser || req.vaultUser.role !== 'admin') {
    res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Admin authentication is required to inspect webhook inbox statistics.',
    });
    return;
  }
  try {
    const webhookInbox = await Repository.getWebhookInboxStats();
    res.json({ webhookInbox });
  } catch (err: any) {
    console.error('[API] Failed to fetch webhook inbox stats:', err?.message || err);
    res.status(503).json({
      error: 'WEBHOOK_STATS_UNAVAILABLE',
      message: 'Failed to retrieve webhook inbox statistics.',
    });
  }
});

/**
 * Returns current authenticated session details.
 */
apiRouter.get('/session', async (req: Request, res: Response) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  let pinEnabled = false;
  let pinUnlocked = true;
  if (req.vaultUser) {
    try {
      pinEnabled = await hasVaultPinDurable(req.vaultUser);
      pinUnlocked = pinEnabled ? await isVaultPinSatisfiedForRequest(req) : true;
    } catch (err: any) {
      console.error('[VaultAuth] Failed to load session PIN state:', err?.message || err);
      res.status(503).json({
        error: 'AUTH_UNAVAILABLE',
        message: 'Authentication verification temporarily unavailable.',
      });
      return;
    }
  }
  res.json({
    authenticated: Boolean(req.vaultUser),
    role: req.vaultUser?.role || 'anonymous',
    senderId: req.vaultUser?.senderId || null,
    pinEnabled,
    pinUnlocked,
  });
});

const otpVerifyExpressLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => getClientIp(req),
  validate: false,
  handler: (_req, res) => {
    res.status(429).json({
      error: 'TOO_MANY_ATTEMPTS',
      message: 'Too many failed code attempts. Please wait 15 minutes before trying again.',
    });
  },
});

apiRouter.post('/auth/logout', otpVerifyExpressLimiter, (req: Request, res: Response) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  clearVaultAuthCookies(res, req);
  res.json({ success: true });
});

/**
 * Exchanges a valid vault access key for an HttpOnly session cookie so the frontend
 * never needs to persist raw credentials in browser-readable storage.
 */
apiRouter.post(
  '/auth/key/exchange',
  otpVerifyExpressLimiter,
  async (req: Request, res: Response) => {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const rawKey =
      typeof req.body?.key === 'string'
        ? req.body.key.trim()
        : typeof req.headers['x-vault-key'] === 'string'
          ? req.headers['x-vault-key'].trim()
          : '';
    if (!rawKey || rawKey.length > 512) {
      res
        .status(400)
        .json({ error: 'INVALID_REQUEST', message: 'A valid vault access key is required.' });
      return;
    }

    const commit = req.body?.commit !== false;
    const suppliedPin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : undefined;

    try {
      const verification = await verifyVaultKeyDurable(rawKey);
      if (!verification.valid || !verification.session) {
        res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid or expired access key.' });
        return;
      }

      const pinEnabled = await hasVaultPinDurable(verification.session);
      let pinUnlocked =
        !pinEnabled || (await isVaultPinSatisfiedForRequest(req, verification.session));

      if (!commit) {
        res.json({
          success: true,
          authenticated: false,
          pendingCommit: true,
          role: verification.session.role,
          senderId: verification.session.senderId || null,
          pinEnabled,
          pinUnlocked,
        });
        return;
      }

      if (pinEnabled && !pinUnlocked && suppliedPin !== undefined) {
        req.vaultUser = verification.session;
        let responseClosedBeforeAdmission = false;
        const rateLimitPassed = await new Promise<boolean>((resolve) => {
          let settled = false;
          const onResponseEnd = () => {
            responseClosedBeforeAdmission = true;
            settle(false);
          };
          const settle = (passed: boolean) => {
            if (settled) return;
            settled = true;
            res.removeListener('finish', onResponseEnd);
            res.removeListener('close', onResponseEnd);
            resolve(passed);
          };
          res.once('finish', onResponseEnd);
          res.once('close', onResponseEnd);
          pinVerifyRateLimiter(req, res, (err?: unknown) => {
            if (err || responseClosedBeforeAdmission || res.headersSent || res.writableEnded) {
              void releasePinReservationAttempts(req.pinRateLimitAttemptIds).catch(() => {});
              settle(false);
              return;
            }
            settle(true);
          });
          if (res.writableEnded) {
            onResponseEnd();
          }
        });
        if (!rateLimitPassed || res.headersSent) {
          return;
        }
        const pinValid = await verifyVaultPinDurable(verification.session, suppliedPin);
        if (!pinValid) {
          res.status(401).json({ error: 'INVALID_PIN', message: 'Invalid Vault PIN.' });
          return;
        }
        await resetPinAttemptsForSessionDurable(verification.session, req.pinRateLimitAttemptIds);
        const pinToken = generatePinVerifiedToken(verification.session);
        setVaultSessionCookie(res, rawKey, req);
        setVaultPinVerifiedCookie(res, pinToken, req);
        pinUnlocked = true;
      } else {
        setVaultSessionCookie(res, rawKey, req, { clearPinCookie: !pinEnabled || !pinUnlocked });
      }

      res.json({
        success: true,
        authenticated: true,
        role: verification.session.role,
        senderId: verification.session.senderId || null,
        pinEnabled,
        pinUnlocked,
      });
    } catch (err: any) {
      await releasePinReservationAttempts(req.pinRateLimitAttemptIds).catch(() => {});
      console.error('[VaultAuth] Key exchange failed:', err?.message || err);
      res.status(503).json({
        error: 'AUTH_UNAVAILABLE',
        message: 'Authentication service temporarily unavailable. Please try again.',
      });
    }
  },
);

/**
 * Verifies a 6-digit login code and returns the user's permanent vault access key.
 */
apiRouter.use('/auth/otp/verify', otpVerifyExpressLimiter);
apiRouter.post('/auth/otp/verify', otpVerifyRateLimiter, async (req: Request, res: Response) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  const ip = getClientIp(req);
  if (!isSupabaseConfigured()) {
    if (typeof req.body?.code !== 'string' || req.body.code.length > 20) {
      recordOtpFailure(ip);
      res.status(400).json({
        error: 'INVALID_REQUEST',
        message: 'The code field must be a valid string.',
      });
      return;
    }

    const syncVerification = verifyOtp(req.body.code);
    if (!syncVerification.valid || !syncVerification.vaultKey) {
      recordOtpFailure(ip);
      res.status(400).json({
        error: 'INVALID_OR_EXPIRED_CODE',
        message:
          'This 6-digit code is invalid, expired, or already used (codes are single-use). Send "code" to @er_reel_er on Instagram for a fresh code.',
      });
      return;
    }

    resetOtpAttempts(ip);
    if (req.body?.commit !== false) {
      setVaultSessionCookie(res, syncVerification.vaultKey, req);
    }
    res.json({
      success: true,
      vaultKey: syncVerification.vaultKey,
      role: syncVerification.session?.role,
      senderId: syncVerification.session?.senderId || null,
    });
    return;
  }

  if (typeof req.body?.code !== 'string' || req.body.code.length > 20) {
    // Attempt is already reserved in vault_rate_limit_attempts by otpVerifyRateLimiter
    res.status(400).json({
      error: 'INVALID_REQUEST',
      message: 'The code field must be a valid string.',
    });
    return;
  }

  let codeGuessAttemptId: string | undefined;
  try {
    const guessRes = await checkOtpCodeGuessAllowed(req.body.code);
    if (!guessRes.allowed) {
      await Promise.all([
        releaseOtpAttemptDurable(req.otpRateLimitAttemptId).catch(() => {}),
        releaseOtpAttemptDurable(req.otpSubnetRateLimitAttemptId).catch(() => {}),
      ]);
      setResponseHeader(res, 'Retry-After', String(guessRes.retryAfterSec));
      res.status(429).json({
        error: 'TOO_MANY_ATTEMPTS',
        message: `Too many failed attempts for this code. Please wait ${guessRes.retryAfterSec} seconds before trying again.`,
      });
      return;
    }
    codeGuessAttemptId = guessRes.attemptId;
  } catch (err: any) {
    console.error('[Auth] OTP code-guess bucket check failed:', err?.message || err);
    await Promise.all([
      releaseOtpAttemptDurable(req.otpRateLimitAttemptId).catch(() => {}),
      releaseOtpAttemptDurable(req.otpSubnetRateLimitAttemptId).catch(() => {}),
    ]);
    res.status(503).json({
      error: 'AUTH_UNAVAILABLE',
      message: 'Authentication service temporarily unavailable. Please try again.',
    });
    return;
  }

  let verification: {
    valid: boolean;
    session?: { role: 'admin' | 'user'; senderId?: string };
    vaultKey?: string;
  };
  try {
    verification = await verifyOtpDurable(req.body.code);
  } catch (err: any) {
    console.error('[Auth] Durable OTP verification failed:', err?.message || err);
    await Promise.all([
      releaseOtpAttemptDurable(req.otpRateLimitAttemptId).catch(() => {}),
      releaseOtpAttemptDurable(req.otpSubnetRateLimitAttemptId).catch(() => {}),
      releaseOtpAttemptDurable(codeGuessAttemptId).catch(() => {}),
    ]);
    res.status(503).json({
      error: 'AUTH_UNAVAILABLE',
      message: 'Authentication service temporarily unavailable. Please try again.',
    });
    return;
  }

  if (!verification.valid || !verification.vaultKey) {
    // Failed attempt remains recorded in vault_rate_limit_attempts
    res.status(400).json({
      error: 'INVALID_OR_EXPIRED_CODE',
      message:
        'This 6-digit code is invalid, expired, or already used (codes are single-use). Send "code" to @er_reel_er on Instagram for a fresh code.',
    });
    return;
  }

  try {
    await Promise.all([
      releaseOtpAttemptDurable(req.otpRateLimitAttemptId),
      releaseOtpAttemptDurable(req.otpSubnetRateLimitAttemptId),
      releaseOtpAttemptDurable(codeGuessAttemptId),
    ]);
  } catch (err: any) {
    console.error('[Auth] Failed to release rate-limit attempt reservation:', err?.message || err);
  }
  if (req.body?.commit !== false) {
    setVaultSessionCookie(res, verification.vaultKey, req);
  }
  res.json({
    success: true,
    vaultKey: verification.vaultKey,
    role: verification.session?.role,
    senderId: verification.session?.senderId || null,
  });
});

apiRouter.post(
  '/auth/pin/set',
  otpVerifyExpressLimiter,
  pinVerifyRateLimiter,
  async (req: Request, res: Response) => {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    if (!req.vaultUser) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
      return;
    }
    try {
      const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
      const currentPin = typeof req.body?.currentPin === 'string' ? req.body.currentPin : undefined;
      const result = await setVaultPinDurable(req.vaultUser, pin, currentPin);
      if (!result.ok) {
        res.status(400).json({ error: 'INVALID_PIN', message: result.reason || 'Invalid PIN.' });
        return;
      }
      await resetPinAttemptsForSessionDurable(req.vaultUser, req.pinRateLimitAttemptIds).catch(
        () => {},
      );
      setVaultPinVerifiedCookie(res, generatePinVerifiedToken(req.vaultUser), req);
      res.json({ success: true, pinEnabled: true, pinUnlocked: true });
    } catch (err: any) {
      await releasePinReservationAttempts(req.pinRateLimitAttemptIds).catch(() => {});
      console.error('[VaultAuth] Failed to set Vault PIN:', err?.message || err);
      res.status(503).json({
        error: 'AUTH_UNAVAILABLE',
        message: 'Vault PIN service temporarily unavailable. Please try again.',
      });
    }
  },
);

apiRouter.post(
  '/auth/pin/verify',
  otpVerifyExpressLimiter,
  pinVerifyRateLimiter,
  async (req: Request, res: Response) => {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    if (!req.vaultUser) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
      return;
    }
    try {
      const pin = typeof req.body?.pin === 'string' ? req.body.pin : '';
      const valid = await verifyVaultPinDurable(req.vaultUser, pin);
      if (!valid) {
        res.status(401).json({ error: 'INVALID_PIN', message: 'Incorrect Vault PIN.' });
        return;
      }
      await resetPinAttemptsForSessionDurable(req.vaultUser, req.pinRateLimitAttemptIds).catch(
        () => {},
      );
      setVaultPinVerifiedCookie(res, generatePinVerifiedToken(req.vaultUser), req);
      res.json({ success: true, pinEnabled: true, pinUnlocked: true });
    } catch (err: any) {
      await releasePinReservationAttempts(req.pinRateLimitAttemptIds).catch(() => {});
      console.error('[VaultAuth] Failed to verify Vault PIN:', err?.message || err);
      res.status(503).json({
        error: 'AUTH_UNAVAILABLE',
        message: 'Vault PIN verification temporarily unavailable. Please try again.',
      });
    }
  },
);

apiRouter.post(
  '/auth/pin/remove',
  otpVerifyExpressLimiter,
  pinVerifyRateLimiter,
  async (req: Request, res: Response) => {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    if (!req.vaultUser) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
      return;
    }
    try {
      const currentPin = typeof req.body?.currentPin === 'string' ? req.body.currentPin : '';
      const removed = await removeVaultPinDurable(req.vaultUser, currentPin);
      if (!removed) {
        res.status(401).json({ error: 'INVALID_PIN', message: 'Current Vault PIN is incorrect.' });
        return;
      }
      await resetPinAttemptsForSessionDurable(req.vaultUser, req.pinRateLimitAttemptIds).catch(
        () => {},
      );
      res.json({ success: true, pinEnabled: false, pinUnlocked: true });
    } catch (err: any) {
      await releasePinReservationAttempts(req.pinRateLimitAttemptIds).catch(() => {});
      console.error('[VaultAuth] Failed to remove Vault PIN:', err?.message || err);
      res.status(503).json({
        error: 'AUTH_UNAVAILABLE',
        message: 'Vault PIN service temporarily unavailable. Please try again.',
      });
    }
  },
);

/**
 * Dispatches a 6-digit login code to the user's Instagram DM if their handle is mapped.
 */
apiRouter.post('/auth/otp/request', otpRequestRateLimiter, async (req: Request, res: Response) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  if (typeof req.body?.username !== 'string' || req.body.username.length > 50) {
    res.status(400).json({
      error: 'INVALID_REQUEST',
      message: 'The username field must be a valid string.',
    });
    return;
  }

  try {
    const result = await requestOtpForUsername(
      req.body.username,
      (recipientId, text) => metaBotService.sendDirectMessage(recipientId, text),
      metaBotService.adminUserId,
    );

    const httpStatus = result.success
      ? 200
      : result.code === 'DELIVERY_FAILED'
        ? 502
        : result.code === 'OTP_CAPACITY_REACHED'
          ? 503
          : 200;
    res.status(httpStatus).json(result);
  } catch (err: any) {
    console.error('[Auth] Failed to process OTP request:', err?.message || err);
    res.status(503).json({
      error: 'AUTH_UNAVAILABLE',
      message: 'Authentication service temporarily unavailable. Please try again.',
    });
  }
});

/**
 * Returns aggregate saved-reel and creator counts for the vault header telemetry.
 */
apiRouter.get('/stats', async (req: Request, res: Response) => {
  try {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const senderId = req.vaultUser?.role === 'admin' ? undefined : req.vaultUser?.senderId;
    const stats = await Repository.getStats(senderId);
    res.json(stats);
  } catch (error: any) {
    console.error('[API] Error in GET /stats:', error);
    res.status(500).json({ error: 'Failed to load vault statistics.' });
  }
});

/**
 * Returns saved creators ordered by saved reel count descending, supporting optional search (`q`),
 * bounding (`limit`), and pinned active ID (`includeId`) to avoid shipping the entire creator directory.
 */
apiRouter.get('/creators', async (req: Request, res: Response) => {
  try {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const senderId = req.vaultUser?.role === 'admin' ? undefined : req.vaultUser?.senderId;
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : undefined;
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(100, Math.floor(rawLimit))
        : undefined;
    const includeId =
      typeof req.query.includeId === 'string' && req.query.includeId.trim()
        ? req.query.includeId.trim().slice(0, 128)
        : undefined;

    if (q !== undefined || limit !== undefined || includeId !== undefined) {
      const { creators, totalCount, matchCount } = await Repository.queryCreators({
        q,
        limit,
        includeId,
        instagramSenderId: senderId,
      });
      res.setHeader('X-Total-Count', String(totalCount));
      res.setHeader('X-Match-Count', String(matchCount));
      res.json(creators);
      return;
    }

    const creators = await Repository.getCreators(senderId);
    res.setHeader('X-Total-Count', String(creators.length));
    res.setHeader('X-Match-Count', String(creators.length));
    res.json(creators);
  } catch (error: any) {
    console.error('[API] Error in GET /creators:', error);
    res.status(500).json({ error: 'Failed to load creators.' });
  }
});

/**
 * Returns paginated saved reels filtered by creator, date range, watch status, and search query.
 */
apiRouter.get('/reels', async (req: Request, res: Response) => {
  try {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const senderId = req.vaultUser?.role === 'admin' ? undefined : req.vaultUser?.senderId;
    const rawMediaType =
      typeof req.query.mediaType === 'string' ? req.query.mediaType.trim().toLowerCase() : '';
    if (
      rawMediaType &&
      rawMediaType !== 'all' &&
      rawMediaType !== 'reel' &&
      rawMediaType !== 'post'
    ) {
      res.status(400).json({ error: 'Invalid mediaType filter' });
      return;
    }

    const rawSource =
      typeof req.query.source === 'string' ? req.query.source.trim().toLowerCase() : '';
    if (rawSource && rawSource !== 'all' && rawSource !== 'instagram' && rawSource !== 'bot') {
      res.status(400).json({ error: 'Invalid source filter' });
      return;
    }

    const parsedPage = Number(req.query.page);
    const parsedLimit = Number(req.query.limit);
    const safePage =
      Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.min(10000, Math.floor(parsedPage)) : 1;
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(100, Math.floor(parsedLimit))
        : 24;
    const safeSearch =
      typeof req.query.search === 'string' && req.query.search.trim()
        ? req.query.search.trim().slice(0, 200)
        : undefined;
    const safeCreatorId =
      typeof req.query.creatorId === 'string' && req.query.creatorId.trim()
        ? req.query.creatorId.trim().slice(0, 128)
        : undefined;

    if (req.query.startDate !== undefined && typeof req.query.startDate !== 'string') {
      res
        .status(400)
        .json({ error: 'INVALID_DATE_FORMAT', message: 'startDate must be a string timestamp.' });
      return;
    }
    if (req.query.endDate !== undefined && typeof req.query.endDate !== 'string') {
      res
        .status(400)
        .json({ error: 'INVALID_DATE_FORMAT', message: 'endDate must be a string timestamp.' });
      return;
    }

    const trimmedStartDate =
      typeof req.query.startDate === 'string' ? req.query.startDate.trim() : undefined;
    const trimmedEndDate =
      typeof req.query.endDate === 'string' ? req.query.endDate.trim() : undefined;

    if (
      trimmedStartDate &&
      (trimmedStartDate.length > 40 || !parseDurationOrDateInput(trimmedStartDate))
    ) {
      res.status(400).json({
        error: 'INVALID_DATE_FORMAT',
        message: 'startDate must be a valid date or timestamp.',
      });
      return;
    }
    if (
      trimmedEndDate &&
      (trimmedEndDate.length > 40 || !parseDurationOrDateInput(trimmedEndDate))
    ) {
      res.status(400).json({
        error: 'INVALID_DATE_FORMAT',
        message: 'endDate must be a valid date or timestamp.',
      });
      return;
    }

    const rawStartDate = trimmedStartDate || undefined;
    const rawEndDate = trimmedEndDate || undefined;

    const filters: ReelQueryFilters = {
      creatorId: safeCreatorId,
      instagramSenderId: senderId,
      datePreset: (req.query.datePreset as DateFilterPreset) || 'all',
      startDate: rawStartDate,
      endDate: rawEndDate,
      watchStatus: (req.query.watchStatus as WatchStatus | 'all') || 'all',
      mediaType: (rawMediaType as SavedMediaType | 'all') || 'all',
      source: (rawSource as SavedCollectionSource | 'all') || 'all',
      search: safeSearch,
      sortBy: (req.query.sortBy as any) || 'newest_saved',
      page: safePage,
      limit: safeLimit,
    };

    const result = await Repository.getReels(filters);
    res.json(result);
  } catch (error: any) {
    console.error('[API] Error in GET /reels:', error);
    res.status(500).json({ error: 'Failed to load saved reels.' });
  }
});

/**
 * Resolves live media kind and cover aspect ratio for an Instagram shortcode with disconnect cancellation
 * and bounded upstream concurrency.
 */
apiRouter.get(
  '/reels/:shortcode/meta',
  metaRateLimiter.middleware,
  async (req: Request, res: Response) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    try {
      const shortcode = String(req.params.shortcode || '');
      if (!isValidShortcode(shortcode)) {
        res.status(400).json({ error: 'Invalid shortcode format' });
        return;
      }

      const rawTypeHint =
        typeof req.query.type === 'string' ? req.query.type.trim().toLowerCase() : '';
      const preferredPath =
        rawTypeHint === 'p' || rawTypeHint === 'post'
          ? 'p'
          : rawTypeHint === 'reel'
            ? 'reel'
            : undefined;
      const rawRefresh = req.query.refresh;
      if (rawRefresh !== undefined && typeof rawRefresh !== 'string') {
        res.status(400).json({ error: 'Invalid refresh query parameter' });
        return;
      }
      const rawThumb = req.query.thumb;
      if (rawThumb !== undefined && typeof rawThumb !== 'string') {
        res.status(400).json({ error: 'Invalid thumb query parameter' });
        return;
      }
      const bypassCache = rawRefresh === '1';
      const requireThumbnail = rawThumb === '1';

      const meta = await resolveFeedMediaMetadata(
        shortcode,
        controller.signal,
        preferredPath,
        bypassCache,
        requireThumbnail,
      );
      if (controller.signal.aborted || res.writableEnded) {
        return;
      }
      const cacheControl =
        bypassCache || (requireThumbnail && !meta.thumbnailUrl)
          ? 'no-store'
          : feedMetaCacheControl(meta);
      res.setHeader('Cache-Control', cacheControl);
      res.json(meta);
    } catch (error: any) {
      if (controller.signal.aborted || res.writableEnded) {
        return;
      }
      if (error?.name === 'AbortError') {
        res.setHeader('Cache-Control', 'no-store');
        res.status(503).json({ error: 'Metadata lookup canceled, please retry' });
        return;
      }
      if (error?.code === 'RATE_LIMITED') {
        const retryAfterSec =
          typeof error?.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs)
            ? Math.max(1, Math.ceil(error.retryAfterMs / 1000))
            : 5;
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({ error: 'Too many metadata requests, please retry shortly' });
        return;
      }
      console.error('[API] Error in GET /reels/:shortcode/meta:', error);
      res.status(500).json({ error: 'Failed to resolve media metadata.' });
    }
  },
);

/**
 * Updates the watch status (`unwatched`, `watch_later`, `watched`) of a saved reel.
 */
apiRouter.patch('/reels/:id/status', async (req: Request, res: Response) => {
  try {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!id || !SAFE_REEL_ID_RE.test(id)) {
      res.status(400).json({ error: 'Invalid reel identifier' });
      return;
    }

    const status = req.body?.status;
    if (!['unwatched', 'watched', 'watch_later'].includes(status)) {
      res.status(400).json({ error: 'Invalid watch status' });
      return;
    }

    const senderId = req.vaultUser?.role === 'admin' ? undefined : req.vaultUser?.senderId;
    const updated = await Repository.updateWatchStatus(id, status as WatchStatus, senderId);
    if (!updated) {
      res.status(404).json({ error: 'Reel not found' });
      return;
    }

    res.json(updated);
  } catch (error: any) {
    console.error('[API] Error in PATCH /reels/:id/status:', error);
    res.status(500).json({ error: 'Failed to update watch status.' });
  }
});

const MAX_ENCRYPTED_NOTE_LENGTH = 24576;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function validateEncryptedNoteEnvelope(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ENCRYPTED_NOTE_LENGTH) {
    return {
      ok: false,
      message: 'encryptedNote must be null or a valid ciphertext envelope string (<= 24 KB).',
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, message: 'encryptedNote must be valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'encryptedNote envelope must be a JSON object.' };
  }

  if (parsed.v !== 1 || parsed.alg !== 'AES-GCM' || parsed.kdf !== 'PBKDF2-SHA256') {
    return {
      ok: false,
      message: 'Unsupported Zero-Knowledge encryption envelope version or algorithm.',
    };
  }

  const iter = Number(parsed.iter);
  if (!Number.isInteger(iter) || iter < 100_000 || iter > 1_000_000) {
    return { ok: false, message: 'Invalid PBKDF2 iteration count in encryptedNote.' };
  }

  const salt = typeof parsed.salt === 'string' ? parsed.salt : '';
  const iv = typeof parsed.iv === 'string' ? parsed.iv : '';
  const ct = typeof parsed.ct === 'string' ? parsed.ct : '';

  if (
    salt.length < 16 ||
    salt.length > 64 ||
    !BASE64_PATTERN.test(salt) ||
    iv.length < 12 ||
    iv.length > 48 ||
    !BASE64_PATTERN.test(iv) ||
    ct.length < 16 ||
    ct.length > 24_000 ||
    !BASE64_PATTERN.test(ct)
  ) {
    return { ok: false, message: 'Invalid base64 ciphertext fields in encryptedNote.' };
  }

  return {
    ok: true,
    value: JSON.stringify({
      v: 1,
      alg: 'AES-GCM',
      kdf: 'PBKDF2-SHA256',
      iter,
      salt,
      iv,
      ct,
    }),
  };
}

/**
 * Persists or clears a client-side Zero-Knowledge encrypted note envelope on a saved reel.
 * The server strictly validates the ciphertext envelope shape and never receives plaintext.
 */
apiRouter.put('/reels/:id/encrypted-note', async (req: Request, res: Response) => {
  try {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    if (!id || !SAFE_REEL_ID_RE.test(id)) {
      res.status(400).json({ error: 'Invalid reel identifier' });
      return;
    }

    const validation = validateEncryptedNoteEnvelope(req.body?.encryptedNote);
    if (!validation.ok) {
      res.status(400).json({ error: 'INVALID_ENCRYPTED_NOTE', message: validation.message });
      return;
    }

    const senderId = req.vaultUser?.role === 'admin' ? undefined : req.vaultUser?.senderId;
    const updated = await Repository.updateEncryptedNoteForReel(id, validation.value, senderId);
    if (!updated) {
      res.status(404).json({ error: 'Reel not found' });
      return;
    }

    res.json(updated);
  } catch (error: any) {
    console.error('[API] Error in PUT /reels/:id/encrypted-note:', error);
    res.status(500).json({ error: 'Failed to update encrypted note.' });
  }
});

/**
 * Imports an official Instagram `saved_posts.json` archive export into the authenticated user's vault
 * (or the unattributed admin vault for administrator sessions).
 */
apiRouter.post('/archive/import', async (req: Request, res: Response) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  const vaultUser = req.vaultUser;
  if (!vaultUser || (vaultUser.role !== 'admin' && !vaultUser.senderId)) {
    (req as any).releaseImportSlot?.();
    res.status(403).json({
      success: false,
      error: 'An authenticated vault session is required to import archive files.',
    });
    return;
  }
  const targetSenderId = vaultUser.role === 'admin' ? undefined : vaultUser.senderId;
  (req as any).markHandlerStarted?.();
  const executionSignal = (req as any).archiveExecutionSignal as AbortSignal | undefined;
  const sendExecutionTimeoutResponse = () => {
    if (!res.writableEnded) {
      if (!res.locals) (res as any).locals = {};
      res.locals.skipIdempotencyCache = true;
      res.status(504).json({
        success: false,
        error: 'Archive import timed out before completion. Please retry.',
      });
    }
  };
  if (executionSignal) {
    if (executionSignal.aborted) {
      sendExecutionTimeoutResponse();
      (req as any).clearArchiveExecutionTimer?.();
      (req as any).releaseImportSlot?.();
      return;
    }
    executionSignal.addEventListener('abort', sendExecutionTimeoutResponse, { once: true });
  }
  try {
    const rawData = req.body;
    if (!rawData) {
      res.status(400).json({ success: false, error: 'No data payload provided for import' });
      return;
    }

    const admissionDeletionGeneration =
      typeof (req as any).archiveAdmissionDeletionGeneration === 'number'
        ? (req as any).archiveAdmissionDeletionGeneration
        : undefined;
    const result = await ArchiveImportService.importArchive(
      rawData,
      targetSenderId,
      admissionDeletionGeneration,
      executionSignal,
    );
    if (res.writableEnded) {
      return;
    }
    if (result.status === 'too_large') {
      res.status(413).json({ success: false, ...result });
      return;
    }
    if (result.status === 'empty') {
      res.status(400).json({ success: false, ...result });
      return;
    }
    if (result.status === 'failed') {
      if (!res.locals) (res as any).locals = {};
      res.locals.skipIdempotencyCache = true;
      res.status(500).json({ success: false, ...result });
      return;
    }
    if (result.status === 'partial') {
      if (!res.locals) (res as any).locals = {};
      res.locals.skipIdempotencyCache = true;
    }

    res.status(200).json({ success: true, ...result });
  } catch (error: any) {
    if (error instanceof ArchiveImportTimeoutError) {
      sendExecutionTimeoutResponse();
      return;
    }
    if (error instanceof SenderDeletionBarrierError) {
      if (!res.locals) (res as any).locals = {};
      res.locals.skipIdempotencyCache = true;
      if (!res.writableEnded) {
        res.status(409).json({
          success: false,
          error:
            'Account data deletion is currently in progress. Please try importing again shortly.',
        });
      }
      return;
    }
    console.error('[ArchiveImport] Unexpected error in /archive/import endpoint:', error);
    if (!res.writableEnded) {
      res.status(500).json({
        success: false,
        error: 'An unexpected internal error occurred during archive import.',
      });
    }
  } finally {
    if (executionSignal) {
      executionSignal.removeEventListener('abort', sendExecutionTimeoutResponse);
    }
    (req as any).clearArchiveExecutionTimer?.();
    (req as any).releaseImportSlot?.();
  }
});

/**
 * Returns the active timezone for the authenticated vault user (or system default).
 */
apiRouter.get('/user/timezone', async (req: Request, res: Response) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  const preferenceKey =
    req.vaultUser?.senderId || (req.vaultUser?.role === 'admin' ? 'admin' : null);
  const timezone = preferenceKey
    ? await Repository.getSenderTimezone(preferenceKey)
    : process.env.APP_TIMEZONE || process.env.TZ || 'UTC';
  res.json({
    timezone,
    summary: getTimeZoneSummary(timezone),
  });
});

/**
 * Updates the active timezone for the authenticated vault user.
 */
apiRouter.patch('/user/timezone', async (req: Request, res: Response, next: NextFunction) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  const preferenceKey =
    req.vaultUser?.senderId || (req.vaultUser?.role === 'admin' ? 'admin' : null);
  const rawTz = typeof req.body?.timezone === 'string' ? req.body.timezone.trim() : '';

  if (!rawTz) {
    res.status(400).json({ error: 'INVALID_REQUEST', message: 'Timezone string is required.' });
    return;
  }

  const resolved = resolveTimeZone(rawTz);
  if (!resolved) {
    res
      .status(400)
      .json({ error: 'INVALID_TIMEZONE', message: `Unrecognized timezone "${rawTz}".` });
    return;
  }

  if (!preferenceKey) {
    res.status(400).json({
      error: 'SENDER_ID_REQUIRED',
      message: 'No sender ID or admin session associated with this request.',
    });
    return;
  }

  try {
    await Repository.setSenderTimezone(preferenceKey, resolved);
  } catch (error) {
    if (error instanceof SenderDeletionBarrierError) {
      if (!res.locals) (res as any).locals = {};
      res.locals.skipIdempotencyCache = true;
      res.status(409).json({ error: 'DELETION_IN_PROGRESS', message: error.message });
      return;
    }
    next(error);
    return;
  }

  res.json({
    success: true,
    timezone: resolved,
    summary: getTimeZoneSummary(resolved),
  });
});

function authorizeStagingTestRequest(req: Request, res: Response): string | null {
  if (!isStagingEnvironment()) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Endpoint not available.' });
    return null;
  }
  const authorizedSender = getAuthorizedStagingTestSenderId();
  if (!authorizedSender || !isAuthorizedStagingTestSender(authorizedSender)) {
    res.status(403).json({
      error: 'STAGING_SENDER_NOT_CONFIGURED',
      message: 'STAGING_TEST_SENDER_ID must be configured for staging test isolation.',
    });
    return null;
  }
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!serviceKey || !bearerToken) {
    res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authorization required.' });
    return null;
  }
  const a = Buffer.from(bearerToken, 'utf8');
  const b = Buffer.from(serviceKey, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'Invalid authorization credential.' });
    return null;
  }
  return authorizedSender;
}

const stagingTestRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => getClientIp(req),
  validate: false,
  handler: (_req, res) => {
    res.status(429).json({
      error: 'TOO_MANY_REQUESTS',
      message: 'Too many staging test requests. Please retry shortly.',
    });
  },
});

apiRouter.get(
  '/staging/test-reminders',
  stagingTestRateLimiter,
  async (req: Request, res: Response) => {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const senderId = authorizeStagingTestRequest(req, res);
    if (!senderId) return;
    try {
      const items = await Repository.listStagingTestReelsForSender(senderId);
      res.json({ senderIdTail: `***${senderId.slice(-4)}`, count: items.length, items });
    } catch (err: any) {
      res.status(500).json({ error: 'STAGING_LIST_FAILED', message: err?.message || String(err) });
    }
  },
);

apiRouter.post(
  '/staging/test-reminders',
  stagingTestRateLimiter,
  async (req: Request, res: Response) => {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const senderId = authorizeStagingTestRequest(req, res);
    if (!senderId) return;
    try {
      const action = typeof req.body?.action === 'string' ? req.body.action : 'schedule';
      const MAX_TEST_DELAY_SECONDS = 30 * 24 * 60 * 60;
      if (action === 'reschedule') {
        const id = String(req.body?.id || '').trim();
        const delaySeconds = Number(req.body?.delaySeconds);
        if (
          !id ||
          !SAFE_REEL_ID_RE.test(id) ||
          !Number.isFinite(delaySeconds) ||
          delaySeconds <= 0 ||
          delaySeconds > MAX_TEST_DELAY_SECONDS
        ) {
          res.status(400).json({
            error: 'INVALID_REQUEST',
            message: 'Valid id and bounded positive delaySeconds required.',
          });
          return;
        }
        const nextReminderAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
        const updated = await Repository.updateReminderSchedule(
          id,
          nextReminderAt,
          Math.round(delaySeconds),
        );
        res.json({ updated, id, nextReminderAt });
        return;
      }
      if (action === 'cancel') {
        const id = String(req.body?.id || '').trim();
        if (!id || !SAFE_REEL_ID_RE.test(id)) {
          res.status(400).json({ error: 'INVALID_REQUEST', message: 'Valid id required.' });
          return;
        }
        const cancelled = await Repository.cancelRecentAdditionForSender(senderId, {
          targetReelId: id,
        });
        res.json({ cancelled: Boolean(cancelled), action: cancelled?.action ?? null });
        return;
      }
      if (action === 'watched') {
        const id = String(req.body?.id || '').trim();
        if (!id || !SAFE_REEL_ID_RE.test(id)) {
          res.status(400).json({ error: 'INVALID_REQUEST', message: 'Valid id required.' });
          return;
        }
        const updated = await Repository.updateWatchStatus(id, 'watched', senderId);
        res.json({ updated: Boolean(updated), id });
        return;
      }

      const rawShortcode = typeof req.body?.shortcode === 'string' ? req.body.shortcode.trim() : '';
      const shortcode = rawShortcode || `STGTEST_${Date.now()}`;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(shortcode)) {
        res.status(400).json({ error: 'INVALID_REQUEST', message: 'Invalid shortcode format.' });
        return;
      }
      const delaySeconds =
        req.body?.delaySeconds !== undefined ? Number(req.body.delaySeconds) : null;
      const awaitingChoiceSeconds =
        req.body?.awaitingChoiceSeconds !== undefined
          ? Number(req.body.awaitingChoiceSeconds)
          : null;
      const validDelay =
        delaySeconds !== null &&
        Number.isFinite(delaySeconds) &&
        delaySeconds > 0 &&
        delaySeconds <= MAX_TEST_DELAY_SECONDS;
      const validAwait =
        awaitingChoiceSeconds !== null &&
        Number.isFinite(awaitingChoiceSeconds) &&
        awaitingChoiceSeconds > 0 &&
        awaitingChoiceSeconds <= MAX_TEST_DELAY_SECONDS;
      if (!validDelay && !validAwait) {
        res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'Provide bounded positive delaySeconds or awaitingChoiceSeconds.',
        });
        return;
      }

      const creator = await Repository.upsertCreator({
        instagram_user_id: 'creator_staging_test',
        username: 'staging_test',
        display_name: 'Staging Test',
      });
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const nextReminderAt = validDelay ? new Date(now + delaySeconds! * 1000).toISOString() : null;
      const awaitingUntil = validAwait
        ? new Date(now + awaitingChoiceSeconds! * 1000).toISOString()
        : null;

      const saved = await Repository.upsertSavedReel({
        instagram_media_id: `stg_test_${senderId}_${shortcode}`,
        shortcode,
        reel_url: `https://www.instagram.com/reel/${shortcode}/`,
        media_type: 'reel',
        creator_id: creator.id,
        caption: 'Staging Scheduler Isolation Verification',
        taken_at: nowIso,
        first_detected_at: nowIso,
        save_order_rank: 1,
        watch_status: 'watch_later',
        reminder_interval_seconds: validDelay ? Math.round(delaySeconds!) : 36000,
        next_reminder_at: nextReminderAt,
        awaiting_reminder_choice_until: awaitingUntil,
        is_saved_on_instagram: false,
        instagram_sender_id: senderId,
        is_staging_test: true,
      });
      res.status(201).json({
        id: saved?.id ?? null,
        shortcode: saved?.shortcode ?? shortcode,
        nextReminderAt: saved?.next_reminder_at ?? nextReminderAt,
        awaitingReminderChoiceUntil: saved?.awaiting_reminder_choice_until ?? awaitingUntil,
        isStagingTest: saved?.is_staging_test ?? true,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'STAGING_TEST_FAILED', message: err?.message || String(err) });
    }
  },
);

apiRouter.delete(
  '/staging/test-reminders',
  stagingTestRateLimiter,
  async (req: Request, res: Response) => {
    setResponseHeader(res, 'Cache-Control', 'no-store');
    const senderId = authorizeStagingTestRequest(req, res);
    if (!senderId) return;
    try {
      const deletedCount = await Repository.deleteStagingTestReelsForSender(senderId);
      res.json({ deletedCount });
    } catch (err: any) {
      res
        .status(500)
        .json({ error: 'STAGING_CLEANUP_FAILED', message: err?.message || String(err) });
    }
  },
);

/**
 * Catch-all 404 handler for unrecognized /api routes.
 * Prevents unknown API calls from falling through to the single-page application index.html shell.
 */
apiRouter.all('*', (req: Request, res: Response) => {
  setResponseHeader(res, 'Cache-Control', 'no-store');
  res.status(404).json({
    error: 'NOT_FOUND',
    message: `API endpoint ${req.method} ${req.path} not found.`,
  });
});
