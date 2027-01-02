import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { isStagingEnvironment, loadConfig } from '../config.ts';
import { getSupabase, isSupabaseConfigured } from '../db/client.ts';
import {
  createRateLimiter,
  getClientIp,
  safeStringEqual,
  setResponseHeader,
} from '../middleware/security.ts';

export interface VaultUserSession {
  role: 'admin' | 'user';
  senderId?: string;
}

interface PendingOtp {
  code: string;
  issuanceId: string;
  principalKey: string;
  role: 'admin' | 'user';
  senderId?: string;
  createdAt: number;
  expiresAt: number;
}

export class OtpCapacityError extends Error {
  public readonly code = 'OTP_CAPACITY_REACHED';
  constructor() {
    super('Too many active login codes across users. Please wait a moment and try again.');
    this.name = 'OtpCapacityError';
  }
}

const pendingOtps = new Map<string, PendingOtp>();
const principalToOtp = new Map<string, string>();
const principalOtpHistory = new Map<string, PendingOtp[]>();
const pendingMagicTokens = new Map<
  string,
  { role: 'admin' | 'user'; senderId?: string; createdAt: number; expiresAt: number }
>();
const memoryVaultPins = new Map<string, string>();
const memoryDeletedPinPrincipals = new Set<string>();
const MAX_PENDING_OTPS = 500;
const REEL_META_PATH_RE = /^\/reels\/[^/]+\/meta$/;
export const VAULT_SESSION_COOKIE = 'reeler_vault_session';
export const VAULT_PIN_COOKIE = 'reeler_pin_verified';
export const MAGIC_TOKEN_DEFAULT_TTL_MS = 120 * 1000;
const PIN_REGEX = /^\d{4,8}$/;

function resolveOtpPrincipalKey(session: VaultUserSession): string {
  if (session.role === 'admin') {
    return 'admin';
  }
  const sender = String(session.senderId || '').trim();
  if (!sender) {
    throw new Error('Cannot generate user OTP without senderId');
  }
  return `user:${sender}`;
}

/**
 * Default OTP Time-To-Live: 10 minutes.
 */
export const OTP_DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * Removes expired OTPs from the in-memory store.
 */
function cleanupExpiredOtps(): void {
  const now = Date.now();
  for (const [code, item] of pendingOtps.entries()) {
    if (item.expiresAt <= now) {
      pendingOtps.delete(code);
      if (principalToOtp.get(item.principalKey) === code) {
        principalToOtp.delete(item.principalKey);
      }
    }
  }
  for (const [pk, stack] of principalOtpHistory.entries()) {
    const valid = stack.filter((entry) => entry.expiresAt > now);
    if (valid.length === 0) {
      principalOtpHistory.delete(pk);
    } else if (valid.length !== stack.length) {
      principalOtpHistory.set(pk, valid);
    }
  }
}

/**
 * Generates a cryptographically random 6-digit numeric login OTP bound to the given user session.
 * Enforces one active OTP per principal (replacing the caller's own prior code) and never evicts
 * another principal's unexpired login code (CWE-400 mitigation).
 */
export function createOtp(session: VaultUserSession, ttlMs: number = OTP_DEFAULT_TTL_MS): string {
  cleanupExpiredOtps();

  const principalKey = resolveOtpPrincipalKey(session);
  const existingCode = principalToOtp.get(principalKey);
  const existingRecord = existingCode ? pendingOtps.get(existingCode) : undefined;
  if (existingCode) {
    if (existingRecord && existingRecord.expiresAt > Date.now()) {
      const stack = principalOtpHistory.get(principalKey) || [];
      stack.push({ ...existingRecord });
      principalOtpHistory.set(principalKey, stack);
    }
    pendingOtps.delete(existingCode);
    principalToOtp.delete(principalKey);
  }

  if (pendingOtps.size >= MAX_PENDING_OTPS) {
    throw new OtpCapacityError();
  }

  let code: string;
  let attempts = 0;
  do {
    code = String(crypto.randomInt(100000, 1000000));
    attempts++;
    if (attempts > 100) {
      throw new Error('Failed to generate unique OTP code due to high concurrency');
    }
  } while (
    pendingOtps.has(code) ||
    Array.from(principalOtpHistory.values()).some((stack) =>
      stack.some((entry) => entry.code === code),
    )
  );

  const now = Date.now();
  const issuanceId = crypto.randomUUID();
  pendingOtps.set(code, {
    code,
    issuanceId,
    principalKey,
    role: session.role,
    senderId: session.senderId,
    createdAt: now,
    expiresAt: now + ttlMs,
  });
  principalToOtp.set(principalKey, code);

  return code;
}

/**
 * Verifies and consumes a 6-digit login OTP, returning the session and full vault key.
 * One-time use: invalidates the OTP immediately upon successful verification.
 */
export function verifyOtp(code: string): {
  valid: boolean;
  session?: VaultUserSession;
  vaultKey?: string;
} {
  cleanupExpiredOtps();

  if (!code || typeof code !== 'string') {
    return { valid: false };
  }

  const normalizedCode = code.trim().replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalizedCode)) {
    return { valid: false };
  }

  const record = pendingOtps.get(normalizedCode);
  if (!record) {
    return { valid: false };
  }

  if (record.expiresAt <= Date.now()) {
    pendingOtps.delete(normalizedCode);
    if (principalToOtp.get(record.principalKey) === normalizedCode) {
      principalToOtp.delete(record.principalKey);
    }
    return { valid: false };
  }

  // Immediately delete upon consumption (one-time use) and clear superseded history
  pendingOtps.delete(normalizedCode);
  if (principalToOtp.get(record.principalKey) === normalizedCode) {
    principalToOtp.delete(record.principalKey);
  }
  principalOtpHistory.delete(record.principalKey);

  const session: VaultUserSession = {
    role: record.role,
    ...(record.senderId ? { senderId: record.senderId } : {}),
  };

  const vaultKey =
    session.role === 'admin'
      ? getAdminVaultKey()
      : generateUserVaultKey(session.senderId!, Date.now());

  return {
    valid: true,
    session,
    vaultKey,
  };
}

/**
 * Checks whether the given 6-digit OTP is currently active and unexpired without consuming it.
 */
export function isOtpActive(code: string): boolean {
  cleanupExpiredOtps();
  const record = pendingOtps.get(code);
  return Boolean(record && record.expiresAt > Date.now());
}

function hashOtpCode(code: string): string {
  return crypto.createHmac('sha256', getVaultSecret()).update(`otp:${code}`).digest('hex');
}

export interface RollbackOtpResult {
  status: 'rolled_back' | 'superseded';
}

/**
 * Creates a durable 6-digit OTP stored as an HMAC-SHA256 hash in `vault_otps`
 * via atomic PostgreSQL RPC `issue_vault_otp` when Supabase is configured.
 */
export async function createOtpDurable(
  session: VaultUserSession,
  ttlMs: number = OTP_DEFAULT_TTL_MS,
): Promise<{ code: string; principalKey: string; issuanceId: string }> {
  const principalKey = resolveOtpPrincipalKey(session);
  if (!isSupabaseConfigured()) {
    const code = createOtp(session, ttlMs);
    const rec = pendingOtps.get(code)!;
    return { code, principalKey, issuanceId: rec.issuanceId };
  }

  const supabase = getSupabase();
  const ttlSeconds = Math.max(1, Math.round(ttlMs / 1000));
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashOtpCode(code);

    const { data, error } = await supabase.rpc('issue_vault_otp', {
      p_code_hash: codeHash,
      p_principal_key: principalKey,
      p_role: session.role,
      p_sender_id: session.senderId ?? null,
      p_ttl_seconds: ttlSeconds,
      p_max_pending: MAX_PENDING_OTPS,
    });

    if (!error) {
      return { code, principalKey, issuanceId: String(data) };
    }
    if (error.message?.includes('OTP_CAPACITY_REACHED')) {
      throw new OtpCapacityError();
    }
    if (error.code !== '23505') {
      throw new Error(`Failed to persist durable OTP: ${error.message}`);
    }
  }
  throw new Error('Failed to generate unique durable OTP after retries');
}

