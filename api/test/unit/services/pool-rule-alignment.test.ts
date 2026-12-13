/**
 * Pool rules the console's pool (`AccountSwitchService.pool`, `poolView`) and
 * the launch pick (`projectPool`, `pickLaunchAccount`) must agree on (N-58).
 * The deltas kept on purpose are listed in provider-pool.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { ownedPoolPosition } from '../../../src/control-plane/streams/provider-leases.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { withPoolPositions } from '../../../src/routes/admin/accounts/drain.js';
import { ownedEmulation } from '../../../src/services/quota-emulation.js';
import { readQuotaPolicy } from '../../../src/services/quota-policy.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { storedRow } from '../../helpers/owner-rows.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { at, NOW, type Seed } from '../../helpers/pool-scenarios.js';
import type { Engine } from '../../../src/util/engine.js';

const closers: Array<() => void> = [];
function owner(seed: Seed) {
  const memory = memoryOwner(seed);
  closers.push(memory.close);
  return memory;
}

function account(engine: Engine, id: number, head: boolean) {
  return storedRow(schema.providerAccounts, { id, engine, label: `acct${id}@example.test`, state: 'enabled', payloadId: head ? 100 + id : null, reservePercent: 0, createdAt: at(-600), updatedAt: at(-600) });
}
function payload(engine: Engine, id: number) {
  return storedRow(schema.authPayloads, {
    id: 100 + id, accountId: id, engine, lastRefresh: at(-60), sha256: String(id).padStart(64, '0'), createdAt: at(-60),
    verificationState: 'verified', verificationCheckedAt: at(-1), credentialKind: 'oauth', accessExpiresAt: at(600),
  });
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});
afterAll(() => {
  vi.useRealTimers();
  closers.splice(0).forEach((close) => close());
});

describe('pool rules shared by the console and the launch pick', () => {
  it('counts an account without a head as unusable, as a launch does', async () => {
    // Account 2's head pointer is empty although a verified credential of it exists.
    const h = owner({ providerAccounts: [account('claude', 1, true), account('claude', 2, false)], authPayloads: [payload('claude', 1), payload('claude', 2)] });
    const pool = await new AccountSwitchService(h.db, testKeyring()).pool('claude');
    const headless = pool.find((a) => a.id === 2)!;
    expect(headless.verified).toBe(false);
    expect(headless.proven).toBe(false);
    expect(headless.proof_gap).toBe('account_unusable');
    expect(pool.find((a) => a.id === 1)!.verified).toBe(true);
    // The console row's pool position follows the same rule; the row keeps the newest credential's verdict.
    const rows = await withPoolPositions(h.db, await new ProviderAccountsService(h.db, testKeyring()).list('claude'), NOW);
    const row = rows.find((a) => a.id === 2)!;
    expect(row.verification_state).toBe('verified');
    expect(row.pool.usable).toBe(false);
    expect(rows.find((a) => a.id === 1)!.pool.usable).toBe(true);
  });

  it('scores a Kimi reading kept after a failed fetch at launch as the console does', async () => {
    // A failed fetch keeps the last reading and sets errorCode (kimi-usage.ts).
    const reading = (id: number, weekly: number, errorCode: string | null) =>
      storedRow(schema.kimiUsageSnapshots, { accountId: id, fiveHourUsedPercent: 10, fiveHourResetsAt: at(120), weeklyUsedPercent: weekly, weeklyResetsAt: at(3000), fetchedAt: at(-30), checkedAt: at(-1), errorCode });
    const h = owner({
      providerAccounts: [account('kimi', 1, true), account('kimi', 2, true)],
      authPayloads: [payload('kimi', 1), payload('kimi', 2)],
      kimiUsageSnapshots: [reading(1, 97, 'usage_failed'), reading(2, 20, null)],
    });
    const pool = await new AccountSwitchService(h.db, testKeyring()).pool('kimi');
    const launch = ownedPoolPosition(h.state.snapshot(), 'kimi', 1);
    expect(pool.find((a) => a.id === 1)!.score).toBe(97);
    expect(launch.score).toBe(97);
    expect(launch.weeklyResetsAt).toBe(at(3000));
    expect(launch.fiveHour).toBe(true);
  });

  it('reads an unlimited quota policy by one rule for scoring and for the emulated budget', async () => {
    // Valid JSON that the policy schema refuses (fields missing): not a policy, so not unlimited.
    const setting = (name: string, version: string) => storedRow(schema.versions, { name, version, updatedAt: at(-5) });
    const h = owner({
      providerAccounts: [account('claude', 1, true), account('claude', 2, true), account('claude', 3, true)],
      authPayloads: [payload('claude', 1), payload('claude', 2), payload('claude', 3)],
      versions: [
        setting('quota_policy_account_1', '{"unlimited":true}'),
        setting('quota_policy_account_2', JSON.stringify({ unlimited: true, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false })),
        setting('quota_policy_claude', '{"unlimited":true}'),
      ],
    });
    for (const id of [1, 2, 3]) {
      const policy = (await readQuotaPolicy(h.db, 'claude', id)).effective.unlimited;
      expect(ownedEmulation(h.state.snapshot(), 'claude', id).unlimited, `account ${id}`).toBe(policy);
      expect(ownedPoolPosition(h.state.snapshot(), 'claude', id).score === 0, `account ${id}`).toBe(policy);
    }
  });
});
