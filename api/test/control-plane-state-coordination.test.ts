import { resumeNativeFixture } from './helpers/native-resume.js';
import { mutateOwnerState } from '../src/control-plane/state/runtime.js';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../src/db/schema.js';
import type { Database } from '../src/db/client.js';
import { OWNED_TABLE_NAMES, type StateSeed } from '../src/control-plane/state/catalog.js';
import { stageScopeEvent } from '../src/control-plane/state/coordination.js';
import { stageSessionFinish } from '../src/control-plane/state/session-lifecycle.js';
import { CommandExecutor } from '../src/control-plane/commands.js';
import type { PersistenceTransaction } from '../src/control-plane/persistence.js';
import { DeadlineQueue } from '../src/control-plane/deadlines.js';
import { ConnectionPresence, bindOwnerPresence } from '../src/control-plane/presence.js';
import {
  OwnerStateStore,
  OwnerStateSnapshot,
  type PreparedOwnerState,
} from '../src/control-plane/state/store.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../src/control-plane/state/runtime.js';
import { AgentCoordination } from '../src/services/agent-coordination/index.js';
import { discoverOwnedAddresses } from '../src/services/agent-messaging/owned-discovery.js';
import type { AgentMessagingService } from '../src/services/agent-messaging.js';
import { decrypt } from '../src/security/secret-box.js';
import { createBareDbFake } from './helpers/db-fake.js';
import Fastify from 'fastify';
import { envelopePlugin } from '../src/http/plugins/envelope.js';
import { registerAgentMessagingRoutes } from '../src/routes/agent-messaging/index.js';
import type { RouteContext } from '../src/routes/index.js';
import { loadTestEnv, testKeyring } from './helpers/test-keyring.js';
import { sha256Hex } from '../src/security/hash.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
function setup(beforeCommit: () => Promise<void> = async () => {}, peerCount = 0) {
  const sessionId = randomUUID(),
    addressId = randomUUID(),
    instance = randomUUID(),
    now = new Date().toISOString(),
    key = 'owner-coordination-host',
    token = 'bridge-proof';
  const peerSeeds = Array.from({ length: peerCount }, (_, index) => ({
    id: randomUUID(),
    addressId: randomUUID(),
    instance: randomUUID(),
    token: `peer-proof-${index}`,
    name: `Peer ${index + 1}`,
  }));
  const seed = {
    hosts: [
      {
        id: 1,
        fqdn: 'owner.test',
        apiKey: key,
        apiKeyHash: null,
        status: 'active',
        secure: 1,
        engines: 'codex',
        internalRole: null,
        expiresAt: null,
      },
    ],
    versions: [
      { name: 'agent_messaging_enabled', version: '1', updatedAt: now },
      { name: 'agent_coordination_enabled', version: '1', updatedAt: now },
    ],
    agentSessions: [
      {
        id: sessionId,
        hostId: 1,
        agentBusAddressId: addressId,
        engine: 'codex',
        username: 'root',
        cwd: '/repo',
        workspace: null,
        launchName: 'Fixture',
        bindingGeneration: 1,
        bridgeTokenHash: sha256Hex(token),
        hostAuthFingerprint: sha256Hex(key),
        bridgeExpiresAt: '2099-01-01T00:00:00Z',
        heartbeatAt: now,
        endedAt: null,
        upstreamSessionId: null,
        adapterCapabilities: { scope_protocol_version: 1 },
      },
      ...peerSeeds.map((peer) => ({
        id: peer.id,
        hostId: 1,
        agentBusAddressId: peer.addressId,
        engine: 'codex',
        username: 'root',
        cwd: '/repo',
        workspace: null,
        launchName: peer.name,
        bindingGeneration: 1,
        bridgeTokenHash: sha256Hex(peer.token),
        hostAuthFingerprint: sha256Hex(key),
        bridgeExpiresAt: '2099-01-01T00:00:00Z',
        endedAt: null,
        upstreamSessionId: null,
        adapterCapabilities: { scope_protocol_version: 1 },
      })),
    ],
    agentBusAddresses: [
      ...peerSeeds.map((peer) => ({
        id: peer.addressId,
        address: `agent:${peer.addressId}`,
        hostId: 1,
        engine: 'codex',
        currentSessionId: peer.id,
        bindingGeneration: 1,
        enabled: 1,
        archivedAt: null,
        launchName: peer.name,
      })),
      {
        id: addressId,
        address: `agent:${addressId}`,
        hostId: 1,
        engine: 'codex',
        currentSessionId: sessionId,
        bindingGeneration: 1,
        enabled: 1,
        archivedAt: null,
        launchName: 'Fixture',
      },
    ],
  };
  const fake = createBareDbFake(
    new Map(
      Object.entries(seed).map(([name, rows]) => [
        (schema as unknown as Record<string, unknown>)[name],
        structuredClone(rows),
      ]),
    ),
  );
  // MySQL assigns agent_bus_messages.dispatch_order by auto-increment; the fake
  // would echo the UUID primary key, so CLAIM/1 notices need a numeric one here.
  const insert = fake.insert.bind(fake) as (table: unknown) => { values: (values: unknown) => Promise<unknown> };
  let dispatchOrder = 0;
  fake.insert = ((table: unknown) =>
    table !== schema.agentBusMessages
      ? insert(table)
      : {
          values: (values: Record<string, unknown>) => {
            const done = insert(table).values(values).then(() => [
              { insertId: ++dispatchOrder, affectedRows: 1 },
            ]);
            return Object.assign(done, { onDuplicateKeyUpdate: () => done });
          },
        }) as typeof fake.insert;
  const db = fake as unknown as Database,
    select = vi.spyOn(fake, 'select');
  const state = new OwnerStateStore(
    new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed as unknown as StateSeed),
  );
  const deadlines = new DeadlineQueue((error) => {
    throw error;
  });
  closers.push(() => deadlines.close());
  const executor = new CommandExecutor<OwnerStateSnapshot, PersistenceTransaction, PreparedOwnerState>({
    state,
    assertOwner() {},
    loseOwner(error) {
      throw error;
    },
    committed() {},
    notificationError(error) {
      throw error;
    },
    persistence: {
      async receipt() {
        return undefined;
      },
      async transaction(run) {
        await run(fake as unknown as PersistenceTransaction);
      },
      async record(_tx, receipt) { if (receipt.kind === 'coordination.claim.status') await beforeCommit(); },
    },
  });
  const owner: OwnerRuntime = {
    state,
    deadlines,
    assertOwner() {},
    execute: (command) => executor.execute(command),
  };
  bindOwnerRuntime(db, owner);
  const presence = new ConnectionPresence((error) => {
    throw error;
  });
  bindOwnerPresence(owner, presence);
  closers.push(() => presence.close());
  const attach = (native = instance) =>
    presence.attach({
      connectionId: randomUUID(),
      hostId: 1,
      username: 'root',
      scope: { topic: 'session', session_id: sessionId, binding_generation: 1, native_instance_id: native },
    });
  const live = attach();
  const peers = peerSeeds.map((peer) => {
    const attachPeer = () =>
      presence.attach({
        connectionId: randomUUID(),
        hostId: 1,
        username: 'root',
        scope: { topic: 'session', session_id: peer.id, binding_generation: 1, native_instance_id: peer.instance },
      });
    return { ...peer, attach: attachPeer, live: attachPeer() };
  });
  const service = new AgentCoordination(db, loadTestEnv(), testKeyring(), {} as AgentMessagingService);
  return { owner, state, select, fake, db, service, sessionId, token, instance, presence, attach, live, peers };
}
describe('connection-owned coordination claims', () => {
  it.each([
    { capability: true, attached: true, timing: 'immediate' },
    { capability: false, attached: true, timing: 'after_turn' },
    { capability: true, attached: false, timing: 'after_turn' },
  ])('notifies a conflicting lab VM owner with $timing (capability $capability, attached $attached)', async ({ capability, attached, timing }) => {
    const h = setup(undefined, 1), peer = h.peers[0]!;
    await h.service.update(h.sessionId, h.token, {
      workspace: { cwd: '/repo/audit', git_status: 'repository', git_root: '/repo/audit', git_common_dir: '/repo/audit/.git' },
    });
    // This peer has no workspace metadata and cannot match the audit project.
    const draft = h.state.begin(), revision = h.state.revision();
    const generation = randomUUID();
    draft.upsert('agentSessions', {
      ...draft.table('agentSessions').get(peer.id)!, cwd: '/tmp/foreign-worktree', workspace: null,
      receiver: {
        generation, heartbeat_at: '2025-01-01T00:00:00.000Z', probes: { peer: {} },
        delivery_timing_v1: true, immediate_claim_notice_v1: capability,
      },
    });
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
    if (attached) h.presence.attach({
      connectionId: randomUUID(), hostId: 1, username: 'root',
      scope: { topic: 'receiver', session_id: peer.id, binding_generation: 1, receiver_generation: generation },
    });
    const resources = [{ kind: 'remote', fqdn: 'LAB.EXAMPLE.ORG.', service: 'vm:cm-debian12' }];
    const owned = await h.service.claims.acquire(peer.id, peer.token, {
      client_request_id: randomUUID(), purpose: 'VM acceptance tests', resources,
    });
    expect(owned).toMatchObject({ state: 'active', ownership_mode: 'connection', resources: [
      { kind: 'remote', fqdn: 'lab.example.org', service: 'vm:cm-debian12' },
    ] });
    const waiting = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(), purpose: 'VM reinstall', resources: owned.resources,
    });
    expect(waiting).toMatchObject({ state: 'waiting', isolation_available: false, blockers: [
      { id: owned.id, owner_address: `agent:${peer.addressId}`, owner_name: peer.name },
    ] });
    const notices = h.fake.inserts.filter((row) => row.table === schema.agentBusMessages)
      .map((row) => row.values as schema.AgentBusMessage)
      .filter((row) => row.targetSessionId === peer.id &&
        decrypt(row.contentEnc, testKeyring()).startsWith('CLAIM/1\n'));
    expect(notices).toMatchObject([{
      kind: 'presence_notice', deliveryClass: timing === 'immediate' ? 'coordination' : 'notice',
      deliveryTiming: timing,
    }]);
    expect(decrypt(notices[0]!.contentEnc, testKeyring())).toContain(waiting.id);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
    try {
      expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: waiting.id }))
        .toMatchObject({ state: 'waiting', isolation_available: false });
    } finally {
      clock.mockRestore();
    }
    const independent = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(), purpose: 'other VM',
      resources: [{ ...resources[0], service: 'vm:cm-fedora' }],
    });
    expect(independent.state).toBe('active');
    await h.service.claims.release(peer.id, peer.token, { claim_id: owned.id, outcome: 'completed', reason: 'tests finished' });
    expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: waiting.id })).toMatchObject({ state: 'active' });
  });

  it('keeps unknown workspace peers contactable via fleet discovery and the host room', async () => {
    const h = setup(undefined, 1), peer = h.peers[0]!;
    await h.service.update(h.sessionId, h.token, {
      workspace: { cwd: '/repo/audit', git_status: 'repository', git_root: '/repo/audit', git_common_dir: '/repo/audit/.git' },
    });
    const list = (scope: 'project' | 'fleet') => discoverOwnedAddresses(h.owner, h.sessionId, h.token, {
      scope, includeOffline: false,
    });
    expect(await list('project')).toMatchObject({ total: 0, coverage: { limited: true, peers_without_workspace: 1 } });
    expect(await list('fleet')).toMatchObject({ total: 1, addresses: [
      { address: `agent:${peer.addressId}`, match_reason: 'fleet' },
    ] });
    const context = await h.service.context(h.sessionId, h.token);
    const host = context.rooms.find((room) => room.kind === 'host')!;
    expect(host.members).toEqual(expect.arrayContaining([expect.objectContaining({ agent_id: peer.addressId, workspace: null })]));
  });

  it('filters discovery by host fqdn, normalized, before paging and coverage', async () => {
    const h = setup(undefined, 2), [local, remote] = h.peers as [typeof h.peers[0], typeof h.peers[0]];
    // Move the second peer to another host whose stored fqdn keeps its case and root dot.
    const draft = h.state.begin(), revision = h.state.revision();
    draft.upsert('hosts', { ...draft.table('hosts').get(1)!, id: 2, fqdn: 'Web01.Example.ORG.', apiKey: 'second-host' });
    // The shared fixture omits lastSeenAt; ranking two peers compares it.
    draft.upsert('agentBusAddresses', { ...draft.table('agentBusAddresses').get(local.addressId)!, lastSeenAt: '2026-01-02T00:00:00.000Z' });
    draft.upsert('agentBusAddresses', { ...draft.table('agentBusAddresses').get(remote.addressId)!, hostId: 2, lastSeenAt: '2026-01-01T00:00:00.000Z' });
    draft.upsert('agentSessions', { ...draft.table('agentSessions').get(remote.id)!, hostId: 2 });
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
    const list = (filters: Parameters<typeof discoverOwnedAddresses>[3]) =>
      discoverOwnedAddresses(h.owner, h.sessionId, h.token, filters) as Promise<{
        total: number; addresses: Array<{ address: string; match_reason: string }>; coverage: { limited: boolean; peers_without_workspace: number };
      }>;
    expect((await list({})).total).toBe(2);
    const remoteOnly = await list({ fqdns: ['web01.example.org'] });
    expect(remoteOnly).toMatchObject({ total: 1, addresses: [{ address: `agent:${remote.addressId}` }] });
    expect(remoteOnly).not.toHaveProperty('next_offset');
    expect((await list({ fqdns: ['  WEB01.example.org..  '] })).addresses.map((a) => a.address)).toEqual([`agent:${remote.addressId}`]);
    expect((await list({ fqdns: ['owner.test.', 'web01.example.org', 'OWNER.TEST'] })).total).toBe(2);
    expect((await list({ fqdns: ['owner.test'], limit: 1 })).addresses.map((a) => a.address)).toEqual([`agent:${local.addressId}`]);
    // Unknown hosts are an empty page with exact totals, never an error.
    expect(await list({ fqdns: ['missing.example.org'] })).toMatchObject({ total: 0, addresses: [], coverage: { peers_without_workspace: 0 } });
    // Combined with online and scope: the filter narrows the eligible population first.
    expect((await list({ fqdns: ['web01.example.org'], includeOffline: false })).total).toBe(1);
    remote.live.detach();
    expect((await list({ fqdns: ['web01.example.org'], includeOffline: false })).total).toBe(0);
    expect((await list({ fqdns: ['web01.example.org'], includeOffline: true })).total).toBe(1);
    await h.service.update(h.sessionId, h.token, {
      workspace: { cwd: '/repo', git_status: 'repository', git_root: '/repo', git_common_dir: '/repo/.git' },
    });
    // Checkout scope is same-host only: a foreign fqdn leaves nothing and
    // describes only the named hosts' coverage, so it never proves a checkout free.
    expect(await list({ scope: 'checkout', fqdns: ['web01.example.org'] })).toMatchObject({
      total: 0, effective_scope: 'checkout', coverage: { limited: false, peers_without_workspace: 0 },
    });
    // The local legacy peer still matches by cwd, with limited coverage.
    expect(await list({ scope: 'checkout', fqdns: ['owner.test'] })).toMatchObject({
      total: 1, addresses: [{ address: `agent:${local.addressId}`, match_reason: 'same_directory' }],
      coverage: { limited: true, peers_without_workspace: 1 },
    });
    for (const fqdns of [[], ['.'], ['  '], Array.from({ length: 51 }, (_, i) => `h${i}.example`)])
      await expect(list({ fqdns })).rejects.toMatchObject({ name: 'ValidationError' });
  });

  it('accepts fqdn as one name or a list on the bridge list route', async () => {
    const h = setup(undefined, 1);
    const app = Fastify({ logger: false });
    await app.register(envelopePlugin);
    app.decorate('requireAdmin', async () => {});
    app.decorate('resolveAdmin', async () => null);
    await registerAgentMessagingRoutes(app, { db: h.db, env: loadTestEnv(), keyring: testKeyring() } as RouteContext);
    const url = `/host/agent-sessions/${h.sessionId}/agent-messaging/list`, headers = { 'x-agent-bridge-token': h.token };
    try {
      for (const fqdn of ['OWNER.test.', ['missing.example', 'owner.test']]) {
        const listed = await app.inject({ method: 'POST', url, headers, payload: { fqdn, include_offline: false } });
        expect(listed.statusCode).toBe(200);
        expect(listed.json()).toMatchObject({ total: 1, addresses: [{ address: `agent:${h.peers[0]!.addressId}` }] });
      }
      expect((await app.inject({ method: 'POST', url, headers, payload: { fqdn: 'missing.example' } })).json()).toMatchObject({ total: 0, addresses: [] });
      for (const fqdn of [[], '', '.', 7, Array.from({ length: 51 }, (_, i) => `h${i}.example`)])
        expect((await app.inject({ method: 'POST', url, headers, payload: { fqdn } })).statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it('finishes claims while persisting an event backlog for hydration and later worker dispatch', async () => {
    const h = setup(undefined, 1);
    const claim = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(), purpose: 'terminal cleanup',
      resources: [{ kind: 'path', host_id: 1, path: '/repo' }],
    });
    await h.service.reconcileOwned();
    const room = h.state.snapshot().table('agentScopes').all()[0]!;
    // A persisted backlog can predate the current owner/terminal request.
    const event = await mutateOwnerState(h.owner, {
      kind: 'test.pending.scope-event', payload: {}, prepare(ctx) {
        return { id: stageScopeEvent(ctx, testKeyring(), room.id, 'chat', h.sessionId, { content: 'retained room message' }).id };
      },
    }) as { id: string };
    h.live.detach();
    await h.service.reconcileOwned();
    await mutateOwnerState(h.owner, {
      kind: 'test.terminal.session', payload: {}, prepare(ctx) {
        stageSessionFinish(ctx, ctx.snapshot.sessions.get(h.sessionId)!, 'completed', new Date().toISOString());
        return null;
      },
    });
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('released');
    expect(h.state.snapshot().table('agentScopeMembers').by('sessionId', h.sessionId).every((row) => row.state === 'left')).toBe(true);
    expect(h.state.snapshot().table('agentScopeEvents').get(event.id)?.dispatched).toBe(0);

    const persisted = Object.fromEntries(OWNED_TABLE_NAMES.map((name) => [name, h.fake.tables.get(schema[name]) ?? []])) as StateSeed;
    const rehydrated = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, persisted);
    expect(rehydrated.table('agentScopeEvents').get(event.id)?.dispatched).toBe(0);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3000);
    try {
      const worker = new AgentCoordination(h.db, loadTestEnv(), testKeyring(), {} as AgentMessagingService);
      await worker.tick();
      expect(h.state.snapshot().table('agentScopeEvents').get(event.id)).toBeUndefined();
      expect(h.fake.tables.get(schema.agentScopeEvents)?.find((row) => row.id === event.id)?.dispatched).toBe(1);
      expect(h.state.snapshot().table('agentBusMessages').all().some((row) => row.targetSessionId === h.peers[0]!.id)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('acquires once then answers repeated healthy status and context reads without SQL or commands', async () => {
    const h = setup();
    const result = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'edit owner fixture',
      resources: [{ kind: 'path', path: '/repo' }],
    });
    expect(result.resources).toEqual([{kind:'path',host_id:1,path:'/repo'}]);
    expect(result.state).toBe('active');
    expect(result.expires_at).toBeNull();
    const command = vi.spyOn(h.owner, 'execute');
    for (let index = 0; index < 10; index++)
      await h.service.claims.status(h.sessionId, h.token, { claim_id: result.id, renew: true });
    const context = await h.service.context(h.sessionId, h.token);
    expect(context.rooms).toHaveLength(2);
    expect(command).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });
  it('acknowledges a context update compactly while context reads stay complete', async () => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'edit owner fixture',
      resources: [{ kind: 'path', path: '/repo' }],
    });
    const ack = await h.service.update(h.sessionId, h.token, {
      workspace: { cwd: '/repo/wt', git_status: 'none', git_root: null, git_common_dir: null },
    });
    expect(ack.workspace).toMatchObject({ cwd: '/repo/wt' });
    expect(ack.repository_key).toMatch(/^local:1:/);
    expect(ack.rooms.length).toBeGreaterThan(0);
    for (const room of ack.rooms) {
      expect(room).toHaveProperty('member_count');
      expect(room).not.toHaveProperty('members');
    }
    expect(ack.claims_total).toBe(1);
    expect(ack.claims.map((c) => c.id)).toEqual([claim.id]);
    expect(ack.claims_omitted).toBe(0);
    const full = await h.service.context(h.sessionId, h.token);
    expect(full.rooms[0]).toHaveProperty('members');
  });
  it('retains disconnected exclusion and recovers only exact native process proof', async () => {
    const h = setup();
    const result = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'active operation',
      resources: [{ kind: 'path', host_id: 1, path: '/repo' }],
    });
    h.live.detach();
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(result.id)?.state).toBe('uncertain');
    const wrong = h.attach(randomUUID());
    await expect(
      h.service.claims.status(h.sessionId, h.token, { claim_id: result.id, renew: true }),
    ).rejects.toThrow('Original native connection');
    wrong.detach();
    const same = h.attach();
    h.presence.update(same.attachment.id, { active_claim_ids: [result.id] });
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(result.id)?.state).toBe('active');
    await h.service.claims.release(h.sessionId, h.token, {
      claim_id: result.id,
      outcome: 'unknown',
      reason: 'lost operation outcome',
    });
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(result.id)?.state).toBe('uncertain');
    expect(h.state.snapshot().claims.get(result.id)?.uncertaintyReason).toBe('reported_unknown');
    await expect(h.service.claims.status(h.sessionId, h.token, { claim_id: result.id, renew: true })).rejects.toThrow('Only the original connected owner');
    expect(h.state.snapshot().claims.get(result.id)?.state).toBe('uncertain');
    expect(h.select).not.toHaveBeenCalled();
  });
  describe('ended owners', () => {
    const endSession = (h: ReturnType<typeof setup>) => {
      const draft = h.state.begin(), revision = h.state.revision();
      draft.upsert('agentSessions', { ...draft.table('agentSessions').get(h.sessionId)!, endedAt: new Date().toISOString() });
      h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
    };
    const claimed = async (h: ReturnType<typeof setup>) => {
      const claim = await h.service.claims.acquire(h.sessionId, h.token, {
        client_request_id: randomUUID(),
        purpose: 'abandoned operation',
        resources: [{ kind: 'path', host_id: 1, path: '/repo' }],
      });
      h.live.detach();
      await h.service.reconcileOwned();
      expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
      return claim;
    };
    it('keeps a disconnected claim of a session that is still alive uncertain', async () => {
      const h = setup(), claim = await claimed(h);
      await h.service.reconcileOwned();
      expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', uncertaintyReason: 'disconnected' });
    });
    it('releases the uncertain claim once its session has ended, without an operator', async () => {
      const h = setup(), claim = await claimed(h);
      endSession(h);
      await h.service.reconcileOwned();
      expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'released', uncertaintyReason: 'session_ended' });
      const blockers = h.state.snapshot().claims.all().filter((row) => ['active', 'uncertain'].includes(row.state));
      expect(blockers).toEqual([]);
    });
    it('releases an active claim of an ended session in two steps (uncertain, then released)', async () => {
      const h = setup();
      const claim = await h.service.claims.acquire(h.sessionId, h.token, {
        client_request_id: randomUUID(),
        purpose: 'ended while active',
        resources: [{ kind: 'path', host_id: 1, path: '/repo' }],
      });
      endSession(h);
      await h.service.reconcileOwned();
      await h.service.reconcileOwned();
      expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('released');
    });
    it('keeps the claim while a live successor on the same transcript can still continue it', async () => {
      const h = setup(), claim = await claimed(h);
      const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
      await h.service.reconcileOwned();
      expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', sessionId: h.sessionId });
      await h.service.claims.status(next.id, next.token, { claim_id: claim.id, renew: true });
      expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'active', sessionId: next.id });
    });
    it('never releases an outcome the owner reported as unknown, even after the session ended', async () => {
      const h = setup(), claim = await claimed(h);
      const draft = h.state.begin(), revision = h.state.revision();
      draft.upsert('agentResourceClaims', { ...draft.table('agentResourceClaims').get(claim.id)!, uncertaintyReason: 'reported_unknown' });
      h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
      endSession(h);
      await h.service.reconcileOwned();
      expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', uncertaintyReason: 'reported_unknown' });
    });
  });
});

