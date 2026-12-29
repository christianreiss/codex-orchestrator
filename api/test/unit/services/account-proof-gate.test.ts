import { afterEach, describe, expect, it, vi } from 'vitest';
import { supervisorFixture } from '../../helpers/supervisor.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { acquireOwnedProvider } from '../../../src/control-plane/streams/provider-leases.js';
import { AccountSwitchService, poolPosition } from '../../../src/services/account-switch.js';
import { DEFAULT_ACCOUNT_POLICY, readAccountPolicy } from '../../../src/services/account-policy.js';
import { drainView, startAccountDrain } from '../../../src/services/account-drain.js';
import { readStoredDrain } from '../../../src/services/account-drain/store.js';
import { poolContinuePossible, poolMoveTargets, poolQuotaState, quotaRecoveryGate } from '../../../src/services/quota-pool.js';
import { proveAccountLive, type AccountLiveProofDeps, type LiveProofResult } from '../../../src/services/account-live-proof.js';
import { accountUsable, proofInput, accountProof } from '../../../src/services/account-proof.js';
import { accountPolicyObligations, preverifyAccounts, PREVERIFY_GAP_MS, settleLoginRecoveries } from '../../../src/ops/account-policy-worker.js';
import { RENEW_AHEAD_MS } from '../../../src/services/account-refresh-spend.js';
import { ApiError } from '../../../src/http/errors.js';
import type { RunnerClient } from '../../../src/services/runner-client.js';

const HOST = 94251;
const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

type Engine = 'claude' | 'codex' | 'grok' | 'kimi';
interface AccountSeed {
  id: number;
  label?: string;
  short?: number;
  weekly?: number;
  weeklyReset?: string;
  /** How long ago the head was last checked; null: never. Default: a minute ago. */
  checkedAgo?: number | null;
  /** Access expiry relative to now; absent: no expiry column (an API key or legacy head). */
  accessExpiresIn?: number;
  credentialKind?: string;
  verificationState?: string;
  state?: string;
  /** Grok/Kimi central refresh state. */
  refresh?: string;
}
interface ScopeSeed {
  lease: string;
  scope: string;
  account: number;
  boundAgo?: number;
}

function gate(options: { engine?: Engine; accounts: AccountSeed[]; scopes?: ScopeSeed[]; policy?: Record<string, unknown>; liveSwitch?: boolean; versions?: Record<string, unknown> }) {
  const engine = options.engine ?? 'claude';
  const now = new Date().toISOString();
  const defaultReset = at(72 * HOUR);
  const versions = [
    { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
    ...(options.policy ? [{ name: `account_policy_${engine}`, version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, ...options.policy }), updatedAt: now }] : []),
    { name: `account_live_switch_${engine}`, version: options.liveSwitch ? '1' : '0', updatedAt: now },
    ...Object.entries(options.versions ?? {}).map(([name, value]) => ({ name, version: JSON.stringify(value), updatedAt: now })),
  ];
  const f = supervisorFixture(engine, {
    versions,
    providerAccounts: options.accounts.map((a) => ({
      id: a.id, engine, label: a.label ?? `account-${a.id}@example.test`, identityKey: `identity-${a.id}`, mergedIntoAccountId: null,
      state: a.state ?? 'enabled', payloadId: 10 + a.id, generation: 1, lastSelectedAt: null, createdAt: now, updatedAt: now,
    })),
    authPayloads: options.accounts.map((a) => ({
      id: 10 + a.id, accountId: a.id, engine, verificationState: a.verificationState ?? 'verified', verificationReason: null,
      verificationCheckedAt: a.checkedAgo === null ? null : at(-(a.checkedAgo ?? MIN)),
      accessExpiresAt: a.accessExpiresIn === undefined ? null : at(a.accessExpiresIn),
      credentialKind: a.credentialKind ?? (a.accessExpiresIn === undefined ? null : `${engine}_oauth`),
      createdAt: now,
    })),
    providerAccountSessions: (options.scopes ?? []).map((s) => ({
      id: s.lease, hostId: HOST, engine, scopeId: s.scope, accountId: s.account, ownershipMode: 'connection', expiresAt: at(HOUR), createdAt: now,
      bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-(s.boundAgo ?? 6 * HOUR)), boundReason: null,
      switchModes: engine === 'claude' ? null : 'live,restart',
    })),
    claudeUsageSnapshots: engine === 'claude'
      ? options.accounts.map((a) => ({
          id: a.id, accountId: a.id, hostId: HOST, source: 'statusline',
          fiveHourUsedPercent: a.short ?? 10, fiveHourResetsAt: at(2 * HOUR),
          sevenDayUsedPercent: a.weekly ?? 30, sevenDayResetsAt: a.weeklyReset ?? defaultReset,
          fetchedAt: now, createdAt: now,
        }))
      : [],
    grokAuthRefreshState: engine === 'grok' ? options.accounts.filter((a) => a.refresh).map((a) => ({ accountId: a.id, state: a.refresh, updatedAt: now })) : [],
    kimiAuthRefreshState: engine === 'kimi' ? options.accounts.filter((a) => a.refresh).map((a) => ({ accountId: a.id, state: a.refresh, updatedAt: now })) : [],
  } as unknown as StateSeed);
  closers.push(f.close);
  const lease = (id: string) => f.state.snapshot().table('providerAccountSessions').get(id)!;
  const audits = (action: string) =>
    f.fake.inserts
      .flatMap((x) => (Array.isArray(x.values) ? x.values : [x.values]))
      .filter((v) => (v as Record<string, unknown>).action === action)
      .map((v) => JSON.parse((v as { details: string }).details) as Record<string, unknown>);
  const patchPayload = (accountId: number, patch: Record<string, unknown>) =>
    mutateOwnerState(f.owner, {
      kind: 'test.payload.patch',
      payload: { accountId },
      prepare: (ctx) => {
        stageUpdate(ctx, 'authPayloads', (10 + accountId) as never, patch as never);
        return null;
      },
    });
  return { ...f, engine, lease, audits, patchPayload };
}

