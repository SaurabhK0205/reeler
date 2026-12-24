import { buildMetaGraphUrl } from '../config.ts';

/**
 * Decodes common HTML entities found in Instagram meta attributes.
 */
function decodeHtml(html: string): string {
  return html
    .replace(/&#064;/g, '@')
    .replace(/&#x40;/g, '@')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');
}

export type MediaKind = 'CLIPS' | 'FEED' | 'CAROUSEL_ITEM' | 'UNKNOWN';

export interface ExtractedReelMetadata {
  username?: string;
  displayName?: string;
  caption?: string;
  thumbnailUrl?: string;
  mediaKind?: MediaKind;
  isClips?: boolean | null;
}

export interface FeedMediaMetadata {
  shortcode: string;
  mediaKind: MediaKind;
  isClips: boolean | null;
  thumbAspectRatio: number | null;
  thumbnailUrl: string | null;
}

const SHORTCODE_PATTERN = /^[A-Za-z0-9_-]{5,32}$/;
const META_CACHE_TTL_MS = 30 * 60 * 1000;
const META_NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const META_CACHE_MAX_ENTRIES = 500;
const MAX_IMAGE_PROBE_BYTES = 256 * 1024;
const MAX_HTML_FETCH_BYTES = 1_500_000;
const MAX_CONCURRENT_UPSTREAM_RESOLVES = 6;
const MAX_QUEUED_RESOLVES = 18;
const UPSTREAM_BUDGET_WINDOW_MS = 60 * 1000;
const MAX_UPSTREAM_RESOLVES_PER_MINUTE = 120;

interface InFlightMetaEntry {
  promise: Promise<FeedMediaMetadata>;
  controller: AbortController;
  waiters: number;
}

interface ResolveQueueWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

const feedMetaCache = new Map<string, { value: FeedMediaMetadata; expiresAt: number; cachedAt: number }>();
const feedMetaInFlight = new Map<string, InFlightMetaEntry>();
let feedMetaRefreshSeq = 0;
const feedMetaRefreshCommitVersions = new Map<string, number>();
let activeUpstreamResolves = 0;
const upstreamResolveQueue: ResolveQueueWaiter[] = [];
const upstreamResolveTimestamps: number[] = [];
const OEMBED_UNAPPROVED_COOLDOWN_MS = 60 * 60 * 1000;
let oEmbedBlockedUntil = 0;

/**
 * Clears cached feed metadata and upstream resolve budget state between isolated unit tests.
 */
export function resetFeedMetaResolverStateForTests(): void {
  feedMetaCache.clear();
  feedMetaRefreshCommitVersions.clear();
  feedMetaRefreshSeq = 0;
  upstreamResolveTimestamps.length = 0;
  oEmbedBlockedUntil = 0;
}

/**
 * Enforces a sliding per-minute budget across uncached upstream Instagram lookups so cache misses
 * cannot trigger unbounded upstream requests.
 */
function consumeUpstreamResolveBudget(): void {
  const cutoff = Date.now() - UPSTREAM_BUDGET_WINDOW_MS;
  while (upstreamResolveTimestamps.length > 0 && upstreamResolveTimestamps[0] <= cutoff) {
    upstreamResolveTimestamps.shift();
  }
  if (upstreamResolveTimestamps.length >= MAX_UPSTREAM_RESOLVES_PER_MINUTE) {
    const budgetErr = new Error('Metadata resolver upstream rate budget reached') as Error & {
      code?: string;
      retryAfterMs?: number;
    };
    budgetErr.code = 'RATE_LIMITED';
    budgetErr.retryAfterMs = Math.max(1000, upstreamResolveTimestamps[0] + UPSTREAM_BUDGET_WINDOW_MS - Date.now());
    throw budgetErr;
  }
  upstreamResolveTimestamps.push(Date.now());
}

/**
 * Combines a timeout duration with an optional external AbortSignal cleanly.
 */
function createCombinedSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
}

/**
 * Throws a structured AbortError when an AbortSignal is already aborted.
 */
function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error('Metadata resolution aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Acquires a bounded upstream resolve concurrency slot and per-minute upstream budget,
 * or throws a RATE_LIMITED error if overloaded.
 */
async function acquireResolveSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  consumeUpstreamResolveBudget();

  if (activeUpstreamResolves < MAX_CONCURRENT_UPSTREAM_RESOLVES) {
    activeUpstreamResolves++;
    return releaseResolveSlot;
  }

  if (upstreamResolveQueue.length >= MAX_QUEUED_RESOLVES) {
    const busyErr = new Error('Metadata resolver concurrency limit reached') as Error & { code?: string };
    busyErr.code = 'RATE_LIMITED';
    throw busyErr;
  }

  await new Promise<void>((resolve, reject) => {
    const entry: ResolveQueueWaiter = {
      resolve: () => {
        entry.cleanup();
        resolve();
      },
      reject: (err: Error) => {
        entry.cleanup();
        reject(err);
      },
      cleanup: () => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      },
    };

    /**
     * Removes a queued waiter immediately if the upstream operation is aborted.
     */
    const onAbort = () => {
      const idx = upstreamResolveQueue.indexOf(entry);
      if (idx !== -1) {
        upstreamResolveQueue.splice(idx, 1);
      }
      entry.reject(createAbortError(signal?.reason));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    upstreamResolveQueue.push(entry);
  });

  activeUpstreamResolves++;
  return releaseResolveSlot;
}

/**
 * Releases one active upstream resolve slot and resumes the next queued waiter if present.
 */
function releaseResolveSlot(): void {
  if (activeUpstreamResolves > 0) {
    activeUpstreamResolves--;
  }
  const next = upstreamResolveQueue.shift();
  if (next) {
    next.resolve();
  }
}

/**
 * Validates that an Instagram shortcode matches allowed URL path characters and length bounds.
 */
export function isValidShortcode(shortcode: string): boolean {
  return SHORTCODE_PATTERN.test(shortcode);
}

/**
 * Ensures image probe URLs strictly target HTTPS Instagram or Meta CDN hosts to prevent SSRF.
 */
export function isAllowedInstagramMediaHost(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'cdninstagram.com' ||
      host.endsWith('.cdninstagram.com') ||
      host === 'fbcdn.net' ||
      host.endsWith('.fbcdn.net')
    );
  } catch {
    return false;
  }
}

