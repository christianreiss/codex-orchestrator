import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { accountRenewal, renewalDueAt, RENEWAL_OVERDUE_GRACE_MS, type RenewalInput } from '../../../src/services/account-renewal.js';
import {
  createAccountRefreshSpender,
  NATIVE_REFRESH_WINDOW_MS,
  recordRefreshSpendAttempt,
  refreshSpendAttemptFrom,
  refreshSpendAttemptKey,
  refreshSpendIntentKey,
  RENEWAL_UNAVAILABLE_FAILURES,
  type RefreshSpendIntent,
} from '../../../src/services/account-refresh-spend.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { enginePools, loginUnchecked, poolState, type AccountRow } from '../../../src/services/account-view.js';
import type { RunnerClient } from '../../../src/services/runner-client.js';

/**
 * The planned renewal of a resting Claude/Codex login (operator report 2026-12-15, account
 * Buffies): the access token lives 8 h, the server renews it about 10 min after expiry, and
 * until then the console showed a warning that nothing could clear. Before this change no
 * `renewal` existed: every one of these assertions failed.
 */
const MIN = 60_000;
// Buffies: access token expired 07:03.
const EXPIRED = Date.parse('2026-12-15T07:03:00Z');
const DUE = EXPIRED + NATIVE_REFRESH_WINDOW_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const base: RenewalInput = {
  engine: 'claude',
  state: 'enabled',
  usable: true,
  serverRenews: true,
  credentialKind: 'claude_oauth',
  accessExpiresAt: iso(EXPIRED),
  refreshExpiresAt: null,
  proofGap: 'access_expired',
  headPayloadId: 41,
  intent: null,
  attempt: null,
};
const fence = (state: RefreshSpendIntent['state'], basePayloadId = 41): RefreshSpendIntent => ({
  engine: 'claude', state, attempt_id: 'a', base_payload_id: basePayloadId, base_digest: 'd', base_generation: 1,
  candidate_payload_id: null, error_code: null, started_at: iso(DUE + MIN), updated_at: iso(DUE + MIN),
});