describe('waiting claim queue', () => {
  const heavy = [{ kind: 'service', service: 'heavy-build' }];
  const acquire = (h: ReturnType<typeof setup>, id: string, token: string, purpose = 'heavy build') =>
    h.service.claims.acquire(id, token, { client_request_id: randomUUID(), purpose, resources: heavy });
  const release = (h: ReturnType<typeof setup>, id: string | null, token: string | null, claimId: string, operator?: number) =>
    h.service.claims.release(id, token, { claim_id: claimId, outcome: 'completed', reason: 'build finished' }, operator);
  const stateOf = (h: ReturnType<typeof setup>, claimId: string) => h.state.snapshot().claims.get(claimId)?.state;
  const notices = (h: ReturnType<typeof setup>, sessionId: string) =>
    h.fake.inserts
      .filter((row) => row.table === schema.agentBusMessages)
      .map((row) => row.values as { targetSessionId: string; contentEnc: string })
      .filter((row) => row.targetSessionId === sessionId)
      .map((row) => decrypt(row.contentEnc, testKeyring()))
      .filter((content) => content.startsWith('CLAIM/1\n'));

  it('grants a waiter on release so the releasing owner cannot overtake it by re-acquiring', async () => {
    const h = setup(undefined, 1), [b] = h.peers;
    const first = await acquire(h, h.sessionId, h.token);
    const waiting = await acquire(h, b!.id, b!.token);
    expect(waiting.state).toBe('waiting');
    await release(h, h.sessionId, h.token, first.id);
    expect(stateOf(h, waiting.id)).toBe('active');
    const again = await acquire(h, h.sessionId, h.token);
    expect(again.state).toBe('waiting');
    expect(again.blockers).toEqual([expect.objectContaining({ id: waiting.id, session_id: b!.id, state: 'active' })]);
  });

  it('queues a re-acquisition behind an earlier waiter that is not yet granted', async () => {
    const h = setup(undefined, 1), [b] = h.peers;
    const first = await acquire(h, h.sessionId, h.token);
    const waiting = await acquire(h, b!.id, b!.token);
    // The release outcome is unknown, so the resource stays excluded and nobody is granted.
    await h.service.claims.release(h.sessionId, h.token, { claim_id: first.id, outcome: 'unknown', reason: 'lost track' });
    expect(stateOf(h, waiting.id)).toBe('waiting');
    const again = await acquire(h, h.sessionId, h.token);
    expect(again.state).toBe('waiting');
    expect(again.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ id: waiting.id, state: 'waiting' })]));
    await release(h, null, null, first.id, 7);
    expect(stateOf(h, waiting.id)).toBe('active');
    expect(stateOf(h, again.id)).toBe('waiting');
  });

  it('grants several waiters strictly in arrival order', async () => {
    const h = setup(undefined, 3), [b, c, d] = h.peers;
    const first = await acquire(h, h.sessionId, h.token);
    const second = await acquire(h, b!.id, b!.token);
    const third = await acquire(h, c!.id, c!.token);
    const fourth = await acquire(h, d!.id, d!.token);
    expect([second.state, third.state, fourth.state]).toEqual(['waiting', 'waiting', 'waiting']);
    expect((third.blockers as Array<{ id: string }>).map((row) => row.id)).toEqual(expect.arrayContaining([first.id, second.id]));
    // A later waiter polling cannot jump ahead of an earlier one.
    expect((await h.service.claims.status(d!.id, d!.token, { claim_id: fourth.id })).state).toBe('waiting');
    await release(h, h.sessionId, h.token, first.id);
    expect([stateOf(h, second.id), stateOf(h, third.id), stateOf(h, fourth.id)]).toEqual(['active', 'waiting', 'waiting']);
    expect((await h.service.claims.status(d!.id, d!.token, { claim_id: fourth.id })).state).toBe('waiting');
    await release(h, b!.id, b!.token, second.id);
    expect([stateOf(h, third.id), stateOf(h, fourth.id)]).toEqual(['active', 'waiting']);
    await release(h, c!.id, c!.token, third.id);
    expect(stateOf(h, fourth.id)).toBe('active');
  });

  it('lets the holder re-enter its own resource before releasing it, keeping its slot ahead of waiters', async () => {
    // Deliberate trade-off: a nested (or shared parent/child) claim on resources the
    // session already holds must not deadlock behind waiters queued on that grant.
    // The consequence: acquiring the next claim before releasing the current one
    // keeps the slot; only release-then-acquire hands it to the queue.
    const h = setup(undefined, 1), [b] = h.peers;
    const outer = await acquire(h, h.sessionId, h.token);
    const waiting = await acquire(h, b!.id, b!.token);
    const nested = await acquire(h, h.sessionId, h.token, 'nested step');
    expect(nested.state).toBe('active');
    await release(h, h.sessionId, h.token, outer.id);
    expect(stateOf(h, waiting.id)).toBe('waiting');
    await release(h, h.sessionId, h.token, nested.id);
    expect(stateOf(h, waiting.id)).toBe('active');
  });

  it('skips a disconnected waiter without dropping its place for when it returns', async () => {
    const h = setup(undefined, 2), [b, c] = h.peers;
    const first = await acquire(h, h.sessionId, h.token);
    const early = await acquire(h, b!.id, b!.token);
    b!.live.detach();
    const late = await acquire(h, c!.id, c!.token);
    expect((late.blockers as Array<{ id: string }>).map((row) => row.id)).toEqual([first.id]);
    await release(h, h.sessionId, h.token, first.id);
    expect([stateOf(h, early.id), stateOf(h, late.id)]).toEqual(['waiting', 'active']);
    b!.attach();
    const polled = await h.service.claims.status(b!.id, b!.token, { claim_id: early.id });
    expect(polled.state).toBe('waiting');
    expect(polled.blockers).toEqual([expect.objectContaining({ id: late.id, state: 'active' })]);
  });

  it('promotes the queue head during reconciliation when an ended owner is released', async () => {
    const h = setup(undefined, 1), [b] = h.peers;
    const first = await acquire(h, h.sessionId, h.token);
    const waiting = await acquire(h, b!.id, b!.token);
    h.live.detach();
    await h.service.reconcileOwned();
    expect(stateOf(h, first.id)).toBe('uncertain');
    const draft = h.state.begin(), revision = h.state.revision();
    draft.upsert('agentSessions', { ...draft.table('agentSessions').get(h.sessionId)!, endedAt: new Date().toISOString() });
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
    await h.service.reconcileOwned();
    expect([stateOf(h, first.id), stateOf(h, waiting.id)]).toEqual(['released', 'active']);
  });

  it('notifies the claimant once when its waiting claim becomes active, and the holder only about conflicts', async () => {
    const h = setup(undefined, 2), [b, c] = h.peers;
    const first = await acquire(h, h.sessionId, h.token);
    const waiting = await acquire(h, b!.id, b!.token);
    await acquire(h, c!.id, c!.token);
    // The holder hears about both requesters; an earlier waiter is not asked to coordinate.
    expect(notices(h, h.sessionId)).toHaveLength(2);
    expect(notices(h, b!.id)).toEqual([]);
    await release(h, h.sessionId, h.token, first.id);
    await h.service.reconcileOwned();
    await h.service.claims.status(b!.id, b!.token, { claim_id: waiting.id });
    const granted = notices(h, b!.id);
    expect(granted).toHaveLength(1);
    expect(granted[0]).toContain(`Your waiting resource claim ${waiting.id} for heavy build is now active`);
    expect(notices(h, c!.id)).toEqual([]);
  });

  it('answers status on a foreign claim read-only with owner identity to the agents it blocks (3cb2e3cc)', async () => {
    const h = setup(undefined, 2), [b, c] = h.peers;
    const first = await acquire(h, h.sessionId, h.token);
    const waiting = await acquire(h, b!.id, b!.token);
    // The holder that got the conflict notice can see who asks and that an answer is due.
    const asked = await h.service.claims.status(h.sessionId, h.token, { claim_id: waiting.id });
    expect(asked).toMatchObject({ id: waiting.id, owned: false, session_id: b!.id, owner_name: 'Peer 1',
      owner_address: `agent:${b!.addressId}`, purpose: 'heavy build', state: 'waiting', response_needed: true });
    for (const hidden of ['native_instance_id', 'blockers', 'expires_at', 'generation']) expect(asked).not.toHaveProperty(hidden);
    // The waiter can see who holds what it waits for.
    expect(await h.service.claims.status(b!.id, b!.token, { claim_id: first.id })).toMatchObject({
      id: first.id, owned: false, owner_name: 'Fixture', state: 'active', response_needed: false });
    // Reading never renews or moves a foreign claim.
    await expect(h.service.claims.status(h.sessionId, h.token, { claim_id: waiting.id, renew: true })).rejects.toThrow();
    // A room peer reads exactly what agent_context_get already shows it, minus the owner's proof.
    const context = await h.service.context(c!.id, c!.token);
    expect(context.claims).toEqual(expect.arrayContaining([expect.objectContaining({ id: first.id, session_id: h.sessionId })]));
    expect(await h.service.claims.status(c!.id, c!.token, { claim_id: first.id })).toMatchObject({ owned: false, owner_name: 'Fixture' });
    expect(h.state.snapshot().claims.get(waiting.id)).toMatchObject({ sessionId: b!.id, state: 'waiting' });
    // Once the holder released, the waiter's claim is active and no answer is needed any more.
    await release(h, h.sessionId, h.token, first.id);
    expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: first.id })).toMatchObject({ state: 'released' });
    expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: waiting.id })).toMatchObject({
      owned: false, state: 'active', response_needed: false });
  });

  it('withdraws queued conflict notices once the recipient no longer has to answer (638e94c6)', async () => {
    const h = setup(undefined, 2), [b, c] = h.peers;
    const path = (p: string) => ({ kind: 'path', host_id: 1, path: p });
    const take = (id: string, token: string, resources: unknown[], purpose: string) =>
      h.service.claims.acquire(id, token, { client_request_id: randomUUID(), purpose, resources });
    const conflictMail = (claimId: string, target: string) => h.state.snapshot().table('agentBusMessages').all()
      .filter((m) => m.coalesceKey === `claim-conflict:${claimId}` && m.targetSessionId === target)
      .map((m) => ({ status: m.status, code: m.lastErrorCode }));
    const a = await take(h.sessionId, h.token, [path('/a')], 'deploy a');
    const pb = await take(b!.id, b!.token, [path('/b')], 'deploy b');
    const both = await take(c!.id, c!.token, [path('/a'), path('/b')], 'touch both');
    expect(both.state).toBe('waiting');
    expect(conflictMail(both.id, h.sessionId)).toEqual([{ status: 'queued', code: null }]);
    expect(conflictMail(both.id, b!.id)).toEqual([{ status: 'queued', code: null }]);
    // The first holder is done; the claim still waits on the second, whose notice stays.
    await release(h, h.sessionId, h.token, a.id);
    expect(stateOf(h, both.id)).toBe('waiting');
    expect(conflictMail(both.id, h.sessionId)).toEqual([{ status: 'canceled', code: 'claim_conflict_resolved' }]);
    expect(conflictMail(both.id, b!.id)).toEqual([{ status: 'queued', code: null }]);
    // Once the claim is granted nobody has to answer any more.
    await release(h, b!.id, b!.token, pb.id);
    expect(stateOf(h, both.id)).toBe('active');
    expect(conflictMail(both.id, b!.id)).toEqual([{ status: 'canceled', code: 'claim_conflict_resolved' }]);

    // A requester that gives up withdraws its notice too; one already handed out stays.
    await release(h, c!.id, c!.token, both.id);
    const later = await take(b!.id, b!.token, [path('/b')], 'redeploy b');
    const waitA = await take(h.sessionId, h.token, [path('/b')], 'needs b');
    const waitC = await take(c!.id, c!.token, [path('/b')], 'needs b too');
    expect([later.state, waitA.state, waitC.state]).toEqual(['active', 'waiting', 'waiting']);
    expect(conflictMail(waitC.id, b!.id)).toEqual([{ status: 'queued', code: null }]);
    const handed = h.state.snapshot().table('agentBusMessages').all().find((m) => m.coalesceKey === `claim-conflict:${waitA.id}`)!;
    await mutateOwnerState(h.owner, { kind: 'test.presented', payload: {}, prepare(ctx) {
      ctx.draft.upsert('agentBusMessages', { ...ctx.draft.table('agentBusMessages').get(handed.id)!, presentedAt: new Date().toISOString() });
      return null;
    } });
    await h.service.claims.release(h.sessionId, h.token, { claim_id: waitA.id, outcome: 'canceled', reason: 'not needed' });
    await h.service.claims.release(c!.id, c!.token, { claim_id: waitC.id, outcome: 'canceled', reason: 'not needed' });
    expect(conflictMail(waitC.id, b!.id)).toEqual([{ status: 'canceled', code: 'claim_conflict_resolved' }]);
    expect(conflictMail(waitA.id, b!.id)).toEqual([{ status: 'queued', code: null }]);
    expect(stateOf(h, later.id)).toBe('active');
  });

  it('notifies a waiting claimant when an operator releases its claim', async () => {
    const h = setup(undefined, 1), [b] = h.peers;
    await acquire(h, h.sessionId, h.token);
    const waiting = await acquire(h, b!.id, b!.token);
    await h.service.claims.release(null, null, { claim_id: waiting.id, outcome: 'canceled', reason: 'slot reassigned' }, 7);
    expect(stateOf(h, waiting.id)).toBe('released');
    const refused = notices(h, b!.id);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(`An operator released your waiting resource claim ${waiting.id}`);
    expect(refused[0]).toContain('Reason: slot reassigned');
  });
});

