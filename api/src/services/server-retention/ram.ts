import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { ConnectionPresence } from '../../control-plane/presence.js';
import type { RetentionFamily, RetentionClockSnapshot } from './deadlines.js';
import { RETENTION_CLOCKS } from './deadlines.js';
import { CHATTY_HISTORY_MS } from '../chatty/contracts.js';
import { OWNED_TABLE_NAMES, stateTableName, type OwnedTableName } from '../../control-plane/state/catalog.js';
import { RETENTION_SERVER_ADDRESS_ID } from './guards.js';
import { abandonedSessionRevivable } from '../../control-plane/state/owner-liveness.js';
import { ownedHousekeepingPolicy } from '../session-housekeeping-policy.js';
import type { Engine } from '../../util/engine.js';

// Bus work that can still move. `ambiguous` and an `unknown` task result are
// settled: nothing can complete them, only a redrive or a fresh-start grant
// acts on the message itself, never on older sessions of its addresses.
const liveBusPending = new Set(['queued', 'leased', 'accepted', 'reboot_hold', 'batched']);
const settledUncertain = (m: { status: string; taskResultStatus: string | null }) =>
  m.status === 'ambiguous' || m.taskResultStatus === 'unknown';
const heldBusMessage = (m: { status: string; taskResultStatus: string | null }) =>
  liveBusPending.has(m.status) || settledUncertain(m);
// Operator (portal) messages keep an ended session only while a reboot handoff
// holds them; the handoff settles them (resumed, or dead when it fails or
// expires). Operator messages are never `ambiguous`. `accepted` is final, and
// `leased` (offered, waiting for a late receipt) and `queued` (retried after the
// session ended) may never move again once their session ended for good, so
// none of them keeps that session and its history for ever. A session that was
// only abandoned is the exception for all three (`abandonedHolds`).
const portalPending = new Set(['reboot_hold']);
const abandonedHoldStatuses = new Set(['accepted', 'leased', 'queued']);
const liveWatchdogs = new Set(['watching', 'recovering', 'capacity_wait']);
const liveReboots = new Set(['prepared', 'armed', 'resuming']);
const heldByRelay = new Set(['leased', 'accepted', 'reboot_hold']);

function memo<T>(build: () => T): () => T {
  let value: T | undefined, built = false;
  return () => {
    if (!built) {
      value = build();
      built = true;
    }
    return value as T;
  };
}
/** The first `limit` rows that match, in order, without testing the rest. */
function take<T>(rows: readonly T[], match: (row: T) => boolean, limit: number): T[] {
  const out: T[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    if (match(row)) out.push(row);
  }
  return out;
}
const tablesBySqlName = new Map(OWNED_TABLE_NAMES.map((name) => [stateTableName(name), name]));

/**
 * Ended operator sessions that may still come back, with the time (ms) until
 * which they are kept. The server closed them as abandoned while they held an
 * accepted, offered or queued instruction (a laptop asleep mid-turn); their own
 * process can re-register and answer it, which needs the session and that message. A
 * `replied_at` does not end this: the first interim line of a turn stamps it. They
 * are kept until the host's session housekeeping `retention_days` for the
 * session's engine after they ended, the horizon of their native transcript,
 * instead of `history_hours`. A rule that cannot be read keeps them.
 */
export function abandonedHolds(state: OwnerStateSnapshot): Map<string, number> {
  const holds = new Map<string, number>();
  for (const message of state.table('agentMessages').all()) {
    if (!abandonedHoldStatuses.has(message.status) || holds.has(message.sessionId)) continue;
    const session = state.sessions.get(message.sessionId);
    if (!session?.endedAt || !abandonedSessionRevivable(state, session)) continue;
    let days = Infinity;
    try {
      days = ownedHousekeepingPolicy(state, session.engine as Engine, session.hostId).retention_days;
    } catch {
      /* an unreadable rule keeps the session */
    }
    holds.set(session.id, Date.parse(session.endedAt) + days * 86_400_000);
  }
  return holds;
}