describe('accountRenewal', () => {
  it('is due one native refresh window after expiry, never earlier', () => {
    expect(NATIVE_REFRESH_WINDOW_MS).toBe(10 * MIN);
    expect(renewalDueAt(EXPIRED)).toBe(DUE);
    expect(accountRenewal(base, EXPIRED + 5 * MIN)).toEqual({ state: 'scheduled', due_at: iso(DUE), failure: null });
  });

  it('is scheduled from the proof margin before expiry, and overdue past due_at plus the grace', () => {
    // The proof lapses 15 min before expiry (`access_expired`): the planned renewal starts there.
    expect(accountRenewal(base, EXPIRED - 14 * MIN)?.state).toBe('scheduled');
    expect(accountRenewal(base, DUE + RENEWAL_OVERDUE_GRACE_MS)?.state).toBe('scheduled');
    expect(accountRenewal(base, DUE + RENEWAL_OVERDUE_GRACE_MS + 1)?.state).toBe('overdue');
  });

  it('reads recovering while hosts may still bring the refused login, never for another head', () => {
    const intent = { ...fence('recovering'), recover_until: iso(DUE + 12 * MIN) };
    expect(accountRenewal({ ...base, intent }, DUE + 3 * MIN)).toEqual({ state: 'recovering', due_at: iso(DUE + 12 * MIN), failure: null });
    // Also for an engine whose resting logins the worker does not renew: the wait is shown wherever a spend ran.
    expect(accountRenewal({ ...base, serverRenews: false, intent }, DUE + 3 * MIN)?.state).toBe('recovering');
    expect(accountRenewal({ ...base, headPayloadId: 42, intent }, DUE + 3 * MIN)?.state).not.toBe('recovering');
  });

  it('fails on a fence the spend never lifts, on the current head only', () => {
    expect(accountRenewal({ ...base, intent: fence('uncertain') }, DUE + 2 * MIN)).toMatchObject({ state: 'failed', failure: { code: 'unverifiable' } });
    expect(accountRenewal({ ...base, intent: fence('rotated') }, DUE + 2 * MIN)).toMatchObject({ state: 'failed', failure: { code: 'rotated_elsewhere' } });
    // A fence of an older head, or one that a retry continues (captured, idle), is no failure.
    expect(accountRenewal({ ...base, intent: fence('uncertain', 40) }, DUE + 2 * MIN)?.state).toBe('scheduled');
    expect(accountRenewal({ ...base, intent: fence('captured') }, DUE + 2 * MIN)?.state).toBe('scheduled');
    expect(accountRenewal({ ...base, intent: fence('idle') }, DUE + 2 * MIN)?.state).toBe('scheduled');
  });

  it('fails after an attempt that ran at or after due_at and cannot renew, or three unreachable runners in a row', () => {
    const attempt = (code: string, at: number, attempts = 1, payload = 41) => ({ payload_id: payload, code: code as never, reason: 'r', at: iso(at), attempts });
    expect(accountRenewal({ ...base, attempt: attempt('unverifiable', DUE + MIN) }, DUE + 2 * MIN)).toMatchObject({ state: 'failed', failure: { code: 'unverifiable', attempts: 1 } });
    expect(accountRenewal({ ...base, attempt: attempt('rotated_elsewhere', DUE) }, DUE + 2 * MIN)?.state).toBe('failed');
    // Before due_at an `unverifiable` is the spend's own "not yet" (access still valid): no failure.
    expect(accountRenewal({ ...base, attempt: attempt('unverifiable', DUE - MIN) }, DUE + 2 * MIN)?.state).toBe('scheduled');
    // A transient runner outage heals on the next attempt; the third in a row fails it.
    expect(accountRenewal({ ...base, attempt: attempt('runner_unavailable', DUE + MIN, RENEWAL_UNAVAILABLE_FAILURES - 1) }, DUE + 25 * MIN)?.state).toBe('overdue');
    expect(accountRenewal({ ...base, attempt: attempt('runner_unavailable', DUE + 20 * MIN, RENEWAL_UNAVAILABLE_FAILURES) }, DUE + 25 * MIN)).toMatchObject({ state: 'failed', failure: { code: 'runner_unavailable', attempts: 3 } });
    // A record of an older head is moot.
    expect(accountRenewal({ ...base, attempt: attempt('unverifiable', DUE + MIN, 1, 40) }, DUE + 2 * MIN)?.state).toBe('scheduled');
  });

  it('is null where the server does not renew the login', () => {
    const at = DUE;
    expect(accountRenewal({ ...base, serverRenews: false }, at)).toBeNull(); // a single account: a host renews it
    expect(accountRenewal({ ...base, engine: 'grok', credentialKind: 'grok_oauth' }, at)).toBeNull();
    expect(accountRenewal({ ...base, credentialKind: 'api_key' }, at)).toBeNull();
    expect(accountRenewal({ ...base, credentialKind: null }, at)).toBeNull();
    expect(accountRenewal({ ...base, state: 'paused' }, at)).toBeNull();
    expect(accountRenewal({ ...base, usable: false }, at)).toBeNull();
    expect(accountRenewal({ ...base, proofGap: 'check_stale' }, at)).toBeNull();
    expect(accountRenewal({ ...base, accessExpiresAt: null }, at)).toBeNull();
    expect(accountRenewal({ ...base, refreshExpiresAt: iso(at - MIN) }, at)).toBeNull();
  });
});