/**
 * Decodes Instagram's base64 `efg` query parameter to classify `CLIPS`, `FEED`, or `CAROUSEL_ITEM`.
 */
export function parseEfgMediaKind(urlString?: string | null): { mediaKind: MediaKind; isClips: boolean | null } {
  if (!urlString) return { mediaKind: 'UNKNOWN', isClips: null };
  try {
    const cleanUrl = decodeHtml(urlString);
    const parsed = new URL(cleanUrl);
    const rawEfg = parsed.searchParams.get('efg');
    if (!rawEfg) return { mediaKind: 'UNKNOWN', isClips: null };

    const normalizedB64 = rawEfg.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalizedB64.length % 4)) % 4;
    const paddedB64 = normalizedB64 + '='.repeat(padLen);
    const decodedJson = Buffer.from(paddedB64, 'base64').toString('utf8');
    const obj = JSON.parse(decodedJson);
    const tag = String(obj?.vencode_tag || obj?.efg_tag || '').toUpperCase();

    if (tag === 'CLIPS' || tag.startsWith('CLIPS.') || tag.startsWith('CLIPS_')) {
      return { mediaKind: 'CLIPS', isClips: true };
    }
    if (tag === 'CAROUSEL_ITEM' || tag.startsWith('CAROUSEL_ITEM.') || tag.startsWith('CAROUSEL_ITEM_')) {
      return { mediaKind: 'CAROUSEL_ITEM', isClips: false };
    }
    if (tag === 'FEED' || tag.startsWith('FEED.') || tag.startsWith('FEED_')) {
      return { mediaKind: 'FEED', isClips: false };
    }
    return { mediaKind: 'UNKNOWN', isClips: null };
  } catch {
    return { mediaKind: 'UNKNOWN', isClips: null };
  }
}

/**
 * Extracts width and height from PNG, GIF, WebP (VP8/VP8L/VP8X), or JPEG (SOF) binary headers.
 */
export function parseImageDimensionsFromBuffer(buf: Uint8Array): { width: number; height: number } | null {
  if (!buf || buf.length < 10) return null;

  // PNG: 89 50 4E 47 ... IHDR at bytes 16..23
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // GIF87a / GIF89a
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WEBP (RIFF....WEBP)
  if (
    buf.length >= 25 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const chunkTag = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (chunkTag === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunkTag === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunkTag === 'VP8X' && buf.length >= 30) {
      const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
      const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  // JPEG: FF D8
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 1 < buf.length) {
      while (i < buf.length && buf[i] !== 0xff) i++;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (i + 1 >= buf.length) break;
      const segmentLength = (buf[i] << 8) | buf[i + 1];
      if (segmentLength < 2) break;
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && i + 6 < buf.length) {
        const height = (buf[i + 3] << 8) | buf[i + 4];
        const width = (buf[i + 5] << 8) | buf[i + 6];
        return width > 0 && height > 0 ? { width, height } : null;
      }
      i += segmentLength;
    }
  }

  return null;
}

/**
 * Incrementally parses image dimensions from a readable byte stream into a single bounded buffer
 * and cancels the stream reader on every exit path.
 */
