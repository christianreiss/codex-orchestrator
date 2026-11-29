import { afterEach, describe, expect, it } from 'vitest';
import { supervisorFixture } from '../../helpers/supervisor.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { DEFAULT_ACCOUNT_POLICY, drainPulls, liveSwitchKey, readAccountPolicy, switchUrgent, writeAccountPolicy, writeLiveSwitch } from '../../../src/services/account-policy.js';
import { accountDrainKey, parseDrain } from '../../../src/services/account-drain/store.js';
import { settleDrains, startDrain, stopDrain } from '../../../src/services/account-drain.js';
import { recordQuotaExhaustion } from '../../../src/services/quota-exhaustion.js';
import { poolContinuePossible, poolHeadroom, poolQuotaState } from '../../../src/services/quota-pool.js';
import { readQuotaControls } from '../../../src/routes/auth/index.js';
import type { RouteContext } from '../../../src/routes/index.js';

const HOST = 94251;
const A = 1;
const B = 2;
const HOUR = 3_600_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

interface Reading { short: number; weekly: number; weeklyReset?: string }

/** Two Claude (or Codex) accounts, one scope of the fixture host bound to A six hours ago. */
function pool(options: { engine?: 'claude' | 'codex' | 'grok' | 'kimi'; a?: Reading; b?: Reading; mode?: 'auto' | 'manual'; extraVersions?: { name: string; version: string }[] } = {}) {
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
  const a = options.a ?? { short: 20, weekly: 40 };
  const b = options.b ?? { short: 10, weekly: 50 };
  const f = supervisorFixture(engine, {
    versions: [
      { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
      ...(options.mode ? [{ name: `account_policy_${engine}`, version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, mode: options.mode }), updatedAt: now }] : []),
      ...(options.extraVersions ?? []).map((v) => ({ ...v, updatedAt: now })),
    ],
    providerAccounts: [A, B].map((id) => ({
      id, engine, label: id === A ? 'alpha@example.test' : 'beta@example.test', identityKey: `identity-${id}`, mergedIntoAccountId: null,
      state: 'enabled', payloadId: 10 + id, generation: 1, lastSelectedAt: null, createdAt: now, updatedAt: now,
    })),
    authPayloads: [A, B].map((id) => ({ id: 10 + id, accountId: id, engine, verificationState: 'verified', verificationReason: null, verificationCheckedAt: now, createdAt: now })),
    providerAccountSessions: [{
      id: 'lease-a', hostId: HOST, engine, scopeId: 'scope-1', accountId: A, ownershipMode: 'connection', expiresAt: at(HOUR), createdAt: now,
      bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-6 * HOUR), boundReason: null,
    }],
    claudeUsageSnapshots: engine === 'claude' ? [claude(1, A, a), claude(2, B, b)] : [],
    chatgptUsageSnapshots: engine === 'codex' ? [codex(1, A, a), codex(2, B, b)] : [],
  } as unknown as StateSeed);
  closers.push(f.close);
  return f;
}
type Fixture = ReturnType<typeof pool>;

const lease = (f: Fixture) => f.state.snapshot().table('providerAccountSessions').get('lease-a')!;
const stored = (f: Fixture, id = B) => parseDrain(f.state.snapshot().setting(accountDrainKey(id)), id);
const audits = (f: Fixture, action: string) => f.fake.inserts.filter((x) => (x.values as Record<string, unknown>).action === action);

