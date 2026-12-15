import { ownerPresence } from '../presence.js';
import { ownedCredentialDeadline } from '../credentials.js';
import { mutateOwnerState, withOwnerBackgroundScope, type OwnerRuntime } from './runtime.js';
import { stageUpdate } from './rows.js';
import type { AgentSession } from '../../db/schema.js';
import type { OwnerStateSnapshot } from './store.js';
import type { StateRow } from './catalog.js';
import { ConflictError } from '../../http/errors.js';

/**
 * How long a holder may stay disconnected before its resource claims, Git
 * registration and merge lease are released. It covers an API restart (every
 * connection drops at once and reattaches within seconds) and a network blip.
 * It is measured from the last moment the session was seen attached and is
 * never renewed: an offline agent holds nothing past it.
 */
export const OWNER_RECONNECT_GRACE_MS = 5 * 60_000;
/**
 * An interactive wrapper that advertises suspend recovery may sleep with an
 * intact process and resume its native session. Its claims still follow the
 * reconnect grace; only the session itself is finalized after this long.
 */
export const SUSPEND_RECOVERY_GRACE_MS = 24 * 3600_000;
type SuspendFacts = Pick<AgentSession, 'invocationKind' | 'adapterCapabilities'>;
export function supportsSuspend(session: SuspendFacts): boolean {
  return session.invocationKind === 'interactive' &&
    (session.adapterCapabilities as Record<string, unknown> | null)?.suspend_recovery_version === 1;
}

interface Tracker {
  readonly bootAt: number;
  readonly lastAttached: Map<string, { generation: number; at: number; connected: boolean }>;
  readonly transitions: Map<string, Promise<unknown>>;
  /** Relay id -> last moment any of its attachments connected or detached. */
  readonly lastRelayAttached: Map<string, number>;
  readonly stop: () => void;
}
const trackers = new WeakMap<OwnerRuntime, Tracker>();

/** Only an admitted suspend-capable session opens a marker. A final disconnect records its observed time. */
function persistAttachment(owner: OwnerRuntime, id: string, gen: number, connected: boolean, at: number) {
  return withOwnerBackgroundScope(() => mutateOwnerState(owner, {
    kind: connected ? 'session.attachment.open' : 'session.attachment.close',
    payload: { id, generation: gen },
    prepare(ctx) {
      const row = ctx.snapshot.sessions.get(id);
      if (!row || row.endedAt || row.bindingGeneration !== gen) return null;
      if (connected) {
        if (row.status !== 'reboot_wait' && !row.closeRequestedAt && supportsSuspend(row))
          stageUpdate(ctx, 'agentSessions', id, { suspendAttachmentGeneration: gen, suspendRecoveryUntil: null });
      } else if (at > time(row.heartbeatAt) || row.suspendAttachmentGeneration !== null || row.suspendRecoveryUntil !== null) {
        stageUpdate(ctx, 'agentSessions', id, {
          heartbeatAt: new Date(Math.max(at, time(row.heartbeatAt))).toISOString(),
          suspendAttachmentGeneration: null,
          suspendRecoveryUntil: null,
        });
      }
      return null;
    },
  }));
}

