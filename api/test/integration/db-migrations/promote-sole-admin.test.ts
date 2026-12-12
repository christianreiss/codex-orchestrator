import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { loadMigrations } from '../../../src/db/migrator.js';
import { getTestDb } from '../../helpers/test-db.js';

const handle = await getTestDb();
describe.skipIf(!handle)('migration 0193: the only admin becomes the owner', () => {
  afterAll(async () => { await handle?.pool.end(); });
  type Account = [role: string, active: number];
  const cases: Array<[string, Account[], string[]]> = [
    ['one admin', [['admin', 1], ['viewer', 1]], ['owner', 'viewer']],
    ['one active admin beside an inactive one', [['admin', 0], ['admin', 1]], ['admin', 'owner']],
    ['several admins', [['admin', 1], ['admin', 1]], ['admin', 'admin']],
    ['an owner beside an admin', [['owner', 1], ['admin', 1]], ['owner', 'admin']],
    ['an inactive owner beside an admin', [['owner', 0], ['admin', 1]], ['owner', 'admin']],
    ['only an inactive admin', [['admin', 0]], ['admin']],
    ['no admin', [['viewer', 1]], ['viewer']],
    ['no account', [], []],
  ];
  it.each(cases)('%s', async (_name, accounts, expected) => {
    const migration = (await loadMigrations()).find((m) => m.version === '0193')!;
    const connection = await handle!.pool.getConnection();
    try {
      // Rolled back below, so the worker's other accounts stay.
      await connection.beginTransaction();
      await connection.query('DELETE FROM admin_users');
      for (const [index, [role, active]] of accounts.entries())
        await connection.query(
          `INSERT INTO admin_users (name, username, email, password_hash, access_level, active, created_at, updated_at) VALUES ('n', ?, ?, 'x', ?, ?, 'x', 'x')`,
          [`promote-${index}`, `promote-${index}@example.test`, role, active],
        );
      for (let run = 0; run < 2; run++) {
        for (const statement of migration.statements) await connection.query(statement);
        const [rows] = await connection.query<RowDataPacket[]>('SELECT access_level AS role FROM admin_users ORDER BY username');
        expect(rows.map((row) => row.role)).toEqual(expected);
      }
    } finally {
      await connection.rollback();
      connection.release();
    }
  });
});
