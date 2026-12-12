import type { RowDataPacket } from 'mysql2';
import { describe, expect, it } from 'vitest';
import { getTestDb, testDatabaseName } from '../helpers/test-db.js';

const handle = await getTestDb();

// Suites drop indexes and rewrite the migration ledger, so two files that run
// at the same time must not share a schema.
describe.skipIf(!handle)('the database of a test worker', () => {
  it('belongs to this run and this worker alone', async () => {
    const [rows] = await handle!.pool.query<RowDataPacket[]>('SELECT DATABASE() AS name');
    expect(rows[0]!.name).toBe(`${process.env.TEST_DB_RUN_PREFIX}_w${process.env.VITEST_POOL_ID}`);
    expect(testDatabaseName()).toBe(rows[0]!.name);
  });
});
