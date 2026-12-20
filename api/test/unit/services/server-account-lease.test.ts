import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ServiceUnavailableError } from '../../../src/http/errors.js';
import { quotaReserveError } from '../../../src/services/account-reserve.js';
import { acquireServerAccount, type ServerAccountDeps } from '../../../src/services/server-account-lease.js';
import { mythosUnavailable } from '../../../src/services/model-entitlements.js';
import type { CanonicalPayloadRow } from '../../../src/services/runner-validation.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';

const owners: MemoryOwner[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
  vi.useRealTimers();
});

const f = vi.hoisted(() => ({ reserve: vi.fn(), flag: vi.fn(), limit: vi.fn(), unlimited: vi.fn() }));
vi.mock('../../../src/services/account-reserve.js', async (original) => ({
  ...(await original<typeof import('../../../src/services/account-reserve.js')>()),
  assertQuotaReserve: f.reserve,
  readAccountReserve: async () => 10,
}));
vi.mock('../../../src/services/quota-policy.js', () => ({
  readQuotaPolicy: async (_db: unknown, _engine: string, accountId: number) => ({ effective: { unlimited: f.unlimited(accountId) } }),
}));
vi.mock('../../../src/services/settings.js', () => ({
  SettingsService: class {
    getFlag = f.flag;
    getInt = f.limit;
  },
}));

const row = (id: number, accountId: number | null): CanonicalPayloadRow => ({
  id,
  accountId,
  lastRefresh: '2026-12-05T12:00:00Z',
  sha256: 'a'.repeat(64),
  body: '{}',
  engine: 'claude',
  createdAt: '2026-12-05T12:00:00Z',
  verificationState: 'verified',
  verificationCheckedAt: null,
});

const unavailable = () => new ServiceUnavailableError('No verified provider account available', 'account_unavailable');
const refusal = (accountId: number) =>
  quotaReserveError({ account_id: accountId, label: `A${accountId}`, reserve_percent: 10, used: 95, ceiling: 100, available_at: null });

/** A pool that hands out its accounts in order, honouring `exclude`, like `acquire`. */
function pool(ids: number[], leasable = ids.length) {
  const released: string[] = [];
  const picks: Array<{ id: number; exclude: readonly number[] }> = [];
  const accounts = {
    countLeasable: vi.fn(async () => leasable),
    acquire: vi.fn(async (_host: number, _engine: string, leaseId: string, _session: string, _threshold: number, _preferred: unknown, _mode: unknown, options: { exclude?: readonly number[] } = {}) => {
      const id = ids.find((candidate) => !(options.exclude ?? []).includes(candidate));
      if (id === undefined) throw unavailable();
      picks.push({ id, exclude: options.exclude ?? [] });
      return { account: { id, reservePercent: 10 }, session_id: leaseId };
    }),
    release: vi.fn(async (_host: number, _engine: string, leaseId: string) => {
      released.push(leaseId);
    }),
    heartbeat: vi.fn(async () => ({})),
    usage: vi.fn(async (_accountId: number): Promise<Record<string, unknown>> => ({})),
  };
  const validation = {
    resolveCanonicalPayload: vi.fn(async (_engine: string, accountId?: number) => row(100 + (accountId ?? 0), accountId ?? 7)),
    canonicalAuthFromPayload: vi.fn((r: CanonicalPayloadRow): Record<string, unknown> => ({ account: r.accountId })),
  };
  const owner = memoryOwner();
  owners.push(owner);
  const deps = { db: owner.db, accounts, validation } as unknown as ServerAccountDeps;
  return { deps, accounts, validation, released, picks };
}

beforeEach(() => {
  vi.resetAllMocks();
  f.reserve.mockResolvedValue(undefined);
  f.flag.mockResolvedValue(false);
  f.limit.mockResolvedValue(90);
  f.unlimited.mockReturnValue(false);
});

