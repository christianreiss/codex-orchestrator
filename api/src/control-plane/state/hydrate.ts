import { pendingScopeEvents } from './scope-history.js';
import { RECEIPT_EVENT_TYPES } from './portal-events.js';
import { deriveCanonicalBodyProof } from './canonical-metadata.js';
import type { CanonicalPayloadRow } from '../../services/runner-validation.js';
import {
  emptyCompanionEventIndex,
  COMPANION_REPLY_INDEX_LIMIT,
  type CompanionEventType,
  type CompanionEventIndex,
} from './companion-index.js';
import { hydrateMessagingTotals } from './messaging-totals.js';
import { emptyRoomHead, ROOM_CHANGE_HEAD_SETTING, type RoomHead } from './room-heads.js';
import { boundedProjectEvents, type ProjectEventMetadata } from './project-history.js';
import type { Keyring } from '../../security/keyring.js';
import { decrypt } from '../../security/secret-box.js';
import { desc, eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import { CORE_CONTENT_FIELDS } from './core-content.js';
import type { AnyMySqlColumn } from 'drizzle-orm/mysql-core';
import type { Database } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  assertSchemaCoverage,
  OWNED_TABLE_NAMES,
  stateColumns,
  workingSetPredicate,
  type StateSeed,
} from './catalog.js';
import {
  OwnerStateSnapshot,
  OwnerStateStore,
  type StateMetadataUsage,
  type StateRevision,
} from './store.js';
import { BOOT_LIMIT_FACTOR, DEFAULT_OWNER_STATE_LIMITS, type OwnerStateLimits } from './limits.js';
import { StepClock } from '../../ops/boot-timing.js';

/**
 * Caller holds the exclusive owner connection and a consistent read transaction.
 * This function is boot/recovery only, never a request fallback or a timer.
 * The limits are those of the running store, measured the same way on the same snapshot, so
 * a restart never refuses what the server accepted. Rows read only to derive indexes do not
 * count. A table far beyond its limit refuses readiness before it is read completely.
 * `timings` names each table read and each derived step with its duration, for the boot line.
 */
