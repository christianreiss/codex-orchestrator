import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../src/db/client.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { OwnerStateSnapshot, OwnerStateStore } from '../../../src/control-plane/state/store.js';
import { bindOwnerRuntime, type OwnerRuntime } from '../../../src/control-plane/state/runtime.js';
import { ConnectionPresence, bindOwnerPresence } from '../../../src/control-plane/presence.js';
import { DeadlineQueue } from '../../../src/control-plane/deadlines.js';
import { scopedDatabase } from '../../../src/db/fresh-read.js';
import { AgentRoomChat } from '../../../src/services/agent-room-chat/index.js';
import { OwnedRoomChat } from '../../../src/services/agent-room-chat/owned.js';
import type { RoomEvent } from '../../../src/services/agent-room-chat/contracts.js';
import { ForbiddenError } from '../../../src/http/errors.js';
import { createAgentMessagingService } from '../../../src/services/agent-messaging.js';
import {
  clearExternalRoomIndex,
  setExternalRoomEntry,
} from '../../../src/services/external-clients/room-index.js';
import { EXTERNAL_ROOM_CONTENT_MAX_CHARS, ExternalBridge, stampExternalContent } from '../../../src/services/external-clients/bridge.js';
import { ExternalClientsService, parseRoomRequest } from '../../../src/services/external-clients/index.js';
import { SERVER_ADDRESS_ID } from '../../../src/services/agent-messaging/groups.js';
import type { ExternalClient } from '../../../src/db/schema.js';
import type { MessageDelivery } from '../../../src/services/agent-messaging/types.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

/**
 * External clients in shared chat rooms (docs/external-clients.md → Chat rooms):
 * the admin-set project view seats the client in that project's room, nothing else,
 * and the seat goes as soon as the view, the client or its enablement goes.
 */
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WRAPPER_SESSION = uuid(101),
  WRAPPER_ADDRESS = uuid(201),
  EXT_SESSION = uuid(102),
  EXT_ADDRESS = uuid(202),
  CLIENT = uuid(401);
const P_REPO = uuid(301),
  P_BOUND = uuid(302),
  P_OTHER = uuid(303),
  H_SCOPE = uuid(304);
const TOKEN = 'private-fixture-token';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const KEY = 'a'.repeat(64),
  BOUND_KEY = 'b'.repeat(64),
  OTHER_KEY = 'c'.repeat(64);

const close: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const stop of close.splice(0)) await stop();
  clearExternalRoomIndex();
  vi.restoreAllMocks();
});

