import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../src/db/client.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { ConnectionPresence, bindOwnerPresence } from '../../../src/control-plane/presence.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { scopedDatabase } from '../../../src/db/fresh-read.js';
import { registerCompanionRooms } from '../../../src/routes/companion/rooms.js';
import { CompanionDevices } from '../../../src/services/companion/devices.js';
import { AgentRoomChat } from '../../../src/services/agent-room-chat/index.js';
import { AgentPortalService } from '../../../src/services/agent-portal.js';
import type { RoomEvent } from '../../../src/services/agent-room-chat/contracts.js';
import { ForbiddenError, UnauthorizedError } from '../../../src/http/errors.js';
import { roleHasCapability } from '../../../src/security/capabilities.js';
import { registerCapabilityStack } from '../../helpers/capability-stack.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { RouteContext } from '../../../src/routes/index.js';

/**
 * Companion room directory in owner mode (production): the default view is pinned by a
 * snapshot, `view=live` filters before paging. No SQL: the owner snapshot is the source.
 */
const DEVICE = '0d0d0d0d-0000-4000-8000-000000000001';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const S = (n: number) => uuid(100 + n),
  A = (n: number) => uuid(200 + n);
const G1 = uuid(301),
  G2 = uuid(302),
  C1 = uuid(311),
  C2 = uuid(312),
  C3 = uuid(313),
  C4 = uuid(314),
  P1 = uuid(321);

const close: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const stop of close.splice(0)) await stop();
  vi.restoreAllMocks();
});