/**
 * Atomically rolls back only the exact undelivered OTP issuance (`issuanceId`).
 * Never restores stale snapshots and never overwrites a newer or consumed OTP.
 * Propagates genuine database errors instead of masking them as superseded.
 */
export async function rollbackOtpDurable(
  principalKey: string,
  issuanceId: string,
): Promise<RollbackOtpResult> {
  if (!isSupabaseConfigured()) {
    const currentCode = principalToOtp.get(principalKey);
    const currentRecord = currentCode ? pendingOtps.get(currentCode) : undefined;
    const stack = principalOtpHistory.get(principalKey) || [];
    if (!currentRecord || currentRecord.issuanceId !== issuanceId) {
      const filtered = stack.filter((entry) => entry.issuanceId !== issuanceId);
      if (filtered.length === 0) principalOtpHistory.delete(principalKey);
      else principalOtpHistory.set(principalKey, filtered);
      return { status: 'superseded' };
    }
    pendingOtps.delete(currentCode!);
    principalToOtp.delete(principalKey);
    const now = Date.now();
    while (stack.length > 0) {
      const prior = stack.pop()!;
      if (prior.expiresAt > now) {
        pendingOtps.set(prior.code, { ...prior });
        principalToOtp.set(principalKey, prior.code);
        break;
      }
    }
    if (stack.length === 0) principalOtpHistory.delete(principalKey);
    else principalOtpHistory.set(principalKey, stack);
    return { status: 'rolled_back' };
  }

  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('rollback_vault_otp', {
    p_principal_key: principalKey,
    p_issuance_id: issuanceId,
  });

  if (error) {
    throw new Error(`Failed to roll back durable OTP: ${error.message}`);
  }

  return {
    status: data === 'rolled_back' ? 'rolled_back' : 'superseded',
  };
}

/**
 * Atomically verifies and consumes a 6-digit OTP across instances via `consume_vault_otp`.
 */
export async function verifyOtpDurable(
  code: string,
): Promise<{ valid: boolean; session?: VaultUserSession; vaultKey?: string }> {
  if (!isSupabaseConfigured()) {
    return verifyOtp(code);
  }
  if (!code || typeof code !== 'string') {
    return { valid: false };
  }
  const trimmed = code.trim();
  if (!/^\d{6}$/.test(trimmed)) {
    return { valid: false };
  }

  const verificationStartedAt = Date.now();
  const supabase = getSupabase();
  const codeHash = hashOtpCode(trimmed);
  const { data, error } = await supabase.rpc('consume_vault_otp', { p_code_hash: codeHash });
  if (error) {
    throw new Error(`Failed to verify durable OTP: ${error.message}`);
  }
  if (!Array.isArray(data) || data.length === 0) {
    return { valid: false };
  }

  const row = data[0] as { role: 'admin' | 'user'; sender_id?: string | null };
  const session: VaultUserSession =
    row.role === 'admin'
      ? { role: 'admin' }
      : { role: 'user', senderId: row.sender_id ?? undefined };

  if (session.role === 'user' && session.senderId) {
    let revoked: boolean;
    try {
      revoked = await isTokenRevokedForSenderDurable(session.senderId, verificationStartedAt);
    } catch (revErr: unknown) {
      const msg = revErr instanceof Error ? revErr.message : 'database unavailable';
      throw new Error(
        `Login code was consumed, but session revocation state could not be verified (${msg}). Please request a new login code and try again.`,
        { cause: revErr },
      );
    }
    if (revoked) {
      return { valid: false };
    }
  }

  const vaultKey =
    session.role === 'admin'
      ? getAdminVaultKey()
      : generateUserVaultKey(session.senderId!, verificationStartedAt);

  return { valid: true, session, vaultKey };
}

/**
 * Checks whether an OTP is currently active in durable storage without consuming it.
 */
export async function isOtpActiveDurable(code: string): Promise<boolean> {
  if (!isSupabaseConfigured()) {
    return isOtpActive(code);
  }
  const trimmed = String(code || '').trim();
  if (!/^\d{6}$/.test(trimmed)) return false;
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('vault_otps')
    .select('code_hash')
    .eq('code_hash', hashOtpCode(trimmed))
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to verify durable OTP status: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * Deletes any active OTPs bound to a sender (e.g., on user data deletion).
 */
export async function clearOtpsForSender(senderId: string): Promise<void> {
  const trimmed = String(senderId || '').trim();
  if (!trimmed) return;
  const principalKey = `user:${trimmed}`;
  const existing = principalToOtp.get(principalKey);
  if (existing) {
    pendingOtps.delete(existing);
    principalToOtp.delete(principalKey);
  }
  principalOtpHistory.delete(principalKey);
  if (!isSupabaseConfigured()) return;
  const { Repository } = await import('../db/repository.ts');
  await Repository.deleteOtpRecordsForPrincipal(principalKey);
}

/**
 * Clears in-memory OTPs (for testing only).
 */
export function clearOtpsForTesting(): void {
  pendingOtps.clear();
  principalToOtp.clear();
  principalOtpHistory.clear();
}

const MAX_OTP_VERIFY_ATTEMPTS = 5;
const MAX_OTP_SUBNET_ATTEMPTS = 25;
const MAX_OTP_CODE_GUESS_ATTEMPTS = 3;
const OTP_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const MAX_PIN_PRINCIPAL_ATTEMPTS = 5;
const MAX_PIN_IP_ATTEMPTS = 10;
const PIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_OTP_IPS = 2000;
const otpIpAttempts = new Map<string, { count: number; resetAt: number }>();
const pinMemoryAttempts = new Map<string, { count: number; resetAt: number }>();

function expandIpv6Address(rawIp: string): string[] | null {
  const withoutZone = rawIp.split('%')[0];
  const halves = withoutZone.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): string[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const out: string[] = [];
    for (let idx = 0; idx < parts.length; idx++) {
      const part = parts[idx];
      if (part.includes('.') && idx === parts.length - 1) {
        const v4 = part.split('.');
        if (v4.length !== 4 || !v4.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)) {
          return null;
        }
        const hi = ((Number(v4[0]) << 8) | Number(v4[1])).toString(16).padStart(4, '0');
        const lo = ((Number(v4[2]) << 8) | Number(v4[3])).toString(16).padStart(4, '0');
        out.push(hi, lo);
      } else if (/^[0-9a-f]{1,4}$/i.test(part)) {
        out.push(part.toLowerCase().padStart(4, '0'));
      } else {
        return null;
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array(missing).fill('0000'), ...right];
}

/**
 * Extracts a coarse network prefix (/24 IPv4, /48 IPv6) for distributed brute-force resistance
 * without causing a global lockout across unrelated networks.
 */
export function getClientSubnet(ip: string): string {
  const clean = String(ip || '')
    .trim()
    .toLowerCase();
  const ipv4 = clean.replace(/^::ffff:/, '');
  const v4Parts = ipv4.split('.');
  if (v4Parts.length === 4 && v4Parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    return `v4:${v4Parts[0]}.${v4Parts[1]}.${v4Parts[2]}.0/24`;
  }
  if (clean.includes(':')) {
    const expanded = expandIpv6Address(clean);
    if (expanded) {
      return `v6:${expanded.slice(0, 3).join(':')}::/48`;
    }
    const v6Parts = clean.split(':').filter((p) => p.length > 0);
    return `v6:${v6Parts.slice(0, 3).join(':')}::/48`;
  }
  return `raw:${clean || 'unknown'}`;
}

function checkMemoryBucket(
  map: Map<string, { count: number; resetAt: number }>,
  key: string,
  windowMs: number,
  maxAttempts: number,
  increment: boolean,
): { allowed: boolean; retryAfterSec: number; count: number } {
  const now = Date.now();
  const rec = map.get(key);
  if (rec && rec.resetAt > now) {
    if (rec.count >= maxAttempts) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)),
        count: rec.count,
      };
    }
    if (increment) rec.count++;
    return { allowed: true, retryAfterSec: 0, count: rec.count };
  }
  if (rec) map.delete(key);
  if (map.size >= MAX_TRACKED_OTP_IPS) {
    for (const [k, v] of map.entries()) {
      if (v.resetAt <= now) map.delete(k);
    }
    if (map.size >= MAX_TRACKED_OTP_IPS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  const nextCount = increment ? 1 : 0;
  map.set(key, { count: nextCount, resetAt: now + windowMs });
  return { allowed: true, retryAfterSec: 0, count: nextCount };
}

async function reserveDurableBucketAttempt(
  bucketKey: string,
  windowSeconds: number,
  maxAttempts: number,
): Promise<{ allowed: boolean; attemptId?: string; attemptCount: number; retryAfterSec: number }> {
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('reserve_rate_limit_attempt', {
    p_bucket_key: bucketKey,
    p_window_seconds: windowSeconds,
    p_max_attempts: maxAttempts,
  });
  if (error) {
    throw new Error(
      `Failed to reserve durable rate-limit attempt for ${bucketKey}: ${error.message}`,
    );
  }
  const row = Array.isArray(data) ? data[0] : data;
  const typedRow = row as
    | {
        allowed?: boolean;
        attempt_id?: string | null;
        attempt_count?: number;
        reset_at?: string | null;
      }
    | undefined;
  const resetMs = typedRow?.reset_at ? Date.parse(typedRow.reset_at) : NaN;
  const attemptCount = Number(typedRow?.attempt_count || 0);
  const windowRemainingSec = Number.isFinite(resetMs)
    ? Math.max(1, Math.ceil((resetMs - Date.now()) / 1000))
    : windowSeconds;
  // Progressive backoff ceiling capped at remaining window
  const backoffSec =
    attemptCount > maxAttempts
      ? Math.min(windowRemainingSec, 15 * Math.pow(2, Math.min(6, attemptCount - maxAttempts)))
      : windowRemainingSec;
  return {
    allowed: Boolean(typedRow?.allowed),
    attemptId: typedRow?.attempt_id || undefined,
    attemptCount,
    retryAfterSec: Math.max(windowRemainingSec, backoffSec),
  };
}

let lastOtpPruneAt = 0;
function pruneExpiredOtpAttempts(now: number, force = false): void {
  if (!force && now - lastOtpPruneAt < 60_000) return;
  lastOtpPruneAt = now;
  for (const [ip, record] of otpIpAttempts.entries()) {
    if (record.resetAt <= now) {
      otpIpAttempts.delete(ip);
    }
  }
}

const otpRequestLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  maxRequests: 5,
  maxTrackedKeys: 2000,
  errorCode: 'TOO_MANY_OTP_REQUESTS',
  message: 'Too many login code requests. Please wait before requesting another code.',
});

