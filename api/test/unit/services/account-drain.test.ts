import { afterEach, describe, expect, it, vi } from 'vitest';
import { supervisorFixture } from '../../helpers/supervisor.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { DEFAULT_ACCOUNT_POLICY, drainPulls, liveSwitchKey, readAccountPolicy, switchUrgent, writeAccountPolicy, writeLiveSwitch } from '../../../src/services/account-policy.js';
import { accountDrainKey, parseDrain } from '../../../src/services/account-drain/store.js';
import { autoDrainCandidate, drainView, drainViews, settleDrains, startAccountDrain, startAutoDrain, stopDrain, type DrainAccount } from '../../../src/services/account-drain.js';
import { autoDrainKey } from '../../../src/services/account-policy.js';
import type { StoredDrain } from '../../../src/services/account-drain/store.js';
import { recordQuotaExhaustion } from '../../../src/services/quota-exhaustion.js';
import { poolContinuePossible, poolHeadroom, poolQuotaState } from '../../../src/services/quota-pool.js';
import { readQuotaControls } from '../../../src/routes/auth/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { assertQuotaReserve } from '../../../src/services/account-reserve.js';
import { acquireOwnedProvider } from '../../../src/control-plane/streams/provider-leases.js';
import { withAccountDrains, withPoolPositions } from '../../../src/routes/admin/accounts/drain.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';

const HOST = 94251;
const A = 1;
const B = 2;
const HOUR = 3_600_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

interface Reading { short: number; weekly: number; weeklyReset?: string; period?: string | null }

/** Two Claude (or Codex) accounts, one scope of the fixture host bound to A six hours ago. */
function pool(options: { engine?: 'claude' | 'codex' | 'grok' | 'kimi'; a?: Reading; b?: Reading; mode?: 'auto' | 'manual'; strategy?: 'balanced' | 'exhaust' | 'reset_aware'; extraVersions?: { name: string; version: string }[]; reserveB?: number } = {}) {
  const engine = options.engine ?? 'claude';
  const now = new Date().toISOString();
  const weeklyReset = at(72 * HOUR);
  const claude = (id: number, accountId: number, r: Reading) => ({
    id, accountId, hostId: HOST, source: 'statusline',
    fiveHourUsedPercent: r.short, fiveHourResetsAt: at(2 * HOUR),
    sevenDayUsedPercent: r.weekly, sevenDayResetsAt: r.weeklyReset ?? weeklyReset,
    fetchedAt: now, createdAt: now,
  });
  const codex = (id: number, accountId: number, r: Reading) => ({
    id, accountId, status: 'ok', fetchedAt: now,
    primaryUsedPercent: r.short, primaryResetAt: at(2 * HOUR), primaryLimitSeconds: 18000,
    secondaryUsedPercent: r.weekly, secondaryResetAt: r.weeklyReset ?? weeklyReset, secondaryLimitSeconds: 604800,
  });
  const grok = (accountId: number, r: Reading) => ({
    accountId, usedPercent: r.weekly, periodType: r.period === undefined ? 'weekly' : r.period, periodResetsAt: r.weeklyReset ?? weeklyReset,
    shared: 0, fetchedAt: now, checkedAt: now, errorCode: null,
  });
  const a = options.a ?? { short: 20, weekly: 40 };
  const b = options.b ?? { short: 10, weekly: 50 };
  const f = supervisorFixture(engine, {
    versions: [
      { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
      ...(options.mode || options.strategy
        ? [{ name: `account_policy_${engine}`, version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, mode: options.mode ?? 'auto', strategy: options.strategy ?? 'balanced' }), updatedAt: now }]
        : []),
      ...(options.extraVersions ?? []).map((v) => ({ ...v, updatedAt: now })),
    ],
    providerAccounts: [A, B].map((id) => ({
      id, engine, label: id === A ? 'alpha@example.test' : 'beta@example.test', identityKey: `identity-${id}`, mergedIntoAccountId: null,
      state: 'enabled', payloadId: 10 + id, generation: 1, lastSelectedAt: null, reservePercent: id === B ? options.reserveB ?? 0 : 0, createdAt: now, updatedAt: now,
    })),
    authPayloads: [A, B].map((id) => ({ id: 10 + id, accountId: id, engine, verificationState: 'verified', verificationReason: null, verificationCheckedAt: now, createdAt: now })),
    providerAccountSessions: [{
      id: 'lease-a', hostId: HOST, engine, scopeId: 'scope-1', accountId: A, ownershipMode: 'connection', expiresAt: at(HOUR), createdAt: now,
      bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-6 * HOUR), boundReason: null,
      ...(engine === 'grok' ? { switchModes: 'live' } : {}),
    }],
    claudeUsageSnapshots: engine === 'claude' ? [claude(1, A, a), claude(2, B, b)] : [],
    chatgptUsageSnapshots: engine === 'codex' ? [codex(1, A, a), codex(2, B, b)] : [],
    grokUsageSnapshots: engine === 'grok' ? [grok(A, a), grok(B, b)] : [],
  } as unknown as StateSeed);
  closers.push(f.close);
  return f;
}
type Fixture = ReturnType<typeof pool>;

const lease = (f: Fixture) => f.state.snapshot().table('providerAccountSessions').get('lease-a')!;
const stored = (f: Fixture, id = B) => parseDrain(f.state.snapshot().setting(accountDrainKey(id)), id);
const audits = (f: Fixture, action: string) => f.fake.inserts.filter((x) => (x.values as Record<string, unknown>).action === action);

async function start(f: Fixture, input: { target_percent?: number; id?: number; engine?: 'claude' | 'codex' | 'grok' | 'kimi'; overdrive?: boolean } = {}) {
  const engine = input.engine ?? 'claude';
  const switches = new AccountSwitchService(f.db, f.keyring);
  const id = input.id ?? B;
  const { drain } = await startAccountDrain(f.db, {
    engine, accountId: id, account: (await switches.pool(engine)).find((a) => a.id === id),
    policy: await readAccountPolicy(f.db, engine), limitPercent: 95,
    target_percent: input.target_percent, overdrive: input.overdrive, actor: 'operator@example.test',
  });
  return drain;
}

async function setWeekly(f: Fixture, snapshotId: number, weekly: number, weeklyReset?: string) {
  await mutateOwnerState(f.owner, { kind: 'test.patch', payload: { snapshotId }, prepare: (ctx) => {
    stageUpdate(ctx, 'claudeUsageSnapshots', snapshotId as never, { sevenDayUsedPercent: weekly, ...(weeklyReset ? { sevenDayResetsAt: weeklyReset } : {}) });
    return null;
  } });
}

