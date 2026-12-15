import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { supervisorFixture } from './helpers/supervisor.js';
import { loadTestEnv } from './helpers/test-keyring.js';
import { AgentMessagingService } from '../src/services/agent-messaging.js';
import { mutateOwnerState } from '../src/control-plane/state/runtime.js';
import { stageUpdate } from '../src/control-plane/state/rows.js';
import type { StateSeed } from '../src/control-plane/state/catalog.js';
import { watchdogPolicy } from '../src/control-plane/streams/policies.js';
import { WatchdogsService } from '../src/services/watchdogs.js';
import { tickOwnedSchedules } from '../src/services/schedules/owner.js';
import { tickOwnedWatchdogs } from '../src/services/schedules/watchdog-owner.js';
import { AccountSwitchService } from '../src/services/account-switch.js';
import { ProviderAccountsService } from '../src/services/provider-accounts.js';
import { DEFAULT_ACCOUNT_POLICY, liveSwitchKey } from '../src/services/account-policy.js';
import {
  parseQuotaExhaustion,
  quotaExhaustedKey,
  previousAccountRefusal,
  quotaExhaustionEnd,
  recordQuotaExhaustion,
  reconcileQuotaExhaustion,
} from '../src/services/quota-exhaustion.js';
import { CONTINUE_ADOPTION_GRACE_MS, poolContinuePossible, poolRecoveryApplies, quotaRecoveryGate, QUOTA_SWITCH_WAIT_MS } from '../src/services/quota-pool.js';
import { quotaResumeGate, quotaSnapshot } from '../src/services/quota-observation.js';
import {
  quotaContinuationPending,
  quotaContinueFence,
  quotaSwitchContinuation,
  quotaSwitchWatchdog,
  QUOTA_SWITCH_CONTINUATION,
} from '../src/services/watchdog-lifecycle.js';
import { decrypt } from '../src/security/secret-box.js';
import { withNativePrincipal } from '../src/control-plane/state/native-principal.js';
import { PlansService } from '../src/services/plans.js';
import { PLANS_ENABLED_FLAG } from '../src/services/plans/contract.js';
import { addressBrief } from '../src/services/plans/reinject.js';

const HOST = 94251;
const A = 1;
const B = 2;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const HOUR = 3_600_000;

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

interface PoolOptions {
  engine?: string;
  /** Account policy mode of the engine (default: the stored default, `auto`). */
  mode?: 'auto' | 'manual';
  /** Readings of the two accounts; A lags at 93 % by default, B has room. */
  a?: { short?: number; shortReset?: string; weekly?: number; weeklyReset?: string };
  b?: { short?: number; shortReset?: string; weekly?: number; weeklyReset?: string } | null;
  /** Leave the host without a resident daemon. */
  noDaemon?: boolean;
  quotaPolicy?: Record<string, unknown>;
  /** Turn live switching on for a non-Claude engine, its lease advertising `live`. */
  liveSwitch?: boolean;
  /** A second scope of the fixture host on account A (`lease-c`, `scope-2`), as a second Grok launch. */
  secondScope?: boolean;
}

/** Two accounts of one engine, one scope of the fixture host bound to A. */
function pool(options: PoolOptions = {}) {
  const engine = options.engine ?? 'claude';
  const now = new Date().toISOString();
  const reading = (id: number, accountId: number, r: NonNullable<PoolOptions['a']>) => ({
    id,
    accountId,
    hostId: HOST,
    source: 'statusline',
    fiveHourUsedPercent: r.short ?? null,
    fiveHourResetsAt: r.short === undefined ? null : (r.shortReset ?? at(2 * HOUR)),
    sevenDayUsedPercent: r.weekly ?? null,
    sevenDayResetsAt: r.weekly === undefined ? null : (r.weeklyReset ?? at(72 * HOUR)),
    fetchedAt: now,
    createdAt: now,
  });
  const versions = [
    { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
    ...(options.mode ? [{ name: `account_policy_${engine}`, version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, mode: options.mode }), updatedAt: now }] : []),
    { name: liveSwitchKey(engine as 'grok'), version: options.liveSwitch ? '1' : '0', updatedAt: now },
    ...(options.quotaPolicy ? [{ name: `quota_policy_${engine}`, version: JSON.stringify({ unlimited: false, short_warn_percent: 85, long_warn_percent: 85, short_auto_resume: true, long_auto_resume: false, ...options.quotaPolicy }), updatedAt: now }] : []),
  ];
  const f = supervisorFixture(engine, {
    versions,
    ...(options.noDaemon ? { hostDaemons: [] } : {}),
    providerAccounts: [A, B].map((id) => ({
      id, engine, label: id === A ? 'alpha@example.test' : 'beta@example.test', identityKey: `identity-${id}`, mergedIntoAccountId: null,
      state: 'enabled', payloadId: 10 + id, generation: 1, lastSelectedAt: null, createdAt: now, updatedAt: now,
    })),
    authPayloads: [A, B].map((id) => ({ id: 10 + id, accountId: id, engine, verificationState: 'verified', verificationReason: null, verificationCheckedAt: now, createdAt: now })),
    providerAccountSessions: [{
      id: 'lease-a', hostId: HOST, engine, scopeId: 'scope-1', accountId: A, ownershipMode: 'connection', expiresAt: at(HOUR), createdAt: now,
      bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-6 * HOUR),
      switchModes: options.liveSwitch ? 'live' : null,
    }, ...(options.secondScope ? [{
      id: 'lease-c', hostId: HOST, engine, scopeId: 'scope-2', accountId: A, ownershipMode: 'connection', expiresAt: at(HOUR), createdAt: now,
      bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-6 * HOUR),
      switchModes: options.liveSwitch ? 'live' : null,
    }] : [])],
    // Grok's billing window: A lags at 93 %, B has room (monthly periods).
    grokUsageSnapshots: engine === 'grok'
      ? [[A, 93], [B, 30]].map(([accountId, used]) => ({ accountId, planName: 'SuperGrok', planFetchedAt: now, planErrorCode: null, usedPercent: used,
          periodType: 'monthly', periodStartsAt: at(-20 * 24 * HOUR), periodResetsAt: at(10 * 24 * HOUR), shared: 0, fetchedAt: now, checkedAt: now, errorCode: null }))
      : [],
    claudeUsageSnapshots: engine === 'claude'
      ? [reading(1, A, options.a ?? { short: 93, weekly: 40 }), ...(options.b === null ? [] : [reading(2, B, options.b ?? { short: 20, weekly: 30 })])]
      : [],
  } as unknown as StateSeed);
  closers.push(f.close);
  return f;
}
type Fixture = ReturnType<typeof pool>;

async function patch(f: Fixture, table: 'agentSessions' | 'agentWatchdogs' | 'agentScheduleRuns' | 'providerAccounts', id: string | number, value: Record<string, unknown>) {
  await mutateOwnerState(f.owner, { kind: 'test.patch', payload: { id }, prepare: (ctx) => { stageUpdate(ctx, table as 'agentSessions', id as string, value); return null; } });
}

/** The session as a live, idle Claude session on account A with its channel receiver attached. */
async function idleOnA(f: Fixture, extra: Record<string, unknown> = {}, receiver = true) {
  const a = f.agents[0]!, generation = randomUUID();
  await patch(f, 'agentSessions', a.id, {
    providerAccountId: A,
    activeTurnId: null,
    receiver: receiver ? { generation, native_session_id: a.native, heartbeat_at: f.now, probes: { peer: true }, failure: null } : null,
    activity: { generation, native_session_id: a.native, binding_generation: 1, state: 'idle', wait_reason: null, sequence: 3,
      received_at: f.now, changed_at: f.now, expires_at: '2099-01-01T00:00:00Z', receiver_bound: true },
    ...extra,
  });
  if (receiver)
    f.presence.attach({ connectionId: randomUUID(), hostId: HOST, username: 'root',
      scope: { topic: 'receiver', session_id: a.id, binding_generation: 1, receiver_generation: generation } });
  return a;
}

async function attachNativeDelivery(f: Fixture, a: Fixture['agents'][number]) {
  const instance = randomUUID();
  await mutateOwnerState(f.owner, { kind: 'test.native', payload: {}, prepare(ctx) {
    ctx.draft.upsert('agentNativeControls', { sessionId: a.id, instanceId: instance, bindingGeneration: 1,
      status: 'ready', requestId: null, clientMessageId: null, actorId: null, updatedAt: f.now });
    stageUpdate(ctx, 'agentBusAddresses', a.addressId, { adapterCapabilities: { execution_contract_version: 2, watchdog_protocol_version: 1 } });
    return null;
  } });
  f.presence.attach({ connectionId: randomUUID(), hostId: HOST, username: 'root', scope: { topic: 'session', session_id: a.id, binding_generation: 1, native_instance_id: instance } });
  const bus = new AgentMessagingService(f.db, loadTestEnv(), f.keyring);
  const receiver = f.state.snapshot().sessions.get(a.id)!.receiver as { generation: string };
  return {
    claim: (claimId: string) => bus.claimForSession(a.id, f.token, claimId, receiver.generation),
    accept: (id: string, claimId: string) => bus.acknowledgeSessionDelivery(a.id, f.token, id, { claimId, outcome: 'accepted', upstreamSessionId: a.native }),
  };
}

const quotaFailure = (f: Fixture, extra: Record<string, unknown> = {}) => ({ last_progress_at: f.now, failure: 'capacity' as const, quota_limit: true, ...extra });
const watchdogs = (f: Fixture) => f.state.snapshot().table('agentWatchdogs').all();
const continuation = (f: Fixture) => watchdogs(f).find((w) => quotaSwitchWatchdog(w));
const marker = (f: Fixture, id = A) => parseQuotaExhaustion(f.state.snapshot().setting(quotaExhaustedKey(id)));
const lease = (f: Fixture) => f.state.snapshot().table('providerAccountSessions').get('lease-a')!;
const scheduleMessages = (f: Fixture) => f.state.snapshot().messages.all().filter((m) => m.kind === 'schedule');
const soon = () => new Date(Date.now() + 11_000);

describe('how long a provider usage-limit refusal holds an account back', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  const short = (used: number, reset: string) => ({ kind: 'short' as const, used_percent: used, resets_at: reset, source: 'claude_statusline' });
  const long = (used: number, reset: string) => ({ kind: 'long' as const, used_percent: used, resets_at: reset, source: 'claude_statusline' });

  it('believes the reset the provider stated and names its window', () => {
    expect(quotaExhaustionEnd(now, '2026-11-26T14:00:00Z', [short(93, '2026-11-26T14:02:00Z'), long(40, '2026-11-29T00:00:00Z')]))
      .toEqual({ until: '2026-11-26T14:00:00.000Z', window: 'short', source: 'provider_reset' });
    expect(quotaExhaustionEnd(now, '2026-11-29T00:00:00Z', [short(93, '2026-11-26T14:00:00Z'), long(60, '2026-11-29T00:05:00Z')]))
      .toMatchObject({ until: '2026-11-29T00:00:00.000Z', window: 'long' });
    // Further out than a short window can be: a long one, even with no reading of it.
    expect(quotaExhaustionEnd(now, '2026-11-28T15:00:00Z', [])).toMatchObject({ window: 'long', source: 'provider_reset' });
    expect(quotaExhaustionEnd(now, '2026-11-26T13:00:00Z', [])).toMatchObject({ window: null, source: 'provider_reset' });
  });

  it('does not believe a reset that is past or absurdly far away', () => {
    expect(quotaExhaustionEnd(now, '2026-11-26T11:00:00Z', []).source).toBe('default');
    expect(quotaExhaustionEnd(now, '2027-01-01T00:00:00Z', []).source).toBe('default');
    expect(quotaExhaustionEnd(now, 'tomorrow', []).source).toBe('default');
  });

  it('infers the window that is furthest along, for at most one short window', () => {
    expect(quotaExhaustionEnd(now, undefined, [short(93, '2026-11-26T14:00:00Z'), long(60, '2026-11-29T00:00:00Z')]))
      .toEqual({ until: '2026-11-26T14:00:00.000Z', window: 'short', source: 'window_reset' });
    expect(quotaExhaustionEnd(now, undefined, [short(20, '2026-11-26T14:00:00Z'), long(97, '2026-11-29T00:00:00Z')]))
      .toEqual({ until: '2026-11-26T17:00:00.000Z', window: 'long', source: 'window_reset' });
  });

  it('falls back to thirty minutes when no reading comes close to a limit', () => {
    expect(quotaExhaustionEnd(now, undefined, [short(20, '2026-11-26T14:00:00Z'), long(30, '2026-11-29T00:00:00Z')]))
      .toEqual({ until: '2026-11-26T12:30:00.000Z', window: null, source: 'default' });
    // A reading whose window has ended, and an emulated budget, say nothing.
    expect(quotaExhaustionEnd(now, undefined, [short(99, '2026-11-26T11:00:00Z'), { kind: 'short', used_percent: 100, resets_at: '2026-11-26T14:00:00Z', source: 'emulated' }]).source).toBe('default');
  });

  it('reads a stored marker only while it holds', () => {
    const stored = JSON.stringify({ at: '2026-11-26T12:00:00Z', until: '2026-11-26T14:00:00Z', window: 'short', source: 'provider_reset', short_resets_at: '2026-11-26T14:00:00Z', long_resets_at: null, host_id: 7, session_id: 's' });
    expect(parseQuotaExhaustion(stored, now)).toMatchObject({ until: '2026-11-26T14:00:00Z', window: 'short', source: 'provider_reset', host_id: 7 });
    expect(parseQuotaExhaustion(stored, Date.parse('2026-11-26T14:00:00Z'))).toBeNull();
    expect(parseQuotaExhaustion('not json', now)).toBeNull();
    expect(parseQuotaExhaustion('{"until":"2026-11-26T14:00:00Z"}', now)).toBeNull();
    expect(parseQuotaExhaustion(null, now)).toBeNull();
  });
});