const okProver = (calls: number[] = []) =>
  vi.fn(async (_engine: string, id: number): Promise<LiveProofResult> => {
    calls.push(id);
    return { ok: true, code: 'proven' };
  });

describe('proof inputs and the usable rule', () => {
  it('counts an OAuth head without an expiry as expired and a legacy head by its check alone', () => {
    const checked = at(-MIN);
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked, credentialKind: 'claude_oauth', accessExpiresAt: null })).gap).toBe('access_expired');
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked })).proven).toBe(true);
    // The credential's own expiry fills an empty column (Claude list rows).
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked, credentialKind: 'claude_oauth' }, null, at(2 * HOUR))).proven).toBe(true);
    // Test seeds and owner rows may omit the columns entirely: undefined is no expiry, never "expired".
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked, accessExpiresAt: undefined })).proven).toBe(true);
  });

  it('judges a server-refreshed Grok/Kimi head by its check and refresh state, not its short access lifetime', () => {
    const checked = at(-MIN);
    // Kimi issues 15-minute tokens; the server renews them on demand and before every commit.
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked, credentialKind: 'kimi_oauth', accessExpiresAt: at(5 * MIN) })).proven).toBe(true);
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked, credentialKind: 'grok_oauth', accessExpiresAt: at(-HOUR) })).proven).toBe(true);
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked, credentialKind: 'kimi_oauth' }, 'login_required')).proven).toBe(false);
    // A Claude head with the same expiry is not proven.
    expect(accountProof(proofInput('enabled', { verificationState: 'verified', verificationCheckedAt: checked, credentialKind: 'claude_oauth', accessExpiresAt: at(5 * MIN) })).gap).toBe('access_expired');
  });

  it('makes a Grok/Kimi login_required unusable although the head reads verified', () => {
    expect(accountUsable({ state: 'enabled', verificationState: 'verified', refreshState: 'login_required' })).toBe(false);
    expect(accountUsable({ state: 'enabled', verificationState: 'verified', refreshState: 'idle' })).toBe(true);
    expect(poolPosition({ state: 'enabled', verification_state: 'verified', usage: {}, refresh_state: 'login_required' }, Date.now()).usable).toBe(false);
  });
});

describe('policy targets need a proven account', () => {
  it('skips an unproven target and picks a proven one', async () => {
    // Balanced: A is far above the others. B is the least used but its check is stale.
    const f = gate({
      accounts: [{ id: 1, short: 96, weekly: 60 }, { id: 2, short: 5, weekly: 10, checkedAgo: 2 * HOUR }, { id: 3, short: 30, weekly: 40 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });
    expect(await new AccountSwitchService(f.db, f.keyring).evaluate('claude')).toBe(1);
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: 3, desiredReason: 'policy' });
  });

  it('never treats a stale check of the BOUND account as a dead account', async () => {
    const f = gate({
      accounts: [{ id: 1, short: 40, weekly: 40, checkedAgo: 3 * HOUR }, { id: 2, short: 30, weekly: 30 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });
    expect(await new AccountSwitchService(f.db, f.keyring).evaluate('claude')).toBe(0);
    expect(f.lease('lease-1').desiredAccountId).toBeNull();
  });

  it('withdraws a pending policy move whose target lost its proof', async () => {
    const f = gate({
      accounts: [{ id: 1, short: 96, weekly: 60 }, { id: 2, short: 5, weekly: 10 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    expect(f.lease('lease-1').desiredAccountId).toBe(2);
    await f.patchPayload(2, { verificationCheckedAt: at(-2 * HOUR) });
    await switches.evaluate('claude');
    expect(f.lease('lease-1').desiredAccountId).toBeNull();
    expect(f.audits('provider_account.switch_withdrawn').at(-1)).toMatchObject({ withdrawn: 'readings', to_account_id: 2 });
  });
});

describe('explicit switch requests', () => {
  const twoAccounts = () =>
    gate({
      accounts: [{ id: 1 }, { id: 2, checkedAgo: 2 * HOUR }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });

  it('answers 409 account_switch_target_unproven when the target cannot be proven, and moves nothing', async () => {
    const f = twoAccounts();
    await expect(new AccountSwitchService(f.db, f.keyring).requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'admin' }))
      .rejects.toMatchObject({ status: 409, code: 'account_switch_target_unproven', extra: { proof_gap: 'check_stale' } });
    const rejected = vi.fn(async (): Promise<LiveProofResult> => ({ ok: false, code: 'rejected', reason: 'invalid_grant' }));
    await expect(new AccountSwitchService(f.db, f.keyring, { prover: rejected }).requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'host' }))
      .rejects.toMatchObject({ status: 409, code: 'account_switch_target_unproven', extra: { live_check: 'rejected' } });
    expect(rejected).toHaveBeenCalledWith('claude', 2, expect.objectContaining({ trigger: 'host' }));
    expect(f.lease('lease-1').desiredAccountId).toBeNull();
  });

  it('records the switch once a synchronous live proof succeeds', async () => {
    const f = twoAccounts();
    const calls: number[] = [];
    const result = await new AccountSwitchService(f.db, f.keyring, { prover: okProver(calls) }).requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'agent' });
    expect(calls).toEqual([2]);
    expect(result.account_switch).toMatchObject({ account_id: 2, reason: 'agent', urgent: true });
    expect(f.lease('lease-1').desiredAccountId).toBe(2);
  });

  it('never runs a live proof for policy requests or withdrawals', async () => {
    const f = twoAccounts();
    const prover = okProver();
    const switches = new AccountSwitchService(f.db, f.keyring, { prover });
    await expect(switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'policy' })).rejects.toMatchObject({ code: 'account_switch_target_unproven' });
    await switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 1, reason: 'admin' });
    expect(prover).not.toHaveBeenCalled();
  });
});