describe('explicit same-transcript claim continuation', () => {
  it('rejects attachment replacement while recovery persistence is in flight', async () => {
    let armed = false, entered!: () => void, finish!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const h = setup(async () => { if (armed) { entered(); await gate; } });
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'commit fence', resources: [{ kind: 'path', host_id: 1, path: '/repo' }] });
    h.live.detach(); await h.service.reconcileOwned();
    const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
    armed = true;
    const recovery = h.service.claims.status(next.id, next.token, { claim_id: claim.id, renew: true });
    await blocked;
    next.live.detach();
    h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root', scope: { topic: 'session', session_id: next.id, binding_generation: 3, native_instance_id: randomUUID() } });
    finish();
    await expect(recovery).rejects.toThrow('Original native connection');
    expect(h.state.snapshot().claims.get(claim.id)?.sessionId).toBe(h.sessionId);
  });

  it('serializes duplicate recovery into one transfer and one durable audit', async () => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'parallel recovery', resources: [{ kind: 'path', host_id: 1, path: '/repo' }] });
    h.live.detach(); await h.service.reconcileOwned();
    const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
    const results = await Promise.all([1, 2].map(() => h.service.claims.status(next.id, next.token, { claim_id: claim.id, renew: true })));
    expect(results.every(result => result.state === 'active' && result.session_id === next.id)).toBe(true);
    expect(h.fake.tables.get(schema.logs)?.filter(row => row.action === 'resource_claim.resumed')).toHaveLength(1);
  });
  it('does not recover an operator-unknown outcome committed before recovery admission', async () => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'raced unknown outcome', resources: [{ kind: 'path', host_id: 1, path: '/repo' }] });
    h.live.detach(); await h.service.reconcileOwned();
    const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
    const unknown = h.service.claims.release(null, null, { claim_id: claim.id, outcome: 'unknown', reason: 'Operator cannot establish outcome' }, 1);
    const recovery = h.service.claims.status(next.id, next.token, { claim_id: claim.id, renew: true });
    const results = await Promise.allSettled([unknown, recovery]);
    expect(results[0].status).toBe('fulfilled'); expect(results[1].status).toBe('rejected');
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ sessionId: h.sessionId, state: 'uncertain', uncertaintyReason: 'reported_unknown' });
  });

  it.each(['same', 'foreign-transcript', 'old-running', 'old-attached', 'unknown-outcome', 'foreign-user'])('recovers only a detached lifecycle of the same agent and transcript (%s)', async (scenario) => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'continue fixture', resources: [{ kind: 'path', host_id: 1, path: '/repo' }] });
    h.live.detach(); await h.service.reconcileOwned();
    const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
    await mutateOwnerState(h.owner, { kind: 'test.resume-scenario', payload: {}, prepare(ctx) {
      if (scenario === 'foreign-transcript') ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(next.id)!, upstreamSessionId: randomUUID() });
      if (scenario === 'foreign-user') ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, username: 'somebody-else' });
      if (scenario === 'old-running' || scenario === 'old-attached') ctx.draft.upsert('agentSessions', { ...ctx.snapshot.sessions.get(h.sessionId)!, endedAt: null, status: 'running' });
      if (scenario === 'unknown-outcome') ctx.draft.upsert('agentResourceClaims', { ...ctx.snapshot.claims.get(claim.id)!, uncertaintyReason: 'reported_unknown' });
      return null;
    } });
    // The predecessor still has a live stream of its final binding: the original owner keeps its work.
    if (scenario === 'old-attached') h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root',
      scope: { topic: 'session', session_id: h.sessionId, binding_generation: 2, native_instance_id: randomUUID() } });
    // A still-attached predecessor is a distinct live holder: the successor may read it, never take it.
    if (scenario === 'old-attached')
      expect(await h.service.claims.status(next.id, next.token, { claim_id: claim.id })).toMatchObject({ owned: false, session_id: h.sessionId });
    else await expect(h.service.claims.status(next.id, next.token, { claim_id: claim.id })).rejects.toThrow('another session');
    const recover = () => h.service.claims.status(next.id, next.token, { claim_id: claim.id, renew: true });
    if (scenario === 'same' || scenario === 'old-running') {
      // A crashed predecessor never reports completion; detached is enough for the same agent and transcript.
      expect(await recover()).toMatchObject({ id: claim.id, session_id: next.id, state: 'active', expires_at: null });
      expect(h.state.snapshot().claims.get(claim.id)?.nativeInstanceId).toBe(next.instance);
      await expect(h.service.claims.release(h.sessionId, h.token, { claim_id: claim.id, outcome: 'completed', reason: 'stale owner' })).rejects.toThrow();
      await expect(h.service.claims.release(next.id, next.token, { claim_id: claim.id, outcome: 'completed', reason: 'continued operation ended' })).resolves.toMatchObject({ state: 'released' });
    } else {
      await expect(recover()).rejects.toThrow();
      expect(h.state.snapshot().claims.get(claim.id)?.sessionId).toBe(h.sessionId);
    }
  });
});