/** A derived decision from current owner facts, not a second source of truth. */
export function retentionFacts(
  state: OwnerStateSnapshot,
  cutoff: string,
  presence: ConnectionPresence,
  now = new Date().toISOString(),
) {
  // protectedAddresses keeps an address and its conversations; only a live
  // hold (sessionPinningAddresses) also keeps every session on that address.
  const protectedAddresses = new Set<string>(),
    sessionPinningAddresses = new Set<string>(),
    activeAddresses = new Set<string>(),
    protectedSessions = new Set<string>();
  const add = (value: string | null | undefined) => {
    if (value) {
      protectedAddresses.add(value);
      sessionPinningAddresses.add(value);
    }
  };
  for (const job of state.table('agentSchedules').all()) if (!job.deletedAt) add(job.targetAddressId);
  for (const job of state.table('agentWatchdogs').all())
    if (liveWatchdogs.has(job.status)) add(job.targetAddressId);
  for(const work of state.table('agentWorkStates').all())if(['working','waiting_agent','waiting_user'].includes(work.state) || work.escalation){add(work.addressId);protectedSessions.add(work.sessionId);}
  for(const edge of state.table('agentWorkDependencies').all())if(['waiting','attention'].includes(edge.status)){add(edge.waiterAddressId);add(edge.dependencyAddressId);}
  for (const row of state.table('agentRebootHandoffs').all())
    if (liveReboots.has(row.status)) {
      add(row.addressId);
      if (row.oldSessionId) protectedSessions.add(row.oldSessionId);
      if (row.newSessionId) protectedSessions.add(row.newSessionId);
    }
  for (const row of state.messages.all())
    if (liveBusPending.has(row.status)) {
      add(row.senderAddressId);
      add(row.targetAddressId);
    } else if (settledUncertain(row)) {
      // The message, its results and grants live in its conversation, which the
      // address hold keeps. Of the sessions only the one that took the delivery
      // is evidence for it; unrelated ended sessions of both addresses are not.
      for (const id of [row.senderAddressId, row.targetAddressId]) if (id) protectedAddresses.add(id);
      if (row.deliverySessionId) protectedSessions.add(row.deliverySessionId);
    }
  for (const row of state.addresses.all()) if (row.lastSeenAt > cutoff) activeAddresses.add(row.id);
  for (const session of state.sessions.all()) {
    if (
      session.agentBusAddressId &&
      (!session.endedAt ||
        session.heartbeatAt > cutoff ||
        presence.hasSession(session.id, session.bindingGeneration))
    )
      activeAddresses.add(session.agentBusAddressId);
    if (session.agentBusAddressId && sessionPinningAddresses.has(session.agentBusAddressId))
      protectedSessions.add(session.id);
    if (presence.hasSession(session.id, session.bindingGeneration)) protectedSessions.add(session.id);
  }
  for (const row of state.table('agentMessages').all())
    if (portalPending.has(row.status)) protectedSessions.add(row.sessionId);
  for (const [id, until] of abandonedHolds(state)) if (until > Date.parse(now)) protectedSessions.add(id);
  for (const row of state.claims.all())
    if (['active', 'waiting', 'uncertain'].includes(row.state)) protectedSessions.add(row.sessionId);
  const protectedScopes = new Set<string>();
  for (const member of state.table('agentScopeMembers').all()) {
    const session = state.sessions.get(member.sessionId);
    if (
      protectedSessions.has(member.sessionId) || (session &&
      (!session.endedAt ||
        session.heartbeatAt > cutoff ||
        (session.agentBusAddressId &&
          (activeAddresses.has(session.agentBusAddressId) ||
            sessionPinningAddresses.has(session.agentBusAddressId)))))
    )
      protectedScopes.add(member.scopeId);
  }
  const blockedAddress = (id: string | null) =>
    !!id && (protectedAddresses.has(id) || activeAddresses.has(id));
  // Conversations: an active address or a live hold keeps all of an address's
  // conversations, except the server's (see RETENTION_SERVER_ADDRESS_ID); held
  // messages keep their own conversation (`heldConversations`).
  const conversationBlockedAddress = (id: string | null) =>
    !!id && (activeAddresses.has(id) || (id !== RETENTION_SERVER_ADDRESS_ID && sessionPinningAddresses.has(id)));
  const heldConversations = new Set<string>();
  for (const row of state.messages.all()) if (row.conversationId && heldBusMessage(row)) heldConversations.add(row.conversationId);
  const protectedRooms = new Set<string>(protectedScopes);
  for (const row of state.table('agentRoomEvents').all())
    if (row.createdAt > cutoff) protectedRooms.add(row.roomId);
  for (const member of state.table('agentBusConferenceMembers').all())
    if (blockedAddress(member.addressId)) protectedRooms.add(member.conferenceId);
  // One pass over subscriptions, not one per group.
  const blockedGroupTopics = new Set<string>();
  for (const sub of state.table('agentBusSubscriptions').all())
    if (sub.topic.startsWith('group:') && blockedAddress(sub.subscriberAddressId)) blockedGroupTopics.add(sub.topic);
  if (blockedGroupTopics.size)
    for (const group of state.table('agentBusGroups').all())
      if (blockedGroupTopics.has(`group:${group.slug}`)) protectedRooms.add(group.id);
  for (const delivery of state.table('agentRoomDeliveries').all()) {
    const message = delivery.messageId ? state.messages.get(delivery.messageId) : undefined;
    if (message && heldBusMessage(message)) {
      const event = state.table('agentRoomEvents').get(delivery.eventId);
      if (event) protectedRooms.add(event.roomId);
    }
  }
  return {
    protectedAddresses,
    /** Addresses with work that can still move: a wake, live watchdog, open work or dependency, reboot, or unsettled bus message. */
    sessionPinningAddresses,
    activeAddresses,
    protectedSessions,
    protectedScopes,
    protectedRooms,
    blockedAddress,
    conversationBlockedAddress,
    heldConversations,
  };
}

