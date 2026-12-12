import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { readDbConfig } from '../helpers/test-db.js';

/**
 * Names this run's databases and drops them afterwards. The configured
 * database only supplies the prefix; it is neither read nor written, so one
 * server can serve several runs at the same time.
 */
export default function setup(): (() => Promise<void>) | undefined {
  const config = readDbConfig();
  if (!config) return undefined;
  const state = mkdtempSync(join(tmpdir(), 'orchestrator-test-databases-'));
  const prefix = String(config.database).replace(/[^a-z0-9_]/gi, '_').slice(0, 20);
  process.env.TEST_DB_RUN_PREFIX = `${prefix}_${randomBytes(4).toString('hex')}`;
  process.env.TEST_DB_RUN_STATE = state;
  return async () => {
    const admin = await mysql.createConnection({ ...config, database: undefined });
    try {
      for (const database of readdirSync(state)) await admin.query('DROP DATABASE IF EXISTS ??', [database]);
    } finally {
      await admin.end();
      rmSync(state, { recursive: true, force: true });
    }
  };
}
