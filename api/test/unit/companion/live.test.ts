import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CompanionLive,
  OWNED_TABLE_SCOPES,
  ScopeRevisions,
  daemonSessionAliases,
  chatChanges,
  ownedScopeChanges,
  portalEventsAdvanced,
  presenceScopes,
  publisherScopes,
  scopeAllowed,
  type CompanionLiveSources,
  type CompanionSocket,
} from '../../../src/services/companion/live.js';
import { EntityView, OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { UnauthorizedError } from '../../../src/http/errors.js';
import { CompanionChanges } from '../../../src/services/companion/changes.js';
import { cleanupOwnedPortalFixtures, fixture, token } from '../../helpers/owned-portal-fixture.js';

class Socket implements CompanionSocket {
  readyState = 1;
  bufferedAmount = 0;
  code?: number;
  frames: Array<{ type: string; scopes?: string[] }> = [];
  listeners = new Map<string, () => void>();
  send(raw: string) {
    this.frames.push(JSON.parse(raw));
  }
  close(code?: number) {
    this.code = code;
    this.readyState = 3;
    this.listeners.get('close')?.();
  }
  on(event: 'close' | 'error', listener: () => void) {
    this.listeners.set(event, listener);
  }
}

describe('companion live invalidations', () => {
  let hub: CompanionLive;
  let sources: CompanionLiveSources;
  let wake: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    sources = {
      subscribe: (listener) => { wake = listener; return () => {}; },
      authorize: vi.fn().mockResolvedValue(['agent_portal.read', 'hosts.activate_insecure']),
      revisions: vi.fn().mockResolvedValue({ agents: 'initial', approvals: 'initial' }),
    };
    hub = new CompanionLive(sources);
  });
  afterEach(async () => {
    await hub.stop();
    vi.useRealTimers();
  });
  async function connect(token = 'device') {
    const socket = new Socket();
    hub.attach(socket, token);
    await vi.advanceTimersByTimeAsync(60);
    return socket;
  }
  it('shares reconciliation, coalesces changes and never forwards publisher payloads', async () => {
    const first = new Socket();
    const second = new Socket();
    hub.attach(first, 'one');
    hub.attach(second, 'two');
    await vi.advanceTimersByTimeAsync(60);
    expect(sources.revisions).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++)
      wsPublisher.publish('agent_portal.sessions.changed', { session_id: 'private-session', text: 'secret' });
    await vi.advanceTimersByTimeAsync(60);
    expect(sources.revisions).toHaveBeenCalledTimes(2);
    expect(first.frames.at(-1)).toMatchObject({ type: 'changed', scopes: ['agents'] });
    expect(JSON.stringify(first.frames)).not.toMatch(/private-session|secret/);
    expect(first.frames).toEqual(second.frames);
  });
  it('tells only its own user which conversation of Iris Chat changed', async () => {
    const conversation = randomUUID(), users: Record<string, number> = { mine: 1, theirs: 2, viewer: 1 };
    sources.authorize = vi.fn().mockImplementation(async (who: string) => ({ userId: users[who], expiresAt: '2099-01-01T00:00:00Z', capabilities: who === 'viewer' ? ['admin.read'] : ['chat.use'] }));
    const [mine, theirs, viewer] = [await connect('mine'), await connect('theirs'), await connect('viewer')];
    const before = [mine, theirs, viewer].map((socket) => socket.frames.length);
    wsPublisher.publish('chat.changed', { conversation_id: conversation, user_id: 1 });
    await vi.advanceTimersByTimeAsync(60);
    expect(mine.frames.slice(before[0])).toMatchObject([{ type: 'changed', scopes: ['chat'], chats: [conversation] }]);
    expect(theirs.frames).toHaveLength(before[1]!);
    expect(viewer.frames).toHaveLength(before[2]!);
  });
  it('reconciles owner source changes without client polling', async () => {
    const socket = await connect();
    vi.mocked(sources.revisions).mockResolvedValue({ agents: 'offline', approvals: 'expired' });
    wake(); await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames.at(-1)).toMatchObject({ type: 'changed', scopes: ['me', 'agents', 'approvals'] });
  });
  it.each([
    'agent_portal.sessions.changed',
    'agent_messaging.message.changed',
  ])('pushes agent lifecycle and message invalidations for %s without waiting for a heartbeat', async type => {
    const socket = await connect();
    socket.frames = [];
    wsPublisher.publish(type, { session_id: 'private-id', text: 'private-message' });
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames).toEqual([expect.objectContaining({ type: 'changed', scopes: ['agents'] })]);
    expect(JSON.stringify(socket.frames)).not.toMatch(/private-id|private-message/);
  });
  it('delivers changes queued during an in-flight reconciliation', async () => {
    const socket = await connect();
    socket.frames = [];
    let complete!: (value: { agents: string; approvals: string }) => void;
    vi.mocked(sources.revisions).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    wsPublisher.publish('agent_portal.sessions.changed', {});
    await vi.advanceTimersByTimeAsync(60);
    wsPublisher.publish('agent_messaging.message.changed', {});
    complete({ agents: 'new-agent', approvals: 'initial' });
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames.filter(frame => frame.type === 'changed')).toHaveLength(2);
    expect(socket.frames.every(frame => frame.scopes?.includes('agents'))).toBe(true);
  });
  it.each([false, true])('refreshes remote conversation presence when only daemon health changes (host access %s)', async (hostAccess) => {
    vi.mocked(sources.authorize).mockResolvedValue(['agent_portal.read', ...(hostAccess ? ['admin.read'] : [])]);
    vi.mocked(sources.revisions).mockResolvedValue({ agents: 'unchanged', approvals: 'unchanged', hosts: 'online' });
    const socket = await connect();
    socket.frames = [];
    // An unbound queued/running daemon session has no Portal row whose own
    // presence changes. Its projected card still depends on daemon freshness.
    vi.mocked(sources.revisions).mockResolvedValue({ agents: 'unchanged', approvals: 'unchanged', hosts: 'offline' });
    wake(); await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames.at(-1)?.scopes).toContain('agents');
    expect(socket.frames.at(-1)?.scopes?.includes('hosts')).toBe(hostAccess);
  });
  it('filters scopes, notices role changes and closes a revoked device', async () => {
    vi.mocked(sources.authorize).mockResolvedValue(['hosts.activate_insecure']);
    const socket = await connect();
    expect(socket.frames.at(-1)?.scopes).toEqual(['me', 'approvals']);
    vi.mocked(sources.authorize).mockResolvedValue([]);
    wake(); await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames.at(-1)?.scopes).toEqual(['me']);
    vi.mocked(sources.authorize).mockRejectedValue(new UnauthorizedError());
    wake(); await vi.advanceTimersByTimeAsync(60);
    expect(socket.code).toBe(4001);
  });
  it('refreshes access windows on host changes even without admin.read', async () => {
    vi.mocked(sources.authorize).mockResolvedValue(['hosts.activate_insecure']);
    const socket = await connect();
    socket.frames = [];
    wsPublisher.publish('host.updated', { id: 42, api_key: 'private' });
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames.at(-1)).toMatchObject({ type: 'changed', scopes: ['approvals'] });
    expect(JSON.stringify(socket.frames)).not.toMatch(/private|api_key/);
  });
  it('refreshes closed or extended host and fleet windows within the existing approvals scope', async () => {
    vi.mocked(sources.authorize).mockResolvedValue(['hosts.activate_insecure']);
    const socket = await connect();
    for (const revision of ['host-extended', 'host-expired', 'fleet-opened', 'fleet-closed']) {
      socket.frames = [];
      vi.mocked(sources.revisions).mockResolvedValue({ agents: 'initial', approvals: revision });
      wake(); await vi.advanceTimersByTimeAsync(60);
      expect(socket.frames.find((frame) => frame.type === 'changed')).toMatchObject({ type: 'changed', scopes: ['me', 'approvals'] });
    }
  });
  it('invalidates rooms only for authorized devices and never sends message bodies', async () => {
    vi.mocked(sources.authorize).mockImplementation(async token => token === 'rooms' ? ['agent_messaging.read'] : ['agent_portal.read']);
    const reader = await connect('rooms');
    const other = await connect('direct');
    reader.frames = []; other.frames = [];
    wsPublisher.publish('agent_room_chat.changed', { room_id: 'private-room', content: 'private text' });
    await vi.advanceTimersByTimeAsync(60);
    expect(reader.frames).toEqual([expect.objectContaining({ type: 'changed', scopes: ['rooms'] })]);
    expect(other.frames).toEqual([]);
    expect(JSON.stringify(reader.frames)).not.toMatch(/private-room|private text/);
  });
  it('keeps an unchanged connection alive without reloading data', async () => {
    const socket = await connect();
    const changes = socket.frames.filter((f) => f.type === 'changed').length;
    await vi.advanceTimersByTimeAsync(15_100);
    expect(socket.frames.at(-1)?.type).toBe('ping');
    expect(socket.frames.filter((f) => f.type === 'changed')).toHaveLength(changes);
  });
  it('invalidates host readiness only for host-authorized devices without leaking data', async () => {
    vi.mocked(sources.authorize).mockResolvedValue(['admin.read']);
    const socket = await connect();
    wsPublisher.publish('host.daemon.changed', { host_id: 7, api_key: 'private' });
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames.at(-1)).toMatchObject({ type: 'changed', scopes: ['hosts'] });
    expect(JSON.stringify(socket.frames)).not.toMatch(/host_id|private/);
    vi.mocked(sources.authorize).mockResolvedValue([]);
    wake(); await vi.advanceTimersByTimeAsync(60);
    wsPublisher.publish('host.daemon.changed', {});
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames.at(-1)?.scopes).toEqual(['me']);
  });
  it('fails closed on an unavailable or hung authority', async () => {
    const socket = await connect();
    vi.mocked(sources.authorize).mockImplementation(() => new Promise(() => {}));
    wake();
    await vi.advanceTimersByTimeAsync(15_100);
    expect(socket.code).toBe(1013);
  });
  it('does no authority reads during ten quiet minutes while transport pings continue', async () => {
    const socket = await connect();
    vi.mocked(sources.authorize).mockClear(); vi.mocked(sources.revisions).mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sources.authorize).not.toHaveBeenCalled(); expect(sources.revisions).not.toHaveBeenCalled();
    expect(socket.frames.at(-1)?.type).toBe('ping');
  });
  it('closes exactly at credential expiry without waiting for a domain event', async () => {
    vi.mocked(sources.authorize).mockResolvedValue({ capabilities: ['agent_portal.read'], expiresAt: new Date(Date.now() + 1000).toISOString() });
    const socket = await connect();
    await vi.advanceTimersByTimeAsync(940);
    expect(socket.code).toBe(4001);
  });
  it('disconnects a slow reader and detaches all callbacks at shutdown', async () => {
    const socket = await connect();
    socket.bufferedAmount = 100_000;
    wsPublisher.publish('insecure.requested', {});
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.code).toBe(1013);
    await hub.stop();
    const count = socket.frames.length;
    wsPublisher.publish('settings.changed', {});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(socket.frames).toHaveLength(count);
  });
});