async function start(f: Fixture, input: { target_percent?: number; pull?: boolean; id?: number; engine?: 'claude' | 'codex' | 'grok' | 'kimi' } = {}) {
  const engine = input.engine ?? 'claude';
  const switches = new AccountSwitchService(f.db, f.keyring);
  const id = input.id ?? B;
  return startDrain(f.db, {
    engine, accountId: id, account: (await switches.pool(engine)).find((a) => a.id === id),
    policy: await readAccountPolicy(f.db, engine), limitPercent: 95,
    target_percent: input.target_percent, pull: input.pull, actor: 'operator@example.test',
  });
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
    expect(drain).toMatchObject({ account_id: B, engine: 'claude', target_percent: 95, pull: false, state: 'active', started_by: 'operator@example.test' });
    expect(stored(f)).toEqual(drain);
    expect(audits(f, 'provider_account.drain_started')).toHaveLength(1);
    // Claude under the auto policy: the drain may run past the ceiling (`past_ceiling`).
    expect((await readAccountPolicy(f.db, 'claude')).drains).toEqual([{ account_id: B, target_percent: 95, pull: false, state: 'active', started_at: drain.started_at, past_ceiling: true }]);
    // The read-only list never reaches the stored policy, even when a console sends it back.
    const written = await writeAccountPolicy(f.db, 'claude', { drains: (await readAccountPolicy(f.db, 'claude')).drains, spread: 'eng' });
    expect(written.drains).toHaveLength(1);
    expect(JSON.parse(f.state.snapshot().setting('account_policy_claude')!)).not.toHaveProperty('drains');
  });

  it('changes target and pull of a running drain in place', async () => {
    const f = pool();
    const first = await start(f);
    const changed = await start(f, { target_percent: 80, pull: true });
    expect(changed).toMatchObject({ started_at: first.started_at, target_percent: 80, pull: true });
    expect(audits(f, 'provider_account.drain_updated')).toHaveLength(1);
  });

  it('refuses Grok, accounts without a weekly reading, targets out of bounds and an account already at its target', async () => {
    await expect(start(pool({ engine: 'grok' }), { engine: 'grok' })).rejects.toMatchObject({ status: 409, code: 'account_drain_unsupported_engine' });
    const f = pool({ b: { short: 10, weekly: 90 } });
    await expect(start(f, { target_percent: 49 })).rejects.toMatchObject({ status: 422, param: 'target_percent' });
    // Balanced under the manual policy: the ceiling is the fleet quota limit (95).
    await expect(start(pool({ mode: 'manual' }), { target_percent: 96 })).rejects.toMatchObject({ status: 422, extra: { max: 95 } });
    await expect(start(f, { target_percent: 85 })).rejects.toMatchObject({ status: 409, code: 'account_drain_at_target' });
    const stale = pool({ b: { short: 10, weekly: 50, weeklyReset: at(-HOUR) } });
    await expect(start(stale)).rejects.toMatchObject({ status: 409, code: 'account_drain_no_reading' });
    // Running sessions of an engine without live switching cannot be pulled.
    await expect(start(pool({ engine: 'codex' }), { engine: 'codex', pull: true })).rejects.toMatchObject({ status: 422, param: 'pull' });
    // Kimi likewise: its drains steer launches only.
    await expect(start(pool({ engine: 'kimi' }), { engine: 'kimi', pull: true })).rejects.toMatchObject({ status: 422, param: 'pull' });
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

  it('stops a drain without moving its scopes, idempotently', async () => {
    const f = pool();
    await start(f, { id: A });
    const stopped = await stopDrain(f.db, A, 'operator@example.test');
    expect(stopped).toMatchObject({ state: 'ended', ended_reason: 'stopped' });
    expect(await stopDrain(f.db, A, 'operator@example.test')).toEqual(stopped);
    expect(audits(f, 'provider_account.drain_ended')).toHaveLength(1);
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    expect(await stopDrain(f.db, B, null)).toBeNull();
  });
});

describe('a drain in the policy passes', () => {
  it('pulls a running scope onto the drained account with reason drain, also under the manual policy', async () => {
    for (const mode of ['auto', 'manual'] as const) {
      const f = pool({ mode });
      await start(f, { pull: true });
      await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
      expect(lease(f), mode).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
    }
  });

  it('does not pull a scope an operator moved after the drain began', async () => {
    const f = pool();
    const drain = await start(f, { pull: true });
    // The drain began two hours ago, the operator moved the scope an hour ago.
    const earlier = { ...drain, started_at: at(-2 * HOUR) };
    await mutateOwnerState(f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => {
      ctx.draft.upsert('versions', { name: accountDrainKey(B), version: JSON.stringify(earlier), updatedAt: earlier.started_at });
      stageUpdate(ctx, 'providerAccountSessions', 'lease-a', { boundAt: at(-HOUR), boundReason: 'admin' });
      return null;
    } });
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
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

    it('is pulled onto a drain with pull, as an urgent restart', async () => {
      const f = await restartOnly();
      await start(f, { engine: 'codex', pull: true });
      await new AccountSwitchService(f.db, f.keyring).evaluate('codex');
      expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
      expect(await directive(f)).toMatchObject({ account_id: B, reason: 'drain', urgent: true, mode: 'restart' });
    });

    it('stays on its account for a drain without pull until its next launch', async () => {
      const f = await restartOnly();
      await start(f, { engine: 'codex' });
      await new AccountSwitchService(f.db, f.keyring).evaluate('codex');
      expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    });

    it('is handed back off a reached drain with pull at once, and kept there without pull', async () => {
      for (const pull of [true, false]) {
        const f = await restartOnly({ b: { short: 10, weekly: 10 } });
        await start(f, { engine: 'codex', id: A, target_percent: 60, pull });
        await setCodexWeekly(f, 1, 61);
        await new AccountSwitchService(f.db, f.keyring).evaluate('codex');
        expect(stored(f, A), `pull ${pull}`).toMatchObject({ state: 'returning', ended_reason: 'target_reached' });
        if (pull) {
          expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'drain' });
          expect(await directive(f)).toMatchObject({ account_id: B, urgent: true, mode: 'restart' });
        } else {
          expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
        }
      }
    });

    it('is not moved by a drain with pull once live switching is off again', async () => {
      const f = await restartOnly();
      await start(f, { engine: 'codex', pull: true });
      await writeLiveSwitch(f.db, 'codex', false, 'operator@example.test');
      expect(await new AccountSwitchService(f.db, f.keyring).evaluate('codex')).toBe(0);
      expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: null });
    });

    it('calls only drain moves of a drain with pull urgent', async () => {
      const f = await restartOnly();
      await start(f, { engine: 'codex', pull: true });
      const policy = await readAccountPolicy(f.db, 'codex');
      // B is drained with pull: a pull onto it and a return off it both count.
      expect(drainPulls(policy, A, B)).toBe(true);
      expect(drainPulls(policy, B, A)).toBe(true);
      expect(drainPulls(policy, A, 99)).toBe(false);
      expect(switchUrgent('drain', true, 40, 96, true)).toBe(true);
      expect(switchUrgent('drain', true, 40, 96, false)).toBe(false);
      // `pull` never turns a balancing move urgent.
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