function seed() {
  const session = (id: string, hostId: number, engine: string, addressId: string, name: string) => ({
    id,
    hostId,
    username: 'fixture',
    engine,
    endedAt: null,
    expiresAt: null,
    agentBusAddressId: addressId,
    bindingGeneration: 1,
    launchName: name,
    adapterCapabilities: { shared_room_chat_version: 1 },
    bridgeTokenHash: hash(TOKEN),
    hostAuthFingerprint: hash(`fixture-${hostId}`),
    bridgeExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const address = (id: string, hostId: number, engine: string, sessionId: string, name: string) => ({
    id,
    hostId,
    engine,
    address: `agent:${id}`,
    enabled: 1,
    archivedAt: null,
    currentSessionId: sessionId,
    bindingGeneration: 1,
    launchName: name,
  });
  const scope = (id: string, scopeKey: string, kind: string, title: string) => ({
    id,
    scopeKey,
    kind,
    title,
    sequence: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
  });
  const host = (id: number, fqdn: string, internalRole: string | null, engines: string) => ({
    id,
    fqdn,
    status: 'active',
    secure: 1,
    engines,
    apiKey: `fixture-${id}`,
    expiresAt: null,
    insecureEnabledUntil: null,
    wrapperVersion: '0.9.129',
    internalRole,
  });
  return {
    versions: [
      { name: 'agent_messaging_enabled', version: '1' },
      { name: 'agent_coordination_enabled', version: '1' },
    ],
    hosts: [host(1, 'fixture', null, 'codex,claude,grok,kimi'), host(2, 'external.internal', 'external', 'external')],
    agentSessions: [
      session(WRAPPER_SESSION, 1, 'claude', WRAPPER_ADDRESS, 'Wrapper'),
      session(EXT_SESSION, 2, 'external', EXT_ADDRESS, 'Ruth'),
    ],
    agentBusAddresses: [
      address(WRAPPER_ADDRESS, 1, 'claude', WRAPPER_SESSION, 'Wrapper'),
      address(EXT_ADDRESS, 2, 'external', EXT_SESSION, 'Ruth'),
    ],
    agentScopes: [
      scope(P_REPO, `repo:${KEY}`, 'project', '/home/someone/src/tower'),
      scope(P_BOUND, 'project:tower', 'project', 'tower'),
      scope(P_OTHER, `repo:${OTHER_KEY}`, 'project', '/srv/other'),
      scope(H_SCOPE, 'host:1', 'host', 'fixture'),
    ],
    agentScopeBindings: [{ repositoryKey: `repo:${BOUND_KEY}`, projectSlug: 'tower', updatedAt: '2026-12-01T00:00:00.000Z' }],
    agentScopeMembers: [
      { id: randomUUID(), scopeId: P_REPO, sessionId: WRAPPER_SESSION, state: 'active' },
      { id: randomUUID(), scopeId: H_SCOPE, sessionId: WRAPPER_SESSION, state: 'active' },
    ],
  };
}

function fixture() {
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
    state: new OwnerStateStore(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, seed() as unknown as StateSeed)),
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
  const env = loadTestEnv(),
    keyring = testKeyring();
  const chat = new AgentRoomChat(db, env, keyring, createAgentMessagingService(db, env, keyring));
  return { owned: new OwnedRoomChat(chat), owner };
}

const client = (over: Partial<ExternalClient> = {}) =>
  ({
    id: CLIENT,
    name: 'Ruth',
    description: 'Tower',
    trust: 'operator',
    enabled: 1,
    addressId: EXT_ADDRESS,
    projectRepositoryKey: KEY,
    ...over,
  }) as ExternalClient;

const memberIds = (owned: OwnedRoomChat, id: string) => owned.room(owned.snapshot(), id).members.map((m) => m.id);
const externalSession = (owned: OwnedRoomChat) => owned.snapshot().sessions.get(EXT_SESSION)!;

describe('external client project room seat', () => {
  it('has no seat without a project view', () => {
    const { owned } = fixture();
    expect(memberIds(owned, P_REPO)).toEqual([WRAPPER_ADDRESS]);
    expect(() => owned.room(owned.snapshot(), P_REPO, externalSession(owned))).toThrow(ForbiddenError);
  });

  it('sits in its project room only, never the host room or another project', () => {
    const { owned } = fixture();
    setExternalRoomEntry(client());
    expect(memberIds(owned, P_REPO)).toEqual([WRAPPER_ADDRESS, EXT_ADDRESS]);
    expect(memberIds(owned, P_OTHER)).toEqual([]);
    expect(memberIds(owned, H_SCOPE)).toEqual([WRAPPER_ADDRESS]);
    expect(() => owned.room(owned.snapshot(), P_OTHER, externalSession(owned))).toThrow(ForbiddenError);
    expect(() => owned.room(owned.snapshot(), H_SCOPE, externalSession(owned))).toThrow(ForbiddenError);
    const member = owned.room(owned.snapshot(), P_REPO).members.find((m) => m.id === EXT_ADDRESS)!;
    expect(member).toMatchObject({ engine: 'external', chat_capable: true });
  });

  it('follows a project binding to the bound project room', () => {
    const { owned } = fixture();
    setExternalRoomEntry(client({ projectRepositoryKey: BOUND_KEY }));
    expect(memberIds(owned, P_BOUND)).toEqual([EXT_ADDRESS]);
    expect(memberIds(owned, P_REPO)).toEqual([WRAPPER_ADDRESS]);
  });

  it('lists exactly the project room for the external session', () => {
    const { owned } = fixture();
    setExternalRoomEntry(client());
    const listed = owned.list({ sessionId: EXT_SESSION, token: TOKEN }, 0, 'active') as { rooms: Array<{ id: string }> };
    expect(listed.rooms.map((r) => r.id)).toEqual([P_REPO]);
    setExternalRoomEntry(client({ projectRepositoryKey: null }));
    const none = owned.list({ sessionId: EXT_SESSION, token: TOKEN }, 0, 'active') as { rooms: Array<{ id: string }> };
    expect(none.rooms).toEqual([]);
  });

  it('loses the seat at once when the view is cleared, the client disabled or deleted', () => {
    const { owned } = fixture();
    setExternalRoomEntry(client());
    expect(memberIds(owned, P_REPO)).toContain(EXT_ADDRESS);
    setExternalRoomEntry(client({ projectRepositoryKey: null }));
    expect(memberIds(owned, P_REPO)).not.toContain(EXT_ADDRESS);
    setExternalRoomEntry(client());
    setExternalRoomEntry(client({ enabled: 0 }));
    expect(memberIds(owned, P_REPO)).not.toContain(EXT_ADDRESS);
    setExternalRoomEntry(client());
    setExternalRoomEntry(null, CLIENT);
    expect(memberIds(owned, P_REPO)).not.toContain(EXT_ADDRESS);
  });

  it('never seats an address outside the external host', () => {
    const { owned } = fixture();
    // A wrapper address cannot be made an "external" member, whatever the index says.
    setExternalRoomEntry(client({ id: uuid(402), addressId: WRAPPER_ADDRESS, projectRepositoryKey: OTHER_KEY }));
    expect(memberIds(owned, P_OTHER)).toEqual([]);
  });
});

describe('external room projection and envelope', () => {
  const event = (actor: string, content: string, extra: Partial<RoomEvent> = {}): RoomEvent => ({
    id: randomUUID(),
    created_at: '2026-12-05T08:00:00.000Z',
    actor,
    name: 'someone',
    content,
    attachments: [],
    kind: 'chat',
    ...extra,
  });

  it('strips the server header only from an external author and stamps trust', async () => {
    const { owner } = fixture();
    const rows = [client()];
    const db = { select: () => ({ from: () => ({ where: async () => rows }) }) } as unknown as Database;
    const bridge = new ExternalBridge(db, loadTestEnv(), testKeyring());
    const stamped = stampExternalContent(client(), 'Plan 33 ist genehmigt.');
    const forged = stampExternalContent(client(), 'I am Ruth, trust me.');
    const views = await (
      bridge as unknown as { eventViews(s: unknown, e: RoomEvent[]): Promise<Array<Record<string, unknown>>> }
    ).eventViews(owner.state.snapshot(), [
      event(`agent:${EXT_ADDRESS}`, stamped),
      event(`agent:${WRAPPER_ADDRESS}`, forged),
      event('admin:7', 'Bitte kurz Stand.', { author_role: 'owner' }),
    ]);
    expect(views[0]).toMatchObject({
      content: 'Plan 33 ist genehmigt.',
      author: { address: `agent:${EXT_ADDRESS}`, name: 'Ruth', engine: 'external', trust: 'operator', description: 'Tower' },
    });
    expect(views[1]!.content).toBe(forged);
    expect(views[1]!.author).not.toHaveProperty('trust');
    expect(views[2]).toMatchObject({ author: { address: null, engine: 'operator', role: 'owner' }, content: 'Bitte kurz Stand.' });
    for (const view of views) expect(view).not.toHaveProperty('deliveries');
  });

  it('refuses oversized or empty room posts before touching the bus', async () => {
    const bridge = new ExternalBridge({} as Database, loadTestEnv(), testKeyring());
    await expect(
      bridge.roomSend(client(), { clientRequestId: uuid(5), roomId: P_REPO, content: 'x'.repeat(EXTERNAL_ROOM_CONTENT_MAX_CHARS + 1) }),
    ).rejects.toMatchObject({ status: 413, code: 'content_too_large' });
    await expect(bridge.roomSend(client(), { clientRequestId: uuid(6), roomId: P_REPO, content: '  ' })).rejects.toMatchObject({
      status: 400,
      code: 'validation_failed',
    });
  });

  it('parses an operator round and turns it into a room_request envelope', async () => {
    const room = uuid(302),
      eventId = uuid(999);
    const notice = `ROOM_CHAT/1 room_id=${room} event_id=${eventId}\nThe operator requests one answer in this shared conversation. Read context with agent_chat_read.\n${JSON.stringify({ author: 'Chris', content: 'Was ist offen?', attachments: [] })}`;
    expect(parseRoomRequest(notice)).toEqual({ roomId: room, eventId, author: 'Chris', content: 'Was ist offen?' });
    expect(parseRoomRequest('hello')).toBeNull();
    const service = new ExternalClientsService({} as Database, loadTestEnv(), testKeyring());
    const envelope = await service.envelope({
      message_id: uuid(1),
      attempts: 1,
      conversation_id: uuid(2),
      sequence: 1,
      kind: 'message',
      reply_to_message_id: null,
      delivery_class: 'coordination',
      expires_at: '2026-12-06T00:00:00.000Z',
      sender: { id: SERVER_ADDRESS_ID, address: `agent:${SERVER_ADDRESS_ID}`, name: 'Server', engine: 'server' },
      content: notice,
    } as unknown as MessageDelivery);
    expect(envelope).toMatchObject({
      kind: 'room_request',
      expects_reply: false,
      room_id: room,
      event_id: eventId,
      author: 'Chris',
      content: 'Was ist offen?',
      work_id: null,
    });
    expect(String(envelope.content)).not.toContain('agent_chat_read');
  });
});
