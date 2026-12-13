import { afterEach, describe, expect, it, vi } from 'vitest';
import { pruneSupersededAuth, retentionDeadline } from '../../../src/services/auth-generation-retention.js';
import { AUTH_HISTORY_RETENTION_DAYS } from '../../../src/services/auth-retention-rule.js';
import { authEntries, authPayloads, hostAuthStates } from '../../../src/db/schema.js';
import { memoryOwner, persisted, type MemoryOwner } from '../../helpers/memory-owner.js';

type Row = Record<string, unknown>;

const NOW = '2026-07-29T00:00:00.000Z';
const LONG_AGO = '2026-01-01T00:00:00.000Z';

/** A superseded row whose purge deadline is well behind `NOW`. */
function candidate(id: number): Row {
  return { id, accountId: null, engine: 'codex', generation: id, sourceKind: 'host', createdAt: LONG_AGO, accessExpiresAt: null, supersededAt: LONG_AGO, purgeAfter: LONG_AGO };
}

describe('auth generation retention', () => {
  it('starts the 180-day clock at supersession', () => {
    const superseded = '2026-07-20T10:00:00.000Z';
    expect(retentionDeadline(superseded)).toBe(
      new Date(Date.parse(superseded) + AUTH_HISTORY_RETENTION_DAYS * 86_400_000).toISOString(),
    );
  });

  it('rejects malformed supersession timestamps', () => {
    expect(() => retentionDeadline('not-a-date')).toThrow('invalid auth superseded_at');
  });
});

const owners: MemoryOwner[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
});

/** The ledger with one host observation and one legacy entry per payload. */
function ledger(payloads: Row[], seed: Record<string, Row[]> = {}) {
  const h = memoryOwner({
    authPayloads: payloads,
    hostAuthStates: payloads.map((row) => ({ hostId: row.id, engine: row.engine, payloadId: row.id, seenDigest: 'a'.repeat(64), seenAt: LONG_AGO })),
    authEntries: payloads.map((row) => ({ id: row.id, payloadId: row.id, target: 'api.openai.com', token: 'sealed', createdAt: LONG_AGO })),
    ...seed,
  });
  owners.push(h);
  const ids = (rows: readonly unknown[], key: string) => (rows as Row[]).map((row) => row[key] as number);
  return {
    ...h,
    execute: vi.spyOn(h.owner, 'execute'),
    /** Payload ids left in each stored table and in the owner's state: all five must agree. */
    left: () => {
      const snapshot = h.state.snapshot();
      return [
        ids(persisted(h.fake, authPayloads), 'id'),
        ids(persisted(h.fake, authEntries), 'payloadId'),
        ids(persisted(h.fake, hostAuthStates), 'payloadId'),
        ids(snapshot.table('authPayloads').all(), 'id'),
        ids(snapshot.table('hostAuthStates').all(), 'payloadId'),
      ];
    },
  };
}
const everywhere = (ids: number[]) => [ids, ids, ids, ids, ids];
const head = (engine: string, payloadId: number) => ({ engine, payloadId, generation: payloadId, updatedAt: LONG_AGO });

describe('pruneSupersededAuth', () => {
  it('deletes only rows whose purge deadline and supersession are behind now', async () => {
    const past = new Date(Date.parse(NOW) - 1).toISOString();
    const days = (count: number) => new Date(Date.parse(NOW) - count * 86_400_000).toISOString();
    const h = ledger([
      { ...candidate(1), purgeAfter: past, supersededAt: past },
      { ...candidate(2), purgeAfter: NOW },
      { ...candidate(3), supersededAt: NOW },
      { ...candidate(4), supersededAt: null },
      { ...candidate(5), purgeAfter: null },
      // Server-renewed engines: 7 days after supersession, whatever `purge_after` says.
      { ...candidate(6), engine: 'grok', accountId: 60, supersededAt: days(7), purgeAfter: '2027-01-01T00:00:00.000Z' },
      { ...candidate(7), engine: 'kimi', accountId: 70, supersededAt: new Date(Date.parse(days(7)) + 1).toISOString() },
    ], {
      providerAccounts: [
        { id: 60, engine: 'grok', label: 'Grok', state: 'enabled', payloadId: null, generation: 100, createdAt: LONG_AGO, updatedAt: LONG_AGO },
        { id: 70, engine: 'kimi', label: 'Kimi', state: 'enabled', payloadId: null, generation: 100, createdAt: LONG_AGO, updatedAt: LONG_AGO },
      ],
    });

    expect(await pruneSupersededAuth(h.db, NOW)).toBe(2);
    expect(h.left()).toEqual(everywhere([2, 3, 4, 5, 7]));
  });

  it('never deletes a payload referenced by a canonical head', async () => {
    // Every row is past its deadline, including both live canonical heads.
    const h = ledger([candidate(7), candidate(8), { ...candidate(9), engine: 'claude' }, candidate(10)], { authCanonicalHeads: [head('codex', 7), head('claude', 9)] });

    expect(await pruneSupersededAuth(h.db, NOW)).toBe(2);
    expect(h.left()).toEqual(everywhere([7, 9]));
  });

  it('caps the batch at the limit and excludes heads before the slice', async () => {
    const h = ledger([1, 2, 3, 4, 5, 6].map(candidate), { authCanonicalHeads: [head('codex', 2)] });

    // Slicing before the head filter would delete [1, 3] -- two rows, not three.
    expect(await pruneSupersededAuth(h.db, NOW, 3)).toBe(3);
    expect(h.left()).toEqual(everywhere([2, 5, 6]));
  });

  it('defaults the batch to the 500 the retention worker drains on', async () => {
    const h = ledger(Array.from({ length: 501 }, (_, index) => candidate(index + 1)));

    expect(await pruneSupersededAuth(h.db, NOW)).toBe(500);
    expect(h.left()).toEqual(everywhere([501]));
    expect(await pruneSupersededAuth(h.db, NOW)).toBe(1);
    expect(h.left()).toEqual(everywhere([]));
  });

  it('deletes host states, entries and payloads for one id set in one owner command', async () => {
    const h = ledger([4, 5].map(candidate));

    expect(await pruneSupersededAuth(h.db, NOW)).toBe(2);
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.left()).toEqual(everywhere([]));
  });

  it('keeps the owner state when the stored delete fails', async () => {
    const h = ledger([4, 5].map(candidate));
    const remove = h.fake.delete.bind(h.fake);
    h.fake.delete = (table) => {
      if (table === authPayloads) throw new Error('db down');
      return remove(table);
    };

    await expect(pruneSupersededAuth(h.db, NOW)).rejects.toThrow('db down');
    expect(h.state.snapshot().table('authPayloads').all().map((row) => row.id)).toEqual([4, 5]);
    expect(h.state.snapshot().table('hostAuthStates').all()).toHaveLength(2);
  });

  it('runs no owner command when nothing is eligible', async () => {
    const h = ledger([], { authCanonicalHeads: [head('codex', 3)] });

    expect(await pruneSupersededAuth(h.db, NOW)).toBe(0);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('runs no owner command when every eligible row is head-protected', async () => {
    const h = ledger([candidate(3)], { authCanonicalHeads: [head('codex', 3)] });

    expect(await pruneSupersededAuth(h.db, NOW)).toBe(0);
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.left()).toEqual(everywhere([3]));
  });
});

// A boot step: it runs after the migrations and before the owner is bound (server.ts).