export function eligibleHistoryScopes(state: OwnerStateSnapshot, cutoff: string, protectedScopes: ReadonlySet<string>) {
  return state.table('agentScopes').all().filter(scope =>
    scope.oldestDispatchedAt && scope.oldestDispatchedAt <= cutoff && !protectedScopes.has(scope.id));
}

export function ownerHistoryCandidates(
  state: OwnerStateSnapshot,
  cutoff: string,
  now: string,
  presence: ConnectionPresence,
  batch = true,
) {
  const limit = batch ? 100 : Infinity;
  const facts = retentionFacts(state, cutoff, presence, now);
  const portal = () =>
    state.sessions
      .all()
      .filter(
        (s) =>
          !!s.endedAt &&
          !!s.expiresAt &&
          s.expiresAt <= now &&
          !facts.protectedSessions.has(s.id) &&
          !state
            .table('agentChatNotices')
            .by('sessionId', s.id)
            .some((n) => !n.resolvedAt && n.createdAt > cutoff),
      )
      .sort((a, b) => a.expiresAt!.localeCompare(b.expiresAt!))
      .slice(0, limit);
  // Reference sets are built once per candidate read, on first use, so every
  // per-row test below is a lookup instead of a scan of another table.
  const relaysHoldingWork = memo(() => {
    const ids = new Set<string>();
    for (const m of state.messages.all())
      if (m.leaseOwner?.startsWith('relay:') && heldByRelay.has(m.status)) ids.add(m.leaseOwner.split(':')[1]!);
    return ids;
  });
  const conversationsInUse = memo(() => {
    const ids = new Set<string>();
    for (const v of state.table('advisorSessions').all()) if (v.status === 'open' && v.conversationId) ids.add(v.conversationId);
    for (const m of state.table('agentBusConferenceMembers').all())
      if (m.conversationId && state.table('agentBusConferences').get(m.conferenceId)?.status !== 'adjourned')
        ids.add(m.conversationId);
    return ids;
  });
  const addressesReferenced = memo(() => {
    const ids = new Set<string>();
    for (const c of state.table('agentBusConversations').all()) {
      ids.add(c.addressAId);
      ids.add(c.addressBId);
    }
    for (const c of state.table('agentBusConferences').all()) if (c.ownerAddressId) ids.add(c.ownerAddressId);
    return ids;
  });
  const relays = () =>
    take(
      state.table('agentBusRelays').all(),
      (r) =>
        r.heartbeatAt <= cutoff &&
        (!r.tokenExpiresAt || r.tokenExpiresAt <= now) &&
        !presence.hasRelay(r.id) &&
        !relaysHoldingWork().has(r.id),
      limit,
    );
  const conversations = () =>
    state
      .table('agentBusConversations')
      .all()
      .filter(
        (c) =>
          c.lastActivityAt <= cutoff &&
          !facts.conversationBlockedAddress(c.addressAId) &&
          !facts.conversationBlockedAddress(c.addressBId) &&
          !facts.heldConversations.has(c.id) &&
          !conversationsInUse().has(c.id),
      )
      .sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt))
      .slice(0, batch ? 1 : Infinity);
  const daemons = () =>
    state
      .table('hostDaemonSessions')
      .all()
      .filter(
        (d) =>
          d.lastActivityAt <= cutoff &&
          // An advisor is never resumed, so an unknown end (a daemon restart mid-turn) is history too.
          (['closed', 'failed'].includes(d.status) ||
            (d.status === 'unknown' && state.table('advisorSessions').by('daemonSessionId', d.id).length > 0)) &&
          // A standing agent's row is its identity; it outlives every history window.
          !d.standingName &&
          !facts.blockedAddress(d.addressId) &&
          !state
            .table('hostDaemonOperations')
            .by('sessionId', d.id)
            .some((o) =>
              ['queued', 'offered', 'accepted', 'running', ...(d.status === 'unknown' ? [] : ['unknown'])].includes(o.status),
            ),
      )
      .slice(0, limit);
  // Chatty content follows its own history window, not history_hours.
  const chattyCutoff = new Date(Date.parse(now) - CHATTY_HISTORY_MS).toISOString();
  const chatty = () =>
    state
      .table('chattySessions')
      .all()
      .filter(
        (s) =>
          s.updatedAt <= chattyCutoff &&
          (s.eventCursor > 0 || state.table('chattyRuns').by('userId', s.userId).length > 0) &&
          !state
            .table('chattyRuns')
            .by('userId', s.userId)
            .some((r) => r.updatedAt > chattyCutoff || ['queued', 'running', 'unknown'].includes(r.status)) &&
          !state
            .table('chattyActions')
            .by('userId', s.userId)
            .some((a) => ['executing', 'unknown'].includes(a.status)),
      )
      .slice(0, limit);
  const addresses = () =>
    take(
      state.addresses.all(),
      (a) =>
        a.lastSeenAt <= cutoff &&
        !facts.blockedAddress(a.id) &&
        !state.hosts.get(a.hostId)?.internalRole &&
        !state.sessions.by('agentBusAddressId', a.id).length &&
        !addressesReferenced().has(a.id) &&
        !state.table('agentBusConferenceMembers').by('addressId', a.id).length &&
        !state.table('hostDaemonSessions').by('addressId', a.id).length,
      limit,
    );
  /** Archived conversations past the history window. */
  const chattyHistory = () =>
    state
      .table('chattyConversations')
      .all()
      .filter((c) => c.updatedAt <= chattyCutoff)
      .slice(0, limit);
  // A released claim decides nothing once its session ended: acquire replays and
  // collisions are matched within a live session. These would leave with their
  // session, but a session that took an ambiguous delivery, or one on an
  // address with live work, can stay much longer than its released claims.
  const claims = () =>
    take(
      state.claims.all(),
      (claim) =>
        claim.state === 'released' &&
        claim.updatedAt <= cutoff &&
        !!state.sessions.get(claim.sessionId)?.endedAt,
      limit,
    );
  return { facts, portal, claims, relays, conversations, daemons, chatty, chattyHistory, addresses };
}
export function hasOwnerHistoryWork(
  state: OwnerStateSnapshot,
  family: RetentionFamily,
  cutoff: string,
  now: string,
  presence: ConnectionPresence,
): boolean {
  if (family === 'credentials')
    return (
      state
        .table('mcpSessionTokens')
        .all()
        .some((r) => r.expiresAt <= now) ||
      state.adminSessions.all().some((r) => r.expiresAt <= now) ||
      state
        .table('providerAccountSessions')
        .all()
        .some((r) => r.ownershipMode === 'timed' && r.expiresAt <= now)
    );
  const candidates = ownerHistoryCandidates(state, cutoff, now, presence);
  if (
    family === 'portal' ||
    family === 'relays' ||
    family === 'conversations' ||
    family === 'daemons' ||
    family === 'chatty' ||
    family === 'addresses'
  )
    return (
      candidates[family]().length > 0 ||
      (family === 'portal' && candidates.claims().length > 0) ||
      (family === 'chatty' && candidates.chattyHistory().length > 0) ||
      (family === 'addresses' &&
        state
          .table('agentBusPublications')
          .all()
          .some((r) => r.createdAt <= cutoff))
    );
  if (family === 'rooms')
    return (
      state
        .table('agentRoomEvents')
        .all()
        .some((e) => e.createdAt <= cutoff && !candidates.facts.protectedRooms.has(e.roomId)) ||
      eligibleHistoryScopes(state, cutoff, candidates.facts.protectedScopes).length > 0 ||
      state
        .table('agentRoomOperations')
        .all()
        .some((r) => r.createdAt <= cutoff) ||
      state
        .table('agentBusConferences')
        .all()
        .some(
          (c) =>
            c.status === 'adjourned' &&
            (c.adjournedAt ?? c.createdAt) <= cutoff &&
            !candidates.facts.blockedAddress(c.ownerAddressId) &&
            !candidates.facts.protectedRooms.has(c.id) &&
            !state.table('agentRoomEvents').by('roomId', c.id).length,
        ) ||
      state
        .table('agentRoomReads')
        .all()
        .some((r) => r.readAt <= cutoff && !state.table('agentRoomEvents').by('roomId', r.roomId).length) ||
      state
        .table('agentChatAttachments')
        .all()
        .some(
          (a) =>
            a.status !== 'retired' &&
            a.updatedAt <= cutoff &&
            (state.table('agentBusGroups').has(a.sessionId) || state.table('agentScopes').has(a.sessionId)) &&
            !state.table('agentRoomEvents').by('roomId', a.sessionId).length,
        )
    );
  return true;
}