describe('companion room activity frames', () => {
  const ROOM = '22222222-2222-4222-8222-222222222222';
  let hub: CompanionLive;
  let active: Array<{ room_id: string; actors: Array<{ address_id: string; name: string; state: string }> }>;
  let caps: string[];
  let wake: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    active = [{ room_id: ROOM, actors: [{ address_id: 'a1', name: 'Builder', state: 'working' }] }];
    caps = ['agent_messaging.read'];
    hub = new CompanionLive({
      subscribe: (listener) => { wake = listener; return () => {}; },
      authorize: vi.fn(async () => caps),
      revisions: vi.fn().mockResolvedValue({ agents: 'a', approvals: 'a' }),
      roomActivity: vi.fn(async () => active),
    });
  });
  afterEach(async () => {
    await hub.stop();
    vi.useRealTimers();
  });
  const activity = (socket: Socket) =>
    socket.frames.filter((f) => f.type === 'room_activity') as unknown as Array<Record<string, unknown>>;
  it('renews an 8 second working frame while active and clears the room when work ends', async () => {
    const socket = new Socket();
    hub.attach(socket, 'device');
    await vi.advanceTimersByTimeAsync(60);
    expect(activity(socket)).toEqual([
      expect.objectContaining({ room_id: ROOM, ttl_s: 8, actors: [{ address_id: 'a1', name: 'Builder', state: 'working' }] }),
    ]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(activity(socket)).toHaveLength(2);
    active = [];
    await vi.advanceTimersByTimeAsync(4_000);
    expect(activity(socket).at(-1)).toMatchObject({ room_id: ROOM, actors: [], ttl_s: 0 });
    const count = activity(socket).length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(activity(socket)).toHaveLength(count);
    active = [{ room_id: ROOM, actors: [{ address_id: 'a1', name: 'Builder', state: 'working' }] }];
    wake();
    await vi.advanceTimersByTimeAsync(60);
    expect(activity(socket).at(-1)).toMatchObject({ room_id: ROOM, ttl_s: 8 });
  });
  it('never sends room activity without agent_messaging.read', async () => {
    caps = ['agent_portal.read'];
    const socket = new Socket();
    hub.attach(socket, 'device');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(activity(socket)).toEqual([]);
  });
});