describe('committing a switch', () => {
  async function pending(prover = okProver()) {
    const f = gate({ accounts: [{ id: 1 }, { id: 2 }], scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }] });
    const switches = new AccountSwitchService(f.db, f.keyring, { prover });
    await switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'admin' });
    return { f, switches, prover };
  }
  const commit = (switches: AccountSwitchService, extra: Record<string, unknown> = {}) =>
    switches.commitSwitch({ hostId: HOST, engine: 'claude', sessionId: 'lease-1', scopeId: 'scope-1', accountId: 2, generation: 1, ...extra });

  it('withdraws on a proof that went stale, starts a live check and answers 409 without moving', async () => {
    const { f, switches, prover } = await pending();
    await f.patchPayload(2, { verificationCheckedAt: at(-2 * HOUR) });
    prover.mockClear();
    await expect(commit(switches)).rejects.toMatchObject({ status: 409, code: 'account_switch_target_unavailable', extra: { withdrawn: 'target_unproven', proof_gap: 'check_stale' } });
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, bindingGeneration: 1, desiredAccountId: null });
    expect(f.audits('provider_account.switch_withdrawn').at(-1)).toMatchObject({ withdrawn: 'target_unproven', to_account_id: 2 });
    expect(f.audits('provider_account.switched')).toHaveLength(0);
    expect(prover).toHaveBeenCalledWith('claude', 2, expect.objectContaining({ trigger: 'commit_unproven' }));
  });

  it('checks the proof of the exact head the route serves', async () => {
    const { f, switches } = await pending();
    await expect(commit(switches, { targetProof: { proven: false, gap: 'access_expired' } })).rejects.toMatchObject({ extra: { proof_gap: 'access_expired' } });
    expect(f.lease('lease-1').accountId).toBe(1);
  });

  it('does not move the binding when the target renewal fails (Grok/Kimi prepareTarget)', async () => {
    const { f, switches } = await pending();
    await expect(
      commit(switches, {
        prepareTarget: async () => {
          throw new ApiError('Grok subscription refresh grant was rejected', { status: 401, code: 'grok_login_required' });
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'account_switch_target_unavailable', extra: { withdrawn: 'target_unavailable', cause: 'grok_login_required' } });
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, bindingGeneration: 1, desiredAccountId: null });
  });

  it('moves once the proof and the renewal hold, and replays without a second check', async () => {
    const { f, switches } = await pending();
    const prepare = vi.fn(async () => undefined);
    expect(await commit(switches, { prepareTarget: prepare })).toMatchObject({ account_id: 2, binding_generation: 2, replayed: false });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(await commit(switches, { prepareTarget: prepare })).toMatchObject({ replayed: true });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(f.lease('lease-1').accountId).toBe(2);
  });
});

