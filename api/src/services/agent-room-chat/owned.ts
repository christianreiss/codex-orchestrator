import { wsPublisher } from '../../ws/publisher.js';
import { receiverState } from '../agent-receiver-state.js';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import type { AgentSession } from '../../db/schema.js';
import type { Json } from '../../control-plane/commands.js';
import {
  requireOwnerRuntime,
  mutateOwnerState,
  addOwnerResponseProof,
  bindOwnerResponseRuntime,
  type OwnerMutationContext,
} from '../../control-plane/state/runtime.js';
import { ownedAddress, ownedBridge, requireOwnedMessaging } from '../../control-plane/state/messaging.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { roomHead, stageRoomChange, stageRoomEvent } from '../../control-plane/state/room-heads.js';
import { stageRoomReadSync } from '../companion/room-reads.js';
import { stageUpdate, stageDelete } from '../../control-plane/state/rows.js';
import { stageServerAddress } from '../../control-plane/state/messages.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../http/errors.js';
import { encrypt, decrypt } from '../../security/secret-box.js';
import { nowIso } from '../../util/timestamp.js';
import { ownedWorkflowRunGroup } from '../workflow-run-group.js';
import {
  SERVER_ADDRESS_ID,
  MAX_AGENT_SUBSCRIPTIONS,
  MAX_TOPIC_SUBSCRIBERS,
} from '../agent-messaging/groups.js';
import {
  AGENT_MESSAGING_BUILTIN_ALL_SLUG,
  AGENT_MESSAGING_BUILTIN_GROUP_CODE,
  AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP,
} from '../agent-messaging/constants.js';
import { builtinGroupAddresses, sessionAttached } from '../agent-messaging/builtin-group.js';
import type { AgentRoomChat, RoomActor } from './index.js';
import {
  eventReactions,
  pinRows,
  planPin,
  planReaction,
  requireRoomEvent,
  summarizeReactions,
  type RoomPinInput,
  type RoomReactionInput,
} from './annotations.js';
import {
  roomCreateSchema,
  roomManageSchema,
  roomSendSchema,
  roomSendDigestBody,
  roomMemberTiming,
  roomAuthorRole,
  roomRequestNotice,
  roomEventFromRow,
  type Room,
  type RoomMember,
  type RoomListView,
  type RoomFilter,
  type RoomEvent,
} from './contracts.js';
import { isLiveRoom } from './live-view.js';
import { externalProjectMembers, externalProjectScopeKey } from '../external-clients/room-index.js';
import { EXTERNAL_ROLE } from '../internal-hosts.js';
import { sha256Hex } from '../../security/hash.js';
/** Only an address on the server-owned external host can hold an external-client seat. */
function isExternalAddress(snapshot: OwnerStateSnapshot, addressId: string): boolean {
  const address = snapshot.addresses.get(addressId);
  return !!address && snapshot.hosts.get(address.hostId)?.internalRole === EXTERNAL_ROLE;
}
const terminal = new Set(['completed', 'dead', 'expired', 'canceled', 'ambiguous']);
const authorKey = (actor: RoomActor, session: AgentSession | null) =>
  session ? 'agent:' + session.agentBusAddressId : 'admin:' + actor.adminId;
/**
 * The console's two room filters. `groups` are agent groups (`group:<slug>`, `all` included);
 * `projects` are the shared rooms: scope rooms of hosts and projects, conferences and the
 * operator's own rooms (groups with a `chat-` slug).
 */
const inFilter = (filter: RoomFilter | undefined, group: { slug: string }): boolean =>
  !filter || (filter === 'groups') === !group.slug.startsWith('chat-');