export async function readImageDimensionsFromStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number = MAX_IMAGE_PROBE_BYTES
): Promise<{ width: number; height: number } | null> {
  const reader = body.getReader();
  const limit = Math.max(24, maxBytes);
  const probeBuf = new Uint8Array(limit);
  let totalBytes = 0;

  try {
    while (totalBytes < limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const copyLen = Math.min(value.byteLength, limit - totalBytes);
      if (copyLen <= 0) break;
      probeBuf.set(value.subarray(0, copyLen), totalBytes);
      totalBytes += copyLen;

      const dims = parseImageDimensionsFromBuffer(probeBuf.subarray(0, totalBytes));
      if (dims) return dims;
    }
    return null;
  } finally {
    try {
      await reader.cancel().catch(() => {});
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader already released
      }
    }
  }
}

/**
 * Fetches only the leading image header bytes from an allowed Instagram CDN URL to extract
 * natural pixel dimensions without downloading full media payloads.
 */
async function fetchImageDimensions(
  urlString: string,
  signal?: AbortSignal
): Promise<{ width: number; height: number } | null> {
  if (!isAllowedInstagramMediaHost(urlString)) return null;
  if (signal?.aborted) return null;

  const combinedSignal = createCombinedSignal(4500, signal);
  try {
    let currentUrl = urlString;
    let res: Response | null = null;
    for (let redirects = 0; redirects < 3; redirects++) {
      if (!isAllowedInstagramMediaHost(currentUrl)) return null;
      const attempt = await fetch(currentUrl, { signal: combinedSignal, redirect: 'manual' });
      if (attempt.status >= 300 && attempt.status < 400) {
        const location = attempt.headers.get('location');
        await attempt.body?.cancel().catch(() => {});
        if (!location) return null;
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      res = attempt;
      break;
    }
    if (!res) return null;
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return null;
    }

    return await readImageDimensionsFromStream(res.body, MAX_IMAGE_PROBE_BYTES);
  } catch {
    return null;
  }
}

/**
 * Fetches Instagram OpenGraph metadata for a saved reel or post shortcode,
 * probing the preferred URL path (`/reel/` or `/p/`) first and falling back to the alternate path on non-OK HTTP status.
 */
const GENERIC_INSTAGRAM_TITLE_RE = /^(?:instagram|login\s*[•·-]\s*instagram)$/i;
const OG_ITEM_SHORTCODE_RE = /instagram\.com\/(?:[^/?#]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{5,32})(?:[/?#]|$)/i;
const DIRECT_PRIMARY_TIMEOUT_MS = 8000;
const DIRECT_SECONDARY_TIMEOUT_MS = 3000;
const DIRECT_METADATA_USER_AGENTS = [
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  'WhatsApp/2.23.20.0',
];

interface ParsedOpenGraphFields {
  ogUrl: string;
  twitterTitle: string;
  ogTitle: string;
  ogDesc: string;
  ogImage?: string;
  jsonOwnerUsername?: string;
}

/**
 * Quote-aware HTML `<meta>` tag tokenizer that safely handles `>` inside quoted attribute values,
 * arbitrary attribute ordering, and double-quoted, single-quoted, or unquoted attribute values.
 */
function extractMetaTagAttributes(html: string): Array<Record<string, string>> {
  const tags: Array<Record<string, string>> = [];
  let pos = 0;

  while (pos < html.length) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) break;

    // Skip HTML comments so commented-out <meta> tags are never treated as elements
    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      if (commentEnd === -1) break;
      pos = commentEnd + 3;
      continue;
    }

    // Match ASCII <meta directly on the original string (avoiding Unicode toLowerCase length shifts like İ)
    const afterName = html[lt + 5];
    if (
      html.slice(lt + 1, lt + 5).toLowerCase() !== 'meta' ||
      (afterName && !/[\s/>]/.test(afterName))
    ) {
      pos = lt + 1;
      continue;
    }

    let i = lt + 5;
    const attrs: Record<string, string> = Object.create(null);

    while (i < html.length) {
      while (i < html.length && /[\s/]/.test(html[i])) i++;
      if (i >= html.length || html[i] === '>') {
        i++;
        break;
      }

      const nameStart = i;
      while (i < html.length && !/[\s=/>]/.test(html[i])) i++;
      const attrName = html.slice(nameStart, i).toLowerCase();
      while (i < html.length && /\s/.test(html[i])) i++;

      let attrVal = '';
      if (i < html.length && html[i] === '=') {
        i++;
        while (i < html.length && /\s/.test(html[i])) i++;
        if (i < html.length && (html[i] === '"' || html[i] === "'")) {
          const quote = html[i++];
          const valStart = i;
          while (i < html.length && html[i] !== quote) i++;
          attrVal = html.slice(valStart, i);
          if (i < html.length && html[i] === quote) i++;
        } else {
          const valStart = i;
          while (i < html.length && !/[\s>]/.test(html[i])) i++;
          attrVal = html.slice(valStart, i);
        }
      }

      if (attrName && !(attrName in attrs)) {
        attrs[attrName] = attrVal;
      }
    }

    tags.push(attrs);
    pos = i;
  }

  return tags;
}

