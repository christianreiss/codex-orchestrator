/**
 * Two accounts of one pool that hold the same grant: `grant_key` alone names no account (the
 * table's key is account and grant). Checked from the pace's advice to each of its readers.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryOwner, type MemoryOwner } from '../../../helpers/memory-owner.js';
import { hostBankedResets } from '../../../../src/services/banked-resets/host.js';
import { paceBankedAdvice } from '../../../../src/services/banked-resets/pace.js';
import { bankedAlerts, bankedPushData, bankedSourceKey } from '../../../../src/services/companion/banked-push.js';
import { ProviderAccountsService } from '../../../../src/services/provider-accounts.js';
import { readEnginePace, resetPaceCache, writeEnginePace } from '../../../../src/services/quota-pace/cache.js';
import { buildEnginePace, HOUR_MS, type PaceInput } from '../../../../src/services/quota-pace.js';

const NOW = Date.now();
const at = (h: number) => new Date(NOW + h * HOUR_MS).toISOString();
const GRANT = 'a'.repeat(64);

const account = (id: number) => ({
  id, engine: 'claude', state: 'enabled', label: `a${id}`, identityKey: null, mergedIntoAccountId: null, payloadId: null, generation: null,
  lastSelectedAt: null, createdAt: at(-900), updatedAt: at(-900),
});
const grantRow = (accountId: number, fableUsed: number) => ({
  accountId, grantKey: GRANT, engine: 'claude', label: 'Fable launch', kind: 'fable', clears: ['seven_day_overage_included'],
  percentUsed: { seven_day_overage_included: fableUsed }, resetsTotal: 1, resetsLeft: 1, startsAt: at(-48), endsAt: at(90 * 24),
  paused: 0, usableNow: 1, useRequiresLimit: 0, unavailableReason: null, source: 'host', hostId: 1, firstSeenAt: at(-24), lastSeenAt: at(-1),
});
const paceInput = (): PaceInput => ({
  engine: 'claude', now: NOW, target_percent: 95, mode: 'auto', strategy: 'reset_aware',
  accounts: [1, 8].map((id) => ({
    id, label: `a${id}`, state: 'enabled', verification_state: 'verified', unlimited: false, plan: null, sessions: 0, exhausted_until: null,
    long: { used_percent: 15, resets_at: at(120), limit_seconds: 604800, observed_at: at(0), history: [{ at: NOW - 30 * HOUR_MS, used: 15, resetsAt: NOW + 120 * HOUR_MS }] },
    short: null,
  })),
});

let owner: MemoryOwner;
/** One worker pass: the advice of the stored grants, cached with the pace. */
async function computePace(used: { 1: number; 8: number }) {
  owner = memoryOwner({ providerAccounts: [account(1), account(8)], providerBankedResets: [grantRow(1, used[1]), grantRow(8, used[8])] });
  const input = paceInput();
  const pace = buildEnginePace(input, null);
  const banked = await paceBankedAdvice(owner.db, input, pace, NOW);
  writeEnginePace('claude', { ...pace, ...(banked ? { banked } : {}) });
}

beforeEach(() => resetPaceCache());
afterEach(() => {
  resetPaceCache();
  owner.close();
});

describe('one grant on two accounts', () => {
  it.each([
    [{ 1: 0, 8: 80 }, { 1: 'hold', 8: 'use_now' }],
    [{ 1: 80, 8: 0 }, { 1: 'use_now', 8: 'hold' }],
  ] as const)('gives each account the advice of its own usage (%o)', async (used, states) => {
    await computePace(used);
    const text = (id: 1 | 8) => (states[id] === 'use_now' ? /^Worth using: Fable has used 80 %/ : /^Keep it: Fable has used 0 %/);

    // account_status and `clx status` (GET /auth/accounts).
    const host = await hostBankedResets(owner.db, [1, 8], readEnginePace('claude'), NOW);
    // The console, Needs you and the companion app (GET /admin/accounts).
    const listed = (await new ProviderAccountsService(owner.db, null as never).list('claude', { decryptBodies: false })) as unknown as Array<{
      id: number; banked_resets: { grants: Array<{ advice: { state: string; text: string } }> };
    }>;
    for (const id of [1, 8] as const) {
      const [grant] = host.accounts.get(id)!.grants;
      expect(grant!.advice, `host view of account ${id}`).toMatchObject({ state: states[id], text: expect.stringMatching(text(id)) });
      const advice = listed.find((a) => a.id === id)!.banked_resets.grants[0]!.advice;
      expect(advice, `listing of account ${id}`).toMatchObject({ state: states[id], text: expect.stringMatching(text(id)) });
    }
    expect(host.pool.recommendation).toMatch(/^Worth using: Fable has used 80 %/);
  });

  it.each([[{ 1: 0, 8: 80 }, 8], [{ 1: 80, 8: 0 }, 1]] as const)('pushes "use it now" for the advised account only (%o)', async (used, advised) => {
    await computePace(used);
    const alerts = await bankedAlerts(owner.db, [account(1), account(8)], NOW);
    expect(alerts.map((a) => [a.accountId, a.occasion])).toEqual([[advised, 'use_now']]);
    for (const id of [1, 8]) {
      const sourceKey = bankedSourceKey({ accountId: id, grantKey: GRANT, occasion: 'use_now' });
      const data = await bankedPushData(owner.db, { sourceKey }, account(id), NOW);
      if (id === advised) expect(data?.summary).toMatch(new RegExp(`^a${id}: Worth using: Fable has used 80 %`));
      else expect(data).toBeNull();
    }
  });
});
