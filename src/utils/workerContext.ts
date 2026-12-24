import { AsyncLocalStorage } from 'node:async_hooks';

export type WorkerWaitUntilFn = (promise: Promise<unknown>) => void;

const waitUntilStorage = new AsyncLocalStorage<WorkerWaitUntilFn>();

/**
 * Runs an async/sync callback with a Cloudflare Workers `ctx.waitUntil` hook bound to the current execution context.
 */
export function runWithWorkerWaitUntil<T>(waitUntil: WorkerWaitUntilFn, fn: () => T): T {
  return waitUntilStorage.run(waitUntil, fn);
}

/**
 * Returns the active Cloudflare Workers `waitUntil` hook if executing inside a Worker request/cron.
 */
export function getWorkerWaitUntil(): WorkerWaitUntilFn | undefined {
  return waitUntilStorage.getStore();
}

/**
 * Copies string environment bindings/secrets from Cloudflare's `env` object into `process.env`
 * so shared Node/TypeScript services using `loadConfig()` read the exact Worker bindings.
 */
export function syncWorkerEnvToProcess(env: Record<string, unknown>): void {
  if (!env || typeof env !== 'object') return;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && process.env[key] !== value) {
      process.env[key] = value;
    }
  }
}