describe('the failed turn as the newest activity of its session', () => {
  const armed = '2026-11-26T12:00:00.000Z';
  const activity = (state: string, changed: string) => ({ activity: { state, changed_at: changed }, endedAt: null });

  it('is clear while nothing happened after the failure', () => {
    expect(quotaContinueFence(activity('idle', '2026-11-26T11:59:58.000Z'), armed)).toBe('clear');
    // The failed turn's own idle report may trail the failure report a little.
    expect(quotaContinueFence(activity('idle', '2026-11-26T12:00:10.000Z'), armed)).toBe('clear');
    expect(quotaContinueFence({ activity: null }, armed)).toBe('clear');
    expect(quotaContinueFence(null, armed)).toBe('clear');
  });
  it('is superseded by any later turn and deferred by a running one', () => {
    expect(quotaContinueFence(activity('working', '2026-11-26T12:01:00.000Z'), armed)).toBe('superseded');
    expect(quotaContinueFence(activity('idle', '2026-11-26T12:03:00.000Z'), armed)).toBe('superseded');
    expect(quotaContinueFence(activity('working', '2026-11-26T11:50:00.000Z'), armed)).toBe('busy');
    expect(quotaContinueFence(activity('waiting', '2026-11-26T12:00:05.000Z'), armed)).toBe('busy');
  });
  it('does not take decayed hook evidence for a turn', () => {
    // 45 seconds without a hook the wrapper reports `unknown`: a change of
    // state, long after the failure, and still the same idle prompt.
    expect(quotaContinueFence(activity('unknown', '2026-11-26T12:00:47.000Z'), armed)).toBe('clear');
    expect(quotaContinueFence(activity('unknown', '2026-11-26T12:30:00.000Z'), armed)).toBe('clear');
  });
  it('follows the native turn proof where the session reports one', () => {
    const at = Date.parse(armed);
    const proof = (state: string, observed: number, activityState = 'unknown') =>
      ({ activity: { state: activityState, changed_at: '2026-11-26T12:00:47.000Z', turn_proof: { state, observed_at_ms: observed } }, endedAt: null });
    // StopFailure leaves the proof unknown; so does a reconnect, whenever it happens.
    expect(quotaContinueFence(proof('unknown', at - 1000), armed, at + 60_000)).toBe('clear');
    expect(quotaContinueFence(proof('unknown', at + 300_000), armed, at + 400_000)).toBe('clear');
    // The activity state has decayed or was re-reported; the proof has not moved.
    expect(quotaContinueFence(proof('unknown', at - 1000, 'idle'), armed, at + 60_000)).toBe('clear');
    // A prompt after the failure: a turn runs, or ran and ended.
    expect(quotaContinueFence(proof('active', at + 60_000), armed, at + 61_000)).toBe('superseded');
    expect(quotaContinueFence(proof('idle', at + 90_000), armed, at + 91_000)).toBe('superseded');
    // The failed turn's own last event has not been replaced yet.
    expect(quotaContinueFence(proof('active', at - 2000), armed, at + 5000)).toBe('busy');
    // An `active` nothing confirmed for ten minutes no longer says a turn runs.
    expect(quotaContinueFence(proof('active', at - 2000), armed, at + 11 * 60_000)).toBe('clear');
    expect(quotaContinueFence(proof('idle', at - 2000), armed, at + 5000)).toBe('clear');
  });
  it('names the account in the delivered text', () => {
    expect(quotaSwitchContinuation(QUOTA_SWITCH_CONTINUATION, { id: 2, label: 'beta@example.test' }))
      .toMatch(/^The previous turn failed on a provider quota limit and now continues on account beta@example\.test \(#2\)\. Continue where you left off; check quota_get before heavy work; do not invent new work\./);
    expect(quotaSwitchContinuation(QUOTA_SWITCH_CONTINUATION, { id: null, label: null })).toContain('continues on another account of the pool.');
  });
});

describe('a provider usage limit marks the account exhausted', () => {
  it('scores the account 100 despite a lagging reading and moves its scope at once', async () => {
    const f = pool(), a = await idleOnA(f);
    const switches = new AccountSwitchService(f.db, f.keyring);
    expect((await switches.pool('claude')).find((x) => x.id === A)).toMatchObject({ score: 93, exhausted_until: null });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    // 93 % was the last successful response; the refusal is newer than that.
    const set = marker(f)!;
    expect(set).toMatchObject({ window: 'short', source: 'window_reset', host_id: HOST, session_id: a.id });
    expect(Date.parse(set.until)).toBeGreaterThan(Date.now() + HOUR);
    const listed = await switches.pool('claude');
    expect(listed.find((x) => x.id === A)).toMatchObject({ score: 100, short_used_percent: 93, exhausted_until: set.until });
    expect(listed.find((x) => x.id === B)!.score).toBe(30);
    // The dwell does not hold a scope on a full account: the switch is pending.
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B, desiredReason: 'policy' });
    expect(f.fake.inserts.some((x) => (x.values as Record<string, unknown>).action === 'provider_account.quota_exhausted')).toBe(true);
  });

  it('uses the reset the provider printed', async () => {
    const f = pool(), a = await idleOnA(f), reset = new Date(Math.floor(Date.now() / 1000) * 1000 + 90 * 60_000).toISOString();
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { retry_not_before: reset }));
    expect(marker(f)).toMatchObject({ until: reset, source: 'provider_reset' });
  });

  it('sends a new launch to another account while the marker holds', async () => {
    const f = pool({ a: { short: 10, weekly: 5 } }), a = await idleOnA(f);
    const accounts = new ProviderAccountsService(f.db, f.keyring);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    // By its readings A (10 %) would win against B (30 %).
    expect((await accounts.acquire(HOST, 'claude', 'scope-2', 'lease-new', 95)).account.id).toBe(B);
  });

  it('keeps the stronger statement when a second session fails on the same account', async () => {
    const f = pool(), a = await idleOnA(f), reset = new Date(Math.floor(Date.now() / 1000) * 1000 + 90 * 60_000).toISOString();
    const first = await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: a.id, retryNotBefore: reset });
    const second = await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 'other' });
    expect(second).toEqual(first);
    expect(marker(f)!.session_id).toBe(a.id);
  });

  it('concludes nothing for an account the host does not run on, an unlimited one or another engine', async () => {
    const f = pool();
    expect(await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: B, hostId: HOST, sessionId: 's' })).toBeNull();
    expect(await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST + 1, sessionId: 's' })).toBeNull();
    const unlimited = pool({ quotaPolicy: { unlimited: true } });
    expect(await recordQuotaExhaustion(unlimited.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: 's' })).toBeNull();
    // Every engine keeps the marker, live switching on or off: it steers new launches.
    for (const engine of ['codex', 'grok', 'kimi'] as const) {
      const other = pool({ engine });
      expect(await recordQuotaExhaustion(other.db, { engine, accountId: A, hostId: HOST, sessionId: 's' })).not.toBeNull();
      expect(other.state.snapshot().setting(quotaExhaustedKey(A))).toBeTruthy();
    }
  });

  it('is ended by a reading of a new window, never by the same or a lower figure of the old one', async () => {
    const f = pool(), a = await idleOnA(f);
    const set = (await recordQuotaExhaustion(f.db, { engine: 'claude', accountId: A, hostId: HOST, sessionId: a.id }))!;
    // A session that has not asked the provider since repeats its old reading.
    expect(await reconcileQuotaExhaustion(f.db, 'claude', A, { short_resets_at: set.short_resets_at, long_resets_at: set.long_resets_at })).toBe(false);
    // The weekly window is not the one that ran out.
    expect(await reconcileQuotaExhaustion(f.db, 'claude', A, { short_resets_at: set.short_resets_at, long_resets_at: at(200 * HOUR) })).toBe(false);
    expect(marker(f)).not.toBeNull();
    expect(await reconcileQuotaExhaustion(f.db, 'claude', A, { short_resets_at: at(7 * HOUR), long_resets_at: set.long_resets_at })).toBe(true);
    expect(f.state.snapshot().setting(quotaExhaustedKey(A))).toBeFalsy();
    expect(f.fake.inserts.some((x) => (x.values as Record<string, unknown>).action === 'provider_account.quota_exhaustion_cleared')).toBe(true);
  });
});

