import { createServer } from 'node:http';
import { httpServerHandler } from 'cloudflare:node';
import { type DurableObjectNamespace } from 'cloudflare:workers';
import { loadConfig, isAuthorizedStagingTestSender, isStagingEnvironment } from './config.ts';
import { createApp } from './server.ts';
import { MetaInstagramBotService } from './services/metaInstagramBotService.ts';
import { ReminderWorker } from './services/reminderWorker.ts';
import { UserReminderSchedulerDO } from './durableObjects/userReminderScheduler.ts';
import { createSchedulerCorrelationId, logSchedulerEvent } from './utils/schedulerTelemetry.ts';
import {
  runWithReminderSchedulerSync,
  runWithWorkerWaitUntil,
  syncWorkerEnvToProcess,
  type ReminderScheduleSyncFn,
} from './utils/workerContext.ts';

export { UserReminderSchedulerDO };

interface WorkerAssetsBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface WorkerScheduledController {
  scheduledTime?: number;
  cron?: string;
}

export interface ReelerWorkerEnv extends Record<string, unknown> {
  ASSETS: WorkerAssetsBinding;
  REMINDER_SCHEDULER?: DurableObjectNamespace<UserReminderSchedulerDO>;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

interface WorkerExportedHandler {
  fetch(request: Request, env: ReelerWorkerEnv, ctx: WorkerExecutionContext): Promise<Response>;
}

let cachedNodeHandler: WorkerExportedHandler | null = null;
let cachedMetaBot: MetaInstagramBotService | null = null;
let cachedReminderWorker: ReminderWorker | null = null;

function getNodeHandler(): WorkerExportedHandler {
  if (!cachedNodeHandler) {
    const app = createApp({
      serveStatic: false,
      enableCleanupIntervals: false,
    });
    const server = createServer(app);
    cachedNodeHandler = httpServerHandler<ReelerWorkerEnv, WorkerExecutionContext>(server);
  }
  return cachedNodeHandler;
}

function getCronServices(): { metaBot: MetaInstagramBotService; reminderWorker: ReminderWorker } {
  if (!cachedMetaBot) {
    cachedMetaBot = new MetaInstagramBotService();
  }
  if (!cachedReminderWorker) {
    cachedReminderWorker = new ReminderWorker();
  }
  return { metaBot: cachedMetaBot, reminderWorker: cachedReminderWorker };
}

function isDynamicBackendPath(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/webhook' ||
    pathname.startsWith('/webhook/') ||
    pathname === '/vault/unlock' ||
    pathname === '/calendar' ||
    pathname.startsWith('/calendar/')
  );
}

function createSafeWaitUntil(ctx: WorkerExecutionContext): (promise: Promise<unknown>) => void {
  return (promise: Promise<unknown>) => {
    ctx.waitUntil(
      Promise.resolve(promise).catch((err: unknown) => {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'cloudflare_worker',
            event: 'wait_until_unhandled_rejection',
            errorMessage: err instanceof Error ? err.message : String(err),
          }),
        );
      }),
    );
  };
}

function createWorkerSchedulerSync(env: ReelerWorkerEnv): ReminderScheduleSyncFn {
  return async (event) => {
    if (!env.REMINDER_SCHEDULER || !event.senderId) return;
    if (isStagingEnvironment() && !isAuthorizedStagingTestSender(event.senderId)) {
      return;
    }
    const stub = env.REMINDER_SCHEDULER.getByName(event.senderId);
    await stub.syncSchedule(event);
  };
}

