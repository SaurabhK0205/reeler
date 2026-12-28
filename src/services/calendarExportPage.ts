import type { CalendarExportErrorReason, ResolvedCalendarExport } from './calendarExportService.ts';

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SHARED_STYLES = `/* Hallmark · custom obsidian calendar export | floor: tokenized, clip, instant focus-visible */
:root {
  --canvas: #010102;
  --surface-panel: #0d0e12;
  --surface-card: #121419;
  --surface-card-hover: #181b22;
  --hairline: rgba(255, 255, 255, 0.1);
  --hairline-strong: rgba(255, 255, 255, 0.18);
  --hairline-focus: #7b86f2;
  --ink-primary: #ffffff;
  --ink-secondary: #e2e8f0;
  --ink-muted: #94a3b8;
  --accent-linear: #5e6ad2;
  --accent-linear-hover: #4e5ac2;
  --accent-error-text: #ff7b87;
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", system-ui, sans-serif;
  --radius-lg: 16px;
  --radius-md: 10px;
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  overflow-x: clip;
  background-color: var(--canvas);
  color: var(--ink-primary);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

body {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 20px;
}

.export-shell {
  width: 100%;
  max-width: 440px;
  background-color: var(--surface-panel);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-lg);
  padding: 24px;
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 18px;
}

.brand-mark {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  background-color: var(--surface-card);
  border: 1px solid var(--hairline);
  color: var(--ink-primary);
  flex-shrink: 0;
}

.brand-name {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--ink-primary);
}

h1 {
  margin: 0 0 8px;
  font-size: 20px;
  line-height: 1.25;
  font-weight: 700;
  color: var(--ink-primary);
  overflow-wrap: break-word;
  min-width: 0;
}

.meta-list {
  margin: 16px 0 20px;
  padding: 14px 16px;
  background-color: var(--surface-card);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.meta-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.meta-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-muted);
}

.meta-value {
  font-size: 14px;
  font-weight: 500;
  color: var(--ink-secondary);
  overflow-wrap: anywhere;
}

.actions-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  min-height: 46px;
  padding: 12px 16px;
  border-radius: var(--radius-md);
  font-family: var(--font-sans);
  font-size: 15px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  transition: transform 80ms ease-out, background-color 140ms ease-out, border-color 140ms ease-out;
}

.btn:focus-visible, .source-link:focus-visible {
  outline: 2px solid var(--hairline-focus);
  outline-offset: 2px;
}

.btn:active {
  transform: scale(0.98);
}

.btn-primary {
  background-color: var(--accent-linear);
  border: 1px solid var(--accent-linear);
  color: var(--ink-primary);
}

.btn-primary:hover {
  background-color: var(--accent-linear-hover);
}

.btn-secondary {
  background-color: var(--surface-card);
  border: 1px solid var(--hairline-strong);
  color: var(--ink-primary);
}

.btn-secondary:hover {
  background-color: var(--surface-card-hover);
}

.note-copy {
  margin: 16px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--ink-muted);
}

.source-row {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--hairline);
}

.source-link {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-secondary);
  text-decoration: underline;
  text-underline-offset: 3px;
}

.error-msg {
  margin: 0;
  font-size: 14px;
  color: var(--ink-secondary);
}

.error-title {
  color: var(--accent-error-text);
}

@media (prefers-reduced-motion: reduce) {
  .btn {
    transition: none;
  }
  .btn:active {
    transform: none;
  }
}`;

function getErrorCopy(reason: CalendarExportErrorReason): { title: string; body: string } {
  switch (reason) {
    case 'expired':
      return {
        title: 'Calendar link expired',
        body: 'This calendar reminder link has expired. Message @er_reel_er on Instagram to schedule a new reminder.',
      };
    case 'revoked':
      return {
        title: 'Calendar link no longer active',
        body: 'This reminder was rescheduled or removed. Check your latest DM from @er_reel_er for an updated link.',
      };
    case 'unavailable':
      return {
        title: 'Saved item unavailable',
        body: 'The saved Instagram item for this reminder is no longer available.',
      };
    case 'invalid':
    default:
      return {
        title: 'Invalid calendar link',
        body: 'This calendar reminder link is invalid. Message @er_reel_er on Instagram to schedule a reminder.',
      };
  }
}