interface Options {
  /** Extra offline-only and online groups, for paging. */
  offlineGroups?: number;
  onlineGroups?: number;
  /** Adds C4, an `adjourning` conference with an online member. */
  adjourning?: boolean;
  coordinationOff?: boolean;
}
function seed(options: Options = {}) {
  const engines = ['codex', 'claude', 'grok'] as const;
  const sessions = engines.map((engine, i) => ({
    id: S(i + 1),
    hostId: 1,
    username: 'fixture',
    engine,
    endedAt: null,
    expiresAt: null,
    agentBusAddressId: A(i + 1),
    bindingGeneration: 1,
    launchName: `Agent ${i + 1}`,
    adapterCapabilities: { shared_room_chat_version: 1 },
  }));
  const addresses = engines.map((engine, i) => ({
    id: A(i + 1),
    hostId: 1,
    engine,
    address: `agent:${A(i + 1)}`,
    enabled: 1,
    archivedAt: null,
    currentSessionId: S(i + 1),
    bindingGeneration: 1,
    launchName: `Agent ${i + 1}`,
  }));
  const head = (lastAt: string | null, events = 0, mine = 0) => ({
    eventCount: events,
    lastAt,
    actorCounts: mine ? { 'admin:7': mine } : {},
  });
  const group = (id: string, slug: string, title: string, createdAt: string, roomHead: unknown) => ({
    id,
    slug,
    title,
    description: null,
    createdByAddressId: A(1),
    createdAt,
    updatedAt: createdAt,
    roomHead,
  });
  const sub = (topic: string, address: string) => ({
    id: randomUUID(),
    topic: 'group:' + topic,
    subscriberAddressId: address,
    createdAt: '2026-11-01T00:00:00.000Z',
  });
  const conference = (id: string, topic: string, status: string, deadlineAt: string, createdAt: string, roomHead: unknown) => ({
    id,
    ownerAddressId: A(3),
    ownerAdminId: null,
    topic,
    purpose: 'Purpose of ' + topic,
    status,
    maxMembers: 8,
    deadlineAt,
    createdAt,
    updatedAt: createdAt,
    roomHead,
  });
  const seat = (conferenceId: string, addressId: string, role: string) => ({
    id: randomUUID(),
    conferenceId,
    addressId,
    role,
    state: 'seated',
    leftAt: null,
    messageCount: 0,
  });
  const groups = [
    group(G1, 'online', 'Online group', '2026-11-01T00:00:00.000Z', head('2026-11-20T10:00:00.000Z', 3, 1)),
    group(G2, 'offline', 'Offline group', '2026-11-02T00:00:00.000Z', head('2026-11-25T10:00:00.000Z', 2)),
  ];
  const subscriptions = [sub('online', A(1)), sub('online', A(2)), sub('offline', A(2))];
  for (let i = 0; i < (options.offlineGroups ?? 0); i++) {
    const id = uuid(1000 + i);
    groups.push(group(id, 'off-' + i, 'Offline ' + i, '2026-10-01T00:00:00.000Z', head(`2026-10-0${1 + (i % 9)}T00:00:00.000Z`, 1)));
    subscriptions.push(sub('off-' + i, A(2)));
  }
  for (let i = 0; i < (options.onlineGroups ?? 0); i++) {
    const id = uuid(2000 + i);
    groups.push(
      group(id, 'on-' + i, 'Online ' + i, '2026-09-01T00:00:00.000Z', head(new Date(Date.UTC(2026, 8, 1) + i * 60_000).toISOString(), 1)),
    );
    subscriptions.push(sub('on-' + i, A(3)));
  }
  return {
    versions: [
      { name: 'agent_messaging_enabled', version: '1' },
      { name: 'agent_coordination_enabled', version: options.coordinationOff ? '0' : '1' },
    ],
    hosts: [
      {
        id: 1,
        fqdn: 'fixture',
        status: 'active',
        secure: 1,
        engines: 'codex,claude,grok,kimi',
        apiKey: 'fixture-host',
        expiresAt: null,
        insecureEnabledUntil: null,
        wrapperVersion: '0.9.129',
      },
    ],
    agentSessions: sessions,
    agentBusAddresses: addresses,
    agentBusGroups: groups,
    agentBusSubscriptions: subscriptions,
    agentBusConferences: [
      conference(C1, 'Live conference', 'open', '2099-01-01T00:00:00.000Z', '2026-11-03T00:00:00.000Z', head('2026-11-22T10:00:00.000Z', 1)),
      conference(C2, 'Adjourned conference', 'adjourned', '2099-01-01T00:00:00.000Z', '2026-11-04T00:00:00.000Z', head('2026-11-23T10:00:00.000Z', 1)),
      conference(C3, 'Expired conference', 'open', '2020-01-01T00:00:00.000Z', '2026-11-05T00:00:00.000Z', head('2026-11-24T10:00:00.000Z', 1)),
      ...(options.adjourning
        ? [conference(C4, 'Draining conference', 'adjourning', '2099-01-01T00:00:00.000Z', '2026-11-07T00:00:00.000Z', head('2026-11-21T10:00:00.000Z', 1))]
        : []),
    ],
    agentBusConferenceMembers: [
      seat(C1, A(3), 'owner'),
      seat(C1, A(2), 'participant'),
      seat(C2, A(1), 'owner'),
      seat(C3, A(3), 'owner'),
      ...(options.adjourning ? [seat(C4, A(1), 'owner')] : []),
    ],
    agentScopes: [
      { id: P1, scopeKey: 'project:fixture', kind: 'project', title: 'Fixture project', createdAt: '2026-11-06T00:00:00.000Z', updatedAt: '2026-11-06T00:00:00.000Z' },
    ],
    agentScopeMembers: [{ id: randomUUID(), scopeId: P1, sessionId: S(1), state: 'active' }],
    agentRoomReads: [{ roomId: G1, adminId: 7, readAt: '2026-11-19T00:00:00.000Z', unreadCount: 2 }],
    companionRoomPrefs: [{ deviceId: DEVICE, roomId: C1, mode: 'follow', updatedAt: '2026-11-01T00:00:00.000Z' }],
  };
}

/** Newest canonical event per room; bodies are cold SQL reads, stubbed here. */
const NEWEST: Record<string, RoomEvent> = {
  [G1]: {
    id: uuid(901),
    created_at: '2026-11-20T10:00:00.000Z',
    actor: 'agent:' + A(1),
    name: 'Agent 1',
    content: 'Line one\n\n' + 'word '.repeat(60),
    attachments: [],
    kind: 'chat',
  },
  [C1]: {
    id: uuid(902),
    created_at: '2026-11-22T10:00:00.000Z',
    actor: 'admin:7',
    name: 'Operator',
    content: 'Added Agent 2.',
    attachments: [],
    kind: 'membership',
  },
};
/** Fields the companion directory adds to every view (companion API 2). */
const ADDITIVE = ['member_count', 'online_count', 'working_count', 'last_event', 'my_mode'];
const strip = (room: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(room).filter(([key]) => !ADDITIVE.includes(key)));

