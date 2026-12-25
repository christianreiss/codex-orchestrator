import { ownerPresence } from '../presence.js';
import type { OwnerRuntime, OwnerMutationContext } from './runtime.js';
import type { OwnerStateSnapshot } from './store.js';
import type { StateRow } from './catalog.js';
import type { Keyring } from '../../security/keyring.js';
import { ownedMessagingHost, ownedEngineState } from './messaging.js';
import { activeHostEngines } from '../../services/host-engine-policy.js';
import type { Engine } from '../../util/engine.js';
import { stageUpdate } from './rows.js';
import { adminAudit } from './admin.js';
import {
  bindingReleasable,
  holderAttached,
  holdsPathOrGit,
  offlineReleasable,
  ownerSettled,
  sessionLastSeen,
  HOLDER_TAKEOVER_GRACE_MS,
  OWNER_RECONNECT_GRACE_MS,
} from './owner-liveness.js';
import { resumedNativeAttachment } from './native-resume.js';
import { ConflictError } from '../../http/errors.js';
import {
  stageScopeEvent,
  coordinationPresent,
  coordinationProtocol,
  type ScopeSession,
} from './coordination.js';
import {
  claimArrivalOrder,
  overlaps,
  waiterBlocks,
  NEGOTIATION_SECONDS,
  type Resource,
} from '../../services/agent-coordination/model.js';
import { stageCoordinationNotice } from './coordination-notices.js';
import { readWorkspace } from '../../services/agent-messaging/workspace.js';

export type OwnedResourceClaim = Readonly<StateRow<'agentResourceClaims'>>;
export function nativeClaimAttachment(
  owner: OwnerRuntime,
  session: ScopeSession,
  nativeInstanceId?: string | null,
) {
  return ownerPresence(owner)
    .session(session.id, session.bindingGeneration, 'session')
    .find(
      (attachment) =>
        attachment.scope.native_instance_id &&
        (!nativeInstanceId || attachment.scope.native_instance_id === nativeInstanceId),
    );
}
/** The session's host credential is current and its engine is enabled for that host. */
function ownerHostValid(snapshot: OwnerStateSnapshot, session: ScopeSession): boolean {
  try {
    const host = ownedMessagingHost(snapshot, session.hostId);
    return (
      host.authFingerprint === session.hostAuthFingerprint &&
      activeHostEngines(host.engines, ownedEngineState(snapshot)).includes(session.engine as Engine)
    );
  } catch {
    return false;
  }
}
export function claimContinuouslyHeld(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  claim: OwnedResourceClaim,
): boolean {
  const session = snapshot.sessions.get(claim.sessionId);
  if (!session || !ownerHostValid(snapshot, session)) return false;
  return Boolean(
    claim.ownershipMode === 'connection' &&
    claim.nativeInstanceId &&
    session &&
    !session.endedAt &&
    session.bindingGeneration === claim.generation &&
    nativeClaimAttachment(owner, session, claim.nativeInstanceId),
  );
}
/**
 * The native attachment that may turn an uncertain connection claim back to
 * active by itself (with a matching `active_claim_ids` report): the exact native
 * instance that took it, attached to the same launch at the claim's binding
 * generation (a reconnect) or at a newer one (a rebind of the same living
 * process, e.g. after a client restart). A rebind also needs the launch to still
 * hold its address binding, so an operator disable or a takeover stays a fence.
 */
