export interface AppConfig {
  supabase: {
    url?: string;
    key?: string;
    isConfigured: boolean;
  };
  instagram: {
    sessionId?: string;
    userId?: string;
    csrfToken?: string;
    userAgent: string;
    isConfigured: boolean;
    adminUsername?: string;
  };
  reminders: {
    defaultIntervalHours: number;
    dmPollingIntervalMs: number;
    reminderCheckIntervalMs: number;
  };
  meta: {
    graphApiVersion: string;
  };
  server: {
    port: number;
  };
}

export const DEFAULT_META_GRAPH_API_VERSION = 'v27.0';
const META_GRAPH_VERSION_PATTERN = /^v\d+\.\d+$/;
let warnedInvalidGraphVersion: string | null = null;

/**
 * Returns true when running in the Cloudflare Workers `staging` environment (`NODE_ENV=staging`).
 */
export function isStagingEnvironment(): boolean {
  return (process.env.NODE_ENV || '').trim().toLowerCase() === 'staging';
}

/**
 * Returns the configured authorized Instagram sender ID allowed for staging isolation tests.
 */
export function getAuthorizedStagingTestSenderId(): string | null {
  const raw = process.env.STAGING_TEST_SENDER_ID?.trim();
  return raw || null;
}

/**
 * Returns true only when `senderId` matches the explicitly authorized staging test sender ID.
 */
export function isAuthorizedStagingTestSender(senderId: string | null | undefined): boolean {
  const authorized = getAuthorizedStagingTestSenderId();
  const cleanSender = String(senderId || '').trim();
  return Boolean(authorized && cleanSender && cleanSender === authorized);
}

/**
 * Resolves the configured Meta Graph API version, defaulting to a currently
 * supported version and validating the `v<major>.<minor>` format.
 */
export function getMetaGraphApiVersion(): string {
  const raw = process.env.META_GRAPH_API_VERSION?.trim();
  if (!raw) return DEFAULT_META_GRAPH_API_VERSION;
  if (META_GRAPH_VERSION_PATTERN.test(raw)) return raw;
  if (warnedInvalidGraphVersion !== raw) {
    warnedInvalidGraphVersion = raw;
    console.warn(
      '[Config] Invalid META_GRAPH_API_VERSION %j; falling back to %s.',
      raw,
      DEFAULT_META_GRAPH_API_VERSION,
    );
  }
  return DEFAULT_META_GRAPH_API_VERSION;
}

/**
 * Builds a Meta Graph API URL using the centralized Graph API version.
 */
export function buildMetaGraphUrl(
  path: string,
  version: string = getMetaGraphApiVersion(),
): string {
  const cleanPath = path.replace(/^\/+/, '');
  return `https://graph.facebook.com/${version}/${cleanPath}`;
}

function parseBoundedNumber(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
  integerOnly = false,
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min || n > max || (integerOnly && !Number.isInteger(n))) {
    throw new Error(
      `[Config] Invalid ${name}=${JSON.stringify(raw)}: expected finite ${integerOnly ? 'integer' : 'number'} between ${min} and ${max}.`,
    );
  }
  return n;
}

function validateTrustProxy(raw: string | undefined): void {
  if (raw === undefined || raw.trim() === '') return;
  const v = raw.trim().toLowerCase();
  if (['true', 'false', 'loopback', 'linklocal', 'uniquelocal'].includes(v)) return;
  if (/^\d+$/.test(v) && Number(v) >= 0 && Number(v) <= 32) return;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (
    parts.length > 0 &&
    parts.every(
      (p) =>
        ['loopback', 'linklocal', 'uniquelocal'].includes(p.toLowerCase()) ||
        /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(p),
    )
  ) {
    return;
  }
  throw new Error(`[Config] Invalid TRUST_PROXY=${JSON.stringify(raw)}.`);
}

export function loadConfig(options?: { requireProductionDependencies?: boolean }): AppConfig {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  // Migration 015 revokes anon/authenticated privileges on creators and saved_reels; service_role is required.
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase();
  const isHosted =
    nodeEnv === 'production' ||
    nodeEnv === 'staging' ||
    Boolean(process.env.RENDER) ||
    Boolean(process.env.CF_PAGES);

  if (
    options?.requireProductionDependencies &&
    nodeEnv === 'production' &&
    (!supabaseUrl || !supabaseKey)
  ) {
    throw new Error(
      '[Config] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in production (ephemeral in-memory fallback is disabled).',
    );
  }

  const rawGraphVer = process.env.META_GRAPH_API_VERSION?.trim();
  if (rawGraphVer && !META_GRAPH_VERSION_PATTERN.test(rawGraphVer)) {
    throw new Error(
      `[Config] Invalid META_GRAPH_API_VERSION=${JSON.stringify(rawGraphVer)}: expected format v<major>.<minor>.`,
    );
  }
  validateTrustProxy(process.env.TRUST_PROXY);

  const sessionId = process.env.INSTAGRAM_SESSION_ID?.trim();
  const userId = process.env.INSTAGRAM_USER_ID?.trim();
  const csrfToken = process.env.INSTAGRAM_CSRF_TOKEN?.trim();
  const adminUsername = process.env.ADMIN_USERNAME?.trim()?.replace(/^@/, '');
  const userAgent =
    process.env.USER_AGENT?.trim() ||
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  const defaultIntervalHours = parseBoundedNumber(
    'DEFAULT_REMINDER_HOURS',
    process.env.DEFAULT_REMINDER_HOURS,
    10,
    0.01,
    8760,
  );
  const dmPollingIntervalMs =
    parseBoundedNumber('DM_POLLING_SECONDS', process.env.DM_POLLING_SECONDS, 15, 1, 3600) * 1000;
  const reminderCheckIntervalMs =
    parseBoundedNumber('REMINDER_CHECK_SECONDS', process.env.REMINDER_CHECK_SECONDS, 60, 1, 3600) *
    1000;
  const port = parseBoundedNumber('PORT', process.env.PORT, 3000, 1, 65535, true);

  const legacyIgAllowed = !isHosted || process.env.ALLOW_LEGACY_IG_WEB_API === 'true';

  return {
    supabase: {
      url: supabaseUrl,
      key: supabaseKey,
      isConfigured: Boolean(supabaseUrl && supabaseKey),
    },
    instagram: {
      sessionId,
      userId,
      csrfToken,
      userAgent,
      adminUsername,
      isConfigured: Boolean(legacyIgAllowed && sessionId && userId && csrfToken),
    },
    reminders: {
      defaultIntervalHours,
      dmPollingIntervalMs,
      reminderCheckIntervalMs,
    },
    meta: {
      graphApiVersion: getMetaGraphApiVersion(),
    },
    server: {
      port,
    },
  };
}

export function redactSecret(secret?: string): string {
  if (!secret) return '(not set)';
  if (secret.length <= 8) return '****';
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}