describe('starting and stopping an account drain', () => {
  it('stores a drain with the default target, audits it and attaches it to the policy', async () => {
    const f = pool();
    const drain = await start(f);
    expect(drain).toMatchObject({ account_id: B, engine: 'claude', target_percent: 95, pull: true, state: 'active', started_by: 'operator@example.test' });
    expect(stored(f)).toEqual(drain);
    expect(audits(f, 'provider_account.drain_started')).toHaveLength(1);
    // Claude under the auto policy: the drain may run past the ceiling (`past_ceiling`).
    expect((await readAccountPolicy(f.db, 'claude')).drains).toEqual([{ account_id: B, target_percent: 95, pull: true, state: 'active', started_at: drain.started_at, changed_at: drain.changed_at, past_ceiling: true }]);
    // The read-only list never reaches the stored policy, even when a console sends it back.
    const written = await writeAccountPolicy(f.db, 'claude', { drains: (await readAccountPolicy(f.db, 'claude')).drains, spread: 'eng' });
    expect(written.drains).toHaveLength(1);
    expect(JSON.parse(f.state.snapshot().setting('account_policy_claude')!)).not.toHaveProperty('drains');
  });

  it('changes the target of a running drain in place', async () => {
    const f = pool();
    const first = await start(f);
    const changed = await start(f, { target_percent: 80 });
    expect(changed).toMatchObject({ started_at: first.started_at, target_percent: 80, pull: true });
    expect(audits(f, 'provider_account.drain_updated')).toHaveLength(1);
  });

  it('refuses accounts without a weekly reading, targets out of bounds and an account already at its target', async () => {
    const f = pool({ b: { short: 10, weekly: 90 } });
    await expect(start(f, { target_percent: 49 })).rejects.toMatchObject({ status: 422, param: 'target_percent' });
    // Balanced under the manual policy: the ceiling is the fleet quota limit (95).
    await expect(start(pool({ mode: 'manual' }), { target_percent: 96 })).rejects.toMatchObject({ status: 422, extra: { max: 95 } });
    await expect(start(f, { target_percent: 85 })).rejects.toMatchObject({ status: 409, code: 'account_drain_at_target' });
    const stale = pool({ b: { short: 10, weekly: 50, weeklyReset: at(-HOUR) } });
    await expect(start(stale)).rejects.toMatchObject({ status: 409, code: 'account_drain_no_reading' });
    // Every drain pulls (2026-11-30): with live switching off a Codex drain still starts; it steers launches only.
    expect(await start(pool({ engine: 'codex', extraVersions: [{ name: liveSwitchKey('codex'), version: '0' }] }), { engine: 'codex' })).toMatchObject({ pull: true, state: 'active' });
  });

  it('lets a Claude drain under the auto policy go to 100, and keeps the ceiling for manual, Codex and Kimi', async () => {
    expect(await start(pool(), { target_percent: 100 })).toMatchObject({ target_percent: 100, state: 'active' });
    await expect(start(pool(), { target_percent: 101 })).rejects.toMatchObject({ status: 422, extra: { max: 100 } });
    await expect(start(pool({ mode: 'manual' }), { target_percent: 100 })).rejects.toMatchObject({ status: 422, extra: { max: 95 } });
    for (const engine of ['codex', 'kimi'] as const)
      await expect(start(pool({ engine }), { engine, target_percent: 100 }), engine).rejects.toMatchObject({ status: 422, extra: { max: 95 } });
  });

  it('keeps the default target within the ceiling and passes it only when asked for', async () => {
    const lowCeiling = { name: 'account_policy_claude', version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, strategy: 'reset_aware', soft_ceiling: 80, hard_ceiling: 90 }) };
    expect(await start(pool({ extraVersions: [lowCeiling] }))).toMatchObject({ target_percent: 90 });
    expect(await start(pool({ extraVersions: [lowCeiling] }), { target_percent: 100 })).toMatchObject({ target_percent: 100 });
  });

  it('lowers the drain maximum and the default target by the account\'s quota reserve', async () => {
    // Claude under auto may drain to 100; with a 20-point reserve to 80.
    await expect(start(pool({ reserveB: 20 }), { target_percent: 81 })).rejects.toMatchObject({ status: 422, extra: { max: 80 } });
    // The default stays at the hand-over ceiling (95), less the reserve: going past it is a choice.
    expect(await start(pool({ reserveB: 20 }))).toMatchObject({ target_percent: 75 });
    // Manual: the 95 ceiling less 20.
    await expect(start(pool({ mode: 'manual', reserveB: 20 }), { target_percent: 76 })).rejects.toMatchObject({ status: 422, extra: { max: 75 } });
    // Without a reserve nothing changes.
    expect(await start(pool({ reserveB: 0 }))).toMatchObject({ target_percent: 95 });
    // Manual with the largest reserve: 95 - 50 = 45 leaves no drain worth starting.
    await expect(start(pool({ mode: 'manual', reserveB: 50 }))).rejects.toMatchObject({ status: 409, code: 'account_drain_reserve' });
  });

  it('stops a drain and hands its scopes back, idempotently', async () => {
    const f = pool();
    await start(f, { id: A });
    const stopped = await stopDrain(f.db, A, 'operator@example.test');
    expect(stopped).toMatchObject({ state: 'ended', ended_reason: 'stopped', hand_back_until: expect.any(String) });
    expect(await stopDrain(f.db, A, 'operator@example.test')).toEqual(stopped);
    expect(audits(f, 'provider_account.drain_ended')).toHaveLength(1);
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
    expect(await stopDrain(f.db, B, null)).toBeNull();
  });
});