describe('offline owners', () => {
  const GRACE = 5 * 60_000;
  const edit = (h: ReturnType<typeof setup>, apply: (draft: ReturnType<typeof h.state.begin>) => void) => {
    const draft = h.state.begin(), revision = h.state.revision();
    apply(draft);
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
  };
  const disconnected = async (h: ReturnType<typeof setup>) => {
    const claim = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(),
      purpose: 'operation of an agent that goes offline',
      resources: [{ kind: 'path', host_id: 1, path: '/repo' }],
    });
    h.live.detach();
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
    return claim;
  };
  it('keeps a disconnected claim through the reconnect grace and releases it after, without the session ending', async () => {
    const h = setup(), claim = await disconnected(h);
    await h.service.reconcileOwned(Date.now() + GRACE - 30_000);
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', uncertaintyReason: 'disconnected' });
    await h.service.reconcileOwned(Date.now() + GRACE + 30_000);
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'released', uncertaintyReason: 'owner_offline' });
    expect(h.state.snapshot().sessions.get(h.sessionId)?.endedAt).toBeNull();
  });
  it('tells a living owner that comes back after the grace why and when its claim was released (feedback 5ca4d7bb)', async () => {
    // 2026-12-22: a 12-minute network outage; the process kept running and reattached.
    const h = setup(), claim = await disconnected(h);
    expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: claim.id })).not.toHaveProperty('released_at');
    const releasedAt = Date.now() + GRACE + 30_000;
    await h.service.reconcileOwned(releasedAt);
    h.attach();
    expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: claim.id })).toMatchObject({
      state: 'released', uncertainty_reason: null, release_reason: 'owner_offline', released_at: new Date(releasedAt).toISOString(),
    });
    const notices = h.fake.inserts.filter((row) => row.table === schema.agentBusMessages)
      .map((row) => row.values as schema.AgentBusMessage)
      .filter((row) => row.targetSessionId === h.sessionId && decrypt(row.contentEnc, testKeyring()).includes('was released automatically'));
    expect(notices).toMatchObject([{ kind: 'presence_notice', status: 'queued', targetBindingGeneration: 1 }]);
    const text = decrypt(notices[0]!.contentEnc, testKeyring());
    expect(text).toContain(claim.id);
    expect(text).toContain('disconnected for more than 300 seconds');
  });
  it('reports the time but no server reason for a claim its owner released itself', async () => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, {
      client_request_id: randomUUID(), purpose: 'finished work', resources: [{ kind: 'path', host_id: 1, path: '/repo' }],
    });
    const released = await h.service.claims.release(h.sessionId, h.token, { claim_id: claim.id, outcome: 'completed', reason: 'done' });
    expect(released).toMatchObject({ state: 'released', release_reason: null, released_at: expect.any(String) });
  });
  it('never releases the claim of an owner that reconnected, however long ago it first dropped', async () => {
    const h = setup(), claim = await disconnected(h);
    h.attach();
    await h.service.reconcileOwned(Date.now() + 10 * GRACE);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
  });
  it('releases a waiting claim of a holder that is gone', async () => {
    const h = setup(), claim = await disconnected(h);
    edit(h, (draft) => draft.upsert('agentResourceClaims', { ...draft.table('agentResourceClaims').get(claim.id)!, state: 'waiting', uncertaintyReason: null }));
    await h.service.reconcileOwned(Date.now() + GRACE + 30_000);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('released');
  });
  it('keeps a reported-unknown outcome for an operator even when the owner is long gone', async () => {
    const h = setup(), claim = await disconnected(h);
    edit(h, (draft) => draft.upsert('agentResourceClaims', { ...draft.table('agentResourceClaims').get(claim.id)!, uncertaintyReason: 'reported_unknown' }));
    await h.service.reconcileOwned(Date.now() + 100 * GRACE);
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', uncertaintyReason: 'reported_unknown' });
  });
  it('finalizes a crashed session as abandoned once its bridge lapsed and releases its claims in the same commit', async () => {
    const h = setup(), claim = await disconnected(h);
    const ttl = loadTestEnv().AGENT_PORTAL_BRIDGE_TTL_SECONDS * 1000;
    edit(h, (draft) => draft.upsert('agentSessions', { ...draft.table('agentSessions').get(h.sessionId)!, bridgeExpiresAt: new Date(Date.now() - 1000).toISOString() }));
    await h.service.reconcileOwned(Date.now() + ttl - 60_000);
    expect(h.state.snapshot().sessions.get(h.sessionId)?.endedAt).toBeNull();
    await h.service.reconcileOwned(Date.now() + ttl + 60_000);
    const session = h.state.snapshot().sessions.get(h.sessionId)!;
    expect(session.endedAt).not.toBeNull();
    expect(session.status).toBe('failed');
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('released');
  });
  it('gives an interactive session that advertises suspend recovery a day before finalizing it', async () => {
    const h = setup();
    const ttl = loadTestEnv().AGENT_PORTAL_BRIDGE_TTL_SECONDS * 1000;
    h.live.detach();
    edit(h, (draft) => draft.upsert('agentSessions', {
      ...draft.table('agentSessions').get(h.sessionId)!,
      invocationKind: 'interactive',
      adapterCapabilities: { scope_protocol_version: 1, suspend_recovery_version: 1 },
      bridgeExpiresAt: new Date(Date.now() - 1000).toISOString(),
    }));
    await h.service.reconcileOwned(Date.now() + ttl + 60_000);
    expect(h.state.snapshot().sessions.get(h.sessionId)?.endedAt).toBeNull();
    await h.service.reconcileOwned(Date.now() + 25 * 3600_000);
    expect(h.state.snapshot().sessions.get(h.sessionId)?.endedAt).not.toBeNull();
  });
  it('can abandon a revived lifecycle again without duplicating its marker or rewinding portal cursors', async () => {
    const h = setup(), claim = await disconnected(h);
    const ttl = loadTestEnv().AGENT_PORTAL_BRIDGE_TTL_SECONDS * 1000;
    const reconcileAt = Date.now() + ttl + 60_000;
    edit(h, draft => draft.upsert('agentSessions', {
      ...draft.table('agentSessions').get(h.sessionId)!, bridgeExpiresAt: new Date(Date.now() - 1000).toISOString(),
    }));
    await h.service.reconcileOwned(reconcileAt);
    const markers = () => h.fake.tables.get(schema.agentEvents)!
      .filter(row => row.sessionId === h.sessionId && row.clientEventId === 'server:abandoned');
    expect(markers()).toHaveLength(1);
    // Same-credential re-registration revives the lifecycle; newer portal
    // events must stay ahead of the original abandonment marker.
    edit(h, draft => draft.upsert('agentSessions', {
      ...draft.table('agentSessions').get(h.sessionId)!, status: 'active', endedAt: null,
      portalEventCursor: 999, portalLastEventType: 'assistant_message',
    }));
    await h.service.reconcileOwned(reconcileAt + 60_000);
    expect(markers()).toHaveLength(1);
    expect(h.state.snapshot().sessions.get(h.sessionId)).toMatchObject({
      status: 'failed', portalEventCursor: 999, portalLastEventType: 'assistant_message',
    });
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('released');
    // A poisoned global reconciliation used to make even unrelated context
    // and claim reads fail. Once terminal, the next tick is a no-op.
    const execute = vi.spyOn(h.owner, 'execute');
    await h.service.reconcileOwned(reconcileAt + 120_000);
    expect(execute).not.toHaveBeenCalled();
  });
  it('keeps an uninterrupted session quiet across repeated former heartbeat periods', async () => {
    const h = setup();
    await h.service.reconcileOwned();
    const before = h.state.snapshot().sessions.get(h.sessionId)!.heartbeatAt;
    const command = vi.spyOn(h.owner, 'execute');
    await h.service.reconcileOwned(Date.now() + 60_000);
    expect(command).not.toHaveBeenCalled();
    const later = Date.now() + 11 * 60_000;
    await h.service.reconcileOwned(later);
    const after = h.state.snapshot().sessions.get(h.sessionId)!.heartbeatAt;
    expect(after).toBe(before);
    await h.service.reconcileOwned(later + 24 * 3600_000);
    expect(command).not.toHaveBeenCalled();
  });
});