/**
 * Express middleware protecting /api/auth/otp/request against DM spam and OTP flooding.
 */
export const otpRequestRateLimiter = otpRequestLimiter.middleware;

/**
 * Express middleware protecting /api/auth/otp/verify with per-client-IP rate limiting (CWE-307 mitigation).
 * Evicts expired entries first, then oldest entry if at capacity, preventing IP-rotation lockout DoS.
 */
export function otpVerifyRateLimiter(req: Request, res: Response, next: NextFunction): void {
  const ip = getClientIp(req);
  const subnet = getClientSubnet(ip);
  if (!isSupabaseConfigured()) {
    const ipRes = checkMemoryBucket(
      otpIpAttempts,
      ip,
      OTP_RATE_LIMIT_WINDOW_MS,
      MAX_OTP_VERIFY_ATTEMPTS,
      false,
    );
    if (!ipRes.allowed) {
      setResponseHeader(res, 'Retry-After', String(ipRes.retryAfterSec));
      res.status(429).json({
        error: 'TOO_MANY_ATTEMPTS',
        message: `Too many failed verification attempts. Please wait ${ipRes.retryAfterSec} seconds before trying again.`,
      });
      return;
    }
    const subnetRes = checkMemoryBucket(
      otpIpAttempts,
      `subnet:${subnet}`,
      OTP_RATE_LIMIT_WINDOW_MS,
      MAX_OTP_SUBNET_ATTEMPTS,
      false,
    );
    if (!subnetRes.allowed) {
      setResponseHeader(res, 'Retry-After', String(subnetRes.retryAfterSec));
      res.status(429).json({
        error: 'TOO_MANY_ATTEMPTS',
        message: `Too many failed verification attempts from this network. Please wait ${subnetRes.retryAfterSec} seconds before trying again.`,
      });
      return;
    }
    next();
    return;
  }

  const windowSec = Math.round(OTP_RATE_LIMIT_WINDOW_MS / 1000);
  Promise.allSettled([
    reserveDurableBucketAttempt(`otp_verify:${ip}`, windowSec, MAX_OTP_VERIFY_ATTEMPTS),
    reserveDurableBucketAttempt(`otp_verify_subnet:${subnet}`, windowSec, MAX_OTP_SUBNET_ATTEMPTS),
  ]).then(async ([ipOutcome, subnetOutcome]) => {
    if (ipOutcome.status === 'rejected' || subnetOutcome.status === 'rejected') {
      const releaseIds: string[] = [];
      if (ipOutcome.status === 'fulfilled' && ipOutcome.value.attemptId) {
        releaseIds.push(ipOutcome.value.attemptId);
      }
      if (subnetOutcome.status === 'fulfilled' && subnetOutcome.value.attemptId) {
        releaseIds.push(subnetOutcome.value.attemptId);
      }
      await Promise.all(releaseIds.map((id) => releaseOtpAttemptDurable(id).catch(() => {})));
      const err =
        ipOutcome.status === 'rejected'
          ? ipOutcome.reason
          : (subnetOutcome as PromiseRejectedResult).reason;
      console.error('[VaultAuth] Durable OTP rate limit error:', err?.message || err);
      res.status(503).json({
        error: 'AUTH_UNAVAILABLE',
        message: 'Authentication service temporarily unavailable.',
      });
      return;
    }

    const ipRes = ipOutcome.value;
    const subnetRes = subnetOutcome.value;
    if (!ipRes.allowed || !subnetRes.allowed) {
      await Promise.all([
        ipRes.attemptId
          ? releaseOtpAttemptDurable(ipRes.attemptId).catch(() => {})
          : Promise.resolve(),
        subnetRes.attemptId
          ? releaseOtpAttemptDurable(subnetRes.attemptId).catch(() => {})
          : Promise.resolve(),
      ]);
      const retryAfterSec = Math.max(ipRes.retryAfterSec, subnetRes.retryAfterSec, 1);
      setResponseHeader(res, 'Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'TOO_MANY_ATTEMPTS',
        message: `Too many failed verification attempts. Please wait ${retryAfterSec} seconds before trying again.`,
      });
      return;
    }
    if (ipRes.attemptId) req.otpRateLimitAttemptId = ipRes.attemptId;
    if (subnetRes.attemptId) req.otpSubnetRateLimitAttemptId = subnetRes.attemptId;
    next();
  });
}

/**
 * Checks per-guessed-code rate limit to block distributed spraying of common 6-digit codes
 * across unrelated IPs without introducing a global lockout for other users.
 */
export async function checkOtpCodeGuessAllowed(
  rawCode: string,
): Promise<{ allowed: boolean; attemptId?: string; retryAfterSec: number }> {
  const normalized = String(rawCode || '')
    .replace(/\D/g, '')
    .slice(0, 6);
  if (normalized.length !== 6) {
    return { allowed: true, retryAfterSec: 0 };
  }
  const codeDigest = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 24);
  if (!isSupabaseConfigured()) {
    return checkMemoryBucket(
      otpIpAttempts,
      `guess:${codeDigest}`,
      OTP_RATE_LIMIT_WINDOW_MS,
      MAX_OTP_CODE_GUESS_ATTEMPTS,
      true,
    );
  }
  return reserveDurableBucketAttempt(
    `otp_guess:${codeDigest}`,
    Math.round(OTP_RATE_LIMIT_WINDOW_MS / 1000),
    MAX_OTP_CODE_GUESS_ATTEMPTS,
  );
}