describe('a Grok drain', () => {
  const patchGrok = (f: Fixture, accountId: number, patch: Record<string, unknown>) =>
    mutateOwnerState(f.owner, { kind: 'test.patch', payload: { accountId }, prepare: (ctx) => {
      stageUpdate(ctx, 'grokUsageSnapshots', accountId as never, patch as never);
      return null;
    } });

  it('steers launches and running scopes to a weekly target and hands them back there', async () => {
    const f = pool({ engine: 'grok' });
    expect(await start(f, { engine: 'grok', target_percent: 80 })).toMatchObject({ engine: 'grok', target_percent: 80, state: 'active' });
    expect((await acquireOwnedProvider(f.owner, HOST, 'grok', 'scope-2', 'lease-2', 95)).account.id).toBe(B);
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('grok');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
    await patchGrok(f, B, { usedPercent: 81 });
    await switches.evaluate('grok');
    expect(stored(f)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
    expect(lease(f).desiredAccountId).toBeNull();
  });

  it('keeps the hand-over ceiling as its maximum and ends with the weekly window', async () => {
    await expect(start(pool({ engine: 'grok' }), { engine: 'grok', target_percent: 100 })).rejects.toMatchObject({ status: 422, extra: { max: 95 } });
    const f = pool({ engine: 'grok' });
    await start(f, { engine: 'grok' });
    await patchGrok(f, B, { usedPercent: 2, periodResetsAt: at(240 * HOUR) });
    await new AccountSwitchService(f.db, f.keyring).evaluate('grok');
    expect(stored(f)).toMatchObject({ state: 'ended', ended_reason: 'window_reset' });
  });

  it('is refused for a monthly or untyped billing period, with its own code', async () => {
    for (const period of ['monthly', null])
      await expect(start(pool({ engine: 'grok', b: { short: 0, weekly: 50, period } }), { engine: 'grok' }), String(period)).rejects.toMatchObject({ status: 409, code: 'account_drain_unsupported_period' });
    await expect(start(pool({ engine: 'grok', b: { short: 0, weekly: 50, weeklyReset: at(-HOUR) } }), { engine: 'grok' })).rejects.toMatchObject({ status: 409, code: 'account_drain_no_reading' });
  });

  it('is offered on the accounts list for a weekly period only, with its reading', async () => {
    const f = pool({ engine: 'grok', a: { short: 0, weekly: 40, period: 'monthly' } });
    await start(f, { engine: 'grok' });
    const now = Date.now();
    const rows = await withAccountDrains(f.db, await withPoolPositions(f.db, await new ProviderAccountsService(f.db, f.keyring).list('grok'), now), now);
    expect(rows.find((r) => r.id === A)).toMatchObject({ drain: null, drain_max_percent: null });
    expect(rows.find((r) => r.id === B)).toMatchObject({ drain_max_percent: 95, drain: { phase: 'open', weekly_percent: 50 } });
  });
});

describe('a drain in the policy passes', () => {
  it('pulls a running scope onto the drained account with reason drain, also under the manual policy', async () => {
    for (const mode of ['auto', 'manual'] as const) {
      const f = pool({ mode });
      await start(f);
      await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
      expect(lease(f), mode).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
    }
  });

  it('does not pull a scope an operator moved after the drain began', async () => {
    const f = pool();
    const drain = await start(f);
    // The drain began two hours ago, the operator moved the scope an hour ago.
    const earlier = { ...drain, started_at: at(-2 * HOUR) };
    await mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => {
      ctx.draft.upsert('versions', { name: accountDrainKey(B), version: JSON.stringify(earlier), updatedAt: earlier.started_at });
      stageUpdate(ctx, 'providerAccountSessions', 'lease-a', { boundAt: at(-HOUR), boundReason: 'admin' });
      return null;
    } });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    // The pool advice follows the same guard: it announces no move to B for this scope.
    expect((await switches.poolView('claude', A, 30, at(-HOUR), true, 'admin')).recommendation).toMatchObject({ action: 'continue', account_id: null });
    expect((await switches.poolView('claude', A, 30, at(-HOUR), true, null)).recommendation).toMatchObject({ action: 'switch', account_id: B });
  });

  it('latches the target, returns the scopes at once and steers launches away', async () => {
    const f = pool({ a: { short: 20, weekly: 40 }, b: { short: 10, weekly: 10 } });
    await start(f, { id: A, target_percent: 60 });
    const switches = new AccountSwitchService(f.db, f.keyring);
    // While open the scope holds, against a spread of 30 points.
    await switches.evaluate('claude');
    expect(lease(f).desiredAccountId).toBeNull();
    await setWeekly(f, 1, 61);
    await switches.evaluate('claude');
    expect(stored(f, A)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain' });
    expect(audits(f, 'provider_account.drain_ended')).toHaveLength(1);
    // A drain request follows the readings like a policy one: never withdrawn for age.
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain' });
  });

  it('returns under the manual policy too', async () => {
    const f = pool({ mode: 'manual', b: { short: 10, weekly: 10 } });
    await start(f, { id: A, target_percent: 60 });
    await setWeekly(f, 1, 70);
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain' });
  });

  it('ends on a new weekly window, on an unusable account and after a refusal of the weekly limit', async () => {
    const f = pool();
    await start(f);
    await setWeekly(f, 2, 5, at(240 * HOUR));
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    expect(stored(f)).toMatchObject({ state: 'ended', ended_reason: 'window_reset' });

    const g = pool();
    await start(g);
    await mutateOwnerState(g.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'providerAccounts', B as never, { state: 'paused' }); return null; } });
    await new AccountSwitchService(g.db, g.keyring).evaluate('claude');
    expect(stored(g)).toMatchObject({ state: 'ended', ended_reason: 'account_unusable' });

    const h = pool();
    await start(h, { id: A });
    await recordQuotaExhaustion(h.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 's', retryNotBefore: at(48 * HOUR) });
    await new AccountSwitchService(h.db, h.keyring).evaluate('claude');
    expect(stored(h, A)).toMatchObject({ state: 'returning', ended_reason: 'provider_limit' });
  });

  it('holds a Claude drain to 100 past the ceiling, then hands back after the refusal with a continuation possible', async () => {
    const f = pool({ a: { short: 20, weekly: 97 }, b: { short: 10, weekly: 10 } });
    await start(f, { id: A, target_percent: 100 });
    const switches = new AccountSwitchService(f.db, f.keyring);
    // 97 is past the ceiling (the fleet quota limit, 95): the scope stays, the drain is open.
    await switches.evaluate('claude');
    expect(lease(f).desiredAccountId).toBeNull();
    const view = await switches.poolView('claude', A, 30, lease(f).boundAt);
    expect(view.accounts.find((a) => a.id === A)!.drain).toMatchObject({ phase: 'open', target_percent: 100 });
    expect(view.recommendation.message).toContain('being drained to 100%');
    expect(view.launch_account_id).toBe(A);
    // The provider refuses at the weekly limit: the drain is done and the scope goes back at once.
    await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 's', retryNotBefore: at(48 * HOUR) });
    await switches.evaluate('claude');
    expect(stored(f, A)).toMatchObject({ state: 'returning', ended_reason: 'provider_limit' });
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain' });
    // Hosts and agents read the refused window as full, not as its older 97 % (2026-12-16).
    const after = await switches.poolView('claude', A, 30, lease(f).boundAt);
    expect(after.accounts.find((a) => a.id === A)!.weekly_used_percent).toBe(100);
    // The refused turn can go on elsewhere: the watchdog arms one continuation (watchdogs.ts).
    expect(await poolContinuePossible(f.db, 'claude', A)).toBe(true);
  });

  it('treats a 5-hour refusal on a Claude drain to 100 as full although the reading lags, and keeps the drain', async () => {
    const f = pool({ a: { short: 97, weekly: 60 }, b: { short: 10, weekly: 10 } });
    await start(f, { id: A, target_percent: 100 });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    expect(lease(f).desiredAccountId).toBeNull();
    const marker = await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 's', retryNotBefore: at(2 * HOUR) });
    expect(marker?.window).toBe('short');
    await switches.evaluate('claude');
    // The 5-hour window passes with its reset: the drain stays, but takes nothing until then.
    expect(stored(f, A)).toMatchObject({ state: 'active' });
    expect(lease(f)).toMatchObject({ desiredAccountId: B });
    const view = await switches.poolView('claude', A, 30, lease(f).boundAt);
    expect(view.accounts.find((a) => a.id === A)!.drain).toMatchObject({ phase: 'waiting' });
    expect(view.launch_account_id).toBe(B);
    expect(poolHeadroom(await poolQuotaState(f.db, 'claude')).map((a) => a.id)).toEqual([B]);
  });

  it('counts a Claude drain past the ceiling as room for a session refused elsewhere', async () => {
    const f = pool({ a: { short: 20, weekly: 97 }, b: { short: 10, weekly: 40 } });
    await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: B, hostId: HOST, sessionId: 's', retryNotBefore: at(48 * HOUR) });
    // A at 97 is past the ceiling: without its drain the refused session on B has nowhere to go.
    expect(await poolContinuePossible(f.db, 'claude', B)).toBe(false);
    await start(f, { id: A, target_percent: 100 });
    expect(await poolContinuePossible(f.db, 'claude', B)).toBe(true);
  });

  it('removes an ended drain after a day', async () => {
    const f = pool();
    await start(f);
    await stopDrain(f.db, B, null);
    const switches = new AccountSwitchService(f.db, f.keyring);
    expect(await settleDrains(f.db, 'claude', await switches.pool('claude'))).toBe(0);
    expect(await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now() + 25 * HOUR)).toBe(1);
    expect(f.state.snapshot().setting(accountDrainKey(B))).toBeFalsy();
  });

  it('latches a Codex drain although Codex has no live switching', async () => {
    const f = pool({ engine: 'codex', b: { short: 10, weekly: 50 } });
    await start(f, { engine: 'codex', target_percent: 60 });
    await mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'chatgptUsageSnapshots', 2 as never, { secondaryUsedPercent: 61 }); return null; } });
    expect(await new AccountSwitchService(f.db, f.keyring).evaluate('codex')).toBe(0);
    expect(stored(f)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
  });

  describe('a Codex scope that can only restart', () => {
    /** Codex with live switching on and the fixture scope advertising `restart` only. */
    async function restartOnly(options: { a?: Reading; b?: Reading } = {}) {
      const f = pool({ engine: 'codex', extraVersions: [{ name: liveSwitchKey('codex'), version: '1' }], ...options });
      await mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => {
        stageUpdate(ctx, 'providerAccountSessions', 'lease-a', { switchModes: 'restart' });
        return null;
      } });
      return f;
    }
    const setCodexWeekly = (f: Fixture, snapshotId: number, weekly: number) =>
      mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'chatgptUsageSnapshots', snapshotId as never, { secondaryUsedPercent: weekly }); return null; } });
    const directive = async (f: Fixture) => (await new AccountSwitchService(f.db, f.keyring).sessionBinding(HOST, 'codex', 'lease-a')).account_switch;

    it('is pulled onto every drain, as an urgent restart', async () => {
      const f = await restartOnly();
      await start(f, { engine: 'codex' });
      await new AccountSwitchService(f.db, f.keyring).evaluate('codex');
      expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
      expect(await directive(f)).toMatchObject({ account_id: B, reason: 'drain', urgent: true, mode: 'restart' });
    });

    it('is pulled onto a drain stored before 2026-11-30 without pull as well', async () => {
      const f = await restartOnly();
      const drain = await start(f, { engine: 'codex' });
      await mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => {
        ctx.draft.upsert('versions', { name: accountDrainKey(B), version: JSON.stringify({ ...drain, pull: false }), updatedAt: drain.started_at });
        return null;
      } });
      expect(stored(f)).toMatchObject({ pull: true });
      await new AccountSwitchService(f.db, f.keyring).evaluate('codex');
      expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
      expect(await directive(f)).toMatchObject({ account_id: B, urgent: true, mode: 'restart' });
    });

    it('is handed back off a reached drain at once', async () => {
      const f = await restartOnly({ b: { short: 10, weekly: 10 } });
      await start(f, { engine: 'codex', id: A, target_percent: 60 });
      await setCodexWeekly(f, 1, 61);
      await new AccountSwitchService(f.db, f.keyring).evaluate('codex');
      expect(stored(f, A)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
      expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
      expect(await directive(f)).toMatchObject({ account_id: B, urgent: true, mode: 'restart' });
    });

    it('is not moved by a drain once live switching is off again', async () => {
      const f = await restartOnly();
      await start(f, { engine: 'codex' });
      await writeLiveSwitch(f.db, 'codex', false, 'operator@example.test');
      expect(await new AccountSwitchService(f.db, f.keyring).evaluate('codex')).toBe(0);
      expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    });

    it('calls drain moves urgent, and only those', async () => {
      const f = await restartOnly();
      await start(f, { engine: 'codex' });
      const policy = await readAccountPolicy(f.db, 'codex');
      // B is drained: a pull onto it and a return off it both count.
      expect(drainPulls(policy, A, B)).toBe(true);
      expect(drainPulls(policy, B, A)).toBe(true);
      expect(drainPulls(policy, A, 99)).toBe(false);
      expect(switchUrgent('drain', true, 40, 96, true)).toBe(true);
      expect(switchUrgent('drain', true, 40, 96, false)).toBe(false);
      // A drain never turns a balancing move urgent.
      expect(switchUrgent('policy', true, 40, 96, true)).toBe(false);
    });
  });

  it('switches the Codex week partition off for a drained account only', async () => {
    const f = pool({ engine: 'codex', extraVersions: [{ name: 'quota_week_partition', version: '5' }] });
    await start(f, { engine: 'codex' });
    const ctx = { db: f.db } as unknown as RouteContext;
    expect((await readQuotaControls(ctx, false, 'codex', B)).quota_week_partition).toBe(0);
    expect((await readQuotaControls(ctx, false, 'codex', A)).quota_week_partition).toBe(5);
  });

  it('lists the drain on the pool view and tells the agent on it to keep working', async () => {
    const f = pool({ a: { short: 20, weekly: 40 } });
    await start(f, { id: A });
    const view = await new AccountSwitchService(f.db, f.keyring).poolView('claude', A, 30, lease(f).boundAt);
    expect(view.accounts.find((a) => a.id === A)!.drain).toMatchObject({ phase: 'open', target_percent: 95, weekly_percent: 40 });
    expect(view.accounts.find((a) => a.id === B)!.drain).toBeNull();
    expect(view.recommendation.message).toContain('being drained');
  });

  it('records why a committed switch bound the scope', async () => {
    const f = pool();
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: B, reason: 'admin' });
    await switches.commitSwitch({ hostId: HOST, engine: 'claude', sessionId: 'lease-a', scopeId: 'scope-1', accountId: B, generation: 1 });
    expect(lease(f)).toMatchObject({ accountId: B, boundReason: 'admin' });
    expect((await switches.scopes('claude'))[0]).toMatchObject({ bound_reason: 'admin' });
  });
});