describe('a Grok credit exhaustion with live switching on (multi-account phase 2)', () => {
  it('marks the account until its billing window resets and moves the launch scope', async () => {
    const f = pool({ engine: 'grok', liveSwitch: true }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    const set = marker(f)!;
    expect(set).toMatchObject({ host_id: HOST, session_id: a.id });
    expect(set.long_resets_at).toBe(f.state.snapshot().table('grokUsageSnapshots').get(A)!.periodResetsAt);
    expect((await new AccountSwitchService(f.db, f.keyring).pool('grok')).find((x) => x.id === A)).toMatchObject({ score: 100, exhausted_until: set.until });
    expect(lease(f)).toMatchObject({ accountId: A, desiredAccountId: B });
    // A reading of the next billing period ends it.
    expect(await reconcileQuotaExhaustion(f.db, 'grok', A, { short_resets_at: null, long_resets_at: set.long_resets_at })).toBe(false);
    expect(await reconcileQuotaExhaustion(f.db, 'grok', A, { short_resets_at: null, long_resets_at: at(40 * 24 * HOUR) })).toBe(true);
    expect(f.state.snapshot().setting(quotaExhaustedKey(A))).toBeFalsy();
  });

  it('marks the account but moves nothing while the operator has live switching off', async () => {
    const f = pool({ engine: 'grok' }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(f.state.snapshot().setting(quotaExhaustedKey(A))).toBeTruthy();
    expect(lease(f).desiredAccountId).toBeNull();
    expect(continuation(f)).toBeUndefined();
  });
});

describe('a quota-failed Claude turn continues on the next pool account', () => {
  it('arms one continuation that neither terminates nor times the idle session', async () => {
    const f = pool(), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    const view = await dogs.activity(a.id, f.token, quotaFailure(f));
    const dog = continuation(f)!;
    expect(watchdogs(f)).toHaveLength(1);
    expect(dog).toMatchObject({ status: 'capacity_wait', lastError: 'quota_switch', quotaAccountId: A, quotaWindow: 'short', createdBy: `quota:${a.id}`, sessionId: a.id });
    expect(dog.taskKey.startsWith(`quota-switch:${a.native}:`)).toBe(true);
    const due = Date.parse(f.state.snapshot().table('agentSchedules').get(dog.scheduleId)!.nextDueAt!);
    expect(due - Date.now()).toBeGreaterThan(5_000);
    expect(due - Date.now()).toBeLessThan(15_000);
    // The same failure retained and sent again at exit as a bare capacity
    // failure would terminate under any other watchdog.
    expect(view).toMatchObject({ terminate_requested: false, progress_timeout_seconds: null });
    await dogs.activity(a.id, f.token, { last_progress_at: f.now, failure: 'capacity' });
    expect(watchdogPolicy(f.state.snapshot(), f.state.snapshot().sessions.get(a.id)!)).toMatchObject({ terminate_requested: false, progress_timeout_seconds: null });
    expect(watchdogs(f)).toHaveLength(1);
    expect(await quotaContinuationPending(f.db, [a.addressId, f.agents[1]!.addressId])).toEqual(new Set([a.addressId]));
    // The stored prompt has no watchdog preamble: nothing is left for the agent to finish.
    const stored = f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === dog.scheduleId)!.values as Record<string, unknown>;
    expect(decrypt(String(stored.promptEnc), f.keyring)).toBe(QUOTA_SWITCH_CONTINUATION);
  });

  it('waits for the live switch and then delivers one continuation naming the new account', async () => {
    const f = pool(), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, quotaFailure(f));
    const dog = continuation(f)!;
    await tickOwnedSchedules(f.db, f.keyring, soon());
    // Another account has room, but the scope has not switched yet.
    const run = () => f.state.snapshot().table('agentScheduleRuns').by('scheduleId', dog.scheduleId)[0]!;
    expect(run()).toMatchObject({ status: 'capacity_wait', lastError: 'quota_switch_wait', messageId: null });
    expect(scheduleMessages(f)).toHaveLength(0);
    await tickOwnedWatchdogs(f.db, soon());
    expect(continuation(f)!.status).toBe('capacity_wait');
    // The wrapper commits the switch at the turn boundary: the session runs on B.
    await patch(f, 'agentSessions', a.id, { providerAccountId: B });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 30_000));
    expect(run().status).toBe('queued');
    const [message] = scheduleMessages(f);
    expect(scheduleMessages(f)).toHaveLength(1);
    expect(message).toMatchObject({ targetAddressId: a.addressId, status: 'queued' });
    const body = decrypt(String((f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === message!.id)!.values as Record<string, unknown>).contentEnc), f.keyring);
    expect(body).toMatch(/^The previous turn failed on a provider quota limit and now continues on account beta@example\.test \(#2\)\./);
    expect(continuation(f)).toMatchObject({ quotaAttempts: 1 });
    // Further ticks never queue a second one.
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 60_000));
    expect(scheduleMessages(f)).toHaveLength(1);
  });

  it('appends the current plan brief to the continuation and leaves the stored continuation as written (card #2 D10)', async () => {
    const f = pool(), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    await mutateOwnerState(f.owner, { kind: 'test.plans', payload: {}, prepare: (ctx) => {
      ctx.draft.upsert('versions', { name: PLANS_ENABLED_FLAG, version: '1', updatedAt: f.now });
      return null;
    } });
    const plans = new PlansService({ db: f.db, keyring: f.keyring });
    await withNativePrincipal({ sessionId: a.id, bridgeToken: f.token }, () => plans.create({
      request_id: `req-${randomUUID()}`, title: 'Quota plan', slug: 'quota-plan', requester: { kind: 'admin', id: '1', display: 'Operator' }, order: 'Go on.',
      rules: {}, start_state: {}, target: { statement: 'Survive the quota switch.' }, steps: [{ key: 'Q1', title: 'Keep going', goal: 'Continue' }],
    }, plans.context({ id: HOST })));
    await dogs.activity(a.id, f.token, quotaFailure(f));
    const dog = continuation(f)!;
    await patch(f, 'agentSessions', a.id, { providerAccountId: B });
    await tickOwnedSchedules(f.db, f.keyring, soon());
    const [message] = scheduleMessages(f);
    const body = decrypt(String((f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === message!.id)!.values as Record<string, unknown>).contentEnc), f.keyring);
    const brief = addressBrief(f.state.snapshot(), a.addressId)!.brief;
    expect(body).toMatch(/^The previous turn failed on a provider quota limit and now continues on account beta@example\.test \(#2\)\./);
    expect(body.endsWith(`\n\n${brief}`)).toBe(true);
    expect(brief).toMatch(/^PLAN\/1 quota-plan rev \d+ · active · you: coordinator/);
    const stored = f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === dog.scheduleId)!.values as Record<string, unknown>;
    expect(decrypt(String(stored.promptEnc), f.keyring)).toBe(QUOTA_SWITCH_CONTINUATION);
  });

  it('reaches the running session without a resident daemon, and waits while it has no receiver', async () => {
    const f = pool({ noDaemon: true }), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, quotaFailure(f));
    await patch(f, 'agentSessions', a.id, { providerAccountId: B });
    await tickOwnedSchedules(f.db, f.keyring, soon());
    expect(scheduleMessages(f)).toHaveLength(1);

    const g = pool({ noDaemon: true }), b = await idleOnA(g);
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g));
    await patch(g, 'agentSessions', b.id, { providerAccountId: B, receiver: null });
    await tickOwnedSchedules(g.db, g.keyring, soon());
    expect(scheduleMessages(g)).toHaveLength(0);
    expect(continuation(g)!.status).toBe('capacity_wait');
    expect(g.state.snapshot().table('agentScheduleRuns').all().some((r) => r.status === 'blocked')).toBe(false);
  });

  it('drops the continuation when a new turn began after the failure', async () => {
    const f = pool(), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, quotaFailure(f));
    const session = f.state.snapshot().sessions.get(a.id)!;
    // The user typed: the session worked and went idle again.
    await patch(f, 'agentSessions', a.id, { providerAccountId: B, activity: { ...(session.activity as object), sequence: 9, changed_at: at(60_000) } });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 90_000));
    expect(scheduleMessages(f)).toHaveLength(0);
    expect(continuation(f)).toMatchObject({ status: 'disabled', lastError: 'quota_continue_superseded' });
  });

  it('defers while a turn is running and gives way to a watchdog the agent arms itself', async () => {
    const f = pool(), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.activity(a.id, f.token, quotaFailure(f));
    const session = f.state.snapshot().sessions.get(a.id)!;
    await patch(f, 'agentSessions', a.id, { providerAccountId: B, activity: { ...(session.activity as object), state: 'working' } });
    await tickOwnedSchedules(f.db, f.keyring, soon());
    expect(scheduleMessages(f)).toHaveLength(0);
    expect(continuation(f)!.status).toBe('capacity_wait');
    const own = await dogs.enable({ target: `agent:${a.addressId}`, task_key: 'my-task', continuation: 'Continue my task.', duration_seconds: 3600, progress_timeout_seconds: 600 }, `agent:${a.addressId}`, a.id);
    expect(own.status).toBe('watching');
    // The stopped row stays readable while the session lives (forSession), but only the agent's own one is live; its stop is persisted.
    expect(watchdogs(f).filter((w) => ['watching', 'recovering', 'capacity_wait'].includes(w.status)).map((w) => w.taskKey)).toEqual(['my-task']);
    expect(f.fake.updates.some((x) => x.set.status === 'disabled' && x.set.lastError === 'quota_continue_superseded')).toBe(true);
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 60_000));
    expect(scheduleMessages(f)).toHaveLength(0);
  });

  it('does not continue elsewhere under the manual account policy', async () => {
    const f = pool({ mode: 'manual' }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    // The refusal is still recorded; nothing moves and nothing continues elsewhere.
    expect(marker(f)).not.toBeNull();
    expect(continuation(f)).toBeUndefined();
    expect(lease(f).desiredAccountId).toBeNull();
    expect(await poolContinuePossible(f.db, 'claude', A)).toBe(false);
    // What is left is the quota policy's reset recovery on the account itself:
    // it waits for A's reset, though B has room.
    const [dog] = watchdogs(f);
    expect(watchdogs(f)).toHaveLength(1);
    expect(dog).toMatchObject({ taskKey: `quota:${a.native}`, status: 'capacity_wait', lastError: 'capacity', quotaAccountId: A });
    const due = Date.parse(f.state.snapshot().table('agentSchedules').get(dog!.scheduleId)!.nextDueAt!);
    expect(due).toBe(Date.parse(marker(f)!.until) + 60_000);
    // A session of a peer delivery gets neither.
    const g = pool({ mode: 'manual' }), b = await idleOnA(g, { invocationKind: 'peer_delivery' });
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g));
    expect(watchdogs(g)).toHaveLength(0);
  });

  it('never continues a peer delivery session or one without a receiver', async () => {
    const f = pool(), a = await idleOnA(f, { invocationKind: 'peer_delivery' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(marker(f)).not.toBeNull();
    expect(watchdogs(f)).toHaveLength(0);
    const g = pool(), b = await idleOnA(g, {}, false);
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g));
    expect(continuation(g)).toBeUndefined();
  });

  it('does not continue elsewhere when no other account has room, or for a transient capacity failure', async () => {
    const full = pool({ b: { short: 100, weekly: 30 } }), a = await idleOnA(full);
    await new WatchdogsService(full.db, full.keyring).activity(a.id, full.token, quotaFailure(full));
    expect(marker(full)).not.toBeNull();
    expect(continuation(full)).toBeUndefined();
    const f = pool(), b = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(b.id, f.token, { last_progress_at: f.now, failure: 'capacity' });
    expect(marker(f)).toBeNull();
    expect(watchdogs(f)).toHaveLength(0);
  });

  it('leaves the other engines as they were', async () => {
    for (const engine of ['codex', 'grok', 'kimi']) {
      const f = pool({ engine }), a = await idleOnA(f);
      await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
      // The refusal is recorded (it steers new launches); nothing moves or continues.
      expect(f.state.snapshot().setting(quotaExhaustedKey(A))).toBeTruthy();
      expect(watchdogs(f)).toHaveLength(0);
      expect(lease(f).desiredAccountId).toBeNull();
    }
  });
});

