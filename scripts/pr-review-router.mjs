/**
 * Shared multi-provider PR review router for GitHub Actions.
 * Supports SSE streaming with per-chunk idle timeouts, <think> stripping,
 * Reeler stack-specific review guidance, and free-tier provider failover.
 */

import { execFileSync } from 'node:child_process';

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

export function fetchChangedFiles({ repo, prNumber, baseRef, githubToken }) {
  try {
    const eventName = process.env.GITHUB_EVENT_NAME || 'pull_request';
    if (eventName !== 'pull_request_target') {
      const out = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
        encoding: 'utf-8',
        maxBuffer: 2 * 1024 * 1024,
      });
      const files = out.split('\n').map((s) => s.trim()).filter(Boolean);
      if (files.length > 0) return files;
    }
  } catch {
    // Fall back to GitHub API below
  }

  return fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}/files?per_page=100`, {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'Reeler-CI',
    },
    signal: AbortSignal.timeout(15000),
  })
    .then((res) => (res.ok ? res.json() : []))
    .then((items) => (Array.isArray(items) ? items.map((i) => i.filename).filter(Boolean) : []))
    .catch(() => []);
}

export async function fetchPrDiff({ repo, prNumber, baseRef, githubToken, maxDiffChars = 300000 }) {
  const eventName = process.env.GITHUB_EVENT_NAME || 'pull_request';
  let diff = '';

  if (eventName !== 'pull_request_target') {
    try {
      execFileSync('git', ['fetch', 'origin', `${baseRef}:${baseRef}`, '--depth=100'], { stdio: 'inherit' });
      for (const ctxLines of [20, 10, 3]) {
        const candidate = execFileSync('git', ['diff', `-U${ctxLines}`, `${baseRef}...HEAD`], {
          encoding: 'utf-8',
          maxBuffer: 10 * 1024 * 1024,
        });
        diff = candidate;
        if (candidate.length <= maxDiffChars) {
          console.log(`Using local git diff with -U${ctxLines} context (${candidate.length} bytes)`);
          break;
        }
        console.warn(`git diff -U${ctxLines} (${candidate.length} chars) exceeds ${maxDiffChars}; narrowing context.`);
      }
    } catch (gitErr) {
      console.warn('Local git diff failed, falling back to GitHub API diff:', gitErr.message || gitErr);
      diff = '';
    }
  }

  if (!diff.trim()) {
    const diffRes = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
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
    diff = await diffRes.text();
  }

  return diff;
}

async function readWithIdleTimeout(reader, idleTimeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE stream idle timeout (${idleTimeoutMs}ms)`)), idleTimeoutMs);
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
  models = null,
  systemPrompt,
  userPrompt,
  maxTokens = 12288,
  idleTimeoutMs = 30000,
  overallTimeoutMs = 180000,
  extraHeaders = {},
}) {
  const effectiveMaxTokens = Math.max(8192, maxTokens);
  const body = {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.1,
    max_tokens: effectiveMaxTokens,
    stream: true,
  };
  if (Array.isArray(models) && models.length > 0) {
    body.models = models;
  } else {
    body.model = model;
  }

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
      const msg = data?.choices?.[0]?.message;
      const raw = msg?.content || msg?.reasoning_content || '';
      return stripThinkBlocks(raw);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let contentText = '';
    let reasoningText = '';

    try {
      while (true) {
        const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs);
        if (done) break;

        sseBuffer += decoder.decode(value, { stream: true });
        if (sseBuffer.length > 1024 * 1024) {
          throw new Error('SSE pending line exceeded 1 MiB safety limit');
        }

        const lines = sseBuffer.split('\n');
        sseBuffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') continue;
          let chunk;
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          const delta = chunk?.choices?.[0]?.delta;
          if (typeof delta?.content === 'string') {
            contentText += delta.content;
          }
          if (typeof delta?.reasoning_content === 'string') {
            reasoningText += delta.reasoning_content;
          }
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }

    const strippedContent = stripThinkBlocks(contentText);
    if (strippedContent) return strippedContent;
    return stripThinkBlocks(reasoningText);
  } finally {
    clearTimeout(overallTimer);
    if (controller.signal.aborted) {
      response?.body?.cancel().catch(() => {});
    }
  }
}

export async function runOpenAICompatibleCascade({ providers, systemPrompt, userPrompt }) {
  let lastError = null;
  for (const p of providers) {
    if (!p?.apiKey) continue;
    const label = Array.isArray(p.models) ? `${p.name} (${p.models.join(', ')})` : `${p.name} (${p.model})`;
    console.log(`Sending PR diff to ${label}...`);
    try {
      const text = await callOpenAICompatibleStream({
        url: p.url,
        apiKey: p.apiKey,
        model: p.model,
        models: p.models,
        systemPrompt,
        userPrompt,
        maxTokens: p.maxTokens ?? 12288,
        idleTimeoutMs: p.idleTimeoutMs ?? 30000,
        overallTimeoutMs: p.overallTimeoutMs ?? 180000,
        extraHeaders: p.extraHeaders || {},
      });
      if (!text) {
        lastError = `Empty response from ${label}`;
        continue;
      }
      const { verdict, reason } = extractVerdict(text);
      if (!verdict) {
        console.warn(`${label} returned no valid verdict (${reason}); trying next provider.`);
        lastError = reason;
        continue;
      }
      return { reviewBody: text, provider: p.name, verdict };
    } catch (err) {
      lastError = err?.message || String(err);
      console.warn(`Provider ${label} failed: ${lastError}`);
    }
  }
  return { reviewBody: null, provider: null, verdict: null, lastError };
}

export async function postCommentWithRetry({ repo, prNumber, githubToken, body, maxAttempts = 4 }) {
  const url = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments`;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const ghRes = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${githubToken}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Reeler-CI',
        },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ body }),
      });

      if (ghRes.ok) {
        console.log(`Successfully posted review to PR #${prNumber} (attempt ${attempt})`);
        return true;
      }

      const errorText = await ghRes.text();
      console.warn(`GitHub API error posting comment (attempt ${attempt}/${maxAttempts}, HTTP ${ghRes.status}):`, errorText);

      const isTransient = ghRes.status === 429 || ghRes.status >= 500;
      if (!isTransient || attempt === maxAttempts) return false;
    } catch (err) {
      console.warn(`Network error posting comment (attempt ${attempt}/${maxAttempts}):`, err.message || err);
      if (attempt === maxAttempts) return false;
    }

    const backoffMs = Math.min(2000 * Math.pow(2, attempt - 1), 16000);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }
  return false;
}