async function fixture(
  role: 'owner' | 'viewer' = 'owner',
  options: Options & { portal?: 'working' | 'disabled' | 'failing' } = {},
) {
  const raw = {
    select: vi.fn(() => {
      throw new Error('Unexpected SQL read');
    }),
    transaction: vi.fn(() => {
      throw new Error('Unexpected SQL transaction');
    }),
  };
  const db = scopedDatabase(raw) as unknown as Database;
  const deadlines = new DeadlineQueue((error) => {
    throw error;
  });
  close.push(() => deadlines.close());
  const owner: OwnerRuntime = {
    state: new OwnerStateStore(
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed(options) as unknown as StateSeed),
    ),
    deadlines,
    assertOwner() {},
    execute: vi.fn(async () => {
      throw new Error('Unexpected owner write');
    }),
  };
  bindOwnerRuntime(db, owner);
  const presence = new ConnectionPresence(() => {});
  bindOwnerPresence(owner, presence);
  close.push(() => presence.close());
  // Agents 1 and 3 hold a live session connection; agent 2 is offline.
  for (const n of [1, 3])
    presence.attach({
      connectionId: randomUUID(),
      hostId: 1,
      username: 'fixture',
      scope: { topic: 'session', session_id: S(n), binding_generation: 1 } as never,
    });
  const newest = vi
    .spyOn(AgentRoomChat.prototype as unknown as { newestEvents(ids: string[]): Promise<Map<string, RoomEvent>> }, 'newestEvents')
    .mockImplementation(async (ids) => new Map(ids.flatMap((id) => (NEWEST[id] ? [[id, NEWEST[id]!] as const] : []))));
  vi.spyOn(AgentPortalService.prototype, 'isEnabled').mockResolvedValue(options.portal !== 'disabled');
  vi.spyOn(AgentPortalService.prototype, 'listAgentsSnapshot').mockImplementation(async () => {
    if (options.portal === 'failing') throw new Error('portal unavailable');
    return {
      generated_at: '2026-11-29T00:00:00.000Z',
      sessions: [
        { id: S(3), activity: { state: 'working' } },
        { id: S(1), activity: { state: 'idle' } },
      ],
    };
  });
  vi.spyOn(CompanionDevices.prototype, 'authenticate').mockImplementation(async (token, capability) => {
    if (token !== 'Bearer device') throw new UnauthorizedError('Device required');
    if (capability && !roleHasCapability(role, capability)) throw new ForbiddenError('Capability required');
    return { user: { id: 7, name: 'Operator', accessLevel: role }, device: { id: DEVICE } } as never;
  });
  const app = Fastify();
  close.push(() => app.close());
  await registerCapabilityStack(app, { role: null });
  const ctx = { db, env: loadTestEnv(), keyring: testKeyring() } as unknown as RouteContext;
  registerCompanionRooms(app, ctx);
  const get = async (query = '') => {
    const response = await app.inject({ url: '/companion/v1/rooms' + query, headers: { authorization: 'Bearer device' } });
    expect(response.statusCode).toBe(200);
    return response.json() as { enabled: boolean; rooms: Array<Record<string, unknown>>; has_more: boolean; next_offset: number | null };
  };
  return { app, get, raw, owner, newest, db };
}

