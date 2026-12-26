# Database Migration Release Runbook (Migrations 025 & 026)

- **Target Repository:** `SaurabhK0205/reeler`
- **Migrations Covered:**
  - `supabase/migrations/025_lock_down_search_reels.sql`
  - `supabase/migrations/026_creator_cleanup_on_deletion.sql`
- **Consolidated Schema:** `schema.sql` (verified catalog-identical to `001..026` on PostgreSQL 16.16)
- **Safety Rule:** **Do NOT execute against production or staging from an unapproved agent session.** Perform a verified backup/snapshot first.

---

## 1. Required Migration Order & Preconditions

Apply strictly in ascending numerical order:
1. `supabase/migrations/025_lock_down_search_reels.sql`
2. `supabase/migrations/026_creator_cleanup_on_deletion.sql`

### Preconditions
- Confirm migrations `001` through `024` have already been applied to the target database (specifically `024_admin_delete_unattributed_reels.sql` and the initial `search_reels(TEXT)` definition).
- Verify target database identity (project ref / host) before connecting; never reuse a stale shell `DATABASE_URL`.
- Confirm `psql` runs with `-v ON_ERROR_STOP=1`.

---

## 2. Backup Requirements

Before applying either migration to staging or production:
1. Take a pre-migration Supabase/PostgreSQL snapshot (or `pg_dump --format=custom` backup) and record its timestamp/ID.
2. Record pre-migration baseline counts (especially `saved_reels`, `creators`, and orphan `creators`) using the verification queries in Section 5.

---

## 3. Transactionality & Reapplication (Idempotency) Analysis

| Migration | Contents | Transactional (`BEGIN`/`COMMIT`) | Safely Reapplicable | Notes |
|---|---|---|---|---|
| `025_lock_down_search_reels.sql` | `REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM PUBLIC` + conditional `DO $$` `REVOKE` from `anon`/`authenticated` and `GRANT EXECUTE` to `service_role` | **Yes** (single DDL/DCL transaction) | **Yes** | Idempotent privilege statements guarded by `pg_roles` checks. Fails only if `public.search_reels(TEXT)` does not exist. |
| `026_creator_cleanup_on_deletion.sql` | `CREATE OR REPLACE FUNCTION public.delete_sender_data_atomic(TEXT, UUID DEFAULT NULL, TEXT DEFAULT NULL, BOOLEAN DEFAULT false)` | **Yes** (single DDL statement) | **Yes** | `CREATE OR REPLACE FUNCTION` replaces the function body atomically without dropping existing grants or table data. Does **not** backfill/delete historical orphan creators until `delete_sender_data_atomic` is called. |

> **Important Rollback Note:** Both `025` and `026` modify only function privileges and the function definition: they do **not** mutate rows at migration time. However, **once `delete_sender_data_atomic` from `026` executes at runtime and deletes orphaned `creators` rows, those deleted `creators` rows cannot be recovered without restoring from a database backup.**

---

## 4. Application Procedure

1. Verify target database identity:
   ```sql
   SELECT current_database(), current_user, version();
   ```
2. Capture pre-migration function definition (`024` baseline) so DDL rollback has the exact prior SQL:
   ```sql
   SELECT pg_get_functiondef('public.delete_sender_data_atomic(text,uuid,text,boolean)'::regprocedure);
   ```
3. Apply `025` inside an explicit transaction with `ON_ERROR_STOP=1`:
   ```bash
   psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 --single-transaction -f supabase/migrations/025_lock_down_search_reels.sql
   ```
4. Apply `026` inside an explicit transaction with `ON_ERROR_STOP=1`:
   ```bash
   psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1 --single-transaction -f supabase/migrations/026_creator_cleanup_on_deletion.sql
   ```

---

## 5. Post-Migration SQL Verification Queries

