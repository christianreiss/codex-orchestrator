import { isDeepStrictEqual } from 'node:util';
import { claimConnectionError } from './claim-connection-error.js';
import { CLAIM_RECOVERY_GUIDANCE } from './recovery-guidance.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { ScopeSession } from '../../control-plane/state/coordination.js';
import { canonicalCommand } from '../../control-plane/commands.js';
import { persistAuditLog } from '../audit-log.js';
import { resumedNativeAttachment } from '../../control-plane/state/native-resume.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { coordinationSession, coordinationProtocol, coordinationPresent, scopeMembers, stageScopeReconciliation } from '../../control-plane/state/coordination.js';
import { claimContinuouslyHeld, claimReleaseRule, nativeClaimAttachment, ownedClaimView, ownedClaimBlockers, stageClaimReconciliation, stageClaimAnnouncement, stageClaimActivation, stageClaimPromotion, stageWaitingClaimRefusal, stageConflictNoticeWithdrawal, claimConflictNoticeKey } from '../../control-plane/state/resource-claims.js';
import { stageCoordinationNotice, type CoordinationNoticeOptions } from '../../control-plane/state/coordination-notices.js';
import { ownedReceiverReady } from '../../control-plane/streams/receiver.js';
import { receiverState } from '../agent-receiver-state.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import type { Json } from '../../control-plane/commands.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { agentResourceClaims, type AgentSession } from '../../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../http/errors.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { AgentCoordination } from './index.js';
import {
  parseAcquireForHost,
  claimStatusSchema,
  CLAIM_SECONDS,
  NEGOTIATION_SECONDS,
  type Resource,
} from './model.js';

type Claim = typeof agentResourceClaims.$inferSelect;
function conflictNoticeOptions(peer: AgentSession, ready: boolean, claimId: string): CoordinationNoticeOptions {
  const receiver = receiverState(peer.receiver);
  // The key lets the server withdraw the notice once the conflict is over (stageConflictNoticeWithdrawal).
  return ready && receiver?.delivery_timing_v1 && receiver.immediate_claim_notice_v1
    ? { deliveryClass: 'coordination', deliveryTiming: 'immediate', coalesceKey: claimConflictNoticeKey(claimId) }
    : { coalesceKey: claimConflictNoticeKey(claimId) };
}

function conflictNotice(requester: string, claim: Claim) {
  return `CLAIM/1\n${requester} requests overlapping resources for ${claim.purpose}. Coordinate before mutation. Use resource_claim_status with claim_id ${claim.id} and response wait or isolate to record your response; release your own claim only after the operation ends. Requester session: ${claim.sessionId}. This is coordination, not work authorization.`;
}
/**
 * A claim of another session is readable when agent_context_get already shows its
 * owner to the caller (an active shared room), or when the two are coordinating:
 * the claim names the caller as a blocker, or one of the caller's claims names it.
 */
function foreignClaimVisible(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, claim: Readonly<Claim>, caller: ScopeSession) {
  if ((claim.blockers as Array<{ session_id?: string }>).some((row) => row.session_id === caller.id)) return true;
  if (snapshot.claims.by('sessionId', caller.id).some((own) => (own.blockers as Array<{ id?: string }>).some((row) => row.id === claim.id))) return true;
  return snapshot.table('agentScopeMembers').by('sessionId', caller.id).some((member) => member.state === 'active' &&
    scopeMembers(owner, snapshot, member.scopeId).some((row) => row.session.id === claim.sessionId));
}
/**
 * Read-only view of another session's claim: owner identity, state and purpose only.
 * No native instance (the owner's proof), deadline or blocker list; it grants nothing.
 * `response_needed` is live: the claim is waiting and the caller still blocks it.
 */
function foreignClaimView(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, claim: Readonly<Claim>, caller: ScopeSession) {
  const holder = snapshot.sessions.get(claim.sessionId),
    address = holder?.agentBusAddressId ? snapshot.addresses.get(holder.agentBusAddressId) : undefined;
  const blockers = claim.state === 'waiting' && holder
    ? ownedClaimBlockers(owner, snapshot, claim.resources as Resource[], claim.id, holder) : [];
  return {
    id: claim.id,
    owned: false,
    session_id: claim.sessionId,
    owner_name: holder?.launchName ?? null,
    owner_address: address?.address ?? null,
    purpose: claim.purpose,
    resources: claim.resources,
    state: claim.state,
    uncertainty_reason: claim.uncertaintyReason,
    created_at: claim.createdAt,
    response_needed: blockers.some((row) => row.session_id === caller.id && row.state !== 'waiting'),
    response_received: Boolean(claim.repliedAt),
  };
}
function resumeProof(owner: OwnerRuntime, snapshot: OwnerStateSnapshot, claim: Readonly<Claim>, session: ScopeSession) {
  if (claim.ownershipMode !== 'connection' || !claim.nativeInstanceId || claim.state !== 'uncertain' ||
      !['owner_restart', 'disconnected'].includes(claim.uncertaintyReason ?? '')) return undefined;
  return resumedNativeAttachment(owner, snapshot, claim.sessionId, claim.generation, session);
}

