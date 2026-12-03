import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { invalidatePaceHistory, paceHistory } from '../../../src/services/quota-pace/history-cache.js';

const keyring = testKeyring();
const fixtures: MemoryOwner[] = [];
const make = (...seed: Parameters<typeof memoryOwner>) => {
  const h = memoryOwner(...seed);
  fixtures.push(h);
  return h;
};
afterEach(() => {
  for (const h of fixtures.splice(0)) h.close();
  vi.useRealTimers();
});

describe('owner pool read costs', () => {
  it('uses the owner host index for 100 hosts and never materializes their labels during policy evaluation', async () => {
    const hosts = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, fqdn: `h${i + 1}.test` }));
    const h = make({
      hosts,
      providerAccounts: [{ id: 8, engine: 'claude', state: 'enabled', label: 'test' }],
      providerAccountSessions: hosts.map((r) => ({
        id: `lease-${r.id}`,
        hostId: r.id,
        engine: 'claude',
        accountId: 8,
        ownershipMode: 'connection',
        scopeId: 'w',
      })),
    });
    const svc = new AccountSwitchService(h.db, keyring);
    const select = vi.spyOn(h.fake, 'select');
    const labels = vi.spyOn(svc, 'identity');
    await svc.evaluate('claude');
    expect(select).not.toHaveBeenCalled();
    expect(labels).not.toHaveBeenCalled();
    const admin = await svc.scopes('claude');
    expect(labels).toHaveBeenCalledTimes(1);
    expect(admin).toHaveLength(100);
    expect(admin.map((r) => r.host_fqdn)).toEqual(hosts.map((r) => r.fqdn));
    expect(select).not.toHaveBeenCalled();
  });

  it('shares one concurrent cold read per legacy Claude head, evaluates time afresh and replaces the metadata on rotation', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-03T10:00:00Z');
    vi.setSystemTime(now);
    const expiry = now + 3_600_000;
    const auth = (tier: string) =>
      encrypt(
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'fixture',
            refreshToken: 'fixture',
            expiresAt: expiry,
            subscriptionType: tier,
          },
        }),
        keyring,
      );
    const account = { id: 8, generation: 1, engine: 'claude', state: 'enabled', label: 'test', payloadId: 3 };
    const head = {
      id: 3,
      accountId: 8,
      engine: 'claude',
      generation: 1,
      sha256: 'a',
      verificationState: 'verified',
      verificationCheckedAt: new Date(now).toISOString(),
      createdAt: new Date(now).toISOString(),
      body: auth('max'),
    };
    const next = { ...head, id: 4, generation: 2, sha256: 'b', body: auth('pro') };
    const h = make({ providerAccounts: [account], authPayloads: [head, next] });
    const list = () => new ProviderAccountsService(h.db, keyring).list('claude');
    const sql = vi.spyOn(h.fake, 'select');
    const [[first]] = await Promise.all([list(), list(), list()]);
    expect(first).toMatchObject({
      proven: true,
      plan: { name: 'Max' },
      access_expires_at: new Date(expiry).toISOString(),
    });
    expect(sql).toHaveBeenCalledTimes(1);
    await mutateOwnerState(h.owner, {
      kind: 'test.verification',
      payload: null,
      prepare(ctx) {
        ctx.draft.upsert('authPayloads', {
          ...ctx.snapshot.table('authPayloads').get(3)!,
          verificationCheckedAt: new Date(now + 100).toISOString(),
        });
        return null;
      },
    });
    vi.setSystemTime(expiry + 1);
    expect((await list())[0]).toMatchObject({ proven: false, proof_gap: 'access_expired' });
    expect(sql).toHaveBeenCalledTimes(1);
    await mutateOwnerState(h.owner, {
      kind: 'test.rotate',
      payload: null,
      prepare(ctx) {
        ctx.draft.upsert('providerAccounts', {
          ...ctx.snapshot.accounts.get(8)!,
          payloadId: 4,
          generation: 2,
        });
        return null;
      },
    });
    expect((await list())[0]!.plan?.name).toBe('Pro');
    expect(sql).toHaveBeenCalledTimes(2);
  });

  it('loads one cold window, new arrivals only, rolls its usable anchor and reloads after retention or clock regression', async () => {
    const h = make({ providerAccounts: [{ id: 8, engine: 'claude', state: 'enabled' }] });
    const data = [
      { id: 1, fetchedAt: '01', used: 10 },
      { id: 2, fetchedAt: '03', used: null },
      { id: 3, fetchedAt: '04', used: 30 },
      { id: 4, fetchedAt: '08', used: 45 },
    ];
    const loads = vi.fn(async (afterId?: number) =>
      afterId === undefined ? data.slice(0, 4) : data.filter((p) => p.id > afterId),
    );
    const read = (since: string, id: number) =>
      paceHistory(h.db, 'claude:8', since, id, (p) => p.used !== null, loads);
    await Promise.all([read('02', 4), read('02', 4), read('02', 4)]);
    expect(loads.mock.calls).toEqual([[undefined]]);
    expect((await read('03', 4)).map((r) => r.id)).toEqual([1, 3, 4]);
    expect(loads).toHaveBeenCalledTimes(1);
    data.push({ id: 5, fetchedAt: '02', used: 20 }, { id: 6, fetchedAt: '06', used: 40 });
    expect((await read('03', 6)).map((r) => r.id)).toEqual([5, 3, 6, 4]);
    expect(loads.mock.calls).toEqual([[undefined], [4]]);
    expect((await read('07', 6)).map((r) => r.id)).toEqual([6, 4]);
    await read('01', 6);
    invalidatePaceHistory(h.db);
    await read('07', 6);
    expect(loads.mock.calls).toEqual([[undefined], [4], [undefined], [undefined]]);
  });
});