function reattachedInstance(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, claim: OwnedResourceClaim) {
  if (claim.ownershipMode !== 'connection' || !claim.nativeInstanceId) return undefined;
  const session = snapshot.sessions.get(claim.sessionId);
  if (!session || session.endedAt || session.bindingGeneration < claim.generation || !ownerHostValid(snapshot, session))
    return undefined;
  if (session.bindingGeneration !== claim.generation && session.agentBusAddressId) {
    const address = snapshot.addresses.get(session.agentBusAddressId);
    if (
      !address ||
      address.enabled !== 1 ||
      address.archivedAt ||
      address.currentSessionId !== session.id ||
      address.bindingGeneration !== session.bindingGeneration
    )
      return undefined;
  }
  return nativeClaimAttachment(owner, session, claim.nativeInstanceId);
}
function reportedActive(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, claim: OwnedResourceClaim) {
  if (claim.state !== 'uncertain' || !['disconnected', 'owner_restart'].includes(claim.uncertaintyReason ?? '')) return undefined;
  const attachment = reattachedInstance(owner, snapshot, claim);
  const report = attachment && (ownerPresence(owner).details(attachment.id) as { active_claim_ids?: unknown } | undefined);
  return Array.isArray(report?.active_claim_ids) && report.active_claim_ids.includes(claim.id)
    ? snapshot.sessions.get(claim.sessionId)!
    : undefined;
}
/**
 * Why a claim is uncertain, or when and why it ended. The server keeps its own
 * release reason (`owner_offline`, `session_ended`, `owner_offline_24h`) in
 * `uncertainty_reason`; a released row without one was released by an agent or
 * an operator, or replaced (`continued_by_claim_id`). Released rows no longer
 * change, so `updated_at` is the release time.
 */
export function claimEnding(claim: OwnedResourceClaim) {
  return claim.state === 'released'
    ? { uncertainty_reason: null, release_reason: claim.uncertaintyReason, released_at: claim.updatedAt }
    : { uncertainty_reason: claim.uncertaintyReason };
}
export function ownedClaimView(claim: OwnedResourceClaim) {
  const continuedBy = claim.state === 'released' && (claim.blockers as Array<{ id: string; state: string }>).find(row => row.state === 'continued');
  return {
    id: claim.id,
    session_id: claim.sessionId,
    generation: claim.generation,
    purpose: claim.purpose,
    resources: claim.resources,
    state: claim.state,
    blockers: claim.blockers,
    ownership_mode: claim.ownershipMode,
    native_instance_id: claim.nativeInstanceId,
    ...claimEnding(claim),
    expires_at: claim.ownershipMode === 'connection' ? null : claim.expiresAt,
    presence_source: 'connection',
    created_at: claim.createdAt,
    isolation_available:
      claim.state === 'waiting' &&
      !claim.repliedAt &&
      Date.now() - Date.parse(claim.createdAt) >= NEGOTIATION_SECONDS * 1000 &&
      (claim.resources as Resource[]).every(
        (resource) => resource.kind === 'path' || resource.kind === 'git',
      ),
    response_received: Boolean(claim.repliedAt),
    ...(continuedBy ? { continued_by_claim_id: continuedBy.id } : {}),
  };
}
export function stageClaimAnnouncement(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  sessionId: string,
  body: Record<string, unknown>,
): void {
  for (const member of ctx.draft.table('agentScopeMembers').by('sessionId', sessionId))
    stageScopeEvent(ctx, keyring, member.scopeId, 'claim', sessionId, body);
}
/** Every CLAIM/1 conflict notice about a waiting claim carries this key, so it can be withdrawn. */
export function claimConflictNoticeKey(claimId: string): string {
  return `claim-conflict:${claimId}`;
}
/**
 * Withdraw the CLAIM/1 conflict notices about `claim` that are still queued and
 * were never handed out, once their recipient no longer needs to answer: the
 * claim stopped waiting (active, released), or the recipient no longer blocks it
 * (`stillBlocking` names the sessions that still do). A notice already leased,
 * presented, accepted, ambiguous or batched into a digest stays as it is.
 */