const SAME_AGENT_HINT =
  '. It is your own claim from an earlier binding or lifecycle: continue it with resource_claim_status({claim_id,renew:true}) or release it with resource_claim_release.';
const SAME_AGENT_RELEASE_HINT =
  '. It is your own claim from an earlier binding or lifecycle; it cannot be renewed in its state (waiting or reported unknown): release it with resource_claim_release and acquire a new claim if the work continues.';
function soleAgentReleaseNotice(releaser: string, claim: Claim, reason: string) {
  return `CLAIM/1\n${releaser} released your ${claim.state} resource claim ${claim.id} for ${claim.purpose} as the only agent present while you were disconnected. Reason: ${reason}\nIt is no longer held. Acquire a new claim with a new client_request_id before any further mutation of its resources. This is coordination, not work authorization.`;
}

export class ResourceClaims {
  constructor(private readonly core: AgentCoordination) {}
  view(claim: Claim) {
    return {
      id: claim.id,
      session_id: claim.sessionId,
      generation: claim.generation,
      purpose: claim.purpose,
      resources: claim.resources,
      state: claim.state,
      blockers: claim.blockers,
      expires_at: claim.expiresAt,
      created_at: claim.createdAt,
      isolation_available:
        claim.state === 'waiting' &&
        !claim.repliedAt &&
        Date.now() - Date.parse(claim.createdAt) >= NEGOTIATION_SECONDS * 1000 &&
        (claim.resources as Resource[]).every((r) => r.kind === 'path' || r.kind === 'git'),
      response_received: Boolean(claim.repliedAt),
    };
  }
  async acquire(id: string, token: string, input: unknown) {
    const owner = ownerRuntimeFor(this.core.db);
    const admitted = coordinationSession(owner,owner.state.snapshot(),id,token)!;
    const body = parseAcquireForHost(input, admitted.hostId);
    const nativeInstanceId = nativeClaimAttachment(owner,admitted)?.scope.native_instance_id;
    if (!nativeInstanceId) throw claimConnectionError(owner, owner.state.snapshot(), admitted);
    const result = await mutateOwnerState(owner,{ kind: 'coordination.claim.acquire', principal: `session:${id}`, id: body.client_request_id, payload: body as Json, authorize: snapshot => { const current = coordinationSession(owner,snapshot,id,token)!; if (!nativeClaimAttachment(owner,current,nativeInstanceId)) throw claimConnectionError(owner, snapshot, current, 'Native connection changed', nativeInstanceId); }, prepare: ctx => {
      const session = coordinationSession(owner,ctx.snapshot,id,token)!;
      if (coordinationProtocol(session) !== 1) throw new ForbiddenError('Scope protocol 1 required');
      const attachment = nativeClaimAttachment(owner,session,nativeInstanceId);
      if (!attachment?.scope.native_instance_id) throw claimConnectionError(owner, ctx.snapshot, session, undefined, nativeInstanceId);
      stageScopeReconciliation(ctx,owner,this.core.keyring); stageClaimReconciliation(ctx,owner,this.core.keyring);
      const existing = ctx.draft.table('agentResourceClaims').by('sessionId',id).find(row => row.requestId === body.client_request_id);
      if (existing) {
        if (existing.purpose !== body.purpose || !isDeepStrictEqual(existing.resources, body.resources)) throw new ConflictError('Claim request ID reused', 'claim_request_conflict');
        return ownedClaimView(existing) as Json;
      }
      if (body.resources.some(resource => resource.kind !== 'remote' && (!ctx.draft.table('hosts').get(resource.host_id) || ctx.draft.table('hosts').get(resource.host_id)?.internalRole))) throw new NotFoundError('Target host not found');
      // created_at is the queue position: keep it strictly after every waiting
      // claim so same-millisecond arrivals cannot swap order.
      const lastWaiting = Math.max(0, ...ctx.draft.table('agentResourceClaims').all().filter(row => row.state === 'waiting').map(row => Date.parse(row.createdAt)).filter(Number.isFinite));
      const blockers = ownedClaimBlockers(owner,ctx.draft.view(),body.resources,undefined,session), now = new Date(Math.max(Date.now(), lastWaiting + 1)).toISOString();
      const claim: Claim = { id: randomUUID(), sessionId: id, generation: session.bindingGeneration, nativeInstanceId: attachment.scope.native_instance_id, ownershipMode: 'connection', uncertaintyReason: null, requestId: body.client_request_id, purpose: body.purpose, resources: body.resources, state: blockers.length ? 'waiting' : 'active', blockers, repliedAt: null, expiresAt: new Date(Date.now()+(blockers.length ? NEGOTIATION_SECONDS+CLAIM_SECONDS : CLAIM_SECONDS)*1000).toISOString(), createdAt: now, updatedAt: now };
      ctx.draft.upsert('agentResourceClaims',claim); ctx.write(async tx => tx.insert(agentResourceClaims).values(claim));
      stageClaimAnnouncement(ctx,this.core.keyring,id,{ action: claim.state, claim_id: claim.id, purpose: claim.purpose, blockers });
      // Earlier waiters hold nothing to release; only current holders are asked to coordinate.
      for (const peerId of new Set(blockers.filter(row => row.state !== 'waiting').map(row => row.session_id))) {
        const peer = ctx.draft.table('agentSessions').get(peerId);
        if (peer && coordinationPresent(owner, peer))
          stageCoordinationNotice(ctx, this.core.keyring, peer, conflictNotice(session.launchName ?? id, claim),
            conflictNoticeOptions(peer, ownedReceiverReady(owner, peer, 'peer'), claim.id));
      }
      return ownedClaimView(claim) as Json;
    } });
    wsPublisher.publish('agent_coordination.changed',{}); return result as ReturnType<typeof ownedClaimView>;
  }
  async status(id: string, token: string, input: unknown) {
    const body = claimStatusSchema.parse(input);
    const owner = ownerRuntimeFor(this.core.db);
    coordinationSession(owner,owner.state.snapshot(),id,token,true);
    await this.core.reconcileOwned();
    const snapshot = owner.state.snapshot(), session = coordinationSession(owner,snapshot,id,token,true)!;
    const current = snapshot.claims.get(body.claim_id); if (!current) throw new NotFoundError('Claim not found');
    if (!body.response && current.sessionId === id && current.generation === session.bindingGeneration && current.state === 'active' && claimContinuouslyHeld(owner,snapshot,current)) return ownedClaimView(current);
    // Another owner's claim: read-only owner metadata when the caller can already see it
    // (shared room, or the two claims block each other). Same-agent continuations keep their refusal and hint.
    if (!body.response && !body.renew && current.sessionId !== id &&
        (current.state === 'released' || !resumedNativeAttachment(owner,snapshot,current.sessionId,current.generation,session)) &&
        foreignClaimVisible(owner,snapshot,current,session))
      return foreignClaimView(owner,snapshot,current,session) as unknown as ReturnType<typeof ownedClaimView>;
    const resumedInstance = body.renew ? resumeProof(owner,snapshot,current,session)?.scope.native_instance_id : undefined;
    return await mutateOwnerState(owner,{ kind: 'coordination.claim.status', principal: `session:${id}`, payload: body as Json,
      authorize: snapshot => {
        const currentSession = coordinationSession(owner,snapshot,id,token,true)!;
        if (!body.renew) return;
        const claim = snapshot.claims.get(body.claim_id);
        const originalOwner = claim && claim.sessionId === currentSession.id &&
          claim.generation === currentSession.bindingGeneration && claimContinuouslyHeld(owner,snapshot,claim);
        const continuation = claim && resumedInstance &&
          resumeProof(owner,snapshot,claim,currentSession)?.scope.native_instance_id === resumedInstance;
        if (!originalOwner && !continuation)
          throw claimConnectionError(owner, snapshot, currentSession, 'Original native connection, a later binding of the same launch, or a resumed transcript whose earlier lifecycle is detached is required', claim?.sessionId === currentSession.id ? claim.nativeInstanceId : undefined);
      }, prepare: ctx => {
      const session = coordinationSession(owner,ctx.snapshot,id,token,true)!;
      let claim = ctx.draft.table('agentResourceClaims').get(body.claim_id); if (!claim) throw new NotFoundError('Claim not found');
      if (body.response) {
        if (!(claim.blockers as Array<{session_id:string;state:string}>).some(row => row.session_id === id && row.state !== 'waiting')) throw new ForbiddenError('Only a conflicting owner may answer');
        claim = stageUpdate(ctx,'agentResourceClaims',claim.id,{ repliedAt: new Date().toISOString() });
        stageClaimAnnouncement(ctx,this.core.keyring,claim.sessionId,{ action: 'response', claim_id: claim.id, response: body.response, responder: id });
        return ownedClaimView(claim) as Json;
      }
      if ((claim.sessionId !== id || claim.generation !== session.bindingGeneration) && body.renew) {
        const attachment = resumeProof(owner,ctx.draft.view(),claim,session);
        if (attachment && attachment.scope.native_instance_id === resumedInstance) {
          const previousSessionId = claim.sessionId, previousGeneration = claim.generation;
          const collision = ctx.draft.table('agentResourceClaims').by('sessionId', session.id)
            .find(row => row.id !== claim!.id && row.requestId === claim!.requestId);
          if (collision) {
            if (collision.state !== 'waiting' || collision.purpose !== claim.purpose ||
                canonicalCommand(collision.resources as Json) !== canonicalCommand(claim.resources as Json))
              throw new ConflictError('The resumed session already used this request ID for different work','claim_request_conflict');
            // A retry may have queued the same request in the new lifecycle.
            // Preserve its idempotency key on the continued grant, and retain
            // the canceled waiting row under a fresh internal identity.
            stageUpdate(ctx,'agentResourceClaims',collision.id,{ requestId: randomUUID(), state: 'released', uncertaintyReason: null, blockers: [{ id: claim.id, session_id: session.id, state: 'continued' }], updatedAt: new Date().toISOString() });
          }
          claim = stageUpdate(ctx,'agentResourceClaims',claim.id,{ sessionId: session.id, generation: session.bindingGeneration, nativeInstanceId: attachment.scope.native_instance_id!, state: 'active', uncertaintyReason: null, updatedAt: new Date().toISOString() });
          const event = { action: 'resumed', claim_id: claim.id, previous_session_id: previousSessionId, previous_generation: previousGeneration, session_id: session.id, generation: session.bindingGeneration, native_session_id: session.upstreamSessionId, superseded_waiting_claim_id: collision?.id ?? null };
          ctx.write(tx => persistAuditLog(tx, { hostId: session.hostId, engine: session.engine, action: 'resource_claim.resumed', details: JSON.stringify(event), createdAt: new Date().toISOString() }));
          stageClaimAnnouncement(ctx,this.core.keyring,previousSessionId,event);
          if (previousSessionId !== session.id) stageClaimAnnouncement(ctx,this.core.keyring,session.id,event);
        }
      }
      // Read-only status never transfers ownership; tell the same agent how to continue or release.
      const ownHint = claim.state === 'released' || !resumedNativeAttachment(owner,ctx.snapshot,claim.sessionId,claim.generation,session) ? ''
        : resumeProof(owner,ctx.snapshot,claim,session) ? SAME_AGENT_HINT : SAME_AGENT_RELEASE_HINT;
      if (claim.sessionId !== id) throw new ForbiddenError('Claim belongs to another session' + ownHint);
      if (claim.generation !== session.bindingGeneration) throw new ConflictError('Claim belongs to an older binding' + ownHint,'claim_generation_stale');
      const proof = claimContinuouslyHeld(owner,ctx.snapshot,claim);
      if (body.renew && claim.state === 'uncertain' && ['owner_restart','disconnected'].includes(claim.uncertaintyReason ?? '') && proof) {
        claim = stageUpdate(ctx,'agentResourceClaims',claim.id,{ state: 'active', uncertaintyReason: null, updatedAt: new Date().toISOString() });
        stageClaimAnnouncement(ctx,this.core.keyring,id,{ action: 'recovered', claim_id: claim.id, purpose: claim.purpose });
      }
      if (claim.state === 'waiting' && ctx.snapshot.setting('agent_coordination_enabled') === '1') {
        const blockers = ownedClaimBlockers(owner,ctx.draft.view(),claim.resources as Resource[],claim.id,session);
        if (!blockers.length && !proof) throw claimConnectionError(owner, ctx.snapshot, session, 'The original native attachment is required to activate this claim', claim.nativeInstanceId);
        if (!blockers.length) claim = stageClaimActivation(ctx,this.core.keyring,claim);
        else if (!isDeepStrictEqual(blockers, claim.blockers)) claim = stageUpdate(ctx,'agentResourceClaims',claim.id,{ blockers,updatedAt:new Date().toISOString() });
      }
      if (body.renew && (!['active','waiting'].includes(claim.state) || !proof)) throw new ConflictError('Only the original connected owner can renew a live claim','claim_not_active');
      return ownedClaimView(claim) as Json;
    } }) as ReturnType<typeof ownedClaimView>;
  }
  async release(id: string | null, token: string | null, input: unknown, operatorId?: number) {
    const body = z
      .object({
        claim_id: z.guid(),
        outcome: z.enum(['completed', 'canceled', 'unknown']),
        reason: z.string().trim().min(1).max(1000),
      })
      .strict()
      .parse(input);
    const owner = ownerRuntimeFor(this.core.db);
    // Presence is not snapshot state: the rule is re-evaluated by authorize at commit.
    const rule = (snapshot: OwnerStateSnapshot, session: ScopeSession | null, claim: Claim | undefined) =>
      session && claim && claim.state !== 'released' ? claimReleaseRule(owner, snapshot, claim, session, body.outcome, CLAIM_RECOVERY_GUIDANCE) : null;
    const result = await mutateOwnerState(owner,{ kind: 'coordination.claim.release', principal: id ? `session:${id}` : `admin:${operatorId ?? 'unknown'}`, payload: body, authorize: snapshot => { rule(snapshot, coordinationSession(owner,snapshot,id,token,true), snapshot.claims.get(body.claim_id)); }, prepare: ctx => {
      const session = coordinationSession(owner,ctx.snapshot,id,token,true), claim = ctx.draft.table('agentResourceClaims').get(body.claim_id);
      if (!claim) throw new NotFoundError('Claim not found');
      if (!session && !operatorId) throw new ForbiddenError('Operator required');
      const applied = rule(ctx.snapshot, session, claim);
      if (operatorId) adminAudit(ctx,'agent_coordination.resolved',{claim_id:claim.id,admin_user_id:operatorId,outcome:body.outcome,reason:body.reason});
      const state = body.outcome === 'unknown' ? 'uncertain' : 'released';
      // Never disclose a foreign owner's native instance (it is that owner's proof).
      const foreign = (view: ReturnType<typeof ownedClaimView>) => ({ ...view, native_instance_id: null });
      if (claim.state === 'released') return (session && claim.sessionId !== session.id ? foreign(ownedClaimView(claim)) : ownedClaimView(claim)) as Json;
      const now = new Date().toISOString();
      const updated = stageUpdate(ctx,'agentResourceClaims',claim.id,{ state, uncertaintyReason: state === 'uncertain' ? 'reported_unknown' : null, updatedAt: now });
      const byOther = Boolean(session && applied !== 'owner');
      stageClaimAnnouncement(ctx,this.core.keyring,claim.sessionId,{ action: state, claim_id: claim.id, reason: body.reason, ...(operatorId ? { operator_id: operatorId } : {}), ...(byOther ? { released_by_session_id: session!.id, release_rule: applied } : {}) });
      if (byOther) {
        // Self-service release outside the original connection: audited like the automatic releases.
        adminAudit(ctx, applied === 'sole_agent' ? 'agent_coordination.sole_agent_release' : 'agent_coordination.same_agent_release', {
          claim_id: claim.id, owner_session_id: claim.sessionId, owner_generation: claim.generation,
          session_id: session!.id, generation: session!.bindingGeneration, agent_id: session!.agentBusAddressId,
          rule: applied, outcome: body.outcome, reason: body.reason, previous_state: claim.state, previous_reason: claim.uncertaintyReason,
        }, now, session!.hostId);
        if (claim.sessionId !== session!.id) stageClaimAnnouncement(ctx,this.core.keyring,session!.id,{ action: state, claim_id: claim.id, reason: body.reason, released_by_session_id: session!.id, release_rule: applied });
        const ownerSession = ctx.draft.table('agentSessions').get(claim.sessionId);
        if (applied === 'sole_agent' && ownerSession && !ownerSession.endedAt)
          stageCoordinationNotice(ctx, this.core.keyring, ownerSession, soleAgentReleaseNotice(session!.launchName ?? session!.id, claim, body.reason));
      }
      if (claim.state === 'waiting') stageConflictNoticeWithdrawal(ctx,claim);
      if (!session && claim.state === 'waiting' && state === 'released') stageWaitingClaimRefusal(ctx,this.core.keyring,claim,body.reason);
      // Hand freed resources to the queue in the same commit, before any later acquisition.
      stageClaimPromotion(ctx,owner,this.core.keyring);
      const view = ownedClaimView(updated);
      return { ...(applied === 'sole_agent' ? foreign(view) : view), ...(byOther ? { release_rule: applied } : {}) } as Json;
    } });
    wsPublisher.publish('agent_coordination.changed',{}); return result as ReturnType<typeof ownedClaimView>;
  }
}
