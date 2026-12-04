import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { loadMigrations } from '../../../src/db/migrator.js';
import { getTestDb } from '../../helpers/test-db.js';

const handle = await getTestDb();
describe.skipIf(!handle)('migration 0178: provider account quota reserve', () => {
  afterAll(async () => { await handle?.pool.end(); });
  it('adds reserve_percent once, unsigned with default 0, and is a no-op when run again', async () => {
    const connection = await handle!.pool.getConnection();
    try {
      const migration = (await loadMigrations()).find((m) => m.version === '0178')!;
      expect(migration).toBeDefined();
      // Start from the schema before 0178; the migration puts the column back.
      const [present] = await connection.query<RowDataPacket[]>(`SELECT 1 FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_accounts' AND COLUMN_NAME = 'reserve_percent'`);
      if (present.length) await connection.query('ALTER TABLE provider_accounts DROP COLUMN reserve_percent');
      for (let run = 0; run < 2; run++) {
        for (const statement of migration.statements) await connection.query(statement);
        const [columns] = await connection.query<RowDataPacket[]>(`SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_accounts' AND COLUMN_NAME = 'reserve_percent'`);
        expect(columns).toHaveLength(1);
        expect(columns[0]).toMatchObject({ COLUMN_TYPE: 'tinyint unsigned', IS_NULLABLE: 'NO', COLUMN_DEFAULT: '0' });
      }
    } finally {
      connection.release();
    }
  });
});