export function stageConflictNoticeWithdrawal(
  ctx: OwnerMutationContext,
  claim: OwnedResourceClaim,
  stillBlocking: ReadonlySet<string> = new Set(),
): void {
  const key = claimConflictNoticeKey(claim.id),
    now = new Date().toISOString();
  const targets = new Set(
    (claim.blockers as Array<{ session_id?: string; state?: string }>)
      .filter((row) => row.state !== 'waiting' && row.session_id && !stillBlocking.has(row.session_id))
      .map((row) => row.session_id!),
  );
  for (const sessionId of targets) {
    const addressId = ctx.draft.table('agentSessions').get(sessionId)?.agentBusAddressId;
    if (!addressId) continue;
    for (const message of ctx.draft.table('agentBusMessages').by('targetAddressId', addressId))
      if (
        message.coalesceKey === key &&
        message.targetSessionId === sessionId &&
        message.status === 'queued' &&
        !message.acceptedAt &&
        !message.presentedAt &&
        !message.ambiguousAt &&
        !message.leaseOwner &&
        !message.claimId &&
        !message.deliverySessionId
      )
        stageUpdate(ctx, 'agentBusMessages', message.id, {
          status: 'canceled',
          canceledAt: now,
          lastErrorCode: 'claim_conflict_resolved',
          leaseUntil: null,
          updatedAt: now,
        });
  }
}
/**
 * An uncertain claim protects an operation that might still be running, but
 * only while its owner can still come back to finish it. A holder whose session
 * ended, or that has been offline past the reconnect grace (owner-liveness.ts),
 * runs nothing under this claim, so keeping it only blocks everyone else. That
 * covers a crashed agent that is never finalized as well as one that exited.
 * A waiting claim of a gone holder reserves nothing and is released too. Only
 * the connection-loss reasons qualify: an outcome the owner reported as
 * unknown stays uncertain for an operator. A live successor on the same
 * transcript may still continue the claim through
 * `resource_claim_status({renew:true})`, so it keeps the claim while present.
 */
export function claimOwnerGone(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  claim: StateRow<'agentResourceClaims'>,
  now = Date.now(),
): boolean {
  if (
    claim.state !== 'waiting' &&
    (claim.state !== 'uncertain' || !['disconnected', 'owner_restart'].includes(claim.uncertaintyReason ?? ''))
  )
    return false;
  return bindingReleasable(owner, snapshot, claim.sessionId, claim.generation, claim.updatedAt, now);
}
/** The holder session, attached at its current binding, or else an attached unended successor on its transcript. */
function attachedContinuer(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, sessionId: string) {
  const session = snapshot.sessions.get(sessionId);
  if (!session) return undefined;
  const attached = (row: ScopeSession) => !row.endedAt && ownerPresence(owner).session(row.id, row.bindingGeneration).length > 0;
  if (attached(session)) return session;
  if (!session.agentBusAddressId || !session.upstreamSessionId) return undefined;
  return snapshot.sessions.by('agentBusAddressId', session.agentBusAddressId)
    .find((next) => next.id !== session.id && next.upstreamSessionId === session.upstreamSessionId && attached(next));
}
/**
 * The 24 h backstop (`OWNER_OFFLINE_RELEASE_MS`): a path or git claim, in any live state,
 * whose agent has been offline that long. Never true while the agent, or any session on
 * its address, is connected, and never for an agent seen within the window.
 */
