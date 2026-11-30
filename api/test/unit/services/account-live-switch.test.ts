import { continueAdoption, poolQuotaState, scopeMoveTargets } from '../../../src/services/quota-pool.js';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { CommandExecutor } from '../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { OwnerStateSnapshot, OwnerStateStore, type PreparedOwnerState } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../../src/control-plane/persistence.js';
import { ConnectionPresence, bindOwnerPresence } from '../../../src/control-plane/presence.js';
import { acquireOwnedProvider } from '../../../src/control-plane/streams/provider-leases.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { AccountPauseRounds } from '../../../src/services/account-switch/pause.js';
import {
  decodeSwitchModes,
  encodeLeaseModes,
  encodeSwitchModes,
  SWITCH_MODES_ARMING_MS,
  liveSwitchEnginesFrom,
  liveSwitchOn,
  liveSwitchKey,
  readLiveSwitch,
  scopeSwitchModes,
  switchUrgent,
  writeLiveSwitch,
} from '../../../src/services/account-policy.js';
import { AccountSwitchService } from '../../../src/services/account-switch.js';
import { switchCommitShape } from '../../../src/routes/auth/index.js';
import type { Database } from '../../../src/db/client.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const queues: DeadlineQueue[] = [];
afterEach(() => {
  queues.splice(0).forEach((q) => q.close());
});

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const C = 'c'.repeat(32);
const SCOPE = 's'.repeat(32);

function harness(
  engine: 'claude' | 'codex' | 'grok' | 'kimi' = 'codex',
  settings: Record<string, string> = {},
  extra: { accounts?: number; seed?: Record<string, unknown[]> } = {},
) {
  const now = new Date().toISOString();
  const account = (id: number) => ({
    id,
    engine,
    label: `account-${id}@example.test`,
    identityKey: null,
    state: 'enabled',
    payloadId: id,
    lastSelectedAt: null,
    mergedIntoAccountId: null,
    createdAt: now,
    updatedAt: now,
  });
  const ids = Array.from({ length: extra.accounts ?? 2 }, (_, i) => i + 1);
  const seed = {
    hosts: [{ id: 1, fqdn: 'one.test' }],
    providerAccounts: ids.map(account),
    authPayloads: ids.map((id) => ({ id, engine, accountId: id, verificationState: 'verified', verificationCheckedAt: now })),
    versions: Object.entries(settings).map(([name, version]) => ({ name, version, updatedAt: now })),
    ...extra.seed,
  };
  const tables = new Map<unknown, Record<string, unknown>[]>(
    Object.entries(seed).map(([name, values]) => [(schema as unknown as Record<string, unknown>)[name], structuredClone(values)]),
  );
  tables.set(schema.logs, []);
  const db = createDbFake(tables as never);
  const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as unknown as StateSeed));
  const deadlines = new DeadlineQueue((e) => {
    throw e;
  });
  queues.push(deadlines);
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(e) {
      throw e;
    },
    committed() {},
    notificationError(e) {
      throw e;
    },
    persistence: {
      async receipt() {
        return undefined;
      },
      async transaction(run) {
        await run(db as unknown as PersistenceTransaction);
      },
      async record() {},
    },
  });
  const owner: OwnerRuntime = { state, deadlines, assertOwner() {}, execute: (command) => executor.execute(command) };
  const presence = new ConnectionPresence((e) => {
    throw e;
  });
  bindOwnerPresence(owner, presence);
  // The service only needs a handle that names the owner; the transaction the
  // executor hands out is the fake database itself.
  const handle = db;
  bindOwnerRuntime(handle, owner);
  const rounds = new AccountPauseRounds(handle as unknown as Database);
  const attached = new Map<string, { detach(): void }>();
  const attach = (id: string) => {
    attached.set(
      id,
      presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'u', scope: { topic: 'provider', provider_session_id: id, engine } as never }),
    );
  };
  const detach = (id: string) => attached.get(id)?.detach();
  const lease = (id: string) => state.snapshot().table('providerAccountSessions').get(id)!;
  const patchScope = async (patch: Record<string, unknown>) => {
    await mutateOwnerState(owner, {
      kind: 'test.scope.patch',
      payload: {},
      prepare(command) {
        for (const row of command.draft.table('providerAccountSessions').all()) stageUpdate(command, 'providerAccountSessions', row.id, patch as never);
        return null;
      },
    });
  };
  /** A live session: a connection-owned lease whose hooks have run and whose stream is attached. */
  const session = async (id: string, modes?: string[], scope = SCOPE) => {
    await acquireOwnedProvider(owner, 1, engine, scope, id, 90, 1, 'connection', { switchModes: modes });
    attach(id);
  };
  const audits = () =>
    db.inserts
      .filter((i) => i.table === schema.logs)
      .map((i) => {
        const row = i.values as { action: string; details: string };
        return { action: row.action, details: JSON.parse(row.details) as Record<string, unknown> };
      });
  return { owner, handle: handle as unknown as Database, rounds, session, attach, detach, lease, patchScope, audits };
}


