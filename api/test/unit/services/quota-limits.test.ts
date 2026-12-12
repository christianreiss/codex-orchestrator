import { afterEach, describe, expect, it } from 'vitest';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { readQuotaControls } from '../../../src/routes/auth/index.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { acquireServerAccount, type ServerAccountDeps } from '../../../src/services/server-account-lease.js';
import { supervisorFixture } from '../../helpers/supervisor.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** One Claude account at `weekly` percent; `stored` are the `versions` rows of an operator who saved the quota mode. */
function install(weekly: number, stored: Record<string, string> = {}) {
  const now = new Date().toISOString();
  const reset = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const f = supervisorFixture('claude', {
    versions: Object.entries(stored).map(([name, version]) => ({ name, version, updatedAt: now })),
    providerAccounts: [{ id: 1, engine: 'claude', label: 'one', identityKey: 'identity-1', mergedIntoAccountId: null, state: 'enabled', payloadId: 11, generation: 1, lastSelectedAt: null, createdAt: now, updatedAt: now }],
    authPayloads: [{ id: 11, accountId: 1, engine: 'claude', verificationState: 'verified', verificationCheckedAt: now, createdAt: now }],
    providerAccountSessions: [],
    claudeUsageSnapshots: [{ id: 1, accountId: 1, hostId: null, source: 'statusline', fiveHourUsedPercent: 10, fiveHourResetsAt: reset, sevenDayUsedPercent: weekly, sevenDayResetsAt: reset, fetchedAt: now, createdAt: now }],
  } as unknown as StateSeed);
  closers.push(f.close);
  const accounts = new ProviderAccountsService(f.db, f.keyring);
  const deps = {
    db: f.db,
    accounts,
    validation: { resolveCanonicalPayload: async () => ({ id: 11, accountId: 1 }), canonicalAuthFromPayload: () => ({ account: 1 }) },
  } as unknown as ServerAccountDeps;
  const serverRun = async () => {
    const lease = await acquireServerAccount(deps, 'claude');
    await lease!.release();
    return lease!.accountId;
  };
  const host = () => readQuotaControls({ db: f.db } as never, false, 'claude', 1);
  return { serverRun, host };
}

describe('the same quota limits for hosts and server-side runs', () => {
  it('stops both at 95 % when nothing is stored', async () => {
    expect(await install(96).host()).toMatchObject({ quota_hard_fail: true, quota_limit_percent: 95 });
    await expect(install(96).serverRun()).rejects.toMatchObject({ code: 'quota_exhausted' });
    expect(await install(94).serverRun()).toBe(1);
  });

  it('keeps a stored warn-only mode: neither is stopped', async () => {
    const stored = { quota_hard_fail: '0', quota_limit_percent: '90' };
    expect(await install(96, stored).host()).toMatchObject({ quota_hard_fail: false, quota_limit_percent: 90 });
    expect(await install(96, stored).serverRun()).toBe(1);
  });

  it('uses the stored limit for both', async () => {
    const stored = { quota_hard_fail: '1', quota_limit_percent: '90' };
    expect(await install(92, stored).host()).toMatchObject({ quota_hard_fail: true, quota_limit_percent: 90 });
    await expect(install(92, stored).serverRun()).rejects.toMatchObject({ code: 'quota_exhausted' });
  });
});