describe('own claims across a client restart of the same launch (feedback e2b5faec)', () => {
  const GRACE = 5 * 60_000;
  const edit = (h: ReturnType<typeof setup>, apply: (draft: ReturnType<typeof h.state.begin>) => void) => {
    const draft = h.state.begin(), revision = h.state.revision();
    apply(draft);
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
  };
  const resources = [{ kind: 'path', host_id: 1, path: '/repo' }, { kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }];
  /**
   * Edda's incident: the claim was taken at binding generation 1; after a client
   * restart the same session (same launch, same transcript) runs at generation 9,
   * attached with `native` (the original instance, or a new process).
   */
  const restarted = async (native?: string) => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'tank_vs_ai main', resources });
    h.live.detach();
    edit(h, (draft) => {
      const session = draft.table('agentSessions').get(h.sessionId)!;
      draft.upsert('agentSessions', { ...session, bindingGeneration: 9 });
      draft.upsert('agentBusAddresses', { ...draft.table('agentBusAddresses').get(session.agentBusAddressId!)!, bindingGeneration: 9 });
    });
    const instance = native ?? h.instance;
    const live = h.presence.attach({ connectionId: randomUUID(), hostId: 1, username: 'root',
      scope: { topic: 'session', session_id: h.sessionId, binding_generation: 9, native_instance_id: instance } });
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', uncertaintyReason: 'disconnected', generation: 1 });
    return { h, claim, instance, live };
  };
  const autoReleaseNotices = (h: ReturnType<typeof setup>, sessionId: string) =>
    h.fake.inserts.filter((row) => row.table === schema.agentBusMessages)
      .map((row) => row.values as schema.AgentBusMessage)
      .filter((row) => row.targetSessionId === sessionId && decrypt(row.contentEnc, testKeyring()).includes('was released automatically'));
  const audits = (h: ReturnType<typeof setup>, type: string) =>
    h.fake.inserts.filter((row) => row.table === schema.adminEvents && (row.values as { type: string }).type === type);

  it.each(['original instance', 'new process'])('continues its own claim from the later binding with renew (%s)', async (variant) => {
    const { h, claim, instance } = await restarted(variant === 'new process' ? randomUUID() : undefined);
    // Read-only status names the way out instead of a bare stale-generation refusal.
    await expect(h.service.claims.status(h.sessionId, h.token, { claim_id: claim.id })).rejects.toMatchObject({
      code: 'claim_generation_stale', message: expect.stringContaining('It is your own claim'),
    });
    expect(await h.service.claims.status(h.sessionId, h.token, { claim_id: claim.id, renew: true }))
      .toMatchObject({ id: claim.id, session_id: h.sessionId, generation: 9, state: 'active', native_instance_id: instance });
    const later = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'same resources again', resources });
    expect(later.state).toBe('active');
    expect(h.fake.tables.get(schema.logs)?.filter((row) => row.action === 'resource_claim.resumed')).toHaveLength(1);
  });

  it('releases its own claim from the later binding without renewing, and the waiting claim becomes active', async () => {
    const { h, claim } = await restarted(randomUUID());
    const waiting = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'new claim after restart', resources });
    expect(waiting).toMatchObject({ state: 'waiting', blockers: [expect.objectContaining({ id: claim.id })] });
    expect(await h.service.claims.release(h.sessionId, h.token, { claim_id: claim.id, outcome: 'completed', reason: 'operation ended before the restart' }))
      .toMatchObject({ state: 'released', release_rule: 'same_agent' });
    expect(h.state.snapshot().claims.get(waiting.id)?.state).toBe('active');
    expect(audits(h, 'agent_coordination.same_agent_release')).toHaveLength(1);
  });

  it('offers only release for its own old-binding claim that cannot be renewed', async () => {
    const { h, claim } = await restarted(randomUUID());
    edit(h, (draft) => draft.upsert('agentResourceClaims', { ...draft.table('agentResourceClaims').get(claim.id)!, uncertaintyReason: 'reported_unknown' }));
    await expect(h.service.claims.status(h.sessionId, h.token, { claim_id: claim.id })).rejects.toMatchObject({
      code: 'claim_generation_stale', message: expect.stringContaining('cannot be renewed in its state'),
    });
    expect(await h.service.claims.release(h.sessionId, h.token, { claim_id: claim.id, outcome: 'completed', reason: 'verified it ended' }))
      .toMatchObject({ state: 'released', release_rule: 'same_agent' });
  });

  it('turns the claim active again by itself when the exact process reports it active after the rebind', async () => {
    const { h, claim, live } = await restarted();
    h.presence.update(live.attachment.id, { active_claim_ids: [claim.id] });
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'active', generation: 9, uncertaintyReason: null });
    // Then it is an ordinary live claim of the current binding.
    expect(await h.service.claims.release(h.sessionId, h.token, { claim_id: claim.id, outcome: 'completed', reason: 'done' }))
      .toMatchObject({ state: 'released' });
  });

  it('releases the old binding\'s claim after the grace although the same launch stays attached at the newer binding', async () => {
    const { h, claim } = await restarted(randomUUID());
    await h.service.reconcileOwned(Date.now() + GRACE - 30_000);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
    await h.service.reconcileOwned(Date.now() + GRACE + 30_000);
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'released', uncertaintyReason: 'owner_offline' });
    expect(audits(h, 'agent_coordination.owner_offline_release')).toHaveLength(1);
    expect(autoReleaseNotices(h, h.sessionId)).toHaveLength(1);
  });

  it('keeps an operator disable of the address as a fence against self-recovery', async () => {
    const { h, claim } = await restarted();
    edit(h, (draft) => {
      const address = draft.table('agentBusAddresses').get(draft.table('agentSessions').get(h.sessionId)!.agentBusAddressId!)!;
      draft.upsert('agentBusAddresses', { ...address, enabled: 0 });
    });
    await expect(h.service.claims.status(h.sessionId, h.token, { claim_id: claim.id, renew: true })).rejects.toThrow();
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', generation: 1 });
  });

  it('gives a present successor on the same transcript the grace to continue, then releases instead of blocking forever', async () => {
    const h = setup();
    const claim = await h.service.claims.acquire(h.sessionId, h.token, { client_request_id: randomUUID(), purpose: 'crashed predecessor', resources });
    h.live.detach();
    await h.service.reconcileOwned();
    const next = await resumeNativeFixture(h.owner, h.presence, h.sessionId);
    await h.service.reconcileOwned(Date.now() + GRACE - 30_000);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
    await h.service.reconcileOwned(Date.now() + GRACE + 30_000);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('released');
    expect(h.state.snapshot().sessions.get(next.id)?.endedAt).toBeNull();
    expect(autoReleaseNotices(h, next.id)).toHaveLength(1);
  });
});

