import express from 'express';
import { rateLimit } from 'express-rate-limit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { apiRouter } from './api/router.ts';
import { ArchiveImportTimeoutError, Repository } from './db/repository.ts';
import { ReminderWorker } from './services/reminderWorker.ts';
import {
  vaultAuthMiddleware,
  resolveConfiguredVaultSecret,
  isHostedOrProductionEnvironment,
  consumeMagicTokenDurable,
  setVaultSessionCookie,
  isVaultPinSatisfiedForRequest,
} from './services/vaultAuthService.ts';
import { CalendarExportService } from './services/calendarExportService.ts';
import {
  renderCalendarErrorPage,
  renderCalendarExportPage,
} from './services/calendarExportPage.ts';
import {
  createRateLimiter,
  getClientIp,
  securityHeadersMiddleware,
} from './middleware/security.ts';

// Server runtime defaults to UTC standard; user-specific timezones are dynamically resolved per session
if (!process.env.TZ) {
  process.env.TZ = process.env.APP_TIMEZONE || 'UTC';
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface CreateAppOptions {
  /** Optional hook invoked after archive auth/guard succeeds and before JSON parsing (for tests). */
  onArchiveImportPreParse?: (req: express.Request) => void;
  /** Optional execution deadline in milliseconds for archive imports (defaults to 120000ms). */
  archiveImportExecutionTimeoutMs?: number;
  /** Whether to serve ./public static files and SPA fallback from Express (set false on Cloudflare Workers). */
  serveStatic?: boolean;
  /** Whether to start periodic in-memory sweep intervals (set false in serverless isolates). */
  enableCleanupIntervals?: boolean;
}

/**
 * Keeps the unauthenticated local-development vault fallback reachable only from this machine.
 * Hosted deployments must listen on all interfaces for the platform's reverse proxy.
 */
export function resolveListenHost(): string {
  return isHostedOrProductionEnvironment() ? '0.0.0.0' : '127.0.0.1';
}

/**
 * Builds the configured Express application without binding a port or starting background workers.
 */
export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');

  // Reverse proxy trust: configurable via TRUST_PROXY env var (e.g. '1', 'loopback', 'true', or 'false' for direct exposure)
  const trustProxyEnv = process.env.TRUST_PROXY?.trim().toLowerCase();
  if (trustProxyEnv === 'false' || trustProxyEnv === '0') {
    app.set('trust proxy', false);
  } else if (trustProxyEnv === 'true' || trustProxyEnv === '1' || !trustProxyEnv) {
    // Default to 1 hop (standard for Render / Cloudflare single reverse proxy)
    app.set('trust proxy', 1);
  } else {
    app.set('trust proxy', process.env.TRUST_PROXY!.trim());
  }

  // Global defense-in-depth security headers (CSP, nosniff, X-Frame-Options, HSTS over HTTPS)
  app.use(securityHeadersMiddleware);

  // Webhook flood guard (generous for Meta bursts, protective against unauthenticated DoS)
  const webhookRateLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 300,
    maxTrackedKeys: 2000,
    errorCode: 'WEBHOOK_RATE_LIMITED',
    message: 'Too many webhook requests.',
  });

  // Separated upload admission (global + per-principal) and fair FIFO execution scheduling
  let activeUploads = 0;
  let activeExecutions = 0;
  const MAX_CONCURRENT_UPLOADS = 3;
  const MAX_CONCURRENT_EXECUTIONS = 1;
  const MAX_QUEUED_IMPORTS = 2;
  const MAX_TRACKED_IMPORT_KEYS = 1000;
  const ARCHIVE_IMPORT_EXECUTION_TIMEOUT_MS = Math.max(
    50,
    options.archiveImportExecutionTimeoutMs ?? 120_000,
  );
  const importRateLimitWindowMs = 60 * 1000;
  const importPrincipalRequests = new Map<string, { count: number; resetAt: number }>();
  const activePrincipals = new Set<string>();
  const executionQueue: Array<{ grant: () => void }> = [];

  function pruneExpiredImportKeys(now: number): void {
    for (const [k, v] of importPrincipalRequests.entries()) {
      if (v.resetAt <= now) importPrincipalRequests.delete(k);
    }
  }

  let lastImportPruneAt = 0;

  if (options.enableCleanupIntervals !== false) {
    // Periodic unref'd sweep to clean up expired rate-limit records without per-request overhead
    const importCleanupInterval = setInterval(() => {
      pruneExpiredImportKeys(Date.now());
    }, importRateLimitWindowMs);
    importCleanupInterval.unref();
  }

  function drainExecutionQueue(): void {
    while (activeExecutions < MAX_CONCURRENT_EXECUTIONS && executionQueue.length > 0) {
      const nextWaiter = executionQueue.shift();
      if (nextWaiter) {
        nextWaiter.grant();
      }
    }
  }

  function archiveUploadAdmissionGuard(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) {
    const rateLimitKey =
      req.vaultUser?.role === 'admin'
        ? 'admin'
        : req.vaultUser?.senderId
          ? `user:${req.vaultUser.senderId}`
          : `ip:${getClientIp(req)}`;
    const now = Date.now();
    if (now - lastImportPruneAt >= importRateLimitWindowMs) {
      lastImportPruneAt = now;
      pruneExpiredImportKeys(now);
    }

    const keyRecord = importPrincipalRequests.get(rateLimitKey);
    if (keyRecord && keyRecord.resetAt > now) {
      if (keyRecord.count >= 5) {
        const retryAfterSec = Math.max(1, Math.ceil((keyRecord.resetAt - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({
          success: false,
          error: 'Too many import requests. Please wait a minute before retrying.',
        });
        return;
      }
      keyRecord.count++;
    } else {
      if (keyRecord) {
        importPrincipalRequests.delete(rateLimitKey);
      }
      if (importPrincipalRequests.size >= MAX_TRACKED_IMPORT_KEYS) {
        pruneExpiredImportKeys(now);
      }
      if (importPrincipalRequests.size >= MAX_TRACKED_IMPORT_KEYS) {
        const oldestKey = importPrincipalRequests.keys().next().value;
        if (oldestKey !== undefined) {
          importPrincipalRequests.delete(oldestKey);
        }
      }
      importPrincipalRequests.set(rateLimitKey, {
        count: 1,
        resetAt: now + importRateLimitWindowMs,
      });
    }

    if (activePrincipals.has(rateLimitKey)) {
      res.setHeader('Retry-After', '5');
      res.status(429).json({
        success: false,
        error:
          'An archive import is already in progress for your vault. Please wait for it to finish.',
      });
      return;
    }

    if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
      res.setHeader('Retry-After', '5');
      res.status(429).json({
        success: false,
        error: 'Too many archive uploads are currently in progress. Please retry in a few seconds.',
      });
      return;
    }

    activePrincipals.add(rateLimitKey);
    activeUploads++;
    // Capture sender deletion generation at upload admission (before body upload or execution queueing)
    if (req.vaultUser?.role === 'user' && req.vaultUser.senderId) {
      (req as any).archiveAdmissionDeletionGeneration = Repository.getSenderDeletionGeneration(
        req.vaultUser.senderId,
      );
    }
    let uploadReleased = false;
    let principalReleased = false;
    let executionHeld = false;
    let handlerStarted = false;
    let executionTimer: ReturnType<typeof setTimeout> | null = null;

    const clearExecutionTimer = () => {
      if (executionTimer) {
        clearTimeout(executionTimer);
        executionTimer = null;
      }
    };

    const releaseUploadSlot = () => {
      if (!uploadReleased) {
        uploadReleased = true;
        activeUploads = Math.max(0, activeUploads - 1);
      }
    };

    const releasePrincipalSlot = () => {
      if (!principalReleased) {
        principalReleased = true;
        activePrincipals.delete(rateLimitKey);
      }
    };

    const releaseExecutionAndPrincipal = () => {
      clearExecutionTimer();
      releaseUploadSlot();
      if (executionHeld) {
        executionHeld = false;
        activeExecutions = Math.max(0, activeExecutions - 1);
        drainExecutionQueue();
      }
      releasePrincipalSlot();
    };

    (req as any)._archiveSlotControl = {
      releaseUploadSlot,
      releasePrincipalSlot,
      acquireExecutionSlot: () => {
        executionHeld = true;
        activeExecutions++;
        const executionAbortController = new AbortController();
        executionTimer = setTimeout(() => {
          executionAbortController.abort(new ArchiveImportTimeoutError());
        }, ARCHIVE_IMPORT_EXECUTION_TIMEOUT_MS);
        executionTimer.unref?.();
        (req as any).archiveExecutionSignal = executionAbortController.signal;
        (req as any).clearArchiveExecutionTimer = clearExecutionTimer;
      },
      isHandlerStarted: () => handlerStarted,
    };

    (req as any).markHandlerStarted = () => {
      handlerStarted = true;
    };
    (req as any).releaseImportSlot = releaseExecutionAndPrincipal;

    // Release slots when response finishes or if connection aborts BEFORE the import handler starts.
    // Once handlerStarted is true, only router.ts's finally block releases the execution slot so
    // client disconnects cannot free an actively running import's slot prematurely.
    res.on('finish', () => {
      if (!handlerStarted) {
        releaseExecutionAndPrincipal();
      }
    });
    res.on('close', () => {
      if (!handlerStarted) {
        releaseExecutionAndPrincipal();
      }
    });

    next();
  }

  function archiveExecutionScheduler(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) {
    const slotControl = (req as any)._archiveSlotControl;
    // Upload + JSON parse is complete; free the upload admission slot immediately for other vaults
    slotControl?.releaseUploadSlot?.();

    if (activeExecutions < MAX_CONCURRENT_EXECUTIONS) {
      slotControl?.acquireExecutionSlot?.();
      next();
      return;
    }

    if (executionQueue.length >= MAX_QUEUED_IMPORTS) {
      (req as any).releaseImportSlot?.();
      res.setHeader('Retry-After', '5');
      res.status(429).json({
        success: false,
        error: 'The archive import queue is currently full. Please retry in a few seconds.',
      });
      return;
    }

    let settled = false;
    const waiter = {
      grant: () => {
        if (settled) return;
        settled = true;
        if (res.destroyed || res.writableEnded) {
          (req as any).releaseImportSlot?.();
          return;
        }
        slotControl?.acquireExecutionSlot?.();
        next();
      },
    };
    executionQueue.push(waiter);

    res.on('close', () => {
      if (settled) return;
      settled = true;
      const idx = executionQueue.indexOf(waiter);
      if (idx !== -1) {
        executionQueue.splice(idx, 1);
      }
      (req as any).releaseImportSlot?.();
    });
  }

  function requireArchiveJsonContentType(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) {
    const contentType = req.headers['content-type'];
    if (!contentType || !req.is('application/json')) {
      res.status(415).json({
        success: false,
        error: 'Unsupported Media Type. Archive imports require Content-Type: application/json.',
      });
      return;
    }
    next();
  }

  // Exact POST mount: authenticate vault user BEFORE media-type check, upload admission, 50MB parser, and fair execution scheduling.
  // Exact method+path binding prevents prefix-stripped subpath bypasses (e.g. /api/archive/import/health).
  const archivePreParseHandlers: express.RequestHandler[] = [
    vaultAuthMiddleware,
    async (req, res, next) => {
      try {
        if (req.vaultUser && !(await isVaultPinSatisfiedForRequest(req))) {
          res.status(403).json({
            success: false,
            error: 'VAULT_PIN_REQUIRED',
            code: 'VAULT_PIN_REQUIRED',
            message: 'Enter your Vault PIN to unlock your saved items.',
          });
          return;
        }
        next();
      } catch (err) {
        next(err);
      }
    },
    requireArchiveJsonContentType,
    archiveUploadAdmissionGuard,
  ];
  if (options.onArchiveImportPreParse) {
    const hook = options.onArchiveImportPreParse;
    archivePreParseHandlers.push((req, _res, next) => {
      hook(req);
      next();
    });
  }
  archivePreParseHandlers.push(express.json({ limit: '50mb' }), archiveExecutionScheduler);
  app.post('/api/archive/import', ...archivePreParseHandlers);

  // Route-specific parser for Meta webhooks with flood guard and raw body retention for HMAC verification (1MB)
  app.use(
    ['/api/instagram/webhook', '/webhook'],
    webhookRateLimiter.middleware,
    express.json({
      limit: '1mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );

  // Default bounded JSON parser for general endpoints (1MB)
  app.use(express.json({ limit: '1mb' }));

  // Burn-on-read ephemeral magic link exchange -> HttpOnly session cookie + clean redirect
  const magicUnlockLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    handler: (_req, res) => {
      res.status(429).send('Too many unlock attempts. Please wait a few minutes and try again.');
    },
  });
  const renderUnlockHtml = (tokenValue: string) => {
    const escapedToken = tokenValue
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="robots" content="noindex,nofollow">
  <title>Reeler | Unlock Private Vault</title>
  <style>
    body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 20px; background: #010102; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, sans-serif; }
    .card { width: 100%; max-width: 380px; background: #0d0e12; border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 24px; text-align: center; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 19px; font-weight: 700; }
    p { margin: 0 0 18px; font-size: 13.5px; line-height: 1.5; color: #94a3b8; }
    button { width: 100%; padding: 12px 16px; border: 0; border-radius: 10px; background: #5e6ad2; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:active { transform: scale(0.98); }
    .tip { margin-top: 14px; margin-bottom: 0; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Open Your Reeler Vault</h1>
    <p>Tap below to unlock your saved Reels &amp; Posts. Your link stays valid until you tap Open.</p>
    <form method="POST" action="/vault/unlock">
      <input type="hidden" name="token" value="${escapedToken}">
      <button type="submit">Open My Vault</button>
    </form>
    <p class="tip">Opening in Chrome or Safari? Tap &ldquo;Open in Browser&rdquo; first, then tap Open My Vault.</p>
  </main>
</body>
</html>`;
  };

  app.get('/vault/unlock', magicUnlockLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const rawToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    if (!rawToken) {
      res
        .status(400)
        .send(
          'Missing magic link token. Message "vault" to @er_reel_er on Instagram for a fresh link.',
        );
      return;
    }
    res.status(200).type('html').send(renderUnlockHtml(rawToken));
  });

  app.post(
    '/vault/unlock',
    magicUnlockLimiter,
    express.urlencoded({ extended: false }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      if (!rawToken) {
        res
          .status(400)
          .send(
            'Missing magic link token. Message "vault" to @er_reel_er on Instagram for a fresh link.',
          );
        return;
      }
      try {
        const result = await consumeMagicTokenDurable(rawToken);
        if (!result.valid || !result.vaultKey) {
          res
            .status(401)
            .send(
              'This magic link has expired or has already been used. Message "vault" to @er_reel_er on Instagram for a fresh link.',
            );
          return;
        }
        setVaultSessionCookie(res, result.vaultKey, req);
        res.redirect(302, '/?magic=1');
      } catch (err: any) {
        console.error('[VaultAuth] Magic link exchange failed:', err?.message || err);
        res.status(503).send('Authentication service temporarily unavailable. Please try again.');
      }
    },
  );

  // API Routes
  app.use('/api', apiRouter);

  const calendarExportLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
  });

  const applyCalendarSecurityHeaders = (res: express.Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  };

  app.get('/calendar/reminder/:token.ics', calendarExportLimiter, async (req, res) => {
    applyCalendarSecurityHeaders(res);
    const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
    try {
      const resolved = await CalendarExportService.resolveExport(rawToken);
      if (!resolved.ok) {
        const status = resolved.reason === 'expired' || resolved.reason === 'revoked' ? 410 : 404;
        res.status(status).type('text/plain').send('Calendar reminder export is unavailable.');
        return;
      }
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="reeler-reminder.ics"');
      res.status(200).send(resolved.icsPayload);
    } catch (err: any) {
      console.error('[CalendarExport] ICS generation failed:', err?.message || err);
      res.status(503).type('text/plain').send('Calendar export temporarily unavailable.');
    }
  });

  app.get('/calendar/reminder/:token', calendarExportLimiter, async (req, res) => {
    applyCalendarSecurityHeaders(res);
    const rawToken = typeof req.params.token === 'string' ? req.params.token.trim() : '';
    try {
      const resolved = await CalendarExportService.resolveExport(rawToken);
      if (!resolved.ok) {
        const status = resolved.reason === 'expired' || resolved.reason === 'revoked' ? 410 : 404;
        res.status(status).type('html').send(renderCalendarErrorPage(resolved.reason));
        return;
      }
      res.status(200).type('html').send(renderCalendarExportPage(resolved, rawToken));
    } catch (err: any) {
      console.error('[CalendarExport] Page render failed:', err?.message || err);
      res.status(503).type('text/plain').send('Calendar export temporarily unavailable.');
    }
  });

  // Support root /webhook alias for Meta Instagram webhook callback
  app.use('/webhook', (req, res, next) => {
    req.url = '/instagram/webhook' + (req.url === '/' ? '' : req.url);
    apiRouter(req, res, next);
  });

  if (options.serveStatic !== false) {
    const staticPageLimiter = rateLimit({
      windowMs: 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
    });

    // Static Frontend files
    const publicDir = path.join(__dirname, '../public');
    app.use(express.static(publicDir));

    // Explicit compliance pages for Meta App Review and platform policies
    app.get(['/privacy', '/privacy.html'], staticPageLimiter, (_req, res) => {
      res.sendFile(path.join(publicDir, 'privacy.html'));
    });
    app.get(['/terms', '/terms.html'], staticPageLimiter, (_req, res) => {
      res.sendFile(path.join(publicDir, 'terms.html'));
    });
    app.get(['/data-deletion', '/data-deletion.html'], staticPageLimiter, (_req, res) => {
      res.sendFile(path.join(publicDir, 'data-deletion.html'));
    });

    // Avoid falling through to the 19 KB HTML SPA shell on browser favicon probes
    app.get('/favicon.ico', (_req, res) => {
      res.status(204).end();
    });

    // Fallback to index.html for SPA-style routing
    app.get('*', staticPageLimiter, (_req, res) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  }

  // Sanitized JSON error handler for malformed payloads, oversize bodies, and unexpected errors
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err?.type === 'request.aborted') {
      if (!res.destroyed && !res.writableEnded) {
        res.status(400).json({
          error: 'REQUEST_ABORTED',
          message: 'Request was aborted before body completed.',
        });
      }
      return;
    }
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      res.status(413).json({
        error: 'PAYLOAD_TOO_LARGE',
        message: 'Request payload exceeds the maximum allowed size.',
      });
      return;
    }
    if (
      err?.type === 'entity.parse.failed' ||
      (err instanceof SyntaxError && (err as any).status === 400)
    ) {
      res.status(400).json({ error: 'INVALID_JSON', message: 'Request body must be valid JSON.' });
      return;
    }
    console.error('[Server] Unhandled request error:', err);
    res
      .status(500)
      .json({ error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' });
  });

  return app;
}

const isDirectExecution = Boolean(process.argv[1] && path.resolve(process.argv[1]) === __filename);
if (isDirectExecution) {
  const config = loadConfig({ requireProductionDependencies: true });
  if (process.env.SUPABASE_URL?.trim() && !process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    console.error(
      '[Startup] FATAL: SUPABASE_URL is set without SUPABASE_SERVICE_ROLE_KEY. ' +
        'Migration 015 revokes anon/authenticated access on creators and saved_reels; SUPABASE_SERVICE_ROLE_KEY is required.',
    );
    process.exit(1);
  }
  if (isHostedOrProductionEnvironment() && !resolveConfiguredVaultSecret()) {
    console.error(
      '[Startup] FATAL: Production and hosted environments require a non-blank VAULT_SECRET or SUPABASE_SERVICE_ROLE_KEY to sign vault tokens.',
    );
    process.exit(1);
  }
  const reminderWorker = new ReminderWorker();
  const app = createApp();

  const PORT = config.server.port;
  const server = app.listen(PORT, resolveListenHost(), () => {
    console.log('================================================================');
    console.log(`Reeler (Instagram Saved Reels Tracker) running on http://localhost:${PORT}`);
    console.log('================================================================');
    console.log(
      `- Database:    ${config.supabase.isConfigured ? 'Supabase (' + config.supabase.url + ')' : 'In-Memory (Development/Demo Mode)'}`,
    );
    console.log(`- Reminders:   Default interval: ${config.reminders.defaultIntervalHours} hours`);
    console.log('================================================================\n');

    reminderWorker.start();
  });

  // Slowloris and idle-connection hardening
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
}