/**
 * Extracts OpenGraph, Twitter meta, and embedded JSON owner values once by tokenizing `<meta>` tags
 * safely across comments, Unicode titles, quoted `>` characters, arbitrary attribute ordering, and entity-encoded selectors.
 */
function parseOpenGraphFields(html: string): ParsedOpenGraphFields {
  let ogUrl = '';
  let twitterTitle = '';
  let ogTitle = '';
  let ogDesc = '';
  let ogImage: string | undefined;

  for (const attrs of extractMetaTagAttributes(html)) {
    const contentAttr = attrs.content;
    if (contentAttr === undefined) continue;
    const propertyAttr = decodeHtml(attrs.property || '').trim().toLowerCase();
    const nameAttr = decodeHtml(attrs.name || '').trim().toLowerCase();

    if (propertyAttr === 'og:url' && !ogUrl) {
      ogUrl = decodeHtml(contentAttr).trim();
    } else if (nameAttr === 'twitter:title' && !twitterTitle) {
      twitterTitle = decodeHtml(contentAttr).trim();
    } else if (propertyAttr === 'og:title' && !ogTitle) {
      ogTitle = decodeHtml(contentAttr).trim();
    } else if (propertyAttr === 'og:description' && !ogDesc) {
      ogDesc = decodeHtml(contentAttr).trim();
    } else if (propertyAttr === 'og:image' && !ogImage) {
      const decoded = decodeHtml(contentAttr).trim();
      if (decoded) ogImage = decoded;
    }
  }

  const jsonOwnerUsername = html.match(/"owner":\s*\{[^}]*"username":\s*"([a-zA-Z0-9._]+)"/i)?.[1];
  return { ogUrl, twitterTitle, ogTitle, ogDesc, ogImage, jsonOwnerUsername };
}

/**
 * Validates that parsed OpenGraph metadata belongs to the requested Instagram shortcode rather than
 * a generic login/interstitial shell or a different Instagram item.
 */
function isValidItemOpenGraph(fields: ParsedOpenGraphFields, shortcode: string): boolean {
  if (fields.ogUrl) {
    const itemMatch = fields.ogUrl.match(OG_ITEM_SHORTCODE_RE);
    if (itemMatch && itemMatch[1] !== shortcode) {
      return false;
    }
    if (itemMatch && itemMatch[1] === shortcode) {
      return true;
    }
  }
  if (fields.ogImage) {
    return true;
  }
  if (fields.twitterTitle && !GENERIC_INSTAGRAM_TITLE_RE.test(fields.twitterTitle)) {
    return true;
  }
  return Boolean(fields.ogTitle && !GENERIC_INSTAGRAM_TITLE_RE.test(fields.ogTitle));
}

/**
 * Reads up to `maxBytes` of UTF-8 text from a fetch Response, cancelling the underlying stream
 * immediately once the byte cap is reached to protect against oversized upstream responses.
 */
async function readBoundedText(res: Response, maxBytes: number = MAX_HTML_FETCH_BYTES): Promise<string> {
  if (!res.body) {
    const raw = await res.text();
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let output = '';
  let totalBytes = 0;

  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength <= remaining) {
        output += decoder.decode(value, { stream: true });
        totalBytes += value.byteLength;
      } else {
        output += decoder.decode(value.subarray(0, remaining), { stream: false });
        totalBytes += remaining;
        break;
      }
    }
    output += decoder.decode();
    return output;
  } finally {
    try {
      await reader.cancel().catch(() => {});
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader already released
      }
    }
  }
}

function resolveMetaOEmbedToken(): string | undefined {
  const explicit = process.env.META_OEMBED_ACCESS_TOKEN?.trim();
  if (explicit) return explicit;
  const appId = process.env.META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET?.trim();
  if (appId && appSecret) {
    return `${appId}|${appSecret}`;
  }
  const pageToken = process.env.META_PAGE_ACCESS_TOKEN?.trim();
  return pageToken || undefined;
}

export function resetOEmbedCooldownForTests(): void {
  oEmbedBlockedUntil = 0;
}

/**
 * Resolves metadata via Meta's official Instagram oEmbed endpoint when an App/Client/Page Access Token
 * is configured and Meta oEmbed Read is approved. Applies a 1-hour cooldown if Meta returns
 * error code 10 (feature not yet approved) to avoid redundant upstream requests.
 */