describe('sole-agent release of a stale foreign claim', () => {
  const GRACE = 5 * 60_000;
  const edit = (h: ReturnType<typeof setup>, apply: (draft: ReturnType<typeof h.state.begin>) => void) => {
    const draft = h.state.begin(), revision = h.state.revision();
    apply(draft);
    h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
  };
  /** A peer took a claim, reported its outcome unknown and went offline; the fixture session is the caller. */
  const stale = async (peers = 1, resources: unknown[] = [{ kind: 'path', host_id: 1, path: '/repo' }]) => {
    const h = setup(undefined, peers), owner = h.peers[0]!;
    const claim = await h.service.claims.acquire(owner.id, owner.token, { client_request_id: randomUUID(), purpose: 'operation of a vanished agent', resources });
    await h.service.claims.release(owner.id, owner.token, { claim_id: claim.id, outcome: 'unknown', reason: 'lost the outcome' });
    owner.live.detach();
    await h.service.reconcileOwned();
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', uncertaintyReason: 'reported_unknown' });
    return { h, owner, claim };
  };
  const later = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ms);
  const release = (h: ReturnType<typeof setup>, claimId: string, outcome: 'completed' | 'canceled' | 'unknown' = 'canceled') =>
    h.service.claims.release(h.sessionId, h.token, { claim_id: claimId, outcome, reason: 'only agent here; owner gone for hours' });

  it('releases a reported-unknown claim of a long-gone owner, audits it and notifies the owner', async () => {
    const { h, owner, claim } = await stale();
    const clock = later(GRACE + 60_000);
    try {
      expect(await release(h, claim.id)).toMatchObject({ state: 'released', release_rule: 'sole_agent', native_instance_id: null });
    } finally { clock.mockRestore(); }
    const audit = h.fake.inserts.filter((row) => row.table === schema.adminEvents &&
      (row.values as { type: string }).type === 'agent_coordination.sole_agent_release');
    expect(audit).toHaveLength(1);
    expect((audit[0]!.values as { payload: Record<string, unknown> }).payload).toMatchObject({
      claim_id: claim.id, owner_session_id: owner.id, session_id: h.sessionId, rule: 'sole_agent', previous_reason: 'reported_unknown',
    });
    const notices = h.fake.inserts.filter((row) => row.table === schema.agentBusMessages)
      .map((row) => row.values as schema.AgentBusMessage)
      .filter((row) => row.targetSessionId === owner.id && decrypt(row.contentEnc, testKeyring()).includes('as the only agent present'));
    expect(notices).toHaveLength(1);
  });

  it.each([
    ['another agent is attached on the claim host', 'other_agent_present'],
    ['the owner is connected', 'owner_connected'],
    ['the API started less than the reconnect grace ago', 'owner_restart_window'],
    ['the owner was seen within the takeover grace', 'owner_recently_connected'],
    ['the outcome would stay unknown', 'unknown_outcome'],
  ])('refuses when %s', async (_name, refusal) => {
    const { h, owner, claim } = await stale(refusal === 'other_agent_present' ? 2 : 1);
    if (refusal === 'owner_connected') owner.attach();
    const offset = refusal === 'owner_restart_window' ? 30_000 : refusal === 'owner_recently_connected' ? GRACE + 60_000 : GRACE + 60_000;
    if (refusal === 'owner_recently_connected') {
      // Seen 30 s before the attempt, after the API has long been up.
      const draft = h.state.begin(), revision = h.state.revision();
      draft.upsert('agentSessions', { ...draft.table('agentSessions').get(owner.id)!, heartbeatAt: new Date(Date.now() + offset - 30_000).toISOString() });
      h.state.publish(draft.seal({ ...revision, sequence: revision.sequence + 1n }));
    }
    const clock = later(offset);
    try {
      await expect(release(h, claim.id, refusal === 'unknown_outcome' ? 'unknown' : 'canceled')).rejects.toMatchObject({
        code: 'claim_owner_uncertain', extra: { release_refusal: refusal },
      });
    } finally { clock.mockRestore(); }
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
  });

  it('never releases an active claim of a connected agent', async () => {
    const h = setup(undefined, 1), owner = h.peers[0]!;
    const claim = await h.service.claims.acquire(owner.id, owner.token, { client_request_id: randomUUID(), purpose: 'live work', resources: [{ kind: 'path', host_id: 1, path: '/repo' }] });
    const clock = later(GRACE + 60_000);
    try {
      await expect(release(h, claim.id)).rejects.toMatchObject({ code: 'claim_owner_uncertain', extra: { release_refusal: 'claim_active' } });
    } finally { clock.mockRestore(); }
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('active');
  });

  it('counts the whole fleet for a remote target', async () => {
    const { h, claim } = await stale(2, [{ kind: 'remote', fqdn: 'lab.example.org', service: 'vm:cm-debian12' }]);
    edit(h, (draft) => {
      draft.upsert('hosts', { ...draft.table('hosts').get(1)!, id: 2, fqdn: 'other.test', apiKey: 'other-host' });
      draft.upsert('agentSessions', { ...draft.table('agentSessions').get(h.peers[1]!.id)!, hostId: 2 });
    });
    const clock = later(GRACE + 60_000);
    try {
      await expect(release(h, claim.id)).rejects.toMatchObject({ extra: { release_refusal: 'other_agent_present' } });
    } finally { clock.mockRestore(); }
  });

  it('refuses while another agent holds a live merge lease on the claim host', async () => {
    const { h, claim } = await stale();
    const cloneId = randomUUID(), worktreeId = randomUUID();
    edit(h, (draft) => {
      draft.upsert('gitClones', { id: cloneId, hostId: 1, cloneDir: '/repo/.git' } as never);
      draft.upsert('gitWorktrees', { id: worktreeId, cloneId, agentSessionId: h.peers[0]!.id, worktreePath: '/repo', status: 'active' } as never);
      draft.upsert('gitMergeRequests', { id: randomUUID(), worktreeId, cloneId, verdict: 'allow', completedAt: null, targetBranch: 'main',
        leaseExpiresAt: new Date(Date.now() + 3600_000).toISOString() } as never);
    });
    const clock = later(GRACE + 60_000);
    try {
      await expect(release(h, claim.id)).rejects.toMatchObject({ extra: { release_refusal: 'merge_lease_live' } });
    } finally { clock.mockRestore(); }
  });
});

