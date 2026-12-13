import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import { getTestDb } from '../../helpers/test-db.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';

const handle = await getTestDb();

/**
 * The retention head each scope carries from owner start: the time of its oldest dispatched
 * event, or null. Pending events never count. Recorded before the head query was rewritten
 * (N-82); the expected values must not change.
 */
describe.skipIf(!handle)('scope retention heads at owner start', () => {
  afterAll(async () => {
    await handle?.pool.end();
  });

  it('carries the oldest dispatched event time of every scope, null without one', async () => {
    await runMigrations(handle!.pool, { appliedBy: 'owner-scope-heads-test' });
    const db = handle!.db;
    const scope = (name: string) => `${name}-${randomUUID()}`.slice(0, 36);
    const scopes = {
      empty: scope('empty'),
      pendingOnly: scope('pending'),
      olderPending: scope('older'),
      tied: scope('tied'),
      unordered: scope('unordered'),
    };
    const at = (day: number) => `2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    await db.insert(schema.agentScopes).values(
      Object.values(scopes).map((id, n) => ({
        id,
        scopeKey: `heads:${id}`,
        kind: 'project',
        title: 'heads',
        sequence: 10,
        createdAt: at(1 + n),
      })),
    );
    let sequence = 0;
    const event = (scopeId: string, day: number, dispatched: 0 | 1, id: string = randomUUID()) => ({
      id,
      scopeId,
      sequence: ++sequence,
      kind: 'chat',
      actor: 'agent:heads',
      requestId: randomUUID(),
      bodyEnc: 'x',
      dispatched,
      createdAt: at(day),
    });
    await db.insert(schema.agentScopeEvents).values([
      event(scopes.pendingOnly, 3, 0),
      event(scopes.pendingOnly, 4, 0),
      // A pending event older than every dispatched one is not the head.
      event(scopes.olderPending, 2, 0),
      event(scopes.olderPending, 9, 1),
      event(scopes.olderPending, 7, 1),
      // Three dispatched events share the oldest time; their ids order them.
      event(scopes.tied, 5, 1, 'ffffffff-0000-4000-8000-000000000000'),
      event(scopes.tied, 5, 1, '00000000-0000-4000-8000-00000000000a'),
      event(scopes.tied, 5, 1, '88888888-0000-4000-8000-000000000000'),
      event(scopes.tied, 6, 1),
      // Inserted newest first.
      event(scopes.unordered, 20, 1),
      event(scopes.unordered, 15, 1),
      event(scopes.unordered, 11, 1),
      event(scopes.unordered, 12, 0),
    ]);
    try {
      const { store } = await hydrateOwnerState(db, { epoch: randomUUID(), sequence: 0n });
      const table = store.snapshot().table('agentScopes');
      const heads = Object.fromEntries(
        Object.entries(scopes).map(([name, id]) => [name, table.get(id)?.oldestDispatchedAt]),
      );
      expect(heads).toEqual({
        empty: null,
        pendingOnly: null,
        olderPending: at(7),
        tied: at(5),
        unordered: at(11),
      });
      // An absent head is an explicit null, not a missing field: row sizes count it.
      for (const id of [scopes.empty, scopes.pendingOnly])
        expect(table.get(id)).toHaveProperty('oldestDispatchedAt', null);
    } finally {
      await db.delete(schema.agentScopeEvents).where(inArray(schema.agentScopeEvents.scopeId, Object.values(scopes)));
      await db.delete(schema.agentScopes).where(inArray(schema.agentScopes.id, Object.values(scopes)));
    }
  });
});