describe('an operator request made while a policy pass runs', () => {
  const busyPool = () =>
    gate({
      accounts: [{ id: 1, short: 96, weekly: 60 }, { id: 2, short: 5, weekly: 10 }, { id: 3, short: 30, weekly: 40 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });
  const operatorAsks = (f: ReturnType<typeof gate>, target: number) =>
    new AccountSwitchService(f.db, f.keyring).requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target, reason: 'admin', actor: 'operator@example.test' });
  /** Runs `between` once, right before the service's own call of `method`. */
  const before = (service: AccountSwitchService, method: string, between: () => Promise<unknown>, nth = 1) => {
    const target = service as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = target[method]!.bind(service);
    let calls = 0;
    target[method] = async (...args) => {
      if (++calls === nth) await between();
      return original(...args);
    };
  };

  it('stands when it lands after the pass read the scope', async () => {
    const f = busyPool();
    const pass = new AccountSwitchService(f.db, f.keyring);
    before(pass, 'requestSwitch', () => operatorAsks(f, 3));
    expect(await pass.evaluate('claude')).toBe(0);
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: 3, desiredReason: 'admin' });
    expect(f.audits('provider_account.switch_requested')).toHaveLength(1);
  });

  it('stands when it lands while the pass reads the pool for its own request', async () => {
    const f = busyPool();
    const pass = new AccountSwitchService(f.db, f.keyring);
    before(pass, 'pool', () => operatorAsks(f, 3), 2);
    expect(await pass.evaluate('claude')).toBe(0);
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 3, desiredReason: 'admin' });
  });

  it('is not withdrawn with the policy request for the same account it replaced', async () => {
    const f = busyPool();
    await new AccountSwitchService(f.db, f.keyring).evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'policy' });
    // Nothing asks for the move any more: the next pass withdraws its own request.
    await mutateOwnerState(f.owner, {
      kind: 'test.usage.patch',
      payload: {},
      prepare: (ctx) => {
        stageUpdate(ctx, 'claudeUsageSnapshots', 1 as never, { fiveHourUsedPercent: 5, sevenDayUsedPercent: 5 } as never);
        return null;
      },
    });
    const pass = new AccountSwitchService(f.db, f.keyring);
    before(pass, 'requestSwitch', () => operatorAsks(f, 2));
    await pass.evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'admin' });
    expect(f.audits('provider_account.switch_withdrawn')).toHaveLength(0);
  });

  it('keeps its own reason when the pass relabels a pending request for the same account', async () => {
    const f = busyPool();
    const pass = new AccountSwitchService(f.db, f.keyring);
    await pass.evaluate('claude');
    await startAccountDrain(f.db, {
      engine: 'claude', accountId: 2, account: (await pass.pool('claude')).find((a) => a.id === 2),
      policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95, actor: 'operator@example.test',
    });
    before(pass, 'relabel', () => operatorAsks(f, 2));
    await pass.evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'admin' });
  });

  it('is followed by no move back when the switch already happened', async () => {
    const f = busyPool();
    const pass = new AccountSwitchService(f.db, f.keyring);
    before(pass, 'requestSwitch', async () => {
      await operatorAsks(f, 3);
      await new AccountSwitchService(f.db, f.keyring).commitSwitch({ hostId: HOST, engine: 'claude', sessionId: 'lease-1', scopeId: 'scope-1', accountId: 3, generation: 1 });
    });
    expect(await pass.evaluate('claude')).toBe(0);
    expect(f.lease('lease-1')).toMatchObject({ accountId: 3, desiredAccountId: null });
  });

  it('survives the failed commit of the request it replaced', async () => {
    const f = busyPool();
    const switches = new AccountSwitchService(f.db, f.keyring);
    await switches.evaluate('claude');
    await expect(
      switches.commitSwitch({
        hostId: HOST, engine: 'claude', sessionId: 'lease-1', scopeId: 'scope-1', accountId: 2, generation: 1,
        prepareTarget: async () => {
          await operatorAsks(f, 3);
          throw new ApiError('refresh refused', { status: 401, code: 'grok_login_required' });
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'account_switch_stale' });
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: 3, desiredReason: 'admin' });
  });
});

describe('launch selection', () => {
  it('prefers a proven account and falls back to the stored verdict, flagged, when none is proven', async () => {
    const f = gate({ accounts: [{ id: 1, short: 5, weekly: 5, checkedAgo: 2 * HOUR }, { id: 2, short: 60, weekly: 60 }] });
    const first = await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-a', 'lease-a', 95);
    expect(first.account.id).toBe(2);
    expect(first.proof_fallback).toBeUndefined();
    await f.patchPayload(2, { verificationCheckedAt: at(-2 * HOUR) });
    const second = await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-b', 'lease-b', 95);
    expect(second.account.id).toBe(1);
    expect(second.proof_fallback).toBe(true);
  });

  it('never launches on a Grok account at login_required', async () => {
    const f = gate({ engine: 'grok', accounts: [{ id: 1, refresh: 'login_required' }, { id: 2 }] });
    for (const [scope, lease] of [['scope-a', 'lease-a'], ['scope-b', 'lease-b']] as const)
      expect((await acquireOwnedProvider(f.owner, HOST, 'grok', scope, lease, 95)).account.id).toBe(2);
    const pool = await new AccountSwitchService(f.db, f.keyring).pool('grok');
    expect(pool.find((a) => a.id === 1)).toMatchObject({ verified: false, proven: false });
  });
});

describe('quota continuation headroom', () => {
  it('ignores headroom on an account whose login is not proven', async () => {
    const f = gate({ accounts: [{ id: 1, short: 100, weekly: 60 }, { id: 2, short: 10, weekly: 10, checkedAgo: 2 * HOUR }] });
    const state = await poolQuotaState(f.db, 'claude');
    expect(state.accounts.find((a) => a.id === 2)).toMatchObject({ usable: true, proven: false });
    expect(poolMoveTargets(state, 1)).toEqual([]);
    expect(await poolContinuePossible(f.db, 'claude', 1)).toBe(false);
    const gateFor = () =>
      quotaRecoveryGate(f.db, {
        engine: 'claude',
        quota: { account_id: 1, native_session_id: 'native-1', reset_at: at(2 * HOUR), attempts: 0, attempt_at: null, window: 'short' },
        target: { lastUpstreamSessionId: 'native-1', continuity: 'native' },
        session: { providerAccountId: 1, endedAt: null },
        switchSince: new Date().toISOString(),
        now: Date.now(),
      });
    const unproven = await gateFor();
    expect('reason' in unproven && unproven.reason).not.toBe('quota_switch_wait');
    await f.patchPayload(2, { verificationCheckedAt: new Date().toISOString() });
    expect(await poolContinuePossible(f.db, 'claude', 1)).toBe(true);
    expect(await gateFor()).toMatchObject({ reason: 'quota_switch_wait' });
  });
});