### A. Function Signatures, `SECURITY DEFINER`, and `search_path`
```sql
SELECT
  n.nspname AS schema_name,
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  pg_get_function_arguments(p.oid) AS full_args_with_defaults,
  p.prosecdef AS is_security_definer,
  p.proconfig AS config_settings
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('search_reels', 'delete_sender_data_atomic')
ORDER BY p.proname, identity_args;
```
Expected:
- `search_reels(text)`: `is_security_definer = false` (`SECURITY INVOKER` / `STABLE`, matching `schema.sql`), `config_settings = NULL`, `EXECUTE` restricted to `service_role`.
- `delete_sender_data_atomic(text, uuid, text, boolean)`: single overload, defaults `NULL, NULL, false`, `is_security_definer = true`, `search_path=public, pg_temp`.

### B. Function Privileges (`PUBLIC`, `anon`, `authenticated`, `service_role`)
```sql
SELECT
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
  CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END AS anon_exec,
  CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_exec,
  CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
       THEN has_function_privilege('service_role', p.oid, 'EXECUTE') END AS service_role_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('search_reels', 'delete_sender_data_atomic')
ORDER BY p.proname;
```
Expected: `public_exec = false`, `anon_exec = false`, `authenticated_exec = false`, `service_role_exec = true` for both functions.

### C. Creator Foreign-Key Constraints on `saved_reels`
```sql
SELECT
  conname,
  pg_get_constraintdef(oid) AS constraint_def
FROM pg_constraint
WHERE conrelid = 'public.saved_reels'::regclass
  AND contype = 'f';
```

### D. Saved-Reel Counts & Orphan Creators (Compare Before vs. After)
```sql
SELECT
  count(*) AS total_saved_reels,
  count(*) FILTER (WHERE instagram_sender_id IS NOT NULL AND instagram_sender_id <> '') AS attributed_reels,
  count(*) FILTER (WHERE instagram_sender_id IS NULL OR instagram_sender_id = '') AS unattributed_reels
FROM public.saved_reels;

SELECT count(*) AS total_creators FROM public.creators;

SELECT count(*) AS orphan_creators
FROM public.creators c
WHERE NOT EXISTS (
  SELECT 1 FROM public.saved_reels r WHERE r.creator_id = c.id
);
```
Expected immediately after applying `025` + `026`: `total_saved_reels`, `attributed_reels`, `unattributed_reels`, and `total_creators` are **unchanged** from pre-migration baseline.

### E. Relevant Indexes & RLS Policies
```sql
SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN ('saved_reels', 'creators', 'sender_deletion_tombstones', 'vault_token_revocations')
ORDER BY tablename, indexname;

SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('saved_reels', 'creators', 'sender_deletion_tombstones', 'vault_token_revocations')
ORDER BY tablename;

SELECT tablename, policyname, cmd, roles, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('saved_reels', 'creators', 'sender_deletion_tombstones', 'vault_token_revocations')
ORDER BY tablename, policyname;
```

### F. Runtime Verification of Creator Cleanup (Staging / Controlled Test Account Only)
1. Using a test sender ID (never another user's ID), save a reel by a unique test creator and confirm `saved_reels` + `creators` rows exist.
2. Save a reel by a **shared** creator across two test senders (`sender_A`, `sender_B`).
3. Trigger `delete my data` for `sender_A`:
   - Confirm `sender_A`'s `saved_reels` are deleted (`0` remaining).
   - Confirm the unique test creator row is deleted (`0` remaining).
   - Confirm the shared creator row **still exists** and `sender_B`'s `saved_reels` are untouched.

---

## 6. Rollback & Partial-Failure Recovery

- **If `025` fails mid-execution:** `--single-transaction` rolls back automatically. Re-check that `public.search_reels(TEXT)` exists with the expected signature.
- **If `026` fails mid-execution:** `--single-transaction` rolls back automatically; `delete_sender_data_atomic` remains at its prior `024` definition.
- **DDL Rollback of `025`:** Re-grant `EXECUTE` if required (not recommended unless an unexpected caller relies on non-`service_role` execution).
- **DDL Rollback of `026`:** Re-apply the `024` function definition captured in Section 4 Step 2 (or `supabase/migrations/024_admin_delete_unattributed_reels.sql`).
- **Data Recovery after runtime `026` execution:** Any `creators` rows deleted by `delete_sender_data_atomic` at runtime are permanently removed; recovery requires restoring from the pre-migration backup/snapshot.
