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
  encodeSwitchModes,
  liveSwitchEnginesFrom,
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

function harness(engine: 'claude' | 'codex' | 'grok' | 'kimi' = 'codex', settings: Record<string, string> = {}) {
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
  const seed = {
    hosts: [{ id: 1, fqdn: 'one.test' }],
    providerAccounts: [account(1), account(2)],
    authPayloads: [
      { id: 1, engine, accountId: 1, verificationState: 'verified' },
      { id: 2, engine, accountId: 2, verificationState: 'verified' },
    ],
    versions: Object.entries(settings).map(([name, version]) => ({ name, version, updatedAt: now })),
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

  it('keeps live switching off for every engine but Claude until the operator turns it on', () => {
    expect([...liveSwitchEnginesFrom(() => null)]).toEqual(['claude']);
    expect([...liveSwitchEnginesFrom((key) => (key === liveSwitchKey('grok') ? '1' : '0'))].sort()).toEqual(['claude', 'grok']);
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
    expect(await readLiveSwitch(h.handle, 'codex')).toBe(false);
    expect(await readLiveSwitch(h.handle, 'claude')).toBe(true);
    await expect(writeLiveSwitch(h.handle, 'claude', false)).rejects.toThrow(/Claude/);
    await expect(writeLiveSwitch(h.handle, 'codex', 'yes')).rejects.toThrow(/live_switch/);
    expect(await writeLiveSwitch(h.handle, 'codex', true, 'op@example.test')).toBe(true);
    expect(await readLiveSwitch(h.handle, 'codex')).toBe(true);
    expect(h.audits().map((a) => a.action)).toContain('account.live_switch.updated');
  });

  it('refuses a switch request with the setting off, and for a scope with a launch that cannot switch', async () => {
    const off = harness('codex');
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