describe('attempt record', () => {
  let ctx: MemoryOwner | null = null;
  afterEach(() => {
    ctx?.close();
    ctx = null;
  });
  const fail = (code: 'runner_unavailable' | 'holder_present' | 'unverifiable', reason = 'runner unreachable') => ({ ok: false as const, code, reason });

  it('counts consecutive runner outages per head and never records a holder or an unconfigured runner', async () => {
    ctx = memoryOwner({ versions: [] });
    const read = () => refreshSpendAttemptFrom(ctx!.state.snapshot(), 9);
    await recordRefreshSpendAttempt(ctx.db, 9, 41, fail('holder_present', 'live claude lease on host 7'));
    await recordRefreshSpendAttempt(ctx.db, 9, 41, fail('runner_unavailable', 'auth runner is not configured'));
    await recordRefreshSpendAttempt(ctx.db, 9, 41, { ok: true });
    expect(read()).toBeNull();
    for (let i = 0; i < 5; i += 1) await recordRefreshSpendAttempt(ctx.db, 9, 41, fail('runner_unavailable'));
    expect(read()).toMatchObject({ payload_id: 41, code: 'runner_unavailable', attempts: RENEWAL_UNAVAILABLE_FAILURES });
    await recordRefreshSpendAttempt(ctx.db, 9, 42, fail('runner_unavailable'));
    expect(read()).toMatchObject({ payload_id: 42, attempts: 1 });
    const before = '2026-12-15T07:05:00.000Z';
    await recordRefreshSpendAttempt(ctx.db, 9, 42, fail('unverifiable', 'login carries no refresh token'), before);
    expect(read()).toMatchObject({ payload_id: 42, code: 'unverifiable', attempts: 1, at: before });
    // The same answer within 10 min is not written again; once the record is older, it is (so an
    // answer first given before due_at turns into a failure after it).
    await recordRefreshSpendAttempt(ctx.db, 9, 42, fail('unverifiable', 'login carries no refresh token'), '2026-12-15T07:10:00.000Z');
    expect(read()).toMatchObject({ at: before, attempts: 1 });
    await recordRefreshSpendAttempt(ctx.db, 9, 42, fail('unverifiable', 'login carries no refresh token'), '2026-12-15T07:16:00.000Z');
    expect(read()).toMatchObject({ at: '2026-12-15T07:16:00.000Z', attempts: 2 });
  });

  it('is written by the spender for the head the attempt was made on', async () => {
    ctx = memoryOwner({ versions: [], providerAccounts: [{ id: 9, engine: 'claude', state: 'enabled', label: 'Buffies', payloadId: 41, mergedIntoAccountId: null, generation: 1, createdAt: iso(EXPIRED), updatedAt: iso(EXPIRED) }] });
    const runner = { isConfigured: () => true, refreshClaude: vi.fn(), refreshCodex: vi.fn() } as unknown as RunnerClient;
    const spend = createAccountRefreshSpender({ db: ctx.db, keyring: testKeyring(), runner });
    // The account has no readable head (payload 41 is not stored): the spend answers `unverifiable`, recorded for head 41.
    expect(await spend('claude', 9)).toMatchObject({ ok: false, code: 'unverifiable' });
    expect(refreshSpendAttemptFrom(ctx.state.snapshot(), 9)).toMatchObject({ payload_id: 41, code: 'unverifiable', attempts: 1 });
    expect(runner.refreshClaude).not.toHaveBeenCalled();
  });
});

