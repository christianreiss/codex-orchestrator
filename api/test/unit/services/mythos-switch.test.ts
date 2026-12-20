import { afterEach, describe, expect, it } from 'vitest';
import { supervisorFixture } from '../../helpers/supervisor.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { acquireOwnedProvider } from '../../../src/control-plane/streams/provider-leases.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { DEFAULT_ACCOUNT_POLICY, claudeMythosRule, readAccountPolicy, switchUrgent } from '../../../src/services/account-policy.js';
import { startAccountDrain } from '../../../src/services/account-drain.js';
import { poolQuotaState, scopeMoveTargets } from '../../../src/services/quota-pool.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import { leaseModel, leaseModelInput, scopeRequiresMythos } from '../../../src/services/model-entitlements.js';

const HOST = 94251;
const MIN = 60_000;
const HOUR = 60 * MIN;
const MYTHOS = 'claude-mythos-5-2';
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

interface AccountSeed {
  id: number;
  cvp?: boolean;
  short?: number;
  weekly?: number;
  state?: string;
}
interface ScopeSeed {
  lease: string;
  scope: string;
  account: number;
  model?: string | null;
  boundAgo?: number;
  previous?: number;
}

/** A Claude pool with CVP flags and scopes whose leases may run Mythos. */
function pool(options: { accounts: AccountSeed[]; scopes?: ScopeSeed[]; policy?: Record<string, unknown> }) {
  const engine = 'claude';
  const now = new Date().toISOString();
  const f = supervisorFixture(engine, {
    versions: [
      { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
      ...(options.policy ? [{ name: `account_policy_${engine}`, version: JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, ...options.policy }), updatedAt: now }] : []),
      { name: `account_live_switch_${engine}`, version: '1', updatedAt: now },
    ],
    providerAccounts: options.accounts.map((a) => ({
      id: a.id, engine, label: `account-${a.id}@example.test`, identityKey: `identity-${a.id}`, mergedIntoAccountId: null,
      state: a.state ?? 'enabled', payloadId: 10 + a.id, generation: 1, lastSelectedAt: null, cvpVerified: a.cvp ? 1 : 0, createdAt: now, updatedAt: now,
    })),
    authPayloads: options.accounts.map((a) => ({
      id: 10 + a.id, accountId: a.id, engine, verificationState: 'verified', verificationReason: null,
      verificationCheckedAt: at(-MIN), accessExpiresAt: null, credentialKind: null, createdAt: now,
    })),
    providerAccountSessions: (options.scopes ?? []).map((s) => ({
      id: s.lease, hostId: HOST, engine, scopeId: s.scope, accountId: s.account, ownershipMode: 'connection', expiresAt: at(HOUR), createdAt: now,
      bindingGeneration: 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt: at(-(s.boundAgo ?? 6 * HOUR)), boundReason: null,
      previousAccountId: s.previous ?? null, switchModes: null, model: s.model ?? null,
    })),
    claudeUsageSnapshots: options.accounts.map((a) => ({
      id: a.id, accountId: a.id, hostId: HOST, source: 'statusline',
      fiveHourUsedPercent: a.short ?? 10, fiveHourResetsAt: at(2 * HOUR),
      sevenDayUsedPercent: a.weekly ?? 30, sevenDayResetsAt: at(72 * HOUR),
      fetchedAt: now, createdAt: now,
    })),
  } as unknown as StateSeed);
  closers.push(f.close);
  const lease = (id: string) => f.state.snapshot().table('providerAccountSessions').get(id)!;
  const audits = (action: string) =>
    f.fake.inserts
      .flatMap((x) => (Array.isArray(x.values) ? x.values : [x.values]))
      .filter((v) => (v as Record<string, unknown>).action === action)
      .map((v) => JSON.parse((v as { details: string }).details) as Record<string, unknown>);
  const patch = (table: 'providerAccountSessions' | 'providerAccounts' | 'agentSessions', id: string | number, changes: Record<string, unknown>) =>
    mutateOwnerState(f.owner, {
      kind: 'test.patch',
      payload: { table, id },
      prepare: (ctx) => {
        stageUpdate(ctx, table, id as never, changes as never);
        return null;
      },
    });
  const switches = () => new AccountSwitchService(f.db, f.keyring);
  return { ...f, lease, audits, patch, switches };
}