/**
 * Durable per-principal + per-IP rate limiter for Vault PIN verification and removal.
 */
export function pinVerifyRateLimiter(req: Request, res: Response, next: NextFunction): void {
  if (!req.vaultUser) {
    res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required.' });
    return;
  }
  const principalKey = getPrincipalKeyForSession(req.vaultUser);
  const ip = getClientIp(req);
  const principalBucket = `pin_verify:principal:${principalKey}`;
  const ipBucket = `pin_verify:ip:${ip}`;

  if (!isSupabaseConfigured()) {
    const pRes = checkMemoryBucket(
      pinMemoryAttempts,
      principalBucket,
      PIN_RATE_LIMIT_WINDOW_MS,
      MAX_PIN_PRINCIPAL_ATTEMPTS,
      true,
    );
    if (!pRes.allowed) {
      setResponseHeader(res, 'Retry-After', String(pRes.retryAfterSec));
      res.status(429).json({
        error: 'TOO_MANY_ATTEMPTS',
        message: `Too many failed PIN attempts. Please wait ${pRes.retryAfterSec} seconds before trying again.`,
      });
      return;
    }
    const iRes = checkMemoryBucket(
      pinMemoryAttempts,
      ipBucket,
      PIN_RATE_LIMIT_WINDOW_MS,
      MAX_PIN_IP_ATTEMPTS,
      true,
    );
    if (!iRes.allowed) {
      // Roll back the principal reservation from this rejected request
      const pRec = pinMemoryAttempts.get(principalBucket);
      if (pRec && pRec.count > 1) {
        pRec.count--;
      } else {
        pinMemoryAttempts.delete(principalBucket);
      }
      setResponseHeader(res, 'Retry-After', String(iRes.retryAfterSec));
      res.status(429).json({
        error: 'TOO_MANY_ATTEMPTS',
        message: `Too many failed PIN attempts. Please wait ${iRes.retryAfterSec} seconds before trying again.`,
      });
      return;
    }
    req.pinRateLimitAttemptIds = [`mem:${ipBucket}`];
    next();
    return;
  }

  const windowSec = Math.round(PIN_RATE_LIMIT_WINDOW_MS / 1000);
  Promise.allSettled([
    reserveDurableBucketAttempt(principalBucket, windowSec, MAX_PIN_PRINCIPAL_ATTEMPTS),
    reserveDurableBucketAttempt(ipBucket, windowSec, MAX_PIN_IP_ATTEMPTS),
  ]).then(async ([pOutcome, iOutcome]) => {
    if (pOutcome.status === 'rejected' || iOutcome.status === 'rejected') {
      const releaseIds: string[] = [];
      if (pOutcome.status === 'fulfilled' && pOutcome.value.attemptId) {
        releaseIds.push(pOutcome.value.attemptId);
      }
      if (iOutcome.status === 'fulfilled' && iOutcome.value.attemptId) {
        releaseIds.push(iOutcome.value.attemptId);
      }
      await Promise.all(releaseIds.map((id) => releaseOtpAttemptDurable(id).catch(() => {})));
      const err =
        pOutcome.status === 'rejected'
          ? pOutcome.reason
          : (iOutcome as PromiseRejectedResult).reason;
      console.error('[VaultAuth] Durable PIN rate limit error:', err?.message || err);
      res.status(503).json({
        error: 'AUTH_UNAVAILABLE',
        message: 'Vault PIN verification temporarily unavailable.',
      });
      return;
    }

    const pRes = pOutcome.value;
    const iRes = iOutcome.value;
    if (!pRes.allowed || !iRes.allowed) {
      await Promise.all([
        pRes.attemptId
          ? releaseOtpAttemptDurable(pRes.attemptId).catch(() => {})
          : Promise.resolve(),
        iRes.attemptId
          ? releaseOtpAttemptDurable(iRes.attemptId).catch(() => {})
          : Promise.resolve(),
      ]);
      const retryAfterSec = Math.max(pRes.retryAfterSec, iRes.retryAfterSec, 1);
      setResponseHeader(res, 'Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'TOO_MANY_ATTEMPTS',
        message: `Too many failed PIN attempts. Please wait ${retryAfterSec} seconds before trying again.`,
      });
      return;
    }
    const ids: string[] = [];
    if (pRes.attemptId) ids.push(pRes.attemptId);
    if (iRes.attemptId) ids.push(iRes.attemptId);
    req.pinRateLimitAttemptIds = ids;
    next();
  });
}

export async function releasePinReservationAttempts(attemptIds?: string[]): Promise<void> {
  for (const id of attemptIds || []) {
    if (id.startsWith('mem:')) {
      const memKey = id.slice(4);
      const rec = pinMemoryAttempts.get(memKey);
      if (rec && rec.count > 1) {
        rec.count--;
      } else {
        pinMemoryAttempts.delete(memKey);
      }
    }
  }
  if (!isSupabaseConfigured()) return;
  await Promise.all(
    (attemptIds || [])
      .filter((id) => !id.startsWith('mem:'))
      .map((id) => releaseOtpAttemptDurable(id).catch(() => {})),
  );
}

export async function resetPinAttemptsForSessionDurable(
  session: VaultUserSession,
  attemptIds?: string[],
): Promise<void> {
  const principalKey = getPrincipalKeyForSession(session);
  pinMemoryAttempts.delete(`pin_verify:principal:${principalKey}`);
  await releasePinReservationAttempts(attemptIds);
  if (!isSupabaseConfigured()) return;
  const supabase = getSupabase();
  await supabase
    .from('vault_rate_limit_attempts')
    .delete()
    .eq('bucket_key', `pin_verify:principal:${principalKey}`);
}

function incrementMemoryAttemptKey(key: string, now: number): void {
  const record = otpIpAttempts.get(key);
  if (record && record.resetAt > now) {
    record.count++;
    return;
  }
  if (record) {
    otpIpAttempts.delete(key);
  }
  if (otpIpAttempts.size >= MAX_TRACKED_OTP_IPS) {
    pruneExpiredOtpAttempts(now, true);
  }
  if (otpIpAttempts.size >= MAX_TRACKED_OTP_IPS) {
    const oldestKey = otpIpAttempts.keys().next().value;
    if (oldestKey !== undefined) {
      otpIpAttempts.delete(oldestKey);
    }
  }
  otpIpAttempts.set(key, { count: 1, resetAt: now + OTP_RATE_LIMIT_WINDOW_MS });
}

/**
 * Records a failed verification attempt against the client IP and its subnet (durable when Supabase is configured).
 */
export function recordOtpFailure(ip: string): void {
  const now = Date.now();
  incrementMemoryAttemptKey(ip, now);
  incrementMemoryAttemptKey(`subnet:${getClientSubnet(ip)}`, now);
}

export async function recordOtpFailureDurable(ip: string): Promise<void> {
  recordOtpFailure(ip);
  if (!isSupabaseConfigured()) return;
  const supabase = getSupabase();
  const { error } = await supabase.rpc('record_rate_limit_attempt', {
    p_bucket_key: `otp_verify:${ip}`,
    p_window_seconds: Math.round(OTP_RATE_LIMIT_WINDOW_MS / 1000),
  });
  if (error) {
    throw new Error(`Failed to persist OTP failure attempt: ${error.message}`);
  }
}

/**
 * Resets failed attempt counter upon successful OTP verification.
 */
export function resetOtpAttempts(ip: string): void {
  otpIpAttempts.delete(ip);
}