describe('a recovery that cannot continue at once follows the pool', () => {
  const due = (f: Fixture, dog: { scheduleId: string }) => Date.parse(f.state.snapshot().table('agentSchedules').get(dog.scheduleId)!.nextDueAt!) - Date.now();
  const run = (f: Fixture, dog: { scheduleId: string }) => f.state.snapshot().table('agentScheduleRuns').by('scheduleId', dog.scheduleId)[0]!;
  const shortReset = (f: Fixture, id: number) => f.state.snapshot().table('claudeUsageSnapshots').get(id)!.fiveHourResetsAt!;
  const full = { short: 100, shortReset: at(HOUR), weekly: 30 };

  it('waits for the earliest reset of a full pool, not for the account the turn failed on', async () => {
    const f = pool({ a: { short: 100, shortReset: at(4 * HOUR), weekly: 40 }, b: full }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    const [dog] = watchdogs(f);
    expect(watchdogs(f)).toHaveLength(1);
    // No account has room: the reset recovery of the quota policy, not a continuation elsewhere.
    expect(dog).toMatchObject({ taskKey: `quota:${a.native}`, status: 'capacity_wait', lastError: 'capacity', quotaAccountId: A, quotaWindow: 'short' });
    // It looks after the usual five minutes instead of sleeping until A's reset in four hours.
    expect(due(f, dog!)).toBeLessThan(7 * 60_000);
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 7 * 60_000));
    expect(run(f, dog!)).toMatchObject({ status: 'capacity_wait', lastError: 'quota_wait', messageId: null,
      nextAttemptAt: new Date(Date.parse(shortReset(f, 2)) + 60_000).toISOString() });
  });

  it('arms that recovery on the refusal alone when the reading of the account lags', async () => {
    const f = pool({ a: { short: 93, shortReset: at(4 * HOUR), weekly: 40 }, b: full }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    const [dog] = watchdogs(f);
    expect(dog).toMatchObject({ taskKey: `quota:${a.native}`, status: 'capacity_wait', quotaAccountId: A, quotaWindow: 'short', quotaResetAt: marker(f)!.until });
    expect(due(f, dog!)).toBeLessThan(7 * 60_000);
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 7 * 60_000));
    expect(run(f, dog!)).toMatchObject({ status: 'capacity_wait', lastError: 'quota_wait',
      nextAttemptAt: new Date(Date.parse(shortReset(f, 2)) + 60_000).toISOString() });
  });

  it('arms nothing on a lagging reading without the refusal, or where the quota policy switches that window off', async () => {
    const lagging = { a: { short: 93, shortReset: at(4 * HOUR), weekly: 40 }, b: full };
    const f = pool(lagging), a = await idleOnA(f);
    // A wrapper before 0.9.213 reports the failure without `quota_limit`.
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, { last_progress_at: f.now, failure: 'capacity' });
    expect(watchdogs(f)).toHaveLength(0);
    const off = pool({ ...lagging, quotaPolicy: { short_auto_resume: false } }), b = await idleOnA(off);
    await new WatchdogsService(off.db, off.keyring).activity(b.id, off.token, quotaFailure(off));
    expect(marker(off)).not.toBeNull();
    expect(watchdogs(off)).toHaveLength(0);
    // A reset recovery terminates the session and only a resident daemon
    // resumes it: without one the refusal alone leaves the session alone.
    const away = pool({ ...lagging, noDaemon: true }), c = await idleOnA(away);
    await new WatchdogsService(away.db, away.keyring).activity(c.id, away.token, quotaFailure(away));
    expect(marker(away)).not.toBeNull();
    expect(watchdogs(away)).toHaveLength(0);
  });

  it('arms no terminating recovery on a fresh full reading where no resident daemon resumes the session', async () => {
    // The reset recovery requests termination; only a resident daemon starts
    // the session again. A fresh 100 % reading is no exception to that.
    const away = pool({ a: { short: 100, shortReset: at(4 * HOUR), weekly: 40 }, b: full, noDaemon: true }), c = await idleOnA(away);
    await new WatchdogsService(away.db, away.keyring).activity(c.id, away.token, quotaFailure(away));
    expect(watchdogs(away).filter((w) => w.taskKey.startsWith('quota:'))).toHaveLength(0);
    // Without the refusal flag (an older wrapper) the same.
    const older = pool({ a: { short: 100, shortReset: at(4 * HOUR), weekly: 40 }, b: full, noDaemon: true }), d = await idleOnA(older);
    await new WatchdogsService(older.db, older.keyring).activity(d.id, older.token, { last_progress_at: older.now, failure: 'capacity' });
    expect(watchdogs(older)).toHaveLength(0);
    // With the daemon the recovery is armed, as before.
    const home = pool({ a: { short: 100, shortReset: at(4 * HOUR), weekly: 40 }, b: full }), e = await idleOnA(home);
    await new WatchdogsService(home.db, home.keyring).activity(e.id, home.token, quotaFailure(home));
    expect(watchdogs(home).filter((w) => w.taskKey === `quota:${e.native}`)).toHaveLength(1);
  });

  it("does not park an agent's own watchdog on the reset of the failed account while the pool decides", async () => {
    const reset = new Date(Math.floor(Date.now() / 1000) * 1000 + 3 * HOUR).toISOString();
    const own = { task_key: 'my-task', continuation: 'Continue my task.', duration_seconds: 3600, progress_timeout_seconds: 600 };
    const f = pool(), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.enable({ target: `agent:${a.addressId}`, ...own }, `agent:${a.addressId}`, a.id);
    await dogs.activity(a.id, f.token, quotaFailure(f, { retry_not_before: reset }));
    expect(watchdogs(f)).toHaveLength(1);
    expect(watchdogs(f)[0]).toMatchObject({ taskKey: 'my-task', status: 'capacity_wait' });
    // The provider's reset is about account A; the relaunch gets another account.
    expect(due(f, watchdogs(f)[0]!)).toBeLessThan(7 * 60_000);
    // Without a pool to decide (manual distribution) the hint holds, as before.
    const manual = pool({ mode: 'manual' }), b = await idleOnA(manual), manualDogs = new WatchdogsService(manual.db, manual.keyring);
    await manualDogs.enable({ target: `agent:${b.addressId}`, ...own }, `agent:${b.addressId}`, b.id);
    await manualDogs.activity(b.id, manual.token, quotaFailure(manual, { retry_not_before: reset }));
    expect(due(manual, watchdogs(manual)[0]!)).toBeGreaterThan(2.9 * HOUR);
  });

  it('keeps a watchdog that was already running when a weekly refusal moved its session (incident 2026-11-30)', async () => {
    // The default quota policy does not wait for a weekly reset. A watchdog the
    // session already had (the supervisor's, or the agent's own) took the
    // refusal's stamp and the next tick blocked it `quota_policy_disabled`,
    // although the pool had moved the session to an account with room.
    const own = { task_key: 'my-task', continuation: 'Continue my task.', duration_seconds: 3600, progress_timeout_seconds: 600 };
    const weekly = { a: { short: 20, weekly: 100, weeklyReset: at(6 * HOUR) } };
    const f = pool(weekly), a = await idleOnA(f), dogs = new WatchdogsService(f.db, f.keyring);
    await dogs.enable({ target: `agent:${a.addressId}`, ...own }, `agent:${a.addressId}`, a.id);
    await dogs.activity(a.id, f.token, quotaFailure(f));
    expect(watchdogs(f)[0]).toMatchObject({ taskKey: 'my-task', quotaAccountId: A, quotaWindow: 'long' });
    await tickOwnedWatchdogs(f.db, soon());
    expect(watchdogs(f)[0]!.status).not.toBe('blocked');
    expect(watchdogs(f)[0]!.lastError).not.toBe('quota_policy_disabled');
    // Without a pool to decide (manual distribution) the account's policy holds, as before.
    const manual = pool({ ...weekly, mode: 'manual' }), b = await idleOnA(manual), manualDogs = new WatchdogsService(manual.db, manual.keyring);
    await manualDogs.enable({ target: `agent:${b.addressId}`, ...own }, `agent:${b.addressId}`, b.id);
    await manualDogs.activity(b.id, manual.token, quotaFailure(manual));
    await tickOwnedWatchdogs(manual.db, soon());
    expect(watchdogs(manual)[0]).toMatchObject({ status: 'blocked', lastError: 'quota_policy_disabled' });
  });

  async function queuedSupervisorRecovery() {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const f = pool({ a: { short: 20, weekly: 100 } });
    const a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await f.service.setEnabled(true, 1);
    await f.service.report(a.id, f.token, { task_key: 'unfinished-task', state: 'working' });
    await f.service.tick();
    const dog = watchdogs(f).find(w => w.targetAddressId === a.addressId)!;
    expect(dog.createdBy).toBe('supervisor');

    await switchedToB(f, a.id);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { account_id: A, binding_generation: 1 }));
    expect(f.state.snapshot().table('agentWatchdogs').get(dog.id)).toMatchObject({ quotaAccountId: A, quotaWindow: 'long', status: 'capacity_wait' });
    vi.setSystemTime(new Date(f.state.snapshot().table('agentSchedules').get(dog.scheduleId)!.nextDueAt!));
    await tickOwnedSchedules(f.db, f.keyring);
    const [message] = scheduleMessages(f);
    expect(message).toMatchObject({ targetAddressId: a.addressId, status: 'queued', attempts: 0 });
    expect(f.state.snapshot().table('agentWatchdogs').get(dog.id)?.quotaAttempts).toBe(1);
    return { f, a, dog, messageId: message!.id, receiver: await attachNativeDelivery(f, a) };
  }

  it('delivers the supervisor recovery once after a mid-turn switch at the weekly limit', async () => {
    const { f, a, dog, messageId, receiver } = await queuedSupervisorRecovery();
    const claimId = randomUUID();
    expect(await receiver.claim(claimId)).toMatchObject({ message_id: messageId, target: { watchdog_native_session_id: a.native } });
    await receiver.accept(messageId, claimId);
    expect(f.state.snapshot().messages.get(messageId)).toMatchObject({ status: 'accepted', attempts: 1, deliverySessionId: a.id });
    await tickOwnedSchedules(f.db, f.keyring);
    expect(await receiver.claim(randomUUID())).toBeNull();
    expect(scheduleMessages(f)).toHaveLength(1);
    expect(f.state.snapshot().table('agentWatchdogs').get(dog.id)?.quotaAttempts).toBe(1);
  });

  it('rechecks the switched account before claim and again before acceptance', async () => {
    const { f, messageId, receiver } = await queuedSupervisorRecovery();
    await patch(f, 'providerAccounts', B, { state: 'paused' });
    expect(await receiver.claim(randomUUID())).toBeNull();
    expect(f.state.snapshot().messages.get(messageId)?.attempts).toBe(0);
    await patch(f, 'providerAccounts', B, { state: 'enabled' });
    const claimId = randomUUID();
    expect(await receiver.claim(claimId)).toMatchObject({ message_id: messageId });
    await patch(f, 'providerAccounts', B, { state: 'paused' });
    await expect(receiver.accept(messageId, claimId)).rejects.toMatchObject({ code: 'quota_recovery_disabled' });
    expect(f.state.snapshot().messages.get(messageId)?.status).toBe('leased');
  });

  it('applies only to an engine with live switching, the automatic policy and a second usable account', async () => {
    expect(await poolRecoveryApplies(pool().db, 'claude', A)).toBe(true);
    expect(await poolRecoveryApplies(pool({ mode: 'manual' }).db, 'claude', A)).toBe(false);
    const single = pool({ b: null });
    await patch(single, 'providerAccounts', B, { state: 'paused' });
    expect(await poolRecoveryApplies(single.db, 'claude', A)).toBe(false);
    for (const engine of ['codex', 'grok', 'kimi'] as const) expect(await poolRecoveryApplies(pool({ engine }).db, engine, A)).toBe(false);
  });
});

describe('the quota gate follows the pool, not the account the turn failed on', () => {
  const quota = (f: Fixture, patch: Record<string, unknown> = {}) => ({ account_id: A, window: 'short', reset_at: at(2 * HOUR), attempts: 0, attempt_at: null, native_session_id: f.agents[0]!.native, ...patch });
  const target = (f: Fixture) => f.state.snapshot().addresses.get(f.agents[0]!.addressId)!;
  const on = (accountId: number | null, endedAt: string | null = null) => ({ providerAccountId: accountId, endedAt });
  const mark = (f: Fixture, accountId = A) => recordQuotaExhaustion(f.db, { engine: 'claude', accountId, hostId: HOST, sessionId: f.agents[0]!.id });

  it('is ready as soon as the session runs on a usable account with room', async () => {
    const f = pool();
    await mark(f);
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f), target: target(f), session: on(B), now: Date.now() }))
      .toEqual({ ready: true, account_id: B, account_label: 'beta@example.test' });
    // A paused account is no place to continue on.
    await patch(f, 'providerAccounts', B, { state: 'paused' });
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f), target: target(f), session: on(B), now: Date.now() }))
      .toMatchObject({ wait_until: expect.any(String), reason: 'quota_wait' });
  });

  it('looks again shortly while the switch is pending, then falls back to the failed account', async () => {
    const f = pool();
    const set = (await mark(f))!;
    const now = Date.now();
    const pending = await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f), target: target(f), session: on(A), now });
    expect(pending).toMatchObject({ reason: 'quota_switch_wait' });
    expect(Date.parse((pending as { wait_until: string }).wait_until) - now).toBe(15_000);
    // The scope never moved: the reset of its own account decides, as before.
    // The gate still looks every five minutes, so a late switch is not slept through.
    const late = now + QUOTA_SWITCH_WAIT_MS + 1000, reset = new Date(Date.parse(set.until) + 60_000).toISOString();
    const waiting = { engine: 'claude' as const, quota: quota(f, { reset_at: set.until }), target: target(f), switchSince: at(-QUOTA_SWITCH_WAIT_MS - 1000) };
    expect(await quotaRecoveryGate(f.db, { ...waiting, session: on(A), now: late }))
      .toEqual({ wait_until: new Date(late + 5 * 60_000).toISOString(), reason: 'quota_wait', reset_at: reset });
    expect(await quotaRecoveryGate(f.db, { ...waiting, session: on(B), now: late })).toMatchObject({ ready: true, account_id: B });
    // Close to the reset the wait is the reset itself.
    const close = Date.parse(set.until) - 60_000;
    expect(await quotaRecoveryGate(f.db, { ...waiting, session: on(A), now: close })).toEqual({ wait_until: reset, reason: 'quota_wait' });
  });

  it('is ready for a session that is gone when a new launch would get an account with room', async () => {
    const f = pool();
    await mark(f);
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f), target: target(f), session: on(A, at(-1000)), now: Date.now() }))
      .toEqual({ ready: true, account_id: null, account_label: null });
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f), target: target(f), session: null, now: Date.now() })).toMatchObject({ ready: true });
  });

  it('waits for the earliest reset in the pool when no account has room', async () => {
    const f = pool({ a: { short: 100, shortReset: at(4 * HOUR), weekly: 40 }, b: { short: 100, shortReset: at(HOUR), weekly: 30 } });
    const bReset = f.state.snapshot().table('claudeUsageSnapshots').get(2)!.fiveHourResetsAt!;
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f, { reset_at: at(4 * HOUR) }), target: target(f), session: on(A), now: Date.now() }))
      .toEqual({ wait_until: new Date(Date.parse(bReset) + 60_000).toISOString(), reason: 'quota_wait' });
  });

  it('waits only where the quota policy lets a recovery wait for that window', async () => {
    // B is out for the week (long_auto_resume is off by default); A's short window comes back in four hours.
    const f = pool({ a: { short: 100, shortReset: at(4 * HOUR), weekly: 40 }, b: { short: 10, weekly: 100, weeklyReset: at(HOUR) } });
    const aReset = f.state.snapshot().table('claudeUsageSnapshots').get(1)!.fiveHourResetsAt!;
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f), target: target(f), session: on(A), now: Date.now() }))
      .toEqual({ wait_until: new Date(Date.parse(aReset) + 60_000).toISOString(), reason: 'quota_wait' });
    const none = pool({ quotaPolicy: { short_auto_resume: false }, a: { short: 100, weekly: 40 }, b: { short: 100, weekly: 30 } });
    expect(await quotaRecoveryGate(none.db, { engine: 'claude', quota: quota(none), target: target(none), session: on(A), now: Date.now() }))
      .toEqual({ stop: 'quota_auto_resume_disabled' });
  });

  it('keeps the native-session fence and the attempt budget', async () => {
    const f = pool();
    await mark(f);
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f, { native_session_id: randomUUID() }), target: target(f), session: on(B), now: Date.now() }))
      .toEqual({ stop: 'quota_native_session_changed' });
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f), target: undefined, session: on(B), now: Date.now() }))
      .toEqual({ stop: 'quota_native_session_changed' });
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f, { attempts: 4 }), target: target(f), session: on(B), now: Date.now() }))
      .toEqual({ stop: 'quota_resume_attempts_exhausted' });
    const last = at(-60_000);
    expect(await quotaRecoveryGate(f.db, { engine: 'claude', quota: quota(f, { attempts: 1, attempt_at: last }), target: target(f), session: on(B), now: Date.now() }))
      .toEqual({ wait_until: new Date(Date.parse(last) + 300_000).toISOString(), reason: 'quota_wait' });
  });

  it('is the gate of the single account under the manual policy, for one account and for other engines', async () => {
    const same = async (f: Fixture, engine: 'claude' | 'codex' | 'grok' | 'kimi') => {
      const now = Date.now(), q = quota(f);
      const expected = quotaResumeGate(await quotaSnapshot(f.db, A, engine, now), q.window, q.reset_at, q.attempts, q.attempt_at, now);
      const gate = await quotaRecoveryGate(f.db, { engine, quota: q, target: target(f), session: on(B), now });
      expect(gate).toMatchObject(expected);
      return gate;
    };
    // Bound to B with room, yet the account it failed on decides: wait for A's reset.
    expect(await same(pool({ mode: 'manual' }), 'claude')).toMatchObject({ wait_until: expect.any(String) });
    const single = pool({ b: null });
    await patch(single, 'providerAccounts', B, { state: 'paused' });
    await same(single, 'claude');
    for (const engine of ['codex', 'grok', 'kimi'] as const) await same(pool({ engine }), engine);
  });
});