const patchLease = (f: Fixture, changes: Record<string, unknown>) =>
  mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'providerAccountSessions', 'lease-a', changes as never); return null; } });
const activeDrains = (f: Fixture) => [A, B].map((id) => stored(f, id)).filter((d) => d?.state === 'active');
const commit = async (f: Fixture, to: number) => {
  const switches = new AccountSwitchService(f.db, f.keyring);
  await switches.commitSwitch({ hostId: HOST, engine: 'claude', sessionId: 'lease-a', scopeId: 'scope-1', accountId: to, generation: lease(f).bindingGeneration ?? 1 });
};

describe('one active drain per engine', () => {
  it('ends the running drain of another account when a drain starts (superseded, audited)', async () => {
    const f = pool();
    await start(f, { id: B });
    const switches = new AccountSwitchService(f.db, f.keyring);
    const result = await startAccountDrain(f.db, {
      engine: 'claude', accountId: A, account: (await switches.pool('claude')).find((a) => a.id === A),
      policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95, actor: 'operator@example.test',
    });
    expect(result.drain).toMatchObject({ account_id: A, state: 'active' });
    expect(result.superseded).toEqual([expect.objectContaining({ account_id: B, state: 'ended', ended_reason: 'superseded' })]);
    expect(stored(f, B)).toMatchObject({ state: 'ended', ended_reason: 'superseded' });
    expect(activeDrains(f).map((d) => d!.account_id)).toEqual([A]);
    const ended = audits(f, 'provider_account.drain_ended').map((x) => JSON.parse((x.values as { details: string }).details));
    expect(ended).toEqual([expect.objectContaining({ account_id: B, reason: 'superseded', superseded_by: A, actor: 'operator@example.test' })]);
    const started = audits(f, 'provider_account.drain_started').map((x) => JSON.parse((x.values as { details: string }).details));
    expect(started.at(-1)).toMatchObject({ account_id: A, superseded: [B] });
    // Only active drains are superseded: the policy carries one drain.
    expect((await readAccountPolicy(f.db, 'claude')).drains?.map((d) => d.account_id)).toEqual([A]);
  });

  it('refuses a start on an account the provider refused at its weekly limit, and leaves the running drain alone (2026-12-15)', async () => {
    const f = pool({ a: { short: 20, weekly: 95 } });
    await start(f, { id: B, target_percent: 80 });
    const marker = await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 's', retryNotBefore: at(30 * HOUR) });
    expect(marker?.window).toBe('long');
    const before = f.fake.inserts.length;
    await expect(start(f, { id: A, target_percent: 100 })).rejects.toMatchObject({
      status: 409,
      code: 'account_drain_provider_limit',
      extra: { until: marker!.until, window: 'long' },
      message: expect.stringMatching(/^alpha@example\.test is at its weekly limit until .+; a drain can start after the reset$/),
    });
    // Nothing was written: the drain on B runs on, untouched and not superseded.
    expect(stored(f, B)).toMatchObject({ state: 'active', target_percent: 80 });
    expect(stored(f, A)).toBeNull();
    expect(activeDrains(f).map((d) => d!.account_id)).toEqual([B]);
    expect(f.fake.inserts.slice(before).filter((x) => String((x.values as Record<string, unknown>).action ?? '').startsWith('provider_account.drain'))).toEqual([]);
  });

  it('starts a drain on an account refused at its 5-hour limit: it waits for the reset', async () => {
    const f = pool();
    await start(f, { id: B });
    const marker = await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 's', retryNotBefore: at(2 * HOUR) });
    expect(marker?.window).toBe('short');
    expect(await start(f, { id: A })).toMatchObject({ account_id: A, state: 'active' });
    expect(stored(f, B)).toMatchObject({ state: 'ended', ended_reason: 'superseded' });
  });

  it('leaves exactly one active drain when two starts race', async () => {
    const f = pool();
    await Promise.all([start(f, { id: A }), start(f, { id: B })]);
    expect(activeDrains(f)).toHaveLength(1);
    const loser = activeDrains(f)[0]!.account_id === A ? B : A;
    expect(stored(f, loser)).toMatchObject({ state: 'ended', ended_reason: 'superseded' });
  });

  it('repairs two active drains on record from before: the newest keeps running, the view queues the other until then', async () => {
    const base = { engine: 'claude', target_percent: 95, pull: false, started_by: null, long_resets_at: at(72 * HOUR), until: at(72 * HOUR), state: 'active', ended_at: null, ended_reason: null };
    const older = { ...base, account_id: A, started_at: at(-3 * HOUR), changed_at: at(-3 * HOUR) };
    const newer = { ...base, account_id: B, started_at: at(-HOUR), changed_at: at(-HOUR) };
    const f = pool({ extraVersions: [{ name: accountDrainKey(A), version: JSON.stringify(older) }, { name: accountDrainKey(B), version: JSON.stringify(newer) }] });
    const switches = new AccountSwitchService(f.db, f.keyring);
    // Same weekly reset: the lower ID goes first, the other is queued behind it.
    const view = await switches.poolView('claude', A, 30, lease(f).boundAt);
    expect(view.accounts.find((a) => a.id === A)!.drain).toMatchObject({ phase: 'open' });
    expect(view.accounts.find((a) => a.id === B)!.drain).toMatchObject({ phase: 'queued', queued_behind: A });
    await switches.evaluate('claude');
    expect(stored(f, A)).toMatchObject({ state: 'ended', ended_reason: 'superseded' });
    expect(activeDrains(f).map((d) => d!.account_id)).toEqual([B]);
  });

  it('keeps the start of a drain restarted in the same weekly window, and records the change', async () => {
    const f = pool();
    const first = await start(f, { id: B });
    const earlier = { ...first, started_at: at(-2 * HOUR), changed_at: at(-2 * HOUR) };
    await mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => {
      ctx.draft.upsert('versions', { name: accountDrainKey(B), version: JSON.stringify(earlier), updatedAt: earlier.started_at });
      return null;
    } });
    await stopDrain(f.db, B, null);
    const again = await start(f, { id: B });
    expect(again.started_at).toBe(earlier.started_at);
    expect(Date.parse(again.changed_at)).toBeGreaterThan(Date.parse(earlier.changed_at));
    expect(stored(f, B)).not.toHaveProperty('hand_back_until');
  });
});

