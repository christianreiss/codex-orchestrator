import mysql from 'mysql2/promise';
import { runMigrations } from '../../src/db/migrator.js';
import { readDbConfig } from '../helpers/test-db.js';

/** Creates the named database with the current schema. Run by `worker-database.ts`. */
const database = process.argv[2];
const config = readDbConfig();
if (!database || !config) throw new Error('usage: TEST_USE_DB=1 DB_*=… create-database.ts <name>');

const admin = await mysql.createConnection({ ...config, database: undefined });
try {
  await admin.query('DROP DATABASE IF EXISTS ??', [database]);
  await admin.query('CREATE DATABASE ??', [database]);
} finally {
  await admin.end();
}
const pool = mysql.createPool({ ...config, database });
try {
  await runMigrations(pool, { initSchema: true, appliedBy: 'worker-fixture' });
} finally {
  await pool.end();
}
