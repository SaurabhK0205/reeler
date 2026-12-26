# Post-Merge Release & Deployment Checklist

- **Workspace:** `/Users/thismac/projects/reeler-full-audit`
- **Branch:** `fix/full-repo-audit-remediation`
- **Base / HEAD:** `b3101322588bf00f61b4fb8d402cd2ab066d188e` (`origin/staging`)

---

## A. Pre-Merge Checklist

- [x] **Final diff reviewed:** 28 tracked files + 11 untracked files verified (`git diff --check` clean, 0 staged files, 0 accidental secrets).
- [x] **Local CI suite verified:** `npm run lint` (`0` errors), `npm run typecheck` (`0` errors), `npm audit --audit-level=high` (`0` vulnerabilities), all 11 test suites (`REQUIRE_PG_TESTS=true` on PG 16.16, `0` failed, `0` skipped), 3× `tests/pgConcurrency.test.ts`, `node --check` on frontend JS, Prettier on all 7 modified `src/**/*.ts` files.
- [x] **Database migration review:** Migrations `025` and `026` + `schema.sql` parity verified on PG 16.16; runbook documented in `docs/DATABASE_MIGRATION_RUNBOOK.md`.
- [x] **Independent security review:** Completed (`044f37e9-ccec-4a18-a3e1-455c4d5791d8`) with verdict **PASS** (`0` remaining defects).
- [ ] **GitHub PR opened against `staging`:** Required by active ruleset `26794579` ("Protect main and staging (PR-only, owner approval)").
- [ ] **PR CI checks green on GitHub:** Confirm `CI` (`test` + `pg_concurrency`), `AI Code Reviewers`, `Qodo PR-Agent`, and `CodeQL` complete cleanly on the PR.
- [ ] **Sourcery review gate:** If Sourcery skips due to the 2,500-line Open Source PR limit, obtain explicit maintainer sign-off or run equivalent independent review before merging.
- [ ] **Owner approval & thread resolution:** Ruleset `26794579` requires `1` approving review (code owner) and all review threads resolved.
- [ ] **Merge conflict check:** Verify clean merge into `staging` with no conflicts.

---

## B. Post-Merge Checklist (Staging First, Then Production)

- [ ] **Confirm merged commit SHA:** Verify `origin/staging` (and later `origin/main`) reflects the squash/merge commit SHA.
- [ ] **Apply & verify migrations `025` and `026`:** Follow `docs/DATABASE_MIGRATION_RUNBOOK.md` on the target Supabase instance; verify `search_reels` grants, 4-arg `delete_sender_data_atomic`, and unchanged `saved_reels` counts.
- [ ] **Verify Worker configuration:** Confirm `ALLOW_LEGACY_VAULT_TOKENS="false"`, `ALLOW_INSECURE_WEBHOOK="false"`, `NODE_ENV`, `APP_URL`, `APP_TIMEZONE="Asia/Kolkata"`, `META_GRAPH_API_VERSION="v27.0"`, and `TRUST_PROXY="1"` in Cloudflare Workers bindings/secrets.
- [ ] **Verify health endpoint:** Confirm `GET /api/health` returns HTTP `200` with expected JSON runtime metadata.
- [ ] **Verify authentication flows:**
  - `POST /api/auth/key/exchange` sets `HttpOnly` cookie and rejects expired/legacy keys (`401`).
  - `?key=` / `?vault_key=` URL login exchanges cleanly, strips URL params, and syncs browser timezone via `PATCH /api/user/timezone`.
  - `vault` magic link (`/vault/unlock`) and `code` 6-digit OTP (`/api/auth/otp/verify`) succeed; OTP fails closed (`503`) if rate-limit RPC is unavailable.
  - Vault PIN verification enforces durable per-principal & per-IP limits.
- [ ] **Verify saved-reel ingestion & webhook processing:** Send a test reel DM -> confirm webhook accepts, saves reel, and schedules reminder.
- [ ] **Verify staging reminder dispatch:** Since `wrangler.jsonc` `env.staging` configures `"crons": []`, explicitly trigger the **deployed** staging Worker's scheduled handler (e.g., via a temporary staging test cron or Cloudflare dashboard trigger against the deployed staging service, not local `wrangler dev`) before promoting to production.
- [ ] **Verify batch archive import:** Upload a test Instagram `saved_posts.json` export -> confirm reels & creators import cleanly without errors.
- [ ] **Verify creator deletion & isolation:** Trigger `delete my data` on a test account -> confirm test sender's reels + orphan creators are deleted while shared creators and unrelated users' reels remain intact.
- [ ] **Verify logs & error rates:** Check Cloudflare Worker logs / Supabase logs for 0 unexpected `5xx` errors or `23503` failures.

---

## C. Deployment Distinctions & Known Limitations

| Stage | Status | What It Proves / Limitations |
|---|---|---|
| **Local tests (`npm test` + `REQUIRE_PG_TESTS=true`)** | **PASSED** | Proves application logic, auth, concurrency, and PG16 catalog parity locally against mocked/disposable dependencies. |
| **Wrangler dry-runs (`--dry-run` prod & staging)** | **PASSED** | Proves local Worker bundle compilation (`2273.10 KiB` / `423.81 KiB` gzip) and `wrangler.jsonc` schema validity only. **Not a remote deployment.** |
| **Cloudflare remote staging build** | **BLOCKED / UNVERIFIED HERE** | Prior baseline Cloudflare Workers Builds failure: `npx wrangler deploy --env staging` failed remotely with `✘ [ERROR] The name in your wrangler.jsonc file (reeler-staging) must match the name of your Worker`. Live Cloudflare build logs remain inaccessible from this environment; must be verified directly in Cloudflare dashboard after PR merge to `staging`. |
| **Actual Staging Deployment** | **NOT PERFORMED** | Must happen only after PR merge to `staging` and resolving/verifying the Cloudflare Worker name/build configuration. |
| **Actual Production Deployment** | **NOT PERFORMED** | Prohibited during audit/release-prep; promote `staging -> main` only after staging migration, deployment, and live smoke checks pass. |
