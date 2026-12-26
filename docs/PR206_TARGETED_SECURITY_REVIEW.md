# PR #206 - Targeted Security Review

- **PR:** https://github.com/SaurabhK0205/reeler/pull/206
- **Base Commit Reviewed:** `449ceb3f69046b9dd2df346169f9f86668bd3cb9`
- **Isolated Worktree:** `/Users/thismac/projects/reeler-pr206-audit` (`investigate/pr206-targeted-remediation`)
- **Date:** 2026-12-26

---

## 1. Priority 1 - Vault Switching & Cookie Consistency Lifecycle Analysis

### Root Cause & Confirmed Vulnerability (Before Fix)
1. In `public/app.js` on `449ceb3f`, `vaultKeyForm` called `POST /api/auth/key/exchange` **immediately** on submission, which called `setVaultSessionCookie(res, rawKey, req)` and overwrote the browser's shared `HttpOnly` `reeler_vault_session` cookie to Vault B *before* the browser confirmed PIN unlock or completed switching.
2. **Scenario Matrix:**
   - **A (Successful switch):** `vaultOtpForm` called `commitAuthenticatedVaultKey(data.vaultKey)` directly without calling `/api/auth/key/exchange`, so OTP login/switch failed to set an `HttpOnly` session cookie under cookie-only auth (`getVaultAccessKey()` returns `''`).
   - **B (Valid exchange -> 503 PIN lookup):** Already mitigated in `449ceb3f` (`setVaultSessionCookie` moved after `hasVaultPinDurable`).
   - **C (Valid exchange -> User cancellation):** Cancelling via `cancelSwitchVault()` / `Escape` while `exchangeVaultKeyForCookie` was in-flight (or cancelling during Vault B's PIN prompt) left Vault A's DOM visible or locked while the browser's `HttpOnly` cookie now held Vault B. Subsequent API calls authenticated as Vault B.
   - **D (Invalid/expired URL key while Cookie A is valid):** `exchange` returns `401`, Cookie A is untouched, and `if (pinLocked || urlKeyExchangeError) return;` halts catalog loads so Vault A is not silently rendered under an error banner.
   - **E (Failed PIN verification during switch):** `commitAuthenticatedVaultKey` cleared Vault A before `promptAndVerifyVaultPin()`. If Vault B's PIN failed, Cookie B remained set in the browser.
   - **F (Switching between different PIN states):** Switching from PIN-enabled Vault A to non-PIN Vault B did not explicitly clear `reeler_pin_verified`.
   - **G (Concurrent vault-switch attempts):** Overlapping `exchangeVaultKeyForCookie` requests could commit the slower cookie out-of-order relative to `opGen`.

### Remediation Implemented (Two-Phase Exchange Commit)
- **`src/api/router.ts` & `src/services/vaultAuthService.ts`:**
  - `POST /api/auth/key/exchange` now supports `{ key, commit?: boolean, pin?: string }`.
  - Phase 1 (`commit: false`): validates the key and reports `{ pendingCommit: true, pinEnabled, pinUnlocked }` **without touching any cookie**.
  - Phase 2 (`commit: true`, optional `pin`): if `pinEnabled && !pinUnlocked` and `pin` is supplied, runs `pinVerifyRateLimiter` + `verifyVaultPinDurable` atomically *before* setting `reeler_vault_session` and `reeler_pin_verified` (invalid or rate-limited `pin` attempts never replace the existing cookie). Note: calling `{ commit: true }` without `pin` on a PIN-enabled vault sets the session cookie while leaving the session PIN-locked; the UI switch flow (`authenticateAndCommitKey`) always runs `commit: false` first and collects `pin` before calling `commit: true`.
  - `setVaultSessionCookie(..., { clearPinCookie: !pinEnabled || !pinUnlocked })` clears any stale `reeler_pin_verified` cookie when switching to a non-PIN vault.
- **`public/app.js`:**
  - Added `authenticateAndCommitKey(rawKey, opGen, signal)` used by **both** `vaultKeyForm` and `vaultOtpForm`: runs Phase 1 (`commit: false`), collects PIN if needed via `promptAndVerifyVaultPin(verifyFn)`, and disables `vaultGateCancelBtn` (`isCommittingVaultSwitch = true`) during the single atomic Phase 2 (`commit: true`) POST.
- **Regression Tests (`tests/vaultAuth.test.ts`):**
  - `Two-phase POST /api/auth/key/exchange preserves existing vault cookie on cancel, wrong PIN, or 503, and switches atomically on commit`.

---

## 2. Priority 2 - Nemotron PR Review Input Integrity Analysis

### Root Cause & Confirmed Vulnerability (Before Fix)
1. `.github/workflows/ai-code-review.yml` passed `PR_HEAD_SHA`, not `PR_BASE_SHA`.
2. `scripts/pr-review-router.mjs` (`fetchPrDiff` and `fetchChangedFiles`) queried the mutable PR endpoints (`/pulls/${prNumber}` and `/pulls/${prNumber}/files`) rather than an immutable commit comparison.
3. `scripts/nemotron-pr-review.mjs` exited `0` immediately when `chunks.length === 0`, **before** checking `isPrHeadCurrent` or checking whether `changedFiles.length > 0` (partial/truncated empty diff).

### Remediation Implemented
- **`.github/workflows/ai-code-review.yml`:** Passes `PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}`.
- **`scripts/pr-review-router.mjs`:** `fetchPrDiff` and `fetchChangedFiles` verify `isPrHeadCurrent` **before** fetching, fetch from immutable `/compare/${baseSha}...${headSha}` when `baseSha && headSha` are provided, and verify `isPrHeadCurrent` **after** fetching (in addition to pre-publish `isPrHeadCurrent`).
- **`scripts/nemotron-pr-review.mjs`:** On `chunks.length === 0`, fails closed (`exit 1`) if `changedFiles.length > 0` or if `isPrHeadCurrent` returns `false`.
- **Regression Tests (`tests/prReviewRouter.test.ts`):**
  - `PR Review Router: fetchPrDiff and fetchChangedFiles bind to immutable base...head SHA and fail closed on stale head or API errors` (covers immutable compare URL, stale head before fetch, moved head during fetch, API 500 error, and successful fetch).

---

## 3. False Positives & Verified Non-Issues (Nemotron Run `51931872899` on `449ceb3f`)

- **Nemotron chunk 3/13 (`449ceb3f` & `5e3f3ff`):** Claimed `setVaultSessionCookie` and `hasVaultPinDurable` were missing from `src/api/router.ts` imports. Verified **false positive** (both are imported at the top of `src/api/router.ts` outside chunk 3's diff hunks; `tsc --noEmit` passes with `0` errors).
- **Nemotron chunk 4/13 (`449ceb3f`):** Claimed `resolveInFlight()` / `untrackInFlightReelWrite()` in `Repository.upsertSavedReel` sat inside the per-iteration `finally` block. Verified **false positive** (`src/db/repository.ts:1517-1520` is the **outer** `finally` block outside the `for` retry loop). Also verified `InMemoryStore.deletedCreatorIds` IS populated at `deleteUserDataForSender`.
- **Nemotron chunk 11/13 (`449ceb3f`):**
  - Claimed `generateUserVaultKey` HMAC signature mismatch for timestamped tokens. Verified **false positive** (`tests/vaultAuth.test.ts` proves `generateUserVaultKey(senderId, issuedAt)` verifies cleanly in `verifyVaultKey`, `verifyOtp`, `consumeMagicTokenDurable`, and `/api/auth/key/exchange`).
  - Claimed `otpVerifyRateLimiter` mismatches durable vs in-memory increment semantics. Verified **false positive** (`router.ts` releases `req.otpRateLimitAttemptId` and `req.otpSubnetRateLimitAttemptId` on OTP success).
  - Claimed `025`/`026` lack root `schema.sql` updates. Verified **false positive** (`schema.sql` is updated in another chunk and `tests/schemaParity.test.ts` passes PG 16 catalog parity).
- **Valid minor items from Nemotron `51931872899` (fixed in isolated worktree):**
  - Chunk 1/13: Literal U+2014 em-dash in `docs/DATABASE_MIGRATION_RUNBOOK.md:40` (replaced with `:`).
  - Chunk 11/13: IPv4 octet `<= 255` validation missing in `getClientSubnet` (`src/services/vaultAuthService.ts`, fixed).