describe('listing: Buffies at rest in a Claude pool (GET /admin/accounts, companion)', () => {
  let ctx: MemoryOwner | null = null;
  beforeEach(() => vi.useFakeTimers({ now: EXPIRED + 5 * MIN, toFake: ['Date'] }));
  afterEach(() => {
    ctx?.close();
    ctx = null;
    vi.useRealTimers();
  });

  const body = (expiresAt: number) => encrypt(JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt } }), testKeyring());
  function seed(extraVersions: Record<string, unknown>[] = []) {
    const account = (id: number, label: string) => ({ id, engine: 'claude', state: 'enabled', label, identityKey: `identity-${id}`, providerEmail: null, mergedIntoAccountId: null, payloadId: 40 + id, generation: 1, lastSelectedAt: null, createdAt: iso(EXPIRED - 86_400_000), updatedAt: iso(EXPIRED - 86_400_000) });
    const payload = (id: number, expires: number) => ({
      id: 40 + id, accountId: id, engine: 'claude', lastRefresh: iso(expires - 8 * 3_600_000), sha256: String(id).padStart(64, '0'), sourceHostId: null, createdAt: iso(expires - 8 * 3_600_000),
      body: body(expires), verificationState: 'verified', verificationCheckedAt: iso(EXPIRED - 30 * MIN), verificationReason: null, generation: 1, sourceKind: 'runner',
      parentPayloadId: null, credentialKind: 'claude_oauth', fingerprintKid: null, accessFingerprint: null, refreshFingerprint: null, pairFingerprint: null,
      credentialIssuedAt: null, accessExpiresAt: iso(expires), refreshExpiresAt: null, supersededAt: null, purgeAfter: null,
    });
    return {
      versions: extraVersions,
      providerAccounts: [account(1, 'Buffies'), account(2, 'Bay')],
      authPayloads: [payload(1, EXPIRED), payload(2, EXPIRED + 6 * 3_600_000)],
    };
  }
  const rows = async () => (await new ProviderAccountsService(ctx!.db, testKeyring()).list()) as unknown as AccountRow[];

  it('reports the planned renewal, neutral and in no count', async () => {
    ctx = memoryOwner(seed());
    const list = await rows();
    const buffies = list.find((a) => a.id === 1)!;
    expect(buffies).toMatchObject({ login_health: 'unchecked', proof_gap: 'access_expired', renewal: { state: 'scheduled', due_at: iso(DUE), failure: null } });
    expect(list.find((a) => a.id === 2)!.renewal).toBeNull();
    const now = Date.now();
    expect(loginUnchecked(buffies, now)).toBe(false);
    expect(poolState(enginePools(list, now)[0]!)).toMatchObject({ code: 'ok', tone: 'ok' });
  });

  it('reads overdue by the clock and failed from a fence or a failed attempt', async () => {
    ctx = memoryOwner(seed());
    vi.setSystemTime(DUE + RENEWAL_OVERDUE_GRACE_MS + MIN);
    expect((await rows()).find((a) => a.id === 1)!.renewal?.state).toBe('overdue');
    ctx.close();
    ctx = memoryOwner(seed([{ name: refreshSpendIntentKey(1), version: JSON.stringify(fence('uncertain')), updatedAt: iso(DUE + MIN) }]));
    const fenced = await rows();
    expect(fenced.find((a) => a.id === 1)!.renewal).toMatchObject({ state: 'failed', failure: { code: 'unverifiable' } });
    expect(poolState(enginePools(fenced, Date.now())[0]!)).toMatchObject({ code: 'logins_unchecked', tone: 'warning', count: 1 });
    ctx.close();
    const outage = { payload_id: 41, code: 'runner_unavailable', reason: 'runner unreachable', at: iso(DUE + 20 * MIN), attempts: 3 };
    ctx = memoryOwner(seed([{ name: refreshSpendAttemptKey(1), version: JSON.stringify(outage), updatedAt: outage.at }]));
    expect((await rows()).find((a) => a.id === 1)!.renewal).toMatchObject({ state: 'failed', failure: { code: 'runner_unavailable', attempts: 3 } });
  });

  it('is null for an engine with one usable account: nothing renews it until a host uses it, and it stays neutral', async () => {
    const single = seed();
    single.providerAccounts = single.providerAccounts.slice(0, 1);
    single.authPayloads = single.authPayloads.slice(0, 1);
    ctx = memoryOwner(single);
    const list = await rows();
    expect(list[0]!.renewal).toBeNull();
    expect(loginUnchecked(list[0]!, Date.now())).toBe(false);
  });
});