export async function resetOtpAttemptsDurable(ip: string): Promise<void> {
  otpIpAttempts.delete(ip);
  if (!isSupabaseConfigured()) return;
  const supabase = getSupabase();
  const { error } = await supabase
    .from('vault_rate_limit_attempts')
    .delete()
    .eq('bucket_key', `otp_verify:${ip}`);
  if (error) {
    throw new Error(`Failed to reset durable OTP rate-limit attempts: ${error.message}`);
  }
}

/**
 * Releases only the caller's own reserved rate-limit attempt upon successful OTP verification,
 * leaving unrelated in-flight reservations and prior failed attempts intact.
 */
export async function releaseOtpAttemptDurable(attemptId?: string): Promise<boolean> {
  if (!attemptId || !isSupabaseConfigured()) return false;
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('release_rate_limit_attempt', {
    p_attempt_id: attemptId,
  });
  if (error) {
    throw new Error(`Failed to release durable OTP rate-limit attempt: ${error.message}`);
  }
  return Boolean(data);
}

/**
 * Clears rate limiter tracking (for testing only).
 */
export function clearOtpRateLimitsForTesting(): void {
  otpIpAttempts.clear();
  pinMemoryAttempts.clear();
  otpRequestLimiter.resetForTesting();
}

export interface RequestOtpResult {
  success: boolean;
  code?: string;
  message: string;
}

/**
 * Encapsulates OTP dispatch policy: checks whether the requested username is the admin,
 * dispatches via Instagram DM, and validates actual delivery.
 */
export async function requestOtpForUsername(
  usernameInput: string,
  sendDm: (recipientId: string, message: string) => Promise<boolean>,
  adminSenderId?: string | null,
): Promise<RequestOtpResult> {
  const username = usernameInput.trim().replace(/^@/, '').toLowerCase();
  const config = loadConfig();
  const adminUser = (config.instagram.adminUsername || process.env.ADMIN_USERNAME || 'admin')
    .toLowerCase()
    .replace(/^@/, '');
  const targetSenderId = adminSenderId || config.instagram.userId;

  if (username && username === adminUser && targetSenderId) {
    let code: string;
    let principalKey: string;
    let issuanceId: string;
    try {
      const created = await createOtpDurable({ role: 'admin' });
      code = created.code;
      principalKey = created.principalKey;
      issuanceId = created.issuanceId;
    } catch (error) {
      if (error instanceof OtpCapacityError) {
        return {
          success: false,
          code: error.code,
          message: error.message,
        };
      }
      throw error;
    }

    const message =
      `🔐 Your Reeler Login Code:\n${code}\n\n` +
      `Enter this 6-digit code on your PC or laptop browser to unlock your private vault (valid for 10 minutes).`;
    let delivered: boolean;
    try {
      delivered = await sendDm(targetSenderId, message);
    } catch (error) {
      await rollbackOtpDurable(principalKey, issuanceId);
      throw error;
    }
    if (!delivered) {
      await rollbackOtpDurable(principalKey, issuanceId);
      return {
        success: false,
        code: 'DELIVERY_FAILED',
        message:
          'Failed to deliver login code to Instagram DM. Please check messaging permissions.',
      };
    }
    return {
      success: true,
      message: 'Login code dispatched to your Instagram DM.',
    };
  }

  return {
    success: false,
    code: 'DM_THE_BOT_DIRECTLY',
    message:
      'To receive a 6-digit login code, simply message "code" or "login" to our bot on Instagram.',
  };
}

declare global {
  namespace Express {
    interface Request {
      vaultUser?: VaultUserSession;
      otpRateLimitAttemptId?: string;
      otpSubnetRateLimitAttemptId?: string;
      pinRateLimitAttemptIds?: string[];
    }
  }
}

/**
 * Resolves the configured non-blank vault signing secret using canonical precedence
 * (`VAULT_SECRET`, then `SUPABASE_SERVICE_ROLE_KEY`). Returns null if neither is set.
 */
export function resolveConfiguredVaultSecret(): string | null {
  const vaultSecret = process.env.VAULT_SECRET?.trim();
  if (vaultSecret) {
    return vaultSecret;
  }
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (serviceRoleKey) {
    return serviceRoleKey;
  }
  return null;
}

/**
 * Detects whether the current process is running in a hosted, production, or staged environment
 * where unauthenticated access bypasses and default insecure secrets MUST be strictly forbidden.
 */
export function isHostedOrProductionEnvironment(): boolean {
  const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase();
  const appEnv = (process.env.APP_ENV || '').trim().toLowerCase();

  if (
    nodeEnv === 'production' ||
    nodeEnv === 'staging' ||
    appEnv === 'production' ||
    appEnv === 'staging'
  ) {
    return true;
  }

  return Boolean(
    process.env.RENDER ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.FLY_APP_NAME ||
    process.env.HEROKU_APP_ID ||
    process.env.DYNO ||
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.VERCEL ||
    process.env.AWS_EXECUTION_ENV ||
    process.env.ECS_CONTAINER_METADATA_URI ||
    process.env.KUBERNETES_SERVICE_HOST,
  );
}

/**
 * Resolves the server secret used to sign and verify zero-login vault tokens.
 * Fails closed in production and hosted environments if neither VAULT_SECRET nor SUPABASE_SERVICE_ROLE_KEY is configured.
 */
export function getVaultSecret(): string {
  const configuredSecret = resolveConfiguredVaultSecret();
  if (configuredSecret) {
    return configuredSecret;
  }
  if (isHostedOrProductionEnvironment()) {
    throw new Error(
      'Production and hosted environments require a non-blank VAULT_SECRET or SUPABASE_SERVICE_ROLE_KEY to sign vault tokens.',
    );
  }
  return 'reeler-default-vault-secret-do-not-use-in-production';
}

/**
 * Derives a deterministic, tamper-proof admin vault key.
 */
export function getAdminVaultKey(): string {
  const explicitKey = process.env.ADMIN_VAULT_KEY?.trim();
  if (explicitKey) {
    return explicitKey;
  }
  const config = loadConfig();
  const adminIdentifier = config.instagram.adminUsername || config.instagram.userId || 'admin';
  const secret = getVaultSecret();
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`admin:${adminIdentifier}`)
    .digest('hex')
    .slice(0, 24);
  return Buffer.from(`admin.${adminIdentifier}.${signature}`).toString('base64url');
}

/**
 * Maximum server-side lifetime for a timestamped user vault token (14 days hard ceiling).
 */
export const MAX_USER_TOKEN_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const revokedSenderTimestamps = new Map<string, number>();

/**
 * Revokes all existing vault tokens for a sender (e.g. upon user data deletion).
 */
export function revokeTokensForSender(senderId: string): void {
  const trimmed = String(senderId || '').trim();
  if (trimmed) {
    const prev = revokedSenderTimestamps.get(trimmed) ?? 0;
    revokedSenderTimestamps.set(trimmed, Math.max(prev, Date.now()));
  }
}

/**
 * Durably revokes all vault tokens for a sender in `vault_token_revocations` using a
 * monotonic PostgreSQL `GREATEST(...)` upsert so concurrent revocations never move backward.
 */
export async function revokeTokensForSenderDurable(
  senderId: string,
  revokedAtMs?: number,
): Promise<number> {
  const trimmed = String(senderId || '').trim();
  if (!trimmed) return 0;
  const targetMs =
    typeof revokedAtMs === 'number' && Number.isFinite(revokedAtMs) ? revokedAtMs : Date.now();
  revokedSenderTimestamps.set(
    trimmed,
    Math.max(revokedSenderTimestamps.get(trimmed) ?? 0, targetMs),
  );

  if (isSupabaseConfigured()) {
    const targetIso = new Date(targetMs).toISOString();
    const supabase = getSupabase();
    const { data, error } = await supabase.rpc('revoke_vault_tokens_for_sender', {
      p_sender_id: trimmed,
      p_revoked_at: targetIso,
    });
    if (error) {
      throw new Error(`Failed to persist durable token revocation: ${error.message}`);
    }
    const persistedMs = Date.parse(String(data));
    const effectiveMs = Number.isFinite(persistedMs) ? persistedMs : targetMs;
    const prev = revokedSenderTimestamps.get(trimmed) ?? 0;
    const monotonicMs = Math.max(prev, effectiveMs);
    revokedSenderTimestamps.set(trimmed, monotonicMs);
    return monotonicMs;
  }

  const prev = revokedSenderTimestamps.get(trimmed) ?? 0;
  const monotonicMs = Math.max(prev, targetMs);
  revokedSenderTimestamps.set(trimmed, monotonicMs);
  return monotonicMs;
}