describe('stopping a drain hands its scopes back', () => {
  /** Reset-aware, A's weekly reset first: the strategy itself would put the scope on A. */
  const resetAware = () => pool({ strategy: 'reset_aware', a: { short: 20, weekly: 40, weeklyReset: at(24 * HOUR) }, b: { short: 10, weekly: 50, weeklyReset: at(72 * HOUR) } });

  it('moves the scopes of a stopped drain off it at once, without the dwell, and does not bounce them back', async () => {
    const f = resetAware();
    await start(f, { id: A });
    // The scope came to A a minute ago: well inside the 15-minute dwell.
    await patchLease(f, { boundAt: at(-60_000), boundReason: 'drain' });
    const stopped = await stopDrain(f.db, A, 'operator@example.test');
    expect(stopped).toMatchObject({ state: 'ended', ended_reason: 'stopped', hand_back_until: expect.any(String) });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
    await commit(f, B);
    expect(lease(f)).toMatchObject({ accountId: B, boundReason: 'drain' });
    // Even with the dwell behind it, reset-aware does not take the scope back to A during the hand-back.
    await patchLease(f, { boundAt: at(-HOUR) });
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: B, desiredAccountId: null });
  });

  it('hands back a drain stored before 2026-11-30 without pull as well', async () => {
    const f = resetAware();
    const drain = await start(f, { id: A });
    await mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => {
      ctx.draft.upsert('versions', { name: accountDrainKey(A), version: JSON.stringify({ ...drain, pull: false }), updatedAt: drain.started_at });
      return null;
    } });
    const stopped = await stopDrain(f.db, A, null);
    expect(stopped).toMatchObject({ ended_reason: 'stopped', hand_back_until: expect.any(String) });
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
  });

  it('keeps a returning drain handing back when it is stopped', async () => {
    const f = pool({ a: { short: 20, weekly: 40 }, b: { short: 10, weekly: 10 } });
    await start(f, { id: A, target_percent: 60 });
    await setWeekly(f, 1, 61);
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain' });
    const desiredAt = lease(f).desiredAt;
    expect(await stopDrain(f.db, A, null)).toMatchObject({ ended_reason: 'stopped', hand_back_until: expect.any(String) });
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain', desiredAt });
  });
});

describe('drain request reasons and the manual policy', () => {
  it('labels a strategy move onto an open drain `drain` and relabels a pending request to the same target in place', async () => {
    // A is at the ceiling (95); the policy's pick is B, which is being drained.
    const f = pool({ a: { short: 97, weekly: 40 } });
    await start(f, { id: B });
    const asked = at(-5 * 60_000);
    await patchLease(f, { desiredAccountId: B, desiredReason: 'policy', desiredAt: asked });
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain', desiredAt: asked });
    const relabelled = audits(f, 'provider_account.switch_requested').map((x) => JSON.parse((x.values as { details: string }).details));
    expect(relabelled.at(-1)).toMatchObject({ reason: 'drain', previous_reason: 'policy', to_account_id: B });
  });

  it('withdraws a pending policy request once the policy is manual', async () => {
    const f = pool({ mode: 'manual' });
    await patchLease(f, { desiredAccountId: B, desiredReason: 'policy', desiredAt: at(-60_000) });
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    const withdrawn = audits(f, 'provider_account.switch_withdrawn').map((x) => JSON.parse((x.values as { details: string }).details));
    expect(withdrawn).toEqual([expect.objectContaining({ withdrawn: 'manual', requested_reason: 'policy' })]);
    // An operator's request stands.
    await patchLease(f, { desiredAccountId: B, desiredReason: 'admin', desiredAt: at(-60_000) });
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'admin' });
  });

  it('does not end a drain on a refusal whose window is unknown', async () => {
    const f = pool();
    await start(f, { id: A });
    // Low readings and no provider reset: the refusal's window cannot be told.
    const marker = await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 's' });
    expect(marker?.window).toBeNull();
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(stored(f, A)).toMatchObject({ state: 'active' });
  });
});

