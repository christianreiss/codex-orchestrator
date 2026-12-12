import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { runMigrations } from '../../src/db/migrator.js';
import { drizzle } from 'drizzle-orm/mysql2';
import * as schema from '../../src/db/schema.js';
import { loadTestEnv } from './test-keyring.js';
import type { Database } from '../../src/db/client.js';

/**
 * Lazy holder for a singleton test Drizzle client. Tests opt-in by calling
 * `getTestDb()`; without `TEST_USE_DB=1` plus `TEST_DATABASE_URL` (or DB_* env
 * vars) the function returns `null` so callers can `skipUnlessDb()` cleanly.
 *
 * `TestDb` is the same type the production `createDb()` returns so that
 * helpers + factories interop with both seamlessly.
 */
export type TestDb = Database;

interface TestDbHandle {
  db: TestDb;
  pool: mysql.Pool;
}

let cached: TestDbHandle | null | undefined = undefined;

/**
 * Parse TEST_DATABASE_URL if present; otherwise fall back to DB_HOST/DB_PORT/…
 * vars. Returns null if no DB config is available — tests should skip.
 *
 * `TEST_USE_DB=1` gates both branches: the integration suites issue destructive
 * DDL (they drop the migration ledger and drop indexes), so an ambient
 * `TEST_DATABASE_URL` must not be enough to make the plain `npm test` run reach
 * a real server. Inside a test run the database named here is the worker's own
 * (`test/setup/worker-database.ts`), so files may run in parallel.
 *
 * Exported so `test/fixtures/apply-schema-baseline.ts` resolves the target the
 * same way the suites do; a setup script that picked a different database than
 * the tests would be worse than none. That script applies
 * `src/db/baseline/schema.sql` — the same artifact `migrate.js --init-schema`
 * provisions a fresh installation from.
 */
export function readDbConfig(): mysql.PoolOptions | null {
  // Require an explicit signal so we don't accidentally hit production DB.
  if (process.env.TEST_USE_DB !== '1') return null;
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    try {
      const u = new URL(url);
      return {
        host: u.hostname || '127.0.0.1',
        port: u.port ? Number(u.port) : 3306,
        user: decodeURIComponent(u.username || 'root'),
        password: decodeURIComponent(u.password || ''),
        database: u.pathname.replace(/^\//, '') || 'codex_test',
        charset: 'utf8mb4',
        timezone: 'Z',
        dateStrings: true,
        decimalNumbers: true,
        connectionLimit: 4,
      };
    } catch {
      return null;
    }
  }
  // Fallback: only spin up if all DB_* are set with non-default test values.
  if (!process.env.DB_DATABASE || !process.env.DB_USERNAME) return null;
  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_DATABASE,
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: true,
    decimalNumbers: true,
    connectionLimit: 4,
  };
}

/**
 * The database the suite runs in. MySQL advisory locks are server-wide, so a
 * lock name must derive from it and not from a constant.
 */
export function testDatabaseName(): string {
  return String(readDbConfig()?.database ?? '');
}

/**
 * Returns a singleton test DB. Returns null when no DB is configured for tests.
 * Run loadTestEnv() side-effect to ensure encryption env is set.
 */
export async function getTestDb(): Promise<TestDbHandle | null> {
  if (cached !== undefined) return cached;
  loadTestEnv();
  const cfg = readDbConfig();
  if (!cfg) {
    cached = null;
    return null;
  }
  const pool = mysql.createPool(cfg);
  const db = drizzle(pool, { schema, mode: 'default' }) as TestDb;
  cached = { db, pool };
  return cached;
}

// A fresh schema (baseline plus all real migrations) took 352 s to create and
// 84 s to drop on a durable MySQL 8.4 Btrfs volume. Only fixture hooks use
// these budgets; application operations keep their own, shorter deadlines.
export const isolatedDbSetupTimeoutMs = 600_000;
export const isolatedDbTeardownTimeoutMs = 180_000;

/** For suites that need private database-wide state or a separately booted owner. */
export async function createIsolatedTestDb(purpose: 'names' | 'recovery' | 'slop' | 'connector' | 'work') {
  const config = readDbConfig();
  if (!config) throw new Error('isolated MySQL tests require TEST_USE_DB=1 and a test database');
  loadTestEnv();
  const prefix = String(config.database).replace(/[^a-z0-9_]/gi, '_').slice(0, 20);
  const database = `${prefix}_${purpose}_${randomUUID().replaceAll('-', '')}`;
  const admin = await mysql.createConnection({ ...config, database: undefined });
  try {
    await admin.query('CREATE DATABASE ??', [database]);
  } catch (cause) {
    await admin.end();
    throw cause;
  }
  const pool = mysql.createPool({ ...config, database });
  const close = async () => {
    try { await pool.end(); } finally {
      try { await admin.query('DROP DATABASE ??', [database]); } finally { await admin.end(); }
    }
  };
  try {
    await runMigrations(pool, { initSchema: true, appliedBy: purpose + '-fixture' });
    return { database, db: drizzle(pool, { schema, mode: 'default' }), pool, close };
  } catch (cause) {
    await close();
    throw cause;
  }
}