/**
 * Checks whether tokens for a given sender have been revoked in durable storage.
 * Fails closed (throws) if Supabase is configured and the revocation check errors.
 */
export async function isTokenRevokedForSenderDurable(
  senderId: string,
  issuedAt?: number,
): Promise<boolean> {
  if (isTokenRevokedForSender(senderId, issuedAt)) {
    return true;
  }
  const trimmed = String(senderId || '').trim();
  if (!trimmed || !isSupabaseConfigured()) {
    return false;
  }

  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('vault_token_revocations')
    .select('revoked_at')
    .eq('sender_id', trimmed)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to verify token revocation state: ${error.message}`);
  }
  if (!data) return false;

  const revokedMs = Date.parse((data as { revoked_at: string }).revoked_at);
  if (!Number.isFinite(revokedMs)) return true;
  const effectiveRevokedMs = Math.max(revokedSenderTimestamps.get(trimmed) ?? 0, revokedMs);
  revokedSenderTimestamps.set(trimmed, effectiveRevokedMs);
  if (!issuedAt || !Number.isFinite(issuedAt)) return true;
  return issuedAt <= effectiveRevokedMs;
}

/**
 * Checks whether tokens for a given sender have been revoked.
 * Non-timestamped tokens are revoked if any revocation exists.
 * Timestamped tokens are revoked if issued before or at the revocation timestamp.
 */
export function isTokenRevokedForSender(senderId: string, issuedAt?: number): boolean {
  const trimmed = String(senderId || '').trim();
  if (!trimmed) return false;
  const revokedAt = revokedSenderTimestamps.get(trimmed);
  if (!revokedAt) return false;
  if (!issuedAt || !Number.isFinite(issuedAt)) {
    return true;
  }
  return issuedAt <= revokedAt;
}

/**
 * Resets token revocation state (for testing only).
 */
export function clearTokenRevocationsForTesting(): void {
  revokedSenderTimestamps.clear();
}

/**
 * Generates a URL-safe, tamper-proof vault access key for a specific Instagram sender ID.
 * When `issuedAt` is provided, binds the issuance epoch to enforce maximum token age.
 */
export function generateUserVaultKey(senderId: string, issuedAt?: number): string {
  const trimmed = String(senderId || '').trim();
  if (!trimmed) {
    throw new Error('Cannot generate vault key for empty senderId');
  }
  const secret = getVaultSecret();
  if (typeof issuedAt === 'number' && Number.isFinite(issuedAt) && issuedAt > 0) {
    const signature = crypto
      .createHmac('sha256', secret)
      .update(`user:${trimmed}:${issuedAt}`)
      .digest('hex')
      .slice(0, 24);
    return Buffer.from(`user.${trimmed}.${issuedAt}.${signature}`).toString('base64url');
  }
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`user:${trimmed}`)
    .digest('hex')
    .slice(0, 24);
  return Buffer.from(`user.${trimmed}.${signature}`).toString('base64url');
}

/**
 * Verifies an incoming vault key and unpacks the role and Instagram sender ID.
 * Enforces signature validity and expiration for timestamped tokens.
 */
export function verifyVaultKey(key: string): { valid: boolean; session?: VaultUserSession } {
  if (!key || typeof key !== 'string') {
    return { valid: false };
  }
  const trimmedKey = key.trim();

  // 1. Check against Admin Key using constant-time comparison
  const adminKey = getAdminVaultKey();
  if (safeStringEqual(trimmedKey, adminKey)) {
    return {
      valid: true,
      session: { role: 'admin' },
    };
  }

  // 2. Decode user or admin token
  try {
    const raw = Buffer.from(trimmedKey, 'base64url').toString('utf-8');
    const parts = raw.split('.');
    if (parts.length === 3 && parts[0] === 'admin') {
      const [, adminId, signature] = parts;
      if (!adminId) return { valid: false };
      const secret = getVaultSecret();
      const expectedSig = crypto
        .createHmac('sha256', secret)
        .update(`admin:${adminId}`)
        .digest('hex')
        .slice(0, 24);
      if (safeStringEqual(signature, expectedSig)) {
        return {
          valid: true,
          session: { role: 'admin' },
        };
      }
      return { valid: false };
    }

    // 2b. Timestamped user token: user.<senderId>.<issuedAt>.<signature>
    if (parts.length === 4 && parts[0] === 'user') {
      const [, senderId, rawIssuedAt, signature] = parts;
      const issuedAt = Number(rawIssuedAt);
      if (!senderId || !Number.isFinite(issuedAt) || issuedAt <= 0) return { valid: false };
      const now = Date.now();
      // Reject tokens issued in the future (allowing 60s clock skew) or older than MAX_USER_TOKEN_AGE_MS
      if (issuedAt > now + 60_000 || now - issuedAt > MAX_USER_TOKEN_AGE_MS) {
        return { valid: false };
      }
      if (isTokenRevokedForSender(senderId, issuedAt)) {
        return { valid: false };
      }
      const secret = getVaultSecret();
      const expectedSig = crypto
        .createHmac('sha256', secret)
        .update(`user:${senderId}:${rawIssuedAt}`)
        .digest('hex')
        .slice(0, 24);
      if (safeStringEqual(signature, expectedSig)) {
        return {
          valid: true,
          session: { role: 'user', senderId },
        };
      }
      return { valid: false };
    }

    // 2c. Legacy non-timestamped user token: user.<senderId>.<signature>
    // Rejected by default and in all hosted/production environments; requires explicit dev-only opt-in.
    if (parts.length === 3 && parts[0] === 'user') {
      const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase();
      const isHostedEnv =
        nodeEnv === 'production' ||
        nodeEnv === 'staging' ||
        Boolean(process.env.RENDER) ||
        Boolean(process.env.CF_PAGES);
      const legacyExplicitlyAllowed =
        process.env.ALLOW_LEGACY_VAULT_TOKENS === 'true' &&
        process.env.REQUIRE_TIMESTAMPED_VAULT_TOKENS !== 'true' &&
        !isHostedEnv;
      if (!legacyExplicitlyAllowed) {
        return { valid: false };
      }
      const [, senderId, signature] = parts;
      if (!senderId) return { valid: false };
      if (isTokenRevokedForSender(senderId)) {
        return { valid: false };
      }
      const secret = getVaultSecret();
      const expectedSig = crypto
        .createHmac('sha256', secret)
        .update(`user:${senderId}`)
        .digest('hex')
        .slice(0, 24);
      if (safeStringEqual(signature, expectedSig)) {
        return {
          valid: true,
          session: { role: 'user', senderId },
        };
      }
    }
  } catch {
    return { valid: false };
  }

  return { valid: false };
}

/**
 * Verifies an incoming vault key asynchronously with durable revocation enforcement.
 */
export async function verifyVaultKeyDurable(
  key: string,
): Promise<{ valid: boolean; session?: VaultUserSession }> {
  const syncResult = verifyVaultKey(key);
  if (!syncResult.valid || !syncResult.session) {
    return { valid: false };
  }
  if (syncResult.session.role === 'user' && syncResult.session.senderId && isSupabaseConfigured()) {
    let issuedAt: number | undefined;
    try {
      const raw = Buffer.from(key.trim(), 'base64url').toString('utf-8');
      const parts = raw.split('.');
      if (parts.length === 4 && parts[0] === 'user') {
        issuedAt = Number(parts[2]);
      }
    } catch {
      // Non-timestamped or malformed
    }
    const revoked = await isTokenRevokedForSenderDurable(syncResult.session.senderId, issuedAt);
    if (revoked) {
      return { valid: false };
    }
  }
  return syncResult;
}

/**
 * Express middleware protecting /api endpoints with zero-login vault token verification.
 * Automatically permits local development fallback when running outside production.
 */
export function vaultAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Public bypass paths: Meta webhook, health check, reel metadata probe, and OTP endpoints
  const reqPath = req.path || '';
  const normalizedOtpPath =
    reqPath.length > 1 && reqPath.endsWith('/') ? reqPath.slice(0, -1) : reqPath;
  if (
    reqPath === '/health' ||
    reqPath === '/instagram/webhook' ||
    reqPath.startsWith('/instagram/webhook/') ||
    REEL_META_PATH_RE.test(reqPath) ||
    normalizedOtpPath === '/auth/otp/verify' ||
    normalizedOtpPath === '/auth/otp/request' ||
    normalizedOtpPath === '/auth/key/exchange' ||
    normalizedOtpPath === '/auth/logout' ||
    (isStagingEnvironment() && normalizedOtpPath === '/staging/test-reminders')
  ) {
    return next();
  }

  const rawKey =
    req.headers['x-vault-key'] ||
    req.headers['x-access-key'] ||
    req.query.key ||
    parseCookieValue(req.headers.cookie, VAULT_SESSION_COOKIE);
  const keyString =
    typeof rawKey === 'string'
      ? rawKey.trim()
      : Array.isArray(rawKey)
        ? String(rawKey[0] || '').trim()
        : '';

  if (keyString) {
    if (!isSupabaseConfigured()) {
      const verification = verifyVaultKey(keyString);
      if (verification.valid && verification.session) {
        req.vaultUser = verification.session;
        return next();
      }
      res.status(401).json({
        error: 'UNAUTHORIZED',
        code: 'INVALID_VAULT_KEY',
        message: 'The provided vault access key is invalid or has expired.',
      });
      return;
    }

    verifyVaultKeyDurable(keyString)
      .then((verification) => {
        if (verification.valid && verification.session) {
          req.vaultUser = verification.session;
          next();
          return;
        }
        res.status(401).json({
          error: 'UNAUTHORIZED',
          code: 'INVALID_VAULT_KEY',
          message: 'The provided vault access key is invalid or has expired.',
        });
      })
      .catch((err) => {
        console.error(
          '[VaultAuth] Failed to verify durable token revocation state:',
          err?.message || err,
        );
        res.status(503).json({
          error: 'AUTH_UNAVAILABLE',
          message: 'Authentication verification temporarily unavailable.',
        });
      });
    return;
  }

  // In hosted, staged, or production environments, missing or invalid keys MUST always return 401
  const isStrictEnv = isHostedOrProductionEnvironment();
  if (isStrictEnv) {
    res.status(401).json({
      error: 'UNAUTHORIZED',
      code: 'VAULT_KEY_REQUIRED',
      message:
        'To access your private vault, send a reel or message "vault" to our Instagram bot to receive your access key.',
    });
    return;
  }

  // If running locally in development without a key, permit admin fallback for zero-friction local testing
  req.vaultUser = { role: 'admin' };
  return next();
}

/**
 * Express middleware enforcing authenticated admin access before expensive parsers or guards run.
 */
export function requireAdminVaultMiddleware(req: Request, res: Response, next: NextFunction): void {
  vaultAuthMiddleware(req, res, () => {
    if (req.vaultUser?.role !== 'admin') {
      res.status(403).json({
        success: false,
        error: 'Only the vault administrator can perform this action.',
      });
      return;
    }
    next();
  });
}

// ==============================================================================
// Milestone 6: Burn-on-Read Magic Links, HttpOnly Session Cookies & Vault PIN
// ==============================================================================

export function parseCookieValue(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader || typeof cookieHeader !== 'string') return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

function shouldUseSecureCookie(req?: Request): boolean {
  if (req?.secure) return true;
  const xfProto = req?.headers['x-forwarded-proto'];
  if (typeof xfProto === 'string' && xfProto.split(',')[0].trim().toLowerCase() === 'https')
    return true;
  return isHostedOrProductionEnvironment();
}

function appendSetCookieHeader(res: Response, cookieStr: string): void {
  if (typeof res.setHeader !== 'function') return;
  const existing = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  if (!existing) {
    res.setHeader('Set-Cookie', cookieStr);
  } else if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing.map(String), cookieStr]);
  } else {
    res.setHeader('Set-Cookie', [String(existing), cookieStr]);
  }
}

export function setVaultSessionCookie(
  res: Response,
  vaultKey: string,
  req?: Request,
  options?: { clearPinCookie?: boolean },
): void {
  const secureAttr = shouldUseSecureCookie(req) ? '; Secure' : '';
  const maxAgeSeconds = 30 * 24 * 60 * 60;
  appendSetCookieHeader(
    res,
    `${VAULT_SESSION_COOKIE}=${encodeURIComponent(vaultKey)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureAttr}`,
  );
  if (options?.clearPinCookie) {
    appendSetCookieHeader(
      res,
      `${VAULT_PIN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
    );
  }
}

