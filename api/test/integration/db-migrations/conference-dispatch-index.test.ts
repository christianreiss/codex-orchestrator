import { randomUUID } from 'node:crypto';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { afterAll, describe, expect, it } from 'vitest';
import { loadMigrations } from '../../../src/db/migrator.js';
import { getTestDb } from '../../helpers/test-db.js';

const handle = await getTestDb();

describe.skipIf(!handle)('conference dispatch reference index migration', () => {
  afterAll(async () => { await handle?.pool.end(); });

  it('upgrades twice and releases only members pointing at retired messages', async () => {
    const connection = await handle!.pool.getConnection();
    const database = 'conference_dispatch_' + randomUUID().replaceAll('-', '');
    const [current] = await connection.query<RowDataPacket[]>('SELECT DATABASE() AS name');
    try {
      await connection.query('CREATE DATABASE ??', [database]);
      await connection.query('USE ??', [database]);
      await connection.query('CREATE TABLE agent_bus_conference_members (id INT PRIMARY KEY, dispatch_message_id CHAR(36))');

      const retired = randomUUID(), active = randomUUID(), absent = randomUUID();
      const rows = Array.from({ length: 92 }, (_, n) => [n, null]);
      await connection.query('INSERT INTO agent_bus_conference_members VALUES ?', [rows]);
      const migration = (await loadMigrations()).find((m) => m.version === '0174')!;
      for (let run = 0; run < 2; run++) {
        for (const statement of migration.statements) await connection.query(statement);
        const [index] = await connection.query<RowDataPacket[]>(
          "SHOW INDEX FROM agent_bus_conference_members WHERE Key_name = 'idx_conference_member_dispatch_message'",
        );
        expect(index.map((row) => row.Column_name)).toEqual(['dispatch_message_id']);
        expect(index[0]?.Non_unique).toBe(1);
      }

      const release = 'UPDATE agent_bus_conference_members SET dispatch_message_id = NULL WHERE dispatch_message_id IN (?, ?)';
      const [plan] = await connection.query<RowDataPacket[]>('EXPLAIN ' + release, [retired, absent]);
      expect(plan[0]?.key).toBe('idx_conference_member_dispatch_message');
      const [empty] = await connection.query<ResultSetHeader>(release, [retired, absent]);
      expect(empty.affectedRows).toBe(0);

      await connection.query('UPDATE agent_bus_conference_members SET dispatch_message_id = ? WHERE id IN (1, 2)', [retired]);
      await connection.query('UPDATE agent_bus_conference_members SET dispatch_message_id = ? WHERE id = 3', [active]);
      const [removed] = await connection.query<ResultSetHeader>(release, [retired, absent]);
      expect(removed.affectedRows).toBe(2);
      const [remaining] = await connection.query<RowDataPacket[]>(
        'SELECT id, dispatch_message_id FROM agent_bus_conference_members WHERE dispatch_message_id IS NOT NULL',
      );
      expect(remaining).toEqual([{ id: 3, dispatch_message_id: active }]);
    } finally {
      await connection.query('USE ??', [current[0]!.name]);
      await connection.query('DROP DATABASE IF EXISTS ??', [database]);
      connection.release();
    }
  });
});
