import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../../../src/db/schema.js';
import {
  OwnerStateSnapshot,
  OwnerStateStore,
  type PreparedOwnerState,
} from '../../../../src/control-plane/state/store.js';
import { CommandExecutor, ReceiptAlreadyExistsError, type CommandReceipt } from '../../../../src/control-plane/commands.js';
import { DeadlineQueue } from '../../../../src/control-plane/deadlines.js';
import { ConnectionPresence, bindOwnerPresence } from '../../../../src/control-plane/presence.js';
import type { OwnerRuntime } from '../../../../src/control-plane/state/runtime.js';
import type { PersistenceTransaction } from '../../../../src/control-plane/persistence.js';
import type { StateSeed } from '../../../../src/control-plane/state/catalog.js';
import { prepareOwnedPresentations } from '../../../../src/services/agent-messaging/owned-presentations.js';
import { peerBatchTimingEligible } from '../../../../src/services/agent-messaging/peer-batch.js';
import { SERVER_ADDRESS_ID } from '../../../../src/services/agent-messaging/groups.js';
import { targetTimingReceipt } from '../../../../src/services/agent-messaging/smart-queue.js';
import { claimOwnedDelivery, explicitClaimBlocker, type OwnedClaimOptions } from '../../../../src/services/agent-messaging/owned-claim.js';
import { newQueuedMessage } from '../../../../src/services/agent-messaging/views.js';
import { decrypt, encrypt } from '../../../../src/security/secret-box.js';
import { createBareDbFake } from '../../../helpers/db-fake.js';
import { testKeyring } from '../../../helpers/test-keyring.js';

const turn = vi.hoisted(() => ({ busy: false }));
vi.mock('../../../../src/control-plane/state/receiver-turn-proof.js', async (original) => ({
  ...(await original<typeof import('../../../../src/control-plane/state/receiver-turn-proof.js')>()),
  ownedClaudeTurnBusy: () => turn.busy,
}));