export function setVaultPinVerifiedCookie(res: Response, token: string, req?: Request): void {
  const secureAttr = shouldUseSecureCookie(req) ? '; Secure' : '';
  const maxAgeSeconds = 12 * 60 * 60;
  appendSetCookieHeader(
    res,
    `${VAULT_PIN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureAttr}`,
  );
}

export function clearVaultAuthCookies(res: Response, req?: Request): void {
  const secureAttr = shouldUseSecureCookie(req) ? '; Secure' : '';
  appendSetCookieHeader(
    res,
    `${VAULT_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
  );
  appendSetCookieHeader(
    res,
    `${VAULT_PIN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
  );
}

function hashMagicToken(token: string): string {
  return crypto.createHmac('sha256', getVaultSecret()).update(`magic:${token}`).digest('hex');
}

export function getPrincipalKeyForSession(session: VaultUserSession): string {
  return session.role === 'admin' ? 'admin' : `user:${session.senderId || ''}`;
}

export async function createMagicTokenDurable(
  session: VaultUserSession,
  ttlMs: number = MAGIC_TOKEN_DEFAULT_TTL_MS,
): Promise<{ token: string; expiresAt: number }> {
  const token = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  const expiresAt = now + Math.max(1, ttlMs);

  if (!isSupabaseConfigured()) {
    for (const [k, v] of pendingMagicTokens.entries()) {
      if (v.expiresAt <= now) pendingMagicTokens.delete(k);
    }
    pendingMagicTokens.set(token, {
      role: session.role,
      senderId: session.senderId,
      createdAt: now,
      expiresAt,
    });
    return { token, expiresAt };
  }

  const supabase = getSupabase();
  const tokenHash = hashMagicToken(token);
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
  const { error } = await supabase.rpc('issue_vault_magic_token', {
    p_token_hash: tokenHash,
    p_role: session.role,
    p_sender_id: session.role === 'user' ? (session.senderId ?? null) : null,
    p_ttl_seconds: ttlSeconds,
  });
  if (error) {
    throw new Error(`Failed to issue magic link token: ${error.message}`);
  }
  return { token, expiresAt };
}

export async function consumeMagicTokenDurable(
  token: string,
): Promise<{ valid: boolean; session?: VaultUserSession; vaultKey?: string }> {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return { valid: false };

  const startedAt = Date.now();

  if (!isSupabaseConfigured()) {
    const rec = pendingMagicTokens.get(cleanToken);
    if (!rec) return { valid: false };
    pendingMagicTokens.delete(cleanToken);
    if (rec.expiresAt <= startedAt) return { valid: false };
    const session: VaultUserSession =
      rec.role === 'admin' ? { role: 'admin' } : { role: 'user', senderId: rec.senderId };
    const issuedAt = rec.createdAt;
    if (session.role === 'user' && session.senderId) {
      if (await isTokenRevokedForSenderDurable(session.senderId, issuedAt)) {
        return { valid: false };
      }
    }
    const vaultKey =
      session.role === 'admin'
        ? getAdminVaultKey()
        : generateUserVaultKey(session.senderId!, issuedAt);
    return { valid: true, session, vaultKey };
  }

  const supabase = getSupabase();
  const tokenHash = hashMagicToken(cleanToken);
  const { data, error } = await supabase.rpc('consume_vault_magic_token', {
    p_token_hash: tokenHash,
  });
  if (error) {
    throw new Error(`Failed to consume magic link token: ${error.message}`);
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return { valid: false };

  const session: VaultUserSession =
    row.role === 'admin'
      ? { role: 'admin' }
      : { role: 'user', senderId: row.sender_id ?? undefined };
  const parsedCreatedAt = row.created_at ? Date.parse(String(row.created_at)) : NaN;
  const issuedAt = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : startedAt;
  if (session.role === 'user' && session.senderId) {
    if (await isTokenRevokedForSenderDurable(session.senderId, issuedAt)) {
      return { valid: false };
    }
  }
  const vaultKey =
    session.role === 'admin'
      ? getAdminVaultKey()
      : generateUserVaultKey(session.senderId!, issuedAt);
  return { valid: true, session, vaultKey };
}

function hashVaultPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pin, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyVaultPinHash(pin: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  const derived = crypto.scryptSync(pin, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

async function getStoredVaultPinHash(principalKey: string): Promise<string | null> {
  if (!isSupabaseConfigured()) {
    return memoryVaultPins.get(principalKey) || null;
  }
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('vault_pins')
    .select('pin_hash')
    .eq('principal_key', principalKey)
    .maybeSingle();
  if (error) {
    throw new Error(`Failed to load vault PIN state: ${error.message}`);
  }
  return data?.pin_hash ? String(data.pin_hash) : null;
}

export async function hasVaultPinDurable(session: VaultUserSession): Promise<boolean> {
  const hash = await getStoredVaultPinHash(getPrincipalKeyForSession(session));
  return Boolean(hash);
}

export async function setVaultPinDurable(
  session: VaultUserSession,
  pin: string,
  currentPin?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const cleanPin = String(pin || '').trim();
  if (!PIN_REGEX.test(cleanPin)) {
    return { ok: false, reason: 'PIN must be 4 to 8 digits.' };
  }
  const principalKey = getPrincipalKeyForSession(session);
  const existingHash = await getStoredVaultPinHash(principalKey);
  if (existingHash) {
    if (!currentPin || !verifyVaultPinHash(String(currentPin).trim(), existingHash)) {
      return { ok: false, reason: 'Current PIN is incorrect.' };
    }
  }
  const nextHash = hashVaultPin(cleanPin);
  const nowIso = new Date().toISOString();
  if (!isSupabaseConfigured()) {
    if (memoryDeletedPinPrincipals.has(principalKey)) {
      return { ok: false, reason: 'Account has been deleted.' };
    }
    const currentStored = memoryVaultPins.get(principalKey) || null;
    if (currentStored !== existingHash) {
      return { ok: false, reason: 'Vault PIN was modified concurrently. Please retry.' };
    }
    memoryVaultPins.set(principalKey, nextHash);
    return { ok: true };
  }
  const supabase = getSupabase();
  if (!existingHash) {
    const { data: setStatus, error } = await supabase.rpc('set_vault_pin_atomic', {
      p_principal_key: principalKey,
      p_pin_hash: nextHash,
    });
    if (error) {
      throw new Error(`Failed to save vault PIN: ${error.message}`);
    }
    if (setStatus === 'DELETED') {
      return { ok: false, reason: 'Account has been deleted.' };
    }
    if (setStatus === 'CONFLICT') {
      return { ok: false, reason: 'Vault PIN was already configured concurrently. Please retry.' };
    }
    return { ok: true };
  }
  const { data, error } = await supabase
    .from('vault_pins')
    .update({ pin_hash: nextHash, updated_at: nowIso })
    .eq('principal_key', principalKey)
    .eq('pin_hash', existingHash)
    .select('principal_key');
  if (error) {
    throw new Error(`Failed to update vault PIN: ${error.message}`);
  }
  if (!Array.isArray(data) || data.length === 0) {
    return { ok: false, reason: 'Vault PIN was modified concurrently. Please retry.' };
  }
  return { ok: true };
}

export async function verifyVaultPinDurable(
  session: VaultUserSession,
  pin: string,
): Promise<boolean> {
  const cleanPin = String(pin || '').trim();
  if (!PIN_REGEX.test(cleanPin)) return false;
  const existingHash = await getStoredVaultPinHash(getPrincipalKeyForSession(session));
  if (!existingHash) return false;
  return verifyVaultPinHash(cleanPin, existingHash);
}

export async function removeVaultPinDurable(
  session: VaultUserSession,
  currentPin: string,
): Promise<boolean> {
  const principalKey = getPrincipalKeyForSession(session);
  const existingHash = await getStoredVaultPinHash(principalKey);
  if (!existingHash) return true;
  if (!verifyVaultPinHash(String(currentPin || '').trim(), existingHash)) return false;
  if (!isSupabaseConfigured()) {
    if (memoryVaultPins.get(principalKey) !== existingHash) return false;
    memoryVaultPins.delete(principalKey);
    return true;
  }
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from('vault_pins')
    .delete()
    .eq('principal_key', principalKey)
    .eq('pin_hash', existingHash)
    .select('principal_key');
  if (error) {
    throw new Error(`Failed to remove vault PIN: ${error.message}`);
  }
  return Array.isArray(data) && data.length > 0;
}

export function clearMagicAndPinForSender(senderId: string): void {
  const trimmed = String(senderId || '').trim();
  if (!trimmed) return;
  for (const [token, rec] of pendingMagicTokens.entries()) {
    if (rec.senderId === trimmed) {
      pendingMagicTokens.delete(token);
    }
  }
  memoryVaultPins.delete(`user:${trimmed}`);
  memoryDeletedPinPrincipals.add(`user:${trimmed}`);
}

export function generatePinVerifiedToken(session: VaultUserSession): string {
  const principalKey = getPrincipalKeyForSession(session);
  const iat = Math.floor(Date.now() / 1000);
  const payload = `${principalKey}:${iat}`;
  const sig = crypto
    .createHmac('sha256', getVaultSecret())
    .update(`pin_session:${payload}`)
    .digest('hex')
    .slice(0, 32);
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}

export function verifyPinVerifiedToken(token: string, session: VaultUserSession): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  let payload: string;
  try {
    payload = Buffer.from(parts[0], 'base64url').toString('utf8');
  } catch {
    return false;
  }
  const lastColon = payload.lastIndexOf(':');
  if (lastColon <= 0) return false;
  const principalKey = payload.slice(0, lastColon);
  const iat = Number(payload.slice(lastColon + 1));
  if (!Number.isFinite(iat) || iat <= 0) return false;
  if (principalKey !== getPrincipalKeyForSession(session)) return false;
  // Max 12 hours
  if (Math.floor(Date.now() / 1000) - iat > 12 * 60 * 60) return false;
  const expectedSig = crypto
    .createHmac('sha256', getVaultSecret())
    .update(`pin_session:${payload}`)
    .digest('hex')
    .slice(0, 32);
  return safeStringEqual(parts[1], expectedSig);
}

export async function isVaultPinSatisfiedForRequest(
  req: Request,
  sessionOverride?: VaultUserSession,
): Promise<boolean> {
  const session = sessionOverride || req.vaultUser;
  if (!session) return false;
  const pinEnabled = await hasVaultPinDurable(session);
  if (!pinEnabled) return true;
  const cookieToken = parseCookieValue(req.headers.cookie, VAULT_PIN_COOKIE);
  return verifyPinVerifiedToken(cookieToken, session);
}

export function clearMagicAndPinsForTesting(): void {
  pendingMagicTokens.clear();
  memoryVaultPins.clear();
  memoryDeletedPinPrincipals.clear();
}