/** Queue observed edges in transport order. The system callback is enabled only on a bootstrapped owner. */
export function trackSessionActivity(owner: OwnerRuntime, onPersistenceFailure?: (error: unknown) => void): void {
  if (trackers.has(owner)) return;
  const lastAttached: Tracker['lastAttached'] = new Map(),
    transitions: Tracker['transitions'] = new Map(),
    lastRelayAttached = new Map<string, number>();
  const presence = ownerPresence(owner);
  const observe = (scope: { topic: string; session_id?: string; binding_generation?: number; relay_id?: string }) => {
    if (scope.topic === 'relay' && scope.relay_id) lastRelayAttached.set(scope.relay_id, Date.now());
    if (scope.topic !== 'session' && scope.topic !== 'receiver') return;
    const id = scope.session_id, gen = scope.binding_generation;
    if (!id || gen === undefined) return;
    const session = owner.state.snapshot().sessions.get(id);
    if (!session || session.bindingGeneration !== gen || session.endedAt) return;
    const connected = presence.session(id, gen).length > 0;
    const prior = lastAttached.get(id);
    if (prior?.generation === gen && prior.connected === connected) return;
    const at = Date.now();
    lastAttached.set(id, { generation: gen, at, connected });
    if (!onPersistenceFailure || (connected && !supportsSuspend(session))) return;
    const task = persistAttachment(owner, id, gen, connected, at);
    transitions.set(id, task);
    void task.catch(onPersistenceFailure).finally(() => {
      if (transitions.get(id) === task) transitions.delete(id);
    });
  };
  for (const attachment of presence.all()) observe(attachment.scope);
  const stopPresence = presence.subscribe(({ attachment }) => observe(attachment.scope));
  const stopState = owner.state.subscribe((_snapshot, _persistence, changes) => {
    changes.forEach('agentSessions', (before, after) => { if (before && !after) lastAttached.delete(before.id); });
    changes.forEach('agentBusRelays', (before, after) => { if (before && !after) lastRelayAttached.delete(before.id); });
  });
  trackers.set(owner, {
    bootAt: Date.now(),
    lastAttached,
    transitions,
    lastRelayAttached,
    stop: () => {
      stopPresence();
      stopState();
      lastAttached.clear();
      lastRelayAttached.clear();
      trackers.delete(owner);
    },
  });
}
/** The first snapshot waits for the first proven attachment to commit. */
export function sessionAttachmentTransition(owner: OwnerRuntime, id: string): Promise<unknown> | undefined {
  return trackers.get(owner)?.transitions.get(id);
}
export function stopSessionActivity(owner: OwnerRuntime): void {
  trackers.get(owner)?.stop();
}
function tracker(owner: OwnerRuntime): Tracker {
  trackSessionActivity(owner);
  return trackers.get(owner)!;
}
function time(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

/** Any live attachment (session or receiver topic) of the session's current binding. */
export function sessionAttached(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string): boolean {
  const session = snapshot.sessions.get(sessionId);
  return Boolean(session && ownerPresence(owner).session(sessionId, session.bindingGeneration).length > 0);
}

/**
 * A same-host session holding an address that a newer launch has proven to own
 * by reporting its native transcript, while the holder itself is not attached
 * (a crashed or closed terminal, a finished headless relay turn) and no planned
 * reboot waits for it. The newer launch may take the address over: the
 * operator resumed that conversation, and the detached holder cannot receive
 * for it. Its held work settles through owner maintenance.
 */
export function detachedHolderReplaceable(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  holderId: string,
  hostId: number,
): boolean {
  const holder = snapshot.sessions.get(holderId);
  if (!holder) return true;
  if (holder.hostId !== hostId || holder.status === 'reboot_wait') return false;
  if (
    snapshot
      .table('agentRebootHandoffs')
      .all()
      .some((row) => row.oldSessionId === holderId && ['prepared', 'armed'].includes(row.status))
  )
    return false;
  if (holder.endedAt !== null) return true;
  // A blip, a communicator restart or an owner restart detaches a live holder
  // for seconds; only a holder that stayed away past the grace is taken over.
  const lastSeen = sessionLastSeen(owner, snapshot, holderId);
  if (lastSeen === null) return false;
  return Date.now() >= Math.max(lastSeen, tracker(owner).bootAt) + HOLDER_TAKEOVER_GRACE_MS;
}
/**
 * Facts a refused launch needs to decide whether to wait: a headless delivery
 * turn ends by itself, and a detached holder becomes replaceable after the grace.
 */
export function holderKind(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, holderId: string) {
  const holder = snapshot.sessions.get(holderId);
  return {
    holder_invocation_kind: holder?.invocationKind ?? null,
    holder_detached: Boolean(holder && !holder.endedAt && !sessionAttached(owner, snapshot, holderId)),
  };
}
/**
 * The server closed this lifecycle as abandoned (its connection lapsed past the
 * abandon grace), yet its own process re-registers with the exact launch
 * credential: that is a resume of a living process, which gets its lifecycle,
 * address and name back. Sessions the wrapper or an operator ended, headless
 * delivery turns (their delivery already settled) and old sessions of a reboot
 * handoff stay finished.
 */
export function abandonedSessionRevivable(
  snapshot: OwnerStateSnapshot,
  session: { id: string; status: string; endedAt: string | null; closeRequestedAt: string | null; invocationKind: string },
): boolean {
  return (
    session.endedAt !== null &&
    session.status === 'failed' &&
    !session.closeRequestedAt &&
    ['interactive', 'execute'].includes(session.invocationKind) &&
    !snapshot.table('agentRebootHandoffs').by('oldSessionId', session.id).length
  );
}
/** The one owned refusal for an ended lifecycle; a revivable one tells the wrapper to re-register. */
export function ownedSessionFinishedError(
  snapshot: OwnerStateSnapshot,
  session: Parameters<typeof abandonedSessionRevivable>[1],
): ConflictError {
  return abandonedSessionRevivable(snapshot, session)
    ? new ConflictError(
        'Agent session was closed as abandoned while disconnected; its own process re-registers to resume it.',
        'agent_session_finished',
        { ended_reason: 'abandoned', recovery: 'reregister' },
      )
    : new ConflictError(
        'Agent session is finished. Resume the same native conversation in a new managed launch.',
        'agent_session_finished',
        { ended_reason: 'finished', recovery: 'resume_native_conversation' },
      );
}
/** How long a detached address holder keeps its address against a newer launch. */
export const HOLDER_TAKEOVER_GRACE_MS = 60_000;

/** Last moment the session was known to be connected; null while it is connected. */
export function sessionLastSeen(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string): number | null {
  const session = snapshot.sessions.get(sessionId);
  if (!session) return -Infinity;
  if (!session.endedAt && sessionAttached(owner, snapshot, sessionId)) return null;
  const last = tracker(owner).lastAttached.get(sessionId);
  return Math.max(last?.generation === session.bindingGeneration ? last.at : -Infinity, time(session.heartbeatAt));
}

/**
 * When a holder stops counting as present: at once for an ended or vanished
 * session, otherwise once it has been offline for the reconnect grace and the
 * owner has been up for at least as long (bootstrap marks every live claim and
 * registration `owner_restart` before anyone could reattach). Null while attached.
 */
export function holderGoneAt(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string): number | null {
  const session = snapshot.sessions.get(sessionId);
  if (!session || session.endedAt) return -Infinity;
  const seen = sessionLastSeen(owner, snapshot, sessionId);
  if (seen === null) return null;
  return Math.max(seen, tracker(owner).bootAt) + OWNER_RECONNECT_GRACE_MS;
}

/**
 * When work held by relay lease `relay:<id>:<generation>` stops having an owner
 * that could ever report it: at once when that relay row, generation or
 * instance no longer exists, otherwise once the exact relay incarnation has
 * been detached for the reconnect grace and the owner has been up at least as
 * long. Null while that incarnation is attached. Only the same process (same
 * per-process instance id) can reattach; a new worker process never can.
 */
export function relayHolderGoneAt(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  leaseOwner: string,
  ownerInstanceId: string | null,
): number | null {
  const [kind, id, generation] = leaseOwner.split(':');
  if (kind !== 'relay' || !id) return null;
  const relay = snapshot.table('agentBusRelays').get(id);
  if (
    !relay ||
    relay.status !== 'active' ||
    String(relay.generation) !== generation ||
    (ownerInstanceId !== null && ownerInstanceId !== relay.instanceId)
  )
    return -Infinity;
  const attached = ownerPresence(owner)
    .all()
    .some(
      (a) =>
        a.scope.topic === 'relay' &&
        a.scope.relay_id === relay.id &&
        a.scope.binding_generation === relay.generation &&
        a.scope.native_instance_id === relay.instanceId,
    );
  if (attached) return null;
  const state = tracker(owner);
  return Math.max(state.lastRelayAttached.get(id) ?? -Infinity, state.bootAt) + OWNER_RECONNECT_GRACE_MS;
}

/** Latest start of an unended other lifecycle on the same agent address and native transcript. */
function latestSuccessorStart(snapshot: OwnerStateSnapshot, session: Readonly<StateRow<'agentSessions'>>): number | null {
  if (!session.agentBusAddressId || !session.upstreamSessionId) return null;
  let latest: number | null = null;
  for (const next of snapshot.sessions.by('agentBusAddressId', session.agentBusAddressId)) {
    if (next.id === session.id || next.endedAt || next.upstreamSessionId !== session.upstreamSessionId) continue;
    latest = Math.max(latest ?? -Infinity, time(next.startedAt));
  }
  return latest;
}

/**
 * When the holder of a claim or Git registration bound to `(sessionId,
 * generation)` stops counting as present; null while that exact binding is
 * attached. Beyond {@link holderGoneAt}:
 *
 * - A session that moved on to a newer binding generation (a client restart or
 *   rebind of the same launch) can never hold the old binding again; it can only
 *   continue it explicitly (`resource_claim_status({renew:true})`,
 *   `git_register`). It gets the reconnect grace from `since` (when the row last
 *   changed, i.e. became uncertain) to do so. Its own attachment at the newer
 *   generation does not keep the old binding alive.
 * - An unended successor on the same native transcript gets the reconnect grace
 *   from its own start (and from `since`) to continue explicitly. It no longer
 *   keeps the predecessor's hold for as long as it is present: a successor that
 *   never continues the claim used to block every other agent indefinitely.
 */
export function bindingGoneAt(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  sessionId: string | null,
  generation: number | null,
  since: string | null,
): number | null {
  const state = tracker(owner);
  if (!sessionId) return state.bootAt + OWNER_RECONNECT_GRACE_MS;
  const session = snapshot.sessions.get(sessionId);
  if (!session) return -Infinity;
  let at: number;
  if (session.endedAt) at = -Infinity;
  else if (generation !== null && session.bindingGeneration !== generation) {
    if (ownerPresence(owner).session(sessionId, generation).length > 0) return null;
    at = Math.max(time(since), state.bootAt) + OWNER_RECONNECT_GRACE_MS;
  } else {
    const gone = holderGoneAt(owner, snapshot, sessionId);
    if (gone === null) return null;
    at = gone;
  }
  const successor = latestSuccessorStart(snapshot, session);
  return successor === null ? at : Math.max(at, Math.max(successor, time(since), state.bootAt) + OWNER_RECONNECT_GRACE_MS);
}

/** The holder binding is gone and its explicit-continuation window has passed: release what it holds. */
export function bindingReleasable(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  sessionId: string | null,
  generation: number | null,
  since: string | null,
  now: number,
): boolean {
  const gone = bindingGoneAt(owner, snapshot, sessionId, generation, since);
  return gone !== null && gone <= now;
}

/** The owner has been up for at least the reconnect grace, so every live holder has had time to reattach. */
export function ownerSettled(owner: OwnerRuntime, now = Date.now()): boolean {
  return now >= tracker(owner).bootAt + OWNER_RECONNECT_GRACE_MS;
}

/**
 * The holder, or a successor resumed from the same native transcript, is
 * attached right now. Unlike {@link bindingReleasable} there is no grace: a
 * holder that is merely still inside its reconnect grace is not attached.
 */
export function holderAttached(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string | null): boolean {
  if (!sessionId) return false;
  const session = snapshot.sessions.get(sessionId);
  if (!session) return false;
  if (!session.endedAt && sessionAttached(owner, snapshot, sessionId)) return true;
  if (!session.agentBusAddressId || !session.upstreamSessionId) return false;
  return snapshot.sessions.by('agentBusAddressId', session.agentBusAddressId).some((next) =>
    next.id !== session.id && !next.endedAt && next.upstreamSessionId === session.upstreamSessionId &&
    sessionAttached(owner, snapshot, next.id));
}

/**
 * The server's own backstop, not a peer takeover: Git Director state (registrations,
 * merge leases, pending requests) and path/git resource claims of an agent that has been
 * offline this long are released whatever else holds them in place (an uncertain claim
 * whose outcome was reported unknown, a registration kept for an owner that never
 * returned). The peer rules (`soleAgentRefusal`) need only {@link HOLDER_TAKEOVER_GRACE_MS}
 * and the absence of every other agent; this one needs neither.
 */
export const OWNER_OFFLINE_RELEASE_MS = 24 * 3600_000;

/**
 * The last moment the agent behind `sessionId` was seen, or null while the agent is
 * connected. The agent is the session together with every other session on the same bus
 * address (a successor lifecycle or a resumed transcript): one of them attached means
 * the agent is there. A missing session is -Infinity. The evidence is the server's own
 * presence record: the attach edge it observed, else the session's persisted heartbeat.
 */
export function agentOfflineSince(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string): number | null {
  const session = snapshot.sessions.get(sessionId);
  if (!session) return -Infinity;
  const ids = new Set([sessionId]);
  if (session.agentBusAddressId)
    for (const other of snapshot.sessions.by('agentBusAddressId', session.agentBusAddressId)) ids.add(other.id);
  let last = -Infinity;
  for (const id of ids) {
    const seen = sessionLastSeen(owner, snapshot, id);
    if (seen === null) return null;
    last = Math.max(last, seen);
  }
  return last;
}

/**
 * When the agent's hold lapses by the 24 h rule; null while it is connected. The owner's
 * boot time floors the evidence, so a server that was itself down does not count that
 * time against an agent that has had no chance to reconnect.
 */
export function offlineReleaseDueAt(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string | null, fallbackSeen?: number): number | null {
  const seen = sessionId ? agentOfflineSince(owner, snapshot, sessionId) : (fallbackSeen ?? -Infinity);
  if (seen === null) return null;
  return Math.max(seen, tracker(owner).bootAt) + OWNER_OFFLINE_RELEASE_MS;
}

/** The 24 h rule covers claims on files and Git branches; a claim on anything else is not the Director's to sweep. */
export function holdsPathOrGit(resources: unknown): boolean {
  return Array.isArray(resources) && resources.some((r) => r && (r.kind === 'path' || r.kind === 'git'));
}

/** The agent has been offline for {@link OWNER_OFFLINE_RELEASE_MS}: whatever it holds is released. */
export function offlineReleasable(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string | null, now: number, fallbackSeen?: number): boolean {
  const due = offlineReleaseDueAt(owner, snapshot, sessionId, fallbackSeen);
  return due !== null && due <= now;
}

/**
 * When an unended session that is no longer attached is finalized as abandoned
 * (the owner-mode twin of the legacy expireAbandonedSessions sweep). Null while
 * attached, ended, or held by a planned reboot.
 */
export function sessionAbandonDueAt(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  sessionId: string,
  bridgeTtlMs: number,
): number | null {
  const session = snapshot.sessions.get(sessionId);
  if (!session || session.endedAt || session.status === 'reboot_wait') return null;
  if (
    !session.closeRequestedAt &&
    snapshot
      .table('agentRebootHandoffs')
      .all()
      .some((row) => row.oldSessionId === sessionId && row.status === 'armed')
  )
    return null;
  const seen = sessionLastSeen(owner, snapshot, sessionId);
  if (seen === null) return null;
  const suspend = supportsSuspend(session);
  const recovery = suspend && !session.closeRequestedAt && session.suspendAttachmentGeneration === session.bindingGeneration
    ? time(session.suspendRecoveryUntil) : -Infinity;
  return Math.max(
    seen + (suspend ? SUSPEND_RECOVERY_GRACE_MS : bridgeTtlMs),
    Number.isFinite(recovery) ? recovery : tracker(owner).bootAt + bridgeTtlMs,
    ownedCredentialDeadline(snapshot, 'session', sessionId),
  );
}

const RELEASE_STATES = ['disconnected', 'owner_restart'];
/**
 * Earliest moment the liveness reconciliation has work: a claim or Git
 * registration to release, or a session to finalize.
 * Presence and state changes already wake the tick; this covers time alone.
 */
export function livenessDueAt(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, bridgeTtlMs: number): number | null {
  let due = Infinity;
  const holder = (sessionId: string | null, generation: number | null, since: string | null) => {
    const at = bindingGoneAt(owner, snapshot, sessionId, generation, since);
    if (at !== null) due = Math.min(due, at);
  };
  for (const claim of snapshot.claims.all())
    if (claim.state === 'waiting' || (claim.state === 'uncertain' && RELEASE_STATES.includes(claim.uncertaintyReason ?? '')))
      holder(claim.sessionId, claim.generation, claim.updatedAt);
  for (const row of snapshot.table('gitWorktrees').by('status', 'uncertain'))
    if (RELEASE_STATES.includes(row.uncertaintyReason ?? '')) holder(row.agentSessionId, row.agentBindingGeneration, row.updatedAt);
  // The 24 h backstop: the one wake-up for everything an offline agent still holds.
  const offline = (sessionId: string | null, fallbackSeen?: number) => {
    const at = offlineReleaseDueAt(owner, snapshot, sessionId, fallbackSeen);
    if (at !== null) due = Math.min(due, at);
  };
  for (const claim of snapshot.claims.all()) if (claim.state !== 'released' && holdsPathOrGit(claim.resources)) offline(claim.sessionId);
  for (const status of ['active', 'uncertain'] as const)
    for (const row of snapshot.table('gitWorktrees').by('status', status)) offline(row.agentSessionId, time(row.heartbeatAt));
  for (const session of snapshot.sessions.all()) {
    if (session.endedAt) continue;
    const abandon = sessionAbandonDueAt(owner, snapshot, session.id, bridgeTtlMs);
    if (abandon !== null) due = Math.min(due, abandon);
  }
  return Number.isFinite(due) ? due : null;
}
