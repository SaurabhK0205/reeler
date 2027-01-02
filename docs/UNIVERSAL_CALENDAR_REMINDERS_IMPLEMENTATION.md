# Universal Calendar Reminder Export — Implementation Plan

## 1. Existing Architecture Discovered

- **Duration & Timezone (`src/utils/duration.ts`, `src/utils/timezone.ts`):**
  - `parseDuration(rawText, now, timeZone)` handles relative durations, `tomorrow`/`tonight`/`today`, weekday names, month-day dates, and `<offset> from|after <anchor>`. Exact 24h (`1 day`, `24h`, `1440m`, `86400s`) is clamped to `23h 58m` (`86,280s`) so 1-minute Cloudflare Cron triggers stay inside Meta's 24-hour window.
  - Month (`30d`) and year (`365d` missing) use fixed-day approximations rather than calendar arithmetic, and numeric `DD/MM/YYYY` vs `MM/DD/YYYY` (e.g. `12/01/2027`) silently assumes `DD/MM` without checking ambiguity.
- **DM Bot & Reminders (`src/services/metaInstagramBotService.ts`, `src/services/reminderWorker.ts`):**
  - Schedules beyond 24h (`isScheduleBeyond24Hours`) append a 24h policy notice and issue a Calendar Export link (`Add to Calendar`) rather than sending an outbound `notification_messages` opt-in card; passive `messaging_optins` token storage (`022_notification_tokens.sql`) remains intact.
  - Webhook deliveries are deduplicated and retried via `webhook_events` and `webhook_operation_checkpoints`.
- **Opaque Token & HTML Route Pattern (`src/services/vaultAuthService.ts`, `src/server.ts`, `src/worker.ts`):**
  - `vault_magic_tokens` stores `token_hash` (SHA-256 of `crypto.randomBytes` base64url token), `sender_id`, and `expires_at` with RLS enabled and privileges restricted to `service_role`.
  - `src/worker.ts` routes dynamic backend paths (`isDynamicBackendPath`) to the Node/Express handler (`src/server.ts`).

## 2. Proposed Architecture

1. **Database (`supabase/migrations/027_calendar_export_tokens.sql`, `schema.sql`, `src/types.ts`, `src/db/repository.ts`):**
   - Add `public.calendar_export_tokens` storing `token_hash TEXT PRIMARY KEY`, `saved_reel_id UUID NOT NULL REFERENCES public.saved_reels(id) ON DELETE CASCADE`, `instagram_sender_id TEXT NOT NULL`, `reminder_target_at TIMESTAMPTZ NOT NULL`, `timezone TEXT NOT NULL`, `event_uid TEXT NOT NULL`, `revoked_at TIMESTAMPTZ`, `expires_at TIMESTAMPTZ NOT NULL`, and `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`.
   - Update `delete_sender_data_atomic` in migration `027` and `schema.sql` to delete `calendar_export_tokens` for `p_sender_id` (alongside `ON DELETE CASCADE` from `saved_reels`).
   - Mirror `calendar_export_tokens` in `InMemoryStore` and `Repository` (`createCalendarExportToken`, `getCalendarExportTokenByHash`, `revokeCalendarExportTokensForReel`, `revokeCalendarExportTokensForSender`).
2. **Pure Utilities (`src/utils/duration.ts`, `src/utils/calendarExport.ts`):**
   - Extend `src/utils/duration.ts` with calendar-accurate month/year arithmetic in the user's IANA timezone (clamping end-of-month e.g. Jan 31 + 1m -> Feb 28/29, Feb 29 + 1y -> Feb 28), `<rel> at <time>`, `on the 12th`, `12 January 2027`, `January 12, 2027`, and explicit ambiguity detection (`isAmbiguousNumericDate`) for inputs like `12/01/2027` so the bot asks for clarification (`YYYY-MM-DD` or `Jan 12, 2027`).
   - Preserve the `23h 58m` clamp for exact `24h` / `1 day`.
   - Add `src/utils/calendarExport.ts` with RFC 5545 escaping, UTF-8 75-octet line folding, `CRLF` ICS generation (UTC `DTSTART`/`DTEND` so no `VTIMEZONE` block is required, `VALARM` `TRIGGER:PT0S`), strict HTTPS-only Instagram destination URL allowlisting (`sanitizeCalendarDestinationUrl` / `resolveSafeCalendarDestinationUrl`), and `URL`/`URLSearchParams` Google Calendar template URL generation (`calendar.google.com`).
3. **Service (`src/services/calendarExportService.ts`):**
   - Issues 256-bit (`32` random bytes, `base64url`) opaque tokens, stores SHA-256 hashes, revokes previous tokens for a reel when rescheduled, validates ownership + non-expired + non-revoked + non-deleted sender/item on lookup, and builds export view models + ICS payloads.
4. **Routes & Export Page (`src/server.ts`, `src/worker.ts`):**
   - Route `/calendar/*` through `isDynamicBackendPath` in `src/worker.ts`.
   - Serve `GET /calendar/reminder/:token` (mobile-first dark-obsidian Reeler export page with two primary CTAs: **Add to Google Calendar** and **Download Calendar Reminder (.ics)**) and `GET /calendar/reminder/:token.ics` (`text/calendar; charset=utf-8`, `attachment; filename="reeler-reminder.ics"`), with rate limiting, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `X-Robots-Tag: noindex, nofollow`.
5. **Instagram DM Copy (`src/services/metaInstagramBotService.ts`, `src/utils/reelMessages.ts`):**
   - For reminders strictly beyond 24h (`isScheduleBeyond24Hours`), issue a calendar export token and include a single `Add to Calendar: <APP_URL>/calendar/reminder/<token>` link within the 950-char limit (no em-dashes, no raw shortcodes, no claim that the event is already saved).

## 3. Security Model

- 256-bit `crypto.randomBytes(32)` opaque token; only SHA-256 hex digest is persisted.
- Export tokens are independent of `vault_magic_tokens` / `vault_sessions` and never authenticate Vault APIs.
- Lookup verifies `token.instagram_sender_id === reel.instagram_sender_id`, `revoked_at === null`, `expires_at > now`, and sender not deleted.
- Zero internal IDs, sender IDs, shortcodes, or raw Instagram captions are leaked in ICS/URLs or error responses.
- Token-bearing routes set `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `noindex, nofollow`.
- Destination URLs are strictly validated (HTTPS only, no credentials, no custom ports, explicit allowlist of official Instagram domains, or safe shortcode canonical fallback / omission).

## 4. Acceptance Criteria & Tests

- `tests/calendarExport.test.ts`: ICS RFC 5545 escaping/folding/CRLF/UTF-8/VALARM, Google Calendar URL encoding/timezone, 256-bit token auth/expiry/revocation/IDOR/deletion/reschedule, and end-to-end webhook -> DM -> export page -> ICS flow.
- `tests/durationTimezone.test.ts`: All relative, calendar-month/year, month-end, leap-year, DST, ISO, ambiguous numeric date, invalid date, and `23h 58m` clamp cases.
- `tests/schemaParity.test.ts` & `tests/pgConcurrency.test.ts`: Verify `027_calendar_export_tokens.sql` parity with `schema.sql` and atomic deletion cleanup.