/** `receipts` stores command receipts like production (reserve, then record in one transaction). */
function fixture(engine: string, count = 2, receipts?: Map<string, CommandReceipt>) {
  const sessionId = randomUUID(),
    instance = randomUUID(),
    generation = randomUUID();
  const target = {
    id: randomUUID(),
    engine,
    hostId: 1,
    enabled: 1,
    currentSessionId: sessionId,
    bindingGeneration: 1,
    archivedAt: null,
    adapterCapabilities: {},
  } as schema.AgentBusAddress;
  const sender = { ...target, id: randomUUID(), currentSessionId: null } as schema.AgentBusAddress;
  const now = new Date().toISOString(),
    keyring = testKeyring();
  const messages = Array.from({ length: count }, (_, i) => i + 1).map((order) => ({
    ...newQueuedMessage({
      id: randomUUID(),
      conversationId: randomUUID(),
      sequence: 1,
      sender,
      target,
      senderSessionId: null,
      kind: 'message',
      deliveryTiming: 'immediate',
      content: 'immediate information',
      contentEnc: encrypt('immediate information', keyring),
      clientMessageId: randomUUID(),
      expiresAt: '2099-01-01T00:00:00Z',
      now,
    }),
    dispatchOrder: order,
  }));
  const seed = {
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    hosts: [{ id: 1, status: 'active', secure: 1, engines: engine }],
    agentBusAddresses: [sender, target],
    agentBusMessages: messages,
    agentSessions: [
      {
        id: sessionId,
        engine,
        hostId: 1,
        agentBusAddressId: target.id,
        bindingGeneration: 1,
        endedAt: null,
        receiver: { generation, delivery_timing_v1: true, heartbeat_at: now, probes: { peer: {} } },
      },
    ],
    agentNativeControls: [{ sessionId, instanceId: instance, bindingGeneration: 1, status: 'ready' }],
  } as unknown as StateSeed;
  const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed));
  const db = createBareDbFake(new Map<unknown, Record<string, unknown>[]>([[schema.agentBusMessages, messages]]));
  // Messages have a UUID key but MySQL's insertId is their numeric dispatch order.
  const insert = db.insert.bind(db);
  let dispatchOrder = count;
  vi.spyOn(db, 'insert').mockImplementation(table => {
    const builder = insert(table) as { values(input: Record<string, unknown> | Record<string, unknown>[]): Promise<unknown> };
    return table !== schema.agentBusMessages ? builder : {
      values: async (input: Record<string, unknown> | Record<string, unknown>[]) => {
        await builder.values(input);
        return [{ insertId: ++dispatchOrder }];
      },
    };
  });
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(error) {
      throw error;
    },
    notificationError(error) {
      throw error;
    },
    committed() {},
    persistence: receipts ? (() => {
      // Mirrors persistence.ts: internal commands store no receipt; a duplicate
      // reservation rolls the transaction back; staged rows commit with it.
      let staged: Map<string, CommandReceipt> | undefined;
      const key = (principal: string, id: string) => `${principal}\u0000${id}`;
      return {
        async receipt(principal: string, id: string) {
          return structuredClone(receipts.get(key(principal, id)));
        },
        async reserve(_tx: PersistenceTransaction, receipt: CommandReceipt) {
          if (receipt.replayClass === 'internal') return;
          if (receipts.has(key(receipt.principal, receipt.id))) throw new ReceiptAlreadyExistsError();
          staged!.set(key(receipt.principal, receipt.id), structuredClone(receipt));
        },
        async record(_tx: PersistenceTransaction, receipt: CommandReceipt) {
          if (receipt.replayClass !== 'internal') staged!.set(key(receipt.principal, receipt.id), structuredClone(receipt));
        },
        async transaction(run: (tx: PersistenceTransaction) => Promise<void>) {
          staged = new Map();
          try {
            await run(db as unknown as PersistenceTransaction);
            for (const [k, v] of staged) receipts.set(k, v);
          } finally { staged = undefined; }
        },
      };
    })() : {
      async receipt() {
        return undefined;
      },
      async record() {},
      async transaction(run) {
        await run(db as unknown as PersistenceTransaction);
      },
    },
  });
  const deadlines = new DeadlineQueue((error) => {
    throw error;
  });
  const runtime = {
    state,
    deadlines,
    assertOwner() {},
    execute: (command) => executor.execute(command),
  } as OwnerRuntime;
  const presence = new ConnectionPresence((error) => {
    throw error;
  });
  bindOwnerPresence(runtime, presence);
  presence.attach({
    connectionId: randomUUID(),
    hostId: 1,
    username: 'fixture',
    scope: { topic: 'session', session_id: sessionId, binding_generation: 1, native_instance_id: instance },
  });
  const receiver = presence.attach({
    connectionId: randomUUID(),
    hostId: 1,
    username: 'fixture',
    scope: {
      topic: 'receiver',
      session_id: sessionId,
      binding_generation: 1,
      receiver_generation: generation,
    },
  });
  const options = {
    targetAddressIds: [target.id],
    leaseOwner: `session:${sessionId}`,
    claimId: randomUUID(),
    relayGeneration: null,
    skipReceiveCapable: false,
    receiverGeneration: generation,
    informationalOnly: true,
    immediateOnly: true,
    deliveryTimingEnabled: true,
    smartQueue: false,
    peerBatch: false,
  };
  const claim = (claimId = randomUUID(), overrides: Partial<OwnedClaimOptions> = {}) =>
    claimOwnedDelivery(db as never, runtime, keyring, { ...options, ...overrides, claimId });
  return {
    sessionId,
    state,
    runtime,
    db,
    keyring,
    messages: [...messages],
    options,
    claim,
    receiver,
    close: async () => {
      await executor.drain();
      deadlines.close();
    },
  };
}

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s explicit work acceptance', (engine) => {
  function prepare(f: ReturnType<typeof fixture>, overrides: Record<string, unknown> = {}) {
    const draft = f.state.begin();
    for (const row of draft.table('agentBusMessages').all()) draft.upsert('agentBusMessages', {
      ...row, kind: 'request', workKind: 'request', deliveryTiming: 'after_turn', ...overrides,
    });
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
  }
  it('leases the exact request during a native turn and replays the same claim', async () => {
    const f = fixture(engine, 1);
    prepare(f);
    turn.busy = true;
    try {
      const claimId = randomUUID();
      const options = { explicitMessageId: f.messages[0]!.id, immediateOnly: false, informationalOnly: false };
      const delivery = await f.claim(claimId, options);
      expect(delivery?.message_id).toBe(options.explicitMessageId);
      expect(delivery?.claim_id).toBe(claimId);
      expect(await f.claim(claimId, options)).toEqual(delivery);
      expect(f.state.snapshot().messages.get(options.explicitMessageId)?.attempts).toBe(1);
    } finally { turn.busy = false; await f.close(); }
  });
  it('preserves FIFO and does not accept a second request while work is held', async () => {
    const f = fixture(engine);
    prepare(f);
    try {
      const options = { immediateOnly: false, informationalOnly: false };
      expect(await f.claim(randomUUID(), { ...options, explicitMessageId: f.messages[1]!.id })).toBeNull();
      expect(await f.claim(randomUUID(), { ...options, explicitMessageId: f.messages[0]!.id })).not.toBeNull();
      expect(await f.claim(randomUUID(), { ...options, explicitMessageId: f.messages[1]!.id })).toBeNull();
    } finally { await f.close(); }
  });
  it('keeps smart-queue informational ownership exclusive during explicit acceptance', async () => {
    const f = fixture(engine);
    prepare(f);
    const draft = f.state.begin();
    draft.upsert('agentBusMessages', { ...draft.table('agentBusMessages').get(f.messages[0]!.id)!,
      kind: 'message', workKind: null, status: 'accepted' });
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
    try {
      expect(await f.claim(randomUUID(), { explicitMessageId: f.messages[1]!.id,
        immediateOnly: false, informationalOnly: false, smartQueue: true })).toBeNull();
    } finally { await f.close(); }
  });
  it('rolls back explicit adoption when receiver proof disappears during preparation', async () => {
    const f = fixture(engine, 1);
    prepare(f);
    const select = f.db.select.bind(f.db);
    vi.spyOn(f.db, 'select').mockImplementation(fields => {
      const result = select(fields);
      f.receiver.detach();
      return result;
    });
    try {
      await expect(f.claim(randomUUID(), { explicitMessageId: f.messages[0]!.id,
        immediateOnly: false, informationalOnly: false })).rejects.toThrow();
      expect(f.state.snapshot().messages.get(f.messages[0]!.id)?.status).toBe('queued');
    } finally { await f.close(); }
  });
  it.each([
    { kind: 'schedule', workKind: 'schedule' },
    { kind: 'message', workKind: null },
    { cancelRequestedAt: new Date().toISOString() },
    { expiresAt: '2000-01-01T00:00:00Z' },
    { targetAddressId: randomUUID() },
  ])('refuses ineligible target %j', async changes => {
    const f = fixture(engine, 1);
    prepare(f, changes);
    try {
      expect(await f.claim(randomUUID(), { explicitMessageId: f.messages[0]!.id,
        immediateOnly: false, informationalOnly: false })).toBeNull();
    } finally { await f.close(); }
  });
  it('requires the exact receiver generation', async () => {
    const f = fixture(engine, 1);
    prepare(f);
    try {
      await expect(f.claim(randomUUID(), { explicitMessageId: f.messages[0]!.id,
        receiverGeneration: randomUUID(), immediateOnly: false, informationalOnly: false }))
        .rejects.toMatchObject({ code: 'receiver_generation_changed' });
    } finally { await f.close(); }
  });
  it.each([{ kind: 'schedule', workKind: 'schedule' }, { cancelRequestedAt: new Date().toISOString() }])(
    'rechecks explicit eligibility when replaying a leased claim %j', async changes => {
      const f = fixture(engine, 1);
      prepare(f);
      try {
        const claimId = randomUUID();
        const options = { explicitMessageId: f.messages[0]!.id, immediateOnly: false, informationalOnly: false };
        expect(await f.claim(claimId, options)).not.toBeNull();
        const draft = f.state.begin();
        draft.upsert('agentBusMessages', { ...draft.table('agentBusMessages').get(options.explicitMessageId)!, ...changes });
        f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
        await expect(f.claim(claimId, options)).rejects.toMatchObject({ code: 'agent_messaging_lease_lost' });
      } finally { await f.close(); }
    },
  );
});

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s explicit acceptance blocker (feedback c7efe03e)', (engine) => {
  const explicit = { immediateOnly: false, informationalOnly: false };
  function upsert(f: ReturnType<typeof fixture>, table: 'agentBusMessages' | 'agentFreshStartGrants' | 'agentRebootHandoffs', rows: Record<string, unknown>[]) {
    const draft = f.state.begin();
    for (const row of rows) draft.upsert(table, row as never);
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
  }
  function work(f: ReturnType<typeof fixture>, changes: Record<string, unknown>[] = []) {
    upsert(f, 'agentBusMessages', f.state.snapshot().messages.all().map((row, i) => ({
      ...row, kind: 'request', workKind: 'request', deliveryTiming: 'after_turn', ...changes[i],
    })));
  }
  /** The claim finds nothing, and the blocker names why from the state it left behind. */
  async function blocked(f: ReturnType<typeof fixture>, target: string, overrides: Partial<OwnedClaimOptions> = {}, claimId = randomUUID()) {
    const options = { ...f.options, ...explicit, ...overrides, explicitMessageId: target, claimId };
    expect(await claimOwnedDelivery(f.db as never, f.runtime, f.keyring, options)).toBeNull();
    return explicitClaimBlocker(f.state.snapshot(), options);
  }

  it('names a held informational delivery of this session and its release step', async () => {
    const f = fixture(engine);
    work(f, [{ kind: 'digest', workKind: null, status: 'leased', leaseOwner: f.options.leaseOwner }]);
    try {
      expect(await blocked(f, f.messages[1]!.id, { smartQueue: true })).toEqual({ code: 'held_delivery', blocking: {
        message_id: f.messages[0]!.id, kind: 'digest', work: false, status: 'leased',
        delivery_class: 'information', held_by_this_session: true } });
    } finally { await f.close(); }
  });
  it('names accepted work in progress before held information', async () => {
    const f = fixture(engine, 3);
    work(f, [
      { kind: 'message', workKind: null, status: 'leased', leaseOwner: f.options.leaseOwner },
      { status: 'accepted', leaseOwner: f.options.leaseOwner },
    ]);
    try {
      expect(await blocked(f, f.messages[2]!.id, { smartQueue: true })).toMatchObject({ code: 'held_delivery',
        blocking: { message_id: f.messages[1]!.id, work: true, status: 'accepted', held_by_this_session: true } });
    } finally { await f.close(); }
  });
  it('names earlier queued work (FIFO) and, without smart queue, an earlier plain delivery', async () => {
    const f = fixture(engine);
    work(f);
    try {
      expect(await blocked(f, f.messages[1]!.id, { smartQueue: true })).toMatchObject({ code: 'earlier_work',
        blocking: { message_id: f.messages[0]!.id, work: true, status: 'queued', held_by_this_session: false } });
      upsert(f, 'agentBusMessages', [{ ...f.state.snapshot().messages.get(f.messages[0]!.id)!, kind: 'message', workKind: null }]);
      expect(await blocked(f, f.messages[1]!.id, { smartQueue: false })).toMatchObject({ code: 'earlier_delivery',
        blocking: { message_id: f.messages[0]!.id, work: false } });
      // Smart queue lets work pass queued information, so nothing blocks it there.
      expect(await f.claim(randomUUID(), { ...explicit, smartQueue: true, explicitMessageId: f.messages[1]!.id })).not.toBeNull();
    } finally { await f.close(); }
  });
  it('reports an already accepted claim instead of a retryable miss', async () => {
    const f = fixture(engine, 1);
    work(f);
    try {
      const claimId = randomUUID(), target = f.messages[0]!.id;
      expect(await f.claim(claimId, { ...explicit, explicitMessageId: target })).not.toBeNull();
      upsert(f, 'agentBusMessages', [{ ...f.state.snapshot().messages.get(target)!, status: 'accepted' }]);
      expect(await blocked(f, target, {}, claimId)).toMatchObject({ code: 'already_accepted',
        blocking: { message_id: target, work: true, status: 'accepted', held_by_this_session: true } });
    } finally { await f.close(); }
  });
  it.each([
    ['not_found', { targetAddressId: randomUUID() }, { code: 'not_found' }],
    ['not_queued', { status: 'completed' }, { code: 'not_queued', status: 'completed', held_by_this_session: false }],
    ['expired', { expiresAt: '2000-01-01T00:00:00Z' }, { code: 'expired' }],
    ['canceled', { cancelRequestedAt: new Date().toISOString() }, { code: 'canceled' }],
    ['ineligible_kind', { kind: 'schedule', workKind: 'schedule' }, { code: 'ineligible_kind', kind: 'schedule' }],
    ['retry_backoff', { nextAttemptAt: '2099-01-01T00:00:00.000Z', deliverySessionId: 'SESSION' },
      { code: 'retry_backoff', until: '2099-01-01T00:00:00.000Z' }],
    ['quota_wait', { nextAttemptAt: '2099-01-01T00:00:00.000Z', deliverySessionId: 'SESSION',
      quotaEmulationWait: { account_id: 1, native_session_id: null, reset_at: '2099-01-01T00:00:00.000Z' } },
      { code: 'quota_wait', until: '2099-01-01T00:00:00.000Z' }],
    ['delivery_timing_unsupported', { deliveryTiming: 'immediate' }, { code: 'delivery_timing_unsupported' }],
    ['adapter_upgrade_required', { executionContractVersion: 2 }, { code: 'adapter_upgrade_required' }],
  ] as const)('names %s', async (_code, changes, expected) => {
    const f = fixture(engine, 1);
    work(f, [Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v === 'SESSION' ? f.sessionId : v]))]);
    try {
      expect(await blocked(f, f.messages[0]!.id, { deliveryTimingEnabled: false })).toEqual(expected);
    } finally { await f.close(); }
  });
  it('names an armed reboot handoff and a fresh start that waits for an idle agent', async () => {
    const f = fixture(engine, 1);
    work(f);
    const target = f.state.snapshot().messages.get(f.messages[0]!.id)!;
    try {
      upsert(f, 'agentFreshStartGrants', [{ messageId: target.id, targetAddressId: target.targetAddressId,
        bindingGeneration: 1, executionVersion: target.executionVersion, reason: 'test', approvedBy: 'operator',
        consumedClaimId: null, createdAt: new Date().toISOString(), consumedAt: null }]);
      expect(await blocked(f, target.id)).toEqual({ code: 'fresh_start_waiting_idle' });
      upsert(f, 'agentRebootHandoffs', [{ id: randomUUID(), hostId: 1, addressId: target.targetAddressId, status: 'armed' }]);
      expect(await blocked(f, target.id)).toEqual({ code: 'reboot_handoff_armed' });
    } finally { await f.close(); }
  });
  it('names nothing for a claimable target or an ordinary claim', async () => {
    const f = fixture(engine, 1);
    work(f);
    try {
      const options = { ...f.options, ...explicit };
      expect(explicitClaimBlocker(f.state.snapshot(), { ...options, explicitMessageId: f.messages[0]!.id })).toBeNull();
      expect(explicitClaimBlocker(f.state.snapshot(), options)).toBeNull();
    } finally { await f.close(); }
  });
});

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s claim identity after a refusal', (engine) => {
  const explicit = { immediateOnly: false, informationalOnly: false };
  function upsert(f: ReturnType<typeof fixture>, table: 'agentBusMessages' | 'agentBusAddresses', rows: Record<string, unknown>[]) {
    const draft = f.state.begin();
    for (const row of rows) draft.upsert(table, row as never);
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
  }
  /** One request that passes the candidate filter but the claim step skips until the adapter upgrades. */
  function upgradeBlocked(f: ReturnType<typeof fixture>) {
    upsert(f, 'agentBusMessages', f.state.snapshot().messages.all().map(row => ({
      ...row, kind: 'request', workKind: 'request', deliveryTiming: 'after_turn', executionContractVersion: 2 })));
    return f.state.snapshot().messages.all()[0]!;
  }
  function upgradeAdapter(f: ReturnType<typeof fixture>, target: string) {
    upsert(f, 'agentBusAddresses', [{ ...f.state.snapshot().addresses.get(target)!,
      adapterCapabilities: { execution_contract_version: 2 } }]);
  }

  it('re-evaluates the same explicit claim_id once a post-filter blocker clears', async () => {
    const receipts = new Map<string, CommandReceipt>();
    const f = fixture(engine, 1, receipts);
    const message = upgradeBlocked(f);
    try {
      const claimId = randomUUID(), options = { ...explicit, explicitMessageId: message.id };
      expect(await f.claim(claimId, options)).toBeNull();
      // The refusal's bookkeeping still commits, but no final result for this claim_id.
      expect(f.state.snapshot().messages.get(message.id)?.lastErrorCode).toBe('adapter_upgrade_required');
      expect(explicitClaimBlocker(f.state.snapshot(), { ...f.options, ...options, claimId })).toEqual({ code: 'adapter_upgrade_required' });
      expect([...receipts.values()].filter(r => r.id === claimId)).toEqual([]);
      // A repeated refusal with nothing new to record commits nothing (the route polls every 400 ms).
      const revision = f.state.revision();
      expect(await f.claim(claimId, options)).toBeNull();
      expect(f.state.revision()).toEqual(revision);
      upgradeAdapter(f, message.targetAddressId);
      const delivery = await f.claim(claimId, options);
      expect(delivery).toMatchObject({ message_id: message.id, claim_id: claimId });
      // A retry after a lost answer replays the same lease; it never claims twice.
      expect(await f.claim(claimId, options)).toEqual(delivery);
      expect(f.state.snapshot().messages.get(message.id)).toMatchObject({ status: 'leased', claimId, attempts: 1 });
      expect([...receipts.values()].filter(r => r.id === claimId)).toHaveLength(1);
    } finally { await f.close(); }
  });
  it('replays a successful explicit claim from its receipt after the lease is gone', async () => {
    const receipts = new Map<string, CommandReceipt>();
    const f = fixture(engine, 1, receipts);
    upsert(f, 'agentBusMessages', f.state.snapshot().messages.all().map(row => ({
      ...row, kind: 'request', workKind: 'request', deliveryTiming: 'after_turn' })));
    const message = f.state.snapshot().messages.all()[0]!;
    try {
      const claimId = randomUUID(), options = { ...explicit, explicitMessageId: message.id };
      expect(await f.claim(claimId, options)).toMatchObject({ message_id: message.id, claim_id: claimId });
      // The lease returned to the queue: the old claim_id must not lease it again.
      upsert(f, 'agentBusMessages', [{ ...f.state.snapshot().messages.get(message.id)!, status: 'queued',
        leaseOwner: null, claimId: null, ownerInstanceId: null }]);
      expect(await f.claim(claimId, options)).toBeNull();
      expect(f.state.snapshot().messages.get(message.id)).toMatchObject({ status: 'queued', attempts: 1 });
    } finally { await f.close(); }
  });
  it('lets a receiver claim_id that skipped a candidate claim later in the same long poll', async () => {
    const receipts = new Map<string, CommandReceipt>();
    const f = fixture(engine, 1, receipts);
    const message = upgradeBlocked(f);
    try {
      const claimId = randomUUID();
      expect(await f.claim(claimId, explicit)).toBeNull();
      expect(f.state.snapshot().messages.get(message.id)?.lastErrorCode).toBe('adapter_upgrade_required');
      upgradeAdapter(f, message.targetAddressId);
      expect(await f.claim(claimId, explicit)).toMatchObject({ message_id: message.id, claim_id: claimId });
      expect(f.state.snapshot().messages.get(message.id)).toMatchObject({ status: 'leased', claimId, attempts: 1 });
    } finally { await f.close(); }
  });
});

