import { OwnedRoomChat } from './owned.js';
import { readMessagePage } from '../agent-messaging/read-page.js';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { AnyMySqlColumn } from 'drizzle-orm/mysql-core';
import type { Database } from '../../db/client.js';
import {
  agentBusConferenceMembers,
  agentBusMessages,
  agentRoomDeliveries,
  agentRoomEvents,
  agentRoomAgentReads,
  agentScopeEvents,
  type AgentSession,
} from '../../db/schema.js';
import type { Env } from '../../env.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../http/errors.js';
import { decrypt } from '../../security/secret-box.js';
import type { Keyring } from '../../security/keyring.js';
import { wsPublisher } from '../../ws/publisher.js';
import { ChatAttachments } from '../agent-chat/attachments.js';
import type { AgentMessagingService } from '../agent-messaging.js';
import type { AgentMessagingDb } from '../agent-messaging/types.js';
import { roomChangeBounds, roomChangesAfter, roomCursorExpired, roomHeadsAfter } from './changes.js';
import { ROOM_CHANGE_HEAD_SETTING, roomHead } from '../../control-plane/state/room-heads.js';
import {
  attachReactions,
  pinRows,
  pinnedIds,
  plainSnippet,
  roomPinSchema,
  roomReactionSchema,
} from './annotations.js';
import {
  roomReadSchema,
  roomSendSchema,
  roomEventFromRow,
  type Room,
  type RoomEvent,
  type RoomListView,
  type RoomFilter,
} from './contracts.js';
import { lastEventView, roomCounts } from './live-view.js';

export interface RoomActor {
  sessionId?: string;
  token?: string;
  adminId?: number;
  name?: string;
  /** Companion device that acted; its siblings receive room read-sync jobs. */
  deviceId?: string;
}
/** Companion directory extras: working session ids (null: unknown) and room-content access. */
export interface RoomListDetails {
  working: ReadonlySet<string> | null;
  reveal: boolean;
}
const actorKey = (a: RoomActor, s: AgentSession | null) =>
  s ? `agent:${s.agentBusAddressId}` : `admin:${a.adminId}`;