export function claimOfflineExpired(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  claim: StateRow<'agentResourceClaims'>,
  now = Date.now(),
): boolean {
  return claim.state !== 'released' && holdsPathOrGit(claim.resources) && offlineReleasable(owner, snapshot, claim.sessionId, now);
}
/** Tell the holder, now or once it is back, that the server ended its claim. Staging skips an ended session. */
function stageAutomaticReleaseNotice(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  recipient: ScopeSession,
  claim: OwnedResourceClaim,
  cause: string,
): void {
  stageCoordinationNotice(
    ctx,
    keyring,
    recipient,
    `CLAIM/1\nYour ${claim.state} resource claim ${claim.id} for ${claim.purpose} was released automatically: ${cause}. It is no longer held. Acquire a new claim with a new client_request_id before any further mutation of its resources, and check first whether another agent changed them meanwhile. This is coordination, not work authorization.`,
  );
}
export function claimReconciliationNeeded(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  now = Date.now(),
): boolean {
  // Promotion is part of reconciliation, so a free queue head must schedule it.
  return snapshot.claims.all().some((claim) => {
    if (claimOfflineExpired(owner, snapshot, claim, now) || claimOwnerGone(owner, snapshot, claim, now)) return true;
    if (claim.state === 'active') return !claimContinuouslyHeld(owner, snapshot, claim);
    return Boolean(reportedActive(owner, snapshot, claim));
  }) || Boolean(promotableClaim(owner, snapshot));
}
export function stageClaimReconciliation(
  ctx: OwnerMutationContext,
  owner: OwnerRuntime,
  keyring: Keyring,
  now = Date.now(),
): boolean {
  let changed = false;
  for (const claim of ctx.draft.table('agentResourceClaims').all()) {
    const snapshot = ctx.draft.view();
    if (claimOfflineExpired(owner, snapshot, claim, now)) {
      // The server's backstop, ahead of every softer rule: nothing an offline agent holds outlives 24 h.
      if (claim.state === 'waiting') stageConflictNoticeWithdrawal(ctx, claim);
      stageUpdate(ctx, 'agentResourceClaims', claim.id, {
        state: 'released',
        uncertaintyReason: 'owner_offline_24h',
        updatedAt: new Date(now).toISOString(),
      });
      stageClaimAnnouncement(ctx, keyring, claim.sessionId, {
        claim_id: claim.id,
        action: 'released',
        reason: 'owner_offline_24h',
        purpose: claim.purpose,
      });
      adminAudit(ctx, 'agent_coordination.owner_offline_24h_release', {
        claim_id: claim.id,
        session_id: claim.sessionId,
        previous_state: claim.state,
        previous_reason: claim.uncertaintyReason,
        reason: 'owner_offline_24h',
      });
      const holder = snapshot.sessions.get(claim.sessionId);
      if (holder) stageAutomaticReleaseNotice(ctx, keyring, holder, claim, 'your session was disconnected for more than 24 hours');
      changed = true;
    } else if (claim.state === 'active' && !claimContinuouslyHeld(owner, snapshot, claim)) {
      stageUpdate(ctx, 'agentResourceClaims', claim.id, {
        state: 'uncertain',
        uncertaintyReason: 'disconnected',
        updatedAt: new Date().toISOString(),
      });
      stageClaimAnnouncement(ctx, keyring, claim.sessionId, {
        claim_id: claim.id,
        action: 'uncertain',
        purpose: claim.purpose,
      });
      changed = true;
    } else if (claimOwnerGone(owner, snapshot, claim, now)) {
      const holder = snapshot.sessions.get(claim.sessionId),
        ended = !holder || Boolean(holder.endedAt),
        reason = ended ? 'session_ended' : 'owner_offline';
      if (claim.state === 'waiting') stageConflictNoticeWithdrawal(ctx, claim);
      stageUpdate(ctx, 'agentResourceClaims', claim.id, {
        state: 'released',
        uncertaintyReason: reason,
        updatedAt: new Date(now).toISOString(),
      });
      stageClaimAnnouncement(ctx, keyring, claim.sessionId, {
        claim_id: claim.id,
        action: 'released',
        reason,
        purpose: claim.purpose,
      });
      adminAudit(ctx, ended ? 'agent_coordination.session_ended_release' : 'agent_coordination.owner_offline_release', {
        claim_id: claim.id,
        session_id: claim.sessionId,
        previous_state: claim.state,
        previous_reason: claim.uncertaintyReason,
      });
      // A later binding or same-transcript successor that is attached but never
      // continued the claim may still believe it holds the resource: tell it.
      // Otherwise the holder is offline but not ended: the notice waits for its return
      // (a network outage longer than the grace leaves the process running).
      const reachable = attachedContinuer(owner, snapshot, claim.sessionId) ?? holder;
      const grace = OWNER_RECONNECT_GRACE_MS / 1000;
      if (reachable)
        stageAutomaticReleaseNotice(ctx, keyring, reachable, claim,
          reachable.id === claim.sessionId && reachable.bindingGeneration === claim.generation
            ? `your session was disconnected for more than ${grace} seconds`
            : `it belongs to an earlier binding and was not continued within ${grace} seconds`);
      changed = true;
    } else {
      // The exact process that took the claim reports it still active, at the
      // same binding or after a rebind of that launch: it continues under the
      // launch's current binding generation.
      const session = reportedActive(owner, snapshot, claim);
      if (!session) continue;
      stageUpdate(ctx, 'agentResourceClaims', claim.id, {
        state: 'active',
        uncertaintyReason: null,
        generation: session.bindingGeneration,
        updatedAt: new Date().toISOString(),
      });
      stageClaimAnnouncement(ctx, keyring, claim.sessionId, {
        claim_id: claim.id,
        action: 'recovered',
        purpose: claim.purpose,
        ...(session.bindingGeneration !== claim.generation
          ? { previous_generation: claim.generation, generation: session.bindingGeneration }
          : {}),
      });
      changed = true;
    }
  }
  // Recoveries and releases above may have changed the head of a queue.
  return stageClaimPromotion(ctx, owner, keyring) || changed;
}
/**
 * Blockers of a claim on `resources`: overlapping active/uncertain claims, legacy
 * presence and merge leases, and overlapping waiting claims ahead of it in arrival
 * order. `exclude` names the claim being evaluated (absent for a new acquisition,
 * which queues behind every existing waiter). A waiter whose owner is not
 * continuously connected neither blocks nor is promoted; it keeps its arrival
 * position for when its original attachment returns.
 */
