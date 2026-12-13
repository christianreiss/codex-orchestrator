import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { loadMigrations } from '../../../src/db/migrator.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sha256Hex } from '../../../src/security/hash.js';

const handle = await getTestDb();
describe.skipIf(!handle)('migration 0185: gateway key copy', () => {
  afterAll(async () => { await handle?.pool.end(); });
  it('drops the column, keeps the issued keys and is a no-op when run again', async () => {
    const connection = await handle!.pool.getConnection();
    const keyHash = sha256Hex(`drop-copy-${Date.now()}`);
    try {
      const migration = (await loadMigrations()).find((m) => m.version === '0185')!;
      const columns = async () => {
        const [rows] = await connection.query<RowDataPacket[]>(`SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'openai_api_keys'`);
        return rows.map((row) => row.name as string);
      };
      if (!(await columns()).includes('key_enc')) await connection.query('ALTER TABLE openai_api_keys ADD COLUMN key_enc LONGTEXT NULL');
      await connection.query(
        `INSERT INTO openai_api_keys (name, key_prefix, key_hash, key_enc, created_at) VALUES ('old', 'sk-cdx-', ?, 'sbox:v1:copy', '2026-01-01T00:00:00Z')`,
        [keyHash],
      );
      for (let run = 0; run < 2; run++) {
        for (const statement of migration.statements) await connection.query(statement);
        expect(await columns()).not.toContain('key_enc');
        const [rows] = await connection.query<RowDataPacket[]>('SELECT name, is_active FROM openai_api_keys WHERE key_hash = ?', [keyHash]);
        expect(rows).toEqual([{ name: 'old', is_active: 1 }]);
      }
    } finally {
      await connection.query('DELETE FROM openai_api_keys WHERE key_hash = ?', [keyHash]);
      connection.release();
    }
  });
});