async function fetchViaMetaOEmbed(
  shortcode: string,
  pathsToTry: ('reel' | 'p')[],
  signal?: AbortSignal
): Promise<ExtractedReelMetadata | null> {
  const token = resolveMetaOEmbedToken();
  // Numeric-only media IDs (15+ digits) are internal Graph IDs, not canonical /p/<shortcode>/ URLs.
  if (!token || Date.now() < oEmbedBlockedUntil || signal?.aborted || /^\d{15,}$/.test(shortcode)) {
    return null;
  }

  for (const preferredPath of pathsToTry) {
    if (Date.now() < oEmbedBlockedUntil || signal?.aborted) {
      return null;
    }
    const targetUrl = `https://www.instagram.com/${preferredPath}/${encodeURIComponent(shortcode)}/`;
    const oEmbedUrl = buildMetaGraphUrl(`instagram_oembed?url=${encodeURIComponent(targetUrl)}`);
    try {
      const res = await fetch(oEmbedUrl, {
        signal: createCombinedSignal(6000, signal),
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = (await res.json().catch(() => null)) as Record<string, any> | null;
      if (!res.ok) {
        if (data?.error?.code === 10) {
          oEmbedBlockedUntil = Date.now() + OEMBED_UNAPPROVED_COOLDOWN_MS;
          console.warn('[MetadataResolver] Meta oEmbed Read not approved yet (code 10); pausing oEmbed fallback for 1h.');
          return null;
        }
        continue;
      }
      const authorName = typeof data?.author_name === 'string' ? data.author_name.trim().replace(/^@/, '') : '';
      const authorUrl = typeof data?.author_url === 'string' ? data.author_url.trim() : '';
      const authorUrlMatch = authorUrl.match(/instagram\.com\/([a-zA-Z0-9._]+)\/?/i);
      const urlHandle =
        authorUrlMatch && !['reel', 'reels', 'p', 'tv', 'stories', 'explore'].includes(authorUrlMatch[1].toLowerCase())
          ? authorUrlMatch[1].toLowerCase()
          : undefined;
      const cleanAuthorHandle =
        urlHandle ||
        (authorName && /^[a-zA-Z0-9._]+$/.test(authorName) ? authorName.toLowerCase() : undefined);
      const thumbnailUrl = typeof data?.thumbnail_url === 'string' ? data.thumbnail_url.trim() : undefined;
      const title = typeof data?.title === 'string' && data.title.trim() ? data.title.trim() : undefined;
      if (!cleanAuthorHandle && !authorName && !thumbnailUrl && !title) {
        continue;
      }
      const efgMeta = parseEfgMediaKind(thumbnailUrl);
      return {
        username: cleanAuthorHandle,
        displayName: authorName || cleanAuthorHandle || undefined,
        caption: title,
        thumbnailUrl,
        mediaKind: efgMeta.mediaKind,
        isClips: efgMeta.isClips,
      };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Fetches Instagram HTML through an optional configured HTTPS metadata relay (e.g. a Cloudflare Worker)
 * when cloud datacenter IPs receive login-walled HTML directly from Instagram.
 */
async function fetchHtmlViaProxy(
  targetUrl: string,
  shortcode: string,
  signal?: AbortSignal
): Promise<ParsedOpenGraphFields | null> {
  const rawProxy = process.env.METADATA_PROXY_URL?.trim();
  if (!rawProxy || signal?.aborted) {
    return null;
  }

  let parsedProxy: URL;
  try {
    parsedProxy = new URL(rawProxy);
  } catch {
    return null;
  }
  if (parsedProxy.username || parsedProxy.password) {
    console.warn(`[MetadataResolver] Ignoring METADATA_PROXY_URL with embedded credentials (${parsedProxy.hostname}).`);
    return null;
  }
  const isAllowedProtocol =
    parsedProxy.protocol === 'https:' ||
    (parsedProxy.protocol === 'http:' && (parsedProxy.hostname === 'localhost' || parsedProxy.hostname === '127.0.0.1'));
  if (!isAllowedProtocol) {
    return null;
  }

  parsedProxy.searchParams.set('url', targetUrl);
  const headers: Record<string, string> = {
    'Accept-Language': 'en-US,en;q=0.9',
  };
  const proxyToken = process.env.METADATA_PROXY_TOKEN?.trim();
  if (proxyToken) {
    headers.Authorization = `Bearer ${proxyToken}`;
  }

  try {
    const res = await fetch(parsedProxy.toString(), {
      signal: createCombinedSignal(8000, signal),
      headers,
    });
    if (!res.ok) {
      console.warn(`[MetadataResolver] Proxy relay returned HTTP ${res.status} (${parsedProxy.hostname}).`);
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const candidateHtml = await readBoundedText(res);
    const parsedFields = parseOpenGraphFields(candidateHtml);
    if (!isValidItemOpenGraph(parsedFields, shortcode)) {
      console.warn(`[MetadataResolver] Proxy relay returned HTTP 200 without item OpenGraph tags (${parsedProxy.hostname}).`);
      return null;
    }
    return parsedFields;
  } catch (err: any) {
    if (!signal?.aborted) {
      const errorKind = typeof err?.name === 'string' && err.name ? err.name : 'FetchError';
      console.warn(`[MetadataResolver] Proxy relay request failed (${parsedProxy.hostname}): ${errorKind}`);
    }
    return null;
  }
}

export async function fetchReelMetadata(
  shortcode: string,
  signal?: AbortSignal,
  preferredPath?: 'reel' | 'p'
): Promise<ExtractedReelMetadata> {
  if (!isValidShortcode(shortcode)) {
    return {};
  }
  if (signal?.aborted) {
    return {};
  }

  const pathsToTry: Array<'reel' | 'p'> = preferredPath === 'p' ? ['p', 'reel'] : ['reel', 'p'];

  try {
    let parsedFields: ParsedOpenGraphFields | null = null;
    let lastStatus = 0;
    const loginWallPaths: Array<'reel' | 'p'> = [];

    const tryDirectFetch = async (
      pathSegment: 'reel' | 'p',
      userAgent: string,
      recordLoginWall: boolean,
      timeoutMs: number
    ): Promise<ParsedOpenGraphFields | null> => {
      if (signal?.aborted) {
        return null;
      }
      const url = `https://www.instagram.com/${pathSegment}/${encodeURIComponent(shortcode)}/`;
      try {
        const res = await fetch(url, {
          signal: createCombinedSignal(timeoutMs, signal),
          headers: {
            'User-Agent': userAgent,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        });
        lastStatus = res.status;

        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }

        const candidateHtml = await readBoundedText(res);
        const candidateFields = parseOpenGraphFields(candidateHtml);
        if (!isValidItemOpenGraph(candidateFields, shortcode)) {
          if (recordLoginWall && !loginWallPaths.includes(pathSegment)) {
            loginWallPaths.push(pathSegment);
          }
          return null;
        }
        return candidateFields;
      } catch (err: any) {
        if (signal?.aborted) {
          return null;
        }
        console.warn(
          `[MetadataResolver] Direct fetch attempt for ${shortcode} (/${pathSegment}/) failed: ${err?.message || err}`
        );
        return null;
      }
    };

    for (const pathSegment of pathsToTry) {
      if (signal?.aborted) {
        return {};
      }
      const candidate = await tryDirectFetch(
        pathSegment,
        DIRECT_METADATA_USER_AGENTS[0],
        true,
        DIRECT_PRIMARY_TIMEOUT_MS
      );
      if (candidate) {
        parsedFields = candidate;
        break;
      }
    }

    if (!parsedFields && loginWallPaths.length > 0 && !signal?.aborted) {
      // Bound secondary UA probe to a single fast 3s attempt on the primary login-walled path so
      // oEmbed and proxy relay fallbacks are not stalled.
      const candidate = await tryDirectFetch(
        loginWallPaths[0],
        DIRECT_METADATA_USER_AGENTS[1],
        false,
        DIRECT_SECONDARY_TIMEOUT_MS
      );
      if (candidate) {
        parsedFields = candidate;
      }
    }

    if (!parsedFields) {
      // Fallback 1: Official Meta Instagram oEmbed API (works automatically once Meta oEmbed Read is approved)
      const oEmbedResult = await fetchViaMetaOEmbed(shortcode, pathsToTry, signal);
      if (oEmbedResult) {
        return oEmbedResult;
      }

      // Fallback 2: Optional external metadata relay (e.g. Cloudflare Worker) for cloud IPs blocked by Instagram
      if (process.env.METADATA_PROXY_URL?.trim()) {
        for (const pathSegment of pathsToTry) {
          const url = `https://www.instagram.com/${pathSegment}/${encodeURIComponent(shortcode)}/`;
          const proxiedFields = await fetchHtmlViaProxy(url, shortcode, signal);
          if (proxiedFields) {
            parsedFields = proxiedFields;
            break;
          }
        }
      }

      if (!parsedFields) {
        console.warn(
          `[MetadataResolver] No OpenGraph metadata returned for ${shortcode} (lastStatus=${lastStatus}, proxyConfigured=${Boolean(process.env.METADATA_PROXY_URL?.trim())}).`
        );
        return {};
      }
    }

    const { ogUrl, twitterTitle, ogTitle, ogDesc, ogImage, jsonOwnerUsername } = parsedFields;

    let username: string | undefined;

    // Strategy 1: og:url (e.g. "https://www.instagram.com/aapka_sanskari_pati_hu/reel/Db4eVUcsoTh/")
    const urlMatch = ogUrl.match(/instagram\.com\/([a-zA-Z0-9._]+)\/(?:reel|reels|p|tv)\//i);
    if (urlMatch && !['reel', 'reels', 'p', 'tv', 'stories'].includes(urlMatch[1].toLowerCase())) {
      username = urlMatch[1];
    }

    // Strategy 2: twitter:title (e.g. "ज़रणेश (@aapka_sanskari_pati_hu) • Instagram reel")
    if (!username) {
      const twMatch = twitterTitle.match(/\(@?([a-zA-Z0-9._]+)\)/);
      if (twMatch && twMatch[1] !== 'instagram') {
        username = twMatch[1];
      }
    }

    // Strategy 3: og:description tail (e.g. "... - aapka_sanskari_pati_hu" or "... - @username")
    if (!username) {
      const descTailMatch = ogDesc.match(/-\s*@?([a-zA-Z0-9._]+)\s*$/);
      if (descTailMatch) {
        username = descTailMatch[1];
      }
    }

    // Strategy 4: og:description comments (e.g. "comments - username on date:")
    if (!username) {
      username = ogDesc.match(/comments\s*-\s*@?([a-zA-Z0-9._]+)\s+on/i)?.[1];
    }

    // Strategy 5: og:title (e.g. "@username on Instagram")
    if (!username) {
      const titleAtMatch = ogTitle.match(/@([a-zA-Z0-9._]+)/);
      if (titleAtMatch && titleAtMatch[1] !== 'instagram') {
        username = titleAtMatch[1];
      }
    }

    // Strategy 6: Embedded JSON in HTML (e.g. "owner":{"username":"..."})
    if (!username && jsonOwnerUsername) {
      username = jsonOwnerUsername;
    }

    // Extract display name
    let displayName: string | undefined;
    const twNameMatch = twitterTitle.match(/^(.+?)\s*\(@/);
    if (twNameMatch) {
      displayName = twNameMatch[1].trim();
    } else {
      const ogNameMatch = ogTitle.match(/^(.+?)\s+on Instagram/i);
      if (ogNameMatch) {
        displayName = ogNameMatch[1].trim();
      }
    }

    // Extract clean caption
    let caption = ogDesc;
    const captionQuoteMatch = ogDesc.match(/[:\u300c]\s*"?([\s\S]+?)"?[\u300d\.]?\s*-\s*\d+/);
    if (captionQuoteMatch) {
      caption = captionQuoteMatch[1].trim();
    } else {
      const simpleQuote = ogDesc.match(/: "([\s\S]+?)"\.?\s*$/);
      if (simpleQuote) {
        caption = simpleQuote[1].trim();
      }
    }

    const efgMeta = parseEfgMediaKind(ogImage);
    let mediaKind: MediaKind = efgMeta.mediaKind;
    let isClips: boolean | null = efgMeta.isClips;

    if (isClips === null && ogUrl) {
      if (/\/(?:reel|reels|tv)\//i.test(ogUrl)) {
        mediaKind = 'CLIPS';
        isClips = true;
      } else if (/\/p\//i.test(ogUrl)) {
        mediaKind = 'FEED';
        isClips = false;
      }
    }

    return {
      username: username?.toLowerCase(),
      displayName: displayName || username,
      caption,
      thumbnailUrl: ogImage,
      mediaKind,
      isClips,
    };
  } catch (e: any) {
    if (!signal?.aborted && e?.name !== 'AbortError') {
      console.error(`[MetadataResolver] Failed to resolve shortcode ${shortcode}:`, e.message);
    }
    return {};
  }
}

/**
 * Selects the HTTP `Cache-Control` header matching resolver cache semantics so empty/negative
 * transient failures never stick in browser caches for 30 minutes.
 */
export function feedMetaCacheControl(meta: FeedMediaMetadata): string {
  return meta.thumbnailUrl || meta.isClips !== null ? 'private, max-age=1800' : 'no-store';
}

/**
 * Resolves cached or live media classification and aspect metadata for the adaptive feed player,
 * coalescing concurrent lookups, bounding upstream concurrency, propagating client cancellation,
 * and applying short negative caching for failed lookups.
 */
export async function resolveFeedMediaMetadata(
  shortcode: string,
  signal?: AbortSignal,
  preferredPath?: 'reel' | 'p',
  bypassCache = false,
  requireThumbnail = false
): Promise<FeedMediaMetadata> {
  if (!isValidShortcode(shortcode)) {
    throw new Error('Invalid shortcode format');
  }
  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const now = Date.now();
  if (!bypassCache) {
    const cached = feedMetaCache.get(shortcode);
    if (cached && cached.expiresAt > now) {
      if (!requireThumbnail || cached.value.thumbnailUrl) {
        return cached.value;
      }
      // For thumbnail-requiring grid lookups, honor only the short negative TTL on coverless classification entries
      if (cached.cachedAt + META_NEGATIVE_CACHE_TTL_MS > now) {
        return cached.value;
      }
    } else if (cached) {
      feedMetaCache.delete(shortcode);
    }
  }

  const inFlightKey = bypassCache ? `refresh:${shortcode}` : shortcode;
  let entry = feedMetaInFlight.get(inFlightKey);
  if (entry?.controller.signal.aborted) {
    feedMetaInFlight.delete(inFlightKey);
    entry = undefined;
  }
  if (!entry) {
    const controller = new AbortController();
    const startRefreshVersion = bypassCache
      ? ++feedMetaRefreshSeq
      : (feedMetaRefreshCommitVersions.get(shortcode) ?? 0);
    const promise = (async (): Promise<FeedMediaMetadata> => {
      const releaseSlot = await acquireResolveSlot(controller.signal);
      try {
        const meta = await fetchReelMetadata(shortcode, controller.signal, preferredPath);
        const thumbnailUrl = meta.thumbnailUrl || null;
        const mediaKind: MediaKind = meta.mediaKind ?? 'UNKNOWN';
        const isClips: boolean | null = meta.isClips ?? null;

        let thumbAspectRatio: number | null = null;
        if (thumbnailUrl && isClips === true && !controller.signal.aborted) {
          const dims = await fetchImageDimensions(thumbnailUrl, controller.signal);
          if (dims && dims.height > 0) {
            thumbAspectRatio = Math.round((dims.width / dims.height) * 1000) / 1000;
          }
        }

        const result: FeedMediaMetadata = {
          shortcode,
          mediaKind,
          isClips,
          thumbAspectRatio,
          thumbnailUrl,
        };

        if (!controller.signal.aborted) {
          const hasUsefulMeta = Boolean(thumbnailUrl || isClips !== null);
          const hasCover = Boolean(thumbnailUrl);
          const existingCached = feedMetaCache.get(shortcode);
          const hasUnexpiredCached = Boolean(existingCached && existingCached.expiresAt > Date.now());
          const hasUnexpiredUsefulCached = Boolean(
            hasUnexpiredCached &&
            (existingCached!.value.thumbnailUrl || existingCached!.value.isClips !== null)
          );
          const hasUnexpiredCoverCached = Boolean(hasUnexpiredCached && existingCached!.value.thumbnailUrl);
          // Preserve an unexpired cover when a refresh finds no cover (empty or classification-only),
          // and preserve unexpired useful metadata when a refresh returns completely empty.
          if (bypassCache && ((!hasCover && hasUnexpiredCoverCached) || (!hasUsefulMeta && hasUnexpiredUsefulCached))) {
            return result;
          }
          const latestRefreshVersion = feedMetaRefreshCommitVersions.get(shortcode) ?? 0;
          const shouldWriteCache = bypassCache
            ? startRefreshVersion > latestRefreshVersion
            : startRefreshVersion === latestRefreshVersion;
          if (shouldWriteCache) {
            // Only advance refresh commit version when a refresh finds an actual cover so an empty
            // or coverless refresh cannot prevent an overlapping ordinary lookup from caching a cover.
            if (bypassCache && hasCover) {
              if (
                feedMetaRefreshCommitVersions.size >= META_CACHE_MAX_ENTRIES &&
                !feedMetaRefreshCommitVersions.has(shortcode)
              ) {
                const oldestVersionKey = feedMetaRefreshCommitVersions.keys().next().value;
                if (oldestVersionKey) feedMetaRefreshCommitVersions.delete(oldestVersionKey);
              }
              feedMetaRefreshCommitVersions.set(shortcode, startRefreshVersion);
            }
            if (feedMetaCache.size >= META_CACHE_MAX_ENTRIES && !feedMetaCache.has(shortcode)) {
              const oldestKey = feedMetaCache.keys().next().value;
              if (oldestKey) feedMetaCache.delete(oldestKey);
            }
            const writeNow = Date.now();
            feedMetaCache.set(shortcode, {
              value: result,
              cachedAt: writeNow,
              expiresAt: writeNow + (hasUsefulMeta ? META_CACHE_TTL_MS : META_NEGATIVE_CACHE_TTL_MS),
            });
          }
        }

        return result;
      } finally {
        releaseSlot();
      }
    })();

    entry = { promise, controller, waiters: 0 };
    feedMetaInFlight.set(inFlightKey, entry);
    promise.finally(() => {
      if (feedMetaInFlight.get(inFlightKey) === entry) {
        feedMetaInFlight.delete(inFlightKey);
      }
    }).catch(() => {});
  }

  entry.waiters++;
  let waiterSettled = false;

  /**
   * Aborts the shared upstream lookup only when the last active caller disconnects.
   */
  const onCallerAbort = () => {
    if (waiterSettled) return;
    waiterSettled = true;
    entry!.waiters = Math.max(0, entry!.waiters - 1);
    if (entry!.waiters === 0) {
      entry!.controller.abort();
    }
  };

  if (signal) {
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    if (!signal) {
      return await entry.promise;
    }
    return await new Promise<FeedMediaMetadata>((resolve, reject) => {
      /**
       * Rejects this caller's promise immediately upon request cancellation.
       */
      const abortReject = () => reject(createAbortError(signal.reason));
      signal.addEventListener('abort', abortReject, { once: true });
      entry!.promise.then(
        (res) => {
          signal.removeEventListener('abort', abortReject);
          resolve(res);
        },
        (err) => {
          signal.removeEventListener('abort', abortReject);
          reject(err);
        }
      );
    });
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onCallerAbort);
    }
    if (!waiterSettled) {
      waiterSettled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
    }
  }
}