describe('sessions stopped at a usage limit', () => {
  const both = { short: 100, shortReset: at(4 * HOUR), weekly: 40 };
  const stops = (f: Fixture) => f.state.snapshot().table('agentQuotaStops').all();
  const resumeDeps = (f: Fixture) => {
    const dogs = new WatchdogsService(f.db, f.keyring), switches = new AccountSwitchService(f.db, f.keyring);
    return {
      armContinuation: async ({ actor, ...input }: { target: string; task_key: string; continuation: string; actor: string }) =>
        (await dogs.enable({ ...input, duration_seconds: 7200, progress_timeout_seconds: 600 }, actor)).id,
      requestSwitch: async (input: { hostId: number; engine: 'claude'; scopeId: string; actor: string | null }) =>
        !!(await switches.requestSwitch({ ...input, target: 'auto', reason: 'admin' })).account_switch,
    };
  };
  /** A stop nothing recovers: the whole pool is full and the account policy is manual. */
  async function stopped(options: PoolOptions = {}) {
    const f = pool({ mode: 'manual', a: both, b: { short: 100, shortReset: at(5 * HOUR), weekly: 30 }, noDaemon: true, ...options });
    const a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    return { f, a, stop: () => stops(f)[0]! };
  }

  it('records one stop per native session with its proof, refreshed by a repeated report', async () => {
    const { f, a, stop } = await stopped();
    expect(stops(f)).toHaveLength(1);
    expect(stop()).toMatchObject({ state: 'open', proof: 'quota_limit', accountId: A, nativeSessionId: a.native, addressId: a.addressId, watchdogId: null, version: 1 });
    expect(stop().openKey).toBe(`${a.addressId}:${a.native}`);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(stops(f)).toHaveLength(1);
    expect(stop().version).toBe(2);
    // A fresh full reading without the refusal is proof too.
    const reading = pool({ mode: 'manual', a: both, noDaemon: true }), b = await idleOnA(reading);
    await new WatchdogsService(reading.db, reading.keyring).activity(b.id, reading.token, { last_progress_at: reading.now, failure: 'capacity' });
    expect(stops(reading)[0]).toMatchObject({ proof: 'reading', quotaWindow: 'short' });
    // A capacity failure without proof, and a peer delivery's turn, are no stop.
    const unproven = pool({ mode: 'manual', noDaemon: true }), c = await idleOnA(unproven);
    await new WatchdogsService(unproven.db, unproven.keyring).activity(c.id, unproven.token, { last_progress_at: unproven.now, failure: 'capacity' });
    expect(stops(unproven)).toHaveLength(0);
    const peer = pool({ mode: 'manual', a: both, noDaemon: true }), d = await idleOnA(peer, { invocationKind: 'peer_delivery' });
    await new WatchdogsService(peer.db, peer.keyring).activity(d.id, peer.token, quotaFailure(peer));
    expect(stops(peer)).toHaveLength(0);
  });

  it('records a Kimi refusal as a resumable stop while Kimi live switching is off', async () => {
    const { listQuotaStops, resumeQuotaStop } = await import('../src/services/quota-stops.js');
    const retry = at(2 * HOUR);
    const live = pool({ engine: 'kimi', noDaemon: true }), a = await idleOnA(live);
    await new WatchdogsService(live.db, live.keyring).activity(a.id, live.token, quotaFailure(live, { retry_not_before: retry }));
    // The marker steers launches; no recovery (the setting is off), but the stop is on record with the provider's reset.
    expect(live.state.snapshot().setting(quotaExhaustedKey(A))).toBeTruthy();
    expect(watchdogs(live)).toHaveLength(0);
    expect(stops(live)).toEqual([expect.objectContaining({ state: 'open', engine: 'kimi', proof: 'quota_limit', accountId: A, nativeSessionId: a.native, resetAt: retry })]);
    // A live Kimi session has no idle push for a continuation: the list shows the command.
    // Only a command on the host resumes it: on record (`all`), but not asked of the operator.
    expect((await listQuotaStops(live.db, { all: true })).stops[0]!.resume).toMatchObject({ mode: 'manual', reason: 'live_session_engine', command: `ckx resume ${a.native}` });
    expect(await listQuotaStops(live.db)).toMatchObject({ stops: [], open_count: 1, actionable_count: 0 });
    // Without a stated reset and without readings no default guess is shown as the reset.
    const unstated = pool({ engine: 'kimi', noDaemon: true }), u = await idleOnA(unstated);
    await new WatchdogsService(unstated.db, unstated.keyring).activity(u.id, unstated.token, quotaFailure(unstated));
    expect(stops(unstated)[0]).toMatchObject({ proof: 'quota_limit', resetAt: null });
    // An ended session on a resident-daemon host is resumed from its transcript.
    const home = pool({ engine: 'kimi' }), h = await idleOnA(home);
    await new WatchdogsService(home.db, home.keyring).activity(h.id, home.token, quotaFailure(home, { retry_not_before: retry }));
    await patch(home, 'agentSessions', h.id, { endedAt: home.now });
    const stop = stops(home)[0]!;
    const result = await resumeQuotaStop(home.db, home.keyring, resumeDeps(home), stop.id, { expected_version: stop.version, client_request_id: randomUUID() }, 'admin:1');
    expect(result.stop).toMatchObject({ state: 'recovering', resume_mode: 'resume' });
    // An unlimited account concludes nothing, as for Claude.
    const unlimited = pool({ engine: 'kimi', noDaemon: true, quotaPolicy: { unlimited: true } }), n = await idleOnA(unlimited);
    await new WatchdogsService(unlimited.db, unlimited.keyring).activity(n.id, unlimited.token, quotaFailure(unlimited));
    expect(stops(unlimited)).toHaveLength(0);
    // A transient capacity failure without the refusal is no stop.
    const transient = pool({ engine: 'kimi', noDaemon: true }), t = await idleOnA(transient);
    await new WatchdogsService(transient.db, transient.keyring).activity(t.id, transient.token, { last_progress_at: transient.now, failure: 'capacity' });
    expect(stops(transient)).toHaveLength(0);
  });

  it('records a Codex refusal as a stop with live switching off and continues the live session on resume', async () => {
    const { resumeQuotaStop, listQuotaStops } = await import('../src/services/quota-stops.js');
    // cdx reports its structured usageLimitExceeded as quota_limit; the marker
    // is kept for launch selection, though no reading is full.
    const f = pool({ engine: 'codex', mode: 'manual', noDaemon: true }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(marker(f)).toMatchObject({ source: 'default', window: null });
    expect(stops(f)).toHaveLength(1);
    expect(stops(f)[0]).toMatchObject({ state: 'open', proof: 'quota_limit', accountId: A, nativeSessionId: a.native, quotaWindow: null, resetAt: null });
    const listed = await listQuotaStops(f.db);
    expect(listed.stops[0]!.resume).toMatchObject({ mode: 'continue' });
    const result = await resumeQuotaStop(f.db, f.keyring, resumeDeps(f), stops(f)[0]!.id, { expected_version: 1, client_request_id: randomUUID() }, 'admin:1');
    expect(result.stop).toMatchObject({ state: 'recovering', resume_mode: 'continue' });
    expect(result.switch_requested).toBe(false);
    expect(continuation(f)).toMatchObject({ quotaStopId: stops(f)[0]!.id, status: 'capacity_wait', quotaAccountId: A });
    // A Codex capacity failure without the refusal or a full reading is no stop.
    const unproven = pool({ engine: 'codex', mode: 'manual', noDaemon: true }), b = await idleOnA(unproven);
    await new WatchdogsService(unproven.db, unproven.keyring).activity(b.id, unproven.token, { last_progress_at: unproven.now, failure: 'capacity' });
    expect(stops(unproven)).toHaveLength(0);
    // Kimi rings only at prompt and Stop boundaries; a live session of its stays manual.
    const kimi = pool({ engine: 'kimi', mode: 'manual', noDaemon: true }), c = await idleOnA(kimi);
    await new WatchdogsService(kimi.db, kimi.keyring).activity(c.id, kimi.token, quotaFailure(kimi));
    expect((await listQuotaStops(kimi.db, { all: true })).stops[0]!.resume).toMatchObject({ mode: 'manual', reason: 'live_session_engine' });
  });

  it('records a Grok credit exhaustion as a stop the operator continues in the live session', async () => {
    const { resumeQuotaStop, listQuotaStops } = await import('../src/services/quota-stops.js');
    // cgx reports the credit-exhaustion StopFailure as quota_limit; the marker
    // is kept for launch selection, and the monthly reading is not full.
    const f = pool({ engine: 'grok', mode: 'manual', noDaemon: true }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(marker(f)).not.toBeNull();
    expect(stops(f)).toHaveLength(1);
    expect(stops(f)[0]).toMatchObject({ state: 'open', proof: 'quota_limit', accountId: A, nativeSessionId: a.native, engine: 'grok' });
    const listed = (await listQuotaStops(f.db)).stops[0]!;
    expect(listed.resume).toMatchObject({ mode: 'continue', command: `cgx resume ${a.native}` });
    const result = await resumeQuotaStop(f.db, f.keyring, resumeDeps(f), stops(f)[0]!.id, { expected_version: 1, client_request_id: randomUUID() }, 'admin:1');
    expect(result.stop).toMatchObject({ state: 'recovering', resume_mode: 'continue' });
    expect(result.switch_requested).toBe(false);
    expect(continuation(f)).toMatchObject({ quotaStopId: stops(f)[0]!.id, status: 'capacity_wait', quotaAccountId: A });
    // A Grok capacity failure without the refusal (throttling, 503/529) is no stop.
    const throttled = pool({ engine: 'grok', mode: 'manual', noDaemon: true }), b = await idleOnA(throttled);
    await new WatchdogsService(throttled.db, throttled.keyring).activity(b.id, throttled.token, { last_progress_at: throttled.now, failure: 'capacity' });
    expect(stops(throttled)).toHaveLength(0);
  });

  it('switches the scope of the stopped Grok launch itself when the host runs several on the account', async () => {
    const { resumeQuotaStop } = await import('../src/services/quota-stops.js');
    // Two cgx launches on account A are two scopes; the session registered with lease-a.
    const f = pool({ engine: 'grok', mode: 'manual', noDaemon: true, liveSwitch: true, secondScope: true });
    const a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(stops(f)[0]).toMatchObject({ state: 'open', proof: 'quota_limit' });
    const result = await resumeQuotaStop(f.db, f.keyring, resumeDeps(f), stops(f)[0]!.id, { expected_version: stops(f)[0]!.version, client_request_id: randomUUID() }, 'admin:1');
    expect(result.switch_requested).toBe(true);
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'admin' });
    // The other launch stays where it is.
    expect(f.state.snapshot().table('providerAccountSessions').get('lease-c')!.desiredAccountId).toBeNull();
    // Without the lease on record two scopes are ambiguous: nothing is requested.
    const g = pool({ engine: 'grok', mode: 'manual', noDaemon: true, liveSwitch: true, secondScope: true }), c = await idleOnA(g);
    await new WatchdogsService(g.db, g.keyring).activity(c.id, g.token, quotaFailure(g));
    const ambiguous = await resumeQuotaStop(g.db, g.keyring, resumeDeps(g), stops(g)[0]!.id, { expected_version: stops(g)[0]!.version, client_request_id: randomUUID() }, 'admin:1');
    expect(ambiguous.switch_requested).toBe(false);
  });

  it('links the recovery that already runs instead of arming a second one', async () => {
    // Auto policy with room on B: the automatic continuation is armed.
    const f = pool({ a: both }), a = await idleOnA(f);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    const dog = continuation(f)!;
    expect(stops(f)[0]).toMatchObject({ state: 'recovering', watchdogId: dog.id });
    expect(watchdogs(f)).toHaveLength(1);
  });

  it('continues a live Claude session once on the operator resume, past the auto-resume switches', async () => {
    // B has room, but the manual policy moves nothing by itself.
    const { f, stop } = await stopped({ b: { short: 20, weekly: 30 }, quotaPolicy: { short_auto_resume: false, long_auto_resume: false } });
    expect(stop().state).toBe('open');
    const { resumeQuotaStop, quotaContinueSince } = await import('../src/services/quota-stops.js');
    const { quotaRecoveryAllowed } = await import('../src/services/quota-observation.js');
    expect(await quotaRecoveryAllowed(f.db, 'claude', A, 'short')).toBe(false);
    expect(await quotaRecoveryAllowed(f.db, 'claude', A, 'short', true)).toBe(true);
    const request = randomUUID();
    await expect(resumeQuotaStop(f.db, f.keyring, resumeDeps(f), stop().id, { expected_version: 9, client_request_id: request }, 'admin:1'))
      .rejects.toMatchObject({ code: 'quota_stop_version_conflict' });
    const result = await resumeQuotaStop(f.db, f.keyring, resumeDeps(f), stop().id, { expected_version: 1, client_request_id: request }, 'admin:1');
    const dog = continuation(f)!;
    expect(dog).toMatchObject({ quotaStopId: stop().id, status: 'capacity_wait', quotaAccountId: A });
    expect(result.stop).toMatchObject({ state: 'recovering', resume_mode: 'continue', watchdog_id: dog.id });
    // Under the manual policy the click asks for the switch of the session's one scope.
    expect(result.switch_requested).toBe(true);
    expect(lease(f)).toMatchObject({ desiredAccountId: B, desiredReason: 'admin' });
    // The gate waits for the reset although both auto-resume switches are off.
    const q = { account_id: A, window: 'short', reset_at: stop().resetAt, attempts: 0, attempt_at: null, native_session_id: dog.nativeSessionId };
    const gate = (override: boolean) => quotaRecoveryGate(f.db, { engine: 'claude', quota: q, override, now: Date.now(),
      target: f.state.snapshot().addresses.get(dog.targetAddressId), session: f.state.snapshot().sessions.get(dog.sessionId) });
    expect(await gate(false)).toEqual({ stop: 'quota_auto_resume_disabled' });
    expect(await gate(true)).toMatchObject({ reason: 'quota_wait' });
    // Once the requested switch is committed, the session goes on there at once.
    await patch(f, 'agentSessions', dog.sessionId, { providerAccountId: B });
    expect(await gate(true)).toMatchObject({ ready: true, account_id: B });
    expect(await gate(false)).toEqual({ stop: 'quota_auto_resume_disabled' });
    await patch(f, 'agentSessions', dog.sessionId, { providerAccountId: A });
    // Its fence counts from the stop, not from the resume.
    expect(quotaContinueSince(f.state.snapshot(), dog)).toBe(stop().stoppedAt);
    expect(dog.createdBy).toBe(`quota:stop:${stop().id}`);
    expect(quotaSwitchWatchdog(dog)).toBe(true);
    // Replaying the same request changes nothing.
    const again = await resumeQuotaStop(f.db, f.keyring, resumeDeps(f), stop().id, { expected_version: 1, client_request_id: request }, 'admin:1');
    expect(again.stop.version).toBe(result.stop.version);
    expect(watchdogs(f)).toHaveLength(1);
  });

  it('resumes an ended session through the resident daemon, and shows the command elsewhere', async () => {
    const { resumeQuotaStop, listQuotaStops, quotaStopRecovery } = await import('../src/services/quota-stops.js');
    // Auto-resume off: the resident daemon's reset recovery is not armed by itself.
    const home = await stopped({ noDaemon: false, quotaPolicy: { short_auto_resume: false } });
    await patch(home.f, 'agentSessions', home.a.id, { endedAt: home.f.now });
    const listed = await listQuotaStops(home.f.db);
    expect(listed).toMatchObject({ open_count: 1, actionable_count: 1 });
    expect(listed.stops[0]!.resume).toMatchObject({ mode: 'resume', command: `clx resume ${home.a.native}` });
    const result = await resumeQuotaStop(home.f.db, home.f.keyring, resumeDeps(home.f), home.stop().id, { expected_version: 1, client_request_id: randomUUID() }, 'admin:1');
    const schedule = home.f.state.snapshot().table('agentSchedules').get(result.stop.schedule_id!)!;
    expect(schedule).toMatchObject({ kind: 'once', persistent: 1, enabled: 1, progressTimeoutSeconds: 600, maxRecoveryAttempts: 3 });
    expect(quotaStopRecovery(home.f.state.snapshot(), schedule.id)).toMatchObject({ account_id: A, native_session_id: home.a.native, stop_id: home.stop().id });
    expect(watchdogs(home.f)).toHaveLength(0);
    // No resident daemon: nothing is started on the host, the command is shown.
    const away = await stopped();
    await patch(away.f, 'agentSessions', away.a.id, { endedAt: away.f.now });
    await expect(resumeQuotaStop(away.f.db, away.f.keyring, resumeDeps(away.f), away.stop().id, { expected_version: 1, client_request_id: randomUUID() }, 'admin:1'))
      .rejects.toMatchObject({ code: 'quota_stop_manual_resume', extra: expect.objectContaining({ command: `clx resume ${away.a.native}` }) });
    expect(away.f.state.snapshot().table('agentSchedules').all()).toHaveLength(0);
    // The agent is gone and nothing here can bring it back: not listed, not counted (Needs you).
    expect(await listQuotaStops(away.f.db)).toMatchObject({ stops: [], open_count: 1, actionable_count: 0 });
    expect((await listQuotaStops(away.f.db, { all: true })).stops).toEqual([expect.objectContaining({ state: 'open', resume: expect.objectContaining({ mode: 'manual', reason: 'host_not_persistent' }) })]);
    // The resume started above keeps the stop listed while it runs.
    expect((await listQuotaStops(home.f.db)).stops.map((stop) => stop.state)).toEqual(['recovering']);
  });

  it('leaves a headless run without a receiver a resumable stop instead of a continuation', async () => {
    const { listQuotaStops } = await import('../src/services/quota-stops.js');
    // `clx -p`: auto policy and an account with room, but nothing can take a
    // delivery in the session, so no continuation is armed; the stop is on record.
    const f = pool({ noDaemon: false, quotaPolicy: { short_auto_resume: false } }), a = await idleOnA(f, { invocationKind: 'execute' }, false);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(continuation(f)).toBeUndefined();
    expect(stops(f)).toHaveLength(1);
    expect(stops(f)[0]).toMatchObject({ state: 'open', proof: 'quota_limit', accountId: A, nativeSessionId: a.native });
    // The run ends with its turn; the resident daemon can resume it on the operator's word.
    await patch(f, 'agentSessions', a.id, { endedAt: f.now });
    expect((await listQuotaStops(f.db)).stops[0]!.resume).toMatchObject({ mode: 'resume', command: `clx resume ${a.native}` });
  });

  it('dismisses a stop and ends the recovery the operator started for it', async () => {
    const { resumeQuotaStop, dismissQuotaStop } = await import('../src/services/quota-stops.js');
    const { f, stop } = await stopped();
    await resumeQuotaStop(f.db, f.keyring, resumeDeps(f), stop().id, { expected_version: 1, client_request_id: randomUUID() }, 'admin:1');
    const result = await dismissQuotaStop(f.db, stop().id, {}, 'admin:1');
    expect(result.stop).toMatchObject({ state: 'dismissed', resolved_by: 'admin:1' });
    expect(stop().openKey).toBeNull();
    expect(continuation(f)).toMatchObject({ status: 'disabled', lastError: 'quota_stop_dismissed' });
    expect((await dismissQuotaStop(f.db, stop().id, {}, 'admin:1')).stop.state).toBe('dismissed');
  });

  it('follows the recovery and the session it stopped', async () => {
    const { reconcileQuotaStops } = await import('../src/services/quota-stops.js');
    // Another native session at the address: superseded.
    const moved = await stopped();
    await mutateOwnerState(moved.f.owner, { kind: 'test.patch', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'agentBusAddresses', moved.a.addressId, { lastUpstreamSessionId: 'other-native' }); return null; } });
    await reconcileQuotaStops(moved.f.db);
    expect(moved.stop()).toMatchObject({ state: 'superseded', openKey: null });
    // A turn after the stop: superseded.
    const later = await stopped();
    await patch(later.f, 'agentSessions', later.a.id, { activity: { state: 'working', changed_at: at(60_000) } });
    await reconcileQuotaStops(later.f.db);
    expect(later.stop().state).toBe('superseded');
    // A recovery that ends without delivering puts the stop back to open with its reason.
    const blocked = pool({ a: both }), b = await idleOnA(blocked);
    await new WatchdogsService(blocked.db, blocked.keyring).activity(b.id, blocked.token, quotaFailure(blocked));
    await patch(blocked, 'agentWatchdogs', continuation(blocked)!.id, { status: 'blocked', lastError: 'quota_policy_disabled' });
    await reconcileQuotaStops(blocked.db);
    expect(stops(blocked)[0]).toMatchObject({ state: 'open', lastError: 'quota_policy_disabled', watchdogId: null });
    // A completed one: resumed.
    const done = pool({ a: both }), c = await idleOnA(done);
    await new WatchdogsService(done.db, done.keyring).activity(c.id, done.token, quotaFailure(done));
    await patch(done, 'agentWatchdogs', continuation(done)!.id, { status: 'completed', lastError: 'succeeded' });
    await reconcileQuotaStops(done.db);
    expect(stops(done)[0]).toMatchObject({ state: 'resumed', openKey: null });
  });

  it('puts a stop back to open when its resume run ends without a result (feedback 429b210f)', async () => {
    const { resumeQuotaStop, reconcileQuotaStops } = await import('../src/services/quota-stops.js');
    /** An ended session resumed through the resident daemon: its persistent one-shot run waits for the reset. */
    async function resumed() {
      const home = await stopped({ noDaemon: false, quotaPolicy: { short_auto_resume: false } });
      await patch(home.f, 'agentSessions', home.a.id, { endedAt: home.f.now });
      const scheduleId = (await resumeQuotaStop(home.f.db, home.f.keyring, resumeDeps(home.f), home.stop().id, { expected_version: 1, client_request_id: randomUUID() }, 'admin:1')).stop.schedule_id!;
      await tickOwnedSchedules(home.f.db, home.f.keyring, soon());
      const run = home.f.state.snapshot().table('agentScheduleRuns').by('scheduleId', scheduleId)[0]!;
      return { ...home, run };
    }
    // Still waiting for room: the recovery runs on.
    const waiting = await resumed();
    expect(waiting.run.status).toBe('capacity_wait');
    await reconcileQuotaStops(waiting.f.db);
    expect(waiting.stop()).toMatchObject({ state: 'recovering' });
    // A run settled with its delivery's terminal status (schedules/owner.ts) ends the recovery.
    for (const status of ['ambiguous', 'expired', 'digested', 'superseded', 'dead', 'canceled', 'blocked']) {
      const ended = await resumed();
      await patch(ended.f, 'agentScheduleRuns', ended.run.id, { status, lastError: status === 'ambiguous' ? 'native_outcome_ambiguous' : null });
      await reconcileQuotaStops(ended.f.db);
      expect(ended.stop(), status).toMatchObject({
        state: 'open',
        lastError: status === 'ambiguous' ? 'native_outcome_ambiguous' : status,
        scheduleId: null,
        resumeMode: null,
      });
    }
    // A completed one: resumed.
    const done = await resumed();
    await patch(done.f, 'agentScheduleRuns', done.run.id, { status: 'completed' });
    await reconcileQuotaStops(done.f.db);
    expect(done.stop()).toMatchObject({ state: 'resumed', openKey: null });
  });

  it('deletes closed stops 30 days after they closed and keeps open ones', async () => {
    const { pruneQuotaStops, reconcileQuotaStops, dismissQuotaStop, QUOTA_STOP_RETENTION_MS } = await import('../src/services/quota-stops.js');
    const closed = await stopped();
    await dismissQuotaStop(closed.f.db, closed.stop().id, {}, 'admin:1');
    const closedAt = Date.parse(closed.stop().resolvedAt!);
    expect(await pruneQuotaStops(closed.f.db, closedAt + QUOTA_STOP_RETENTION_MS - 60_000)).toBe(0);
    expect(stops(closed.f)).toHaveLength(1);
    // The watchdog tick's reconcile pass runs the retention too.
    await reconcileQuotaStops(closed.f.db, closedAt + QUOTA_STOP_RETENTION_MS + 60_000);
    expect(stops(closed.f)).toHaveLength(0);
    // An open stop is never deleted by retention (it expires first, after 7 days, then waits 30 more).
    const open = await stopped();
    expect(await pruneQuotaStops(open.f.db, Date.parse(open.stop().stoppedAt) + QUOTA_STOP_RETENTION_MS * 2)).toBe(0);
    expect(open.stop().state).toBe('open');
  });
});