describe('the scope requirement', () => {
  it('reads the lease model first, then the launch model of the agent session bound to the lease', async () => {
    const f = pool({ accounts: [{ id: 1 }], scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }, { lease: 'lease-2', scope: 'scope-1', account: 1, model: 'claude-opus-5-5' }] });
    const snap = () => f.state.snapshot();
    expect(leaseModel(snap(), f.lease('lease-1'))).toBeNull();
    expect(scopeRequiresMythos(snap(), 'claude', [f.lease('lease-1'), f.lease('lease-2')])).toBe(false);
    // The launch model of the agent session that carries the lease id.
    const agent = f.agents[0]!.id;
    await f.patch('agentSessions', agent, { providerSessionId: 'lease-1', adapterCapabilities: { supervisor_protocol_version: 1, supervisor_model: ` ${MYTHOS} ` } });
    expect(leaseModel(snap(), f.lease('lease-1'))).toBe(MYTHOS);
    expect(scopeRequiresMythos(snap(), 'claude', [f.lease('lease-1'), f.lease('lease-2')])).toBe(true);
    // Other engines never require it; an ended session no longer counts.
    expect(scopeRequiresMythos(snap(), 'codex', [f.lease('lease-1')])).toBe(false);
    await f.patch('agentSessions', agent, { endedAt: new Date().toISOString() });
    expect(leaseModel(snap(), f.lease('lease-1'))).toBeNull();
    // The lease's own model wins over the session's launch model.
    await f.patch('providerAccountSessions', 'lease-2', { model: MYTHOS });
    expect(scopeRequiresMythos(snap(), 'claude', [f.lease('lease-2')])).toBe(true);
  });

  it('validates the reported model: Claude only, trimmed, at most 128 characters', () => {
    expect(leaseModelInput('codex', MYTHOS)).toBeUndefined();
    expect(leaseModelInput('claude', undefined)).toBeNull();
    expect(leaseModelInput('claude', '  ')).toBeNull();
    expect(leaseModelInput('claude', ` ${MYTHOS} `)).toBe(MYTHOS);
    expect(() => leaseModelInput('claude', 'x'.repeat(129))).toThrow(expect.objectContaining({ status: 422, code: 'validation_failed', param: 'model' }));
    expect(() => leaseModelInput('claude', 42)).toThrow(expect.objectContaining({ status: 422 }));
  });

  it('allows only CVP-verified targets while the scope requires Mythos, and marks the move urgent', () => {
    const accounts = [{ id: 1, plan: null, cvp_verified: true }, { id: 2, plan: null, cvp_verified: false }, { id: 3, plan: null }];
    const rule = (to: number, requiresMythos: boolean) => claudeMythosRule({ engine: 'claude', from: 1, to, modes: ['live'], pool: accounts, requiresMythos });
    expect([rule(2, true), rule(3, true), rule(1, true)]).toEqual([false, false, true]);
    expect(rule(2, false)).toBe(true);
    expect(switchUrgent('model', true, 10, 95)).toBe(true);
  });
});

describe('policy moves of a Mythos scope', () => {
  it('balances onto CVP-verified accounts only', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true, short: 96, weekly: 60 }, { id: 2, short: 5, weekly: 10 }, { id: 3, cvp: true, short: 30, weekly: 40 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS }],
    });
    await f.switches().evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 3, desiredReason: 'policy' });
  });

  it('keeps the scope when only accounts without the CVP flag have room', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true, short: 96, weekly: 60 }, { id: 2, short: 5, weekly: 10 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS }],
    });
    expect(await f.switches().evaluate('claude')).toBe(0);
    expect(f.lease('lease-1').desiredAccountId).toBeNull();
  });

  it('requests a `model` switch off an account without the CVP flag at once, under the manual policy too', async () => {
    for (const mode of ['auto', 'manual']) {
      const f = pool({
        policy: { mode },
        accounts: [{ id: 1, short: 5, weekly: 10 }, { id: 2, cvp: true, short: 40, weekly: 50 }],
        scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS, boundAgo: MIN }],
      });
      const switches = f.switches();
      expect(await switches.modelAccess(HOST, 'claude', 'lease-1')).toEqual({ required: 'mythos', satisfied: false, switch_requested: false });
      await switches.evaluate('claude');
      expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'model' });
      expect(await switches.modelAccess(HOST, 'claude', 'lease-1')).toEqual({ required: 'mythos', satisfied: false, switch_requested: true });
      expect((await switches.scopes('claude'))[0]).toMatchObject({ requires_mythos: true });
    }
  });

  it('does nothing without a CVP-verified account and says so in model_access', async () => {
    const f = pool({
      accounts: [{ id: 1, short: 5, weekly: 10 }, { id: 2, short: 40, weekly: 50 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS }],
    });
    const switches = f.switches();
    expect(await switches.evaluate('claude')).toBe(0);
    expect(f.lease('lease-1').desiredAccountId).toBeNull();
    expect(await switches.modelAccess(HOST, 'claude', 'lease-1')).toEqual({ required: 'mythos', satisfied: false, switch_requested: false });
    expect(await switches.mythosCandidateExists('claude', 1)).toBe(false);
  });

  it('answers model_access without a requirement for a scope that does not run Mythos', async () => {
    const f = pool({ accounts: [{ id: 1 }], scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: 'claude-opus-5-5' }] });
    expect(await f.switches().modelAccess(HOST, 'claude', 'lease-1')).toEqual({ required: null, satisfied: true, switch_requested: false });
    expect((await f.switches().scopes('claude'))[0]).toMatchObject({ requires_mythos: false });
  });
});