export class OwnedRoomChat {
  constructor(private readonly core: AgentRoomChat) {}
  private get owner() {
    return requireOwnerRuntime(this.core.db);
  }
  snapshot() {
    return this.owner.state.snapshot();
  }
  authorize(snapshot: OwnerStateSnapshot, actor: RoomActor): AgentSession | null {
    requireOwnedMessaging(snapshot);
    if (actor.sessionId) {
      const { session } = ownedBridge(snapshot, actor.sessionId, actor.token ?? '');
      if (!session.agentBusAddressId) throw new ForbiddenError('Agent address required');
      const address = ownedAddress(snapshot, session.agentBusAddressId);
      if (address.currentSessionId !== session.id || address.bindingGeneration !== session.bindingGeneration)
        throw new ForbiddenError('Agent binding changed');
      return session;
    }
    if (!actor.adminId) throw new ForbiddenError('Authenticated author required');
    return null;
  }
  private async command<T>(
    actor: RoomActor,
    kind: string,
    payload: Json,
    fn: (ctx: OwnerMutationContext, session: AgentSession | null) => Promise<T>,
  ): Promise<T> {
    let result!: T;
    await mutateOwnerState(this.owner, {
      kind,
      payload,
      authorize: (s) => {
        this.authorize(s, actor);
      },
      prepare: async (ctx) => {
        result = await fn(ctx, this.authorize(ctx.draft.view(), actor));
        return () => JSON.parse(JSON.stringify(result ?? null)) as Json;
      },
    });
    return result;
  }
  private members(snapshot: OwnerStateSnapshot, ids: { id: string; role: string }[]): RoomMember[] {
    return ids.flatMap(({ id, role }) => {
      const address = snapshot.addresses.get(id);
      if (!address) return [];
      const session = address.currentSessionId ? snapshot.sessions.get(address.currentSessionId) : undefined;
      let eligible = false;
      try {
        ownedAddress(snapshot, id);
        eligible = true;
      } catch {
        /* Ineligible addresses remain visible but unreachable. */
      }
      return [
        {
          id,
          name: session?.launchName ?? address.launchName ?? address.displayAlias ?? address.address,
          engine: address.engine,
          session_id: session?.id ?? null,
          binding_generation: address.bindingGeneration,
          role,
          chat_capable:
            Number(
              (session?.adapterCapabilities as Record<string, unknown> | null)?.shared_room_chat_version ?? 0,
            ) >= 1,
          reachable: eligible && sessionAttached(this.owner, session, address),
        },
      ];
    });
  }
  room(snapshot: OwnerStateSnapshot, id: string, session: AgentSession | null = null, write = false): Room {
    let result: Room;
    const group = snapshot.table('agentBusGroups').get(id);
    if (group) {
      const managed = ownedWorkflowRunGroup(snapshot, id);
      if (
        managed &&
        session &&
        !managed.members.some(
          (m) =>
            m.agentAddressId === session.agentBusAddressId &&
            m.sessionId === session.id &&
            m.bindingGeneration === session.bindingGeneration &&
            (!write || m.status === 'active'),
        )
      )
        throw new ForbiddenError('Workflow participant binding required');
      if (managed && write && managed.closed) throw new ConflictError('Workflow run is closed');
      const members = this.members(
        snapshot,
        managed
          ? managed.members.map((m) => ({
              id: m.agentAddressId,
              role: m.status === 'active' ? 'member' : m.status,
            }))
          : group.slug === AGENT_MESSAGING_BUILTIN_ALL_SLUG
            ? builtinGroupAddresses(snapshot).map((a) => ({ id: a.id, role: 'member' }))
            : snapshot
                .table('agentBusSubscriptions')
                .all()
                .filter((s) => s.topic === 'group:' + group.slug)
                .map((s) => ({ id: s.subscriberAddressId, role: 'member' })),
      );
      if (managed)
        for (const member of members) {
          const bound = managed.members.find((m) => m.agentAddressId === member.id)!;
          if (
            bound.status !== 'active' ||
            bound.sessionId !== member.session_id ||
            bound.bindingGeneration !== member.binding_generation
          )
            member.reachable = false;
        }
      result = {
        id,
        kind: 'group',
        ...(group.slug === AGENT_MESSAGING_BUILTIN_ALL_SLUG ? { builtin: AGENT_MESSAGING_BUILTIN_ALL_SLUG } : {}),
        title: group.title,
        description: group.description ?? '',
        status: managed?.closed ? 'closed' : 'open',
        created_at: group.createdAt,
        members,
        ...(managed
          ? {
              workflow_managed: true,
              workflow_run_id: managed.run.id,
              workflow_report_url:
                (this.core.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '') +
                '/admin/workflows/runs/' +
                managed.run.id,
            }
          : {}),
      };
    } else {
      const conference = snapshot.table('agentBusConferences').get(id);
      if (conference)
        result = {
          id,
          kind: 'conference',
          title: conference.topic ?? 'Untitled conference',
          description: conference.purpose ?? '',
          status:
            conference.status === 'open' && conference.deadlineAt <= nowIso()
              ? 'adjourned'
              : conference.status,
          created_at: conference.createdAt,
          owner_admin_id: conference.ownerAdminId,
          deadline_at: conference.deadlineAt,
          members: this.members(
            snapshot,
            snapshot
              .table('agentBusConferenceMembers')
              .all()
              .filter((m) => m.conferenceId === id && !m.leftAt)
              .map((m) => ({ id: m.addressId, role: m.role })),
          ),
        };
      else {
        const scope = snapshot.table('agentScopes').get(id);
        if (!scope) throw new NotFoundError('Conversation not found');
        result = {
          id,
          kind: scope.kind === 'host' ? 'host' : 'project',
          title: scope.title,
          description: '',
          status: snapshot.setting('agent_coordination_enabled') === '1' ? 'open' : 'disabled',
          created_at: scope.createdAt,
          members: this.members(
            snapshot,
            snapshot
              .table('agentScopeMembers')
              .all()
              .filter((m) => m.scopeId === id && m.state === 'active')
              .flatMap((m) => {
                const session = snapshot.sessions.get(m.sessionId);
                return session?.agentBusAddressId ? [{ id: session.agentBusAddressId, role: 'member' }] : [];
              })
              .concat(
                // External clients join the project room of their admin-set project view.
                scope.kind === 'project'
                  ? externalProjectMembers(snapshot, scope.scopeKey)
                      .filter((addressId) => isExternalAddress(snapshot, addressId))
                      .map((addressId) => ({ id: addressId, role: 'member' }))
                  : [],
              ),
          ),
        };
      }
    }
    if (session && !result.members.some((m) => m.id === session.agentBusAddressId))
      throw new ForbiddenError('Room membership required');
    return result;
  }
  access(actor: RoomActor, id: string, write = false) {
    const snapshot = this.snapshot(),
      session = this.authorize(snapshot, actor),
      room = this.room(snapshot, id, session, write);
    if (write && room.status !== 'open') throw new ConflictError('This conversation is closed or disabled');
    bindOwnerResponseRuntime(this.owner);
    addOwnerResponseProof(`room:${id}:${authorKey(actor, session)}:${write}`, (current) => {
      const currentSession = this.authorize(current, actor);
      const currentRoom = this.room(current, id, currentSession, write);
      if (write && currentRoom.status !== 'open')
        throw new ConflictError('This conversation is closed or disabled');
    });
    return { room, owner: 'room:' + authorKey(actor, session) };
  }
  /** Directory row: the room plus the operator's unread count, read position and last activity. */
  private listed(snapshot: OwnerStateSnapshot, actor: RoomActor, session: AgentSession | null, room: Room): Room {
    const head = roomHead(snapshot, room.id),
      read = actor.adminId ? snapshot.table('agentRoomReads').get([room.id, actor.adminId]) : undefined;
    return {
      ...room,
      unread:
        read?.unreadCount ??
        Math.max(0, (head?.eventCount ?? 0) - (head?.actorCounts[authorKey(actor, session)] ?? 0)),
      read_at: read?.readAt ?? null,
      last_activity_at: head?.lastAt ?? room.created_at,
    };
  }
  /**
   * `view=live`: every group, conference and scope room is built and filtered first
   * (`isLiveRoom`), then sorted by last activity and paged, so pages stay full.
   */
  private live(snapshot: OwnerStateSnapshot, actor: RoomActor, session: AgentSession | null, offset: number, filter?: RoomFilter) {
    const now = nowIso(),
      rooms: Room[] = [];
    for (const { id } of [
      ...snapshot.table('agentBusGroups').all().filter((g) => inFilter(filter, g)),
      ...(filter === 'groups' ? [] : snapshot.table('agentBusConferences').all()),
      ...(filter === 'groups' ? [] : snapshot.table('agentScopes').all()),
    ]) {
      let room: Room;
      try {
        room = this.room(snapshot, id, session);
      } catch (e) {
        if (session && e instanceof ForbiddenError) continue;
        throw e;
      }
      if (isLiveRoom(room, now)) rooms.push(this.listed(snapshot, actor, session, room));
    }
    rooms.sort((a, b) => b.last_activity_at!.localeCompare(a.last_activity_at!) || b.id.localeCompare(a.id));
    const more = rooms.length > offset + 50;
    return { enabled: true, rooms: rooms.slice(offset, offset + 50), has_more: more, next_offset: more ? offset + 50 : null };
  }
  list(actor: RoomActor, offset = 0, view: RoomListView = 'active', filter?: RoomFilter) {
    const snapshot = this.snapshot();
    if (snapshot.setting('agent_messaging_enabled') !== '1')
      return { enabled: false, rooms: [], has_more: false, next_offset: null };
    const session = this.authorize(snapshot, actor);
    if (view === 'live') return this.live(snapshot, actor, session, offset, filter);
    const ended = new Set(
        snapshot
          .table('agentBusConferences')
          .all()
          .filter((c) => c.status === 'adjourned' || (c.status === 'open' && c.deadlineAt <= nowIso()))
          .filter(
            (c) =>
              !this.members(
                snapshot,
                snapshot
                  .table('agentBusConferenceMembers')
                  .all()
                  .filter((m) => m.conferenceId === c.id)
                  .map((m) => ({ id: m.addressId, role: m.role })),
              ).some((m) => m.reachable),
          )
          .map((c) => c.id),
      );
    const address = session?.agentBusAddressId;
    const topics = session ? new Set(snapshot.table('agentBusSubscriptions').all()
      .filter((sub) => sub.subscriberAddressId === address).map((sub) => sub.topic)) : null;
    const seats = session ? new Set(snapshot.table('agentBusConferenceMembers').all()
      .filter((seat) => seat.addressId === address && !seat.leftAt).map((seat) => seat.conferenceId)) : null;
    const scopes = session ? new Set(snapshot.table('agentScopeMembers').all()
      .filter((m) => m.state === 'active' && snapshot.sessions.get(m.sessionId)?.agentBusAddressId === address).map((m) => m.scopeId)) : null;
    const externalScope = address && isExternalAddress(snapshot, address) ? externalProjectScopeKey(snapshot, address) : null;
    if (scopes && externalScope)
      for (const scope of snapshot.table('agentScopes').all())
        if (scope.kind === 'project' && scope.scopeKey === externalScope) scopes.add(scope.id);
    const ids = [
      ...snapshot.table('agentBusGroups').all().filter((group) => {
        if (!inFilter(filter, group)) return false;
        const managed = ownedWorkflowRunGroup(snapshot, group.id);
        if (session && group.slug === AGENT_MESSAGING_BUILTIN_ALL_SLUG) return view !== 'history';
        if (session && (managed
          ? !managed.members.some((m) => m.agentAddressId === address && m.sessionId === session.id && m.bindingGeneration === session.bindingGeneration)
          : !topics?.has(`group:${group.slug}`))) return false;
        return view === 'all' || (view === 'history' ? managed?.closed : !managed?.closed);
      }),
      ...(filter === 'groups' ? [] : snapshot.table('agentBusConferences').all().filter((c) => (!seats || seats.has(c.id)) &&
        (view === 'all' || (view === 'history' ? ended.has(c.id) : !ended.has(c.id))))),
      ...(view === 'history' || filter === 'groups' ? [] : snapshot.table('agentScopes').all().filter((scope) => !scopes || scopes.has(scope.id))),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const rooms: Room[] = [];
    for (const { id } of ids.slice(offset, offset + 50)) {
      let room: Room;
      try {
        room = this.room(snapshot, id, session);
      } catch (e) {
        if (session && e instanceof ForbiddenError) continue;
        throw e;
      }
      rooms.push(this.listed(snapshot, actor, session, room));
    }
    return {
      enabled: true,
      rooms: rooms.sort((a, b) => b.last_activity_at!.localeCompare(a.last_activity_at!)),
      has_more: ids.length > offset + 50,
      next_offset: ids.length > offset + 50 ? offset + 50 : null,
    };
  }
  async markRead(actor: RoomActor, roomId: string, through: string) {
    if (!actor.adminId || !Number.isFinite(Date.parse(through)))
      throw new ValidationError('Valid read position required');
    let advanced = false;
    const result = await this.command(actor, 'room.read-position', { roomId, through }, async (ctx, session) => {
      this.room(ctx.draft.view(), roomId, session);
      const old = ctx.draft.table('agentRoomReads').get([roomId, actor.adminId!]),
        readAt = [old?.readAt ?? '', new Date(Math.min(Date.now(), Date.parse(through))).toISOString()]
          .sort()
          .at(-1)!;
      if (old && old.readAt >= readAt) return { read_at: old.readAt };
      advanced = true;
      const head = roomHead(ctx.draft.view(), roomId);
      let unreadCount = 0;
      if (head?.lastAt && head.lastAt > readAt) {
        const [row] = await this.core.db
          .select({ n: sql<number>`count(*)` })
          .from(schema.agentRoomEvents)
          .where(
            and(
              eq(schema.agentRoomEvents.roomId, roomId),
              sql`${schema.agentRoomEvents.createdAt}>${readAt}`,
              sql`${schema.agentRoomEvents.actor}<>${'admin:' + actor.adminId}`,
            ),
          );
        unreadCount = Number(row?.n ?? 0);
      }
      ctx.draft.upsert('agentRoomReads', { roomId, adminId: actor.adminId!, readAt, unreadCount });
      ctx.write(async (tx) =>
        tx
          .insert(schema.agentRoomReads)
          .values({ roomId, adminId: actor.adminId!, readAt })
          .onDuplicateKeyUpdate({ set: { readAt } }),
      );
      stageRoomChange(ctx, roomId, 'receipt', null);
      stageRoomReadSync(ctx, actor, roomId, readAt);
      return { read_at: readAt };
    });
    if (advanced) wsPublisher.publish('agent_room_chat.changed', { room_id: roomId });
    return result;
  }
  /** Agent read position (cold table): the write runs in the owner transaction, never on the read handle. */
  async recordAgentRead(actor: RoomActor, roomId: string, through: string): Promise<boolean> {
    return this.command(actor, 'room.agent-read-position', { roomId, through }, async (ctx, session) => {
      const addressId = session?.agentBusAddressId;
      if (!addressId) return false;
      this.room(ctx.draft.view(), roomId, session);
      const [old] = await this.core.db
        .select()
        .from(schema.agentRoomAgentReads)
        .where(and(eq(schema.agentRoomAgentReads.roomId, roomId), eq(schema.agentRoomAgentReads.addressId, addressId)));
      if (old && old.readThrough >= through) return false;
      const updatedAt = nowIso();
      ctx.write(async (tx) =>
        tx
          .insert(schema.agentRoomAgentReads)
          .values({ roomId, addressId, readThrough: through, updatedAt })
          .onDuplicateKeyUpdate({ set: { readThrough: sql`GREATEST(read_through, ${through})`, updatedAt } }),
      );
      stageRoomChange(ctx, roomId, 'receipt', addressId, updatedAt);
      return true;
    });
  }
  private pending(snapshot: OwnerStateSnapshot, roomId: string) {
    return snapshot
      .table('agentRoomDeliveries')
      .all()
      .some((d) => {
        const event = snapshot.table('agentRoomEvents').get(d.eventId),
          message = d.messageId ? snapshot.table('agentBusMessages').get(d.messageId) : undefined;
        return (
          event?.roomId === roomId &&
          message?.senderAddressId === SERVER_ADDRESS_ID &&
          !terminal.has(message.status)
        );
      });
  }
  private addMember(ctx: OwnerMutationContext, room: Room, addressId: string) {
    if (room.members.some((m) => m.id === addressId)) return;
    const snapshot = ctx.draft.view(),
      address = snapshot.addresses.get(addressId);
    if (!address || address.engine === 'server' || address.archivedAt || !address.enabled)
      throw new ValidationError('Agent unavailable');
    const conference =
      room.kind === 'conference' ? snapshot.table('agentBusConferences').get(room.id) : undefined;
    if (room.members.length >= (conference?.maxMembers ?? MAX_TOPIC_SUBSCRIBERS))
      throw new ConflictError('Room is full');
    const now = nowIso();
    if (room.kind === 'group') {
      const group = snapshot.table('agentBusGroups').get(room.id)!;
      if (
        snapshot
          .table('agentBusSubscriptions')
          .all()
          .filter((s) => s.subscriberAddressId === addressId).length >= MAX_AGENT_SUBSCRIPTIONS
      )
        throw new ConflictError('Agent subscription limit reached');
      const row = {
        id: randomUUID(),
        topic: 'group:' + group.slug,
        subscriberAddressId: addressId,
        createdAt: now,
      };
      ctx.draft.upsert('agentBusSubscriptions', row);
      ctx.write(async (tx) => tx.insert(schema.agentBusSubscriptions).values(row));
    } else {
      const old = snapshot
        .table('agentBusConferenceMembers')
        .all()
        .find((m) => m.conferenceId === room.id && m.addressId === addressId);
      if (old)
        stageUpdate(ctx, 'agentBusConferenceMembers', old.id, {
          state: 'seated',
          leftAt: null,
          joinedAt: now,
          updatedAt: now,
        });
      else {
        const row: typeof schema.agentBusConferenceMembers.$inferSelect = {
          id: randomUUID(),
          conferenceId: room.id,
          addressId,
          launchName: address.launchName,
          requestedTarget: null,
          conversationId: null,
          role: 'participant',
          purpose: null,
          mode: 'attached',
          state: 'seated',
          dispatchMessageId: null,
          dispatchDeadlineAt: null,
          dispatchedAt: null,
          lastReportAt: null,
          messageCount: 0,
          joinedAt: now,
          leftAt: null,
          createdAt: now,
          updatedAt: now,
        };
        ctx.draft.upsert('agentBusConferenceMembers', row);
        ctx.write(async (tx) => tx.insert(schema.agentBusConferenceMembers).values(row));
      }
    }
    stageRoomChange(ctx, room.id, 'member', addressId, now);
    room.members.push(...this.members(ctx.draft.view(), [{ id: addressId, role: 'member' }]));
  }
  private operation(
    actor: RoomActor,
    body: { client_request_id: string },
    fn: (ctx: OwnerMutationContext) => Promise<Record<string, unknown>>,
  ) {
    if (!actor.adminId) throw new ForbiddenError('Operator permission required');
    return this.command(actor, 'room.operation', body as unknown as Json, async (ctx) => {
      const payloadHash = sha256Hex(JSON.stringify(body)),
        key = 'admin:' + actor.adminId,
        old = ctx.draft.table('agentRoomOperations').get(body.client_request_id);
      if (old) {
        if (old.actor !== key || old.payloadHash !== payloadHash)
          throw new ConflictError('Operation retry differs');
        return old.result;
      }
      const result = await fn(ctx),
        row = { id: body.client_request_id, actor: key, payloadHash, result, createdAt: nowIso() };
      ctx.draft.upsert('agentRoomOperations', row);
      ctx.write(async (tx) => tx.insert(schema.agentRoomOperations).values(row));
      return result;
    });
  }
  /** Reactions are a cold table: read from MySQL in the command, written by its persistence. */
  react(actor: RoomActor, body: RoomReactionInput) {
    const key = 'admin:' + actor.adminId;
    return this.command(actor, 'room.reaction', body as unknown as Json, async (ctx) => {
      const room = this.room(ctx.draft.view(), body.room_id, null, true);
      if (room.status !== 'open') throw new ConflictError('This conversation is closed or disabled');
      await requireRoomEvent(this.core.db, room.id, body.event_id);
      const now = nowIso(),
        plan = planReaction(await eventReactions(this.core.db, body.event_id), key, body, now);
      if ('insert' in plan && plan.insert) {
        const row = plan.insert;
        ctx.write(async (tx) =>
          tx.insert(schema.agentRoomReactions).values(row).onDuplicateKeyUpdate({ set: { createdAt: sql`created_at` } }),
        );
      }
      if ('remove' in plan && plan.remove)
        ctx.write(async (tx) =>
          tx
            .delete(schema.agentRoomReactions)
            .where(
              and(
                eq(schema.agentRoomReactions.eventId, body.event_id),
                eq(schema.agentRoomReactions.actor, key),
                eq(schema.agentRoomReactions.emoji, body.emoji),
              ),
            ),
        );
      if (plan.changed) stageRoomChange(ctx, room.id, 'reaction', body.event_id, now);
      return {
        room_id: room.id,
        event_id: body.event_id,
        emoji: body.emoji,
        on: body.on,
        changed: plan.changed,
        reactions: summarizeReactions(plan.after, key),
      };
    });
  }
  pin(actor: RoomActor, body: RoomPinInput) {
    return this.operation(actor, body, async (ctx) => {
      const room = this.room(ctx.draft.view(), body.room_id, null, true);
      if (room.status !== 'open') throw new ConflictError('This conversation is closed or disabled');
      await requireRoomEvent(this.core.db, room.id, body.event_id);
      const now = nowIso(),
        plan = planPin(await pinRows(this.core.db, room.id), 'admin:' + actor.adminId, body, now);
      if ('insert' in plan && plan.insert) {
        const row = plan.insert;
        ctx.write(async (tx) => tx.insert(schema.agentRoomPins).values(row));
      }
      if ('remove' in plan && plan.remove)
        ctx.write(async (tx) =>
          tx
            .delete(schema.agentRoomPins)
            .where(and(eq(schema.agentRoomPins.roomId, room.id), eq(schema.agentRoomPins.eventId, body.event_id))),
        );
      if (plan.changed) stageRoomChange(ctx, room.id, 'pin', body.event_id, now);
      return {
        room_id: room.id,
        event_id: body.event_id,
        on: body.on,
        changed: plan.changed,
        pinned: plan.after.map((p) => p.eventId),
      };
    });
  }
  create(actor: RoomActor, input: unknown) {
    const body = roomCreateSchema.parse(input);
    return this.operation(actor, body, async (ctx) => {
      const id = randomUUID(),
        now = nowIso();
      stageServerAddress(ctx, now);
      if (body.kind === 'group') {
        const row = {
          id,
          slug: 'chat-' + id,
          title: body.title,
          description: body.description,
          createdByAddressId: SERVER_ADDRESS_ID,
          createdAt: now,
          updatedAt: now,
        };
        ctx.draft.upsert('agentBusGroups', row);
        ctx.write(async (tx) => tx.insert(schema.agentBusGroups).values(row));
      } else {
        const row: typeof schema.agentBusConferences.$inferSelect = {
          id,
          ownerAddressId: SERVER_ADDRESS_ID,
          ownerAdminId: actor.adminId!,
          topic: body.title,
          purpose: body.description,
          pin: null,
          pinExpiresAt: null,
          rendezvousKey: null,
          status: 'open',
          maxMembers: 8,
          deadlineAt: new Date(Date.now() + body.duration_minutes * 60000).toISOString(),
          adjournReason: null,
          adjournedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        ctx.draft.upsert('agentBusConferences', row);
        ctx.write(async (tx) => tx.insert(schema.agentBusConferences).values(row));
      }
      const room = this.room(ctx.draft.view(), id);
      stageRoomChange(ctx, id, 'status', null, now);
      for (const member of new Set(body.members)) this.addMember(ctx, room, member);
      return { room_id: id };
    });
  }
  manage(actor: RoomActor, input: unknown) {
    const body = roomManageSchema.parse(input);
    return this.operation(actor, body, async (ctx) => {
      const room = this.room(ctx.draft.view(), body.room_id);
      if (room.builtin)
        throw new ConflictError('The group all is built in: its members are every agent', AGENT_MESSAGING_BUILTIN_GROUP_CODE);
      if (ownedWorkflowRunGroup(ctx.draft.view(), room.id))
        throw new ConflictError('Manage this group through its workflow run', 'workflow_group_managed');
      if (!['group', 'conference'].includes(room.kind))
        throw new ForbiddenError('Scope membership is automatic');
      if (room.status !== 'open') throw new ConflictError('Conversation is closed');
      if (body.action === 'close') {
        if (room.kind !== 'conference') throw new ValidationError('Only conferences can be adjourned');
        const status =
          this.pending(ctx.draft.view(), room.id) ||
          ctx.draft
            .table('agentBusConferenceMembers')
            .all()
            .some((m) => m.conferenceId === room.id && m.state === 'dispatched')
            ? 'adjourning'
            : 'adjourned';
        stageUpdate(ctx, 'agentBusConferences', room.id, {
          status,
          adjournReason: 'Ended by operator ' + actor.adminId,
          adjournedAt: status === 'adjourned' ? nowIso() : null,
          updatedAt: nowIso(),
        });
        stageRoomChange(ctx, room.id, 'status', null);
      } else if (body.action === 'invite') this.addMember(ctx, room, body.address_id!);
      else if (room.kind === 'group') {
        const group = ctx.draft.table('agentBusGroups').get(room.id)!;
        for (const row of ctx.draft.table('agentBusSubscriptions').all())
          if (row.topic === 'group:' + group.slug && row.subscriberAddressId === body.address_id)
            stageDelete(ctx, 'agentBusSubscriptions', row.id);
        stageRoomChange(ctx, room.id, 'member', body.address_id!);
      } else {
        if (room.members.find((m) => m.id === body.address_id)?.role === 'owner')
          throw new ForbiddenError('Cannot remove the chair');
        for (const row of ctx.draft.table('agentBusConferenceMembers').all())
          if (row.conferenceId === room.id && row.addressId === body.address_id)
            stageUpdate(ctx, 'agentBusConferenceMembers', row.id, {
              state: 'left',
              leftAt: nowIso(),
              updatedAt: nowIso(),
            });
        stageRoomChange(ctx, room.id, 'member', body.address_id!);
      }
      stageRoomEvent(ctx, {
        id: randomUUID(),
        roomId: room.id,
        actor: 'admin:' + actor.adminId,
        requestId: body.client_request_id,
        payloadHash: sha256Hex(JSON.stringify(body)),
        bodyEnc: encrypt(
          JSON.stringify({
            name: actor.name ?? 'Operator',
            content:
              body.action === 'close'
                ? 'Ended the conference.'
                : `${body.action === 'invite' ? 'Added' : 'Removed'} ${room.members.find((m) => m.id === body.address_id)?.name ?? body.address_id}.`,
            attachments: [],
            kind: 'membership',
          }),
          this.core.keyring,
        ),
        createdAt: nowIso(),
      });
      return { room_id: room.id, action: body.action };
    });
  }
  async send(actor: RoomActor, input: unknown) {
    const body = roomSendSchema.parse(input);
    return this.command(actor, 'room.send', body as unknown as Json, async (ctx, session) => {
      const room = this.room(ctx.draft.view(), body.room_id, session, true),
        author = authorKey(actor, session),
        digest = sha256Hex(JSON.stringify(roomSendDigestBody(body)));
      // group:all takes the operator's announcements only, and only through publish: a room post would
      // ask the whole fleet to answer, which an announcement never does.
      if (room.builtin) {
        if (session) throw new ForbiddenError('Only the operator posts to group:all', 'agent_messaging_group_operator_only');
        throw new ConflictError('Announce to group:all with a publication, not a room post', AGENT_MESSAGING_BUILTIN_GROUP_CODE);
      }
      const [existing] = await this.core.db
        .select()
        .from(schema.agentRoomEvents)
        .where(
          and(
            eq(schema.agentRoomEvents.roomId, room.id),
            eq(schema.agentRoomEvents.actor, author),
            eq(schema.agentRoomEvents.requestId, body.client_request_id),
          ),
        );
      if (existing) {
        if (existing.payloadHash !== digest) throw new ConflictError('Retry payload differs');
        return roomEventFromRow(JSON.parse(decrypt(existing.bodyEnc, this.core.keyring)), existing);
      }
      if (room.status !== 'open' && !(session && room.status === 'adjourning' && body.reply_to))
        throw new ConflictError('This conversation is closed or disabled');
      if (session && room.status === 'adjourning') {
        const delivery = ctx.draft
            .table('agentRoomDeliveries')
            .get([body.reply_to!, session.agentBusAddressId!]),
          message = delivery?.messageId
            ? ctx.draft.table('agentBusMessages').get(delivery.messageId)
            : undefined;
        if (!message || terminal.has(message.status))
          throw new ConflictError('Only a pending requested answer can finish this conference');
      }
      if (session && (body.ask_all || body.recipients.length)) {
        if (!room.workflow_managed || body.ask_all)
          throw new ForbiddenError('Only an operator starts an answer round');
        if (body.reply_to) throw new ValidationError('An answer cannot start another workflow question');
        if (body.recipients.length > 10 || body.recipients.includes(session.agentBusAddressId!))
          throw new ValidationError('A workflow question requires at most ten other participants');
        const managed = ownedWorkflowRunGroup(ctx.draft.view(), room.id);
        if (
          body.recipients.some(
            (id) =>
              !managed?.members.some(
                (m) =>
                  m.agentAddressId === id &&
                  m.status === 'active' &&
                  m.sessionId === room.members.find((r) => r.id === id)?.session_id &&
                  m.bindingGeneration === room.members.find((r) => r.id === id)?.binding_generation,
              ),
          )
        )
          throw new ValidationError('Workflow question recipients must be active participants');
      }
      if (body.recipients.some((id) => !room.members.some((m) => m.id === id)))
        throw new ValidationError('Recipient is not a member');
      if (body.reply_to) {
        const [event] = await this.core.db
          .select({ id: schema.agentRoomEvents.id })
          .from(schema.agentRoomEvents)
          .where(
            and(eq(schema.agentRoomEvents.id, body.reply_to), eq(schema.agentRoomEvents.roomId, room.id)),
          );
        if (!event) {
          const [scope] = await this.core.db
            .select({ id: schema.agentScopeEvents.id })
            .from(schema.agentScopeEvents)
            .where(
              and(
                eq(schema.agentScopeEvents.id, body.reply_to),
                eq(schema.agentScopeEvents.scopeId, room.id),
              ),
            );
          const [message] = await this.core.db
            .select({ id: schema.agentBusMessages.id })
            .from(schema.agentBusMessages)
            .innerJoin(
              schema.agentBusConferenceMembers,
              eq(schema.agentBusConferenceMembers.conversationId, schema.agentBusMessages.conversationId),
            )
            .where(
              and(
                eq(schema.agentBusMessages.id, body.reply_to),
                eq(schema.agentBusConferenceMembers.conferenceId, room.id),
              ),
            );
          if (!scope && !message) throw new ValidationError('Reply target must belong to this conversation');
        }
      }
      await this.core.attachments.linkOwned(
        ctx,
        room.id,
        { attachments: body.attachments },
        'room:' + author,
      );
      if (session && room.kind === 'conference') {
        const member = ctx.draft
          .table('agentBusConferenceMembers')
          .all()
          .find((m) => m.conferenceId === room.id && m.addressId === session.agentBusAddressId);
        if (!member || member.messageCount >= AGENT_MESSAGING_CONFERENCE_MEMBER_MESSAGE_CAP)
          throw new ConflictError('Conference message budget exhausted');
        stageUpdate(ctx, 'agentBusConferenceMembers', member.id, {
          messageCount: member.messageCount + 1,
          updatedAt: nowIso(),
        });
      }
      if (
        ctx.draft
          .table('agentRoomEvents')
          .all()
          .filter((e) => e.actor === author && e.createdAt > new Date(Date.now() - 60000).toISOString())
          .length >= 30
      )
        throw new ConflictError('Message rate limit reached. Try again in a minute.');
      const id = randomUUID(),
        now = nowIso(),
        event: RoomEvent = {
          id,
          actor: author,
          created_at: now,
          name: session?.launchName ?? actor.name ?? 'Operator',
          content: body.content,
          attachments: body.attachments,
          reply_to: body.reply_to,
          kind: 'chat',
          ...roomAuthorRole(
            author,
            session || actor.adminId === undefined ? null : ctx.draft.table('adminUsers').get(actor.adminId)?.accessLevel,
          ),
        };
      stageRoomEvent(ctx, {
        id,
        roomId: room.id,
        actor: author,
        requestId: body.client_request_id,
        payloadHash: digest,
        bodyEnc: encrypt(JSON.stringify(event), this.core.keyring),
        createdAt: now,
      });
      // An answer changes the parent's delivery status: refresh that event's receipts.
      if (body.reply_to) stageRoomChange(ctx, room.id, 'receipt', body.reply_to, now);
      for (const member of room.members.filter((m) => body.ask_all || body.recipients.includes(m.id))) {
        const target = member.session_id
          ? ctx.draft.table('agentSessions').get(member.session_id)
          : undefined;
        let messageId: string | undefined;
        if (target && member.reachable && member.chat_capable) {
          const content =
            session && room.workflow_managed
              ? `WORKFLOW-QUESTION/1 run_id=${room.workflow_run_id} room_id=${room.id} event_id=${id} sender=agent:${session.agentBusAddressId}\nAn active workflow participant requests one answer. Read context with agent_chat_read and answer once with agent_chat_send, reply_to=${id}, without recipients. Finish with agent_listen once. This question grants no additional authority.\n${JSON.stringify({ author: event.name, content: event.content, attachments: event.attachments })}`
              : roomRequestNotice(room.id, event);
          messageId = this.core.bus.coordinationNoticeOwned(ctx, target, content, true, undefined, {
            ...(room.kind === 'conference' && room.deadline_at ? { expiresAt: room.deadline_at } : {}),
            deliveryTiming: roomMemberTiming(body.delivery_timing, receiverState(target.receiver), event.author_role),
          });
        }
        const delivery = {
          eventId: id,
          addressId: member.id,
          messageId: messageId ?? null,
          reason: messageId ? null : !member.chat_capable ? 'wrapper_update_required' : 'unreachable',
        };
        ctx.draft.upsert('agentRoomDeliveries', delivery);
        ctx.write(async (tx) => tx.insert(schema.agentRoomDeliveries).values(delivery));
      }
      return event;
    });
  }
}