// ---------------------------------------------------------------------------
// Account switch safety (2026-11-29): adoption, attribution, idle delivery,
// scope capability, turn identity and rejected logins.
// ---------------------------------------------------------------------------

const leasePatch = (f: Fixture, value: Record<string, unknown>) => patch(f, 'providerAccountSessions' as 'agentSessions', 'lease-a', value);
/** The scope's switch as `commitSwitch` leaves it: lease and agent row on B, generation 2. */
async function switchedToB(f: Fixture, sessionId: string, extra: Record<string, unknown> = {}) {
  await leasePatch(f, { accountId: B, bindingGeneration: 2, boundAt: new Date().toISOString(), boundReason: 'policy', previousAccountId: A, desiredAccountId: null, desiredReason: null, desiredAt: null, ...extra });
  await patch(f, 'agentSessions', sessionId, { providerAccountId: B });
}
const adminEventsOf = (f: Fixture, type: string) => f.fake.inserts.filter((x) => (x.values as Record<string, unknown>).type === type);

describe('a continuation after a switch waits until the session uses the new login', () => {
  it('holds the continuation until the launch reports the new binding adopted', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await leasePatch(f, { adoptedGeneration: 1, adoptedAt: f.now });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    const dog = continuation(f)!;
    const run = () => f.state.snapshot().table('agentScheduleRuns').by('scheduleId', dog.scheduleId)[0]!;
    // The binding and the agent row moved, the wrapper has not adopted generation 2 yet.
    await switchedToB(f, a.id);
    await tickOwnedSchedules(f.db, f.keyring, soon());
    expect(run()).toMatchObject({ status: 'capacity_wait', lastError: 'quota_switch_wait' });
    expect(scheduleMessages(f)).toHaveLength(0);
    await leasePatch(f, { adoptedGeneration: 2, adoptedAt: new Date().toISOString() });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 30_000));
    expect(scheduleMessages(f)).toHaveLength(1);
  });

  it('bounds the wait for a launch that reports adoption but stays silent (an idle session reports only at its next request)', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await leasePatch(f, { adoptedGeneration: 1, adoptedAt: f.now });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    await switchedToB(f, a.id);
    await tickOwnedSchedules(f.db, f.keyring, soon());
    expect(scheduleMessages(f)).toHaveLength(0);
    // No report of generation 2 ever arrives: the grace after the move ends the wait.
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + CONTINUE_ADOPTION_GRACE_MS + 5_000));
    expect(scheduleMessages(f)).toHaveLength(1);
  });

  it('gives a wrapper that never reports adoption a grace period, or less with a reading on the new account', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    await switchedToB(f, a.id);
    await tickOwnedSchedules(f.db, f.keyring, soon());
    expect(scheduleMessages(f)).toHaveLength(0);
    // The statusline of the host files a reading under B after the move: its CLI answers on that login.
    await mutateOwnerState(f.owner, { kind: 'test.reading', payload: {}, prepare: (ctx) => {
      ctx.draft.upsert('claudeUsageSnapshots', { id: 77, accountId: B, hostId: HOST, source: 'statusline', fiveHourUsedPercent: 21, fiveHourResetsAt: at(2 * HOUR), sevenDayUsedPercent: 30, sevenDayResetsAt: at(72 * HOUR), fetchedAt: new Date(Date.now() + 1000).toISOString(), createdAt: new Date(Date.now() + 1000).toISOString() } as never);
      return null;
    } });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 30_000));
    expect(scheduleMessages(f)).toHaveLength(1);

    // Without any evidence the grace decides.
    const g = pool(), b = await idleOnA(g, { providerSessionId: 'lease-a' });
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g));
    await switchedToB(g, b.id, { boundAt: at(-3 * 60_000) });
    await tickOwnedSchedules(g.db, g.keyring, soon());
    expect(scheduleMessages(g)).toHaveLength(1);
  });

  it('does not take a reading filed by another launch of the host on the new account as evidence', async () => {
    const f = pool({ secondScope: true }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    // scope-2 already runs on B; its statusline files under B for this host.
    await patch(f, 'providerAccountSessions' as 'agentSessions', 'lease-c', { accountId: B });
    await switchedToB(f, a.id);
    await mutateOwnerState(f.owner, { kind: 'test.reading', payload: {}, prepare: (ctx) => {
      ctx.draft.upsert('claudeUsageSnapshots', { id: 78, accountId: B, hostId: HOST, source: 'statusline', fiveHourUsedPercent: 21, fiveHourResetsAt: at(2 * HOUR), sevenDayUsedPercent: 30, sevenDayResetsAt: at(72 * HOUR), fetchedAt: new Date(Date.now() + 1000).toISOString(), createdAt: new Date(Date.now() + 1000).toISOString() } as never);
      return null;
    } });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 30_000));
    expect(scheduleMessages(f)).toHaveLength(0);
    // The grace still ends the wait.
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + CONTINUE_ADOPTION_GRACE_MS + 5_000));
    expect(scheduleMessages(f)).toHaveLength(1);
  });

  it('never takes an agent row that moved without the scope binding for a switch', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    await patch(f, 'agentSessions', a.id, { providerAccountId: B });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 5 * 60_000));
    expect(scheduleMessages(f)).toHaveLength(0);
    // That wait is bounded too: past the switch wait the failed account's own gate decides (a reset wait, no poll every 15 s).
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + QUOTA_SWITCH_WAIT_MS + 60_000));
    const dog = continuation(f)!;
    const run = f.state.snapshot().table('agentScheduleRuns').by('scheduleId', dog.scheduleId)[0];
    expect(scheduleMessages(f)).toHaveLength(0);
    expect(run?.lastError ?? dog.lastError).not.toBe('quota_switch_wait');
  });
});