describe('acquireServerAccount', () => {
  it('leases a pool account and loads that account credential, not the head', async () => {
    const p = pool([2]);
    const lease = await acquireServerAccount(p.deps, 'claude');
    expect(lease).toMatchObject({ accountId: 2, auth: { account: 2 }, row: { id: 102 } });
    expect(p.accounts.acquire).toHaveBeenCalledWith(0, 'claude', expect.any(String), expect.any(String), 90, undefined, 'connection', {});
    expect(p.validation.resolveCanonicalPayload).toHaveBeenCalledWith('claude', 2);
    expect(p.released).toHaveLength(0);
    await lease!.release();
    await lease!.release();
    expect(p.accounts.release).toHaveBeenCalledTimes(1);
  });

  it('holds the lease until release, without renewing it', async () => {
    vi.useFakeTimers();
    const p = pool([2]);
    const lease = await acquireServerAccount(p.deps, 'claude');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(p.accounts.heartbeat).not.toHaveBeenCalled();
    expect(p.released).toHaveLength(0);
    await lease!.release();
    expect(p.released).toHaveLength(1);
  });

  it('moves past an account at its quota reserve to one with room', async () => {
    f.reserve.mockImplementation(async (_db: unknown, _engine: string, accountId: number) => {
      if (accountId === 1) throw refusal(1);
    });
    const p = pool([1, 2]);
    const lease = await acquireServerAccount(p.deps, 'claude');
    expect(lease?.accountId).toBe(2);
    expect(p.picks).toEqual([{ id: 1, exclude: [] }, { id: 2, exclude: [1] }]);
    expect(p.released).toHaveLength(1);
    await lease!.release();
  });

  it('answers the reserve refusal when every account is at its reserve', async () => {
    f.reserve.mockImplementation(async (_db: unknown, _engine: string, accountId: number) => {
      throw refusal(accountId);
    });
    const p = pool([1, 2]);
    await expect(acquireServerAccount(p.deps, 'claude')).rejects.toMatchObject({
      status: 429,
      code: 'quota_reserve',
    });
    expect(p.released).toHaveLength(2);
  });

  it('applies quota_hard_fail with the reserve-lowered limit per account', async () => {
    f.flag.mockResolvedValue(true);
    const p = pool([1, 2]);
    // 85 % is under the 90 % fleet limit but over the account's 80 % (10 % reserve).
    p.accounts.usage.mockImplementation(async (accountId: number) => (accountId === 1 ? { weekly_used_percent: 85 } : {}));
    const lease = await acquireServerAccount(p.deps, 'claude');
    expect(lease?.accountId).toBe(2);
    await lease!.release();
  });

  it('never stops an unlimited account at the limit, as on a host', async () => {
    f.flag.mockResolvedValue(true);
    f.unlimited.mockImplementation((accountId: number) => accountId === 1);
    const p = pool([1, 2]);
    p.accounts.usage.mockResolvedValue({ weekly_used_percent: 100 });
    const lease = await acquireServerAccount(p.deps, 'claude');
    expect(lease?.accountId).toBe(1);
    await lease!.release();
  });

  it('applies the hard limit to the canonical head of an install without a pool', async () => {
    f.flag.mockResolvedValue(true);
    const p = pool([], 0);
    p.accounts.usage.mockResolvedValue({ weekly_used_percent: 99 });
    await expect(acquireServerAccount(p.deps, 'claude')).rejects.toMatchObject({ code: 'quota_exhausted' });
    expect(p.accounts.usage).toHaveBeenCalledWith(7, 'claude');
  });

  it('skips an account whose Codex/Claude access has expired', async () => {
    const p = pool([1, 2]);
    const expired = { claudeAiOauth: { accessToken: 'sk-ant-oat01-x', refreshToken: 'r', expiresAt: Date.parse('2000-01-01T00:00:00Z') } };
    p.validation.canonicalAuthFromPayload.mockImplementation((r: CanonicalPayloadRow) =>
      r.accountId === 1 ? expired : { account: r.accountId },
    );
    const lease = await acquireServerAccount(p.deps, 'claude');
    expect(lease?.accountId).toBe(2);
    await lease!.release();
  });

  it('skips a Grok/Kimi account whose login must be renewed and asks the owner per account', async () => {
    const p = pool([1, 2]);
    const ensureFresh = vi.fn(async ({ accountId }: { accountId?: number }) => {
      if (accountId === 1) throw new ApiError('renew', { status: 401, code: 'kimi_login_required' });
      return { row: row(200, accountId ?? null), auth: { kimi_code: { access_token: 'a' } }, expires_at: '2026-12-05T13:00:00.000Z' };
    });
    const lease = await acquireServerAccount({ ...p.deps, owner: { ensureFresh } }, 'kimi', {
      minValiditySeconds: 900,
      kimiExpiresAt: true,
    });
    expect(ensureFresh).toHaveBeenLastCalledWith({ accountId: 2, minValiditySeconds: 900 });
    expect(lease?.auth).toEqual({ kimi_code: { access_token: 'a', expires_at: Date.parse('2026-12-05T13:00:00.000Z') / 1000 } });
    await lease!.release();
  });

  it('releases and rethrows an error that is not about the account', async () => {
    const p = pool([1, 2]);
    p.validation.resolveCanonicalPayload.mockRejectedValue(new Error('db down'));
    await expect(acquireServerAccount(p.deps, 'claude')).rejects.toThrow('db down');
    expect(p.picks).toHaveLength(1);
    expect(p.released).toHaveLength(1);
  });

  it('keeps the canonical head on an install without a leasable account', async () => {
    const p = pool([], 0);
    const lease = await acquireServerAccount(p.deps, 'claude');
    expect(p.accounts.acquire).not.toHaveBeenCalled();
    expect(p.validation.resolveCanonicalPayload).toHaveBeenCalledWith('claude', undefined);
    expect(f.reserve).toHaveBeenCalledWith(p.deps.db, 'claude', 7);
    expect(lease).toMatchObject({ accountId: 7, row: { id: 100 } });
  });

  it('refuses the head at its reserve on an install without a pool', async () => {
    f.reserve.mockRejectedValue(refusal(7));
    const p = pool([], 0);
    await expect(acquireServerAccount(p.deps, 'claude')).rejects.toMatchObject({ code: 'quota_reserve' });
  });
});