export class AgentRoomChat {
  readonly attachments: ChatAttachments;
  constructor(
    readonly db: Database,
    readonly env: Env,
    readonly keyring: Keyring,
    readonly bus: AgentMessagingService,
  ) {
    this.attachments = new ChatAttachments(db, keyring, env.DATA_ROOT ?? 'storage');
  }
  private owned(){return new OwnedRoomChat(this);}
  private run<T>(actor: RoomActor, fn: (tx: AgentMessagingDb, session: AgentSession | null) => Promise<T>) {
    const owned=this.owned();{const session=owned.authorize(owned.snapshot(),actor);return fn(this.db,session).then(result=>{owned.authorize(owned.snapshot(),actor);return result;});}
  }
  async room(id: string, session: AgentSession | null = null): Promise<Room> {
    const owned=this.owned();return owned.room(owned.snapshot(),id,session);
  }
  async access(actor: RoomActor, id: string, write = false) {
    const owned=this.owned();return owned.access(actor,id,write);
  }
  /**
   * Room directory. With `details` (the companion directory only) every row gains member,
   * online and working counts and the newest event; admin and agent-bridge lists pass none
   * and keep their output.
   */
  async list(actor: RoomActor, offset = 0, view: RoomListView = 'active', details?: RoomListDetails, filter?: RoomFilter) {
    const result = await this.directory(actor, offset, view, filter);
    if (!details || !result.enabled || !result.rooms.length) return result;
    const newest = await this.newestEvents(result.rooms.map((r) => r.id));
    return {
      ...result,
      rooms: result.rooms.map((room) => ({
        ...room,
        ...roomCounts(room, details.working),
        last_event: lastEventView(newest.get(room.id), details.reveal),
      })),
    };
  }
  /** Newest canonical event per room (cold bodies, one indexed read per room); undecodable rows are skipped. */
  private async newestEvents(ids: string[]): Promise<Map<string, RoomEvent>> {
    const rows = await Promise.all(
      ids.map(async (id) => {
        const [row] = await this.db
          .select()
          .from(agentRoomEvents)
          .where(eq(agentRoomEvents.roomId, id))
          .orderBy(desc(agentRoomEvents.createdAt), desc(agentRoomEvents.id))
          .limit(1);
        return row;
      }),
    );
    const out = new Map<string, RoomEvent>();
    for (const row of rows) {
      if (!row) continue;
      try {
        out.set(row.roomId, this.decode(row));
      } catch {
        /* An undecodable body yields no last event, never a failed directory. */
      }
    }
    return out;
  }
  private async directory(actor: RoomActor, offset: number, view: RoomListView, filter?: RoomFilter) {
    const owned=this.owned();return owned.list(actor,offset,view,filter);
  }
  private decode(row: typeof agentRoomEvents.$inferSelect): RoomEvent {
    return roomEventFromRow(JSON.parse(decrypt(row.bodyEnc, this.keyring)), row);
  }
  /** Operator read position and unread count of one room (both storage modes). */
  private async readState(actor: RoomActor, session: AgentSession | null, roomId: string) {
    if (!actor.adminId) return { read_at: null, unread: undefined };
    const owned = this.owned();
    const snapshot = owned.snapshot(),
      read = snapshot.table('agentRoomReads').get([roomId, actor.adminId]),
      head = roomHead(snapshot, roomId);
    return {
      read_at: read?.readAt ?? null,
      unread:
        read?.unreadCount ??
        Math.max(0, (head?.eventCount ?? 0) - (head?.actorCounts[actorKey(actor, session)] ?? 0)),
    };
  }
  /** Per-recipient receipts; operator reads (`raw`) add the bus status and its times. */
  private async deliveries(tx: AgentMessagingDb, events: RoomEvent[], raw = false) {
    if (!events.length) return;
    const receipts = await tx
      .select({
        delivery: agentRoomDeliveries,
        status: agentBusMessages.status,
        acceptedAt: agentBusMessages.acceptedAt,
        updatedAt: agentBusMessages.updatedAt,
      })
      .from(agentRoomDeliveries)
      .leftJoin(agentBusMessages, eq(agentBusMessages.id, agentRoomDeliveries.messageId))
      .where(
        inArray(
          agentRoomDeliveries.eventId,
          events.map((e) => e.id),
        ),
      );
    for (const event of events)
      event.deliveries = receipts
        .filter((r) => r.delivery.eventId === event.id)
        .map((r) => ({
          address_id: r.delivery.addressId,
          status: r.delivery.reason ?? r.status ?? 'unknown',
          ...(raw ? { raw_status: r.status ?? null, accepted_at: r.acceptedAt ?? null, updated_at: r.updatedAt ?? null } : {}),
        }));
  }
  /**
   * Operator reads carry reactions per event and the room's pinned event ids. Agent bridge
   * reads stay unchanged: the wrapper tools do not expose annotations.
   */
  private async annotations(
    tx: AgentMessagingDb,
    actor: RoomActor,
    session: AgentSession | null,
    roomId: string,
    events: RoomEvent[],
    canonical?: ReadonlySet<string>,
  ): Promise<{ pinned?: string[] }> {
    if (session || !actor.adminId) return {};
    // Only canonical room events carry `reactions`; adapted legacy history cannot be annotated.
    await attachReactions(tx, canonical ? events.filter((e) => canonical.has(e.id)) : events, actorKey(actor, session));
    return { pinned: await pinnedIds(tx, roomId) };
  }
  /**
   * Operator reaction toggle on a canonical room event of an open room. Set semantics
   * (`on` ensures, `!on` removes), so a retry with the same `client_request_id` is
   * idempotent by construction. Appends a `reaction` change row when something changed.
   */
  async react(actor: RoomActor, input: unknown) {
    const body = roomReactionSchema.parse(input);
    if (!actor.adminId) throw new ForbiddenError('Operator permission required');
    const owned = this.owned();
    const result = await owned.react(actor, body);
    if (result.changed) wsPublisher.publish('agent_room_chat.changed', { room_id: body.room_id });
    return result;
  }
  /**
   * Pin (`on`) or unpin a canonical room event of an open room; at most 20 pins per room.
   * Idempotent through the room operation receipt: a retry returns the original result.
   */
  async pin(actor: RoomActor, input: unknown) {
    const body = roomPinSchema.parse(input);
    const owned = this.owned();
    const result = await owned.pin(actor, body);
    if (result.changed) wsPublisher.publish('agent_room_chat.changed', { room_id: body.room_id });
    return result as { room_id: string; event_id: string; on: boolean; changed: boolean; pinned: string[] };
  }
  /**
   * Rooms an operator may search: every group, conference and scope room (operators are not
   * bound by agent membership), or the one requested room after an access check. `null`
   * while agent messaging is disabled.
   */
  async searchRooms(actor: RoomActor, roomId?: string): Promise<Map<string, string> | null> {
    if (!actor.adminId) throw new ForbiddenError('Operator permission required');
    const owned = this.owned();
    if ((owned.snapshot().setting('agent_messaging_enabled') !== '1')) return null;
    if (roomId) {
      const { room } = await this.access(actor, roomId);
      return new Map([[room.id, room.title]]);
    }
    const snapshot = owned.snapshot();
    return new Map([
      ...snapshot.table('agentBusGroups').all().map((g) => [g.id, g.title] as [string, string]),
      ...snapshot.table('agentBusConferences').all().map((c) => [c.id, c.topic ?? 'Untitled conference'] as [string, string]),
      ...snapshot.table('agentScopes').all().map((s) => [s.id, s.title] as [string, string]),
    ]);
  }
  /** Pinned events of a room with plain snippets (newest pin first). Requires content access. */
  async pins(actor: RoomActor, roomId: string) {
    if (!actor.adminId) throw new ForbiddenError('Operator permission required');
    return this.run(actor, async (tx) => {
      const owned = this.owned();
      const room = owned.access(actor, roomId).room;
      const rows = await pinRows(tx, room.id);
      const events = rows.length
        ? await tx
            .select()
            .from(agentRoomEvents)
            .where(and(eq(agentRoomEvents.roomId, room.id), inArray(agentRoomEvents.id, rows.map((r) => r.eventId))))
        : [];
      const decoded = new Map(events.map((row) => [row.id, this.decode(row)]));
      owned.access(actor, roomId);
      return {
        room_id: room.id,
        pins: rows.map((p) => {
          const event = decoded.get(p.eventId);
          return {
            event_id: p.eventId,
            pinned_by: p.pinnedBy,
            pinned_at: p.pinnedAt,
            event: event
              ? {
                  id: event.id,
                  created_at: event.created_at,
                  actor: event.actor,
                  name: event.name,
                  kind: event.kind,
                  snippet: plainSnippet(event.content ?? ''),
                  attachments: event.attachments?.length ?? 0,
                }
              : null,
          };
        }),
      };
    });
  }
  /**
   * Delta read: room changes after `after` (agent_room_changes.seq). Returns the changed
   * events (new ones, and parents whose receipts changed), the current room with members and
   * read positions, and `next_after`. `resync: true` means the cursor predates retention: read
   * the room in full, then continue from that read's `next_after`. Never moves read positions.
   */
  async readDelta(actor: RoomActor, input: unknown) {
    const parsed = roomReadSchema.parse(input);
    if (parsed.after === undefined) throw new ValidationError('Delta cursor required');
    const body = { room_id: parsed.room_id, after: parsed.after };
    return this.run(actor, async (tx, session) => {
      const owned = this.owned();
      const room = owned.access(actor, body.room_id).room;
      const bounds = await roomChangeBounds(tx, room.id);
      if (roomCursorExpired(body.after, bounds))
        return { room_id: room.id, resync: true as const, next_after: bounds.roomMax, has_more: false };
      const { rows, hasMore } = await roomChangesAfter(tx, room.id, body.after);
      const refs = [...new Set(rows.flatMap((r) => (r.refId && r.kind !== 'member' ? [r.refId] : [])))];
      const found = refs.length
        ? await tx
            .select()
            .from(agentRoomEvents)
            .where(and(eq(agentRoomEvents.roomId, room.id), inArray(agentRoomEvents.id, refs)))
        : [];
      const events = found
        .map((r) => this.decode(r))
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      await this.deliveries(tx, events, !session && !!actor.adminId);
      const annotations = await this.annotations(tx, actor, session, room.id, events);
      const marks = await tx.select().from(agentRoomAgentReads).where(eq(agentRoomAgentReads.roomId, room.id));
      owned.access(actor, body.room_id);
      return {
        ...annotations,
        room: {
          ...room,
          ...(await this.readState(actor, session, room.id)),
          members: room.members.map((m) => ({
            ...m,
            read_through: marks.find((x) => x.addressId === m.id)?.readThrough ?? null,
          })),
        },
        resync: false as const,
        events,
        changes: rows.map((r) => ({ seq: r.seq, kind: r.kind, ref_id: r.refId })),
        next_after: rows.at(-1)?.seq ?? body.after,
        has_more: hasMore,
      };
    });
  }
  /** Rooms changed after the cursor, with each room's newest change sequence. */
  async changes(actor: RoomActor, after: number) {
    const owned = this.owned();
    if ((owned.snapshot().setting('agent_messaging_enabled') !== '1'))
      return { enabled: false, rooms: [], next_after: after, resync: false, has_more: false };
    return this.run(actor, async (tx, session) => {
      const bounds = await roomChangeBounds(tx);
      if (roomCursorExpired(after, bounds))
        return { enabled: true, rooms: [], next_after: bounds.max, resync: true, has_more: false };
      const heads = await roomHeadsAfter(tx, after);
      const page = heads.slice(0, 500);
      const rooms: { room_id: string; seq: number }[] = [];
      for (const head of page) {
        try {
          owned.room(owned.snapshot(), head.roomId, session);
        } catch (e) {
          if (e instanceof ForbiddenError || e instanceof NotFoundError) continue;
          throw e;
        }
        rooms.push({ room_id: head.roomId, seq: head.seq });
      }
      const hasMore = heads.length > page.length;
      return {
        enabled: true,
        rooms,
        // With more than one page, continue from the last returned head, not the global one.
        next_after: hasMore ? (page.at(-1)?.seq ?? after) : Math.max(after, bounds.max),
        resync: false,
        has_more: hasMore,
      };
    });
  }
  /**
   * Rooms with a member whose current session is in `working` (agent activity state
   * `working`). Ephemeral presence only: no content, nothing persisted. Closed rooms excluded.
   */
  async activity(working: ReadonlySet<string>): Promise<Array<{ room_id: string; actors: Array<{ address_id: string; name: string; state: 'working' }> }>> {
    if (!working.size) return [];
    const owned = this.owned();
    const candidates: Room[] = [];
    const snapshot = owned.snapshot();
    if (snapshot.setting('agent_messaging_enabled') !== '1') return [];
    const ids = [
      ...snapshot.table('agentBusGroups').all(),
      ...snapshot.table('agentBusConferences').all(),
      ...snapshot.table('agentScopes').all(),
    ].map((r) => r.id);
    for (const id of ids) {
      try {
        candidates.push(owned.room(snapshot, id));
      } catch {
        /* vanished or unauthorized: no activity */
      }
    }
    return candidates
      .filter((room) => room.status === 'open' || room.status === 'adjourning')
      .map((room) => ({
        room_id: room.id,
        actors: room.members
          .filter((m) => m.session_id && working.has(m.session_id))
          .map((m) => ({ address_id: m.id, name: m.name, state: 'working' as const })),
      }))
      .filter((room) => room.actors.length > 0);
  }
  async read(actor: RoomActor, input: unknown) {
    const body = roomReadSchema.parse(input);
    if (body.after !== undefined) throw new ValidationError('Delta reads use readDelta');
    let cursor: { time: string; id: string } | undefined;
    if (body.before) {
      try {
        cursor = JSON.parse(Buffer.from(body.before, 'base64url').toString());
      } catch {
        throw new ValidationError('Invalid history cursor');
      }
      if (!cursor || typeof cursor.time !== 'string' || typeof cursor.id !== 'string')
        throw new ValidationError('Invalid history cursor');
    }
    const before = (time: AnyMySqlColumn, id: AnyMySqlColumn) =>
      cursor ? or(lt(time, cursor.time), and(eq(time, cursor.time), lt(id, cursor.id))) : undefined;
    let advanced = false;
    let deferred: { addressId: string; through: string } | undefined;
    const result = await this.run(actor, async (tx, session) => {
      const owned = this.owned();
      const room = owned.access(actor, body.room_id).room;
      // Owner mode takes the RAM head before the page: a change committed meanwhile is
      // re-delivered, never skipped. The plain path reads it in the same transaction snapshot.
      const ownerChangeHead = Number(owned.snapshot().setting(ROOM_CHANGE_HEAD_SETTING) ?? 0);
      const rows = await tx
        .select()
        .from(agentRoomEvents)
        .where(
          and(eq(agentRoomEvents.roomId, room.id), before(agentRoomEvents.createdAt, agentRoomEvents.id)),
        )
        .orderBy(desc(agentRoomEvents.createdAt), desc(agentRoomEvents.id))
        .limit(body.limit + 1);
      const events = rows.map((r) => this.decode(r));
      if (room.kind === 'project' || room.kind === 'host') {
        // Two bounded index ranges in one snapshot, including events a worker
        // could move from pending to delivered while a history page is read.
        const scopePage = (dispatched: number) => tx.select().from(agentScopeEvents)
          .where(and(
            eq(agentScopeEvents.scopeId, room.id),
            eq(agentScopeEvents.dispatched, dispatched),
            before(agentScopeEvents.createdAt, agentScopeEvents.id),
          ))
          .orderBy(desc(agentScopeEvents.createdAt), desc(agentScopeEvents.id))
          .limit(body.limit + 1);
        const old = (await scopePage(1).unionAll(scopePage(0)))
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
          .slice(0, body.limit + 1);
        events.push(
          ...old.map((e) => {
            const b = JSON.parse(decrypt(e.bodyEnc, this.keyring));
            return {
              id: e.id,
              created_at: e.createdAt,
              actor: e.actor,
              name: b.name ?? e.actor,
              content: b.content ?? [b.action, b.purpose, b.reason].filter(Boolean).join(' · '),
              attachments: [],
              kind: e.kind,
            };
          }),
        );
      }
      // Group publications are represented by room events bound to the exact
      // group ID. A topic slug can be reused, so old unbound publication history
      // cannot safely be imported into the current room. Original recipients
      // retain their direct mailbox history.
      if (room.kind === 'conference') {
        const old = await tx
          .select({ message: agentBusMessages })
          .from(agentBusMessages)
          .innerJoin(
            agentBusConferenceMembers,
            eq(agentBusConferenceMembers.conversationId, agentBusMessages.conversationId),
          )
          .where(
            and(
              eq(agentBusConferenceMembers.conferenceId, room.id),
              sql`NOT EXISTS (SELECT 1 FROM agent_room_deliveries d WHERE d.message_id = ${agentBusMessages.id})`,
              before(agentBusMessages.createdAt, agentBusMessages.id),
            ),
          )
          .orderBy(desc(agentBusMessages.createdAt), desc(agentBusMessages.id))
          .limit(body.limit + 1);
        events.push(
          ...old.map(({ message: e }) => ({
            id: e.id,
            created_at: e.createdAt,
            actor: `agent:${e.senderAddressId}`,
            name: room.members.find((m) => m.id === e.senderAddressId)?.name ?? 'Conference participant',
            content: decrypt(e.contentEnc, this.keyring).replace(/^CONF\/1[^\n]*\n?/, ''),
            attachments: [],
            kind: 'legacy',
          })),
        );
      }
      events.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      const candidates = events.slice(0, body.limit);
      await this.deliveries(tx, candidates, !session && !!actor.adminId);
      const annotations = await this.annotations(tx, actor, session, room.id, candidates, new Set(rows.map((r) => r.id)));
      // Include delivery metadata in the byte budget; never truncate an event
      // or advance the cursor past an event omitted from this response.
      const page = readMessagePage(candidates, (event) => event, { room, next_before: null }).messages.reverse();
      // Membership may change while cold history is being read. Session authority
      // alone does not authorize disclosure of a room the caller has left.
      owned.access(actor, body.room_id);
      // An agent's read position only moves forward; operators keep their own receipts.
      const marks = await tx.select().from(agentRoomAgentReads).where(eq(agentRoomAgentReads.roomId, room.id));
      const newest = page.at(-1)?.created_at;
      if (session?.agentBusAddressId && newest) {
        const mine = marks.find((m) => m.addressId === session.agentBusAddressId);
        if (!mine || mine.readThrough < newest) {
          // The owner handle is read-only: its write goes through an owner command below.
          deferred = { addressId: session.agentBusAddressId, through: newest };
        }
      }
      return {
        ...annotations,
        room: {
          ...room,
          ...(await this.readState(actor, session, room.id)),
          members: room.members.map((m) => ({
            ...m,
            read_through: marks.find((x) => x.addressId === m.id)?.readThrough ?? null,
          })),
        },
        events: page,
        next_after: ownerChangeHead,
        next_before:
          events.length > page.length && page[0]
            ? Buffer.from(JSON.stringify({ time: page[0].created_at, id: page[0].id })).toString('base64url')
            : null,
      };
    });
    if (deferred) {
      // Best effort: a failed write must not fail the read. The position is then neither
      // stored nor reported, and the agent's next read records it.
      try {
        advanced = await this.owned().recordAgentRead(actor, result.room.id, deferred.through);
      } catch {
        advanced = false;
      }
      const member = advanced ? result.room.members.find((m) => m.id === deferred!.addressId) : undefined;
      if (member) member.read_through = deferred.through;
    }
    if (advanced) wsPublisher.publish('agent_room_chat.changed', { room_id: result.room.id });
    return result;
  }
  async markRead(actor: RoomActor, roomId: string, through: string) {
    const owned=this.owned();return owned.markRead(actor,roomId,through);
  }
  async send(actor: RoomActor, input: unknown) {
    const owned=this.owned();const result=await owned.send(actor,input);wsPublisher.publish('agent_room_chat.changed', {room_id:roomSendSchema.parse(input).room_id});return result;
  }
  async create(actor: RoomActor, input: unknown) {
    const owned=this.owned();const result=await owned.create(actor,input);wsPublisher.publish('agent_room_chat.changed', result);return result;
  }
  async manage(actor: RoomActor, input: unknown) {
    const result = await this.owned().manage(actor, input);
    wsPublisher.publish('agent_room_chat.changed', result);
    return result;
  }
}