describe('explicit requests and commits', () => {
  it('refuses an explicit non-CVP target with 409 naming the requirement; auto picks a CVP-verified account', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true, short: 96, weekly: 60 }, { id: 2, short: 5, weekly: 10 }, { id: 3, cvp: true, short: 30, weekly: 40 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS }],
    });
    const switches = f.switches();
    // The admin route (POST /admin/accounts/scopes/switch) goes through requestSwitch.
    await expect(switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'admin' }))
      .rejects.toMatchObject({ status: 409, code: 'account_switch_target_unavailable', message: expect.stringMatching(/Mythos.*CVP-verified/), extra: { rule: 'engine_target_rule', requirement: 'mythos' } });
    expect(f.lease('lease-1').desiredAccountId).toBeNull();
    await switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 'auto', reason: 'agent' });
    expect(f.lease('lease-1').desiredAccountId).toBe(3);
  });

  it('withdraws at commit a request whose scope began running Mythos after it was made', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true }, { id: 2 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });
    const switches = f.switches();
    await switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'admin' });
    await f.patch('providerAccountSessions', 'lease-1', { model: MYTHOS });
    await expect(switches.commitSwitch({ hostId: HOST, engine: 'claude', sessionId: 'lease-1', scopeId: 'scope-1', accountId: 2, generation: 1 }))
      .rejects.toMatchObject({ status: 409, code: 'account_switch_target_unavailable', extra: { withdrawn: 'target_unavailable', rule: 'engine_target_rule', requirement: 'mythos' } });
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: null });
  });

  it('withdraws a pending request to a non-CVP account once the scope runs Mythos', async () => {
    const f = pool({
      policy: { mode: 'manual' },
      accounts: [{ id: 1, cvp: true }, { id: 2 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }],
    });
    const switches = f.switches();
    await switches.requestSwitch({ hostId: HOST, engine: 'claude', scopeId: 'scope-1', target: 2, reason: 'admin' });
    await f.patch('providerAccountSessions', 'lease-1', { model: MYTHOS });
    await switches.evaluate('claude');
    expect(f.lease('lease-1').desiredAccountId).toBeNull();
    expect(f.audits('provider_account.switch_withdrawn').at(-1)).toMatchObject({ withdrawn: 'target_unavailable', to_account_id: 2 });
  });
});

