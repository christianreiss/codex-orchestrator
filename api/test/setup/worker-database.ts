import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Points the worker at its own database, so database suites run in parallel.
 * Files that share a worker run one after another and share its database, which
 * is why a suite that changes the schema must restore it.
 *
 * The first file on a worker creates the schema, in a process of its own:
 * modules imported here would be cached and escape a suite's `vi.mock`. A file
 * named after the database records that it is ready.
 */
const { TEST_DB_RUN_PREFIX: prefix, TEST_DB_RUN_STATE: state, VITEST_POOL_ID: worker } = process.env;

if (prefix && state && worker) {
  const database = `${prefix}_w${worker}`;
  const marker = join(state, database);
  if (read(marker) !== 'ready') {
    // Recorded before it exists, so an interrupted setup is still dropped.
    writeFileSync(marker, 'creating');
    execFileSync(process.execPath, ['--import', 'tsx', 'test/setup/create-database.ts', database], {
      cwd: resolve(import.meta.dirname, '../..'),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    writeFileSync(marker, 'ready');
  }
  if (process.env.TEST_DATABASE_URL) {
    const url = new URL(process.env.TEST_DATABASE_URL);
    url.pathname = `/${database}`;
    process.env.TEST_DATABASE_URL = url.href;
  }
  process.env.DB_DATABASE = database;
}

function read(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}