describe('a drain past the engine\'s current maximum', () => {
  it('stays editable after a switch to manual, and is done at the maximum', async () => {
    const f = pool({ a: { short: 20, weekly: 90 } });
    await start(f, { id: A, target_percent: 100 });
    await writeAccountPolicy(f.db, 'claude', { mode: 'manual' });
    // A change that names no target keeps it within what manual allows (95).
    expect(await start(f, { id: A })).toMatchObject({ target_percent: 95, pull: true });
    await expect(start(f, { id: A, target_percent: 100 })).rejects.toMatchObject({ status: 422, extra: { max: 95 } });
    // Lowered to or below the reading: allowed, and latched on the next pass.
    expect(await start(f, { id: A, target_percent: 85 })).toMatchObject({ target_percent: 85 });
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(stored(f, A)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
  });

  it('latches target_reached at the maximum when the policy no longer allows its target', async () => {
    const f = pool({ a: { short: 20, weekly: 90 } });
    await start(f, { id: A, target_percent: 100 });
    await writeAccountPolicy(f.db, 'claude', { mode: 'manual' });
    await setWeekly(f, 1, 96);
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(stored(f, A)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
  });
});

describe('drain view phases', () => {
  const base = { engine: 'claude' as const, target_percent: 90, pull: true, started_at: at(-HOUR), started_by: null, changed_at: at(-HOUR), long_resets_at: at(72 * HOUR), until: at(72 * HOUR), state: 'active' as const, ended_at: null, ended_reason: null };
  const acct = (patch: Partial<DrainAccount> = {}): DrainAccount => ({
    id: A, state: 'enabled', verified: true, unlimited: false, score: 50,
    short_used_percent: 20, short_resets_at: at(2 * HOUR), weekly_used_percent: 50, weekly_resets_at: at(72 * HOUR), ...patch,
  });
  const view = (patch: Partial<DrainAccount> = {}, ceiling = 95) => drainView({ ...base, account_id: A }, acct(patch), ceiling);

  it('says why a drain waits', () => {
    expect(view()).toMatchObject({ phase: 'open', waiting_reason: null, pull_room: true });
    expect(view({ weekly_used_percent: 87, score: 87 })).toMatchObject({ phase: 'open', pull_room: false });
    expect(view({ weekly_resets_at: at(-HOUR) })).toMatchObject({ phase: 'waiting', waiting_reason: 'no_reading', waiting_until: null });
    const back = at(3 * HOUR);
    expect(view({ score: 100, exhausted_until: back })).toMatchObject({ phase: 'waiting', waiting_reason: 'provider_limit', waiting_until: back });
    const shortReset = at(2 * HOUR);
    expect(view({ score: 97, short_used_percent: 97, short_resets_at: shortReset })).toMatchObject({ phase: 'waiting', waiting_reason: 'short_window', waiting_until: shortReset });
    // Weekly 85 below the target of 90, but the pool ceiling is 80.
    expect(view({ score: 85, weekly_used_percent: 85 }, 80)).toMatchObject({ phase: 'waiting', waiting_reason: 'ceiling', waiting_until: null });
    expect(view({ weekly_used_percent: 91, score: 91 })).toMatchObject({ phase: 'returning', waiting_reason: null });
  });

  it('queues an open drain behind one with an earlier weekly reset', () => {
    const accounts = new Map<number, DrainAccount>([[A, acct({ weekly_resets_at: at(72 * HOUR) })], [B, acct({ id: B, weekly_resets_at: at(24 * HOUR) })]]);
    const views = drainViews([{ ...base, account_id: A }, { ...base, account_id: B }], (id) => accounts.get(id), () => 95);
    expect(views.get(B)).toMatchObject({ phase: 'open' });
    expect(views.get(A)).toMatchObject({ phase: 'queued', queued_behind: B, pull_room: null });
  });
});

describe('the operator timeline of 2026-11-29', () => {
  // Drain on Private (A), stop, drain on Bay (B), drain on Private again. "Usable" here is enabled,
  // verified and open with room to pull; whether the target's login is proven is the proof gate's part.
  it('leaves exactly one active drain, and the scope follows the newest drain', async () => {
    const f = pool({ a: { short: 20, weekly: 40 }, b: { short: 10, weekly: 50 } });
    const switches = new AccountSwitchService(f.db, f.keyring);
    // 1. Drain Private: the scope is on Private already and stays.
    await start(f, { id: A });
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    // 2. Stop: the scope goes back to the pool (Bay) at once.
    await stopDrain(f.db, A, 'operator@example.test');
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain' });
    await commit(f, B);
    // 3. Drain Bay: the scope is there already.
    await start(f, { id: B });
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: B, desiredAccountId: null });
    // 4. Drain Private again, a minute after the scope moved: Bay's drain ends, and the scope
    //    follows the newest drain at once (the operator's start is not held by the dwell).
    await start(f, { id: A });
    expect(activeDrains(f).map((d) => d!.account_id)).toEqual([A]);
    expect(stored(f, B)).toMatchObject({ state: 'ended', ended_reason: 'superseded' });
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: B, desiredAccountId: A, desiredReason: 'drain' });
    await commit(f, A);
    await switches.evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    expect(activeDrains(f)).toHaveLength(1);
  });
});

describe('auto-drain before the weekly reset', () => {
  const MIN = 60_000;
  const t0 = Date.parse('2026-11-30T12:00:00Z');
  const iso = (ms: number) => new Date(t0 + ms).toISOString();
  const acct = (id: number, resetIn: number, weekly = 40, patch: Partial<DrainAccount> = {}): DrainAccount => ({
    id, state: 'enabled', verified: true, proven: true, unlimited: false, score: weekly, short_used_percent: 10, short_resets_at: iso(2 * HOUR),
    weekly_used_percent: weekly, weekly_resets_at: iso(resetIn), exhausted_until: null, ...patch,
  });
  const record = (account_id: number, patch: Partial<StoredDrain> = {}): StoredDrain => ({
    account_id, engine: 'claude', target_percent: 100, pull: true, started_at: iso(-HOUR), started_by: 'auto', changed_at: iso(-HOUR),
    long_resets_at: iso(11 * HOUR), until: iso(11 * HOUR), state: 'active', ended_at: null, ended_reason: null, ...patch,
  });

  it('picks an account whose weekly reset is under 24 h and over 30 min away, with 5 points of room', () => {
    expect(autoDrainCandidate([acct(1, 24 * HOUR)], [], t0)).toBeNull();
    expect(autoDrainCandidate([acct(1, 24 * HOUR - MIN)], [], t0)?.id).toBe(1);
    expect(autoDrainCandidate([acct(1, 30 * MIN)], [], t0)).toBeNull();
    expect(autoDrainCandidate([acct(1, 31 * MIN)], [], t0)?.id).toBe(1);
    expect(autoDrainCandidate([acct(1, 11 * HOUR, 95)], [], t0)?.id).toBe(1);
    expect(autoDrainCandidate([acct(1, 11 * HOUR, 96)], [], t0)).toBeNull();
    // A passed or unknown reset, an unusable, unproven, unlimited or refused account never.
    expect(autoDrainCandidate([acct(1, -MIN)], [], t0)).toBeNull();
    for (const patch of [{ state: 'paused' }, { verified: false }, { proven: false }, { unlimited: true }, { exhausted_until: iso(HOUR) }, { weekly_used_percent: null }])
      expect(autoDrainCandidate([acct(1, 11 * HOUR, 40, patch)], [], t0), JSON.stringify(patch)).toBeNull();
    // Several: earliest weekly reset first, then ID.
    expect(autoDrainCandidate([acct(1, 20 * HOUR), acct(2, 11 * HOUR), acct(3, 72 * HOUR)], [], t0)?.id).toBe(2);
    expect(autoDrainCandidate([acct(3, 11 * HOUR), acct(2, 11 * HOUR)], [], t0)?.id).toBe(2);
  });

  it('never starts beside another drain of the engine, nor after an operator stop in the same window', () => {
    const due = [acct(1, 11 * HOUR), acct(2, 20 * HOUR)];
    expect(autoDrainCandidate(due, [record(2, { started_by: 'operator@example.test', long_resets_at: iso(20 * HOUR) })], t0)).toBeNull();
    expect(autoDrainCandidate(due, [record(2, { state: 'returning', ended_reason: 'target_reached' })], t0)).toBeNull();
    // Stopped by the operator in this window: an auto-drain or the operator's own one.
    const stopped = (by: string) => record(1, { state: 'ended', ended_reason: 'stopped', ended_at: iso(-MIN), started_by: by });
    expect(autoDrainCandidate(due, [stopped('auto')], t0)?.id).toBe(2);
    expect(autoDrainCandidate([acct(1, 11 * HOUR)], [stopped('auto')], t0)).toBeNull();
    expect(autoDrainCandidate([acct(1, 11 * HOUR)], [stopped('operator@example.test')], t0)).toBeNull();
    // In the next weekly window the account is due again; an auto-drain that ended otherwise is no stop.
    expect(autoDrainCandidate([acct(1, 11 * HOUR)], [{ ...stopped('auto'), long_resets_at: iso(11 * HOUR - 7 * 24 * HOUR) }], t0)?.id).toBe(1);
    expect(autoDrainCandidate([acct(1, 11 * HOUR)], [record(1, { state: 'ended', ended_reason: 'superseded', ended_at: iso(-MIN) })], t0)?.id).toBe(1);
  });

  it('drains the account to 100 % until its reset in the policy pass, records it and pulls running scopes', async () => {
    const f = pool({ b: { short: 10, weekly: 50, weeklyReset: at(11 * HOUR) } });
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    const drain = stored(f, B)!;
    expect(drain).toMatchObject({ state: 'active', started_by: 'auto', target_percent: 100, pull: true });
    expect(drain.until).toBe(drain.long_resets_at);
    expect(Math.abs(Date.parse(drain.until) - (Date.now() + 11 * HOUR))).toBeLessThan(5 * 60_000);
    const started = audits(f, 'account.drain.auto_started').map((x) => JSON.parse((x.values as { details: string }).details));
    expect(started).toEqual([expect.objectContaining({ engine: 'claude', account_id: B, weekly_resets_at: drain.until })]);
    expect(audits(f, 'provider_account.drain_started')).toHaveLength(1);
    // Every drain pulls: the scope on A moves onto B.
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
    // The next pass starts nothing new.
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(audits(f, 'account.drain.auto_started')).toHaveLength(1);
  });

  it('stays off with the setting off, under manual, for other engines and while the engine is suspended', async () => {
    const near = { short: 10, weekly: 50, weeklyReset: at(11 * HOUR) };
    const cases = [
      pool({ b: near, extraVersions: [{ name: autoDrainKey('claude'), version: '0' }] }),
      pool({ b: near, mode: 'manual' }),
      pool({ b: near, extraVersions: [{ name: 'claude_engine_disabled', version: '1' }] }),
    ];
    for (const f of cases) {
      await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
      expect(stored(f, B)).toBeNull();
    }
    const codex = pool({ engine: 'codex', b: near });
    await new AccountSwitchService(codex.db, codex.keyring).evaluate('codex');
    expect(stored(codex, B)).toBeNull();
    const switches = new AccountSwitchService(codex.db, codex.keyring);
    expect(await startAutoDrain(codex.db, { engine: 'codex', pool: await switches.pool('codex'), policy: await readAccountPolicy(codex.db, 'codex'), limitPercent: 95 })).toBeNull();
  });

  it('gives way to the operator: a start supersedes it, a stop keeps it off until the reset, a running drain blocks it', async () => {
    const f = pool({ b: { short: 10, weekly: 50, weeklyReset: at(11 * HOUR) } });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    expect(stored(f, B)).toMatchObject({ state: 'active', started_by: 'auto' });
    // The operator stops it: handed back, and not started again in this window.
    expect(await stopDrain(f.db, B, 'operator@example.test')).toMatchObject({ ended_reason: 'stopped', hand_back_until: expect.any(String) });
    await switches.evaluate('claude');
    expect(stored(f, B)).toMatchObject({ state: 'ended', ended_reason: 'stopped' });
    expect(audits(f, 'account.drain.auto_started')).toHaveLength(1);

    const g = pool({ b: { short: 10, weekly: 50, weeklyReset: at(11 * HOUR) } });
    await new AccountSwitchService(g.db, g.keyring).evaluate('claude');
    // An operator's start elsewhere supersedes the auto-drain as any start does.
    await start(g, { id: A });
    expect(stored(g, B)).toMatchObject({ state: 'ended', ended_reason: 'superseded' });
    await new AccountSwitchService(g.db, g.keyring).evaluate('claude');
    expect(activeDrains(g).map((d) => d!.account_id)).toEqual([A]);
    expect(stored(g, A)).toMatchObject({ started_by: 'operator@example.test' });
  });

  it('is part of the Claude policy: on by default, written with the policy, refused elsewhere', async () => {
    const f = pool();
    expect((await readAccountPolicy(f.db, 'claude')).auto_drain).toBe(true);
    const written = await writeAccountPolicy(f.db, 'claude', { auto_drain: false }, 'operator@example.test');
    expect(written.auto_drain).toBe(false);
    expect(f.state.snapshot().setting(autoDrainKey('claude'))).toBe('0');
    expect(JSON.parse(f.state.snapshot().setting('account_policy_claude')!)).not.toHaveProperty('auto_drain');
    expect(audits(f, 'account.auto_drain.updated')).toHaveLength(1);
    await expect(writeAccountPolicy(f.db, 'claude', { auto_drain: 'yes' })).rejects.toMatchObject({ status: 422, param: 'auto_drain' });
    const codex = pool({ engine: 'codex' });
    expect((await readAccountPolicy(codex.db, 'codex')).auto_drain).toBe(false);
    await expect(writeAccountPolicy(codex.db, 'codex', { auto_drain: true })).rejects.toMatchObject({ status: 422, param: 'auto_drain' });
  });
});