describe('GET /companion/v1/rooms default view (plasmoid, 0.10.2 APKs)', () => {
  it('keeps the existing output unchanged', async () => {
    const { get } = await fixture();
    const out = await get();
    // Captured against the pre-SV4 code: the request without `view` stays byte-identical.
    expect(out).toMatchInlineSnapshot(`
      {
        "enabled": true,
        "has_more": false,
        "next_offset": null,
        "rooms": [
          {
            "created_at": "2026-11-02T00:00:00.000Z",
            "description": "",
            "id": "00000000-0000-4000-8000-000000000302",
            "kind": "group",
            "last_activity_at": "2026-11-25T10:00:00.000Z",
            "members": [
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "claude",
                "id": "00000000-0000-4000-8000-000000000202",
                "name": "Agent 2",
                "reachable": false,
                "role": "member",
                "session_id": "00000000-0000-4000-8000-000000000102",
              },
            ],
            "read_at": null,
            "status": "open",
            "title": "Offline group",
            "unread": 2,
          },
          {
            "created_at": "2026-11-05T00:00:00.000Z",
            "deadline_at": "2020-01-01T00:00:00.000Z",
            "description": "Purpose of Expired conference",
            "id": "00000000-0000-4000-8000-000000000313",
            "kind": "conference",
            "last_activity_at": "2026-11-24T10:00:00.000Z",
            "members": [
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "grok",
                "id": "00000000-0000-4000-8000-000000000203",
                "name": "Agent 3",
                "reachable": true,
                "role": "owner",
                "session_id": "00000000-0000-4000-8000-000000000103",
              },
            ],
            "owner_admin_id": null,
            "read_at": null,
            "status": "adjourned",
            "title": "Expired conference",
            "unread": 1,
          },
          {
            "created_at": "2026-11-04T00:00:00.000Z",
            "deadline_at": "2099-01-01T00:00:00.000Z",
            "description": "Purpose of Adjourned conference",
            "id": "00000000-0000-4000-8000-000000000312",
            "kind": "conference",
            "last_activity_at": "2026-11-23T10:00:00.000Z",
            "members": [
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "codex",
                "id": "00000000-0000-4000-8000-000000000201",
                "name": "Agent 1",
                "reachable": true,
                "role": "owner",
                "session_id": "00000000-0000-4000-8000-000000000101",
              },
            ],
            "owner_admin_id": null,
            "read_at": null,
            "status": "adjourned",
            "title": "Adjourned conference",
            "unread": 1,
          },
          {
            "created_at": "2026-11-03T00:00:00.000Z",
            "deadline_at": "2099-01-01T00:00:00.000Z",
            "description": "Purpose of Live conference",
            "id": "00000000-0000-4000-8000-000000000311",
            "kind": "conference",
            "last_activity_at": "2026-11-22T10:00:00.000Z",
            "members": [
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "grok",
                "id": "00000000-0000-4000-8000-000000000203",
                "name": "Agent 3",
                "reachable": true,
                "role": "owner",
                "session_id": "00000000-0000-4000-8000-000000000103",
              },
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "claude",
                "id": "00000000-0000-4000-8000-000000000202",
                "name": "Agent 2",
                "reachable": false,
                "role": "participant",
                "session_id": "00000000-0000-4000-8000-000000000102",
              },
            ],
            "owner_admin_id": null,
            "read_at": null,
            "status": "open",
            "title": "Live conference",
            "unread": 1,
          },
          {
            "created_at": "2026-11-01T00:00:00.000Z",
            "description": "",
            "id": "00000000-0000-4000-8000-000000000301",
            "kind": "group",
            "last_activity_at": "2026-11-20T10:00:00.000Z",
            "members": [
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "codex",
                "id": "00000000-0000-4000-8000-000000000201",
                "name": "Agent 1",
                "reachable": true,
                "role": "member",
                "session_id": "00000000-0000-4000-8000-000000000101",
              },
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "claude",
                "id": "00000000-0000-4000-8000-000000000202",
                "name": "Agent 2",
                "reachable": false,
                "role": "member",
                "session_id": "00000000-0000-4000-8000-000000000102",
              },
            ],
            "read_at": "2026-11-19T00:00:00.000Z",
            "status": "open",
            "title": "Online group",
            "unread": 2,
          },
          {
            "created_at": "2026-11-06T00:00:00.000Z",
            "description": "",
            "id": "00000000-0000-4000-8000-000000000321",
            "kind": "project",
            "last_activity_at": "2026-11-06T00:00:00.000Z",
            "members": [
              {
                "binding_generation": 1,
                "chat_capable": true,
                "engine": "codex",
                "id": "00000000-0000-4000-8000-000000000201",
                "name": "Agent 1",
                "reachable": true,
                "role": "member",
                "session_id": "00000000-0000-4000-8000-000000000101",
              },
            ],
            "read_at": null,
            "status": "open",
            "title": "Fixture project",
            "unread": 0,
          },
        ],
      }
    `);
  });
});

const ids = (out: { rooms: Array<Record<string, unknown>> }) => out.rooms.map((r) => r.id);
describe('GET /companion/v1/rooms with a named view', () => {
  it('returns the default rooms plus the companion fields for view=active', async () => {
    const { get, newest } = await fixture();
    const plain = await get();
    expect(newest).not.toHaveBeenCalled();
    const named = await get('?view=active');
    expect({ ...named, rooms: named.rooms.map(strip) }).toEqual(plain);
    for (const room of named.rooms) for (const key of ADDITIVE) expect(room).toHaveProperty(key);
  });
});