describe('drain start', () => {
  it('starts waiting while the sign-in is being repaired, and answers 409 only when it is really broken', async () => {
    const f = gate({ accounts: [{ id: 1 }, { id: 2, weekly: 40, checkedAgo: 2 * HOUR }] });
    const switches = new AccountSwitchService(f.db, f.keyring);
    const input = async (prove?: () => Promise<LiveProofResult>) => ({
      engine: 'claude' as const, accountId: 2, account: (await switches.pool('claude')).find((a) => a.id === 2),
      policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95, actor: 'operator@example.test', ...(prove ? { prove } : {}),
    });
    await expect(startAccountDrain(f.db, await input())).rejects.toMatchObject({ status: 409, code: 'account_drain_target_unproven' });
    await expect(startAccountDrain(f.db, await input(async () => ({ ok: false, code: 'rejected', reason: 'refused' })))).rejects.toMatchObject({
      status: 409, code: 'account_drain_target_unproven', extra: { live_check: 'rejected' },
    });
    const { drain } = await startAccountDrain(f.db, await input(async () => ({ ok: false, code: 'unavailable', reason: 'runner down' })));
    expect(drain).toMatchObject({ account_id: 2, state: 'active' });
    const account = { ...(await switches.pool('claude')).find((a) => a.id === 2)!, proof_gap: 'access_expired' as const };
    expect(drainView(drain, account, 95)).toMatchObject({ phase: 'waiting', waiting_reason: 'sign_in' });
    expect(drainView(drain, { ...account, proven: true, proof_gap: null }, 95)).toMatchObject({ phase: 'open', waiting_reason: null });
    // Sessions already work on it: nothing to wait for.
    expect(drainView(drain, { ...account, active_sessions: 1 }, 95).phase).toBe('open');
    expect(await startAccountDrain(f.db, await input(async () => ({ ok: true, code: 'proven' })))).toMatchObject({ drain: { account_id: 2, state: 'active' } });
  });

  it('leaves the running drain of another account alone when a start with a broken sign-in is refused', async () => {
    const f = gate({ accounts: [{ id: 1, weekly: 40 }, { id: 2, weekly: 40, checkedAgo: 2 * HOUR }] });
    const switches = new AccountSwitchService(f.db, f.keyring);
    const input = async (accountId: number) => ({
      engine: 'claude' as const, accountId, account: (await switches.pool('claude')).find((a) => a.id === accountId),
      policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95, actor: 'operator@example.test',
      prove: async (): Promise<LiveProofResult> => ({ ok: false, code: 'rejected', reason: 'refused' }),
    });
    expect(await startAccountDrain(f.db, await input(1))).toMatchObject({ drain: { account_id: 1, state: 'active' } });
    await expect(startAccountDrain(f.db, await input(2))).rejects.toMatchObject({ code: 'account_drain_target_unproven' });
    expect(await readStoredDrain(f.db, 1)).toMatchObject({ state: 'active', ended_reason: null });
    expect(await readStoredDrain(f.db, 2)).toBeNull();
  });
});

describe('a bound account that cannot carry on', () => {
  for (const mode of ['auto', 'manual'] as const)
    it(`moves at once (no dwell) to a proven account under the ${mode} policy`, async () => {
      const f = gate({
        policy: { mode },
        accounts: [{ id: 1, verificationState: 'failed' }, { id: 2, short: 50, weekly: 50 }, { id: 3, short: 5, weekly: 5, checkedAgo: 2 * HOUR }],
        scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, boundAgo: MIN }],
      });
      expect(await new AccountSwitchService(f.db, f.keyring).evaluate('claude')).toBe(1);
      expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'unusable' });
      const directive = await new AccountSwitchService(f.db, f.keyring).directiveFor(f.lease('lease-1'));
      expect(directive).toMatchObject({ bound_account_usable: false, urgent: true });
    });

  it('keeps its unusable request under the manual policy and withdraws it once the bound account carries on', async () => {
    const f = gate({
      policy: { mode: 'manual' },
      accounts: [{ id: 1, verificationState: 'failed' }, { id: 2 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, boundAgo: MIN }],
    });
    const switches = new AccountSwitchService(f.db, f.keyring);
    expect(await switches.evaluate('claude')).toBe(1);
    await switches.evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'unusable' });
    await f.patchPayload(1, { verificationState: 'verified' });
    await switches.evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: null });
    expect(f.audits('provider_account.switch_withdrawn').at(-1)).toMatchObject({ withdrawn: 'readings' });
  });

  it('stays without a proven target and raises one attention event and audit', async () => {
    const f = gate({
      policy: { mode: 'manual' },
      accounts: [{ id: 1, verificationState: 'failed' }, { id: 2, checkedAgo: 2 * HOUR }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });
    const switches = new AccountSwitchService(f.db, f.keyring);
    expect(await switches.evaluate('claude')).toBe(0);
    await switches.evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: null });
    const blocked = f.audits('provider_account.move_blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ engine: 'claude', scope_id: 'scope-1', account_id: 1, reason: 'bound_account_unusable', candidates: [{ account_id: 2, proof_gap: 'check_stale' }] });
  });

  it('moves a scope off a Grok account at login_required', async () => {
    const f = gate({
      engine: 'grok', liveSwitch: true,
      accounts: [{ id: 1, refresh: 'login_required' }, { id: 2 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, boundAgo: MIN }],
    });
    expect(await new AccountSwitchService(f.db, f.keyring).evaluate('grok')).toBe(1);
    expect(f.lease('lease-1').desiredAccountId).toBe(2);
  });
});