export default {
  async fetch(
    request: Request,
    env: ReelerWorkerEnv,
    ctx: WorkerExecutionContext,
  ): Promise<Response> {
    try {
      syncWorkerEnvToProcess(env);
      const url = new URL(request.url);
      const safeWaitUntil = createSafeWaitUntil(ctx);
      const schedulerSync = createWorkerSchedulerSync(env);

      if (isDynamicBackendPath(url.pathname)) {
        const handler = getNodeHandler();
        return await runWithWorkerWaitUntil(safeWaitUntil, () =>
          runWithReminderSchedulerSync(schedulerSync, () => handler.fetch(request, env, ctx)),
        );
      }

      if (url.pathname === '/favicon.ico') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response('Method Not Allowed', {
            status: 405,
            headers: { Allow: 'GET, HEAD' },
          });
        }
        return new Response(null, { status: 204 });
      }

      // Only allow GET/HEAD for static assets, compliance pages, and SPA fallback
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
          status: 405,
          headers: { Allow: 'GET, HEAD', 'Content-Type': 'application/json' },
        });
      }

      // Serve static assets & clean compliance page aliases from Workers Static Assets CDN
      if (
        url.pathname === '/privacy' ||
        url.pathname === '/terms' ||
        url.pathname === '/data-deletion'
      ) {
        const assetUrl = new URL(`${url.pathname}.html`, url.origin);
        return await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
      }

      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404 && !url.pathname.includes('.')) {
        // SPA fallback to index.html for extensionless GET/HEAD frontend routes
        const indexUrl = new URL('/index.html', url.origin);
        return await env.ASSETS.fetch(new Request(indexUrl.toString(), request));
      }
      return assetRes;
    } catch (err: unknown) {
      console.error(
        JSON.stringify({
          level: 'error',
          component: 'cloudflare_worker',
          event: 'worker_fetch_unhandled_error',
          errorMessage: err instanceof Error ? err.message : String(err),
        }),
      );
      return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  },

  async scheduled(
    controller: WorkerScheduledController,
    env: ReelerWorkerEnv,
    ctx: WorkerExecutionContext,
  ): Promise<void> {
    syncWorkerEnvToProcess(env);
    const correlationId = createSchedulerCorrelationId('cron');
    const invokedAtMs = Date.now();
    const cronScheduledMs =
      typeof controller?.scheduledTime === 'number' && Number.isFinite(controller.scheduledTime)
        ? controller.scheduledTime
        : null;
    logSchedulerEvent('info', 'cron_invoked', {
      correlationId,
      cron: controller?.cron ?? null,
      cronScheduledAt: cronScheduledMs !== null ? new Date(cronScheduledMs).toISOString() : null,
      invokedAt: new Date(invokedAtMs).toISOString(),
      dispatchJitterMs:
        cronScheduledMs !== null ? Math.max(0, invokedAtMs - cronScheduledMs) : null,
    });

    const runScheduledTick = async () => {
      let metaBot: MetaInstagramBotService;
      let reminderWorker: ReminderWorker;
      let config: ReturnType<typeof loadConfig>;
      try {
        ({ metaBot, reminderWorker } = getCronServices());
        config = loadConfig({ requireProductionDependencies: true });
      } catch (err: any) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'cloudflare_cron',
            event: 'cron_init_failed',
            correlationId,
            errorMessage: err?.message || String(err),
          }),
        );
        return;
      }

      const drainStartMs = Date.now();
      try {
        await metaBot.drainWebhookInbox(15);
      } catch (err: any) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'cloudflare_cron',
            event: 'inbox_drain_failed',
            correlationId,
            errorMessage: err?.message || String(err),
          }),
        );
      }
      const inboxDrainDurationMs = Date.now() - drainStartMs;

      // Mirror ReminderWorker.start() prerequisite guard: only claim/dispatch reminders when an outbound channel is configured
      const hasLegacyChannel =
        config.instagram.isConfigured && Boolean(config.instagram.adminUsername);
      const hasOutboundChannel = metaBot.isConfigured || hasLegacyChannel;
      if (!hasOutboundChannel) {
        logSchedulerEvent('info', 'cron_completed', {
          correlationId,
          inboxDrainDurationMs,
          dueCheckDurationMs: 0,
          awaitingChoicesDurationMs: 0,
          totalDurationMs: Date.now() - invokedAtMs,
          skippedReason: 'no_outbound_channel',
        });
        return;
      }

      if (hasLegacyChannel) {
        try {
          await reminderWorker.pollInboundDMs();
        } catch (err: any) {
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'cloudflare_cron',
              event: 'legacy_poll_failed',
              correlationId,
              errorMessage: err?.message || String(err),
            }),
          );
        }
      }

      const dueStartMs = Date.now();
      try {
        await reminderWorker.checkDueReminders({
          triggerSource: 'cron',
          correlationId,
        });
      } catch (err: any) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'cloudflare_cron',
            event: 'due_reminders_failed',
            correlationId,
            errorMessage: err?.message || String(err),
          }),
        );
      }
      const dueCheckDurationMs = Date.now() - dueStartMs;

      const choicesStartMs = Date.now();
      try {
        await reminderWorker.checkAwaitingChoices();
      } catch (err: any) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'cloudflare_cron',
            event: 'awaiting_choices_failed',
            correlationId,
            errorMessage: err?.message || String(err),
          }),
        );
      }
      const awaitingChoicesDurationMs = Date.now() - choicesStartMs;

      logSchedulerEvent('info', 'cron_completed', {
        correlationId,
        inboxDrainDurationMs,
        dueCheckDurationMs,
        awaitingChoicesDurationMs,
        totalDurationMs: Date.now() - invokedAtMs,
      });
    };

    const safeWaitUntil = createSafeWaitUntil(ctx);
    const schedulerSync = createWorkerSchedulerSync(env);
    safeWaitUntil(
      runWithWorkerWaitUntil(safeWaitUntil, () =>
        runWithReminderSchedulerSync(schedulerSync, runScheduledTick),
      ),
    );
  },
};