export async function hydrateOwnerState(
  transaction: Pick<Database, 'select'>,
  revision: StateRevision,
  overrides: Partial<OwnerStateLimits> & { keyring?: Keyring } = {},
): Promise<{ store: OwnerStateStore; stats: StateMetadataUsage; timings: ReadonlyArray<readonly [string, number]> }> {
  const clock = new StepClock();
  assertSchemaCoverage();
  const { keyring, ...limitOverrides } = overrides;
  const limits = { ...DEFAULT_OWNER_STATE_LIMITS, ...limitOverrides };
  for (const [name, value] of Object.entries(limits))
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid state hydration limit ${name}`);
  const seed: Record<string, unknown[]> = {};
  const maxRows = limits.rowsPerTable * BOOT_LIMIT_FACTOR;
  for (const name of OWNED_TABLE_NAMES) {
    const columns: Record<string, AnyMySqlColumn | SQL> = stateColumns(name);
    const bodyColumns: Record<string, AnyMySqlColumn> = getTableColumns(schema[name]);
    for (const field of CORE_CONTENT_FIELDS[name] ?? [])
      if (bodyColumns[field]) columns[field] = bodyColumns[field];
    // Subqueries name the outer table in full: Drizzle drops the table name of a column in a
    // single-table select, and a bare `id` would mean the subquery's own.
    if (name === 'hosts') {
      // Legacy cleartext credentials never cross the persistence boundary.
      columns.credentialLookupHash = sql<string>`COALESCE(NULLIF(${schema.hosts.apiKeyHash}, ''), SHA2(${schema.hosts.apiKey}, 256))`;
      columns.registrationAt = sql<
        string | null
      >`(SELECT MAX(l.created_at) FROM logs l WHERE l.host_id = hosts.id AND l.action IN ('host.created','host.rotated'))`;
      columns.authFingerprint = sql<string>`SHA2(COALESCE(NULLIF(${schema.hosts.apiKeyHash}, ''), ${schema.hosts.apiKey}), 256)`;
    }
    if (name === 'sharedMemories') {
      columns.contentPreview = sql<string>`LEFT(${schema.sharedMemories.content},400)`;
      columns.highestRevision = sql<number>`GREATEST(${schema.sharedMemories.revision},COALESCE((SELECT MAX(r.revision) FROM shared_memory_revisions r WHERE r.memory_id=shared_memories.id),0))`;
    }
    if (name === 'coordProjectNotes') {
      columns.bodyPreview = sql<string>`LEFT(${schema.coordProjectNotes.body},280)`;
      columns.bodyLength = sql<number>`(OCTET_LENGTH(CONVERT(${schema.coordProjectNotes.body} USING utf16))/2)`;
    }
    if (name === 'coordProjectChangelog') {
      columns.bodyPreview = sql<string>`LEFT(${schema.coordProjectChangelog.body},280)`;
      columns.bodyLength = sql<number>`(OCTET_LENGTH(CONVERT(${schema.coordProjectChangelog.body} USING utf16))/2)`;
    }
    if (name === 'boardEvidence' || name === 'boardComments' || name === 'boardQuestionMessages') {
      // The body stays cold; detail views read it from SQL.
      const body = schema[name].body;
      columns.bodyPreview = sql<string>`LEFT(${body},280)`;
      columns.bodyLength = sql<number>`(OCTET_LENGTH(CONVERT(${body} USING utf16))/2)`;
    }
    if (name === 'coordProjectMemories') {
      columns.contentPreview = sql<string>`LEFT(${schema.coordProjectMemories.content},280)`;
      columns.contentLength = sql<number>`(OCTET_LENGTH(CONVERT(${schema.coordProjectMemories.content} USING utf16))/2)`;
    }
    if (name === 'coordProjectFiles') {
      columns.sizeBytes = sql<number>`OCTET_LENGTH(${schema.coordProjectFiles.content})`;
      columns.contentTail = sql<string>`RIGHT(${schema.coordProjectFiles.content},2)`;
    }
    if (name === 'companionDevices')
      columns.pushTokenDigest = sql<string | null>`SHA2(${schema.companionDevices.fcmTokenEnc}, 256)`;
    if (name === 'adminUsers')
      columns.credentialDigest = sql<string>`SHA2(${schema.adminUsers.passwordHash}, 256)`;
    const rows: Record<string, unknown>[] = name === 'agentScopeEvents' ? await pendingScopeEvents(transaction) : await transaction
      .select(columns)
      .from(schema[name])
      .where(workingSetPredicate(name))
      .limit(maxRows + 1);
    if (rows.length > maxRows)
      throw new Error(`Owner hydration exceeds row limit for ${name}: more than ${maxRows} rows, limit ${limits.rowsPerTable}`);
    seed[name] = rows;
    clock.lap(name);
  }
  if (seed.agentScopes?.length) {
    // Each scope's retention head, in one grouped pass over the history index. As a subquery per
    // scope its plan followed the statistics: with the pending-queue index it read the dispatched
    // rows, bodies included, once for every scope.
    const heads = await transaction
      .select({ id: schema.agentScopes.id, oldest: sql<string>`heads.oldest` })
      .from(schema.agentScopes)
      .innerJoin(
        sql`(SELECT scope_id, MIN(created_at) AS oldest FROM agent_scope_events WHERE dispatched = 1 GROUP BY scope_id) heads`,
        sql`heads.scope_id = ${schema.agentScopes.id}`,
      );
    const oldest = new Map(heads.map((row) => [row.id, row.oldest]));
    for (const row of seed.agentScopes as Array<Record<string, unknown>>)
      row.oldestDispatchedAt = oldest.get(row.id as string) ?? null;
    clock.lap('scope retention heads');
  }
  {
    const e = schema.agentRoomEvents;
    const counts = await transaction
      .select({
        roomId: e.roomId,
        actor: e.actor,
        count: sql<number>`COUNT(*)`,
        lastAt: sql<string>`MAX(${e.createdAt})`,
      })
      .from(e)
      .groupBy(e.roomId, e.actor);
    const rooms = new Map(
      ['agentBusGroups', 'agentBusConferences', 'agentScopes']
        .flatMap((name) => (seed[name] ?? []) as Array<Record<string, unknown>>)
        .map((row) => [row.id, row]),
    );
    for (const count of counts) {
      const room = rooms.get(count.roomId);
      if (!room) continue;
      const head = (room.roomHead ??= emptyRoomHead()) as RoomHead,
        n = Number(count.count);
      head.eventCount += n;
      head.actorCounts[count.actor] = n;
      if (!head.lastAt || count.lastAt > head.lastAt) head.lastAt = count.lastAt;
    }
    clock.lap('room event counts');
    const r = schema.agentRoomReads;
    const reads = await transaction
      .select({
        roomId: r.roomId,
        adminId: r.adminId,
        // The plain equality lets each count use idx_room_event_time (room, time);
        // the BINARY one keeps the exact-id match. BINARY alone scanned every event per read.
        unreadCount: sql<number>`(SELECT COUNT(*) FROM agent_room_events e WHERE e.room_id=agent_room_reads.room_id AND BINARY e.room_id=BINARY agent_room_reads.room_id AND e.created_at>agent_room_reads.read_at AND e.actor<>CONCAT('admin:',agent_room_reads.admin_id))`,
      })
      .from(r);
    const readMap = new Map(reads.map((row) => [row.roomId + ':' + row.adminId, Number(row.unreadCount)]));
    for (const row of (seed.agentRoomReads as Array<Record<string, unknown>>) ?? [])
      row.unreadCount = readMap.get(row.roomId + ':' + row.adminId) ?? 0;
    clock.lap('room unread counts');
  }
  if (seed.coordProjects?.length) {
    const e = schema.coordProjectEvents;
    const rows = await transaction
      .select({
        id: e.id,
        projectId: e.projectId,
        seq: e.seq,
        eventType: e.eventType,
        action: e.action,
        entityType: e.entityType,
        entityId: e.entityId,
        payloadJson: sql<Record<
          string,
          unknown
        > | null>`CASE WHEN OCTET_LENGTH(${e.payloadJson})<=16384 THEN ${e.payloadJson} ELSE JSON_OBJECT('_owner_payload_omitted',true) END`,
        sourceHostId: e.sourceHostId,
        createdAt: e.createdAt,
        actorId: e.actorId,
        cardId: e.cardId,
        cardRevision: e.cardRevision,
      })
      .from(e)
      .where(
        // One pass over the table; a count of newer events per row read each project's events
        // once per event it holds.
        sql`${e.id} IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY seq DESC) AS position FROM coord_project_events) recent WHERE position <= 20)`,
      );
    const projects = new Map(
      (seed.coordProjects as Array<Record<string, unknown>>).map((row) => [row.id, row]),
    );
    for (const raw of rows) {
      const project = projects.get(raw.projectId);
      if (!project) continue;
      const event = {
        ...raw,
        id: Number(raw.id),
        seq: Number(raw.seq),
        payloadJson: typeof raw.payloadJson === 'string' ? JSON.parse(raw.payloadJson) : raw.payloadJson,
      } as ProjectEventMetadata;
      project.recentEvents = [...((project.recentEvents as ProjectEventMetadata[]) ?? []), event];
    }
    for (const project of projects.values())
      project.recentEvents = boundedProjectEvents((project.recentEvents as ProjectEventMetadata[]) ?? []);
    clock.lap('recent project events');
  }
  if (seed.agentBusConversations?.length) {
    const cursors = await transaction
      .select({
        conversationId: schema.agentBusMessages.conversationId,
        targetAddressId: schema.agentBusMessages.targetAddressId,
        sequence: sql<number>`MAX(${schema.agentBusMessages.sequence})`,
      })
      .from(schema.agentBusMessages)
      .groupBy(schema.agentBusMessages.conversationId, schema.agentBusMessages.targetAddressId);
    const conversations = new Map(
      (seed.agentBusConversations as Array<Record<string, unknown>>).map((row) => [row.id, row]),
    );
    for (const cursor of cursors) {
      const row = conversations.get(cursor.conversationId);
      if (!row) continue;
      const sequence = Number(cursor.sequence);
      if (!Number.isSafeInteger(sequence) || sequence < 0)
        throw new Error('Invalid durable conversation cursor');
      if (cursor.targetAddressId === row.addressAId) row.lastToASequence = sequence;
      if (cursor.targetAddressId === row.addressBId) row.lastToBSequence = sequence;
    }
    clock.lap('conversation cursors');
  }
  if (seed.agentSessions?.length) {
    const events = await transaction
      .select({
        sessionId: schema.agentEvents.sessionId,
        cursor: sql<number>`MAX(${schema.agentEvents.id})`,
        acceptedAt: sql<
          string | null
        >`MAX(CASE WHEN ${schema.agentEvents.eventType}='message_accepted' THEN ${schema.agentEvents.createdAt} END)`,
        attention: sql<number>`COALESCE(MAX(CASE WHEN ${schema.agentEvents.eventType}='attention' THEN ${schema.agentEvents.id} END),0)`,
        cleared: sql<number>`COALESCE(MAX(CASE WHEN ${schema.agentEvents.eventType} IN ('user_message','close_requested','attention_resolved') THEN ${schema.agentEvents.id} END),0)`,
        closed: sql<number>`COALESCE(MAX(CASE WHEN ${schema.agentEvents.eventType} IN ('close_requested','attention_resolved') THEN ${schema.agentEvents.id} END),0)`,
      })
      .from(schema.agentEvents)
      .groupBy(schema.agentEvents.sessionId);
    const sessions = new Map(
      (seed.agentSessions as Array<Record<string, unknown>>).map((row) => [row.id, row]),
    );
    const lastEvents = await transaction
      .select({
        id: schema.agentEvents.id,
        sessionId: schema.agentEvents.sessionId,
        type: schema.agentEvents.eventType,
        createdAt: schema.agentEvents.createdAt,
      })
      .from(schema.agentEvents)
      .where(
        // Receipts (`RECEIPT_EVENT_TYPES`) are never the last event.
        sql`${schema.agentEvents.id}=(SELECT MAX(e.id) FROM agent_events e WHERE e.session_id=${schema.agentEvents.sessionId} AND e.event_type NOT IN (${sql.join(RECEIPT_EVENT_TYPES.map((t) => sql`${t}`), sql`,`)}))`,
      );
    for (const event of events) {
      const row = sessions.get(event.sessionId);
      if (row)
        Object.assign(row, {
          portalEventCursor: Number(event.cursor),
          portalAcceptedAt: event.acceptedAt,
          portalAttentionCursor: Number(event.attention),
          portalAttentionClearedCursor: Number(event.cleared),
          portalAttentionClosedCursor: Number(event.closed),
        });
    }
    for (const event of lastEvents) {
      const row = sessions.get(event.sessionId);
      if (row) Object.assign(row, { portalLastEventType: event.type, portalLastEventAt: event.createdAt });
    }
    clock.lap('portal event cursors');
  }
  if (seed.agentSessions?.length) {
    const sessions = new Map(
      (seed.agentSessions as Array<Record<string, unknown>>).map((row) => {
        row.companionEvents = emptyCompanionEventIndex();
        return [row.id, row];
      }),
    );
    const e = schema.agentEvents;
    const heads = await transaction
      .select({
        sessionId: e.sessionId,
        type: e.eventType,
        id: sql<number>`MAX(${e.id})`,
        count: sql<number>`COUNT(*)`,
      })
      .from(e)
      .where(sql`${e.eventType} IN ('assistant_message','waiting_input','attention','session_named')`)
      .groupBy(e.sessionId, e.eventType);
    for (const head of heads) {
      const session = sessions.get(head.sessionId);
      if (!session) continue;
      const index = session.companionEvents as CompanionEventIndex;
      index.heads[head.type as CompanionEventType] = Number(head.id);
      if (head.type === 'assistant_message') index.assistantCount = Number(head.count);
    }
    const recent = await transaction
      .select({ sessionId: sql<string>`reply_index.session_id`, id: sql<number>`reply_index.id` })
      .from(
        sql`(SELECT id,session_id,ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY id DESC) AS reply_rank FROM agent_events WHERE event_type='assistant_message') AS reply_index`,
      )
      .where(sql`reply_index.reply_rank<=${COMPANION_REPLY_INDEX_LIMIT}`);
    for (const event of recent) {
      const session = sessions.get(event.sessionId);
      if (session) (session.companionEvents as CompanionEventIndex).recentAssistantIds.push(Number(event.id));
    }
    for (const session of sessions.values())
      (session.companionEvents as CompanionEventIndex).recentAssistantIds.sort((a, b) => a - b);
    clock.lap('companion event index');
  }
  // The table pass already read every body (it is owned content), with every field the proof
  // checks; reading them a second time only doubled the transfer.
  for (const row of (seed.authPayloads ?? []) as Array<Record<string, unknown>>)
    row.canonicalBodyProof = deriveCanonicalBodyProof(transaction, row as unknown as CanonicalPayloadRow, keyring);
  clock.lap('credential proofs');
  const [portalHead] = await transaction
    .select({ id: schema.agentEvents.id, createdAt: schema.agentEvents.createdAt })
    .from(schema.agentEvents)
    .orderBy(desc(schema.agentEvents.id))
    .limit(1);
  if (portalHead) {
    const pointer = {
      name: 'owner_portal_event_id',
      version: String(portalHead.id),
      updatedAt: portalHead.createdAt,
    };
    seed.versions = [
      ...(seed.versions ?? []).filter((row) => (row as { name: string }).name !== pointer.name),
      pointer,
    ];
  }
  // The room change log is cold; its head is the RAM wake source for room push.
  const [roomChangeHead] = await transaction
    .select({ seq: schema.agentRoomChanges.seq, createdAt: schema.agentRoomChanges.createdAt })
    .from(schema.agentRoomChanges)
    .orderBy(desc(schema.agentRoomChanges.seq))
    .limit(1);
  if (roomChangeHead) {
    const pointer = {
      name: ROOM_CHANGE_HEAD_SETTING,
      version: String(roomChangeHead.seq),
      updatedAt: roomChangeHead.createdAt,
    };
    seed.versions = [
      ...(seed.versions ?? []).filter((row) => (row as { name: string }).name !== pointer.name),
      pointer,
    ];
  }
  if (keyring && seed.agentSessions?.length) {
    const names = await transaction
      .select({
        id: schema.agentEvents.id,
        sessionId: schema.agentEvents.sessionId,
        payload: schema.agentEvents.payloadEnc,
      })
      .from(schema.agentEvents)
      .where(
        sql`${schema.agentEvents.eventType} = 'session_named' AND ${schema.agentEvents.id} = (SELECT MAX(n.id) FROM agent_events n WHERE n.session_id = ${schema.agentEvents.sessionId} AND n.event_type = 'session_named')`,
      );
    const sessions = new Map(
      (seed.agentSessions as Array<Record<string, unknown>>).map((row) => [row.id, row]),
    );
    for (const event of names) {
      const session = sessions.get(event.sessionId);
      if (!session) continue;
      try {
        const payload = JSON.parse(decrypt(event.payload, keyring)) as Record<string, unknown>;
        if (payload.native_session_id !== session.upstreamSessionId || typeof payload.name !== 'string')
          continue;
        const title = payload.name.slice(0, 160);
        Object.assign(session, {
          taskTitle: title,
          taskTitleNativeId: session.upstreamSessionId ?? null,
          taskTitleEventId: event.id,
        });
      } catch {
        // Optional malformed historical titles cannot hide a session.
      }
    }
    clock.lap('session names');
  }
  if (seed.chattySessions?.length) {
    const heads = await transaction
      .select({
        userId: schema.chattySessions.userId,
        id: sql<number>`COALESCE(MAX(${schema.chattyEvents.id}), 0)`,
      })
      .from(schema.chattySessions)
      .leftJoin(
        schema.chattyEvents,
        sql`${schema.chattyEvents.userId} = ${schema.chattySessions.userId} AND ${schema.chattyEvents.generation} = ${schema.chattySessions.generation}`,
      )
      .groupBy(schema.chattySessions.userId);
    const byUser = new Map(heads.map((row) => [row.userId, Number(row.id)]));
    for (const row of seed.chattySessions as Array<Record<string, unknown>>)
      row.eventCursor = byUser.get(Number(row.userId)) ?? 0;
    clock.lap('chatty cursors');
  }
  // Preserve the pre-owner dashboard's last engine actor from durable audit.
  // New changes persist this small projection in versions; history stays cold.
  const settings = seed.versions ?? [];
  const actorKeys = new Set(settings.map((row) => String((row as { name: string }).name)));
  const missingActors = new Set(
    ['codex', 'claude', 'grok', 'kimi'].filter((engine) => !actorKeys.has(`owner_engine_actor_${engine}`)),
  );
  if (missingActors.size) {
    const audit = await transaction
      .select({ details: schema.logs.details, createdAt: schema.logs.createdAt })
      .from(schema.logs)
      .where(eq(schema.logs.action, 'admin.engine.state'))
      .orderBy(desc(schema.logs.id))
      .limit(50);
    for (const event of audit) {
      let value: { engine?: string; actor?: unknown };
      try {
        value = JSON.parse(event.details ?? '{}') as typeof value;
      } catch {
        continue;
      }
      if (!value.engine || !missingActors.delete(value.engine)) continue;
      const row = {
        name: `owner_engine_actor_${value.engine}`,
        version: typeof value.actor === 'string' ? value.actor : '',
        updatedAt: event.createdAt,
      };
      settings.push(row);
    }
    seed.versions = settings;
  }
  const [logHead] = await transaction
    .select({ at: sql<string | null>`MAX(${schema.logs.createdAt})` })
    .from(schema.logs);
  if (logHead?.at) {
    const row = { name: 'owner_latest_log_at', version: logHead.at, updatedAt: logHead.at };
    seed.versions = [
      ...(seed.versions ?? []).filter((row) => (row as { name: string }).name !== 'owner_latest_log_at'),
      row,
    ];
  }
  const [latestAudit] = await transaction
    .select({ id: schema.adminEvents.id, createdAt: schema.adminEvents.createdAt })
    .from(schema.adminEvents)
    .orderBy(desc(schema.adminEvents.id))
    .limit(1);
  if (latestAudit) {
    const pointer = {
      name: 'owner_admin_event_id',
      version: String(
        Math.max(
          Number(latestAudit.id),
          Number(
            (seed.versions as Array<{ name: string; version: string }> | undefined)?.find(
              (row) => row.name === 'owner_admin_event_id',
            )?.version ?? 0,
          ),
        ),
      ),
      updatedAt: latestAudit.createdAt,
    };
    seed.versions = [
      ...(seed.versions ?? []).filter((row) => (row as { name: string }).name !== pointer.name),
      pointer,
    ];
  }
  clock.lap('heads and pointers');
  const messagingTotals = await hydrateMessagingTotals(transaction);
  clock.lap('messaging totals');
  const store = new OwnerStateStore(
    new OwnerStateSnapshot(revision, seed as StateSeed, undefined, undefined, messagingTotals),
    limits,
  );
  clock.lap('state snapshot');
  return { store, stats: store.snapshot().metadataUsage, timings: clock.steps };
}
