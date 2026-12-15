import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentMessagingService } from '../../../../src/services/agent-messaging.js';
import { AgentRoomChat } from '../../../../src/services/agent-room-chat/index.js';
import { ownerPresence } from '../../../../src/control-plane/presence.js';
import { emptyRoomHead } from '../../../../src/control-plane/state/room-heads.js';
import { agentBusMessages, agentRoomEvents } from '../../../../src/db/schema.js';
import { memoryOwner, persisted } from '../../../helpers/memory-owner.js';
import { bridgeSession, busAddress } from '../../../helpers/owner-rows.js';
import { loadTestEnv, testKeyring } from '../../../helpers/test-keyring.js';

/**
 * group:all, the built-in announcement group: implicit members, only the operator posts, a post reaches the agents
 * online now and no one else (an offline address would be resumed by the relay).
 */
const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));

const ALL_ID = '00000000-0000-4000-8000-0000000000a1';
const host = { id: 1, apiKey: 'fixture-1' };

function fixture() {
  const make = (engine: string) => busAddress(randomUUID(), 1, { engine });
  const online = make('codex'), offline = make('codex'), standing = make('codex'), other = make('claude');
  const sessionOf = (address: typeof online) => bridgeSession(randomUUID(), 'bridge', host, { agentBusAddressId: address.id });
  const [s1, s4] = [sessionOf(online), sessionOf(other)];
  const memory = memoryOwner({
    versions: [{ name: 'agent_messaging_enabled', version: '1' }],
    hosts: [{ id: 1, fqdn: 'h1.example', status: 'active', secure: 1, engines: 'codex,claude', apiKey: 'fixture-1' }],
    agentSessions: [s1, s4],
    agentBusAddresses: [
      { ...online, currentSessionId: s1.id },
      offline,
      // A sleeping standing daemon agent: no session, a daemon row that would take queued mail.
      standing,
      { ...other, currentSessionId: s4.id },
    ],
    hostDaemonSessions: [{ id: randomUUID(), hostId: 1, addressId: standing.id, status: 'idle', standing: 1 }],
    agentBusGroups: [
      { id: ALL_ID, slug: 'all', title: 'All', description: '', createdByAddressId: '00000000-0000-4000-8000-000000000001', roomHead: emptyRoomHead() },
    ],
  });
  open.push(memory.close);
  // `online` and `other` hold a live connection; the others do not.
  ownerPresence(memory.owner).hasSession = (id: string) => id === s1.id || id === s4.id;
  const service = new AgentMessagingService(memory.db, loadTestEnv(), testKeyring());
  return { memory, service, online, offline, standing, other, s1, s4 };
}
const post = (f: ReturnType<typeof fixture>, content = 'Maintenance at noon.') =>
  f.service.publishAdmin({ topic: 'group:all', content, clientMessageId: randomUUID() });

describe('group:all delivery', () => {
  it('reaches the agents that are online now and wakes no one else', async () => {
    const f = fixture();
    const result = await post(f);
    expect(result.created).toBe(true);
    expect(result.deliveries.map((d) => d.address_id).sort()).toEqual([f.online.id, f.other.id].sort());
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { address_id: f.offline.id, reason: 'offline' },
        { address_id: f.standing.id, reason: 'offline' },
      ]),
    );
    const rows = persisted(f.memory.fake, agentBusMessages);
    // Nothing is queued for the offline address or the sleeping standing agent: no row, no resume.
    expect(rows.map((row) => row.targetAddressId).sort()).toEqual([f.online.id, f.other.id].sort());
    expect(rows.some((row) => [f.offline.id, f.standing.id].includes(row.targetAddressId as string))).toBe(false);
  });

  it('is informational, asks for no reply and is pinned to the live session', async () => {
    const f = fixture();
    await post(f);
    const row = persisted(f.memory.fake, agentBusMessages).find((m) => m.targetAddressId === f.online.id)!;
    expect(row).toMatchObject({ kind: 'publication', deliveryClass: 'information', targetSessionId: f.s1.id });
    expect(row.workKind ?? null).toBeNull();
    expect(f.memory.state.snapshot().messages.get(row.id as string)?.kind).toBe('publication');
  });

  it('does not push an old post to an agent that comes online later', async () => {
    const f = fixture();
    await post(f);
    // The standing agent wakes after the post: nothing was queued for it.
    ownerPresence(f.memory.owner).hasSession = () => true;
    expect(persisted(f.memory.fake, agentBusMessages).filter((m) => m.targetAddressId === f.standing.id)).toEqual([]);
  });

  it('cancels the copy when its session ends, instead of leaving it for a later session or a relay', async () => {
    const f = fixture();
    await post(f);
    const copy = f.memory.state.snapshot().messages.all().find((m) => m.targetAddressId === f.online.id)!;
    expect(copy.status).toBe('queued');
    await f.service.finishSession(f.s1.id, 'bridge', 'completed');
    expect(f.memory.state.snapshot().messages.get(copy.id)?.status).toBe('canceled');
  });

  it('keeps the post readable in the group history for agents and the operator', async () => {
    const f = fixture();
    await post(f, 'Read me later.');
    const events = persisted(f.memory.fake, agentRoomEvents);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ roomId: ALL_ID });
  });
});

