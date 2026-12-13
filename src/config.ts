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
      DEFAULT_META_GRAPH_API_VERSION
    );
  }
  return DEFAULT_META_GRAPH_API_VERSION;
}

/**
 * Builds a Meta Graph API URL using the centralized Graph API version.
 */
export function buildMetaGraphUrl(path: string, version: string = getMetaGraphApiVersion()): string {
  const cleanPath = path.replace(/^\/+/, '');
  return `https://graph.facebook.com/${version}/${cleanPath}`;
}

export function loadConfig(): AppConfig {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  // Migration 015 revokes anon/authenticated privileges on creators and saved_reels; service_role is required.
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  const sessionId = process.env.INSTAGRAM_SESSION_ID?.trim();
  const userId = process.env.INSTAGRAM_USER_ID?.trim();
  const csrfToken = process.env.INSTAGRAM_CSRF_TOKEN?.trim();
  const adminUsername = process.env.ADMIN_USERNAME?.trim()?.replace(/^@/, '');
  const userAgent = process.env.USER_AGENT?.trim() || 
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  const defaultIntervalHours = Number(process.env.DEFAULT_REMINDER_HOURS) || 10;
  const dmPollingIntervalMs = (Number(process.env.DM_POLLING_SECONDS) || 15) * 1000;
  const reminderCheckIntervalMs = (Number(process.env.REMINDER_CHECK_SECONDS) || 60) * 1000;
  const port = Number(process.env.PORT) || 3000;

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
      isConfigured: Boolean(sessionId && userId && csrfToken),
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
