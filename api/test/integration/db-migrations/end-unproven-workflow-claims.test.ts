import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { loadMigrations } from '../../../src/db/migrator.js';
import { getTestDb } from '../../helpers/test-db.js';

const handle = await getTestDb();
describe.skipIf(!handle)('migration 0199: workflow claims 0.9.248 rewrote without a native instance', () => {
  afterAll(async () => { await handle?.pool.end(); });

  it('ends a held claim without a native instance id, leaves a proven claim alone and is a no-op when run again', async () => {
    const connection = await handle!.pool.getConnection();
    const [unproven, proven] = [randomUUID(), randomUUID()];
    const mark = `mig-0199-${unproven.slice(0, 8)}`;
    const one = async (id: string) =>
      (await connection.query<RowDataPacket[]>(
        'SELECT status, claim_owner_address_id AS owner, claim_session_id AS session, reason, version FROM workflow_run_tasks WHERE id=?', [id],
      ))[0][0]!;
    try {
      // The rows only need the columns the migration reads.
      await connection.query("SET SESSION sql_mode='', SESSION foreign_key_checks=0");
      // As every 0.9.248 start left a timed claim whose session had no native control row.
      for (const [id, instance] of [[unproven, null], [proven, randomUUID()]] as const)
        await connection.query(
          `INSERT INTO workflow_run_tasks (id, run_id, task_id, status, claim_owner_address_id, claim_session_id, claim_binding_generation, claim_native_instance_id, version)
           VALUES (?, ?, ?, 'running', ?, ?, 1, ?, 1)`, [id, id, mark, randomUUID(), randomUUID(), instance]);
      const migration = (await loadMigrations()).find((file) => file.version === '0199')!;
      for (let run = 0; run < 2; run++) {
        for (const statement of migration.statements) await connection.query(statement);
        expect(await one(unproven)).toEqual({
          status: 'uncertain', owner: null, session: null, reason: 'Claim from before connection ownership ended', version: 2,
        });
        expect(await one(proven)).toMatchObject({ status: 'running', owner: expect.any(String), version: 1 });
      }
    } finally {
      await connection.query('DELETE FROM workflow_run_tasks WHERE id IN (?, ?)', [unproven, proven]);
      connection.destroy();
    }
  });
});