describe('when no CVP-verified target exists', () => {
  it('keeps a Mythos scope on its paused CVP account and names the reason, never rolling back to a non-CVP account', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true, state: 'paused' }, { id: 2, short: 5 }],
      // Switched from account 2 a minute ago: a rollback would pick 2.
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS, boundAgo: MIN, previous: 2 }],
    });
    const switches = f.switches();
    expect(await switches.evaluate('claude')).toBe(0);
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: null });
    expect(f.audits('provider_account.switch_rolled_back')).toHaveLength(0);
    expect(f.audits('provider_account.move_blocked').at(-1)).toMatchObject({ account_id: 1, reason: 'mythos_target_unavailable' });
    expect((await switches.scopes('claude'))[0]).toMatchObject({ requires_mythos: true, attention: { kind: 'mythos_target_unavailable' } });
  });

  it('moves a Mythos scope off its paused account onto another CVP-verified one', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true, state: 'paused' }, { id: 2, short: 5 }, { id: 3, cvp: true, short: 60 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS, boundAgo: MIN, previous: 2 }],
    });
    await f.switches().evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 3, desiredReason: 'unusable' });
  });

  it('names a drain whose hand-back a Mythos scope blocks, and moves it nowhere', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true, short: 20, weekly: 60 }, { id: 2, short: 5, weekly: 10 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS }],
    });
    const switches = f.switches();
    await startAccountDrain(f.db, {
      engine: 'claude', accountId: 1, account: (await switches.pool('claude')).find((a) => a.id === 1),
      policy: await readAccountPolicy(f.db, 'claude'), limitPercent: 95, actor: 'operator@example.test',
    });
    // The drained account reaches its target: the drain hands its scopes back.
    await mutateOwnerState(f.owner, {
      kind: 'test.patch',
      payload: {},
      prepare: (ctx) => {
        stageUpdate(ctx, 'claudeUsageSnapshots', 1 as never, { sevenDayUsedPercent: 97 } as never);
        return null;
      },
    });
    await switches.evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ accountId: 1, desiredAccountId: null });
    const view = await switches.poolView('claude', 1, 30, f.lease('lease-1').boundAt, true, null, true);
    expect(view.accounts.find((a) => a.id === 1)!.drain).toMatchObject({ phase: 'returning', blocked_reason: 'mythos_target_unavailable', blocked_scopes: 1 });
  });
});

describe('quota continuation and the pool advice', () => {
  it('offers a Mythos scope only CVP-verified continuation targets', async () => {
    const f = pool({
      accounts: [{ id: 1, cvp: true, short: 99, weekly: 60 }, { id: 2, short: 5 }, { id: 3, cvp: true, short: 30 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS }],
    });
    const state = await poolQuotaState(f.db, 'claude');
    expect((await scopeMoveTargets(f.db, 'claude', state, { hostId: HOST, leaseId: 'lease-1', fromAccountId: 1 })).targets.map((a) => a.id)).toEqual([3]);
    await f.patch('providerAccountSessions', 'lease-1', { model: 'claude-opus-5-5' });
    expect((await scopeMoveTargets(f.db, 'claude', state, { hostId: HOST, leaseId: 'lease-1', fromAccountId: 1 })).targets.map((a) => a.id).sort()).toEqual([2, 3]);
  });

  it('recommends only CVP-verified accounts to a Mythos session (account_status, GET /auth/accounts)', async () => {
    const f = pool({
      // The bound CVP account is past the warning: the advice names a target.
      accounts: [{ id: 1, cvp: true, short: 97, weekly: 60 }, { id: 2, short: 1, weekly: 1 }, { id: 3, cvp: true, short: 40, weekly: 40 }],
      scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: MYTHOS }],
    });
    const switches = f.switches();
    const { requiresMythos, boundAt } = await switches.boundState(HOST, 'claude', 'lease-1');
    expect(requiresMythos).toBe(true);
    const view = await switches.poolView('claude', 1, undefined, boundAt, true, null, requiresMythos);
    expect(view.recommendation).toMatchObject({ action: 'switch', account_id: 3 });
    // Without the requirement the least used account is the advice.
    const plain = await switches.poolView('claude', 1, undefined, boundAt, true, null, false);
    expect(plain.recommendation).toMatchObject({ action: 'switch', account_id: 2 });
  });
});