describe('acquireServerAccount for Claude Mythos', () => {
  it('asks the pool for a CVP-verified account only for a Mythos model', async () => {
    const p = pool([2]);
    await (await acquireServerAccount(p.deps, 'claude', { model: 'claude-mythos-5-2' }))!.release();
    expect(p.accounts.acquire).toHaveBeenLastCalledWith(0, 'claude', expect.any(String), expect.any(String), 90, undefined, 'connection', { model: 'claude-mythos-5-2' });
    await (await acquireServerAccount(p.deps, 'claude', { model: 'claude-opus-5-5' }))!.release();
    expect(p.accounts.acquire).toHaveBeenLastCalledWith(0, 'claude', expect.any(String), expect.any(String), 90, undefined, 'connection', {});
    // Another engine's backend never restricts (only Claude has the entitlement).
    await (await acquireServerAccount(p.deps, 'codex', { model: 'mythos' }))!.release();
    expect(p.accounts.acquire).toHaveBeenLastCalledWith(0, 'codex', expect.any(String), expect.any(String), 90, undefined, 'connection', {});
  });

  it('answers 503 account_unavailable when no CVP-verified account can take it', async () => {
    const p = pool([2]);
    p.accounts.acquire.mockRejectedValueOnce(mythosUnavailable());
    await expect(acquireServerAccount(p.deps, 'claude', { model: 'claude-mythos-5-2' }))
      .rejects.toMatchObject({ status: 503, code: 'account_unavailable', message: expect.stringContaining('CVP-verified') });
  });

  it('refuses a Mythos model without a pool rather than serve the canonical head', async () => {
    const p = pool([], 0);
    await expect(acquireServerAccount(p.deps, 'claude', { model: 'claude-mythos-5-2' })).rejects.toMatchObject({ status: 503, code: 'account_unavailable' });
    expect(p.validation.resolveCanonicalPayload).not.toHaveBeenCalled();
  });
});
