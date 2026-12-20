import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthTrafficVerifier } from '../../../src/services/auth-traffic-verification.js';
import type { Database } from '../../../src/db/client.js';
import type { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import type { CanonicalPayloadRow, RunnerValidationService } from '../../../src/services/runner-validation.js';

const f = vi.hoisted(() => ({ acquire: vi.fn(), release: vi.fn() }));
vi.mock('../../../src/services/server-account-lease.js', () => ({ acquireServerAccount: f.acquire }));

const ROW: CanonicalPayloadRow = {
  id: 41,
  accountId: 8,
  lastRefresh: '2026-12-05T12:00:00Z',
  sha256: 'a'.repeat(64),
  body: '{}',
  engine: 'claude',
  createdAt: '2026-12-05T12:00:00Z',
  verificationState: 'verified',
  verificationCheckedAt: null,
};

function verifier(db: object) {
  const runnerValidation = {
    resolveCanonicalPayload: vi.fn(async () => ({ ...ROW, id: 1, accountId: 1 })),
    canonicalAuthFromPayload: vi.fn(() => ({ head: true })),
  };
  const accounts = {} as ProviderAccountsService;
  const traffic = createAuthTrafficVerifier({
    db: db as Database,
    runnerValidation: runnerValidation as unknown as RunnerValidationService,
    engine: 'claude',
    pool: { accounts },
    reserveGuard: async () => {},
  });
  return { traffic, runnerValidation, accounts };
}

beforeEach(() => {
  vi.resetAllMocks();
  f.release.mockResolvedValue(undefined);
  f.acquire.mockResolvedValue({ accountId: 8, row: ROW, auth: { leased: 8 }, release: f.release });
});

describe('auth traffic verifier, pool mode', () => {
  it('serves the leased account and gives its lease back exactly once', async () => {
    const db = { select: () => ({}) };
    const { traffic, runnerValidation, accounts } = verifier(db);
    const snapshot = await traffic.getAuthSnapshot();
    expect(snapshot).toEqual({ leased: 8 });
    expect(f.acquire).toHaveBeenCalledWith(expect.objectContaining({ db, accounts, validation: runnerValidation }), 'claude', { accounts });
    expect(runnerValidation.resolveCanonicalPayload).not.toHaveBeenCalled();
    await traffic.releaseSnapshot(snapshot);
    await traffic.releaseSnapshot(snapshot);
    expect(f.release).toHaveBeenCalledTimes(1);
  });

  it('passes the request model to the lease (Claude Mythos takes only a CVP-verified account)', async () => {
    const { traffic, accounts } = verifier({ select: () => ({}) });
    await traffic.releaseSnapshot(await traffic.getAuthSnapshot({ model: 'claude-mythos-5-2' }));
    expect(f.acquire).toHaveBeenLastCalledWith(expect.anything(), 'claude', { accounts, model: 'claude-mythos-5-2' });
    await traffic.releaseSnapshot(await traffic.getAuthSnapshot({ model: null }));
    expect(f.acquire).toHaveBeenLastCalledWith(expect.anything(), 'claude', { accounts });
  });

  it('gives every request its own lease', async () => {
    const { traffic } = verifier({ select: () => ({}) });
    const first = await traffic.getAuthSnapshot();
    const second = await traffic.getAuthSnapshot();
    expect(first).not.toBe(second);
    await traffic.releaseSnapshot(first);
    expect(f.release).toHaveBeenCalledTimes(1);
    await traffic.releaseSnapshot(second);
    expect(f.release).toHaveBeenCalledTimes(2);
  });

  it('ignores snapshots it did not serve and never throws on a failed release', async () => {
    f.release.mockRejectedValue(new Error('owner down'));
    const { traffic } = verifier({ select: () => ({}) });
    await expect(traffic.releaseSnapshot({ foreign: true })).resolves.toBeUndefined();
    await expect(traffic.releaseSnapshot(await traffic.getAuthSnapshot())).resolves.toBeUndefined();
  });

  it('returns null when no account can serve on the legacy head path', async () => {
    f.acquire.mockResolvedValue(null);
    const { traffic } = verifier({ select: () => ({}) });
    expect(await traffic.getAuthSnapshot()).toBeNull();
  });

  it('keeps the canonical head for a test double without a query builder', async () => {
    const { traffic, runnerValidation } = verifier({});
    expect(await traffic.getAuthSnapshot()).toEqual({ head: true });
    expect(f.acquire).not.toHaveBeenCalled();
    expect(runnerValidation.resolveCanonicalPayload).toHaveBeenCalledWith('claude');
  });
});