describe('GET /companion/v1/rooms?view=live', () => {
  it('lists only rooms that take messages and have an online non-operator member, newest activity first', async () => {
    const { get } = await fixture();
    const live = await get('?view=live');
    // G2: only an offline member. C2: adjourned. C3: deadline passed. P1, G1, C1 have an online member.
    expect(ids(live)).toEqual([C1, G1, P1]);
    expect(live).toMatchObject({ enabled: true, has_more: false, next_offset: null });
    const all = await get();
    expect(ids(all)).toEqual(expect.arrayContaining([G2, C2, C3]));
  });
  it('keeps an adjourning conference while it drains, and drops scope rooms while coordination is off', async () => {
    const draining = await fixture('owner', { adjourning: true });
    expect(ids(await draining.get('?view=live'))).toEqual([C1, C4, G1, P1]);
    const off = await fixture('owner', { coordinationOff: true });
    const all = await off.get('?view=all');
    expect(all.rooms.find((r) => r.id === P1)).toMatchObject({ status: 'disabled', online_count: 1 });
    expect(ids(await off.get('?view=live'))).toEqual([C1, G1]);
  });
  it('filters before paging, so every page is full', async () => {
    const { get } = await fixture('owner', { offlineGroups: 60, onlineGroups: 55 });
    const first = await get('?view=live');
    expect(first.rooms).toHaveLength(50);
    expect(first).toMatchObject({ has_more: true, next_offset: 50 });
    const second = await get('?view=live&offset=50');
    // 55 online groups + G1, C1, P1 = 58 live rooms.
    expect(second.rooms).toHaveLength(8);
    expect(second).toMatchObject({ has_more: false, next_offset: null });
    const seen = [...ids(first), ...ids(second)];
    expect(new Set(seen).size).toBe(58);
    const at = [...first.rooms, ...second.rooms].map((r) => String(r.last_activity_at));
    expect(at).toEqual([...at].sort().reverse());
    for (const room of [...first.rooms, ...second.rooms]) expect(room.online_count).toBeGreaterThan(0);
  });
  it('adds member, online and working counts, the newest event and the device mode', async () => {
    const { get } = await fixture();
    const rooms = new Map((await get('?view=all')).rooms.map((r) => [r.id, r]));
    expect(rooms.get(C1)).toMatchObject({
      member_count: 2,
      online_count: 1,
      working_count: 1,
      my_mode: 'follow',
      last_event: { id: uuid(902), at: '2026-11-22T10:00:00.000Z', author_name: 'Operator', kind: 'membership', snippet: 'Added Agent 2.' },
    });
    expect(rooms.get(G1)).toMatchObject({ member_count: 2, online_count: 1, working_count: 0, my_mode: 'default' });
    expect(rooms.get(G2)).toMatchObject({ member_count: 1, online_count: 0, working_count: 0, last_event: null });
    // A working member of a room that no longer takes messages does not count as working there.
    expect(rooms.get(C3)).toMatchObject({ online_count: 1, working_count: 0 });
    const snippet = (rooms.get(G1)!.last_event as { snippet: string }).snippet;
    expect(snippet.startsWith('Line one word word')).toBe(true);
    expect(Array.from(snippet).length).toBeLessThanOrEqual(120);
    expect(snippet.endsWith('…')).toBe(true);
  });
  it('gates the snippet on room-content access and keeps the metadata', async () => {
    const { get } = await fixture('viewer');
    const room = (await get('?view=live')).rooms.find((r) => r.id === C1)!;
    expect(room.last_event).toEqual({ id: uuid(902), at: '2026-11-22T10:00:00.000Z', author_name: 'Operator', kind: 'membership' });
  });
  it('never fails the directory on the activity source', async () => {
    const failing = await fixture('owner', { portal: 'failing' });
    const room = (await failing.get('?view=live')).rooms.find((r) => r.id === C1)!;
    expect(room).toMatchObject({ online_count: 1 });
    expect(room).not.toHaveProperty('working_count');
    const disabled = await fixture('owner', { portal: 'disabled' });
    expect((await disabled.get('?view=live')).rooms.find((r) => r.id === C1)).toMatchObject({ working_count: 0 });
  });
});

describe('room directory outside the companion', () => {
  it('keeps admin and agent-bridge lists free of the companion fields', async () => {
    const { db, newest } = await fixture();
    const service = new AgentRoomChat(db, loadTestEnv(), testKeyring(), {} as never);
    for (const view of ['active', 'all', 'live'] as const) {
      const out = await service.list({ adminId: 7, name: 'Operator' }, 0, view);
      for (const room of out.rooms) for (const key of ADDITIVE) expect(room).not.toHaveProperty(key);
    }
    expect(newest).not.toHaveBeenCalled();
  });
});