describe('a refusal belongs to the run it came from', () => {
  it('does not mark the account a scope just moved to with a late refusal of the one it left', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    // The progress of the failed turn predates the switch.
    const before = at(-60_000);
    await switchedToB(f, a.id);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { last_progress_at: before }));
    expect(marker(f, B)).toBeNull();
    expect(continuation(f)).toBeUndefined();
    // Still visible as a stop, without an account.
    expect(f.state.snapshot().table('agentQuotaStops').all()).toEqual([expect.objectContaining({ state: 'open', accountId: null })]);
  });

  it('follows the stamped account and binding generation of a 0.9.222 report', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await switchedToB(f, a.id);
    // A stamped refusal of generation 1 (account A): never B's.
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { account_id: A, binding_generation: 1 }));
    expect(marker(f, B)).toBeNull();
    // A stamp that names an account the scope never ran on is not believed.
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { account_id: 9, binding_generation: 2 }));
    expect(marker(f, B)).toBeNull();
    // The new run's own refusal marks B.
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { account_id: B, binding_generation: 2 }));
    expect(marker(f, B)).not.toBeNull();
    expect((await new WatchdogsService(f.db, f.keyring).snapshot(a.id, f.token))).toMatchObject({ failure_account_v1: true });
  });

  // Feedback 3a731b26: Claude Code switches its login under a running turn, so
  // the refusal of a request the previous account served arrives stamped with
  // the new binding. Its stated reset is the previous account's window.
  it('files a refusal stamped with the new binding but carrying the previous account’s reset under the previous account', async () => {
    const reset = new Date(Math.ceil((Date.now() + HOUR) / 60_000) * 60_000).toISOString();
    // B has no 5-hour window at all, only a weekly one.
    const f = pool({ a: { short: 100, shortReset: reset, weekly: 40 }, b: { weekly: 92 } }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await switchedToB(f, a.id);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { account_id: B, binding_generation: 2, retry_not_before: reset }));
    expect(marker(f, B)).toBeNull();
    expect(marker(f, A)).toMatchObject({ until: reset, window: 'short', source: 'provider_reset' });
    // The session is not parked until A's reset: it continues on B once B's login is adopted.
    expect(continuation(f)).toMatchObject({ status: 'capacity_wait', lastError: 'quota_switch' });
    await leasePatch(f, { adoptedGeneration: 2, adoptedAt: new Date().toISOString() });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 30_000));
    expect(scheduleMessages(f)).toHaveLength(1);
    // An unstamped report of a turn that progressed after the switch: the same.
    const g = pool({ a: { short: 100, shortReset: reset, weekly: 40 }, b: { weekly: 92 } }), b = await idleOnA(g, { providerSessionId: 'lease-a' });
    await switchedToB(g, b.id);
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g, { retry_not_before: reset }));
    expect(marker(g, B)).toBeNull();
  });

  it('still marks the new account with a refusal whose reset is its own or no other account’s', async () => {
    const reset = new Date(Math.ceil((Date.now() + HOUR) / 60_000) * 60_000).toISOString();
    // Both accounts share the reset minute: B's own window wins.
    const f = pool({ a: { short: 100, shortReset: reset }, b: { short: 99, shortReset: reset } }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await switchedToB(f, a.id);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { account_id: B, binding_generation: 2, retry_not_before: reset }));
    expect(marker(f, B)).toMatchObject({ until: reset });
    // A reset that is not A's window: B's refusal.
    const other = new Date(Date.parse(reset) + 2 * HOUR).toISOString();
    const g = pool({ a: { short: 100, shortReset: reset }, b: { weekly: 92 } }), b = await idleOnA(g, { providerSessionId: 'lease-a' });
    await switchedToB(g, b.id);
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g, { account_id: B, binding_generation: 2, retry_not_before: other }));
    expect(marker(g, B)).toMatchObject({ until: other });
    // Long after the switch, with no window of its own to contradict it, A's reset is B's refusal after all.
    const h = pool({ a: { short: 100, shortReset: reset }, b: { weekly: 92 } }), c = await idleOnA(h, { providerSessionId: 'lease-a' });
    await switchedToB(h, c.id, { boundAt: at(-2 * HOUR) });
    await new WatchdogsService(h.db, h.keyring).activity(c.id, h.token, quotaFailure(h, { account_id: B, binding_generation: 2, retry_not_before: reset }));
    expect(marker(h, B)).toMatchObject({ until: reset });
  });
});

describe('previousAccountRefusal', () => {
  const now = Date.parse('2026-12-09T14:38:46Z');
  const reset = '2026-12-09T15:40:00Z';
  const justNow = '2026-12-09T14:36:30Z', longAgo = '2026-12-09T10:00:00Z';
  const prevShort = [{ kind: 'short' as const, resets_at: reset }];
  it('takes the previous account’s window for it, never the bound account’s own', () => {
    expect(previousAccountRefusal(reset, justNow, [{ kind: 'long', resets_at: '2026-12-13T15:00:00Z' }], prevShort, now, 30 * 60_000)).toBe(true);
    // The bound account's own window of either kind wins.
    expect(previousAccountRefusal(reset, justNow, [{ kind: 'long', resets_at: '2026-12-09T15:40:30Z' }], prevShort, now, 30 * 60_000)).toBe(false);
    // The previous account's marker names its stated reset.
    expect(previousAccountRefusal(reset, justNow, [], [{ kind: null, resets_at: reset }], now, 30 * 60_000)).toBe(true);
    // No stated reset, a past one, or one that is no other account's: nothing to say.
    expect(previousAccountRefusal(null, justNow, [], prevShort, now, 30 * 60_000)).toBe(false);
    expect(previousAccountRefusal('2026-12-09T14:00:00Z', justNow, [], [{ kind: 'short', resets_at: '2026-12-09T14:00:00Z' }], now, 30 * 60_000)).toBe(false);
    expect(previousAccountRefusal('2026-12-09T17:00:00Z', justNow, [], prevShort, now, 30 * 60_000)).toBe(false);
  });
  it('long after the switch only against a running window of the same kind', () => {
    expect(previousAccountRefusal(reset, longAgo, [], prevShort, now, 30 * 60_000)).toBe(false);
    expect(previousAccountRefusal(reset, longAgo, [{ kind: 'long', resets_at: '2026-12-13T15:00:00Z' }], prevShort, now, 30 * 60_000)).toBe(false);
    expect(previousAccountRefusal(reset, longAgo, [{ kind: 'short', resets_at: '2026-12-09T18:00:00Z' }], prevShort, now, 30 * 60_000)).toBe(true);
    expect(previousAccountRefusal(reset, longAgo, [{ kind: 'short', resets_at: '2026-12-09T18:00:00Z' }], [{ kind: null, resets_at: reset }], now, 30 * 60_000)).toBe(false);
  });
});

describe('an automatic continuation only where the receiver takes it while idle', () => {
  it('records a manual stop with a notice for a live Kimi session, and continues a Claude one', async () => {
    const f = pool({ engine: 'kimi', liveSwitch: true }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(continuation(f)).toBeUndefined();
    const [stop] = f.state.snapshot().table('agentQuotaStops').all();
    expect(stop).toMatchObject({ state: 'open', engine: 'kimi', watchdogId: null });
    expect(adminEventsOf(f, 'quota.stop.manual')).toHaveLength(1);
    expect(JSON.stringify(adminEventsOf(f, 'quota.stop.manual')[0]!.values)).toContain('no_idle_delivery');
    // A repeated report of the same turn does not repeat the notice.
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(adminEventsOf(f, 'quota.stop.manual')).toHaveLength(1);

    const g = pool(), b = await idleOnA(g, { providerSessionId: 'lease-a' });
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g));
    expect(continuation(g)).toBeDefined();
    expect(adminEventsOf(g, 'quota.stop.manual')).toHaveLength(0);
  });
});