it.each([59_999, 60_000, 60_001])('uses the exact stale threshold at %i milliseconds', age => {
  const now = Date.parse('2026-11-02T13:00:00Z');
  expect(peerBatchTimingEligible({ kind: 'message', deliveryTiming: 'immediate', relatedWorkId: null,
    createdAt: new Date(now - age).toISOString() }, true, now)).toBe(age >= 60_000);
});

it.each([
  { capable: true, sameSession: true },
  { capable: false, sameSession: true },
  { capable: true, sameSession: false },
])('requires the specific cap and target session for immediate claim notices (%j)', async ({ capable, sameSession }) => {
  const f = fixture('claude', 1);
  try {
    const draft = f.state.begin();
    const session = draft.table('agentSessions').get(f.sessionId)!;
    const notice = {
      ...draft.table('agentBusMessages').get(f.messages[0]!.id)!,
      kind: 'presence_notice' as const, deliveryClass: 'coordination' as const,
      targetSessionId: sameSession ? f.sessionId : randomUUID(),
      targetBindingGeneration: 1, createdAt: '2025-01-01T00:00:00.000Z',
    };
    draft.upsert('agentSessions', {
      ...session, receiver: { ...session.receiver as object, immediate_claim_notice_v1: capable },
    });
    draft.upsert('agentBusMessages', notice);
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
    expect(peerBatchTimingEligible(notice, true)).toBe(false);
    const result = await f.claim();
    if (capable && sameSession) {
      expect(result).toMatchObject({ message_id: notice.id, kind: 'presence_notice', delivery_timing: 'immediate' });
    } else {
      expect(result).toBeNull();
    }
  } finally { await f.close(); }
});