describe('switch modes and the live-switching gate', () => {
  it('validates and normalizes a launch\'s switch_modes', () => {
    expect(encodeSwitchModes(undefined)).toBeNull();
    expect(encodeSwitchModes([])).toBeNull();
    expect(encodeSwitchModes(['restart', 'live', 'restart'])).toBe('live,restart');
    expect(() => encodeSwitchModes(['hot'])).toThrow(/switch_modes/);
    expect(() => encodeSwitchModes('live')).toThrow(/switch_modes/);
    expect(decodeSwitchModes('restart,bogus')).toEqual(['restart']);
    expect(decodeSwitchModes(null)).toEqual([]);
  });

  it('needs every lease of a non-Claude scope to advertise a mode; Claude always switches live', () => {
    expect(scopeSwitchModes('claude', [])).toEqual(['live']);
    expect(scopeSwitchModes('claude', [{ switchModes: null }])).toEqual(['live']);
    expect(scopeSwitchModes('codex', [])).toEqual([]);
    expect(scopeSwitchModes('codex', [{ switchModes: 'restart' }, { switchModes: null }])).toEqual([]);
    expect(scopeSwitchModes('kimi', [{ switchModes: 'live,restart' }, { switchModes: 'restart' }])).toEqual(['restart']);
    expect(scopeSwitchModes('grok', [{ switchModes: 'live' }])).toEqual(['live']);
  });

  it('reads an unset setting as on; only a stored 0 turns an engine off, and Claude is always on', () => {
    expect([...liveSwitchEnginesFrom(() => null)].sort()).toEqual(['claude', 'codex', 'grok', 'kimi']);
    expect([...liveSwitchEnginesFrom(() => undefined)].sort()).toEqual(['claude', 'codex', 'grok', 'kimi']);
    expect([...liveSwitchEnginesFrom((key) => (key === liveSwitchKey('grok') ? '1' : '0'))].sort()).toEqual(['claude', 'grok']);
    expect([...liveSwitchEnginesFrom(() => '0')]).toEqual(['claude']);
    expect(liveSwitchOn('codex', null)).toBe(true);
    expect(liveSwitchOn('codex', '0')).toBe(false);
    expect(liveSwitchOn('claude', '0')).toBe(true);
  });

  it('calls a move urgent for explicit requests and for an account that cannot carry on', () => {
    expect(switchUrgent('policy', true, 40, 96)).toBe(false);
    expect(switchUrgent('policy', true, 96, 96)).toBe(true);
    expect(switchUrgent('policy', false, 10, 96)).toBe(true);
    expect(switchUrgent('drain', true, 40, 96)).toBe(false);
    expect(switchUrgent('drain', false, 40, 96)).toBe(true);
    expect(switchUrgent('agent', true, 10, 96)).toBe(true);
    expect(switchUrgent('host', true, null, 96)).toBe(true);
  });

  it('answers a commit with the refresh-owning head only where the host refreshes', () => {
    expect(switchCommitShape('claude')).toBe('canonical');
    expect(switchCommitShape('codex')).toBe('canonical');
    expect(switchCommitShape('grok')).toBe('projection');
    expect(switchCommitShape('kimi')).toBe('projection');
    expect(switchCommitShape('other' as never)).toBeNull();
  });
});

describe('leases with switch modes under the owner runtime', () => {
  it('stores what each launch advertises, never inherited from its scope', async () => {
    const h = harness('codex');
    await h.session(A, ['restart']);
    await h.session(B);
    expect(h.lease(A).switchModes).toBe('restart');
    expect(h.lease(B).switchModes).toBeNull();
    // A repeated acquire states it again.
    await acquireOwnedProvider(h.owner, 1, 'codex', SCOPE, B, 90, undefined, 'connection', { switchModes: ['restart'] });
    expect(h.lease(B).switchModes).toBe('restart');
  });

  it('uses a soft account preference when that account can take the launch, else the policy', async () => {
    const h = harness('grok');
    const first = (await acquireOwnedProvider(h.owner, 1, 'grok', 'x'.repeat(32), A, 90, undefined, 'connection', { prefer: 2 })) as { account: { id: number } };
    expect(first.account.id).toBe(2);
    const fallback = (await acquireOwnedProvider(h.owner, 1, 'grok', 'y'.repeat(32), B, 90, undefined, 'connection', { prefer: 99 })) as { account: { id: number } };
    expect([1, 2]).toContain(fallback.account.id);
    // A scope that is already bound keeps its account.
    const joined = (await acquireOwnedProvider(h.owner, 1, 'grok', 'x'.repeat(32), C, 90, undefined, 'connection', { prefer: 1 })) as { account: { id: number } };
    expect(joined.account.id).toBe(2);
  });

  it('reads and audits the per-engine live-switching setting; Claude cannot be turned off', async () => {
    const h = harness('codex');
    expect(await readLiveSwitch(h.handle, 'codex')).toBe(true);
    expect(await readLiveSwitch(h.handle, 'claude')).toBe(true);
    await expect(writeLiveSwitch(h.handle, 'claude', false)).rejects.toThrow(/Claude/);
    await expect(writeLiveSwitch(h.handle, 'codex', 'yes')).rejects.toThrow(/live_switch/);
    expect(await writeLiveSwitch(h.handle, 'codex', false, 'op@example.test')).toBe(false);
    expect(await readLiveSwitch(h.handle, 'codex')).toBe(false);
    expect(await writeLiveSwitch(h.handle, 'codex', true, 'op@example.test')).toBe(true);
    expect(await readLiveSwitch(h.handle, 'codex')).toBe(true);
    expect(h.audits().map((a) => a.action)).toContain('account.live_switch.updated');
  });

  it('refuses a switch request with the setting off, and for a scope with a launch that cannot switch', async () => {
    const off = harness('codex', { [liveSwitchKey('codex')]: '0' });
    await off.session(A, ['restart']);
    const service = new AccountSwitchService(off.handle, testKeyring());
    await expect(service.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target: 2, reason: 'host' })).rejects.toMatchObject({ code: 'account_switch_unsupported_engine' });
    expect(await service.liveForSession(1, 'codex', A)).toBe(false);
    expect(await service.sessionBinding(1, 'codex', A)).toMatchObject({ binding_generation: expect.any(Number) });

    const on = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await on.session(A, ['restart']);
    await on.session(B);
    const mixed = new AccountSwitchService(on.handle, testKeyring());
    expect(await mixed.liveForSession(1, 'codex', A)).toBe(false);
    await expect(mixed.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target: 2, reason: 'host' })).rejects.toMatchObject({ code: 'account_switch_unsupported_engine' });
    expect(await mixed.evaluate('codex')).toBe(0);
  });

  it('moves a scope whose every launch can switch once the setting is on, marking explicit requests urgent', async () => {
    const h = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await h.session(A, ['restart']);
    await h.session(B, ['live', 'restart']);
    const service = new AccountSwitchService(h.handle, testKeyring());
    expect(await service.liveForSession(1, 'codex', A)).toBe(true);
    const bound = h.lease(A).accountId;
    const target = bound === 1 ? 2 : 1;
    const requested = await service.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target, reason: 'host' });
    expect(requested.account_switch).toMatchObject({ account_id: target, reason: 'host', urgent: true, bound_account_usable: true, mode: 'restart' });
    expect((await service.sessionBinding(1, 'codex', B)).account_switch).toMatchObject({ account_id: target, mode: 'restart', urgent: true });
    expect((await service.scopes('codex'))[0]).toMatchObject({ switch_modes: ['restart'], account_switch: { account_id: target } });
    const committed = await service.commitSwitch({ hostId: 1, engine: 'codex', sessionId: A, scopeId: SCOPE, accountId: target, generation: requested.binding_generation, credentialsReady: true });
    expect(committed).toMatchObject({ previous_account_id: bound, account_id: target, binding_generation: requested.binding_generation + 1, replayed: false });
    expect(h.lease(B).accountId).toBe(target);
    expect(h.audits().map((a) => a.action)).toEqual(expect.arrayContaining(['provider_account.switch_requested', 'provider_account.switched']));
  });
});

