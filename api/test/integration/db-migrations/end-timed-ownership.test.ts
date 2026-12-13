import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { loadMigrations } from '../../../src/db/migrator.js';
import { getTestDb } from '../../helpers/test-db.js';

const handle = await getTestDb();
const RETIRED_MODE_TABLES = ['workflow_run_tasks', 'coord_project_cards'] as const;
describe.skipIf(!handle)('migration 0196: claims from before connection ownership', () => {
  afterAll(async () => { await handle?.pool.end(); });

  it('ends timed claims, leaves connection claims alone and is a no-op when run again', async () => {
    const connection = await handle!.pool.getConnection();
    const ids = { timed: randomUUID(), held: randomUUID() };
    const [timed, held] = [ids.timed, ids.held];
    const mark = `mig-0196-${timed.slice(0, 8)}`;
    const one = async (query: string, id: string) => (await connection.query<RowDataPacket[]>(query, [id]))[0][0]!;
    try {
      // The rows only need the columns the migration reads. Migration 0197 dropped
      // the timed-claim columns, so recreate them for the duration of the test.
      await connection.query("SET SESSION sql_mode='', SESSION foreign_key_checks=0");
      for (const table of RETIRED_MODE_TABLES) await connection.query(`ALTER TABLE ${table} ADD COLUMN claim_ownership_mode VARCHAR(16) NULL`);
      for (const [id, mode] of [[timed, 'timed'], [held, 'connection']] as const) {
        const instance = mode === 'timed' ? null : randomUUID();
        await connection.query('INSERT INTO agent_resource_claims (id, session_id, request_id, state, ownership_mode) VALUES (?, ?, ?, \'active\', ?)', [id, id, id, mode]);
        await connection.query(
          `INSERT INTO workflow_run_tasks (id, run_id, task_id, status, claim_ownership_mode, claim_owner_address_id, claim_native_instance_id, version)
           VALUES (?, ?, ?, 'running', ?, ?, ?, 1)`, [id, id, mark, mode, randomUUID(), instance]);
        await connection.query(
          `INSERT INTO coord_project_cards (id, project_id, card_number, title, claimed_at, claim_ownership_mode, claim_native_instance_id)
           VALUES (?, 4000000000, ?, ?, '2026-10-01T00:00:00Z', ?, ?)`, [id, mode === 'timed' ? 1 : 2, mark, mode, instance]);
      }
      const migration = (await loadMigrations()).find((file) => file.version === '0196')!;
      let ended: unknown;
      for (let run = 0; run < 2; run++) {
        for (const statement of migration.statements) await connection.query(statement);
        expect(await one('SELECT state FROM agent_resource_claims WHERE id=?', timed)).toMatchObject({ state: 'released' });
        expect(await one('SELECT state FROM agent_resource_claims WHERE id=?', held)).toMatchObject({ state: 'active' });
        expect(await one('SELECT status, claim_owner_address_id AS owner, version FROM workflow_run_tasks WHERE id=?', timed))
          .toEqual({ status: 'uncertain', owner: null, version: 2 });
        expect(await one('SELECT status, version FROM workflow_run_tasks WHERE id=?', held)).toEqual({ status: 'running', version: 1 });
        const card = await one('SELECT claim_released_at AS released FROM coord_project_cards WHERE id=?', timed);
        expect(card.released).toEqual(ended ?? expect.any(String));
        ended = card.released;
        expect(await one('SELECT claim_released_at AS released FROM coord_project_cards WHERE id=?', held)).toEqual({ released: null });
      }
      const [indexes] = await connection.query<RowDataPacket[]>(
        `SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA=DATABASE() AND (INDEX_TYPE='FULLTEXT' OR INDEX_NAME IN ('idx_coord_project_cards_claim', 'idx_workflow_tasks_claim'))`);
      expect(indexes).toEqual([]);
    } finally {
      for (const table of ['agent_resource_claims', 'workflow_run_tasks', 'coord_project_cards'])
        await connection.query(`DELETE FROM ${table} WHERE id IN (?, ?)`, [timed, held]);
      for (const table of RETIRED_MODE_TABLES) {
        const [present] = await connection.query<RowDataPacket[]>(
          `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='claim_ownership_mode'`, [table]);
        if (present.length) await connection.query(`ALTER TABLE ${table} DROP COLUMN claim_ownership_mode`);
      }
      connection.destroy();
    }
  });
});