it('lets a Claude turn the owner still sees as busy take immediate information through an ordinary claim', async () => {
  const f = fixture('claude', 1);
  turn.busy = true;
  try {
    // The receiver's local gate is open, so it does not ask immediate-only.
    const delivery = await f.claim(randomUUID(), { immediateOnly: false, informationalOnly: false });
    expect(delivery?.message_id).toBe(f.messages[0]!.id);
    const draft = f.state.begin();
    draft.upsert('agentBusMessages', { ...f.state.snapshot().messages.get(f.messages[0]!.id)!, status: 'completed' });
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
  } finally {
    turn.busy = false;
    await f.close();
  }
});

// Kimi never asks: it has no insertion during a turn (docs/engine-parity.md).
describe.each(['codex', 'claude', 'grok'])('%s later coordination of a busy turn (feedback 0cf753ef)', (engine) => {
  type Row = schema.AgentBusMessage;
  /** `patches[i]` goes to the i-th message; the receiver takes spaced coordination unless told otherwise. */
  function setup(patches: Partial<Row>[], capable = true) {
    const f = fixture(engine, patches.length);
    const upsert = (table: 'agentBusMessages' | 'agentSessions', rows: object[]) => {
      const draft = f.state.begin();
      for (const row of rows) draft.upsert(table, row as never);
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
    };
    const session = () => f.state.snapshot().sessions.get(f.sessionId)!;
    upsert('agentBusMessages', f.messages.map((m, i) => ({ ...f.state.snapshot().messages.get(m.id)!, ...patches[i] })));
    upsert('agentSessions', [{ ...session(), receiver: { ...session().receiver as object, queue_delivery_v1: true, peer_batch_v1: true,
      ...(capable ? { immediate_coordination_v1: true } : {}) } }]);
    const change = (id: string, patch: Partial<Row>) => upsert('agentBusMessages', [{ ...f.state.snapshot().messages.get(id)!, ...patch }]);
    /** The newest activity report: a turn that runs since `since`, or none. */
    const turnSince = (since: string | null) => upsert('agentSessions', [{ ...session(), activity: {
      sequence: 1, expires_at: '2099-01-01T00:00:00Z', state: since ? 'working' : 'idle', ...(since ? { turn_started_at: since } : {}) } }]);
    const later = (overrides: Partial<OwnedClaimOptions> = {}) =>
      f.claim(randomUUID(), { smartQueue: true, peerBatch: true, coordinationOnly: true, ...overrides });
    const receipt = (id: string) => {
      const snapshot = f.state.snapshot(), message = snapshot.messages.get(id)!;
      const r = targetTimingReceipt(snapshot, snapshot.addresses.get(message.targetAddressId), 'immediate', { runtime: f.runtime, message });
      return [r.effective_delivery_timing, r.timing_fallback_reason];
    };
    return { ...f, ids: f.messages.map((m) => m.id), change, turnSince, later, receipt };
  }
  const coordination = { deliveryClass: 'coordination' } as const;

  it('offers one waiting stop order past ordinary information, and only once the earlier insertion is finished', async () => {
    const f = setup([{}, {}, coordination]);
    try {
      expect((await f.claim(randomUUID(), { smartQueue: true }))?.message_id).toBe(f.ids[2]);
      f.change(f.ids[2]!, { status: 'accepted', deliveryClass: 'information' });
      f.change(f.ids[1]!, coordination);
      expect(await f.later()).toBeNull();
      f.change(f.ids[2]!, { status: 'completed' });
      const delivery = await f.later();
      expect(delivery).toMatchObject({ message_id: f.ids[1], delivery_class: 'coordination', delivery_timing: 'immediate' });
      expect(delivery?.busy_turn_hint).toContain('at most once a minute');
      expect(delivery!.busy_turn_hint!.length).toBeLessThan(200);
      f.change(f.ids[1]!, { status: 'completed' });
      // The older information stays where it was; this lane never carries it.
      expect(await f.later()).toBeNull();
      expect(f.state.snapshot().messages.get(f.ids[0]!)?.status).toBe('queued');
    } finally { await f.close(); }
  });

  it('brings several waiting messages as one batch in order, beside the backlog that began the turn', async () => {
    const f = setup([
      { kind: 'digest', deliveryTiming: 'after_turn', status: 'accepted' },
      coordination, {}, { ...coordination, relatedWorkId: randomUUID() }, { ...coordination, kind: 'reply' },
    ]);
    try {
      const delivery = await f.later();
      expect(delivery).toMatchObject({ kind: 'digest', delivery_class: 'coordination', delivery_timing: 'immediate' });
      const body = JSON.parse(delivery!.content) as { presentation: string; entries: Array<{ message_id: string; content: string }> };
      expect(body.presentation).toBe('peer_batch_v1');
      expect(body.entries.map((entry) => entry.message_id)).toEqual([f.ids[1], f.ids[4]]);
      expect(body.entries[0]!.content).toBe('immediate information');
      const status = (i: number) => f.state.snapshot().messages.get(f.ids[i]!)?.status;
      expect([status(1), status(2), status(3), status(4)]).toEqual(['batched', 'queued', 'queued', 'batched']);
      // One unfinished insertion at a time, the batch included.
      f.change(f.ids[2]!, coordination);
      expect(await f.later()).toBeNull();
    } finally { await f.close(); }
  });

  it('never bundles for a receiver that does not know such a batch', async () => {
    const f = setup([coordination, coordination], false);
    try {
      expect((await f.later())?.message_id).toBe(f.ids[0]);
      expect(f.state.snapshot().messages.all().some((row) => row.kind === 'digest')).toBe(false);
    } finally { await f.close(); }
  });

  it('does not promise the sender an insertion that the running turn no longer has', async () => {
    const f = setup([{}, {}, coordination], false);
    const started = new Date(Date.now() - 600_000).toISOString();
    try {
      f.turnSince(started);
      f.change(f.ids[1]!, { status: 'completed' });
      f.change(f.ids[2]!, { status: 'completed' });
      expect(f.receipt(f.ids[0]!)).toEqual(['immediate', null]);
      expect(await f.claim(randomUUID(), { smartQueue: true })).not.toBeNull();
      f.change(f.ids[0]!, { status: 'completed' });
      const spent = ['after_turn', 'immediate_slot_used'];
      f.change(f.ids[1]!, { status: 'queued' });
      f.change(f.ids[2]!, { status: 'queued' });
      expect(f.receipt(f.ids[1]!)).toEqual(spent);
      expect(f.receipt(f.ids[2]!)).toEqual(spent);
      // An idle session, or the next turn, has it again.
      f.change(f.ids[1]!, { status: 'completed' });
      f.turnSince(null);
      expect(f.receipt(f.ids[2]!)).toEqual(['immediate', null]);
      f.turnSince(new Date().toISOString());
      expect(f.receipt(f.ids[2]!)).toEqual(['immediate', null]);
    } finally { await f.close(); }
  });

  it('counts the message that began the turn, and one that waits ahead', async () => {
    const f = setup([{}, coordination, coordination], false);
    try {
      f.turnSince(null);
      f.change(f.ids[1]!, { status: 'completed' });
      f.change(f.ids[2]!, { status: 'completed' });
      expect(await f.claim(randomUUID(), { smartQueue: true, immediateOnly: false })).not.toBeNull();
      f.change(f.ids[0]!, { status: 'completed' });
      f.turnSince(new Date(Date.now() + 2_000).toISOString());
      expect(f.receipt(f.ids[1]!)).toEqual(['after_turn', 'immediate_slot_used']);
    } finally { await f.close(); }
    const g = setup([{}, coordination], false);
    try {
      g.turnSince(new Date(Date.now() - 600_000).toISOString());
      expect(g.receipt(g.ids[0]!)).toEqual(['after_turn', 'immediate_slot_used']);
      // Coordination goes ahead of information, so nothing is before it.
      expect(g.receipt(g.ids[1]!)).toEqual(['immediate', null]);
    } finally { await g.close(); }
  });

  it('keeps its word for coordination where the receiver takes it later in the turn', async () => {
    const f = setup([{}, {}, coordination]);
    try {
      f.turnSince(new Date(Date.now() - 600_000).toISOString());
      expect(await f.claim(randomUUID(), { smartQueue: true })).not.toBeNull();
      expect(f.receipt(f.ids[1]!)).toEqual(['after_turn', 'immediate_slot_used']);
      expect(f.receipt(f.ids[2]!)).toEqual(['immediate', null]);
    } finally { await f.close(); }
  });
});

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s owned immediate admission', (engine) => {
  it('says on an immediate delivery that later immediate mail stays queued and how to read it (feedback 7ca4c81e)', async () => {
    const f = fixture(engine);
    try {
      const delivery = await f.claim();
      expect(delivery?.busy_turn_hint).toContain('stay queued');
      expect(delivery?.busy_turn_hint).toContain('agent_wait');
      expect(delivery!.busy_turn_hint!.length).toBeLessThan(200);
      // The one-insertion limit itself stays: the next immediate message is not offered.
      expect(await f.claim()).toBeNull();
    } finally { await f.close(); }
    const g = fixture(engine, 1);
    try {
      const draft = g.state.begin();
      draft.upsert('agentBusMessages', { ...g.state.snapshot().messages.get(g.messages[0]!.id)!, deliveryTiming: 'after_turn' });
      g.state.publish(draft.seal({ ...g.state.revision(), sequence: g.state.revision().sequence + 1n }));
      const ordinary = await g.claim(randomUUID(), { immediateOnly: false, informationalOnly: false });
      expect(ordinary?.message_id).toBe(g.messages[0]!.id);
      expect(ordinary).not.toHaveProperty('busy_turn_hint');
    } finally { await g.close(); }
  });

  it('batches legacy after-turn information without delivery-timing negotiation', async () => {
    const f = fixture(engine);
    try {
      const draft = f.state.begin();
      for (const row of draft.table('agentBusMessages').all()) draft.upsert('agentBusMessages', {
        ...row, createdAt: '2026-01-01T00:00:00Z', deliveryTiming: 'after_turn',
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      const delivery = await f.claim(randomUUID(), {
        immediateOnly: false, smartQueue: true, peerBatch: true, deliveryTimingEnabled: undefined,
      });
      expect(delivery?.kind).toBe('digest');
      expect(f.state.snapshot().messages.all().filter(row => row.kind === 'digest')).toHaveLength(1);
    } finally { await f.close(); }
  });

  it('does not batch old immediate originals without peer-batch negotiation', async () => {
    const f = fixture(engine);
    try {
      const draft = f.state.begin();
      for (const row of draft.table('agentBusMessages').all()) draft.upsert('agentBusMessages', {
        ...row, createdAt: '2026-01-01T00:00:00Z',
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      await prepareOwnedPresentations(f.db as never, f.runtime, f.keyring,
        [f.messages[0]!.targetAddressId], { smart: true, peer: false, relay: false, includeStaleImmediate: true });
      expect(f.state.snapshot().messages.all().filter(row => row.kind === 'digest')).toHaveLength(0);
    } finally { await f.close(); }
  });
  it.each([
    ['fresh information', { createdAt: new Date().toISOString() }, true],
    ['missing timing capability', {}, false],
    ['causal work progress', { relatedWorkId: randomUUID() }, true],
    ['work requests', { kind: 'request', workKind: 'request' }, true],
    ['structured results', { taskResultStatus: 'succeeded' }, true],
    ['attempted originals', { attempts: 1 }, true],
    ['accepted originals', { status: 'accepted' }, true],
  ] as const)('does not batch %s', async (_name, changes, includeStaleImmediate) => {
    const f = fixture(engine);
    try {
      const draft = f.state.begin();
      for (const row of draft.table('agentBusMessages').all()) draft.upsert('agentBusMessages', {
        ...row, createdAt: '2026-01-01T00:00:00Z', ...changes,
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      await prepareOwnedPresentations(f.db as never, f.runtime, f.keyring,
        [f.messages[0]!.targetAddressId], { smart: true, peer: true, relay: false, includeStaleImmediate });
      expect(f.state.snapshot().messages.all().filter(row => row.kind === 'digest')).toHaveLength(0);
      for (const original of f.messages) expect(f.state.snapshot().messages.get(original.id)).toMatchObject({
        status: 'queued', ...changes,
      });
      expect(f.state.snapshot().messages.all().every(row => !row.digestId)).toBe(true);
    } finally { await f.close(); }
  });

  it('batches stale presence notices losslessly with peer progress at an ordinary drain', async () => {
    const f = fixture(engine, 9);
    try {
      const draft = f.state.begin();
      for (const [i, row] of draft.table('agentBusMessages').all().entries()) draft.upsert('agentBusMessages', {
        ...row, createdAt: '2026-01-01T00:00:00Z', deliveryTiming: 'after_turn',
        ...(i % 2 === 0 ? { kind: 'presence_notice', senderAddressId: SERVER_ADDRESS_ID } : {}),
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      await prepareOwnedPresentations(f.db as never, f.runtime, f.keyring,
        [f.messages[0]!.targetAddressId], { smart: true, peer: true, relay: false, includeStaleImmediate: true });
      const roots = f.state.snapshot().messages.all().filter(row => row.kind === 'digest');
      expect(roots).toHaveLength(1);
      for (const original of f.messages) expect(f.state.snapshot().messages.get(original.id)).toMatchObject({
        status: 'batched', digestId: roots[0]!.id, attempts: 0, acceptedAt: null,
      });
      const root = f.db.inserts.find(row => row.table === schema.agentBusMessages)!.values as schema.AgentBusMessage;
      const body = JSON.parse(decrypt(root.contentEnc, f.keyring));
      expect(body.total).toBe(9);
      expect(body.entries.map((entry: { message_id: string }) => entry.message_id)).toEqual(f.messages.map(row => row.id));
      expect(body.entries.filter((entry: { kind: string }) => entry.kind === 'presence_notice')).toHaveLength(5);
      expect(body.entries.every((entry: { content: string }) => entry.content === 'immediate information')).toBe(true);
    } finally { await f.close(); }
  });

  it('keeps stale information individually actionable in the active immediate lane', async () => {
    const f = fixture(engine);
    try {
      const draft = f.state.begin();
      for (const row of draft.table('agentBusMessages').all()) draft.upsert('agentBusMessages', {
        ...row, createdAt: '2026-01-01T00:00:00Z',
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      expect(await f.claim(randomUUID(), { peerBatch: true, smartQueue: true })).toMatchObject({
        kind: 'message', delivery_timing: 'immediate',
      });
      expect(f.state.snapshot().messages.all().filter(row => row.kind === 'digest')).toHaveLength(0);
    } finally { await f.close(); }
  });

  it('presents nine stale immediate originals together at an ordinary drain boundary', async () => {
    const f = fixture(engine, 9);
    try {
      const draft = f.state.begin();
      for (const row of draft.table('agentBusMessages').all()) draft.upsert('agentBusMessages', {
        ...row, createdAt: '2026-01-01T00:00:00Z',
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      await prepareOwnedPresentations(f.db as never, f.runtime, f.keyring,
        [f.messages[0]!.targetAddressId], { smart: true, peer: true, relay: false, includeStaleImmediate: true });
      const rows = f.state.snapshot().messages.all();
      const roots = rows.filter(row => row.kind === 'digest');
      expect(roots).toHaveLength(1);
      expect(roots[0]).toMatchObject({ status: 'queued', deliveryTiming: 'after_turn' });
      for (const original of f.messages) expect(f.state.snapshot().messages.get(original.id)).toMatchObject({
        status: 'batched', digestId: roots[0]!.id, deliveryTiming: 'immediate', attempts: 0, acceptedAt: null,
      });
      const root = (f.db.inserts.find(row => row.table === schema.agentBusMessages)!.values as schema.AgentBusMessage);
      const body = JSON.parse(decrypt(root.contentEnc, f.keyring));
      expect(body.presentation).toBe('peer_batch_v1');
      expect(body.total).toBe(9);
      expect(body.entries.map((entry: { message_id: string }) => entry.message_id)).toEqual(f.messages.map(row => row.id));
      expect(body.entries.every((entry: { content: string; delivery_timing: string }) => entry.content === 'immediate information' && entry.delivery_timing === 'immediate')).toBe(true);
    } finally { await f.close(); }
  });
  it.each(['batch', 'server_notice'] as const)('does not prepare unsupported immediate %s rows or create empty SQL commands', async kind => {
    const f = fixture(engine);
    try {
      const draft = f.state.begin();
      for (const row of draft.table('agentBusMessages').all()) draft.upsert('agentBusMessages', {
        ...row, createdAt: '2026-01-01T00:00:00Z',
        ...(kind === 'server_notice' ? { senderAddressId: SERVER_ADDRESS_ID, kind: 'publication' } : {}),
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      const execute = vi.spyOn(f.runtime, 'execute').mockRejectedValue(new Error('Unexpected presentation command'));
      const select = vi.spyOn(f.db, 'select'), sql = vi.spyOn(f.db, 'execute');
      await expect(prepareOwnedPresentations(f.db as never, f.runtime, testKeyring(),
        [f.messages[0]!.targetAddressId], { smart: true, peer: true, relay: false })).resolves.toBeUndefined();
      expect(execute).not.toHaveBeenCalled(); expect(select).not.toHaveBeenCalled(); expect(sql).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });
  it('serializes two dispatchers into exactly one outstanding immediate message', async () => {
    const f = fixture(engine);
    try {
      const deliveries = await Promise.all([f.claim(), f.claim()]);
      expect(deliveries.filter(Boolean)).toHaveLength(1);
      expect(deliveries.find(Boolean)?.delivery_timing).toBe('immediate');
      expect(
        f.state
          .snapshot()
          .messages.all()
          .filter((row) => row.status === 'leased'),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
  it('returns empty subsequent claims entirely from owner RAM', async () => {
    const f = fixture(engine);
    try {
      await f.claim();
      const select = vi.spyOn(f.db, 'select'),
        execute = vi.spyOn(f.db, 'execute');
      for (let n = 0; n < 10; n++) expect(await f.claim()).toBeNull();
      expect(select).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
  it('refuses disclosure when the receiver connection disappears during the cold-body read', async () => {
    const f = fixture(engine);
    try {
      const select = f.db.select.bind(f.db);
      vi.spyOn(f.db, 'select').mockImplementation((fields) => {
        const result = select(fields);
        f.receiver.detach();
        return result;
      });
      await expect(f.claim()).rejects.toThrow();
      expect(
        f.state
          .snapshot()
          .messages.all()
          .every((row) => row.status === 'queued'),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });
});

describe.each(['codex', 'claude', 'grok', 'kimi'])('%s peer batch newer_queued signpost', (engine) => {
  it('marks entries whose conversation has newer queued messages outside the presentation', async () => {
    const f = fixture(engine, 10);
    try {
      const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
      const layout: Array<Record<string, unknown>> = [
        { conversationId: a, sequence: 1, kind: 'request', workKind: 'request' }, // older work: never "newer"
        { conversationId: a, sequence: 2 }, // member
        { conversationId: a, sequence: 3, kind: 'reply', taskResultStatus: 'succeeded' }, // newer, outside
        { conversationId: a, sequence: 4 }, // member
        { conversationId: a, sequence: 5, expiresAt: '2020-01-01T00:00:00Z' }, // expired: not counted
        { conversationId: a, sequence: 6, status: 'leased' }, // no longer queued: not counted
        { conversationId: a, sequence: 7, attempts: 1 }, // newer, outside
        { conversationId: b, sequence: 1 }, // member
        { conversationId: b, sequence: 2 }, // member
        { conversationId: c, sequence: 9, attempts: 1 }, // other conversation
      ];
      const draft = f.state.begin();
      for (const [i, row] of f.messages.entries()) draft.upsert('agentBusMessages', {
        ...draft.table('agentBusMessages').get(row.id)!, createdAt: '2026-01-01T00:00:00Z', deliveryTiming: 'after_turn',
        ...layout[i],
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      await prepareOwnedPresentations(f.db as never, f.runtime, f.keyring,
        [f.messages[0]!.targetAddressId], { smart: true, peer: true, relay: false, includeStaleImmediate: true });
      const root = f.db.inserts.find(row => row.table === schema.agentBusMessages)!.values as schema.AgentBusMessage;
      const body = JSON.parse(decrypt(root.contentEnc, f.keyring));
      expect(body.presentation).toBe('peer_batch_v1');
      expect(body.total).toBe(4);
      expect(body.entries.map((entry: { message_id: string; newer_queued: unknown }) => [entry.message_id, entry.newer_queued]))
        .toEqual([
          [f.messages[1]!.id, { count: 2, highest_sequence: 7 }],
          [f.messages[3]!.id, { count: 1, highest_sequence: 7 }],
          [f.messages[7]!.id, null],
          [f.messages[8]!.id, null],
        ]);
      for (const i of [0, 2, 6, 9]) {
        const row = f.state.snapshot().messages.get(f.messages[i]!.id)!;
        expect(row.status).toBe('queued');
        expect(row.digestId).toBeFalsy();
      }
    } finally { await f.close(); }
  });

  it('keeps newer_queued null when every later message joins the presentation', async () => {
    const f = fixture(engine, 3);
    try {
      const conversationId = randomUUID();
      const draft = f.state.begin();
      for (const [i, row] of f.messages.entries()) draft.upsert('agentBusMessages', {
        ...draft.table('agentBusMessages').get(row.id)!, createdAt: '2026-01-01T00:00:00Z', deliveryTiming: 'after_turn',
        conversationId, sequence: i + 1,
      });
      f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
      await prepareOwnedPresentations(f.db as never, f.runtime, f.keyring,
        [f.messages[0]!.targetAddressId], { smart: true, peer: true, relay: false, includeStaleImmediate: true });
      const root = f.db.inserts.find(row => row.table === schema.agentBusMessages)!.values as schema.AgentBusMessage;
      const body = JSON.parse(decrypt(root.contentEnc, f.keyring));
      expect(body.entries).toHaveLength(3);
      expect(body.entries.every((entry: { newer_queued: unknown }) => entry.newer_queued === null)).toBe(true);
    } finally { await f.close(); }
  });
});

describe('external REST poll receiver (feedback bc801c25)', () => {
  /** The bridge's virtual session: engine external, no native receiver, so no delivery_timing_v1. */
  function external() {
    const f = fixture('external', 2);
    const draft = f.state.begin();
    draft.upsert('agentSessions', { ...f.state.snapshot().sessions.get(f.sessionId)!, receiver: null });
    f.state.publish(draft.seal({ ...f.state.revision(), sequence: f.state.revision().sequence + 1n }));
    return f;
  }
  // The exact options ExternalBridge.claimOnce passes, minus pollReceiver.
  const poll: Partial<OwnedClaimOptions> = {
    receiverGeneration: undefined, informationalOnly: false, immediateOnly: false, deliveryTimingEnabled: true,
  };

  it('fetches queued immediate mail in FIFO order instead of failing every poll', async () => {
    const f = external();
    try {
      const first = await f.claim(randomUUID(), { ...poll, pollReceiver: true });
      expect(first?.message_id).toBe(f.messages[0]!.id);
    } finally { await f.close(); }
  });

  it('still refuses immediate mail to a claimer that is neither capable nor a poll', async () => {
    const f = external();
    try {
      await expect(f.claim(randomUUID(), poll)).rejects.toMatchObject({ code: 'delivery_timing_unsupported' });
    } finally { await f.close(); }
  });
});
