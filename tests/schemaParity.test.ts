import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execFileAsync = promisify(execFile);
const TEST_DB_URL = process.env.TEST_DATABASE_URL?.trim();
const REQUIRE_PG_TESTS = process.env.REQUIRE_PG_TESTS === 'true';

function withDbName(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function runPsql(dbUrl: string, sql: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'psql',
    [dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { maxBuffer: 4 * 1024 * 1024 }
  );
  return stdout.trim();
}

async function runPsqlFile(dbUrl: string, filePath: string): Promise<void> {
  await execFileAsync('psql', [dbUrl, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', filePath], {
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function snapshotCatalog(dbUrl: string): Promise<Record<string, string[]>> {
  const queries: Record<string, string> = {
    tables: `
      SELECT c.relname || '|rls=' || c.relrowsecurity::text || '|force=' || c.relforcerowsecurity::text
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY 1;
    `,
    columns: `
      SELECT table_name || '.' || column_name || '|' || data_type || '|' || udt_name || '|null=' || is_nullable || '|def=' || COALESCE(column_default, '')
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, column_name;
    `,
    constraints: `
      SELECT conrelid::regclass::text || '.' || conname || '|' || contype::text || '|' || pg_get_constraintdef(oid)
      FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace
      ORDER BY 1;
    `,
    indexes: `
      SELECT tablename || '.' || indexname || '|' || indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
      ORDER BY 1;
    `,
    functions: `
      SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|args=' || pg_get_function_arguments(p.oid) || '|secdef=' || p.prosecdef::text || '|cfg=' || COALESCE(array_to_string(p.proconfig, ','), '')
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1;
    `,
    policies: `
      SELECT tablename || '.' || policyname || '|' || cmd || '|' || COALESCE(array_to_string(roles, ','), '') || '|' || COALESCE(qual, '') || '|' || COALESCE(with_check, '')
      FROM pg_policies
      WHERE schemaname = 'public'
      ORDER BY 1;
    `,
    tableGrants: `
      SELECT table_name || '|' || grantee || '|' || string_agg(privilege_type, ',' ORDER BY privilege_type)
      FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
      GROUP BY table_name, grantee
      ORDER BY 1;
    `,
    routineGrants: `
      SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|' || g.grantee || '|' || string_agg(g.privilege_type, ',' ORDER BY g.privilege_type)
      FROM information_schema.role_routine_grants g
      JOIN pg_proc p ON p.proname = g.routine_name AND p.pronamespace = 'public'::regnamespace
      WHERE g.routine_schema = 'public' AND g.grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      GROUP BY p.proname, pg_get_function_identity_arguments(p.oid), g.grantee
      ORDER BY 1;
    `,
    sequenceGrants: `
      SELECT object_name || '|' || grantee || '|' || string_agg(privilege_type, ',' ORDER BY privilege_type)
      FROM information_schema.role_usage_grants
      WHERE object_schema = 'public' AND object_type = 'SEQUENCE' AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
      GROUP BY object_name, grantee
      ORDER BY 1;
    `,
  };

  const out: Record<string, string[]> = {};
  for (const [k, sql] of Object.entries(queries)) {
    const raw = await runPsql(dbUrl, sql);
    out[k] = raw ? raw.split('\n').filter(Boolean) : [];
  }
  return out;
}

test('PostgreSQL Schema Parity: consolidated schema.sql matches sequential migrations 001..026 catalogs', async (t) => {
  if (!TEST_DB_URL) {
    if (REQUIRE_PG_TESTS) {
      throw new Error('REQUIRE_PG_TESTS=true but TEST_DATABASE_URL is not configured');
    }
    t.skip('Set TEST_DATABASE_URL to run PostgreSQL catalog parity verification');
    return;
  }

  const dbAName = `reeler_parity_schema_${Date.now()}`;
  const dbBName = `reeler_parity_mig_${Date.now()}`;
  const dbAUrl = withDbName(TEST_DB_URL, dbAName);
  const dbBUrl = withDbName(TEST_DB_URL, dbBName);

  await runPsql(
    TEST_DB_URL,
    `DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;`
  );

  await runPsql(TEST_DB_URL, `CREATE DATABASE ${dbAName};`);
  await runPsql(TEST_DB_URL, `CREATE DATABASE ${dbBName};`);

  try {
    await runPsqlFile(dbAUrl, path.resolve('schema.sql'));

    const migrationsDir = path.resolve('supabase/migrations');
    const migrationFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    assert.ok(migrationFiles.length >= 26, 'Expected at least 26 sequential migration files');

    for (const file of migrationFiles) {
      await runPsqlFile(dbBUrl, path.join(migrationsDir, file));
    }

    const catA = await snapshotCatalog(dbAUrl);
    const catB = await snapshotCatalog(dbBUrl);

    for (const key of Object.keys(catA)) {
      assert.deepStrictEqual(
        catA[key],
        catB[key],
        `Catalog mismatch in "${key}" between schema.sql and sequential migrations 001..026`
      );
    }
  } finally {
    await runPsql(TEST_DB_URL, `DROP DATABASE IF EXISTS ${dbAName} WITH (FORCE);`).catch(() => {});
    await runPsql(TEST_DB_URL, `DROP DATABASE IF EXISTS ${dbBName} WITH (FORCE);`).catch(() => {});
  }
});
