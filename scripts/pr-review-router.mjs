/**
 * Shared multi-provider PR review router for GitHub Actions.
 * Supports SSE streaming with first-chunk & inter-chunk idle timeouts,
 * <think> stripping, Reeler stack-specific guidance, idempotent comment posting,
 * and free-tier provider failover.
 */

import crypto from 'node:crypto';

export function stripThinkBlocks(text) {
  if (typeof text !== 'string') return '';
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  cleaned = cleaned.replace(/<think>[\s\S]*$/gi, '');
  return cleaned.trim();
}

export function buildStackSpecificGuidance(changedFiles = []) {
  const files = Array.isArray(changedFiles) ? changedFiles.map((f) => String(f).toLowerCase()) : [];
  const sections = [];

  if (files.some((f) => /^src\/(services|api)\//.test(f))) {
    sections.push(
      'Backend Services & API: Audit for atomic CAS on reminder/choice transitions, 24-hour Meta messaging window compliance, < 950-char single-bubble DM ceiling, parameterized Supabase queries, and non-blocking webhook ack.'
    );
  }
  if (files.some((f) => /^src\/db\//.test(f) || /^supabase\//.test(f) || f === 'schema.sql')) {
    sections.push(
      'Database & Schema: Audit for 100% behavioral parity between InMemoryStore and Supabase PostgREST queries, plus migration parity with root schema.sql.'
    );
  }
  if (files.some((f) => /^public\//.test(f))) {
    sections.push(
      'Web Vault Frontend: Audit for DOM XSS safety (prefer textContent/createElement/replaceChildren over innerHTML), strict CSP compatibility (no inline scripts/styles), and external href sanitization.'
    );
  }
  if (files.some((f) => /^\.github\/workflows\//.test(f))) {
    sections.push(
      'CI/CD Workflows: Audit for least-privilege permissions, fork PR secret isolation, and no unquoted ${{ github.event... }} shell injection.'
    );
  }
  if (files.some((f) => /^tests\//.test(f) || /\.(test|spec)\.[a-z0-9]+$/i.test(f))) {
    sections.push(
      'Node Test Suite: Audit for flaky async assertions, resource leaks (unclosed servers/timers), and edge-case coverage gaps.'
    );
  }

  if (sections.length === 0) return '';
  return `\nStack-Specific Audit Focus:\n- ${sections.join('\n- ')}\n`;
}

export function extractVerdict(text) {
  const lines = String(text || '').split('\n');
  const rawVerdicts = [];

  for (const line of lines) {
    const match = line.match(/^\s*(?:[-*+]\s+)?(?:\*{1,2}|#+)?\s*verdict(?:\*{1,2}|#+)?\s*:\s*(.+)$/i);
    if (!match) continue;

    const rawValue = match[1].trim();
    if (rawValue.includes('|')) {
      rawVerdicts.push(`TEMPLATE_PLACEHOLDER:${rawValue}`);
      continue;
    }

    const cleaned = rawValue.replace(/^[\s\*\[`"'#]+|[\s\*\]`"'#]+$/g, '').trim().toUpperCase();
    if (cleaned === 'APPROVE' || cleaned === 'REQUEST_CHANGES' || cleaned === 'COMMENT') {
      rawVerdicts.push(cleaned);
    } else {
      rawVerdicts.push(`INVALID:${cleaned}`);
    }
  }

  if (rawVerdicts.length === 0) {
    return { verdict: null, reason: 'No valid verdict line found in review output' };
  }
  if (rawVerdicts.length > 1) {
    return { verdict: null, reason: `Ambiguous review output: multiple verdict lines detected (${rawVerdicts.join(', ')})` };
  }

  const single = rawVerdicts[0];
  if (single.startsWith('TEMPLATE_PLACEHOLDER:')) {
    return { verdict: null, reason: `Unrendered template placeholder verdict: "${single.slice(22)}"` };
  }
  if (single.startsWith('INVALID:')) {
    return { verdict: null, reason: `Unrecognized verdict value: "${single.slice(8)}"` };
  }
  return { verdict: single, reason: null };
}

export async function fetchChangedFiles({ repo, prNumber, githubToken, baseSha, headSha }) {
  const allFiles = [];
  if (baseSha && headSha) {
    const compareUrl = `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;
    const res = await fetch(compareUrl, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'Reeler-CI',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch compare files (HTTP ${res.status})`);
    }
    const data = await res.json();
    if (!Array.isArray(data?.files)) {
      throw new Error('Malformed GitHub compare response: missing files array');
    }
    for (const item of data.files) {
      if (item?.filename) allFiles.push(item.filename);
    }
    return allFiles;
  }

  let nextUrl = `https://api.github.com/repos/${repo}/pulls/${prNumber}/files?per_page=100`;
  while (nextUrl) {
    const res = await fetch(nextUrl, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'Reeler-CI',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch changed files (HTTP ${res.status})`);
    }
    const items = await res.json();
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item?.filename) allFiles.push(item.filename);
      }
    }
    const linkHeader = res.headers.get('link') || '';
    const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/i);
    nextUrl = nextMatch ? nextMatch[1] : null;
  }
  return allFiles;
}

export async function fetchPrDiff({ repo, prNumber, githubToken, baseSha, headSha }) {
  if (headSha) {
    const currentBefore = await isPrHeadCurrent({
      repo,
      prNumber,
      expectedHeadSha: headSha,
      githubToken,
    });
    if (!currentBefore) {
      throw new Error(`PR #${prNumber} head changed before diff fetch (expected ${headSha})`);
    }
  }

  const diffUrl =
    baseSha && headSha
      ? `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`
      : `https://api.github.com/repos/${repo}/pulls/${prNumber}`;

  const diffRes = await fetch(diffUrl, {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github.v3.diff',
      'User-Agent': 'Reeler-CI',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!diffRes.ok) {
    throw new Error(`GitHub API diff returned HTTP ${diffRes.status}`);
  }
  const diffText = await diffRes.text();

  if (headSha) {
    const currentAfter = await isPrHeadCurrent({
      repo,
      prNumber,
      expectedHeadSha: headSha,
      githubToken,
    });
    if (!currentAfter) {
      throw new Error(`PR #${prNumber} head changed during diff fetch (expected ${headSha})`);
    }
  }

  return diffText;
}

function escapeAngleBrackets(value) {
  return String(value).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatUntrustedDiffWithTag(diff) {
  const nonce = crypto.randomBytes(8).toString('hex');
  const tag = `untrusted_pr_diff_${nonce}`;
  const escaped = String(diff || '')
    .replace(new RegExp(`</?${tag}>`, 'gi'), (m) => escapeAngleBrackets(m))
    .replace(/<\/?untrusted_pr_diff_[a-z0-9_]*>/gi, (m) => escapeAngleBrackets(m));
  return { tag, text: `<${tag}>\n${escaped}\n</${tag}>` };
}

export function formatUntrustedDiff(diff) {
  return formatUntrustedDiffWithTag(diff).text;
}

export function splitDiffIntoChunks(diff, maxChars = 150000) {
  const text = String(diff || '');
  if (!text.trim()) return [];

  const sections = [];
  let current = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ') && current.length > 0) {
      sections.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current.join('\n'));

  const chunks = [];
  let buffer = '';
  for (const section of sections) {
    if (section.length > maxChars) {
      if (buffer.trim()) chunks.push(buffer);
      buffer = '';

      const lines = section.split('\n');
      const firstHunk = lines.findIndex((line) => line.startsWith('@@ '));
      const header = firstHunk >= 0 ? lines.slice(0, firstHunk).join('\n') : lines[0];
      const rest = firstHunk >= 0 ? lines.slice(firstHunk) : lines.slice(1);
      const headerPrefix = header ? `${header}\n` : '';
      let currentHunkHeader = '';
      const buildContinuationPrefix = (nextLine) =>
        currentHunkHeader && !nextLine.startsWith('@@ ') ? `${headerPrefix}${currentHunkHeader}\n` : headerPrefix;
      let part = headerPrefix;

      for (const hunkLine of rest) {
        if (hunkLine.startsWith('@@ ')) {
          currentHunkHeader = hunkLine;
        }
        const candidate = `${part}${hunkLine}\n`;
        if (candidate.length > maxChars && part.trim() !== header.trim()) {
          chunks.push(part);
          part = buildContinuationPrefix(hunkLine);
        }
        if (`${part}${hunkLine}\n`.length > maxChars) {
          const contPrefix = buildContinuationPrefix(hunkLine);
          if (part.trim() !== header.trim() && part !== contPrefix) {
            chunks.push(part);
            part = contPrefix;
          }
          const linePrefix = hunkLine[0] === '+' || hunkLine[0] === '-' || hunkLine[0] === ' ' ? hunkLine[0] : '';
          const lineBody = linePrefix ? hunkLine.slice(1) : hunkLine;
          const sliceBudget = Math.max(1, maxChars - part.length - linePrefix.length - 1);
          for (let offset = 0; offset < lineBody.length; offset += sliceBudget) {
            const segment = lineBody.slice(offset, offset + sliceBudget);
            chunks.push(`${part}${linePrefix}${segment}\n`);
            part = contPrefix;
          }
          continue;
        }
        part += `${hunkLine}\n`;
      }
      if (part.trim()) chunks.push(part);
      continue;
    }

    const candidate = buffer ? `${buffer}\n${section}` : section;
    if (candidate.length > maxChars) {
      chunks.push(buffer);
      buffer = section;
    } else {
      buffer = candidate;
    }
  }
  if (buffer.trim()) chunks.push(buffer);
  return chunks;
}

export async function fetchPrDiffChunks({ repo, prNumber, githubToken, baseSha, headSha, maxDiffChars = 150000 }) {
  const diff = await fetchPrDiff({ repo, prNumber, githubToken, baseSha, headSha });
  return splitDiffIntoChunks(diff, maxDiffChars);
}

export function formatChunkPrompt({ prNumber, index, total, framedDiff }) {
  const part = total > 1 ? ` (part ${index}/${total})` : '';
  return `Audit the following untrusted PR #${prNumber} git diff${part}:\n\n${framedDiff}`;
}

export async function isPrHeadCurrent({ repo, prNumber, expectedHeadSha, githubToken }) {
  if (!expectedHeadSha) return false;
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'Reeler-CI',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`Failed to verify PR #${prNumber} head SHA (HTTP ${res.status})`);
  }
  const data = await res.json();
  const currentSha = data?.head?.sha;
  if (!currentSha || currentSha !== expectedHeadSha) {
    console.warn(`PR #${prNumber} head moved or missing (${expectedHeadSha.slice(0, 7)} -> ${String(currentSha || 'none').slice(0, 7)}); discarding stale review.`);
    return false;
  }
  return true;
}

async function readWithIdleTimeout(reader, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE stream idle timeout (${timeoutMs}ms)`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function callOpenAICompatibleStream({
  url,
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  maxTokens = 12288,
  firstChunkTimeoutMs = 90000,
  idleTimeoutMs = 30000,
  overallTimeoutMs = 180000,
  extraHeaders = {},
}) {
  const effectiveMaxTokens = Math.max(8192, maxTokens);
  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.1,
    max_tokens: effectiveMaxTokens,
    stream: true,
  };

  const controller = new AbortController();
  const overallTimer = setTimeout(() => controller.abort(new Error(`Overall timeout (${overallTimeoutMs}ms)`)), overallTimeoutMs);

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      signal: controller.signal,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      const err = new Error(`HTTP ${response.status}: ${errorText.slice(0, 300)}`);
      err.status = response.status;
      throw err;
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!response.body || (contentType.includes('application/json') && !contentType.includes('text/event-stream'))) {
      const data = await response.json();
      const choice = data?.choices?.[0];
      if (choice?.finish_reason === 'length') {
        throw new Error('Provider truncated JSON response (finish_reason=length)');
      }
      if (data?.error || choice?.finish_reason === 'error' || choice?.finish_reason === 'content_filter') {
        throw new Error(`Provider JSON response failed (${data?.error?.message || choice?.finish_reason})`);
      }
      const raw = choice?.message?.content || '';
      const cleaned = stripThinkBlocks(raw);
      if (!cleaned) {
        throw new Error('Provider JSON response returned empty final content');
      }
      return cleaned;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let contentText = '';
    let hasReceivedChunk = false;
    let finishReason = null;
    let sawCompletion = false;

    try {
      while (true) {
        const timeoutMs = hasReceivedChunk ? idleTimeoutMs : firstChunkTimeoutMs;
        const { done, value } = await readWithIdleTimeout(reader, timeoutMs);
        if (done) break;
        hasReceivedChunk = true;

        sseBuffer += decoder.decode(value, { stream: true });
        if (sseBuffer.length > 1024 * 1024) {
          throw new Error('SSE pending line exceeded 1 MiB safety limit');
        }

        const lines = sseBuffer.split('\n');
        sseBuffer = lines.pop() || '';
        let stopReading = false;
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') {
            sawCompletion = true;
            stopReading = true;
            break;
          }
          let chunk;
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          if (chunk?.error) {
            throw new Error(`Provider stream reported an error (${chunk.error.message || 'unknown'})`);
          }
          const choice = chunk?.choices?.[0];
          if (typeof choice?.finish_reason === 'string') {
            finishReason = choice.finish_reason;
            if (finishReason === 'error' || finishReason === 'content_filter') {
              throw new Error(`Provider stream ended unsuccessfully (${finishReason})`);
            }
            if (finishReason === 'stop') sawCompletion = true;
          }
          const delta = choice?.delta;
          if (typeof delta?.content === 'string') {
            contentText += delta.content;
          }
        }
        if (stopReading) break;
      }
    } finally {
      reader.cancel().catch(() => {});
    }

    if (!sawCompletion) {
      throw new Error('Provider stream ended without a completion signal');
    }
    if (finishReason === 'length') {
      throw new Error('Provider truncated stream response (finish_reason=length)');
    }
    const stripped = stripThinkBlocks(contentText);
    if (!stripped) {
      throw new Error('Provider stream returned empty final content');
    }
    return stripped;
  } finally {
    clearTimeout(overallTimer);
    if (controller.signal.aborted) {
      response?.body?.cancel().catch(() => {});
    }
  }
}

export async function runOpenAICompatibleCascade({ providers, systemPrompt, userPrompt }) {
  let lastError = null;
  const failedProviders = [];
  for (const p of providers) {
    if (!p?.apiKey) continue;
    const label = `${p.name} (${p.model})`;
    console.log(`Sending PR diff to ${label}...`);
    try {
      const text = await callOpenAICompatibleStream({
        url: p.url,
        apiKey: p.apiKey,
        model: p.model,
        systemPrompt,
        userPrompt,
        maxTokens: p.maxTokens ?? 12288,
        firstChunkTimeoutMs: p.firstChunkTimeoutMs ?? 90000,
        idleTimeoutMs: p.idleTimeoutMs ?? 30000,
        overallTimeoutMs: p.overallTimeoutMs ?? 180000,
        extraHeaders: p.extraHeaders || {},
      });
      if (!text) {
        lastError = `Empty response from ${label}`;
        failedProviders.push(p);
        continue;
      }
      const { verdict, reason } = extractVerdict(text);
      if (!verdict) {
        console.warn(`${label} returned no valid verdict (${reason}); trying next provider.`);
        lastError = reason;
        failedProviders.push(p);
        continue;
      }
      return { reviewBody: text, provider: p.name, winnerProvider: p, failedProviders, verdict };
    } catch (err) {
      lastError = err?.message || String(err);
      console.warn(`Provider ${label} failed: ${lastError}`);
      failedProviders.push(p);
    }
  }
  return { reviewBody: null, provider: null, winnerProvider: null, failedProviders, verdict: null, lastError };
}

function parseRetryDelayMs(res, errorText, attempt) {
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 120000);
    }
  }
  const resetEpoch = res.headers.get('x-ratelimit-reset');
  if (resetEpoch) {
    const resetMs = Number(resetEpoch) * 1000 - Date.now();
    if (Number.isFinite(resetMs) && resetMs > 0) {
      return Math.min(resetMs + 500, 120000);
    }
  }
  if (/rate limit/i.test(errorText)) {
    return Math.min(60000 * Math.pow(2, attempt - 1), 120000);
  }
  return Math.min(2000 * Math.pow(2, attempt - 1), 16000);
}

async function hasExistingMarkerComment({ repo, prNumber, githubToken, marker }) {
  if (!marker) return false;
  let nextUrl = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  while (nextUrl) {
    const res = await fetch(nextUrl, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'Reeler-CI',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`Failed to verify existing PR comments (HTTP ${res.status})`);
    }
    const comments = await res.json();
    if (Array.isArray(comments) && comments.some((c) => typeof c?.body === 'string' && c.body.includes(marker))) {
      return true;
    }
    const linkHeader = res.headers.get('link') || '';
    const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/i);
    nextUrl = nextMatch ? nextMatch[1] : null;
  }
  return false;
}

export async function postCommentWithRetry({ repo, prNumber, githubToken, body, marker = '', maxAttempts = 4 }) {
  const taggedBody = marker ? `${body}\n${marker}` : body;
  const url = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments`;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1 && marker) {
      try {
        const alreadyPosted = await hasExistingMarkerComment({ repo, prNumber, githubToken, marker });
        if (alreadyPosted) {
          console.log(`Review comment (${marker}) already exists on PR #${prNumber}; skipping duplicate POST.`);
          return true;
        }
      } catch (lookupErr) {
        console.warn(`Could not verify existing PR comments before retry (attempt ${attempt}/${maxAttempts}):`, lookupErr?.message || lookupErr);
        if (attempt === maxAttempts) return false;
        const backoffMs = Math.min(2000 * Math.pow(2, attempt - 1), 16000);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }
    }

    try {
      const ghRes = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${githubToken}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Reeler-CI',
        },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ body: taggedBody }),
      });

      if (ghRes.ok) {
        console.log(`Successfully posted review to PR #${prNumber} (attempt ${attempt})`);
        return true;
      }

      const errorText = await ghRes.text();
      console.warn(`GitHub API error posting comment (attempt ${attempt}/${maxAttempts}, HTTP ${ghRes.status}):`, errorText);

      const isRateLimited403 =
        ghRes.status === 403 &&
        (ghRes.headers.get('x-ratelimit-remaining') === '0' ||
          Boolean(ghRes.headers.get('retry-after')) ||
          /rate limit/i.test(errorText));
      const isTransient = ghRes.status === 429 || ghRes.status >= 500 || isRateLimited403;
      if (!isTransient || attempt === maxAttempts) return false;

      const delayMs = parseRetryDelayMs(ghRes, errorText, attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      continue;
    } catch (err) {
      console.warn(`Network error posting comment (attempt ${attempt}/${maxAttempts}):`, err.message || err);
      if (attempt === maxAttempts) return false;
    }

    const backoffMs = Math.min(2000 * Math.pow(2, attempt - 1), 16000);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }
  return false;
}
