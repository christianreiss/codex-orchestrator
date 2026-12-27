import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
import { registerHostDaemonRoutes } from '../../../src/routes/host-daemon.js';
import { createAgentMessagingService } from '../../../src/services/agent-messaging.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { daemonSettingsSchema } from '../../../src/services/host-daemon/policy.js';
import {
  agentEvents,
  hosts,
  type Host,
  versions,
  hostDaemons,
  hostDaemonSessions,
  hostDaemonOperations,
  agentPrompts,
} from '../../../src/db/schema.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { addRow, bridgeSession, busAddress, busMessage, changeRow, removeRow, storedRow } from '../../helpers/owner-rows.js';
import { DaemonOperations } from '../../../src/control-plane/streams/daemon-operations.js';
import { ownerPresence } from '../../../src/control-plane/presence.js';
import { requireOwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import type { OwnedTableName } from '../../../src/control-plane/state/catalog.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

describe('host daemon service decisions', () => {
  let fake: ReturnType<typeof createDbFake>, service: HostDaemonService, generation: string;
  /** The first row of a table as the owner holds it; `change` edits it through the owner. */
  const row = (name: OwnedTableName) => [...requireOwnerRuntime(fake).state.snapshot().table(name).all()][0] as any;
  const change = (name: OwnedTableName, patch: Record<string, unknown>) => {
    const first = row(name);
    return changeRow(fake, name, first.id ?? first.hostId ?? first.name, patch as never);
  };
  const request = () => ({
    host_id: 1,
    engine: 'codex' as const,
    cwd: '/tmp',
    title: 'Helper',
    prompt: 'Hello',
    client_message_id: randomUUID(),
  });
  const attachDaemon = () =>
    ownerPresence(requireOwnerRuntime(fake)).attach({
      hostId: 1,
      connectionId: 'daemon-socket',
      username: 'root',
      scope: { topic: 'daemon', native_instance_id: 'daemon' },
    });
  /** The owner half of the service; its admission rule guards every daemon command. */
  const daemon = () =>
    new DaemonOperations(
      { db: fake as unknown as RouteContext['db'], env: loadTestEnv(), keyring: testKeyring() },
      requireOwnerRuntime(fake),
    );
  beforeEach(async () => {
    fake = createDbFake(
      new Map<unknown, Record<string, unknown>[]>([
        [
          hosts,
          [
            storedRow(hosts, {
              id: 1,
              fqdn: 'daemon.test',
              apiKey: 'test-daemon-key',
              engines: 'codex,claude,grok,kimi',
              secure: 1,
              status: 'active',
              authDigest: 'test',
              claudeAuthDigest: 'test',
              grokAuthDigest: 'test',
              kimiAuthDigest: 'test',
            }),
          ],
        ],
        [versions, [{ name: 'agent_messaging_enabled', version: '1' }]],
      ]),
    );
    service = new HostDaemonService({
      db: fake as unknown as RouteContext['db'],
      env: loadTestEnv(),
      keyring: testKeyring(),
    });
    await service.configure(1, daemonSettingsSchema.parse({ enabled: true }));
    generation = (
      await service.connect(1, {
        instance_id: 'daemon',
        username: 'root',
        version: 'test',
        engines: ['codex', 'claude', 'grok', 'kimi'],
        error: null,
      })
    ).generation;
  });
  it('bounds Kimi starts and follow-up turns in UTF-8 bytes before queuing', async () => {
    const tooLarge = '界'.repeat(33_334);
    await expect(service.start({ ...request(), engine: 'kimi', prompt: tooLarge }, 'owner'))
      .rejects.toMatchObject({ status: 422, param: 'prompt', message: 'Kimi prompt exceeds 100000 UTF-8 bytes' });
    expect(fake.tables.get(hostDaemonOperations) ?? []).toHaveLength(0);
    const started = await service.start({ ...request(), engine: 'kimi', prompt: '😀'.repeat(25_000) }, 'owner');
    await change('hostDaemonSessions', { status: 'idle' });
    await expect(service.turn(started.session_id, tooLarge, randomUUID(), 'owner')).rejects.toThrow('100000 UTF-8 bytes');
    expect(fake.tables.get(hostDaemonOperations)).toHaveLength(1);
  });
  it.each([true, false])('changes only daemon enablement (%s), preserving settings under the lock', async (enabled) => {
    const settings = daemonSettingsSchema.parse({ enabled: true, username: 'worker', default_cwd: '/srv/work', max_parallel: 3, idle_minutes: 25, question_minutes: 120 });
    await change('hostDaemons', { settings: settings });
    await change('hostDaemons', { enabledAt: '2026-10-01T00:00:00Z' });
    await service.configureEnabled(1, enabled);
    // The fake records inserts but does not implement MySQL upserts.
    const write = fake.inserts.filter((entry) => entry.table === hostDaemons).at(-1)!;
    expect(write.values).toMatchObject({
      hostId: 1, settings: { ...settings, enabled },
      enabledAt: enabled ? '2026-10-01T00:00:00Z' : null,
    });
  });
  it('uses canonical daemon defaults for a newly registered host', async () => {
    await removeRow(fake, 'hostDaemons', 1);
    await service.configureEnabled(1, true);
    expect((await service.settings(1)).settings).toEqual({ ...daemonSettingsSchema.parse({ enabled: true }), resident_enabled: false });
    expect((await service.view(1)).health.reasons).toContain('installation_pending');
  });
  it('preserves residence under a legacy settings PUT, including execution disable', async () => {
    await change('hostDaemons', { settings: { ...daemonSettingsSchema.parse({ enabled: true }), resident_enabled: true } });
    const legacy = daemonSettingsSchema.parse({ enabled: false });
    expect(Object.hasOwn(legacy, 'resident_enabled')).toBe(false);
    await service.configure(1, legacy);
    const write = fake.inserts.filter((entry) => entry.table === hostDaemons).at(-1)!;
    expect(write.values).toMatchObject({settings:{enabled:false,resident_enabled:true}});
  });
  it('allows explicit residence disable without changing remote execution', async () => {
    await change('hostDaemons', { settings: { ...daemonSettingsSchema.parse({ enabled: true }), resident_enabled: true } });
    await service.configure(1, daemonSettingsSchema.parse({ enabled:true, resident_enabled:false }));
    const write = fake.inserts.filter((entry) => entry.table === hostDaemons).at(-1)!;
    expect(write.values).toMatchObject({settings:{enabled:true,resident_enabled:false}});
  });
  it('residence alone never admits remote execution or renews an execution deadline', async () => {
    await change('hostDaemons', { settings: daemonSettingsSchema.parse({enabled:false,resident_enabled:true}) });
    const view = await service.view(1);
    expect(view.resident_enabled).toBe(true);
    expect(view.health.state).toBe('disabled');
    await expect(service.start(request(),'owner')).rejects.toThrow('Host daemon is not available');
    await change('hostDaemons', { settings: daemonSettingsSchema.parse({enabled:true,resident_enabled:true,expires_at:'2026-01-01T00:00:00Z'}) });
    const expired = await service.settings(1);
    expect(expired.settings.enabled).toBe(false);
    expect(expired.settings.resident_enabled).toBe(true);
    expect(expired.settings.expires_at).toBe('2026-01-01T00:00:00Z');
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('preserves cwd precedence and resolves omitted %s cwd on the host', async (engine) => {
    const { cwd: _cwd, ...withoutCwd } = request();
    for (const cwd of [{}, { cwd: '' }]) {
      const start = await service.start({ ...withoutCwd, client_message_id: randomUUID(), engine, ...cwd }, 'owner');
      expect((await service.session(start.session_id)).cwd).toBe('');
    }
    await change('hostDaemons', { settings: { ...row('hostDaemons').settings, default_cwd: '/srv/work' } });
    const configured = await service.start({ ...withoutCwd, client_message_id: randomUUID(), engine }, 'owner');
    expect((await service.session(configured.session_id)).cwd).toBe('/srv/work');
    const explicit = await service.start({ ...request(), engine, cwd: '/opt/project' }, 'owner');
    expect((await service.session(explicit.session_id)).cwd).toBe('/opt/project');
  });
  // The chat list and the unread state follow this cursor; a message written without it stays invisible there.
  it('advances the portal cursor of the bound session with a message sent to a sleeping conversation', async () => {
    await addRow(fake, 'agentSessions', bridgeSession('native', 'fixture', row('hosts'), { cwd: '/home/worker' }));
    await addRow(fake, 'agentBusAddresses', busAddress('address', 1, { lastUpstreamSessionId: 'transcript', bindingGeneration: 2 }));
    const start = await service.start(request(), 'owner');
    const op = (await service.offer(1, generation))!;
    await service.accept(1, op.operation_id, op.claim_id);
    await service.bind(1, op.operation_id, op.claim_id, 'native', 'address');
    await service.complete(1, op.operation_id, op.claim_id, { status: 'completed', reply: 'Hello' });
    const session = () => requireOwnerRuntime(fake).state.snapshot().sessions.get('native')!;
    const before = session().portalEventCursor ?? 0;
    attachDaemon();
    const message = { deviceId: 'phone', content: 'Next step', author: 'Operator' };
    const turn = await service.turn(start.session_id, 'Next step', randomUUID(), undefined, message);
    const sent = (fake.tables.get(agentEvents) ?? []).filter((event) => event['clientEventId'] === `daemon:${turn.operation_id}`);
    expect(sent).toHaveLength(1);
    expect(session()).toMatchObject({ portalEventCursor: sent[0]!['id'], portalLastEventType: 'user_message' });
    expect(session().portalEventCursor).toBeGreaterThan(before);
  });
  it('refuses an offered launch once the daemon deadline has passed', async () => {
    await service.start(request(), 'owner');
    const operation = (await service.offer(1, generation))!;
    await change('hostDaemons', { settings: { ...row('hostDaemons').settings, expires_at: '2026-01-01T00:00:00Z' } });
    await expect(service.accept(1, operation.operation_id, operation.claim_id)).rejects.toThrow('No work slot');
    expect((await service.session(operation.session_id)).status).toBe('queued');
  });
  it('retains the registered native home for continuation without replacing explicit cwd', async () => {
    await addRow(fake, 'agentSessions', bridgeSession('native', 'fixture', row('hosts'), { cwd: '/home/worker' }));
    await addRow(fake, 'agentBusAddresses', busAddress('address', 1, { lastUpstreamSessionId: 'transcript', bindingGeneration: 2 }));
    for (const cwd of ['', '/opt/project']) {
      const start = await service.start({ ...request(), cwd }, 'owner');
      const op = (await service.offer(1, generation))!;
      await service.accept(1, op.operation_id, op.claim_id);
      await service.bind(1, op.operation_id, op.claim_id, 'native', 'address');
      expect((await service.session(start.session_id)).cwd).toBe(cwd || '/home/worker');
      await service.complete(1, op.operation_id, op.claim_id, { status: 'completed', reply: 'Hello' });
      await service.turn(start.session_id, 'Next', randomUUID());
      expect((await service.offer(1, generation))!.cwd).toBe(cwd || '/home/worker');
      // Finish this synthetic continuation before testing the next launch.
      const next = (await service.offer(1, generation))!;
      await service.accept(1, next.operation_id, next.claim_id);
      await service.complete(1, next.operation_id, next.claim_id, { status: 'completed', reply: 'Hello again' });
    }
  });
  it('admits daemon relays only for the configured service user on an enabled host', async () => {
    const messaging = createAgentMessagingService(
      fake as unknown as RouteContext['db'],
      loadTestEnv(),
      testKeyring(),
    );
    const input = {
      username: 'stranger:daemon',
      instanceId: randomUUID(),
      wrapperVersion: '0.9.42',
      capabilities: { host_daemon: true },
    };
    const host = fake.tables.get(hosts)![0] as Host;
    await expect(messaging.registerRelay(host, input)).rejects.toThrow('not enabled');
    input.username = 'root:daemon';
    const relay = await messaging.registerRelay(host, input);
    expect(relay).toMatchObject({ enabled: true, generation: 1 });
    const renewed = await messaging.registerRelay(host, { ...input, instanceId: randomUUID() });
    expect(renewed.relay_id).toBe(relay.relay_id);
    expect(renewed.generation).toBe(2);
    expect(renewed.relay_token).not.toBe(relay.relay_token);
    await change('hostDaemons', { settings: daemonSettingsSchema.parse({ enabled: false }) });
    await expect(messaging.registerRelay(host, input)).rejects.toThrow('not enabled');
  });
  async function running() {
    const start = await service.start(request(), 'agent:owner');
    const offer = (await service.offer(1, generation))!;
    await service.accept(1, offer.operation_id, offer.claim_id);
    return { ...start, ...offer };
  }
  it('serves operator configuration, start, transcript, follow-up and stop routes', async () => {
    const app = Fastify();
    // Capability/session middleware is tested by authorization-compatibility;
    // here use an authenticated operator to exercise the route contracts.
    app.decorate('requireAdmin', async (req: FastifyRequest) => {
      req.admin = { user: { id: 7 } } as FastifyRequest['admin'];
    });
    await registerHostDaemonRoutes(app, {
      db: fake as unknown as RouteContext['db'],
      env: loadTestEnv(),
      keyring: testKeyring(),
    });
    try {
      const list = await app.inject('/admin/host-daemons');
      expect(list.statusCode).toBe(200);
      expect(list.json().hosts[0].host_id).toBe(1);
      expect((await app.inject('/admin/hosts/1/daemon')).json().enabled).toBe(true);
      const configured = await app.inject({
        method: 'PUT',
        url: '/admin/hosts/1/daemon',
        payload: { enabled: true },
      });
      expect(configured.statusCode).toBe(200);
      const started = await app.inject({ method: 'POST', url: '/admin/daemon-sessions', payload: request() });
      expect(started.statusCode).toBe(202);
      const id = started.json().session_id;
      const detail = await app.inject(`/admin/daemon-sessions/${id}`);
      expect(detail.json()).toMatchObject({ owner: 'admin:7', status: 'queued' });
      await change('hostDaemonSessions', { status: 'idle', addressId: 'address' });
      await addRow(fake, 'agentBusAddresses', busAddress('address', 1, { lastUpstreamSessionId: 'transcript' }));
      const turn = await app.inject({
        method: 'POST',
        url: `/admin/daemon-sessions/${id}/messages`,
        payload: { prompt: 'Continue', client_message_id: randomUUID() },
      });
      expect(turn.statusCode).toBe(200);
      expect(turn.json().session_id).toBe(id);
      const stopped = await app.inject({ method: 'POST', url: `/admin/daemon-sessions/${id}/stop` });
      expect(stopped.json().status).toBe('closed');
      expect(stopped.json().operations.every((op: { status: string }) => op.status === 'canceled')).toBe(
        true,
      );
      await change('versions', { version: '0' });
      const disabledSpawn = await app.inject({
        method: 'POST',
        url: `/host/agent-sessions/${randomUUID()}/agent-messaging/spawn`,
        payload: request(),
      });
      expect(disabledSpawn.statusCode).toBe(503);
      expect(disabledSpawn.json().message).toContain('disabled');
    } finally {
      await app.close();
    }
  });
  it.each(['codex', 'claude', 'grok', 'kimi'] as const)(
    'starts %s with immutable results and retry keys',
    async (engine) => {
      const input = { ...request(), engine };
      const start = await service.start(input, 'agent:owner');
      expect(await service.start(input, 'agent:owner')).toEqual(start);
      await expect(service.start({ ...input, prompt: 'Changed' }, 'agent:owner')).rejects.toThrow(
        'Idempotency',
      );
      await expect(service.session(start.session_id, 'agent:stranger')).rejects.toThrow('creating agent');
      const offer = (await service.offer(1, generation))!;
      expect(offer).toMatchObject({ prompt: 'Hello', engine, upstream_session_id: '' });
      expect(await service.offer(1, generation)).toEqual(offer);
      await expect(service.accept(1, offer.operation_id, 'wrong')).rejects.toThrow('claim');
      await service.accept(1, offer.operation_id, offer.claim_id);
      expect(await service.accept(1, offer.operation_id, offer.claim_id)).toEqual({ accepted: true });
      const result = { status: 'completed' as const, reply: 'Done' };
      await service.complete(1, offer.operation_id, offer.claim_id, result);
      await service.complete(1, offer.operation_id, offer.claim_id, result);
      const session = await service.session(start.session_id);
      expect(session.status).toBe('idle');
      expect(session.operations[0]).toMatchObject({ result });
      expect(session.operations[0]).not.toHaveProperty('promptEnc');
      await expect(
        service.complete(1, offer.operation_id, offer.claim_id, { ...result, reply: 'Changed' }),
      ).rejects.toThrow('already stored');
    },
  );
  it('requires durable acceptance and preserves ambiguous outcomes', async () => {
    await service.start(request(), 'owner');
    const op = (await service.offer(1, generation))!;
    await expect(
      service.complete(1, op.operation_id, op.claim_id, { status: 'completed', reply: '' }),
    ).rejects.toThrow('not accepted');
    await service.complete(1, op.operation_id, op.claim_id, {
      status: 'unknown',
      reply: 'Lost acceptance reply',
    });
    expect((await service.session(op.session_id)).status).toBe('unknown');
  });
  it('resumes only a bound native transcript and deduplicates follow-up turns', async () => {
    const op = await running();
    await expect(service.turn(op.session_id, 'Next', 'next')).rejects.toThrow('busy');
    await expect(service.bind(1, op.operation_id, 'wrong', 'native', 'address')).rejects.toThrow('binding');
    await service.bind(1, op.operation_id, op.claim_id, 'native', 'address');
    await service.complete(1, op.operation_id, op.claim_id, { status: 'completed', reply: 'Hello' });
    await expect(service.turn(op.session_id, 'Next', 'next')).rejects.toThrow('Native transcript missing');
    await addRow(fake, 'agentBusAddresses', busAddress('address', 1, { lastUpstreamSessionId: 'transcript', bindingGeneration: 2 }));
    const next = await service.turn(op.session_id, 'Next', 'next');
    expect(await service.turn(op.session_id, 'Next', 'next')).toEqual(next);
    await expect(service.turn(op.session_id, 'Changed', 'next')).rejects.toThrow('Idempotency');
    expect((await service.session(op.session_id)).address).toBe('agent:address');
  });
  it('keeps process stop pending and rejects stale timeout observations', async () => {
    const op = await running();
    await service.stop(op.session_id, undefined, { status: 'idle', lastActivityAt: 'old' });
    expect((await service.session(op.session_id)).status).toBe('running');
    expect((await service.stop(op.session_id)).status).toBe('stopping');
    expect((await service.heartbeat(1, generation, ['codex'], null)).stop).toEqual([op.session_id]);
    await service.complete(1, op.operation_id, op.claim_id, { status: 'stopped', reply: '' });
    expect((await service.stop(op.session_id)).status).toBe('closed');
  });
  it('blocks unavailable hosts and reports their health', async () => {
    await expect(service.host(99)).rejects.toThrow('not found');
    await expect(service.session('missing')).rejects.toThrow('not found');
    await expect(service.start({ ...request(), cwd: 'relative' }, 'owner')).rejects.toThrow('absolute');
    await change('hosts', { status: 'disabled' });
    expect((await service.view(1)).health.reasons).toContain('host_access_blocked');
    expect(() => daemon().eligible(1)).toThrow('available');
    await change('hosts', { status: 'active' });
    await change('versions', { version: '0' });
    expect((await service.view(1)).health.reasons).toContain('messaging_or_api_disabled');
    expect(() => daemon().eligible(1)).toThrow('disabled');
  });
  it('accepts a daemon after its settings without a lifetime were stored twice', async () => {
    const { settings, runtime } = await service.settings(1);
    await service.configure(1, settings);
    await service.configure(1, settings);
    expect(row('hostDaemons').settings).not.toHaveProperty('migration');
    await expect(service.connect(1, runtime!)).resolves.toBeDefined();
  });
  it('connects, reports green health and starts while the fleet switch is on', async () => {
    attachDaemon();
    expect((await service.view(1)).health.state).toBe('green');
    expect(daemon().eligible(1)).toBeDefined();
    const runtime = (await service.settings(1)).runtime!;
    await expect(service.connect(1, runtime)).resolves.toHaveProperty('generation');
    await expect(service.start(request(), 'agent:owner')).resolves.toHaveProperty('session_id');
  });
  it('still blocks insecure hosts outside their allowed window', async () => {
    await change('hosts', { secure: 0 });
    await change('hosts', { insecureEnabledUntil: null });
    expect((await service.view(1)).health.reasons).toContain('insecure_window_closed');
    expect((await service.view(1)).health.state).toBe('yellow');
    expect(() => daemon().eligible(1)).toThrow('window is closed');
    // A running daemon keeps its connection, so accepted work can still finish.
    expect(daemon().eligible(1, undefined, true)).toBeDefined();
    await change('hosts', { insecureEnabledUntil: new Date(Date.now() + 60_000) });
    expect(daemon().eligible(1)).toBeDefined();
  });
  it('checks service identity and rejects stale transport generations', async () => {
    attachDaemon();
    const runtime = (await service.settings(1)).runtime!;
    await expect(service.connect(1, { ...runtime, username: 'stranger' })).rejects.toThrow('service user');
    await expect(service.connect(1, { ...runtime, instance_id: 'other' })).rejects.toThrow('Another daemon');
    await expect(service.heartbeat(1, 'stale', [], null)).rejects.toThrow('generation');
    await service.start(request(), 'owner');
    await expect(service.offer(1, 'stale')).rejects.toThrow('generation');
    await service.disconnect(1, 'stale');
    expect((await service.settings(1)).runtime?.connected).toBe(true);
    const before = Date.now();
    await service.disconnect(1, generation);
    const gone = (await service.settings(1)).runtime;
    expect(gone?.connected).toBe(false);
    // From now on it tells when the daemon was last there.
    expect(Date.parse(gone!.heartbeat_at)).toBeGreaterThanOrEqual(before);
  });
  it('expires queued work and retires content while preserving retry tombstones', async () => {
    const op = await service.start(request(), 'owner');
    await change('hostDaemonOperations', { createdAt: new Date(Date.now() - 601_000).toISOString() });
    await service.sweep(1);
    expect((await service.session(op.session_id)).operations[0]!.status).toBe('expired');
    await change('hostDaemonSessions', { lastActivityAt: '2000-01-01T00:00:00Z' });
    await service.sweep(1);
    expect(fake.tables.get(hostDaemonOperations)![0]).toMatchObject({
      status: 'retired',
      promptEnc: '',
      resultEnc: null,
      claimId: null,
    });
    expect(row('hostDaemonOperations').clientKey).toBeTruthy();
    const writes = fake.updates.filter(update => update.table === hostDaemonOperations).length;
    for (let i = 0; i < 10; i++) await service.sweep(1);
    expect(fake.updates.filter(update => update.table === hostDaemonOperations)).toHaveLength(writes);
  });
  it('preserves questions until their deadline', async () => {
    const op = await running();
    await service.bind(1, op.operation_id, op.claim_id, 'native', 'address');
    await addRow(fake, 'agentPrompts', storedRow(agentPrompts, {
      id: 'question', sessionId: 'native', questionEnc: '', createdAt: new Date().toISOString(),
    }) as never);
    await service.complete(1, op.operation_id, op.claim_id, { status: 'completed', reply: 'Question?' });
    expect((await service.session(op.session_id)).status).toBe('waiting');
    await service.sweep(1);
    expect((await service.session(op.session_id)).status).toBe('waiting');
    await change('agentPrompts', { createdAt: new Date(Date.now() - 86_401_000).toISOString() });
    await service.sweep(1);
    expect((await service.session(op.session_id)).status).toBe('closed');
  });
  it('retires bounded batches without losing progress or touching active work', async () => {
    fake.tables.set(hostDaemonSessions, [{ id: 'old', hostId: 1, status: 'closed', lastActivityAt: '2000-01-01T00:00:00Z' }]);
    fake.tables.set(hostDaemonOperations, Array.from({ length: 501 }, (_, i) => ({
      id: String(i).padStart(4, '0'), hostId: 1, sessionId: 'old', status: 'completed', promptEnc: 'content', resultEnc: 'result', claimId: 'claim',
    })).concat([{ id: 'active', hostId: 1, sessionId: 'old', status: 'running', promptEnc: 'active', resultEnc: 'result', claimId: 'claim' }]));
    fake.syncOwner();
    await service.sweep(1);
    expect(fake.tables.get(hostDaemonOperations)!.filter(op => op.status === 'retired')).toHaveLength(500);
    await service.sweep(1);
    expect(fake.tables.get(hostDaemonOperations)!.filter(op => op.status === 'retired')).toHaveLength(501);
    expect(fake.tables.get(hostDaemonOperations)!.find(op => op.id === 'active')).toMatchObject({ status: 'running', promptEnc: 'active' });
    const writes = fake.updates.length;
    await service.sweep(1);
    expect(fake.updates).toHaveLength(writes);
  });
  it('rechecks operation status before scrubbing a selected batch', async () => {
    fake.tables.set(hostDaemonSessions, [{ id: 'old', hostId: 1, status: 'unknown', lastActivityAt: '2000-01-01T00:00:00Z' }]);
    fake.tables.set(hostDaemonOperations, [{ id: 'op', hostId: 1, sessionId: 'old', status: 'unknown', promptEnc: 'preserve' }]);
    fake.syncOwner();
    const owner = requireOwnerRuntime(fake);
    const execute = owner.execute.bind(owner);
    const sweep = vi.spyOn(owner, 'execute').mockImplementationOnce(async (command) => {
      await change('hostDaemonOperations', { status: 'running' });
      return execute(command);
    });
    await service.sweep(1);
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(fake.tables.get(hostDaemonOperations)![0]).toMatchObject({ status: 'running', promptEnc: 'preserve' });
  });
  it('binds peer resumes and ignores receipts for older turns', async () => {
    const op = await running();
    expect(await service.bindPeer(1, 'native', 'missing')).toBe(false);
    await service.bind(1, op.operation_id, op.claim_id, 'native', 'address');
    expect(await service.bindPeer(1, 'resumed', 'address')).toBe(true);
    await change('hostDaemonSessions', { activeMessageId: 'current' });
    await addRow(fake, 'agentBusMessages', busMessage('old', 'address', { status: 'completed' }));
    await addRow(fake, 'agentBusMessages', busMessage('current', 'address', { status: 'accepted' }));
    await service.peerFinished(1, op.session_id, 'old');
    expect((await service.session(op.session_id)).status).toBe('running');
    await expect(service.peerFinished(1, op.session_id, 'current')).rejects.toThrow('still active');
    await changeRow(fake, 'agentBusMessages', 'current', { status: 'completed' });
    await service.peerFinished(1, op.session_id, 'current');
    expect((await service.session(op.session_id)).status).toBe('idle');
    expect((await service.settings(1)).settings.enabled).toBe(true);
    expect(row('hostDaemons').runtime).toBeTruthy();
  });
  it('frees a session whose process ended without an outcome after the grace', async () => {
    const op = await running();
    await service.bind(1, op.operation_id, op.claim_id, 'native', 'address');
    await change('hostDaemonSessions', { activeMessageId: 'lost' });
    await addRow(fake, 'agentBusMessages', busMessage('lost', 'address', { status: 'accepted', leaseOwner: 'relay:r:1' }));
    const start = Date.now(), clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(start);
      await expect(service.peerFinished(1, op.session_id, 'lost')).rejects.toThrow('still active');
      clock.mockReturnValue(start + 299_000);
      await expect(service.peerFinished(1, op.session_id, 'lost')).rejects.toThrow('still active');
      clock.mockReturnValue(start + 300_000);
      await service.peerFinished(1, op.session_id, 'lost');
    } finally {
      clock.mockRestore();
    }
    expect(requireOwnerRuntime(fake).state.snapshot().messages.get('lost')).toMatchObject({ status: 'ambiguous', lastErrorCode: 'relay_instance_lost' });
    expect(row('hostDaemonSessions')).toMatchObject({ status: 'unknown', activeMessageId: null });
  });
});