describe('Grok live switching (multi-account phase 2)', () => {
  const fetched = new Date().toISOString();
  const resets = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const reading = (accountId: number, used: number, plan: string | null, planFetchedAt = fetched) => ({
    accountId, planName: plan, planFetchedAt, planErrorCode: null, usedPercent: used, periodType: 'monthly',
    periodStartsAt: fetched, periodResetsAt: resets, shared: 0, fetchedAt: fetched, checkedAt: fetched, errorCode: null,
  });
  const grokPool = (readings: ReturnType<typeof reading>[]) =>
    harness('grok', { [liveSwitchKey('grok')]: '1' }, { accounts: 3, seed: { grokUsageSnapshots: readings } });

  it('selects a new launch by the billing window', async () => {
    const h = grokPool([reading(1, 80, 'SuperGrok'), reading(2, 5, 'Premium'), reading(3, 40, 'SuperGrok Heavy')]);
    const lease = (await acquireOwnedProvider(h.owner, 1, 'grok', 'y'.repeat(32), B, 90, undefined, 'connection', { switchModes: ['live'] })) as { account: { id: number } };
    expect(lease.account.id).toBe(2);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const pool = await service.pool('grok');
    expect(pool.map((a) => [a.id, a.score, a.weekly_used_percent, a.plan])).toEqual([
      [1, 80, null, 'SuperGrok'],
      [2, 5, null, 'Premium'],
      [3, 40, null, 'SuperGrok Heavy'],
    ]);
  });

  it('moves a running Grok launch only to an equal or higher plan', async () => {
    const h = grokPool([reading(1, 80, 'SuperGrok'), reading(2, 5, 'Premium'), reading(3, 40, 'SuperGrok Heavy')]);
    await acquireOwnedProvider(h.owner, 1, 'grok', SCOPE, A, 90, undefined, 'connection', { switchModes: ['live'], prefer: 1 });
    h.attach(A);
    expect(h.lease(A).accountId).toBe(1);
    const service = new AccountSwitchService(h.handle, testKeyring());
    // The emptiest account is a lower plan: never chosen, never accepted.
    await expect(service.requestSwitch({ hostId: 1, engine: 'grok', scopeId: SCOPE, target: 2, reason: 'host' })).rejects.toMatchObject({ code: 'account_switch_target_unavailable' });
    const auto = await service.requestSwitch({ hostId: 1, engine: 'grok', scopeId: SCOPE, target: 'auto', reason: 'agent' });
    expect(auto.account_switch).toMatchObject({ account_id: 3, mode: 'live' });
  });

  it('moves exactly the agent sessions of the switched launch, also beside another launch on the old account', async () => {
    const agent = (id: string, providerSessionId: string | null) => ({
      id, hostId: 1, engine: 'grok', providerAccountId: 1, providerSessionId, agentBusAddressId: `${id}-address`, endedAt: null, status: 'active',
    });
    const h = harness('grok', { [liveSwitchKey('grok')]: '1' }, {
      accounts: 3,
      seed: {
        grokUsageSnapshots: [reading(1, 50, 'SuperGrok'), reading(2, 50, 'SuperGrok'), reading(3, 50, 'SuperGrok')],
        agentSessions: [agent('agent-a', A), agent('agent-b', B), agent('agent-legacy', null)],
      },
    });
    const other = 'y'.repeat(32);
    await acquireOwnedProvider(h.owner, 1, 'grok', SCOPE, A, 90, undefined, 'connection', { switchModes: ['live'], prefer: 1 });
    await acquireOwnedProvider(h.owner, 1, 'grok', other, B, 90, undefined, 'connection', { switchModes: ['live'], prefer: 1 });
    h.attach(A);
    h.attach(B);
    expect([h.lease(A).accountId, h.lease(B).accountId]).toEqual([1, 1]);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const requested = await service.requestSwitch({ hostId: 1, engine: 'grok', scopeId: SCOPE, target: 3, reason: 'host' });
    await service.commitSwitch({ hostId: 1, engine: 'grok', sessionId: A, scopeId: SCOPE, accountId: 3, generation: requested.binding_generation, credentialsReady: true });
    const rows = h.owner.state.snapshot().table('agentSessions');
    expect(['agent-a', 'agent-b', 'agent-legacy'].map((id) => rows.get(id)?.providerAccountId)).toEqual([3, 1, 1]);
    expect(h.lease(B).accountId).toBe(1);
  });

  it('lets a plan reading older than a day decide nothing', async () => {
    const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const h = grokPool([reading(1, 80, 'SuperGrok'), reading(2, 5, 'Premium', old), reading(3, 40, 'SuperGrok Heavy')]);
    await acquireOwnedProvider(h.owner, 1, 'grok', SCOPE, A, 90, undefined, 'connection', { switchModes: ['live'], prefer: 1 });
    h.attach(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    expect((await service.pool('grok')).find((a) => a.id === 2)?.plan).toBeNull();
    const requested = await service.requestSwitch({ hostId: 1, engine: 'grok', scopeId: SCOPE, target: 2, reason: 'host' });
    expect(requested.account_switch).toMatchObject({ account_id: 2 });
  });
});

describe('switch safety: atomic commit, in-step revalidation, adoption, rollback, launch fallback (2026-11-29)', () => {
  const fetched = new Date(Date.now() - 60_000).toISOString();
  const resets = new Date(Date.now() + 10 * 86_400_000).toISOString();
  const grokReading = (accountId: number, used: number, plan: string | null) => ({
    accountId, planName: plan, planFetchedAt: fetched, planErrorCode: null, usedPercent: used, periodType: 'monthly',
    periodStartsAt: fetched, periodResetsAt: resets, shared: 0, fetchedAt: fetched, checkedAt: fetched, errorCode: null,
  });
  const agent = (id: string, engine: string, accountId: number, providerSessionId: string | null) => ({
    id, hostId: 1, engine, providerAccountId: accountId, providerSessionId, agentBusAddressId: `${id}-address`, endedAt: null, status: 'active',
  });
  const patchRow = (h: ReturnType<typeof harness>, table: string, key: unknown, patch: Record<string, unknown>) =>
    mutateOwnerState(h.owner, {
      kind: 'test.row.patch',
      payload: {},
      prepare(command) {
        stageUpdate(command, table as never, key as never, patch as never);
        return null;
      },
    });

  it('moves leases and agent rows in one step, and a replay repairs agent rows a partial commit left behind', async () => {
    const h = harness('claude', {}, { seed: { agentSessions: [agent('agent-a', 'claude', 1, A)] } });
    await h.session(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const requested = await service.requestSwitch({ hostId: 1, engine: 'claude', scopeId: SCOPE, target: 2, reason: 'host' });
    const gen = requested.binding_generation;
    // An older server moved the leases in one step and the agent rows in a
    // second one; it died in between: the scope is on 2, the agent row on 1.
    await h.patchScope({ accountId: 2, bindingGeneration: gen + 1, desiredAccountId: null, desiredReason: null, desiredAt: null, previousAccountId: 1 });
    expect(h.owner.state.snapshot().table('agentSessions').get('agent-a')?.providerAccountId).toBe(1);
    const replay = await service.commitSwitch({ hostId: 1, engine: 'claude', sessionId: A, scopeId: SCOPE, accountId: 2, generation: gen, credentialsReady: true });
    expect(replay).toMatchObject({ replayed: true, account_id: 2, moved_addresses: ['agent-a-address'] });
    expect(h.owner.state.snapshot().table('agentSessions').get('agent-a')?.providerAccountId).toBe(2);
    expect(h.audits().filter((a) => a.action === 'provider_account.switched')).toHaveLength(0);
  });

  it('a normal commit moves the agent rows together with the leases and records the previous account', async () => {
    const h = harness('claude', {}, { seed: { agentSessions: [agent('agent-a', 'claude', 1, A)] } });
    await h.session(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const requested = await service.requestSwitch({ hostId: 1, engine: 'claude', scopeId: SCOPE, target: 2, reason: 'host' });
    const committed = await service.commitSwitch({ hostId: 1, engine: 'claude', sessionId: A, scopeId: SCOPE, accountId: 2, generation: requested.binding_generation, credentialsReady: true });
    expect(committed).toMatchObject({ replayed: false, previous_account_id: 1, moved_addresses: ['agent-a-address'] });
    expect(h.lease(A)).toMatchObject({ accountId: 2, previousAccountId: 1 });
    expect(h.owner.state.snapshot().table('agentSessions').get('agent-a')?.providerAccountId).toBe(2);
    expect(h.audits().filter((a) => a.action === 'provider_account.switched')).toHaveLength(1);
  });

  it('refuses a Codex commit when a sibling without a switch mode joined the scope meanwhile (Q4)', async () => {
    const h = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await h.session(A, ['live']);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const requested = await service.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target: 2, reason: 'host' });
    await expect(
      service.commitSwitch({
        hostId: 1, engine: 'codex', sessionId: A, scopeId: SCOPE, accountId: 2, generation: requested.binding_generation, credentialsReady: true,
        // Runs after the commit's own checks, before the serialized step: the race window.
        prepareTarget: async () => {
          await acquireOwnedProvider(h.owner, 1, 'codex', SCOPE, B, 90, undefined, 'connection', {});
        },
      }),
    ).rejects.toMatchObject({ code: 'account_switch_stale' });
    expect([h.lease(A).accountId, h.lease(B).accountId]).toEqual([1, 1]);
  });

  it('refuses a Claude commit whose named pause round ended while it was in flight (Q4)', async () => {
    const h = harness('claude');
    await h.session(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const requested = await service.requestSwitch({ hostId: 1, engine: 'claude', scopeId: SCOPE, target: 2, reason: 'host' });
    await h.patchScope({ pauseRound: 'round-1', pauseDeadline: new Date(Date.now() + 120_000).toISOString() });
    await expect(
      service.commitSwitch({
        hostId: 1, engine: 'claude', sessionId: A, scopeId: SCOPE, accountId: 2, generation: requested.binding_generation, credentialsReady: true, pauseRound: 'round-1',
        prepareTarget: async () => h.patchScope({ pauseRound: null, pauseDeadline: null }),
      }),
    ).rejects.toMatchObject({ code: 'account_switch_pause_expired' });
    expect(h.lease(A).accountId).toBe(1);
  });

  it('withdraws a Grok commit whose target was observed on a lower plan since the request (G2)', async () => {
    const h = harness('grok', { [liveSwitchKey('grok')]: '1' }, { seed: { grokUsageSnapshots: [grokReading(1, 80, 'SuperGrok Heavy'), grokReading(2, 10, 'SuperGrok Heavy')] } });
    await acquireOwnedProvider(h.owner, 1, 'grok', SCOPE, A, 90, undefined, 'connection', { switchModes: ['live'], prefer: 1 });
    h.attach(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const requested = await service.requestSwitch({ hostId: 1, engine: 'grok', scopeId: SCOPE, target: 2, reason: 'host' });
    await patchRow(h, 'grokUsageSnapshots', 2, { planName: 'Free' });
    await expect(
      service.commitSwitch({ hostId: 1, engine: 'grok', sessionId: A, scopeId: SCOPE, accountId: 2, generation: requested.binding_generation, credentialsReady: true }),
    ).rejects.toMatchObject({ code: 'account_switch_target_unavailable' });
    expect(h.lease(A)).toMatchObject({ accountId: 1, desiredAccountId: null, bindingGeneration: requested.binding_generation });
    expect(h.audits().some((a) => a.action === 'provider_account.switch_withdrawn' && a.details.withdrawn === 'target_unavailable')).toBe(true);
  });

  it('records native adoption idempotently and refuses a binding the scope does not have', async () => {
    const h = harness('claude');
    await h.session(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const gen = h.lease(A).bindingGeneration;
    expect(await continueAdoption(h.handle, 'claude', { hostId: 1, leaseId: A })).toMatchObject({ reports: false, adopted: false });
    await expect(service.recordAdoption({ hostId: 1, engine: 'claude', sessionId: A, accountId: 2, generation: gen })).rejects.toMatchObject({ code: 'account_switch_stale' });
    await expect(service.recordAdoption({ hostId: 1, engine: 'claude', sessionId: A, accountId: 1, generation: gen + 1 })).rejects.toMatchObject({ code: 'account_switch_stale' });
    expect(await service.recordAdoption({ hostId: 1, engine: 'claude', sessionId: A, accountId: 1, generation: gen })).toMatchObject({ adopted_generation: gen, current: true });
    expect(await service.recordAdoption({ hostId: 1, engine: 'claude', sessionId: A, accountId: 1, generation: gen })).toMatchObject({ adopted_generation: gen, current: true });
    // A switch moves the binding on; the adoption of the new generation is still missing.
    const requested = await service.requestSwitch({ hostId: 1, engine: 'claude', scopeId: SCOPE, target: 2, reason: 'host' });
    await service.commitSwitch({ hostId: 1, engine: 'claude', sessionId: A, scopeId: SCOPE, accountId: 2, generation: requested.binding_generation, credentialsReady: true });
    expect(await continueAdoption(h.handle, 'claude', { hostId: 1, leaseId: A })).toMatchObject({ reports: true, adopted: false, ready: false, waiting: 'not_adopted', binding_generation: gen + 1, account_id: 2 });
    expect(h.lease(A)).toMatchObject({ adoptedGeneration: gen, previousAccountId: 1 });
    // A late report of the old generation changes nothing.
    expect(await service.recordAdoption({ hostId: 1, engine: 'claude', sessionId: A, accountId: 1, generation: gen })).toMatchObject({ adopted_generation: gen, current: false });
    await service.recordAdoption({ hostId: 1, engine: 'claude', sessionId: A, accountId: 2, generation: gen + 1 });
    expect(await continueAdoption(h.handle, 'claude', { hostId: 1, leaseId: A })).toMatchObject({ adopted: true, ready: true });
    expect(await service.sessionBinding(1, 'claude', A)).toMatchObject({ adoption_report: true, adopted_generation: gen + 1, bound_account_label: 'account-2@example.test' });
  });

  it('names real continuation targets with the switch rules: modes, plan, proof (Q1)', async () => {
    // Grok lease without a switch mode: nothing can move it.
    const g = harness('grok', { [liveSwitchKey('grok')]: '1' }, { seed: { grokUsageSnapshots: [grokReading(1, 99, 'SuperGrok'), grokReading(2, 10, 'SuperGrok')] } });
    await acquireOwnedProvider(g.owner, 1, 'grok', SCOPE, A, 90, undefined, 'connection', { prefer: 1 });
    expect(await scopeMoveTargets(g.handle, 'grok', await poolQuotaState(g.handle, 'grok'), { hostId: 1, leaseId: A, fromAccountId: 1 })).toMatchObject({ targets: [], blocked: 'scope_cannot_switch' });
    // Grok SuperGrok session, the only account with room is Free: no target.
    const p = harness('grok', { [liveSwitchKey('grok')]: '1' }, { seed: { grokUsageSnapshots: [grokReading(1, 99, 'SuperGrok'), grokReading(2, 10, 'Free')] } });
    await acquireOwnedProvider(p.owner, 1, 'grok', SCOPE, A, 90, undefined, 'connection', { switchModes: ['live'], prefer: 1 });
    expect(await scopeMoveTargets(p.handle, 'grok', await poolQuotaState(p.handle, 'grok'), { hostId: 1, leaseId: A, fromAccountId: 1 })).toMatchObject({ targets: [], blocked: 'no_eligible_target' });
    // Claude: the other proven account with room is a target.
    const c = harness('claude');
    await c.session(A);
    const found = await scopeMoveTargets(c.handle, 'claude', await poolQuotaState(c.handle, 'claude'), { hostId: 1, leaseId: A, fromAccountId: 1 });
    expect(found.blocked).toBeNull();
    expect(found.targets.map((a) => a.id)).toEqual([2]);
  });

  it('rolls a scope back to its previous account when the new login is rejected right after the move', async () => {
    const h = harness('claude', {}, { accounts: 3 });
    await h.session(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const requested = await service.requestSwitch({ hostId: 1, engine: 'claude', scopeId: SCOPE, target: 2, reason: 'host' });
    await service.commitSwitch({ hostId: 1, engine: 'claude', sessionId: A, scopeId: SCOPE, accountId: 2, generation: requested.binding_generation, credentialsReady: true });
    await patchRow(h, 'authPayloads', 2, { verificationState: 'failed' });
    await service.evaluate('claude');
    expect(h.lease(A)).toMatchObject({ accountId: 2, desiredAccountId: 1, desiredReason: 'unusable' });
    expect(h.audits().some((a) => a.action === 'provider_account.switch_rolled_back' && a.details.to_account_id === 1)).toBe(true);
    // Outside the window the policy's own pick applies instead.
    const late = harness('claude', {}, { accounts: 3 });
    await late.session(A);
    const lateService = new AccountSwitchService(late.handle, testKeyring());
    await late.patchScope({ accountId: 2, previousAccountId: 1, boundAt: new Date(Date.now() - 20 * 60_000).toISOString() });
    await patchRow(late, 'authPayloads', 2, { verificationState: 'failed' });
    await patchRow(late, 'providerAccounts', 1, { lastSelectedAt: new Date().toISOString() });
    await lateService.evaluate('claude');
    expect(late.audits().some((a) => a.action === 'provider_account.switch_rolled_back')).toBe(false);
    expect(late.lease(A).desiredReason).toBe('unusable');
  });

  it('keeps a retried launch off the excluded account and says when a launch joined a live scope', async () => {
    const h = harness('claude', {}, { accounts: 3 });
    const first = (await acquireOwnedProvider(h.owner, 1, 'claude', SCOPE, A, 90, undefined, 'connection', { exclude: [1, 2] })) as { account: { id: number }; joined: boolean };
    expect(first).toMatchObject({ account: { id: 3 }, joined: false });
    const sibling = (await acquireOwnedProvider(h.owner, 1, 'claude', SCOPE, B, 90, undefined, 'connection', { exclude: [3] })) as { account: { id: number }; joined: boolean };
    // Joining the live scope keeps its account; the exclusion applies to new scopes only.
    expect(sibling).toMatchObject({ account: { id: 3 }, joined: true });
    await expect(acquireOwnedProvider(h.owner, 1, 'claude', 'z'.repeat(32), C, 90, undefined, 'connection', { exclude: [1, 2, 3] })).rejects.toMatchObject({ code: 'account_unavailable' });
  });

  it.each(['grok', 'codex', 'kimi'] as const)('%s: a refusal is recorded with live switching off, so the next launch avoids the account (Q2)', async (engine) => {
    const at = new Date().toISOString();
    const later = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const usage =
      engine === 'grok'
        ? { grokUsageSnapshots: [grokReading(1, 2, null), grokReading(2, 30, null)] }
        : engine === 'kimi'
          ? { kimiUsageSnapshots: [1, 2].map((id) => ({ accountId: id, fiveHourUsedPercent: id === 1 ? 2 : 30, fiveHourResetsAt: later, weeklyUsedPercent: id === 1 ? 2 : 30, weeklyResetsAt: resets, errorCode: null, fetchedAt: fetched, checkedAt: fetched })) }
          : { chatgptUsageSnapshots: [1, 2].map((id) => ({ id, accountId: id, status: 'ok', primaryUsedPercent: id === 1 ? 2 : 30, primaryResetAt: later, primaryLimitSeconds: 18000, secondaryUsedPercent: id === 1 ? 2 : 30, secondaryResetAt: resets, secondaryLimitSeconds: 604800, fetchedAt: fetched, createdAt: at })) };
    const h = harness(engine, { [liveSwitchKey(engine)]: '0' }, { seed: usage as unknown as Record<string, unknown[]> });
    // A launch on A whose turn the provider refused with its usage limit.
    const held = (await acquireOwnedProvider(h.owner, 1, engine, SCOPE, A, 90, undefined, 'connection', {})) as { account: { id: number } };
    expect(held.account.id).toBe(1);
    expect(await readLiveSwitch(h.handle, engine)).toBe(false);
    const { recordQuotaExhaustion } = await import('../../../src/services/quota-exhaustion.js');
    expect(await recordQuotaExhaustion(h.handle, { engine, accountId: 1, hostId: 1, sessionId: A })).not.toBeNull();
    const next = (await acquireOwnedProvider(h.owner, 1, engine, 'n'.repeat(32), B, 90, undefined, 'connection', {})) as { account: { id: number } };
    expect(next.account.id).toBe(2);
  });

  it('audits a pause (owner path) and the policy moves running scopes off the paused account (#9)', async () => {
    const h = harness('claude', {}, { accounts: 3 });
    await h.session(A);
    const { ProviderAccountsService } = await import('../../../src/services/provider-accounts.js');
    const accounts = new ProviderAccountsService(h.handle, testKeyring());
    const result = await accounts.update(1, { state: 'paused' }, 'operator@example.test');
    expect(result).toMatchObject({ engine: 'claude', from: 'enabled', to: 'paused', state_changed: true });
    expect(h.audits().filter((a) => a.action === 'provider_account.state_changed').map((a) => a.details)).toEqual([
      { engine: 'claude', account_id: 1, from: 'enabled', to: 'paused', actor: 'operator@example.test' },
    ]);
    // A repeated pause and a rename change no state and write no state audit.
    expect((await accounts.update(1, { state: 'paused' }, null)).state_changed).toBe(false);
    await accounts.update(1, { label: 'Renamed' }, null);
    expect(h.audits().filter((a) => a.action === 'provider_account.state_changed')).toHaveLength(1);
    await new AccountSwitchService(h.handle, testKeyring()).evaluate('claude');
    expect(h.lease(A)).toMatchObject({ accountId: 1, desiredReason: 'unusable' });
    expect([2, 3]).toContain(h.lease(A).desiredAccountId);
  });
});

describe('restating switch modes and pending modes (cxx 0.9.222)', () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  it('stores switch_modes_pending as the empty marker and ignores a pending lease only inside its arming window', () => {
    expect(encodeLeaseModes(undefined, true)).toBe('');
    expect(encodeLeaseModes(['restart'], true)).toBe('restart');
    expect(encodeLeaseModes(undefined, undefined)).toBeNull();
    expect(encodeLeaseModes([], false)).toBeNull();
    expect(() => encodeLeaseModes(undefined, 'yes')).toThrow(/switch_modes_pending/);
    expect(decodeSwitchModes('')).toEqual([]);
    const armed = { switchModes: 'restart', createdAt: ago(60_000) };
    expect(scopeSwitchModes('codex', [armed, { switchModes: '', createdAt: ago(60_000) }])).toEqual(['restart']);
    expect(scopeSwitchModes('codex', [armed, { switchModes: '', createdAt: ago(SWITCH_MODES_ARMING_MS + 1_000) }])).toEqual([]);
    expect(scopeSwitchModes('codex', [{ switchModes: '', createdAt: ago(1_000) }])).toEqual([]);
    // A pending lease without a creation time is past its window.
    expect(scopeSwitchModes('codex', [armed, { switchModes: '' }])).toEqual([]);
    // An older wrapper's lease (NULL) still blocks its scope.
    expect(scopeSwitchModes('codex', [armed, { switchModes: null, createdAt: ago(1_000) }])).toEqual([]);
  });

  it('restates a lease\'s modes without an acquire: no last-selection bump, same account and generation', async () => {
    const h = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await h.session(A, ['restart']);
    await acquireOwnedProvider(h.owner, 1, 'codex', SCOPE, B, 90, undefined, 'connection', { switchModesPending: true });
    h.attach(B);
    expect(h.lease(B).switchModes).toBe('');
    const service = new AccountSwitchService(h.handle, testKeyring());
    // The pending sibling does not block the scope while it arms.
    expect(await service.liveForSession(1, 'codex', A)).toBe(true);
    const before = h.lease(B);
    const selected = h.owner.state.snapshot().table('providerAccounts').get(before.accountId)!.lastSelectedAt;
    const answer = await service.restateModes({ hostId: 1, engine: 'codex', sessionId: B, switchModes: ['live', 'restart'] });
    expect(answer).toMatchObject({ session_id: B, switch_modes: ['live', 'restart'], scope_switch_modes: ['restart'], withdrawn: false });
    expect(h.lease(B)).toMatchObject({ switchModes: 'live,restart', accountId: before.accountId, bindingGeneration: before.bindingGeneration, createdAt: before.createdAt, expiresAt: before.expiresAt });
    expect(h.owner.state.snapshot().table('providerAccounts').get(before.accountId)!.lastSelectedAt).toBe(selected);
    expect(await service.sessionBinding(1, 'codex', B)).toMatchObject({ modes_restate: true, adoption_report: true });
    await expect(service.restateModes({ hostId: 1, engine: 'codex', sessionId: 'z'.repeat(32), switchModes: ['restart'] })).rejects.toMatchObject({ status: 404 });
    await expect(service.restateModes({ hostId: 2, engine: 'codex', sessionId: B, switchModes: ['restart'] })).rejects.toMatchObject({ status: 404 });
    await expect(service.restateModes({ hostId: 1, engine: 'codex', sessionId: B, switchModes: ['hot'] })).rejects.toThrow(/switch_modes/);
  });

  it('withdraws a pending Codex switch once a restatement leaves the scope without a common mode', async () => {
    const h = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await h.session(A, ['restart']);
    await h.session(B, ['restart']);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const target = h.lease(A).accountId === 1 ? 2 : 1;
    await service.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target, reason: 'host' });
    expect(h.lease(A).desiredAccountId).toBe(target);
    const answer = await service.restateModes({ hostId: 1, engine: 'codex', sessionId: B, switchModes: [] });
    expect(answer).toMatchObject({ switch_modes: [], scope_switch_modes: [], withdrawn: true });
    expect(h.lease(B).switchModes).toBeNull();
    expect(h.lease(A)).toMatchObject({ desiredAccountId: null, desiredReason: null });
    expect(h.audits().find((a) => a.action === 'provider_account.switch_withdrawn')?.details).toMatchObject({ withdrawn: 'scope_cannot_switch', to_account_id: target, requested_reason: 'host' });
  });

  it('withdraws when an older wrapper joins, and when a pending sibling never armed in time (policy pass)', async () => {
    const h = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await h.session(A, ['restart']);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const target = h.lease(A).accountId === 1 ? 2 : 1;
    await service.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target, reason: 'admin' });
    // A pending sibling inside its window leaves the request standing.
    await acquireOwnedProvider(h.owner, 1, 'codex', SCOPE, B, 90, undefined, 'connection', { switchModesPending: true });
    h.attach(B);
    expect(await service.withdrawUnexecutable(1, 'codex', SCOPE)).toBe(false);
    await service.evaluate('codex');
    expect(h.lease(A).desiredAccountId).toBe(target);
    // Its window ran out without a statement: the scope cannot switch, the pass withdraws.
    await mutateOwnerState(h.owner, {
      kind: 'test.lease.age',
      payload: {},
      prepare(command) {
        stageUpdate(command, 'providerAccountSessions', B, { createdAt: ago(SWITCH_MODES_ARMING_MS + 1_000) } as never);
        return null;
      },
    });
    expect(await service.liveForSession(1, 'codex', A)).toBe(false);
    await service.evaluate('codex');
    expect(h.lease(A).desiredAccountId).toBeNull();
    // An older wrapper (no modes, nothing pending) joining a scope with a request blocks it the same way.
    const g = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await g.session(A, ['restart']);
    const other = new AccountSwitchService(g.handle, testKeyring());
    await other.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target: g.lease(A).accountId === 1 ? 2 : 1, reason: 'host' });
    await g.session(B);
    // A launch without modes may be a cxx 0.9.222 one that arms seconds later: the request stands for the window.
    expect(await other.withdrawUnexecutable(1, 'codex', SCOPE)).toBe(false);
    expect(g.lease(A).desiredAccountId).not.toBeNull();
    expect(await other.liveForSession(1, 'codex', A)).toBe(false);
    await mutateOwnerState(g.owner, {
      kind: 'test.lease.age',
      payload: {},
      prepare(command) {
        stageUpdate(command, 'providerAccountSessions', B, { createdAt: ago(SWITCH_MODES_ARMING_MS + 1_000) } as never);
        return null;
      },
    });
    expect(await other.withdrawUnexecutable(1, 'codex', SCOPE)).toBe(true);
    expect(g.lease(A).desiredAccountId).toBeNull();
  });

  it('keeps an operator switch when a cxx 0.9.222 launch joins without modes and arms them seconds later', async () => {
    const h = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await h.session(A, ['restart']);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const target = h.lease(A).accountId === 1 ? 2 : 1;
    await service.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target, reason: 'admin' });
    // The new launch acquires with no switch_modes and no pending flag (what 0.9.222 sends).
    await h.session(B);
    expect(await service.withdrawUnexecutable(1, 'codex', SCOPE)).toBe(false);
    await service.evaluate('codex');
    expect(h.lease(A).desiredAccountId).toBe(target);
    // Its supervisor runs and states restart: the switch is executable again and still pending.
    const answer = await service.restateModes({ hostId: 1, engine: 'codex', sessionId: B, switchModes: ['restart'] });
    expect(answer).toMatchObject({ scope_switch_modes: ['restart'], withdrawn: false });
    expect(h.lease(A).desiredAccountId).toBe(target);
    expect(h.audits().some((a) => a.action === 'provider_account.switch_withdrawn')).toBe(false);
  });

  it('keeps it too when the launch arms by a repeat acquire, as the cxx 0.9.222 wrapper does', async () => {
    const h = harness('codex', { [liveSwitchKey('codex')]: '1' });
    await h.session(A, ['restart']);
    const service = new AccountSwitchService(h.handle, testKeyring());
    const target = h.lease(A).accountId === 1 ? 2 : 1;
    await service.requestSwitch({ hostId: 1, engine: 'codex', scopeId: SCOPE, target, reason: 'admin' });
    await h.session(B);
    const created = h.lease(B).createdAt;
    expect(await service.withdrawUnexecutable(1, 'codex', SCOPE)).toBe(false);
    // restateModes() in the wrapper: the same session id and account, now with switch_modes.
    await acquireOwnedProvider(h.owner, 1, 'codex', SCOPE, B, 90, h.lease(B).accountId, 'connection', { switchModes: ['restart'] });
    expect(h.lease(B)).toMatchObject({ switchModes: 'restart', createdAt: created });
    expect(await service.withdrawUnexecutable(1, 'codex', SCOPE)).toBe(false);
    await service.evaluate('codex');
    expect(h.lease(A).desiredAccountId).toBe(target);
    expect(await service.liveForSession(1, 'codex', A)).toBe(true);
  });

  it('never withdraws for Claude, whose scopes always switch live', async () => {
    const h = harness('claude');
    await h.session(A);
    const service = new AccountSwitchService(h.handle, testKeyring());
    await service.requestSwitch({ hostId: 1, engine: 'claude', scopeId: SCOPE, target: 2, reason: 'host' });
    await service.restateModes({ hostId: 1, engine: 'claude', sessionId: A, switchModes: [] });
    expect(h.lease(A).desiredAccountId).toBe(2);
  });
});