describe('quota reserve on the account a scope or request would use', () => {
  it('lowers the /auth quota limit by the reserve, never below 50', async () => {
    const f = pool({ engine: 'codex', reserveB: 30 });
    const ctx = { db: f.db } as unknown as RouteContext;
    const base = (await readQuotaControls(ctx, false, 'codex', A)).quota_limit_percent;
    expect((await readQuotaControls(ctx, false, 'codex', B)).quota_limit_percent).toBe(Math.max(50, base - 30));
    const wide = pool({ engine: 'codex', reserveB: 50 });
    expect((await readQuotaControls({ db: wide.db } as unknown as RouteContext, false, 'codex', B)).quota_limit_percent).toBe(50);
  });

  it('refuses server-side work on an account at its reserve with 429 quota_reserve, and nothing without one', async () => {
    const f = pool({ b: { short: 10, weekly: 70 }, reserveB: 30 });
    await expect(assertQuotaReserve(f.db, 'claude', B)).rejects.toMatchObject({ status: 429, code: 'quota_reserve', extra: { account_id: B, reserve_percent: 30 } });
    await expect(assertQuotaReserve(f.db, 'claude', A)).resolves.toBeUndefined();
    const plain = pool({ b: { short: 10, weekly: 70 } });
    await expect(assertQuotaReserve(plain.db, 'claude', B)).resolves.toBeUndefined();
  });

  it('refuses an agent switch onto an account at its reserve, and lets an operator spend it, saying so', async () => {
    const f = pool({ b: { short: 10, weekly: 70 }, reserveB: 30 });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await expect(switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: B, reason: 'agent' })).rejects.toMatchObject({ code: 'account_switch_target_reserved', extra: { reserve_percent: 30 } });
    const pinned = await switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: B, reason: 'admin', actor: 'operator@example.test' });
    expect(pinned.spends_reserve).toBe(true);
    const audit = audits(f, 'provider_account.switch_requested').at(-1)!.values as { details?: string | Record<string, unknown> };
    const details = typeof audit.details === 'string' ? JSON.parse(audit.details) : audit.details;
    expect(details).toMatchObject({ spends_reserve: true });
  });
});