export function ownedClaimBlockers(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  resources: Resource[],
  exclude?: string,
  caller?: ScopeSession,
) {
  const result: Array<Record<string, unknown> & { id: string; session_id: string; state: string }> = [];
  const subject = exclude ? snapshot.claims.get(exclude) : undefined;
  const ownGrant = (claim: OwnedResourceClaim) =>
    Boolean(
      caller &&
        claim.sessionId === caller.id &&
        claim.generation === caller.bindingGeneration &&
        claim.state === 'active' &&
        claimContinuouslyHeld(owner, snapshot, claim),
    );
  let held: Resource[] | undefined;
  for (const claim of snapshot.claims.all()) {
    if (!['active', 'uncertain', 'waiting'].includes(claim.state) || claim.id === exclude) continue;
    if (ownGrant(claim)) continue;
    if (!(claim.resources as Resource[]).some((a) => resources.some((b) => overlaps(a, b)))) continue;
    if (claim.state === 'waiting') {
      if (subject && claimArrivalOrder(claim, subject) >= 0) continue;
      if (!claimContinuouslyHeld(owner, snapshot, claim)) continue;
      held ??= snapshot.claims.all().filter(ownGrant).flatMap((row) => row.resources as Resource[]);
      if (!waiterBlocks(resources, claim.resources as Resource[], held)) continue;
    }
    const session = snapshot.sessions.get(claim.sessionId),
      address = session?.agentBusAddressId ? snapshot.addresses.get(session.agentBusAddressId) : undefined;
    result.push({
      id: claim.id,
      session_id: claim.sessionId,
      state: claim.state,
      purpose: claim.purpose,
      resources: claim.resources,
      generation: claim.generation,
      owner_address: address?.address ?? null,
      owner_name: session?.launchName ?? null,
      ...(claim.state === 'uncertain' && claim.uncertaintyReason !== 'reported_unknown'
        ? {
            recovery: {
              automatic: true,
              release_after_offline_seconds: OWNER_RECONNECT_GRACE_MS / 1000,
              self_release: true,
              sole_agent_release: true,
              instruction:
                'The owner lost its connection. It can recover the claim by reconnecting, continue it with resource_claim_status({claim_id,renew:true}) from a later binding or resumed transcript, or release it with resource_claim_release. If it stays offline, the claim is released automatically. When you are the only agent present, you may release it yourself with resource_claim_release (outcome completed or canceled and an audited reason). Never release an active claim of a connected agent.',
            },
          }
        : claim.state === 'uncertain'
        ? {
            recovery: {
              method: 'POST',
              path: '/admin/agent-messaging/scopes/resolve',
              claim_id: claim.id,
              operator_required: false,
              self_release: true,
              sole_agent_release: true,
              instruction:
                'The owner reported the outcome unknown. The owner (or its later binding or resumed transcript) can release it once the operation ended; when you are the only agent present you may release it with resource_claim_release (outcome completed or canceled and an audited reason); otherwise an operator verifies the operation ended and resolves it with an audited reason.',
            },
          }
        : {}),
    });
  }
  for (const peer of snapshot.sessions.all()) {
    if (!coordinationPresent(owner, peer) || coordinationProtocol(peer) === 1) continue;
    const workspace = readWorkspace(peer.workspace),
      occupied: Resource = {
        kind: 'path',
        host_id: peer.hostId,
        path: workspace?.git_root ?? workspace?.cwd ?? peer.cwd,
      };
    if (resources.some((resource) => overlaps(resource, occupied)))
      result.push({ id: `presence:${peer.id}`, session_id: peer.id, state: 'limited_coordination' });
  }
  for (const lease of snapshot.table('gitMergeRequests').by('verdict', 'allow')) {
    if (lease.completedAt || Date.parse(lease.leaseExpiresAt ?? '') <= Date.now()) continue;
    const worktree = snapshot.table('gitWorktrees').get(lease.worktreeId),
      clone = worktree && snapshot.table('gitClones').get(worktree.cloneId);
    if (
      !worktree ||
      !clone ||
      (caller &&
        caller.id === worktree.agentSessionId &&
        caller.bindingGeneration === worktree.agentBindingGeneration)
    )
      continue;
    const occupied: Resource = { kind: 'path', host_id: clone.hostId, path: worktree.worktreePath };
    if (
      resources.some(
        (resource) =>
          overlaps(resource, occupied) ||
          (resource.kind === 'git' &&
            resource.host_id === clone.hostId &&
            resource.common_dir === clone.cloneDir &&
            (!resource.branch || resource.branch === lease.targetBranch)),
      )
    )
      result.push({ id: lease.id, session_id: 'legacy', state: 'legacy_merge_lease' });
  }
  return result;
}
/**
 * The first waiting claim, in arrival order, that may become active now: its
 * owner is continuously connected and nothing (including an earlier waiter)
 * blocks it. Waiting claims never promote while coordination is off.
 */