export function renderCalendarExportPage(data: ResolvedCalendarExport, rawToken: string): string {
  const safeMediaLabel = escapeHtml(`Saved Instagram ${data.mediaNoun}`);
  const safeCreator = data.creatorHandle ? escapeHtml(data.creatorHandle) : null;
  const safeCaption = data.captionSnippet ? escapeHtml(data.captionSnippet) : null;
  const safeTime = escapeHtml(data.formattedReminderTime);
  const safeZone = escapeHtml(data.timeZone);
  const safeGoogleUrl = escapeHtml(data.googleCalendarUrl);
  const safeIcsHref = escapeHtml(`/calendar/reminder/${encodeURIComponent(rawToken)}.ics`);
  const safeInstagramUrl = data.canonicalInstagramUrl
    ? escapeHtml(data.canonicalInstagramUrl)
    : null;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="robots" content="noindex,nofollow">
  <meta name="referrer" content="no-referrer">
  <title>Reeler | Add ${escapeHtml(data.mediaNoun)} Reminder to Calendar</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="export-shell">
    <div class="brand-row">
      <span class="brand-mark" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
          <line x1="16" y1="2" x2="16" y2="6"></line>
          <line x1="8" y1="2" x2="8" y2="6"></line>
          <line x1="3" y1="10" x2="21" y2="10"></line>
        </svg>
      </span>
      <span class="brand-name">REELER</span>
    </div>

    <h1>Save reminder to your calendar</h1>
    <p class="note-copy">Instagram limits automated DMs beyond 24 hours. Add this reminder to your calendar app so it alerts you on time.</p>

    <section class="meta-list" aria-label="Reminder details">
      <div class="meta-row">
        <span class="meta-label">Saved Item</span>
        <span class="meta-value">${safeMediaLabel}${safeCreator ? ` by ${safeCreator}` : ''}</span>
      </div>
      ${
        safeCaption
          ? `<div class="meta-row">
        <span class="meta-label">Caption</span>
        <span class="meta-value">${safeCaption}</span>
      </div>`
          : ''
      }
      <div class="meta-row">
        <span class="meta-label">Reminder Time</span>
        <span class="meta-value">${safeTime}</span>
      </div>
      <div class="meta-row">
        <span class="meta-label">Timezone</span>
        <span class="meta-value">${safeZone}</span>
      </div>
    </section>

    <div class="actions-stack">
      <a class="btn btn-primary" href="${safeGoogleUrl}" target="_blank" rel="noopener noreferrer">
        Add to Google Calendar
      </a>
      <a class="btn btn-secondary" href="${safeIcsHref}" download="reeler-reminder.ics">
        Download Calendar Reminder (.ics)
      </a>
    </div>

    <p class="note-copy">Opening Google Calendar or downloading the .ics file lets you review and save the event. Your calendar app may apply its own default alert settings.</p>

    ${
      safeInstagramUrl
        ? `<div class="source-row">
      <a class="source-link" href="${safeInstagramUrl}" target="_blank" rel="noopener noreferrer">
        Open original ${escapeHtml(data.mediaNoun)} on Instagram
      </a>
    </div>`
        : ''
    }
  </main>
</body>
</html>`;
}

export function renderCalendarErrorPage(reason: CalendarExportErrorReason): string {
  const copy = getErrorCopy(reason);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="robots" content="noindex,nofollow">
  <meta name="referrer" content="no-referrer">
  <title>Reeler | ${escapeHtml(copy.title)}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main class="export-shell">
    <div class="brand-row">
      <span class="brand-mark" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
          <line x1="16" y1="2" x2="16" y2="6"></line>
          <line x1="8" y1="2" x2="8" y2="6"></line>
          <line x1="3" y1="10" x2="21" y2="10"></line>
        </svg>
      </span>
      <span class="brand-name">REELER</span>
    </div>
    <h1 class="error-title">${escapeHtml(copy.title)}</h1>
    <p class="error-msg">${escapeHtml(copy.body)}</p>
  </main>
</body>
</html>`;
}