describe('policy worker', () => {
  it('re-runs the policy when a head verdict or a proof changes, not when traffic only touches a proven head', async () => {
    const f = gate({ accounts: [{ id: 1 }, { id: 2 }], scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }] });
    const revision = () => accountPolicyObligations(f.state.snapshot(), Date.now())[0]!.revision;
    const first = revision();
    await f.patchPayload(1, { verificationCheckedAt: new Date().toISOString() });
    expect(revision()).toBe(first);
    await f.patchPayload(2, { verificationState: 'failed' });
    const failed = revision();
    expect(failed).not.toBe(first);
    await f.patchPayload(1, { verificationCheckedAt: at(-2 * HOUR) });
    expect(revision()).not.toBe(failed);
  });

  it('keeps running for an idle pool so its accounts stay proven', () => {
    const idle = gate({ accounts: [{ id: 1 }, { id: 2 }] });
    expect(accountPolicyObligations(idle.state.snapshot(), Date.now())).toHaveLength(1);
    const single = gate({ accounts: [{ id: 1 }] });
    expect(accountPolicyObligations(single.state.snapshot(), Date.now())).toHaveLength(0);
  });

  it('leaves a login under repair to its hosts and settles it once the wait is over (2026-12-29)', async () => {
    const recovering = (id: number, until: number) => ({ engine: 'claude', state: 'recovering', attempt_id: `a${id}`, base_payload_id: 10 + id, base_digest: 'd', base_generation: 1, candidate_payload_id: null, error_code: 'invalid_grant', recover_until: at(until), reason: 'invalid_grant', started_at: at(-MIN), updated_at: at(-MIN) });
    const f = gate({
      accounts: [{ id: 1, accessExpiresIn: -20 * MIN, checkedAgo: HOUR }, { id: 2, accessExpiresIn: -20 * MIN, checkedAgo: HOUR }, { id: 3 }],
      versions: { 'account_refresh_spend:1': recovering(1, 5 * MIN), 'account_refresh_spend:2': recovering(2, -1000) },
    });
    const prover = okProver();
    expect(await preverifyAccounts(f.state.snapshot(), prover, new Map())).toEqual([]);
    expect(await settleLoginRecoveries(f.state.snapshot(), prover)).toEqual([2]);
    expect(prover).toHaveBeenCalledTimes(1);
    expect(prover).toHaveBeenCalledWith('claude', 2, expect.objectContaining({ reason: 'login_recovery', allowSpend: true }));
  });

  it('drops the proof when a session reports a sign-in error and the check gets no answer (2026-12-29)', async () => {
    const f = gate({ accounts: [{ id: 1 }, { id: 2 }] });
    const head = () => f.state.snapshot().table('authPayloads').get(11 as never)!;
    const answering = (result: LiveProofResult) => new AccountSwitchService(f.db, f.keyring, { prover: async () => result });
    await answering({ ok: true, code: 'proven' }).authFailure({ hostId: HOST, engine: 'claude', leaseId: null, accountId: 1 });
    expect(head().verificationCheckedAt).not.toBeNull();
    const answer = await answering({ ok: false, code: 'unavailable', reason: 'timeout' }).authFailure({ hostId: HOST, engine: 'claude', leaseId: null, accountId: 1 });
    expect(answer).toEqual({ account_rejected: false, rolled_back_to: null });
    expect(head()).toMatchObject({ verificationState: 'verified', verificationCheckedAt: null });
  });

  it('pre-verifies pool accounts before their proof lapses, oldest first, rate-limited per account', async () => {
    const f = gate({ accounts: [{ id: 1, checkedAgo: 25 * MIN }, { id: 2, checkedAgo: 5 * MIN }, { id: 3, checkedAgo: null }, { id: 4, state: 'paused', checkedAgo: null }] });
    const calls: number[] = [];
    const prover = okProver(calls);
    const attempts = new Map<number, number>();
    const now = Date.now();
    expect(await preverifyAccounts(f.state.snapshot(), prover, attempts, now)).toEqual([3, 1]);
    expect(prover).toHaveBeenCalledWith('claude', 3, expect.objectContaining({ reason: 'preverify', allowSpend: true }));
    expect(await preverifyAccounts(f.state.snapshot(), prover, attempts, now + MIN)).toEqual([]);
    expect(await preverifyAccounts(f.state.snapshot(), prover, attempts, now + PREVERIFY_GAP_MS)).toEqual([3, 1]);
  });

  it('renews a login an hour before it expires, so a resting account has no gap (2026-12-29)', async () => {
    // Incident: DLS lapsed 15 min before its expiry and was renewed first 10 min after it, and a drain asked
    // for in between was refused. 1: just expired, 2: expires in 50 min, 3: in 70 min, 4: hours, check 25 min old.
    const f = gate({ accounts: [{ id: 1, accessExpiresIn: -5 * MIN }, { id: 2, accessExpiresIn: 50 * MIN }, { id: 3, accessExpiresIn: 70 * MIN }, { id: 4, accessExpiresIn: 3 * HOUR, checkedAgo: 25 * MIN }] });
    const prover = okProver();
    const attempts = new Map<number, number>();
    const now = Date.now();
    expect(RENEW_AHEAD_MS).toBe(60 * MIN);
    const first = await preverifyAccounts(f.state.snapshot(), prover, attempts, now);
    const second = await preverifyAccounts(f.state.snapshot(), prover, attempts, now + 1_000);
    expect([...first, ...second].sort()).toEqual([1, 2, 4]);
    expect(prover).toHaveBeenCalledWith('claude', 2, expect.objectContaining({ reason: 'preverify', allowSpend: true }));
  });
});

