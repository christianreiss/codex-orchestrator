import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/mysql2';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import * as schema from '../../../src/db/schema.js';
import { getTestDb } from '../../helpers/test-db.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';

const handle = await getTestDb();

/** Every statement owner start sends, with its parameters. */
async function hydrationStatements(connection: PoolConnection) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  type Run = (query: string | { sql: string }, params?: unknown[]) => Promise<unknown>;
  const target = connection as unknown as Record<'query' | 'execute', Run>;
  const spies = (['query', 'execute'] as const).map((method) => {
    const run = target[method].bind(connection);
    return vi.spyOn(target, method).mockImplementation((query, params) => {
      statements.push({ sql: typeof query === 'string' ? query : query.sql, params: params ?? [] });
      return run(query, params);
    });
  });
  try {
    await hydrateOwnerState(drizzle(connection, { schema, mode: 'default' }), { epoch: randomUUID(), sequence: 0n });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return statements;
}

/** Plan rows that read a base table again for every outer row. A lookup into a materialized
 * set is fine; whether the server picks a good index per row depends on its statistics. */
async function dependentScans(connection: PoolConnection, statement: { sql: string; params: unknown[] }) {
  const [plan] = await connection.query<RowDataPacket[]>(`EXPLAIN ${statement.sql}`, statement.params);
  return plan.filter(
    (row) => String(row.select_type).startsWith('DEPENDENT') && !/^<(derived|subquery)/.test(String(row.table)),
  );
}

/**
 * The cost of owner start must not grow with history times live rows (N-82): the retention head
 * of every scope came from a subquery per scope over agent_scope_events, and every room delivery
 * scanned the bus messages.
 */
describe.skipIf(!handle)('owner start query plans', () => {
  afterAll(async () => {
    await handle?.pool.end();
  });

  it('reads scope retention heads without a subquery per scope', async () => {
    await runMigrations(handle!.pool, { appliedBy: 'owner-plan-test' });
    const connection = await handle!.pool.getConnection();
    try {
      const statements = (await hydrationStatements(connection)).filter((statement) =>
        statement.sql.includes('agent_scope_events'),
      );
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) expect(await dependentScans(connection, statement)).toEqual([]);
    } finally {
      connection.release();
    }
  });

  it('reads the room delivery working set without a scan of bus messages per delivery', async () => {
    await runMigrations(handle!.pool, { appliedBy: 'owner-plan-test' });
    const connection = await handle!.pool.getConnection();
    try {
      const statements = (await hydrationStatements(connection)).filter((statement) =>
        statement.sql.includes('from `agent_room_deliveries`'),
      );
      expect(statements).toHaveLength(1);
      expect(await dependentScans(connection, statements[0]!)).toEqual([]);
    } finally {
      connection.release();
    }
  });
});
