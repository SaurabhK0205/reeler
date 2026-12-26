# Final Independent Review

- **Workspace:** `/Users/thismac/projects/reeler-full-audit`
- **Branch:** `fix/full-repo-audit-remediation`
- **HEAD SHA:** `b3101322588bf00f61b4fb8d402cd2ab066d188e` (`origin/staging`, tree-identical to `origin/main` `ec29480`)
- **Audit Mode:** Verification-only (no source, test, migration, or config edits made)
- **Date:** 2026-12-25
- **Reviewer:** Independent `research` subagent (`49610f03-8d33-49eb-9e7b-6ba1a19c8d6f`) + independent local verification

---

## Findings by Severity

### 1. [HIGH] PostgreSQL `READ COMMITTED` Race & `ON DELETE CASCADE` Data-Loss / FK-Failure Hazard in Creator Cleanup
- **Locations:**
  - `supabase/migrations/026_creator_cleanup_on_deletion.sql:51-57`
  - `schema.sql:39, 900-906`
  - `src/db/repository.ts:1004-1155` (`upsertCreator` + `upsertSavedReel`)
- **Root Cause:**
  1. **Cross-request FK violation (`23503`):** `Repository.upsertCreator` and `Repository.upsertSavedReel` execute in separate Supabase HTTP requests. If User B resolves an existing `creator_id = C`, then User A runs `delete_sender_data_atomic('userA')` (deleting User A's `saved_reels` and then deleting `creators(C)`), User B's subsequent `saved_reels` `INSERT` fails with foreign-key violation `23503`.
  2. **Concurrent `READ COMMITTED` `ON DELETE CASCADE` data loss:** `saved_reels.creator_id` declares `REFERENCES public.creators(id) ON DELETE CASCADE` (`schema.sql:39`). If User B has an uncommitted `INSERT INTO saved_reels (..., creator_id = C)` holding a `FOR KEY SHARE` lock on `creators(C)` when User A's `DELETE FROM public.creators c WHERE c.id = ANY(...) AND NOT EXISTS (...)` takes its `READ COMMITTED` snapshot, `NOT EXISTS` does not see User B's uncommitted row. `DELETE` blocks until User B commits; under PostgreSQL `EvalPlanQual`, the `NOT EXISTS` subplan is re-evaluated against the original snapshot (still `TRUE`), `creators(C)` is deleted, and `ON DELETE CASCADE` silently deletes User B's newly committed `saved_reels` row.
- **Remediation Recommendation:**
  - In `delete_sender_data_atomic`, lock candidate creator rows first in deterministic order (`PERFORM 1 FROM public.creators WHERE id = ANY(v_affected_creator_ids) ORDER BY id FOR UPDATE;`) so any in-flight `INSERT` holding `FOR KEY SHARE` commits before a fresh `READ COMMITTED` statement executes `DELETE FROM public.creators c WHERE c.id = ANY(v_affected_creator_ids) AND NOT EXISTS (...)`.
  - In `Repository.upsertSavedReel`, handle PostgreSQL `23503` on `creator_id` by re-running `upsertCreator` and retrying the `INSERT` (or move `upsertCreator` + `upsertSavedReel` into a single atomic RPC).

### 2. [MEDIUM] Broken `?key=` / `?vault_key=` URL Authentication Flow
- **Locations:**
  - `public/app.js:107-134, 171-185`
- **Root Cause:**
  - `setVaultAccessKey(key)` no longer stores `VAULT_KEY_STORAGE` in `localStorage` and only sets `hasCookieVaultSession = true` in memory, while `getVaultAccessKey()` always returns `''`.
  - However, the URL query handler at `public/app.js:171-185` still calls `setVaultAccessKey(keyFromUrl.trim())` and strips `?key=` / `?vault_key=` via `window.history.replaceState(...)` without calling `POST /api/auth/key/exchange` to mint the `HttpOnly` session cookie.
- **Reproduction:**
  - Opening `/?key=<valid_vault_key>` strips `?key=` from the URL, sets `hasCookieVaultSession = true` in memory with no session cookie, and causes `init()` (`vaultFetch('/api/session')`) to return `{ authenticated: false }`, leaving the user on the vault gate screen.
- **Remediation Recommendation:**
  - Exchange `keyFromUrl` via `POST /api/auth/key/exchange` during `init()` before `/api/session` (setting `hasCookieVaultSession = true` only after the exchange succeeds).

### 3. [LOW] `checkOtpCodeGuessAllowed` Fails Open on Database Error
- **Locations:**
  - `src/api/router.ts:407-425`
- **Details:** If `checkOtpCodeGuessAllowed` throws in Supabase mode, the error is logged and ignored rather than failing closed with `503` (while IP/subnet limiters still apply).
- **Remediation Recommendation:** Fail closed with `503` (releasing `req.otpRateLimitAttemptId` and `req.otpSubnetRateLimitAttemptId`) on DB failure, or document this explicitly as an intentional degraded-mode fallback.

### 4. [LOW] Stale Test Description in `tests/schemaParity.test.ts`
- **Location:** `tests/schemaParity.test.ts:106`
- **Details:** Title reads `matches migrations 001..024 catalogs` while actually verifying all `001..026` migrations dynamically.

---

## Independent Verification by Area

- **Database Security & Migration Parity:**
  - `025_lock_down_search_reels.sql` and `026_creator_cleanup_on_deletion.sql` are idempotent and match `schema.sql` across all catalog dimensions (`tables`, `columns`, `constraints`, `indexes`, `functions`, `policies`, `tableGrants`, `routineGrants`, `sequenceGrants`) on PostgreSQL 16.16.
  - Defect #1 (`READ COMMITTED` + `ON DELETE CASCADE` race) remains unresolved.
- **Authentication & Authorization:**
  - PIN gate middleware (`src/api/router.ts:116-143`) protects all vault data and mutation endpoints (exempting only `/health`, `/session`, `/instagram/webhook*`, `/auth/*`, and `REEL_META_SEGMENT_RE`).
  - `verifyPinVerifiedToken` binds `VAULT_PIN_COOKIE` to `principalKey` (`admin` or `user:<senderId>`).
  - `pinVerifyRateLimiter` enforces durable per-principal (`5 / 15m`) and per-IP (`10 / 15m`) limits across `/auth/pin/set`, `/auth/pin/verify`, and `/auth/pin/remove`.
  - `POST /api/auth/key/exchange` validates keys via `verifyVaultKeyDurable`, sets `HttpOnly; SameSite=Lax` cookies (`Secure` on HTTPS/hosted), and reports `pinEnabled` / `pinUnlocked`.
  - Legacy 3-part user tokens are rejected by default and unconditionally in `production` / `staging` / `RENDER` / `CF_PAGES`.
- **Frontend Security:**
  - `reeler_vault_key` is actively removed from `localStorage`; `vaultCrypto.js` and `index.html` introduce no new XSS or credential-storage sinks.
  - Defect #2 breaks `?key=` / `?vault_key=` URL login.
- **GitHub Actions CI/CD:**
  - `ai-code-review.yml` and `pr-agent.yml` use `pull_request` (no `pull_request_target`), gate external forks, check out trusted base/default branches with `persist-credentials: false` and SHA-pinned actions, avoid `${{ secrets.* }}` shell interpolation, fetch PR diffs strictly via GitHub REST API, neutralize `untrusted_pr_diff_*` delimiters, and fail closed on stale PR heads.
  - `codeql.yml` covers `src`, `public`, `scripts`, and `docs/metadata-relay-worker.js`.
- **Legacy Instagram API & Privacy:**
  - `InstagramActionClient` is disabled in hosted environments (`NODE_ENV` `production`/`staging`, `RENDER`, `CF_PAGES`) unless `ALLOW_LEGACY_IG_WEB_API === 'true'`.
  - `public/privacy.html` and `public/data-deletion.html` accurately disclose Cloudflare Workers, Supabase, Render staging, notification tokens, hashed PINs, `AES-GCM-256` client-encrypted notes, `watched` non-deletion behavior, orphaned creator cleanup, and security tombstones/revocations (flagging unfixed tombstone TTL for owner policy).
