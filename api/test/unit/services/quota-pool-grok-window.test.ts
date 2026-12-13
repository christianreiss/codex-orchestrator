/**
 * The quota recovery scores a Grok account by its billing window like the
 * launch pick and the switch policy do (`grokPoolWindow`): a reading counts
 * whether or not its period is known, and whether or not it carries a fetch
 * time.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { ownedPoolPosition } from '../../../src/control-plane/streams/provider-leases.js';
import { poolHeadroom, poolQuotaState } from '../../../src/services/quota-pool.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { storedRow } from '../../helpers/owner-rows.js';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const open: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  open.splice(0).forEach((close) => close());
});

function grokPool(readings: Array<Partial<typeof schema.grokUsageSnapshots.$inferSelect>>) {
  const ids = readings.map((_, i) => i + 1);
  const memory = memoryOwner({
    providerAccounts: ids.map((id) => storedRow(schema.providerAccounts, { id, engine: 'grok', label: `g${id}`, state: 'enabled', payloadId: id, createdAt: at(-60), updatedAt: at(-60) })),
    authPayloads: ids.map((id) =>
      storedRow(schema.authPayloads, { id, accountId: id, engine: 'grok', lastRefresh: at(-60), sha256: String(id).padStart(64, '0'), createdAt: at(-60), verificationState: 'verified' }),
    ),
    grokUsageSnapshots: readings.map((r, i) => storedRow(schema.grokUsageSnapshots, { accountId: i + 1, checkedAt: at(-1), ...r })),
  });
  open.push(memory.close);
  return memory;
}

describe('poolQuotaState on Grok', () => {
  it('scores a reading of unknown period, or without a fetch time, like the launch pick', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const h = grokPool([
      { usedPercent: 97, periodType: null, periodResetsAt: at(3 * 24 * 60), fetchedAt: at(-2) },
      { usedPercent: 98, periodType: 'monthly', periodResetsAt: at(20 * 24 * 60), fetchedAt: null },
      { usedPercent: 40, periodType: 'weekly', periodResetsAt: at(3 * 24 * 60), fetchedAt: at(-2) },
    ]);
    const state = await poolQuotaState(h.db, 'grok', NOW);
    const snapshot = h.state.snapshot();
    expect(state.accounts.map((a) => [a.id, a.score])).toEqual([1, 2, 3].map((id) => [id, ownedPoolPosition(snapshot, 'grok', id).score]));
    expect(state.accounts.map((a) => a.score)).toEqual([97, 98, 40]);
    // Both nearly full accounts are at the 95 % limit: only the third has room.
    expect(poolHeadroom(state).map((a) => a.id)).toEqual([3]);
  });

  it('scores a monthly window as before', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const h = grokPool([{ usedPercent: 62, periodType: 'monthly', periodResetsAt: at(20 * 24 * 60), fetchedAt: at(-2) }]);
    expect((await poolQuotaState(h.db, 'grok', NOW)).accounts[0]).toMatchObject({ score: 62, used: 62 });
  });
});
