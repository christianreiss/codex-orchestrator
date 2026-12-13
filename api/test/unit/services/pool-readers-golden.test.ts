/**
 * Golden output of every reader of the account pool (AUTH-05), over generated
 * owner snapshots for all four engines: the launch pick (`acquireOwnedProvider`
 * with no, a soft, a hard preference and an exclusion), the quota position
 * the pick scores with, `AccountSwitchService.pool` / `poolView`, and
 * `poolQuotaState`. Recorded from the code before the pool projection was
 * introduced; a refactor of the pool readers must leave this file unchanged.
 *
 * `poolView().launch_account_id` is not recorded: it is meant to name the
 * account a launch would get and does not always (pool-launch-agreement.test.ts).
 *
 * Grok `poolQuotaState` is recorded only for readings whose score does not
 * depend on the billing period being known (a weekly or monthly period with
 * a fetch time, or no reading): the unknown-period case is the Grok window
 * drift, covered by its own test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { acquireOwnedProvider, drainOwnedProviders, ownedPoolPosition } from '../../../src/control-plane/streams/provider-leases.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { poolQuotaState } from '../../../src/services/quota-pool.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { NOW, scenarios, type Scenario, type Seed } from '../../helpers/pool-scenarios.js';
import type { Engine } from '../../../src/util/engine.js';

const closers: Array<() => void> = [];
function owner(seed: Seed) {
  const memory = memoryOwner(seed);
  closers.push(memory.close);
  return memory;
}

async function pick(seed: Seed, engine: Engine, threshold: number, preferred?: number, options: Parameters<typeof acquireOwnedProvider>[8] = {}) {
  const h = owner(seed);
  try {
    const lease = await acquireOwnedProvider(h.owner, 9, engine, 'golden-scope', 'g'.repeat(32), threshold, preferred, 'connection', options);
    return { account: lease.account.id, joined: lease.joined, proof_fallback: lease.proof_fallback ?? false };
  } catch (error) {
    return { error: (error as { code?: string }).code ?? String(error) };
  }
}

/** What a scenario's readers answer; JSON, so `undefined` fields drop out as they would on the wire. */
async function record(s: Scenario) {
  const limit = Number(s.seed.versions!.find((v) => v.name === 'quota_limit_percent')?.version ?? 95);
  const keyring = testKeyring();
  const read = owner(s.seed);
  const snapshot = read.state.snapshot();
  const positions = Object.fromEntries(s.ids.map((id) => [id, ownedPoolPosition(snapshot, s.engine, id)]));
  const quota = s.engine !== 'grok' || s.grokStable ? await poolQuotaState(read.db, s.engine, NOW) : 'not recorded';
  const svc = new AccountSwitchService(read.db, keyring);
  // Recorded when a listing retired removing accounts no lease holds; the provider drain worker
  // does that now (its obligation is due at once), so it runs where the listing used to.
  await drainOwnedProviders(read.owner);
  const pool = await svc.pool(s.engine);
  const view = async (bound: number | null) => {
    const v = await svc.poolView(s.engine, bound);
    // `launch_account_id` is left out: it disagrees with the launch pick in some
    // snapshots, which `pool-launch-agreement.test.ts` covers.
    return { headroom: v.headroom, bound_account_id: v.bound_account_id, recommendation: v.recommendation, accounts: v.accounts.map((a) => ({ id: a.id, drain: a.drain })) };
  };
  const views: Record<string, unknown> = { none: await view(null) };
  for (const id of s.ids) views[id] = await view(id);
  const acquire: Record<string, unknown> = { none: await pick(s.seed, s.engine, limit), exclude_1: await pick(s.seed, s.engine, limit, undefined, { exclude: [1] }) };
  for (const id of s.ids) {
    acquire[`soft_${id}`] = await pick(s.seed, s.engine, limit, undefined, { prefer: id });
    acquire[`hard_${id}`] = await pick(s.seed, s.engine, limit, id);
  }
  return JSON.parse(JSON.stringify({ engine: s.engine, positions, acquire, pool, views, quota }));
}

describe('pool readers golden output', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterAll(() => {
    vi.useRealTimers();
    closers.splice(0).forEach((close) => close());
  });

  it('answers the same for every generated snapshot of all four engines', async () => {
    const out: unknown[] = [];
    for (const s of scenarios()) {
      out.push(await record(s));
      closers.splice(0).forEach((close) => close());
    }
    // One scenario per line: a change shows which snapshot it is in.
    await expect(out.map((o) => JSON.stringify(o)).join('\n') + '\n').toMatchFileSnapshot('./__golden__/pool-readers.jsonl');
  }, 120_000);
});