describe('the 2026-11-29 incident replayed', () => {
  // reset_aware 95/100; "Private" has the earliest weekly reset and room, a
  // verified head whose access token expired three days ago and no check since.
  const incident = () =>
    gate({
      policy: { strategy: 'reset_aware', soft_ceiling: 95, hard_ceiling: 100 },
      accounts: [
        { id: 1, label: 'Private', short: 0, weekly: 20, weeklyReset: at(20 * HOUR), accessExpiresIn: -72 * HOUR, checkedAgo: 72 * HOUR },
        { id: 2, label: 'Bay', short: 20, weekly: 50, weeklyReset: at(60 * HOUR), accessExpiresIn: 6 * HOUR },
        { id: 3, label: 'Other', short: 20, weekly: 40, weeklyReset: at(100 * HOUR), accessExpiresIn: 6 * HOUR },
      ],
      scopes: [
        { lease: 'lease-2', scope: 'scope-2', account: 2 },
        { lease: 'lease-3', scope: 'scope-3', account: 3 },
      ],
    });

  it('moves nothing to Private, launches elsewhere and refuses an operator switch onto it; a drain waits for its sign-in', async () => {
    const f = incident();
    const unverifiable = vi.fn(async (): Promise<LiveProofResult> => ({ ok: false, code: 'unverifiable', reason: 'access token expired' }));
    const switches = new AccountSwitchService(f.db, f.keyring, { prover: unverifiable });
    expect((await switches.pool('claude')).find((a) => a.id === 1)).toMatchObject({ verified: true, proven: false, proof_gap: 'access_expired' });
    await switches.evaluate('claude');
    for (const id of ['lease-2', 'lease-3']) expect(f.lease(id).desiredAccountId).not.toBe(1);
    expect((await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-new', 'lease-new', 95)).account.id).not.toBe(1);
    await expect(switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-2', target: 1, reason: 'admin' })).rejects.toMatchObject({
      code: 'account_switch_target_unproven', extra: { proof_gap: 'access_expired', live_check: 'unverifiable' },
    });
    expect(
      await startAccountDrain(f.db, {
        engine: 'claude', accountId: 1, account: (await switches.pool('claude')).find((a) => a.id === 1), policy: await readAccountPolicy(f.db, 'claude'),
        limitPercent: 95, actor: 'operator@example.test', prove: () => switches.proveTarget('claude', 1, 'admin', null, 'drain_target'),
      }),
    ).toMatchObject({ drain: { account_id: 1, state: 'active' } });
    expect(unverifiable).toHaveBeenLastCalledWith('claude', 1, expect.objectContaining({ allowSpend: true, demand: true }));
    // Still nothing moves onto it before its sign-in is proven.
    await switches.evaluate('claude');
    for (const id of ['lease-2', 'lease-3']) expect(f.lease(id).desiredAccountId).not.toBe(1);
  });
});

describe('proveAccountLive', () => {
  const oauth = (expiresInMs: number) => ({ claudeAiOauth: { accessToken: 'access-token-value', refreshToken: 'refresh-token-value', expiresAt: Date.now() + expiresInMs } });
  function deps(f: ReturnType<typeof gate>, auth: Record<string, unknown>, verdict: () => Promise<unknown>, extra: Partial<AccountLiveProofDeps> = {}) {
    const row = () => ({ ...f.state.snapshot().table('authPayloads').get(12)!, lastRefresh: new Date().toISOString(), sha256: 'digest', body: 'x' });
    const ensure = vi.fn(async () => verdict());
    const value: AccountLiveProofDeps = {
      db: f.db,
      keyring: f.keyring,
      runner: { isConfigured: () => true } as unknown as RunnerClient,
      store: { ensureServedVerification: ensure as never },
      validation: {
        resolveCanonicalPayload: async () => row() as never,
        validateCanonicalPayload: () => ({ auth, digest: 'digest', last_refresh: new Date().toISOString() }) as never,
      },
      ...extra,
    };
    return { value, ensure };
  }
  const account = () => gate({ accounts: [{ id: 1 }, { id: 2, checkedAgo: 2 * HOUR }] });

  it('calls an expired Claude access token unverifiable without probing, or hands it to the refresh-spend hook', async () => {
    const f = account();
    const d = deps(f, oauth(-HOUR), async () => ({}));
    expect(await proveAccountLive(d.value, 'claude', 2, { reason: 'test' })).toMatchObject({ ok: false, code: 'unverifiable' });
    const spend = vi.fn(async (): Promise<LiveProofResult> => ({ ok: false, code: 'rotated_elsewhere' }));
    expect(await proveAccountLive({ ...d.value, spendRefresh: spend }, 'claude', 2, { reason: 'test' })).toMatchObject({ code: 'unverifiable' });
    expect(await proveAccountLive({ ...d.value, spendRefresh: spend }, 'claude', 2, { reason: 'test', allowSpend: true })).toMatchObject({ code: 'rotated_elsewhere' });
    expect(d.ensure).not.toHaveBeenCalled();
    expect(f.audits('provider_account.live_check_failed')).toHaveLength(0);
  });

  it('renews ahead of the expiry, and a session that holds the login leaves it proven by its access token', async () => {
    const f = account();
    const d = deps(f, oauth(40 * MIN), async () => {
      await f.patchPayload(2, { verificationCheckedAt: new Date().toISOString() });
      return { state: 'verified', probe: { reachable: true, definitive: true } };
    });
    const renewed = vi.fn(async (): Promise<LiveProofResult> => ({ ok: true, code: 'proven' }));
    expect(await proveAccountLive({ ...d.value, spendRefresh: renewed }, 'claude', 2, { reason: 'test', allowSpend: true })).toMatchObject({ ok: true });
    expect(renewed).toHaveBeenCalledTimes(1);
    expect(d.ensure).not.toHaveBeenCalled();
    const held = vi.fn(async (): Promise<LiveProofResult> => ({ ok: false, code: 'unverifiable', reason: 'live claude lease' }));
    expect(await proveAccountLive({ ...d.value, spendRefresh: held }, 'claude', 2, { reason: 'test', allowSpend: true })).toMatchObject({ ok: true, code: 'proven' });
    expect(d.ensure).toHaveBeenCalledTimes(1);
  });

  it('proves a valid head by a forced probe and reads the verdict from the stored head', async () => {
    const f = account();
    const d = deps(f, oauth(4 * HOUR), async () => {
      await f.patchPayload(2, { verificationCheckedAt: new Date().toISOString() });
      return { state: 'verified', probe: { reachable: true, definitive: true } };
    });
    expect(await proveAccountLive(d.value, 'claude', 2, { reason: 'test' })).toEqual({ ok: true, code: 'proven' });
    expect(d.ensure).toHaveBeenCalledWith(expect.objectContaining({ accountId: 2, forceLive: true, ttlSeconds: 0 }));
  });

  it('is no proof when nothing was probed', async () => {
    const f = account();
    const d = deps(f, oauth(4 * HOUR), async () => ({ state: 'verified' }));
    expect(await proveAccountLive(d.value, 'claude', 2, { reason: 'test' })).toMatchObject({ ok: false, code: 'unavailable' });
  });

  it('audits and publishes a definitive rejection', async () => {
    const f = account();
    const d = deps(f, oauth(4 * HOUR), async () => ({ state: 'failed', reason: 'invalid_grant', probe: { reachable: true, definitive: true } }));
    expect(await proveAccountLive(d.value, 'claude', 2, { reason: 'switch_target', actor: 'op@example.test', trigger: 'admin' })).toMatchObject({ ok: false, code: 'rejected' });
    expect(f.audits('provider_account.live_check_failed')).toEqual([{ engine: 'claude', account_id: 2, code: 'rejected', reason: 'invalid_grant', actor: 'op@example.test', trigger: 'admin' }]);
  });

  it('turns a Grok login_required from the central refresher into a definitive failure', async () => {
    const f = gate({ engine: 'grok', accounts: [{ id: 1 }, { id: 2 }] });
    const d = deps(f, {}, async () => ({}), {
      ensureFresh: async () => {
        throw new ApiError('Grok subscription refresh grant was rejected', { status: 401, code: 'grok_login_required' });
      },
    });
    expect(await proveAccountLive(d.value, 'grok', 2, { reason: 'test' })).toMatchObject({ ok: false, code: 'login_required' });
    expect(f.audits('provider_account.live_check_failed')).toHaveLength(1);
    expect(d.ensure).not.toHaveBeenCalled();
  });

  it('answers unavailable at its deadline and stores nothing', async () => {
    const f = account();
    const d = deps(f, oauth(4 * HOUR), () => new Promise(() => undefined));
    expect(await proveAccountLive(d.value, 'claude', 2, { reason: 'test', timeoutMs: 20 })).toMatchObject({ ok: false, code: 'unavailable', reason: 'live check timed out' });
    expect(f.audits('provider_account.live_check_failed')).toHaveLength(0);
  });

  it('refuses a paused account without probing', async () => {
    const f = gate({ accounts: [{ id: 1 }, { id: 2, state: 'paused' }] });
    const d = deps(f, oauth(4 * HOUR), async () => ({}));
    expect(await proveAccountLive(d.value, 'claude', 2, { reason: 'test' })).toMatchObject({ code: 'account_unusable' });
    expect(d.ensure).not.toHaveBeenCalled();
  });
});