describe('group:all authority', () => {
  it('refuses an agent post with a clear code, before any membership rule', async () => {
    const f = fixture();
    await expect(
      f.service.publish(f.s1.id, 'bridge', { topic: 'group:all', content: 'hello fleet', clientMessageId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'agent_messaging_group_operator_only' });
    expect(persisted(f.memory.fake, agentBusMessages)).toEqual([]);
  });

  it('cannot be joined or left by an agent', async () => {
    const f = fixture();
    await expect(f.service.subscribe(f.s1.id, 'bridge', 'group:all')).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
    await expect(f.service.unsubscribe(f.s1.id, 'bridge', 'group:all')).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
  });

  it('cannot be created, renamed, or deleted by an agent or the operator', async () => {
    const f = fixture();
    await expect(f.service.createGroup(f.s1.id, 'bridge', { slug: 'all', title: 'Mine' })).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
    await expect(f.service.createAdminGroup({ slug: 'all', title: 'All' })).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
    await expect(f.service.deleteAdminGroup('all')).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
    await expect(f.service.deleteGroup(f.s1.id, 'bridge', 'all')).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
    expect((await f.service.getAdminGroup('all')).group).toMatchObject({ slug: 'all', title: 'All', builtin: 'all' });
  });

  it('lists every agent as an implicit member, with no subscription rows', async () => {
    const f = fixture();
    const detail = await f.service.getAdminGroup('all');
    expect(detail.members.map((m) => m.address_id).sort()).toEqual([f.online.id, f.offline.id, f.standing.id, f.other.id].sort());
    expect(f.memory.state.snapshot().table('agentBusSubscriptions').all()).toEqual([]);
    const listed = (await f.service.listAdminGroups()).groups.find((g) => g.slug === 'all')!;
    expect(listed).toMatchObject({ builtin: 'all', member_count: 4 });
  });
});

describe('group:all through the room chat', () => {
  const chat = (f: ReturnType<typeof fixture>) =>
    new AgentRoomChat(f.memory.db, loadTestEnv(), testKeyring(), f.service);

  it('is listed live even when nobody is online, and shows every agent as a member', async () => {
    const f = fixture();
    ownerPresence(f.memory.owner).hasSession = () => false;
    const live = await chat(f).list({ adminId: 1 }, 0, 'live');
    const room = live.rooms.find((r) => r.id === ALL_ID)!;
    expect(room).toMatchObject({ kind: 'group', builtin: 'all', status: 'open' });
    expect(room.members).toHaveLength(4);
  });

  it('refuses a room post from an agent and one from the operator', async () => {
    const f = fixture();
    const body = { room_id: ALL_ID, client_request_id: randomUUID(), content: 'hi', recipients: [], ask_all: false, attachments: [] };
    await expect(chat(f).send({ sessionId: f.s1.id, token: 'bridge' }, body)).rejects.toMatchObject({ code: 'agent_messaging_group_operator_only' });
    await expect(chat(f).send({ adminId: 1 }, { ...body, client_request_id: randomUUID() })).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
  });

  it('refuses inviting or removing members', async () => {
    const f = fixture();
    await expect(
      chat(f).manage({ adminId: 1 }, { client_request_id: randomUUID(), room_id: ALL_ID, action: 'remove', address_id: f.online.id }),
    ).rejects.toMatchObject({ code: 'agent_messaging_group_builtin' });
  });
});
