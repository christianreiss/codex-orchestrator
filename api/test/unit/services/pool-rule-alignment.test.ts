/**
 * Pool rules the console's pool (`AccountSwitchService.pool`, `poolView`) and
 * the launch pick (`projectPool`, `pickLaunchAccount`) must agree on (N-58).
 * The deltas kept on purpose are listed in provider-pool.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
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
  });
});