describe('a continuation elsewhere only where this scope can really switch', () => {
  it('takes the reset recovery for a Grok launch that advertises no switch mode', async () => {
    const f = pool({ engine: 'grok', liveSwitch: true }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await leasePatch(f, { switchModes: null });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(continuation(f)).toBeUndefined();
    const { scopeMoveTargets, poolQuotaState } = await import('../src/services/quota-pool.js');
    const state = await poolQuotaState(f.db, 'grok');
    expect(await scopeMoveTargets(f.db, 'grok', state, { hostId: HOST, leaseId: 'lease-a', fromAccountId: A })).toMatchObject({ blocked: 'scope_cannot_switch' });
  });

  it('does not move a SuperGrok session to a Free account', async () => {
    const f = pool({ engine: 'grok', liveSwitch: true }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await patch(f, 'grokUsageSnapshots' as 'agentSessions', B as unknown as string, { planName: 'Free' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(continuation(f)).toBeUndefined();
    const { scopeMoveTargets, poolQuotaState } = await import('../src/services/quota-pool.js');
    expect(await scopeMoveTargets(f.db, 'grok', await poolQuotaState(f.db, 'grok'), { hostId: HOST, leaseId: 'lease-a', fromAccountId: A })).toMatchObject({ blocked: 'no_eligible_target' });
    // Equal plans: a target.
    const g = pool({ engine: 'grok', liveSwitch: true }), b = await idleOnA(g, { providerSessionId: 'lease-a' });
    await new WatchdogsService(g.db, g.keyring).activity(b.id, g.token, quotaFailure(g));
    expect(continuation(g)).toBeDefined();
  });

  it('stops waiting for a switch the scope lost the ability to make', async () => {
    const f = pool({ engine: 'grok', liveSwitch: true }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    const dog = continuation(f)!;
    await leasePatch(f, { switchModes: null, desiredAccountId: null });
    await tickOwnedSchedules(f.db, f.keyring, soon());
    // Either the run still shows why it stopped waiting, or it ended and left working memory with its retired schedule.
    const run = f.state.snapshot().table('agentScheduleRuns').by('scheduleId', dog.scheduleId)[0];
    if (run) expect(run.lastError).not.toBe('quota_switch_wait');
    else expect(f.state.snapshot().table('agentSchedules').get(dog.scheduleId)?.enabled ?? 0).toBe(0);
  });

  it('continues a Claude session registered with its lease', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
    expect(continuation(f)).toMatchObject({ lastError: 'quota_switch', quotaAccountId: A });
  });
});

describe('the failed turn is fenced by its identity, not by a time window', () => {
  const armed = '2026-11-26T12:00:00.000Z';
  const T = Date.parse(armed);
  const iso = (ms: number) => new Date(T + ms).toISOString();
  const record = (state: string, changed: number, started: number) => ({ activity: { state, changed_at: iso(changed), turn_started_at: iso(started) }, endedAt: null });

  it('supersedes on a turn that began after the failure, however quickly it ended', () => {
    // A user turn started at T+5 s and finished at T+8 s.
    expect(quotaContinueFence(record('idle', 8_000, 5_000), armed, T + 20_000)).toBe('superseded');
    expect(quotaContinueFence(record('idle', 8_000, 5_000), armed, T + 60_000)).toBe('superseded');
    expect(quotaContinueFence(record('idle', 18_000, 16_000), armed, T + 20_000)).toBe('superseded');
    expect(quotaContinueFence(record('working', 16_000, 16_000), armed, T + 20_000)).toBe('superseded');
  });

  it('keeps delayed evidence of the failed turn itself', () => {
    // The failed turn began at T-30 s; its idle report came 20 s after the failure.
    expect(quotaContinueFence(record('idle', 20_000, -30_000), armed, T + 25_000)).toBe('clear');
    // Its start was only reported after the failure, with the evidence age.
    expect(quotaContinueFence(record('idle', 3_000, 1_000), armed, T + 25_000)).toBe('clear');
    // Still running: deferred.
    expect(quotaContinueFence(record('working', -30_000, -30_000), armed, T + 25_000)).toBe('busy');
  });

  it('fences the queued continuation again when the receiver claims it', async () => {
    const run = async (turnAt: number | null) => {
      const f = pool(), a = await idleOnA(f);
      await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f));
      await patch(f, 'agentSessions', a.id, { providerAccountId: B });
      await tickOwnedSchedules(f.db, f.keyring, soon());
      expect(scheduleMessages(f)[0]).toMatchObject({ status: 'queued' });
      const armedAt = Date.parse(continuation(f)!.createdAt), session = f.state.snapshot().sessions.get(a.id)!;
      const activity = session.activity as Record<string, unknown>;
      // Queued while the failed turn was the newest; then (or not) the user typed.
      if (turnAt !== null) await patch(f, 'agentSessions', a.id, { activity: { ...activity, sequence: 5, changed_at: new Date(armedAt + turnAt + 3_000).toISOString(), turn_started_at: new Date(armedAt + turnAt).toISOString() } });
      else await patch(f, 'agentSessions', a.id, { activity: { ...activity, turn_started_at: new Date(armedAt - 30_000).toISOString() } });
      // A current wrapper, due now, with the live native control it claims through.
      for (const m of scheduleMessages(f)) await patch(f, 'agentBusMessages' as 'agentSessions', m.id, { nextAttemptAt: new Date(Date.now() - 1000).toISOString() });
      const receiver = await attachNativeDelivery(f, a);
      const delivery = await receiver.claim(randomUUID());
      return { f, delivery };
    };
    // A turn that began at T+8 s, or at T+16 s, after the queueing: unsent, ended.
    for (const turnAt of [8_000, 16_000]) {
      const { f, delivery } = await run(turnAt);
      expect(delivery).toBeNull();
      expect(continuation(f)).toMatchObject({ status: 'disabled', lastError: 'quota_continue_superseded' });
    }
    // Only the failed turn itself on record: delivered.
    const { f, delivery } = await run(null);
    expect(delivery).not.toBeNull();
    expect(continuation(f)!.status).not.toBe('disabled');
  });

  it('records when a turn begins in the activity reducer', async () => {
    const { acceptActivity } = await import('../src/services/agent-activity.js');
    const generation = randomUUID(), now = Date.parse('2026-11-26T12:00:10.000Z');
    const session = (activity: unknown) => ({ activity, engine: 'claude', upstreamSessionId: 'native-1', bindingGeneration: 1, endedAt: null,
      receiver: { generation, native_session_id: 'native-1', heartbeat_at: new Date(now).toISOString(), failure: null, probes: { peer: {} } } });
    const input = (sequence: number, state: 'idle' | 'working', age = 0) => ({ generation, binding_generation: 1, native_session_id: 'native-1', sequence, state, wait_reason: null, source: 'claude-hooks' as const, evidence_age_ms: age });
    const idle = acceptActivity(session(null), input(1, 'idle'), now, true)!;
    expect(idle.turn_started_at).toBeUndefined();
    const working = acceptActivity(session(idle), input(2, 'working', 1500), now + 1000, true)!;
    expect(working.turn_started_at).toBe(new Date(now + 1000 - 1500).toISOString());
    const done = acceptActivity(session(working), input(3, 'idle'), now + 9000, true)!;
    expect(done.turn_started_at).toBe(working.turn_started_at);
  });
});

describe('a turn whose login the provider rejected', () => {
  const authFailure = (f: Fixture, extra: Record<string, unknown> = {}) => ({ last_progress_at: f.now, failure: 'auth' as const, ...extra });

  it('arms exactly one continuation on a proven account and delivers it once the session uses that login', async () => {
    const f = pool({ b: { short: 20, weekly: 30 } }), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await leasePatch(f, { adoptedGeneration: 1 });
    const dogs = new WatchdogsService(f.db, f.keyring);
    const view = await dogs.activity(a.id, f.token, authFailure(f));
    const dog = continuation(f)!;
    expect(dog.taskKey.startsWith(`quota-switch:auth:${a.native}:`)).toBe(true);
    expect(dog).toMatchObject({ status: 'capacity_wait', lastError: 'auth_switch', quotaAccountId: A, quotaWindow: 'auth' });
    expect(view).toMatchObject({ terminate_requested: false, progress_timeout_seconds: null });
    // A second report of the same turn arms nothing more.
    await dogs.activity(a.id, f.token, authFailure(f));
    expect(watchdogs(f)).toHaveLength(1);
    await tickOwnedSchedules(f.db, f.keyring, soon());
    expect(scheduleMessages(f)).toHaveLength(0);
    await switchedToB(f, a.id, { adoptedGeneration: 2 });
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + 30_000));
    expect(scheduleMessages(f)).toHaveLength(1);
    const body = decrypt(String((f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === scheduleMessages(f)[0]!.id)!.values as Record<string, unknown>).contentEnc), f.keyring);
    expect(body).toMatch(/rejected the login .* now continues on account beta@example\.test \(#2\)/);
    // The continuation meets a rejected login again: it stops, no second one.
    await patch(f, 'agentWatchdogs', dog.id, { quotaAttempts: 1, status: 'watching' });
    await dogs.activity(a.id, f.token, authFailure(f));
    expect(f.fake.updates.some((x) => x.set.status === 'blocked' && x.set.lastError === 'auth_rejected')).toBe(true);
    expect(watchdogs(f).filter((w) => ['watching', 'recovering', 'capacity_wait'].includes(w.status))).toHaveLength(0);
  });

  it('stops the recovery visibly when no proven account can take the session', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await patch(f, 'providerAccounts', B, { state: 'paused' });
    const dogs = new WatchdogsService(f.db, f.keyring);
    const own = await dogs.enable({ target: `agent:${a.addressId}`, task_key: 'my-task', continuation: 'Continue my task.', duration_seconds: 3600, progress_timeout_seconds: 600 }, `agent:${a.addressId}`, a.id);
    await dogs.activity(a.id, f.token, authFailure(f));
    expect(continuation(f)).toBeUndefined();
    expect(f.state.snapshot().table('agentWatchdogs').get(own.id) ?? null).toSatisfy((row: { status?: string; lastError?: string } | null) => !row || (row.status === 'blocked' && row.lastError === 'auth_rejected'));
    expect(f.fake.updates.some((x) => x.set.status === 'blocked' && x.set.lastError === 'auth_rejected')).toBe(true);
    expect(adminEventsOf(f, 'agent.auth_stopped')).toHaveLength(1);
  });

  it('ends a continuation whose switch never comes', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, authFailure(f));
    const dog = continuation(f)!;
    await tickOwnedSchedules(f.db, f.keyring, new Date(Date.now() + QUOTA_SWITCH_WAIT_MS + 60_000));
    expect(f.fake.updates.some((x) => x.set.status === 'blocked' && x.set.lastError === 'auth_switch_late')).toBe(true);
    expect(scheduleMessages(f)).toHaveLength(0);
    expect(dog.quotaWindow).toBe('auth');
  });
});

describe('a failure report names its observation (cxx 0.9.222, watchdog_observation_v1)', () => {
  const OBS = 'b'.repeat(32), OTHER = 'c'.repeat(32);
  const full = { short: 100, shortReset: at(4 * HOUR), weekly: 40 };
  const stops = (f: Fixture) => f.state.snapshot().table('agentQuotaStops').all();

  it('applies a replayed observation once: no second marker, stop or notice', async () => {
    const f = pool({ mode: 'manual', a: full, b: { short: 100, shortReset: at(5 * HOUR), weekly: 30 }, noDaemon: true });
    const a = await idleOnA(f, { providerSessionId: 'lease-a' });
    const service = new WatchdogsService(f.db, f.keyring);
    await service.activity(a.id, f.token, quotaFailure(f, { observation_id: OBS, account_id: A, binding_generation: 1 }));
    const stored = f.state.snapshot().setting(quotaExhaustedKey(A));
    expect(stored).not.toBeNull();
    expect(stops(f)).toEqual([expect.objectContaining({ version: 1, accountId: A })]);
    // The lost acknowledgement: the broker sends the same observation again.
    expect(await service.activity(a.id, f.token, quotaFailure(f, { observation_id: OBS, account_id: A, binding_generation: 1 }))).toMatchObject({ watchdog_observation_v1: true });
    expect(stops(f)).toEqual([expect.objectContaining({ version: 1 })]);
    expect(f.state.snapshot().setting(quotaExhaustedKey(A))).toBe(stored);
    expect(f.state.snapshot().sessions.get(a.id)!.activity).toMatchObject({ state: 'idle', watchdog_observations: [expect.objectContaining({ id: OBS })] });
    // Another failed turn is another observation.
    await service.activity(a.id, f.token, quotaFailure(f, { observation_id: OTHER }));
    expect(stops(f)).toEqual([expect.objectContaining({ version: 2 })]);
  });

  it('arms no second continuation for a replay after the first one ended', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    const service = new WatchdogsService(f.db, f.keyring);
    await service.activity(a.id, f.token, quotaFailure(f, { observation_id: OBS }));
    const dog = continuation(f)!;
    expect(dog).toBeDefined();
    await patch(f, 'agentWatchdogs', dog.id, { status: 'stopped', lastError: 'finished' });
    await service.activity(a.id, f.token, quotaFailure(f, { observation_id: OBS }));
    expect(watchdogs(f).filter((w) => quotaSwitchWatchdog(w))).toHaveLength(1);
  });

  it('marks the account a delayed refusal names, not the one the scope moved to (refusal, 503, switch, replay)', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    const failedAt = at(-60_000);
    // The refusal on A never reached the server (503); the policy moved the scope to B meanwhile.
    await switchedToB(f, a.id);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { last_progress_at: failedAt, observation_id: OBS, account_id: A, binding_generation: 1 }));
    expect(marker(f, A)).not.toBeNull();
    expect(marker(f, B)).toBeNull();
    // The stop names A; the failed turn continues on B, where the scope runs now.
    expect(stops(f)).toEqual([expect.objectContaining({ accountId: A, state: 'recovering' })]);
  });

  it('applies the observation a Finish carries without arming a continuation of the ending session', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await switchedToB(f, a.id);
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { last_progress_at: at(-60_000), observation_id: OBS, account_id: A, binding_generation: 1 }), { finishing: true });
    expect(marker(f, A)).not.toBeNull();
    expect(marker(f, B)).toBeNull();
    expect(continuation(f)).toBeUndefined();
    expect(stops(f)).toEqual([expect.objectContaining({ accountId: A })]);
  });

  it('does not let an old stamp of the previous account mark it a day after the switch', async () => {
    const f = pool(), a = await idleOnA(f, { providerSessionId: 'lease-a' });
    await switchedToB(f, a.id, { boundAt: at(-25 * HOUR) });
    await new WatchdogsService(f.db, f.keyring).activity(a.id, f.token, quotaFailure(f, { last_progress_at: at(-26 * HOUR), observation_id: OBS, account_id: A, binding_generation: 1 }));
    expect(marker(f, A)).toBeNull();
    expect(marker(f, B)).toBeNull();
  });
});
