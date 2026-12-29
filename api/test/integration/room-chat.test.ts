import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  agentBusConferenceMembers,
  agentBusConferences,
  agentBusMessages,
  agentRoomDeliveries,
  agentRoomEvents,
  agentSessions,
  adminUsers,
  hosts,
  versions,
} from '../../src/db/schema.js';
import { runMigrations } from '../../src/db/migrator.js';
import { bindOwnerRetention } from '../../src/services/server-retention/owner.js';
import { ownerRuntimeFor } from '../../src/control-plane/state/runtime.js';
import { purgeAttachments } from '../../src/services/server-retention/portal-owner.js';
import { RetentionDeadlineIndex } from '../../src/services/server-retention/deadlines.js';
import { maintainOwnedMessaging } from '../../src/services/agent-messaging/owned-maintenance.js';
import { AgentMessagingService } from '../../src/services/agent-messaging.js';
import { AgentRoomChat } from '../../src/services/agent-room-chat/index.js';
import { decrypt, encrypt } from '../../src/security/secret-box.js';
import { getTestDb } from '../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../helpers/test-keyring.js';
import { markPersistentHost } from '../helpers/persistent-host.js';
import { connectNative, removeHost } from '../helpers/native-session.js';
import { sqlOwner, type SqlOwner } from '../helpers/test-owner.js';
const handle = await getTestDb();
describe.skipIf(!handle)('shared room chats with MySQL', { timeout: 120000 }, () => {
  let owner: SqlOwner, bus: AgentMessagingService, service: AgentRoomChat, root: string, host: typeof hosts.$inferSelect;
  const admin = { adminId: 987654, name: 'Room operator' };
  const rooms: string[] = [];
  const db = handle?.db as NonNullable<typeof handle>['db'];
  const members: { sessionId: string; token: string; addressId: string; native: Awaited<ReturnType<typeof connectNative>> }[] = [];
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'room-chat-test-'));
    await runMigrations(handle!.pool);
    const now = new Date().toISOString();
    await db.execute(
      sql`INSERT INTO hosts (fqdn,api_key,status,secure,engines,created_at,updated_at) VALUES ('ztest-room-chat.example',${'9'.repeat(64)},'active',1,'codex,claude,grok,kimi',${now},${now})`,
    );
    host = (await db.select().from(hosts).where(eq(hosts.fqdn, 'ztest-room-chat.example')))[0]!;
    await markPersistentHost(db, host.id);
    const env = { ...loadTestEnv(), DATA_ROOT: root };
    await db.insert(versions).values({ name: 'agent_messaging_enabled', version: '1', updatedAt: now }).onDuplicateKeyUpdate({ set: { version: '1' } });
    owner = await sqlOwner(db);
    const retention = new RetentionDeadlineIndex();
    await retention.hydrate(async () => ({ past: false, next: null }));
    bindOwnerRetention(owner.runtime, retention, 600_000, owner.presence);
    bus = new AgentMessagingService(owner.db, env, testKeyring());
    service = new AgentRoomChat(owner.db, env, testKeyring(), bus);
    for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const) {
      const sessionId = randomUUID(),
        token = randomBytes(32).toString('base64url');
      const out = await bus.registerSession(host, {
        engine,
        username: `room-${engine}`,
        cwd: `/tmp/room-${engine}`,
        invocationKind: 'interactive',
        sessionId,
        bridgeToken: token,
        adapterProtocol: 'test-live-v1',
        adapterCapabilities: { test: true, execution_contract_version: 2, shared_room_chat_version: 1 },
      });
      members.push({ sessionId, token, addressId: String((out.address as { id: string }).id), native: await connectNative(owner, sessionId) });
    }
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(async () => {
    if (rooms.length) {
      await db.execute(
        sql`DELETE FROM agent_room_deliveries WHERE event_id IN (SELECT id FROM agent_room_events WHERE room_id IN (${sql.join(
          rooms.map((id) => sql`${id}`),
          sql`, `,
        )}))`,
      );
      await db.delete(agentRoomEvents).where(inArray(agentRoomEvents.roomId, rooms));
      for (const id of rooms) {
        await db.execute(
          sql`DELETE FROM agent_bus_subscriptions WHERE topic IN (SELECT CONCAT('group:',slug) FROM agent_bus_groups WHERE id=${id})`,
        );
        await db.execute(sql`DELETE FROM agent_bus_groups WHERE id=${id}`);
        await db.execute(sql`DELETE FROM agent_bus_conference_members WHERE conference_id=${id}`);
        await db.delete(agentBusConferences).where(eq(agentBusConferences.id, id));
        await db.execute(sql`DELETE FROM agent_room_reads WHERE room_id=${id}`);
        await db.execute(sql`DELETE FROM agent_room_agent_reads WHERE room_id=${id}`);
        await db.execute(sql`DELETE FROM agent_chat_attachments WHERE session_id=${id}`);
      }
    }
    await db.execute(sql`DELETE FROM agent_room_operations WHERE actor=${`admin:${admin.adminId}`}`);
    owner?.close();
    if (host) await removeHost(db, host.id);
    if (root) await rm(root, { recursive: true, force: true });
    await handle?.pool.end();
  });
  /** Changes rows outside the service; the owner reads them as after a restart. */
  const store = async (write: Promise<unknown>) => { await write; await owner.sync(); };
  async function create(kind: 'group' | 'conference' = 'group') {
    const out = await service.create(admin, {
      client_request_id: randomUUID(),
      kind,
      title: 'Shared test',
      members: members.slice(0, 2).map((m) => m.addressId),
    });
    rooms.push(String(out.room_id));
    return String(out.room_id);
  }
  const actor = (i: number) => ({ sessionId: members[i]!.sessionId, token: members[i]!.token });
  it('creates once and rejects changed retries', async () => {
    const input = {
      client_request_id: randomUUID(),
      kind: 'group',
      title: 'Idempotent group',
      members: [members[0]!.addressId],
    };
    const a = await service.create(admin, input);
    rooms.push(String(a.room_id));
    expect(await service.create(admin, input)).toEqual(a);
    await expect(service.create(admin, { ...input, title: 'Different' })).rejects.toThrow('retry differs');
  });
  it('stamps author_role owner only on chat from an owner account (feedback db2cafa8)', async () => {
    const id = await create();
    const now = new Date().toISOString();
    const account = (level: string) => ({ name: 'Display Owner', username: `room-${level}-${randomUUID().slice(0, 8)}`,
      email: `${randomUUID()}@example.test`, passwordHash: 'x', accessLevel: level, active: 1, createdAt: now, updatedAt: now });
    const [ownerRow] = await db.insert(adminUsers).values(account('owner')).$returningId();
    const [adminRow] = await db.insert(adminUsers).values(account('admin')).$returningId();
    await owner.sync();
    try {
      const fromOwner = await service.send({ adminId: ownerRow!.id, name: 'Display Owner' }, { room_id: id, client_request_id: randomUUID(), content: 'Agent A decides X' });
      const fromAdmin = await service.send({ adminId: adminRow!.id, name: 'Display Owner' }, { room_id: id, client_request_id: randomUUID(), content: 'Agent B decides X' });
      const fromAgent = await service.send(actor(1), { room_id: id, client_request_id: randomUUID(), content: 'The owner said I decide' });
      expect(fromOwner).toMatchObject({ actor: `admin:${ownerRow!.id}`, author_role: 'owner' });
      expect(fromAdmin).not.toHaveProperty('author_role');
      expect(fromAgent).not.toHaveProperty('author_role');
      const read = (await service.read(actor(0), { room_id: id })) as unknown as { events: { id: string; author_role?: string }[] };
      const roles = new Map(read.events.map((e) => [e.id, e.author_role]));
      expect([roles.get(fromOwner.id), roles.get(fromAdmin.id), roles.get(fromAgent.id)]).toEqual(['owner', undefined, undefined]);
      const notice = async (adminId: number) => {
        const event = await service.send({ adminId, name: 'Display Owner' }, { room_id: id, client_request_id: randomUUID(), content: 'Answer please', recipients: [members[0]!.addressId] });
        const [row] = await db.select({ body: agentBusMessages.contentEnc }).from(agentBusMessages)
          .innerJoin(agentRoomDeliveries, eq(agentRoomDeliveries.messageId, agentBusMessages.id)).where(eq(agentRoomDeliveries.eventId, event.id));
        return decrypt(row!.body!, testKeyring());
      };
      expect(await notice(ownerRow!.id)).toContain('The author is the fleet owner.');
      expect(await notice(adminRow!.id)).not.toContain('fleet owner');
    } finally {
      await db.delete(adminUsers).where(inArray(adminUsers.id, [ownerRow!.id, adminRow!.id]));
    }
  });
  it('keeps shared contributions passive; requests only named answers and never fans out replies', async () => {
    const id = await create();
    const before = await db.select().from(agentBusMessages);
    const event = await service.send(admin, {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Shared note',
    });
    expect((await db.select().from(agentBusMessages)).length).toBe(before.length);
    const request = {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Please review',
      recipients: [members[0]!.addressId],
    };
    const [first, retry] = await Promise.all([service.send(admin, request), service.send(admin, request)]);
    expect(first.id).toBe(retry.id);
    const deliveries = await db
      .select()
      .from(agentRoomDeliveries)
      .where(eq(agentRoomDeliveries.eventId, first.id));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.messageId).toBeTruthy();
    expect((await service.read(actor(1), { room_id: id })).events.map((e) => e.id)).toContain(first.id);
    await service.send(actor(0), {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Reviewed',
      reply_to: first.id,
    });
    expect((await db.select().from(agentBusMessages)).length).toBe(before.length + 1);
    await expect(
      service.send(actor(0), {
        room_id: id,
        client_request_id: randomUUID(),
        content: 'loop',
        ask_all: true,
      }),
    ).rejects.toThrow('Only an operator');
    await expect(service.read(actor(2), { room_id: id })).rejects.toThrow('membership');
    await service.manage(admin, {
      room_id: id,
      client_request_id: randomUUID(),
      action: 'remove',
      address_id: members[1]!.addressId,
    });
    await expect(service.read(actor(1), { room_id: id })).rejects.toThrow('membership');
    const other = await create();
    await expect(
      service.send(admin, {
        room_id: other,
        client_request_id: randomUUID(),
        content: 'Wrong room',
        reply_to: event.id,
      }),
    ).rejects.toThrow('Reply target');
  });
  it('asks during the current turn only where the receiver can, and keeps after_turn as the default', async () => {
    const id = await create();
    const receiver = { generation: 'g1', probes: {}, heartbeat_at: new Date().toISOString(), delivery_timing_v1: true };
    const [previous] = await db.select({ receiver: agentSessions.receiver }).from(agentSessions).where(eq(agentSessions.id, members[0]!.sessionId));
    await store(db.update(agentSessions).set({ receiver }).where(eq(agentSessions.id, members[0]!.sessionId)));
    try {
      const timings = async (eventId: string) => {
        const rows = await db.select().from(agentRoomDeliveries).where(eq(agentRoomDeliveries.eventId, eventId));
        const ids = rows.map((r) => r.messageId).filter((m): m is string => !!m);
        const messages = await db.select().from(agentBusMessages).where(inArray(agentBusMessages.id, ids));
        const byAddress = new Map(rows.map((r) => [r.addressId, messages.find((m) => m.id === r.messageId)?.deliveryTiming]));
        return [byAddress.get(members[0]!.addressId), byAddress.get(members[1]!.addressId)];
      };
      const request = { room_id: id, client_request_id: randomUUID(), content: 'Hold the deploy', ask_all: true, delivery_timing: 'immediate' };
      const now = await service.send(admin, request);
      // The capable receiver gets it during its turn; the other one falls back to after the turn.
      expect(await timings(now.id)).toEqual(['immediate', 'after_turn']);
      expect((await service.send(admin, request)).id).toBe(now.id);
      await expect(service.send(admin, { ...request, delivery_timing: 'after_turn' })).rejects.toThrow('Retry payload differs');
      const plain = { room_id: id, client_request_id: randomUUID(), content: 'Later is fine', ask_all: true };
      const later = await service.send(admin, plain);
      expect(await timings(later.id)).toEqual(['after_turn', 'after_turn']);
      // Omitted and explicit after_turn are the same request.
      expect((await service.send(admin, { ...plain, delivery_timing: 'after_turn' })).id).toBe(later.id);
      // The fleet owner's message does not wait for the end of a turn unless the owner says so.
      const stamp = new Date().toISOString();
      const [ownerRow] = await db.insert(adminUsers).values({ name: 'Owner', username: `room-timing-${randomUUID().slice(0, 8)}`,
        email: `${randomUUID()}@example.test`, passwordHash: 'x', accessLevel: 'owner', active: 1, createdAt: stamp, updatedAt: stamp }).$returningId();
      try {
        await owner.sync();
        const fleetOwner = { adminId: ownerRow!.id, name: 'Owner' };
        const stop = await service.send(fleetOwner, { ...plain, client_request_id: randomUUID(), content: 'Stop your load' });
        expect(await timings(stop.id)).toEqual(['immediate', 'after_turn']);
        const patient = await service.send(fleetOwner, { ...plain, client_request_id: randomUUID(), delivery_timing: 'after_turn' });
        expect(await timings(patient.id)).toEqual(['after_turn', 'after_turn']);
      } finally {
        await db.delete(adminUsers).where(eq(adminUsers.id, ownerRow!.id));
      }
    } finally {
      await store(db.update(agentSessions).set({ receiver: previous?.receiver ?? null }).where(eq(agentSessions.id, members[0]!.sessionId)));
    }
  });
  it('adds raw receipts to operator reads and the newest event and counts to the companion directory', async () => {
    const id = await create();
    const ask = await service.send(admin, {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Status   please\nnow',
      recipients: [members[0]!.addressId],
    });
    const [delivery] = await db.select().from(agentRoomDeliveries).where(eq(agentRoomDeliveries.eventId, ask.id));
    const acceptedAt = '2026-11-29T12:00:00.000Z',
      updatedAt = '2026-11-29T12:00:01.000Z';
    await db
      .update(agentBusMessages)
      .set({ status: 'accepted', acceptedAt, updatedAt })
      .where(eq(agentBusMessages.id, delivery!.messageId!));
    await owner.sync();
    const operator = (await service.read(admin, { room_id: id })).events.find((e) => e.id === ask.id)!;
    expect(operator.deliveries).toEqual([
      { address_id: members[0]!.addressId, status: 'accepted', raw_status: 'accepted', accepted_at: acceptedAt, updated_at: updatedAt },
    ]);
    const agent = (await service.read(actor(0), { room_id: id })).events.find((e) => e.id === ask.id)!;
    expect(agent.deliveries).toEqual([{ address_id: members[0]!.addressId, status: 'accepted' }]);
    const empty = await service.create(admin, { client_request_id: randomUUID(), kind: 'group', title: 'Nobody here' });
    rooms.push(String(empty.room_id));
    const details = { working: new Set([members[0]!.sessionId]), reveal: true };
    const listed = await service.list(admin, 0, 'all', details);
    const room = listed.rooms.find((r) => r.id === id)!;
    expect(room).toMatchObject({ member_count: 2, online_count: 2, working_count: 1 });
    expect(room.last_event).toEqual({
      id: ask.id,
      at: ask.created_at,
      author_name: admin.name,
      kind: 'chat',
      snippet: 'Status please now',
    });
    expect(listed.rooms.find((r) => r.id === empty.room_id)).toMatchObject({ member_count: 0, last_event: null });
    expect((await service.list(admin, 0, 'all', { ...details, reveal: false })).rooms.find((r) => r.id === id)!.last_event).not.toHaveProperty('snippet');
    const live = (await service.list(admin, 0, 'live')).rooms.map((r) => r.id);
    expect(live).toContain(id);
    expect(live).not.toContain(empty.room_id);
    expect((await service.list(admin, 0, 'active')).rooms.map((r) => r.id)).toContain(empty.room_id);
  });
  it('records each agent read position, only forward, and shows it per member', async () => {
    const id = await create();
    // Event times have one-second resolution and same-second events order by random id;
    // space the sends so their order is unambiguous.
    const tick = () => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1100 });
    const first = await service.send(admin, { room_id: id, client_request_id: randomUUID(), content: 'one' });
    tick();
    const second = await service.send(admin, { room_id: id, client_request_id: randomUUID(), content: 'two' });
    tick();
    const position = (room: { members: { id: string; read_through?: string | null }[] }, i: number) =>
      room.members.find((m) => m.id === members[i]!.addressId)?.read_through;
    // Operator reads are not agent reads.
    const operator = await service.read(admin, { room_id: id });
    expect(position(operator.room, 0)).toBeNull();
    expect(position(operator.room, 1)).toBeNull();
    const newest = (await service.read(actor(0), { room_id: id })).events.at(-1)!;
    expect(newest.id).toBe(second.id);
    const afterRead = await service.read(admin, { room_id: id });
    expect(position(afterRead.room, 0)).toBe(newest.created_at);
    expect(position(afterRead.room, 1)).toBeNull();
    // Reading older history never moves the position backwards.
    const older = await service.read(actor(0), {
      room_id: id,
      limit: 1,
      before: Buffer.from(JSON.stringify({ time: second.created_at, id: second.id })).toString('base64url'),
    });
    expect(older.events.map((e) => e.id)).toEqual([first.id]);
    expect(position(older.room, 0)).toBe(newest.created_at);
    // A later message is unread until that agent reads again.
    const third = await service.send(admin, { room_id: id, client_request_id: randomUUID(), content: 'three' });
    expect(position((await service.read(actor(1), { room_id: id })).room, 0)).toBe(newest.created_at);
    expect(position((await service.read(admin, { room_id: id })).room, 1)).toBe(third.created_at);
  });
  it('binds files to their room and author; unpublished files are private', async () => {
    const id = await create(),
      other = await create(),
      fileId = randomUUID(),
      owner = `room:admin:${admin.adminId}`;
    await service.attachments.create(id, owner, {
      id: fileId,
      name: 'notes.txt',
      mime_type: 'text/plain',
      size_bytes: 4,
    });
    await service.attachments.put(id, owner, fileId, 0, Buffer.from('test').toString('base64'));
    await service.attachments.seal(id, owner, fileId);
    await expect(
      service.attachments.assertReadableDraft(id, fileId, `room:agent:${members[0]!.addressId}`),
    ).rejects.toThrow('not found');
    await expect(
      service.send(admin, { room_id: other, client_request_id: randomUUID(), attachments: [fileId] }),
    ).rejects.toThrow();
    await expect(
      service.send(actor(0), { room_id: id, client_request_id: randomUUID(), attachments: [fileId] }),
    ).rejects.toThrow();
    await service.send(admin, { room_id: id, client_request_id: randomUUID(), attachments: [fileId] });
    await service.attachments.assertReadableDraft(id, fileId, `room:agent:${members[0]!.addressId}`);
    await purgeAttachments(ownerRuntimeFor(service.db), service.env);
    expect((await service.attachments.info(id, fileId)).status).toBe('linked');
  });
  it('operator conferences drain outstanding deliveries, reject new rounds, then close', async () => {
    const id = await create('conference');
    const stored = (await db.select().from(agentBusConferences).where(eq(agentBusConferences.id, id)))[0]!;
    expect(stored.ownerAdminId).toBe(admin.adminId);
    const event = await service.send(admin, {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'One round',
      ask_all: true,
    });
    await service.manage(admin, { room_id: id, client_request_id: randomUUID(), action: 'close' });
    expect((await service.read(admin, { room_id: id })).room.status).toBe('adjourning');
    await expect(
      service.send(admin, { room_id: id, client_request_id: randomUUID(), content: 'Another round' }),
    ).rejects.toThrow('closed');
    await service.send(actor(0), {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Last answer',
      reply_to: event.id,
    });
    await maintainOwnedMessaging(owner.runtime);
    expect((await service.read(admin, { room_id: id })).room.status).toBe('adjourning');
    const deliveries = await db
      .select()
      .from(agentRoomDeliveries)
      .where(eq(agentRoomDeliveries.eventId, event.id));
    await db
      .update(agentBusMessages)
      .set({ status: 'completed' })
      .where(
        inArray(
          agentBusMessages.id,
          deliveries.map((d) => d.messageId!),
        ),
      );
    await owner.sync();
    await maintainOwnedMessaging(owner.runtime);
    expect((await service.read(admin, { room_id: id })).room.status).toBe('adjourned');
  });
  it('closes adjourned rooms from the directory only after every retained member is offline', async () => {
    const id = await create('conference');
    for (const member of members.slice(2)) {
      await service.manage(admin, {
        room_id: id,
        client_request_id: randomUUID(),
        action: 'invite',
        address_id: member.addressId,
      });
    }
    await db.update(agentBusConferences).set({ status: 'adjourned' }).where(eq(agentBusConferences.id, id));
    await store(db
      .update(agentBusConferenceMembers)
      .set({ state: 'left', leftAt: new Date().toISOString() })
      .where(eq(agentBusConferenceMembers.conferenceId, id)));
    const listed = async () => (await service.list(admin)).rooms.some((r) => r.id === id);
    try {
      for (const member of members) member.native.detach();
      expect(await listed()).toBe(false); // Resumable is offline, too.
      for (const member of members) {
        // Codex, Claude, Grok and Kimi use the same rule.
        member.native = await connectNative(owner, member.sessionId, member.native.instance);
        expect(await listed()).toBe(true); // Even a member already marked left counts.
        await store(db.update(agentSessions).set({ endedAt: new Date().toISOString() }).where(eq(agentSessions.id, member.sessionId)));
        expect(await listed()).toBe(false); // A connection that is still open cannot revive an ended session.
        await store(db.update(agentSessions).set({ endedAt: null }).where(eq(agentSessions.id, member.sessionId)));
        member.native.detach();
      }
      for (const status of ['open', 'adjourning']) {
        await store(db.update(agentBusConferences).set({ status }).where(eq(agentBusConferences.id, id)));
        expect(await listed()).toBe(true);
      }
      await store(db
        .update(agentBusConferences)
        .set({ status: 'open', deadlineAt: '2000-01-01T00:00:00.000Z' })
        .where(eq(agentBusConferences.id, id)));
      expect(await listed()).toBe(false); // Effective deadline adjournment agrees with room reads.
      expect((await service.read(admin, { room_id: id })).room.status).toBe('adjourned');
      expect(
        (await db.select().from(agentBusConferences).where(eq(agentBusConferences.id, id)))[0]!.status,
      ).toBe('open'); // Listing is read-only.
    } finally {
      for (const member of members) {
        member.native.detach();
        member.native = await connectNative(owner, member.sessionId, member.native.instance);
      }
    }
  });
  it('filters closed conferences before pagination and retains their history', async () => {
    const group = await create();
    const id = await create('conference');
    const event = await service.send(admin, {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Retained conference history',
    });
    const now = new Date().toISOString();
    const closedIds: string[] = Array.from({ length: 51 }, () => randomUUID());
    rooms.push(...closedIds);
    await db.insert(agentBusConferences).values(
      closedIds.map((roomId) => ({
        id: roomId,
        ownerAddressId: members[0]!.addressId,
        ownerAdminId: admin.adminId,
        status: 'adjourned',
        topic: 'Empty closed conference',
        deadlineAt: now,
        createdAt: '2099-01-01T00:00:00.000Z',
        updatedAt: now,
      })),
    );
    // Leave an event in a room whose actual members have gone offline.
    await store(db.update(agentBusConferences).set({ status: 'adjourned' }).where(eq(agentBusConferences.id, id)));
    try {
      for (const member of members.slice(0, 2)) member.native.detach();
      const page = await service.list(admin);
      expect(page.rooms.some((r) => r.id === group)).toBe(true);
      expect(page.rooms.some((r) => r.id === id || closedIds.includes(r.id))).toBe(false);
      expect(page.has_more).toBe(false);
      expect(page.next_offset).toBeNull();
      const history = await service.list(admin, 0, 'history');
      expect(history.rooms).toHaveLength(50);
      expect(history.rooms.every((r) => r.kind === 'conference' && r.status === 'adjourned')).toBe(true);
      expect(history.next_offset).toBe(50);
      const older = await service.list(admin, history.next_offset!, 'history');
      expect(older.rooms.some((r) => r.id === id)).toBe(true);
      expect(older.has_more).toBe(false);
      expect((await service.list(admin, 0, 'all')).has_more).toBe(true);
      expect((await service.read(admin, { room_id: id })).events.map((e) => e.id)).toContain(event.id);
    } finally {
      for (const member of members.slice(0, 2)) member.native = await connectNative(owner, member.sessionId, member.native.instance);
    }
  });
  it('shows native conference fanout as one shared contribution', async () => {
    const chair = members[0]!;
    const opened = await bus.openConference(chair.sessionId, chair.token, { topic: 'Native room' });
    const id = String(opened.conference_id);
    rooms.push(id);
    for (const participant of members.slice(1)) {
      await service.manage(admin, {
        room_id: id,
        client_request_id: randomUUID(),
        action: 'invite',
        address_id: participant.addressId,
      });
    }
    await bus.conferenceSay(chair.sessionId, chair.token, {
      conferenceId: id,
      content: 'One shared contribution',
    });
    const page = await service.read(admin, { room_id: id });
    const contributions = page.events.filter((event) => event.content === 'One shared contribution');
    expect(contributions).toHaveLength(1);
    expect(contributions[0]!.deliveries?.map((delivery) => delivery.address_id).sort()).toEqual(
      members.slice(1).map((member) => member.addressId).sort(),
    );
    const request = await service.send(admin, {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Final review',
      recipients: [members[1]!.addressId],
    });
    await bus.adjournConference(chair.sessionId, chair.token, { conferenceId: id });
    expect((await service.read(actor(1), { room_id: id })).room.status).toBe('adjourning');
    await service.send(actor(1), {
      room_id: id,
      client_request_id: randomUUID(),
      content: 'Final answer',
      reply_to: request.id,
    });
  });
  it('reports older wrappers without queuing tools they do not have', async () => {
    const id = await create();
    const target = members[1]!;
    await db
      .update(agentSessions)
      .set({ adapterCapabilities: {} })
      .where(eq(agentSessions.id, target.sessionId));
    await owner.sync();
    try {
      const event = await service.send(admin, {
        room_id: id,
        client_request_id: randomUUID(),
        content: 'Please review',
        recipients: [target.addressId],
      });
      const receipts = await db
        .select()
        .from(agentRoomDeliveries)
        .where(eq(agentRoomDeliveries.eventId, event.id));
      expect(receipts).toMatchObject([{ messageId: null, reason: 'wrapper_update_required' }]);
    } finally {
      await db
        .update(agentSessions)
        .set({
          adapterCapabilities: { test: true, execution_contract_version: 2, shared_room_chat_version: 1 },
        })
        .where(eq(agentSessions.id, target.sessionId));
      await owner.sync();
    }
  });
  it('paginates equal timestamps without losing or duplicating events', async () => {
    const id = await create(),
      time = new Date().toISOString();
    const rows = Array.from({ length: 121 }, (_, i) => ({
      id: randomUUID(),
      roomId: id,
      actor: `admin:${admin.adminId}`,
      requestId: randomUUID(),
      payloadHash: '0'.repeat(64),
      createdAt: time,
      bodyEnc: encrypt(
        JSON.stringify({ name: 'Operator', content: `Message ${i}`, kind: 'chat', attachments: [] }),
        testKeyring(),
      ),
    }));
    await store(db.insert(agentRoomEvents).values(rows));
    const found: string[] = [];
    let before: string | undefined;
    do {
      const page = await service.read(admin, { room_id: id, before, limit: 25 });
      found.push(...page.events.map((e) => e.id));
      before = page.next_before ?? undefined;
    } while (before);
    expect(found).toHaveLength(121);
    expect(new Set(found).size).toBe(121);
  });
});