function promotableClaim(owner: OwnerRuntime, snapshot: OwnerStateSnapshot): OwnedResourceClaim | undefined {
  if (snapshot.setting('agent_coordination_enabled') !== '1') return undefined;
  const waiting = snapshot.claims
    .all()
    .filter((claim) => claim.state === 'waiting')
    .sort(claimArrivalOrder);
  for (const claim of waiting) {
    const session = snapshot.sessions.get(claim.sessionId);
    if (!session || session.bindingGeneration !== claim.generation || !claimContinuouslyHeld(owner, snapshot, claim))
      continue;
    if (!ownedClaimBlockers(owner, snapshot, claim.resources as Resource[], claim.id, session).length) return claim;
  }
  return undefined;
}
/**
 * Stage one waiting→active transition: the scope announcement and a non-waking
 * CLAIM/1 notice to the claimant. The state guard makes it once per transition.
 */
export function stageClaimActivation(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  claim: OwnedResourceClaim,
): OwnedResourceClaim {
  // Its blockers have ended: nobody still has to answer the conflict notices about it.
  stageConflictNoticeWithdrawal(ctx, claim);
  const activated = stageUpdate(ctx, 'agentResourceClaims', claim.id, {
    state: 'active',
    blockers: [],
    updatedAt: new Date().toISOString(),
  });
  stageClaimAnnouncement(ctx, keyring, claim.sessionId, { action: 'active', claim_id: claim.id, purpose: claim.purpose });
  const session = ctx.draft.table('agentSessions').get(claim.sessionId);
  if (session)
    stageCoordinationNotice(
      ctx,
      keyring,
      session,
      `CLAIM/1\nYour waiting resource claim ${claim.id} for ${claim.purpose} is now active; its blockers have ended. Check resource_claim_status with claim_id ${claim.id} before each protected mutation and release it with resource_claim_release when the operation ends. This is coordination, not work authorization.`,
    );
  return activated;
}
/** Promote every eligible waiting claim in arrival order; each sees the earlier promotions. */
export function stageClaimPromotion(ctx: OwnerMutationContext, owner: OwnerRuntime, keyring: Keyring): boolean {
  let changed = false;
  for (let claim = promotableClaim(owner, ctx.draft.view()); claim; claim = promotableClaim(owner, ctx.draft.view())) {
    stageClaimActivation(ctx, keyring, claim);
    changed = true;
  }
  // A claim can stay waiting behind someone else after one recipient released.
  const view = ctx.draft.view();
  for (const claim of view.claims.all()) {
    if (claim.state !== 'waiting' || !(claim.blockers as unknown[]).length) continue;
    const holder = view.sessions.get(claim.sessionId);
    const blocking = new Set(
      ownedClaimBlockers(owner, view, claim.resources as Resource[], claim.id, holder ?? undefined)
        .filter((row) => row.state !== 'waiting')
        .map((row) => row.session_id),
    );
    stageConflictNoticeWithdrawal(ctx, claim, blocking);
  }
  return changed;
}
/** Tell a waiting claimant that an operator released its claim before it became active. */
export function stageWaitingClaimRefusal(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  claim: OwnedResourceClaim,
  reason: string,
): void {
  const session = ctx.draft.table('agentSessions').get(claim.sessionId);
  if (session)
    stageCoordinationNotice(
      ctx,
      keyring,
      session,
      `CLAIM/1\nAn operator released your waiting resource claim ${claim.id} for ${claim.purpose} before it became active. Reason: ${reason}\nIt will not become active. Acquire a new claim with a new client_request_id if the work is still needed. This is coordination, not work authorization.`,
    );
}