describe('launches', () => {
  it('places a new Mythos scope on a CVP-verified account and keeps the model on the lease', async () => {
    const f = pool({ accounts: [{ id: 1, short: 1, weekly: 1 }, { id: 2, cvp: true, short: 60, weekly: 60 }] });
    const lease = await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-a', 'lease-a', 95, undefined, 'connection', { model: MYTHOS, prefer: 1 });
    expect(lease.account.id).toBe(2);
    expect(f.lease('lease-a').model).toBe(MYTHOS);
    // A repeated acquire without a model keeps the stored one and is never refused.
    const again = await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-a', 'lease-a', 95);
    expect(again).toMatchObject({ repeated: true });
    expect(f.lease('lease-a').model).toBe(MYTHOS);
  });

  it('refuses a new Mythos scope with 409 mythos_account_unavailable without a CVP-verified account, keeping no lease', async () => {
    const f = pool({ accounts: [{ id: 1 }, { id: 2, cvp: true, state: 'paused' }] });
    await expect(acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-a', 'lease-a', 95, undefined, 'connection', { model: MYTHOS }))
      .rejects.toMatchObject({ status: 409, code: 'mythos_account_unavailable' });
    expect(f.state.snapshot().table('providerAccountSessions').get('lease-a')).toBeUndefined();
    // A non-Mythos model takes the account.
    expect((await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-b', 'lease-b', 95, undefined, 'connection', { model: 'claude-opus-5-5' })).account.id).toBe(1);
  });

  it('refuses a hard account choice without the CVP flag for a Mythos launch', async () => {
    const f = pool({ accounts: [{ id: 1 }, { id: 2, cvp: true }] });
    await expect(acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-a', 'lease-a', 95, 1, 'connection', { model: MYTHOS }))
      .rejects.toMatchObject({ status: 409, code: 'mythos_account_unavailable', message: expect.stringContaining('account #1') });
    expect((await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-a', 'lease-a', 95, 2, 'connection', { model: MYTHOS })).account.id).toBe(2);
  });

  it('lets a Mythos launch join a scope bound to a non-CVP account, then asks for the model switch', async () => {
    const f = pool({ accounts: [{ id: 1, short: 5 }, { id: 2, cvp: true, short: 50 }], scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1 }] });
    const joined = await acquireOwnedProvider(f.owner, HOST, 'claude', 'scope-1', 'lease-2', 95, undefined, 'connection', { model: MYTHOS });
    expect(joined).toMatchObject({ joined: true, repeated: false, account: { id: 1 } });
    const switches = f.switches();
    expect(await switches.mythosCandidateExists('claude', 1)).toBe(true);
    expect(await switches.modelAccess(HOST, 'claude', 'lease-2')).toMatchObject({ required: 'mythos', satisfied: false, switch_requested: false });
    await switches.evaluate('claude');
    expect(await switches.modelAccess(HOST, 'claude', 'lease-2')).toMatchObject({ switch_requested: true });
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'model' });
  });

  it('places a host-0 gateway lease for a Mythos model on a CVP-verified account only', async () => {
    const f = pool({ accounts: [{ id: 1, short: 1, weekly: 1 }, { id: 2, cvp: true, short: 60, weekly: 60 }] });
    expect((await acquireOwnedProvider(f.owner, 0, 'claude', 'srv-1', 'srv-1', 95, undefined, 'connection', { model: MYTHOS })).account.id).toBe(2);
    expect((await acquireOwnedProvider(f.owner, 0, 'claude', 'srv-2', 'srv-2', 95, undefined, 'connection', { model: MYTHOS, exclude: [2] }).catch((e) => e)))
      .toMatchObject({ status: 409, code: 'mythos_account_unavailable' });
    expect((await acquireOwnedProvider(f.owner, 0, 'claude', 'srv-3', 'srv-3', 95, undefined, 'connection', {})).account.id).toBe(1);
  });

  it('records a model reported by heartbeat only when it changes', async () => {
    const f = pool({ accounts: [{ id: 1 }, { id: 2, cvp: true }], scopes: [{ lease: 'lease-1', scope: 'scope-1', account: 1, model: 'claude-opus-5-5' }] });
    const accounts = new ProviderAccountsService(f.db, f.keyring);
    const sequence = () => f.state.snapshot().revision.sequence;
    const before = sequence();
    // An unchanged or absent model writes nothing (a connection lease's heartbeat is a read).
    expect(await accounts.heartbeat(HOST, 'claude', 'lease-1', 'claude-opus-5-5')).not.toHaveProperty('model_changed');
    expect(await accounts.heartbeat(HOST, 'claude', 'lease-1')).not.toHaveProperty('model_changed');
    expect(sequence()).toBe(before);
    expect(f.lease('lease-1').model).toBe('claude-opus-5-5');
    expect(await accounts.heartbeat(HOST, 'claude', 'lease-1', MYTHOS)).toMatchObject({ account_id: 1, model_changed: true });
    expect(f.lease('lease-1').model).toBe(MYTHOS);
    expect(sequence()).toBe(before + 1n);
    await f.switches().evaluate('claude');
    expect(f.lease('lease-1')).toMatchObject({ desiredAccountId: 2, desiredReason: 'model' });
  });
});