/** Recompute known timestamps from owner state after a due operation, without SQL discovery. */
export function readOwnerRetentionClock(
  state: OwnerStateSnapshot,
  family: Exclude<RetentionFamily, 'turns' | 'auditlogs' | 'adminaudit' | 'quota' | 'receipts'>,
  now: number,
  hours: number,
): RetentionClockSnapshot {
  let past = false,
    next: number | null = null;
  for (const clock of RETENTION_CLOCKS[family]) {
    const name = tablesBySqlName.get(clock.table) as OwnedTableName;
    if (!name) continue; // Cold bodies/events are represented by their owner heads.
    const field = clock.column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
    // Only the DAY / DAY+1 sentinels mean history_hours; longer delays are literal (Chatty's 90 days).
    const delay = clock.delay === 86400000 || clock.delay === 86400001 ? hours * 3600000 + (clock.delay - 86400000) : clock.delay;
    for (const raw of state.table(name).all()) {
      const row = raw as unknown as Record<string, unknown>;
      if (name === 'providerAccountSessions' && row.ownershipMode !== 'timed') continue;
      const value = row[field];
      if (typeof value !== 'string') continue;
      const due = Date.parse(value) + delay;
      if (!Number.isFinite(due)) continue;
      if (due <= now) past = true;
      else next = next === null ? due : Math.min(next, due);
    }
  }
  if (family === 'rooms') {
    for (const scope of state.table('agentScopes').all()) {
      if (!scope.oldestDispatchedAt) continue;
      const due = Date.parse(scope.oldestDispatchedAt) + hours * 3600000;
      if (due <= now) past = true;
      else if (Number.isFinite(due)) next = next === null ? due : Math.min(next, due);
    }
  }
  // An abandoned session's hold ends without any row changing.
  if (family === 'portal')
    for (const until of abandonedHolds(state).values())
      if (until > now) next = next === null ? until : Math.min(next, until);
  if (past) {
    for (const due of [
      ...state.sessions.all().map((s) => Date.parse(s.heartbeatAt) + hours * 3600000),
      ...state.addresses.all().map((a) => Date.parse(a.lastSeenAt) + hours * 3600000),
    ])
      if (Number.isFinite(due) && due > now) next = next === null ? due : Math.min(next, due);
  }
  return { past, next };
}