describe('the 24 h backstop for claims of an offline agent', () => {
  const HOUR = 3_600_000;
  const audits = (h: ReturnType<typeof setup>, type: string) =>
    h.fake.inserts.filter((row) => row.table === schema.adminEvents && (row.values as { type: string }).type === type);
  /** A claim whose outcome was reported unknown: no softer rule ever releases it, only an operator, a peer or this backstop. */
  const held = async (resources: unknown[] = [{ kind: 'path', host_id: 1, path: '/repo' }], detach = true) => {
    const h = setup(undefined, 1), owner = h.peers[0]!;
    const claim = await h.service.claims.acquire(owner.id, owner.token, { client_request_id: randomUUID(), purpose: 'held by an agent', resources });
    await h.service.claims.release(owner.id, owner.token, { claim_id: claim.id, outcome: 'unknown', reason: 'lost the outcome' });
    if (detach) { owner.live.detach(); await h.service.reconcileOwned(); }
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'uncertain', uncertaintyReason: 'reported_unknown' });
    return { h, claim };
  };

  it('releases the path claim of an agent offline for 25 h, with the reason and an audit row', async () => {
    const { h, claim } = await held();
    await h.service.reconcileOwned(Date.now() + 25 * HOUR);
    expect(h.state.snapshot().claims.get(claim.id)).toMatchObject({ state: 'released' });
    expect(audits(h, 'agent_coordination.owner_offline_24h_release')).toHaveLength(1);
    expect((audits(h, 'agent_coordination.owner_offline_24h_release')[0]!.values as { payload: Record<string, unknown> }).payload)
      .toMatchObject({ claim_id: claim.id, reason: 'owner_offline_24h', previous_state: 'uncertain' });
    const owner = h.peers[0]!;
    expect(await h.service.claims.status(owner.id, owner.token, { claim_id: claim.id }))
      .toMatchObject({ state: 'released', uncertainty_reason: null, release_reason: 'owner_offline_24h' });
    expect(h.fake.inserts.filter((row) => row.table === schema.agentBusMessages)
      .map((row) => row.values as schema.AgentBusMessage)
      .filter((row) => row.targetSessionId === owner.id && decrypt(row.contentEnc, testKeyring()).includes('disconnected for more than 24 hours')))
      .toHaveLength(1);
  });

  it('releases a git claim of such an agent too', async () => {
    const { h, claim } = await held([{ kind: 'git', host_id: 1, common_dir: '/repo/.git', branch: 'main' }]);
    await h.service.reconcileOwned(Date.now() + 25 * HOUR);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('released');
  });

  it('leaves the claim of an agent offline for 23 h alone', async () => {
    const { h, claim } = await held();
    await h.service.reconcileOwned(Date.now() + 23 * HOUR);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
    expect(audits(h, 'agent_coordination.owner_offline_24h_release')).toHaveLength(0);
  });

  it('never touches a connected agent, however old its claim is', async () => {
    const { h, claim } = await held(undefined, false);
    await h.service.reconcileOwned(Date.now() + 48 * HOUR);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
    expect(audits(h, 'agent_coordination.owner_offline_24h_release')).toHaveLength(0);
  });

  it('is not the Director\'s to release a claim on anything but files and branches', async () => {
    const { h, claim } = await held([{ kind: 'remote', fqdn: 'lab.example.org', service: 'vm:cm-debian12' }]);
    await h.service.reconcileOwned(Date.now() + 25 * HOUR);
    expect(h.state.snapshot().claims.get(claim.id)?.state).toBe('uncertain');
  });
});