/** Why the caller may not release a claim it does not continuously hold as the only agent present. */
export type SoleAgentRefusal =
  | 'caller_not_connected'
  | 'claim_active'
  | 'owner_connected'
  | 'owner_recently_connected'
  | 'owner_restart_window'
  | 'other_agent_present'
  | 'merge_lease_live'
  | 'unknown_outcome';
export type ClaimReleaseRule = 'owner' | 'same_agent' | 'sole_agent';

/**
 * Hosts whose agents count as present for a claim. A remote target (an
 * unmanaged SSH host or lab VM) is shared by the whole fleet.
 */
function claimScope(resources: Resource[]): { fleet: boolean; hosts: Set<number> } {
  const hosts = new Set<number>();
  let fleet = false;
  for (const resource of resources) {
    if (resource.kind === 'remote') fleet = true;
    else hosts.add(resource.host_id);
  }
  return { fleet, hosts };
}

/**
 * Rule (b) of the operator decision of 2026-11-29: an agent that is the only
 * one around may release a stale claim, whoever owns it. Null when every
 * condition holds:
 * - the caller is attached with a native instance;
 * - the claim is `uncertain` or `waiting` (never `active`) and no binding of its
 *   owner, nor a successor on the same transcript, is attached, and the owner
 *   was last seen at least {@link HOLDER_TAKEOVER_GRACE_MS} ago;
 * - the owner runtime has been up for the reconnect grace, so after an API
 *   restart every live agent has had time to reattach before anyone looks alone;
 * - no other agent session on a host the claim names (any host, for a remote
 *   target) is attached or was seen within the takeover grace;
 * - no other agent holds a live Git merge lease on those hosts;
 * - the reported outcome is `completed` or `canceled`: a foreign agent cannot
 *   know the outcome, and `unknown` would only make the exclusion permanent.
 */