describe('companion API 2 live fan-out (S1)', () => {
  const S1 = '11111111-1111-4111-8111-111111111111';
  const S2 = '33333333-3333-4333-8333-333333333333';
  const R1 = '44444444-4444-4444-8444-444444444444';
  const D1 = '55555555-5555-4555-8555-555555555555';
  const ALL_CAPS = ['agent_portal.read', 'agent_messaging.read', 'admin.read', 'hosts.activate_insecure', 'auth.read_metadata'];
  let hub: CompanionLive;
  let sources: CompanionLiveSources;
  let wake: (scopes?: readonly string[]) => void;
  let caps: Record<string, string[]>;
  beforeEach(() => {
    vi.useFakeTimers();
    caps = { device: ALL_CAPS };
    sources = {
      subscribe: (listener) => { wake = listener as typeof wake; return () => {}; },
      authorize: vi.fn(async (token: string | undefined) => caps[token ?? ''] ?? []),
      revisions: vi.fn().mockResolvedValue({ agents: 'a', approvals: 'a', hosts: 'a', quotas: 'a' }),
      sessionAliases: (ids) => (ids.includes(S1) ? [D1] : []),
    };
    hub = new CompanionLive(sources);
  });
  afterEach(async () => {
    await hub.stop();
    vi.useRealTimers();
  });
  async function connect(token = 'device') {
    const socket = new Socket();
    hub.attach(socket, token);
    await vi.advanceTimersByTimeAsync(60);
    socket.frames = [];
    return socket;
  }
  const changed = (socket: Socket) =>
    socket.frames.filter((f) => f.type === 'changed') as unknown as Array<{ scopes: string[]; sessions?: string[]; rooms?: string[] }>;

  it('maps admin event types to scopes; device changes wake only me', async () => {
    expect(publisherScopes('companion.devices.changed')).toEqual(['me']);
    expect(publisherScopes('agent_portal.sessions.changed')).toEqual(['agents', 'rooms']);
    expect(publisherScopes('agent_messaging.message.changed')).not.toContain('me');
    expect(publisherScopes('engine.state.changed')).toEqual(['agents', 'hosts', 'approvals', 'quotas']);
    for (const type of ['accounts.updated', 'accounts.login.updated', 'chatgpt.usage.updated', 'claude.usage.updated', 'quota.pace.updated', 'quota.policy.updated', 'quota.stops.changed', 'provider.scope.switch'])
      expect(publisherScopes(type)).toEqual(['quotas']);
    expect(publisherScopes('companion.other')).toEqual(['me', 'agents', 'approvals', 'hosts', 'rooms']);
    expect(publisherScopes('control_state.changed')).toEqual([]);
    const socket = await connect();
    wsPublisher.publish('companion.devices.changed', {});
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toEqual([expect.objectContaining({ scopes: ['me'] })]);
    socket.frames = [];
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket).flatMap((f) => f.scopes)).not.toContain('me');
  });

  it('adds a bounded, UUID-only session hint (with its daemon alias) for agents readers only', async () => {
    caps.portal = ['agent_portal.read'];
    caps.rooms = ['agent_messaging.read'];
    const socket = await connect();
    const portalOnly = await connect('portal');
    const roomsOnly = await connect('rooms');
    socket.frames = []; portalOnly.frames = [];
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S2 });
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toEqual([expect.objectContaining({ scopes: ['agents', 'rooms'], sessions: [S1, S2, D1].sort() })]);
    expect(changed(socket)[0]).not.toHaveProperty('rooms');
    expect(changed(portalOnly)).toEqual([expect.objectContaining({ scopes: ['agents'], sessions: [S1, S2, D1].sort() })]);
    expect(changed(roomsOnly)).toEqual([{ type: 'changed', scopes: ['rooms'], epoch: expect.any(String), sequence: expect.any(String), ts: expect.any(String) }]);
    socket.frames = [];
    for (let i = 0; i < 51; i++)
      wsPublisher.publish('agent_portal.sessions.changed', { session_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` });
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toHaveLength(1);
    expect(changed(socket)[0]).not.toHaveProperty('sessions');
  });

  it('drops the hint when a change of that scope has no id, keeps it across table-watch changes', async () => {
    const socket = await connect();
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    wake(['agents']);
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)[0]?.sessions).toEqual([D1, S1].sort());
    socket.frames = [];
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    wsPublisher.publish('agent_portal.sessions.changed', {});
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toHaveLength(1);
    expect(changed(socket)[0]).not.toHaveProperty('sessions');
    socket.frames = [];
    // Bus traffic and host events say nothing about transcripts: the session hint survives.
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    wsPublisher.publish('agent_messaging.message.changed', {});
    wsPublisher.publish('host.updated', {});
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)[0]?.sessions).toEqual([D1, S1].sort());
    expect(changed(socket)[0]).not.toHaveProperty('rooms');
    socket.frames = [];
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    wake();
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)[0]).not.toHaveProperty('sessions');
    socket.frames = [];
    // A portal event head advance no session cursor explains: the hint is dropped.
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    (wake as (scopes?: readonly string[], options?: { unknownSessions?: boolean | readonly string[] }) => void)(['agents'], { unknownSessions: true });
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)[0]).not.toHaveProperty('sessions');
    socket.frames = [];
    // An attributed advance hints its sessions, together with the published ones.
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S1 });
    (wake as (scopes?: readonly string[], options?: { unknownSessions?: boolean | readonly string[] }) => void)(['agents'], { unknownSessions: [S2.toUpperCase()] });
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)[0]?.sessions).toEqual([D1, S1, S2].sort());
  });

  it('adds a room hint from agent_room_chat.changed for room readers', async () => {
    const socket = await connect();
    wsPublisher.publish('agent_room_chat.changed', { room_id: R1 });
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toEqual([expect.objectContaining({ scopes: ['rooms'], rooms: [R1] })]);
    expect(changed(socket)[0]).not.toHaveProperty('sessions');
    socket.frames = [];
    wsPublisher.publish('agent_room_chat.changed', { room_id: R1 });
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: S2 });
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)[0]).toMatchObject({ rooms: [R1], sessions: [S2] });
    socket.frames = [];
    wsPublisher.publish('agent_room_chat.changed', { room_id: R1 });
    wsPublisher.publish('agent_messaging.message.changed', {});
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)[0]).not.toHaveProperty('rooms');
  });

  it('sends quotas only with admin.read and auth.read_metadata', async () => {
    caps.viewer = ['admin.read'];
    const full = await connect();
    const partial = await connect('viewer');
    full.frames = [];
    wsPublisher.publish('accounts.updated', {});
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(full)).toEqual([expect.objectContaining({ scopes: ['quotas'] })]);
    expect(changed(partial)).toEqual([]);
    vi.mocked(sources.revisions).mockResolvedValue({ agents: 'a', approvals: 'a', hosts: 'a', quotas: 'b' });
    wake(['me']);
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(full).at(-1)?.scopes).toEqual(['me', 'quotas']);
    expect(changed(partial).at(-1)?.scopes).toEqual(['me']);
  });

  it('never delivers an unknown scope', async () => {
    const socket = await connect();
    wake(['bogus', 'me']);
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toEqual([expect.objectContaining({ scopes: ['me'] })]);
    expect(scopeAllowed('bogus', ALL_CAPS)).toBe(false);
    expect(scopeAllowed('toString', ALL_CAPS)).toBe(false);
    expect(scopeAllowed('me', [])).toBe(true);
  });

  it('gives a pre-1.0 client (no auth.read_metadata) exactly its five scopes', async () => {
    caps.old = ['agent_portal.read', 'agent_messaging.read', 'admin.read', 'hosts.activate_insecure'];
    const socket = new Socket();
    hub.attach(socket, 'old');
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.frames[0]).toMatchObject({ type: 'hello', resync: true });
    expect(changed(socket)).toEqual([{ type: 'changed', scopes: ['me', 'agents', 'approvals', 'hosts', 'rooms'], epoch: expect.any(String), sequence: expect.any(String), ts: expect.any(String) }]);
  });

  it('advances per-scope revisions only for the mapped scope', async () => {
    const counters = new ScopeRevisions();
    vi.mocked(sources.revisions).mockImplementation(async () => ({
      agents: counters.value('e', 'agents'),
      approvals: counters.value('e', 'approvals'),
      hosts: counters.value('e', 'hosts'),
      quotas: counters.value('e', 'quotas'),
    }));
    const socket = await connect();
    counters.bump(['me']);
    wake(['me']);
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toEqual([expect.objectContaining({ scopes: ['me'] })]);
    socket.frames = [];
    counters.bump(['approvals']);
    wake(['approvals']);
    await vi.advanceTimersByTimeAsync(60);
    expect(changed(socket)).toEqual([expect.objectContaining({ scopes: ['approvals'] })]);
    expect(counters.value('e', 'approvals')).toBe('e:1');
    expect(counters.value('e', 'agents')).toBe('e:0');
  });
});

describe('owner table -> companion scope map (S1.1)', () => {
  type View = { size: number; all(): unknown[]; get(id: unknown): unknown };
  const view = (rows: Array<Record<string, unknown>> = []): View => ({
    size: rows.length,
    all: () => rows,
    get: (id) => rows.find((r) => r.id === id),
  });
  function fakeSnapshot(views: Record<string, View>, settings: Array<{ name: string; version: string }> = []) {
    return {
      table: (name: string) => (views[name] ??= view()),
      settings: { all: () => settings },
    } as unknown as OwnerStateSnapshot;
  }
  it.each(Object.entries(OWNED_TABLE_SCOPES))('%s wakes exactly its mapped scopes', (table, scopes) => {
    // Share every view except the changed table.
    const shared: Record<string, View> = {};
    const a = fakeSnapshot(shared), b = fakeSnapshot(new Proxy(shared, { get: (t, p: string) => (p === table ? view([{ id: 1 }]) : (t[p] ??= view())) }));
    expect([...ownedScopeChanges(a, b)].sort()).toEqual([...scopes].sort());
  });
  it('maps the documented tables', () => {
    expect(OWNED_TABLE_SCOPES).toMatchObject({
      adminUsers: ['me'],
      hostDaemonSessions: ['agents', 'hosts'],
      agentMessages: ['agents'],
      insecureAuthRequests: ['approvals', 'hosts'],
      agentBusMessages: ['rooms'],
      kimiUsageSnapshots: ['quotas'],
      authCanonicalHeads: ['quotas'],
    });
  });

  const device = { id: 'device', userId: 1, name: 'Pixel', tokenHash: 'h', readSyncProtocol: 1, pushProtocol: 1, notifications: 1, eventCursor: 10, roomChangeCursor: 0, visibleSessionId: null, visibleUntil: null, createdAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-01T00:00:00.000Z', expiresAt: '2999-01-01T00:00:00.000Z', revokedAt: null, pushTokenDigest: 'd' };
  function store() {
    return new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        companionDevices: [device],
        companionFollows: [{ deviceId: 'device', sessionId: 's1' }],
        versions: [
          { name: 'owner_portal_event_id', version: '1', updatedAt: device.createdAt },
          { name: 'quota_policy_claude', version: '{}', updatedAt: device.createdAt },
        ],
      } as unknown as StateSeed),
    );
  }
  function transition(mutate: (draft: ReturnType<OwnerStateStore['begin']>) => void) {
    const state = store();
    const before = state.snapshot();
    let result: string[] | undefined;
    state.subscribe((next, _persistence, changes) => {
      result = [...ownedScopeChanges(before, next, changes)].sort();
    });
    const draft = state.begin();
    mutate(draft);
    state.publish(draft.seal({ ...state.revision(), sequence: 1n }));
    expect(result).toEqual([...ownedScopeChanges(before, state.snapshot())].sort());
    return result;
  }
  it('keeps me quiet for push-cursor, token and visibility writes', () => {
    expect(transition((d) => d.upsert('companionDevices', { ...device, eventCursor: 11, roomChangeCursor: 4 } as never))).toEqual([]);
    expect(transition((d) => d.upsert('companionDevices', { ...device, notifications: 0 } as never))).toEqual(['me']);
    expect(transition((d) => d.upsert('companionDevices', { ...device, pushProtocol: 2 } as never))).toEqual(['me']);
  });
  it('diffs versions by key: owner_* heads never wake me, quota keys wake quotas', () => {
    const setting = (name: string, version: string) => ({ name, version, updatedAt: device.createdAt });
    // The owned portal announces a new transcript event only through its event head.
    expect(transition((d) => d.upsert('versions', setting('owner_portal_event_id', '2') as never))).toEqual(['agents']);
    expect(transition((d) => d.upsert('versions', setting('owner_room_change_seq', '9') as never))).toEqual(['rooms']);
    expect(transition((d) => d.upsert('versions', setting('owner_admin_event_id', '9') as never))).toEqual([]);
    expect(transition((d) => d.upsert('versions', setting('quota_policy_claude', '{"x":1}') as never))).toEqual(['me', 'quotas']);
    expect(transition((d) => d.upsert('versions', setting('claude_engine_disabled', '1') as never))).toEqual(['me', 'quotas']);
    expect(transition((d) => d.upsert('versions', setting('insecure_fleet_window_until', '2026') as never))).toEqual(['approvals', 'me']);
    expect(transition((d) => d.upsert('versions', setting('agent_portal_enabled', '1') as never))).toEqual(['me']);
  });
  it('names the conversations of Iris Chat that changed, each only to its user', () => {
    const chat = (id: string, userId: number, more = {}) => ({ id, userId, unread: 0, pinned: 0, ...more });
    const state = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        chatConversations: [chat('a', 1), chat('b', 2), chat('c', 1)], chatProjects: [{ id: 'p', userId: 1 }],
      } as unknown as StateSeed),
    );
    const step = (mutate: (draft: ReturnType<OwnerStateStore['begin']>) => void) => {
      const before = state.snapshot(), draft = state.begin();
      let told: Map<number, Set<string>> | undefined;
      const stop = state.subscribe((next, _persistence, changes) => { told = chatChanges(before, next, changes); });
      mutate(draft);
      state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
      stop();
      // The same without the list of changes.
      expect(chatChanges(before, state.snapshot())).toEqual(told);
      return Object.fromEntries([...told!].map(([user, ids]) => [user, [...ids].sort()]));
    };
    expect(step((d) => { d.upsert('chatConversations', chat('a', 1, { unread: 1 }) as never); d.upsert('chatConversations', chat('b', 2, { pinned: 1 }) as never); })).toEqual({ 1: ['a'], 2: ['b'] });
    expect(step((d) => { d.remove('chatConversations', 'c' as never); d.upsert('chatConversations', chat('d', 1) as never); })).toEqual({ 1: ['c', 'd'] });
    // A project is no conversation: the list is read again, no page.
    expect(step((d) => d.upsert('chatProjects', { id: 'p', userId: 1, name: 'x' } as never))).toEqual({ 1: [] });
    expect(step((d) => d.upsert('versions', { name: 'x', version: '1', updatedAt: device.createdAt } as never))).toEqual({});
  });
  it('attributes a portal event head advance to the sessions whose cursor moved', () => {
    const a = randomUUID(),
      b = randomUUID();
    const state = new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        versions: [{ name: 'owner_portal_event_id', version: '5', updatedAt: device.createdAt }],
        agentSessions: [{ id: a, portalEventCursor: 4 }, { id: b, portalEventCursor: 5 }],
      } as unknown as StateSeed),
    );
    const step = (mutate: (draft: ReturnType<OwnerStateStore['begin']>) => void) => {
      const before = state.snapshot(), draft = state.begin();
      mutate(draft);
      state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
      return portalEventsAdvanced(before, state.snapshot());
    };
    const head = (version: string) => ({ name: 'owner_portal_event_id', version, updatedAt: device.createdAt });
    expect(step((d) => d.upsert('agentSessions', { ...d.table('agentSessions').get(a)!, activity: {} } as never))).toBe(false);
    expect(step((d) => {
      d.upsert('agentSessions', { ...d.table('agentSessions').get(a)!, portalEventCursor: 6 } as never);
      d.upsert('versions', head('6') as never);
    })).toEqual([a]);
    // The head moved for a session that is gone: nothing to name.
    expect(step((d) => d.upsert('versions', head('7') as never))).toBe(true);
  });
  it('hints a progress event of the owned portal by its cursor alone: agents only, no publish, no rooms', async () => {
    const f = fixture({ receiverAttached: true });
    const published = vi.spyOn(wsPublisher, 'publish');
    const changes = new CompanionChanges(f.runtime);
    try {
      let previous = f.state.snapshot();
      const seen: Array<{ scopes: string[]; sessions: boolean | string[] }> = [];
      const unsubscribe = f.state.subscribe((next, _persistence, changes) => {
        seen.push({ scopes: [...ownedScopeChanges(previous, next, changes)].sort(), sessions: portalEventsAdvanced(previous, next, changes) });
        previous = next;
      });
      const source = changes.source;
      await f.portal.addEvent(f.id, { clientEventId: randomUUID(), type: 'progress', source: 'engine', payload: { summary: 'step' } }, { bridge: { token, hostId: 1 } });
      unsubscribe();
      expect(published.mock.calls.filter(([type]) => type.startsWith('agent_portal.'))).toEqual([]);
      expect(seen).toEqual([{ scopes: ['agents'], sessions: [f.id] }]);
      // The legacy SSE stream (`/companion/v1/events`) re-reads on the event head, too.
      expect(changes.source).toBe(source + 1);
    } finally {
      changes.close();
      published.mockRestore();
      await cleanupOwnedPortalFixtures();
    }
  });
  it('wakes me for a new follow, not for re-writing the same follow', () => {
    expect(transition((d) => d.upsert('companionFollows', { deviceId: 'device', sessionId: 's1' } as never))).toEqual([]);
    expect(transition((d) => d.upsert('companionFollows', { deviceId: 'device', sessionId: 's2' } as never))).toEqual(['me']);
  });
  it('classifies live row changes and reads daemon aliases by key with hundreds of unrelated agents', () => {
    const ids = Array.from({ length: 600 }, (_, i) => String(i));
    const setting = (name: string, version: string) => ({ name, version, updatedAt: device.createdAt });
    const follow = { deviceId: 'target', sessionId: '1' };
    const remoteFollow = { deviceId: 'target', daemonSessionId: 'd1' };
    const state = new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      agentSessions: ids.map(id => ({ id, portalEventCursor: 1 })),
      companionDevices: ids.map(id => ({ ...device, id })),
      companionFollows: [follow, ...ids.map(id => ({ deviceId: id, sessionId: id }))],
      companionDaemonFollows: [remoteFollow, ...ids.map(id => ({ deviceId: id, daemonSessionId: 'd' + id }))],
      hostDaemonPortalBindings: ids.map(id => ({ portalSessionId: id, daemonSessionId: 'd' + id })),
      versions: [setting('owner_portal_event_id', '1'), ...ids.map(id => setting('setting_' + id, 'unchanged'))],
    } as unknown as StateSeed));
    let previous = state.snapshot();
    const seen: Array<{ scopes: string[]; sessions: boolean | string[]; scans: number }> = [];
    state.subscribe((next, _persistence, changes) => {
      const scans = vi.spyOn(EntityView.prototype, 'all');
      try {
        const scopes = [...ownedScopeChanges(previous, next, changes)].sort();
        const sessions = portalEventsAdvanced(previous, next, changes);
        seen.push({ scopes, sessions, scans: scans.mock.calls.length });
      } finally {
        scans.mockRestore();
      }
      previous = next;
    });
    const publish = (write: (d: ReturnType<OwnerStateStore['begin']>) => void) => {
      const draft = state.begin();
      write(draft);
      state.publish(draft.seal({ ...state.revision(), sequence: state.revision().sequence + 1n }));
      return seen.at(-1);
    };
    expect(publish(d => {
      d.removeRow('companionDaemonFollows', remoteFollow);
      d.upsert('companionDaemonFollows', remoteFollow);
      d.upsert('companionFollows', follow);
      d.upsert('companionDevices', { ...d.table('companionDevices').get('1')!, eventCursor: 11 });
      d.upsert('versions', setting('setting_2', 'unchanged'));
    })).toEqual({ scopes: [], sessions: false, scans: 0 });
    expect(publish(d => {
      d.upsert('agentSessions', { ...d.table('agentSessions').get('1')!, portalEventCursor: 2 });
      d.upsert('versions', setting('owner_portal_event_id', '2'));
    })).toEqual({ scopes: ['agents'], sessions: ['1'], scans: 0 });
    expect(publish(d => {
      d.remove('agentSessions', '1');
      d.upsert('versions', setting('owner_portal_event_id', '3'));
      d.upsert('versions', setting('owner_room_change_seq', '1'));
      d.upsert('versions', setting('quota_policy_claude', '{}'));
      d.upsert('versions', setting('insecure_test', '1'));
    })).toEqual({ scopes: ['agents', 'approvals', 'me', 'quotas', 'rooms'], sessions: true, scans: 0 });
    expect(publish(d => d.upsert('companionDevices', { ...d.table('companionDevices').get('2')!, revokedAt: device.createdAt })))
      .toEqual({ scopes: ['me'], sessions: false, scans: 0 });
    expect(publish(d => d.removeRow('companionDaemonFollows', remoteFollow))).toEqual({ scopes: ['me'], sessions: false, scans: 0 });
    const scans = vi.spyOn(EntityView.prototype, 'all'), lookups = vi.spyOn(EntityView.prototype, 'get');
    try {
      expect(daemonSessionAliases(state.snapshot(), ['500', 'missing', '2'])).toEqual(['d500', 'd2']);
      expect(scans).not.toHaveBeenCalled();
      expect(lookups.mock.calls.map(([id]) => id)).toEqual(['500', 'missing', '2']);
    } finally {
      scans.mockRestore();
      lookups.mockRestore();
    }
  });
  it('routes owner presence by topic', () => {
    expect(presenceScopes('daemon')).toEqual(['agents', 'hosts']);
    expect(presenceScopes('provider')).toEqual(['agents', 'quotas']);
    expect(presenceScopes('receiver')).toEqual(['agents', 'rooms']);
  });
});

describe('device PATCH stays quiet when nothing changed (S1.4, S3)', () => {
  async function fixture(token: string | null) {
    const { ownerWorkerFixture } = await import('../../helpers/owner-worker.js');
    const { testKeyring, loadTestEnv } = await import('../../helpers/test-keyring.js');
    const { encrypt } = await import('../../../src/security/secret-box.js');
    const { CompanionDevices } = await import('../../../src/services/companion/devices.js');
    const keyring = testKeyring();
    const enc = token ? encrypt(token, keyring) : null;
    const f = await ownerWorkerFixture({
      adminUsers: [{ id: 1, active: 1, accessLevel: 'owner' }],
      companionDevices: [{ id: 'device', userId: 1, readSyncProtocol: 1, pushProtocol: 1, notifications: 1, revokedAt: null, expiresAt: '2999-01-01T00:00:00.000Z', pushTokenDigest: enc ? 'digest' : null }],
    } as unknown as StateSeed);
    Object.assign(f.db, { select: () => ({ from: () => ({ where: async () => [{ token: enc }] }) }) });
    const devices = new CompanionDevices({ db: f.db, env: loadTestEnv(), keyring } as never);
    return { f, devices };
  }
  it('skips the write and the publish for an unchanged FCM token, writes a new one', async () => {
    const { f, devices } = await fixture('fcm-token-a');
    const publish = vi.spyOn(wsPublisher, 'publish');
    await devices.patch('device', { fcm_token: 'fcm-token-a' });
    expect(f.runtime.execute).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalledWith('companion.devices.changed', expect.anything());
    await devices.patch('device', { fcm_token: 'fcm-token-b' });
    expect(f.runtime.execute).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith('companion.devices.changed', {});
    publish.mockRestore();
    await f.close();
  });
  it('treats a cleared token on a device without one as unchanged and writes push_protocol', async () => {
    const { f, devices } = await fixture(null);
    await devices.patch('device', { fcm_token: null });
    expect(f.runtime.execute).not.toHaveBeenCalled();
    await devices.patch('device', { push_protocol: 1 });
    expect(f.runtime.execute).not.toHaveBeenCalled();
    await devices.patch('device', { push_protocol: 2 });
    expect(f.runtime.execute).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.runtime.execute).mock.calls[0]![0]).toMatchObject({ kind: 'companion.settings', payload: { pushProtocol: 2, tokenChanged: false } });
    await f.close();
  });
});