describe('overdrive: a drain into the quota reserve', () => {
  // B keeps 10 % in reserve, is at 92 % weekly and resets in 72 h; A is at 40 %.
  const reserved = () => pool({ reserveB: 10, a: { short: 20, weekly: 40 }, b: { short: 10, weekly: 92 } });

  it('refuses a target past the reserve without overdrive and names the overdrive maximum', async () => {
    await expect(start(reserved(), { target_percent: 100 })).rejects.toMatchObject({ status: 422, extra: { max: 90, overdrive_max: 100 } });
  });

  it('opens the drain past the reserve, steers launches and scopes onto it and keeps it on an edit', async () => {
    const f = reserved();
    const drain = await start(f, { target_percent: 100, overdrive: true });
    expect(drain).toMatchObject({ target_percent: 100, overdrive: true, state: 'active' });
    expect(stored(f)).toMatchObject({ overdrive: true });
    const switches = new AccountSwitchService(f.db, f.keyring);
    // The reserve no longer counts: B scores its raw 92, not 100.
    const b = (await switches.pool('claude')).find((a) => a.id === B)!;
    expect(b).toMatchObject({ score: 92, reserve_percent: 0, reserve_configured_percent: 10 });
    await switches.evaluate('claude');
    expect(stored(f)).toMatchObject({ state: 'active' });
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'drain' });
    // A change that does not name overdrive keeps it.
    expect(await start(f, { target_percent: 98 })).toMatchObject({ target_percent: 98, overdrive: true });
    const details = (x: { values: unknown }) => JSON.parse((x.values as { details: string }).details) as Record<string, unknown>;
    expect(details(audits(f, 'provider_account.drain_started').at(-1)!)).toMatchObject({ overdrive: true });
    expect(details(audits(f, 'provider_account.drain_updated').at(-1)!)).toMatchObject({ overdrive: true, before: { target_percent: 100, overdrive: true } });
    // Turning it off brings the reserve back as the bound: 98 is past 90 now.
    await expect(start(f, { target_percent: 98, overdrive: false })).rejects.toMatchObject({ status: 422, extra: { max: 90 } });
  });

  it('applies the reserve again once the drain is done, so the scopes leave', async () => {
    const f = reserved();
    await start(f, { target_percent: 95, overdrive: true });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await setWeekly(f, 2, 96);
    await switches.evaluate('claude');
    expect(stored(f)).toMatchObject({ state: 'returning', ended_reason: 'target_reached', overdrive: true });
    // Returning: the 10 % reserve counts again and B is full at 96 + 10.
    expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ score: 100, reserve_percent: 10 });
  });

  it('never runs an auto-drain into the reserve without a reserve release', async () => {
    const noRelease = [{ name: 'account_policy_claude', version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, reserve_release_hours: 0 }) }];
    const f = pool({ reserveB: 10, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) }, extraVersions: noRelease });
    const switches = new AccountSwitchService(f.db, f.keyring);
    expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ reserve_percent: 10, reserve_releasing: false });
    const drain = await startAutoDrain(f.db, { engine: 'claude', pool: await switches.pool('claude'), policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95 });
    expect(drain).toMatchObject({ account_id: B, target_percent: 90 });
    expect(drain!.overdrive).toBeUndefined();
  });

  it('keeps an auto-drain waiting at a reserve whose release has not begun yet, then opens it as points are freed', async () => {
    // A 6 h release, the reset in 12 h: the auto-drain (24 h) starts before the release does.
    const sixHours = [{ name: 'account_policy_claude', version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, reserve_release_hours: 6, reserve_floor_percent: 0 }) }];
    const f = pool({ reserveB: 10, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) }, extraVersions: sixHours });
    const switches = new AccountSwitchService(f.db, f.keyring);
    const drain = await startAutoDrain(f.db, { engine: 'claude', pool: await switches.pool('claude'), policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95 });
    expect(drain).toMatchObject({ account_id: B, target_percent: 100 });
    // At 90 % the whole 10 % reserve still counts: B is at its ceiling, but the drain waits for the release.
    await setWeekly(f, 2, 90);
    expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ score: 100, reserve_percent: 10, reserve_releasing: false });
    await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
    expect(stored(f)).toMatchObject({ state: 'active' });
    // Three hours before the reset half the reserve is freed and the drain takes work again.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 9 * HOUR);
      const b = (await switches.pool('claude')).find((a) => a.id === B)!;
      expect(b).toMatchObject({ score: 95, reserve_percent: 5, reserve_releasing: true });
      await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
      expect(stored(f)).toMatchObject({ state: 'active' });
      expect(drainView(stored(f)!, b, 100).phase).toBe('open');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends a drain at the reserve when the policy does not release it', async () => {
    const noRelease = [{ name: 'account_policy_claude', version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, reserve_release_hours: 0 }) }];
    const f = pool({ reserveB: 10, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) }, extraVersions: noRelease });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await startAutoDrain(f.db, { engine: 'claude', pool: await switches.pool('claude'), policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95 });
    await setWeekly(f, 2, 90);
    await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
    expect(stored(f)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
  });

  it('aims an auto-drain at 100 while the reserve is released and holds it at the shrinking reserve', async () => {
    // Reset in 12 h of a 24 h release: half of the 10 % reserve still counts. Without a floor.
    const noFloor = [{ name: 'account_policy_claude', version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, reserve_floor_percent: 0 }) }];
    const f = pool({ reserveB: 10, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) }, extraVersions: noFloor });
    const switches = new AccountSwitchService(f.db, f.keyring);
    expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ score: 45, reserve_percent: 5, reserve_configured_percent: 10, reserve_releasing: true });
    const drain = await startAutoDrain(f.db, { engine: 'claude', pool: await switches.pool('claude'), policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95 });
    expect(drain).toMatchObject({ account_id: B, target_percent: 100 });
    // Not overdrive: the reserve that counts still bounds it.
    expect(drain!.overdrive).toBeUndefined();
    // At 95 % the released 5 % hold B at its ceiling, but the drain waits for the next freed point instead of ending.
    await setWeekly(f, 2, 95);
    expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ score: 100, used: 95 });
    await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
    expect(stored(f)).toMatchObject({ state: 'active' });
    // At the account's limit the drain is done.
    await setWeekly(f, 2, 100);
    await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
    expect(stored(f)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
  });

  describe('the reserve floor the release never frees', () => {
    it('aims an auto-drain at 100 less the floor and holds it at the shrinking reserve', async () => {
      // Reset in 12 h of a 24 h release, default floor 3: of the 10 % reserve 3 + ceil(7 / 2) = 7 still count.
      const f = pool({ reserveB: 10, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) } });
      const switches = new AccountSwitchService(f.db, f.keyring);
      expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ score: 47, reserve_percent: 7, reserve_configured_percent: 10, reserve_releasing: true });
      const drain = await startAutoDrain(f.db, { engine: 'claude', pool: await switches.pool('claude'), policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95 });
      expect(drain).toMatchObject({ account_id: B, target_percent: 97 });
      expect(drain!.overdrive).toBeUndefined();
      // At 93 % the released 7 % hold B at its ceiling, but the drain waits for the next freed point instead of ending.
      await setWeekly(f, 2, 93);
      expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ score: 100, used: 93 });
      await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
      expect(stored(f)).toMatchObject({ state: 'active' });
      // At 100 less the floor the drain is done: the 3 points stay for the operator.
      await setWeekly(f, 2, 97);
      await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
      expect(stored(f)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
    });

    it('bounds a drain by the floor, not by 0, where the policy releases the reserve', async () => {
      const f = pool({ reserveB: 10, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) } });
      const switches = new AccountSwitchService(f.db, f.keyring);
      const account = (await switches.pool('claude')).find((a) => a.id === B)!;
      const policy = await readAccountPolicy(f.db, 'claude');
      await expect(startAccountDrain(f.db, { engine: 'claude', accountId: B, account, policy, limitPercent: 95, target_percent: 100, reserveBound: true, actor: null })).rejects.toMatchObject({ status: 422, extra: { max: 97 } });
      expect(await startAccountDrain(f.db, { engine: 'claude', accountId: B, account, policy, limitPercent: 95, target_percent: 97, reserveBound: true, actor: null })).toMatchObject({ drain: { target_percent: 97 } });
    });

    it('never releases a reserve at or below the floor: the auto-drain stops at 100 less the reserve', async () => {
      const f = pool({ reserveB: 2, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) } });
      const switches = new AccountSwitchService(f.db, f.keyring);
      expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ reserve_percent: 2, reserve_releasing: false });
      const drain = await startAutoDrain(f.db, { engine: 'claude', pool: await switches.pool('claude'), policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95 });
      expect(drain).toMatchObject({ account_id: B, target_percent: 98 });
      await setWeekly(f, 2, 97);
      await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
      expect(stored(f)).toMatchObject({ state: 'active' });
      await setWeekly(f, 2, 98);
      await settleDrains(f.db, 'claude', await switches.pool('claude'), Date.now(), 100);
      expect(stored(f)).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
    });

    it('lets an overdrive drain run into the floor too: overdrive is the explicit way to spend it all', async () => {
      const f = pool({ reserveB: 10, a: { short: 20, weekly: 99 }, b: { short: 10, weekly: 40, weeklyReset: at(12 * HOUR) } });
      const switches = new AccountSwitchService(f.db, f.keyring);
      const account = (await switches.pool('claude')).find((a) => a.id === B)!;
      const policy = await readAccountPolicy(f.db, 'claude');
      expect(await startAccountDrain(f.db, { engine: 'claude', accountId: B, account, policy, limitPercent: 95, target_percent: 100, overdrive: true, actor: null })).toMatchObject({ drain: { target_percent: 100, overdrive: true } });
      expect((await switches.pool('claude')).find((a) => a.id === B)).toMatchObject({ reserve_percent: 0, reserve_configured_percent: 10 });
    });
  });
});