export function soleAgentRefusal(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  claim: OwnedResourceClaim,
  caller: ScopeSession,
  outcome: string,
  now = Date.now(),
): SoleAgentRefusal | null {
  if (!nativeClaimAttachment(owner, caller)) return 'caller_not_connected';
  if (claim.state !== 'uncertain' && claim.state !== 'waiting') return 'claim_active';
  if (
    claimContinuouslyHeld(owner, snapshot, claim) ||
    ownerPresence(owner).session(claim.sessionId, claim.generation).length > 0 ||
    holderAttached(owner, snapshot, claim.sessionId)
  )
    return 'owner_connected';
  if (!ownerSettled(owner, now)) return 'owner_restart_window';
  const seen = sessionLastSeen(owner, snapshot, claim.sessionId);
  if (seen === null || seen + HOLDER_TAKEOVER_GRACE_MS > now) return 'owner_recently_connected';
  const scope = claimScope(claim.resources as Resource[]);
  const inScope = (hostId: number) => scope.fleet || scope.hosts.has(hostId);
  for (const peer of snapshot.sessions.all()) {
    if (peer.id === caller.id || peer.id === claim.sessionId || peer.endedAt || !inScope(peer.hostId)) continue;
    if (snapshot.hosts.get(peer.hostId)?.internalRole) continue;
    const last = sessionLastSeen(owner, snapshot, peer.id);
    if (last === null || last + HOLDER_TAKEOVER_GRACE_MS > now) return 'other_agent_present';
  }
  for (const lease of snapshot.table('gitMergeRequests').by('verdict', 'allow')) {
    if (lease.completedAt || Date.parse(lease.leaseExpiresAt ?? '') <= now) continue;
    const worktree = snapshot.table('gitWorktrees').get(lease.worktreeId),
      clone = worktree && snapshot.table('gitClones').get(worktree.cloneId);
    if (!worktree || !clone || worktree.agentSessionId === caller.id) continue;
    if (inScope(clone.hostId)) return 'merge_lease_live';
  }
  if (outcome === 'unknown') return 'unknown_outcome';
  return null;
}

const SOLE_AGENT_REFUSAL_TEXT: Record<SoleAgentRefusal, string> = {
  caller_not_connected: 'your session has no live native connection',
  claim_active: 'the claim is active',
  owner_connected: 'its owner (or a successor on the same transcript) is connected',
  owner_recently_connected: `its owner was connected within the last ${HOLDER_TAKEOVER_GRACE_MS / 1000} seconds`,
  owner_restart_window: `the API restarted less than ${OWNER_RECONNECT_GRACE_MS / 1000} seconds ago and agents may still be reconnecting`,
  other_agent_present: 'another agent is present on a host this claim names (any host, for a remote target)',
  merge_lease_live: 'another agent holds a live Git merge lease on a host this claim names',
  unknown_outcome: 'only the owner may report an unknown outcome; report completed or canceled',
};

/**
 * Who may release a claim, in order: its continuously connected owner; the same
 * agent from a later binding of the launch, a resumed native transcript, or a
 * restarted process of the same binding (rule a); or the only agent present
 * (rule b, {@link soleAgentRefusal}). Throws `claim_owner_uncertain` otherwise.
 */
export function claimReleaseRule(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  claim: OwnedResourceClaim,
  caller: ScopeSession,
  outcome: string,
  guidance: string,
  now = Date.now(),
): ClaimReleaseRule {
  const held = claimContinuouslyHeld(owner, snapshot, claim);
  if (held && claim.sessionId === caller.id && claim.generation === caller.bindingGeneration) return 'owner';
  if (!held && sameAgentRelease(owner, snapshot, claim, caller)) return 'same_agent';
  const refusal = soleAgentRefusal(owner, snapshot, claim, caller, outcome, now);
  if (!refusal) return 'sole_agent';
  throw new ConflictError(
    `Original owner proof required to release this claim, and the only-agent release does not apply: ${SOLE_AGENT_REFUSAL_TEXT[refusal]}.` + guidance,
    'claim_owner_uncertain',
    { release_refusal: refusal },
  );
}

/** Rule (a): the caller is the same agent as the claim's owner binding, which is detached. */
function sameAgentRelease(
  owner: OwnerRuntime,
  snapshot: OwnerStateSnapshot,
  claim: OwnedResourceClaim,
  caller: ScopeSession,
): boolean {
  if (resumedNativeAttachment(owner, snapshot, claim.sessionId, claim.generation, caller)) return true;
  // A restarted process of the same launch and binding: the original native
  // instance is gone and the caller proves its own connection.
  return (
    claim.sessionId === caller.id &&
    claim.generation === caller.bindingGeneration &&
    !caller.endedAt &&
    Boolean(nativeClaimAttachment(owner, caller)) &&
    !(claim.nativeInstanceId && nativeClaimAttachment(owner, caller, claim.nativeInstanceId))
  );
}
