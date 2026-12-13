import { stageUpdate, stageDelete } from '../../control-plane/state/rows.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import type { Json } from '../../control-plane/commands.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerMutationContext } from '../../control-plane/state/runtime.js';
import { pendingScopeEvents, SCOPE_DISPATCH_PAGE } from '../../control-plane/state/scope-history.js';
import { coordinationSession, stageScopeReconciliation, scopeSnapshot, scopeMembers, scopeMemberView, requireScopeMembership, stageScopeDispatch } from '../../control-plane/state/coordination.js';
import { claimReconciliationNeeded, stageClaimReconciliation, ownedClaimView } from '../../control-plane/state/resource-claims.js';
import { livenessReconciliationNeeded, stageOwnerLiveness } from '../../control-plane/state/session-abandonment.js';
import { sessionTaskTitles } from '../agent-messaging/task-titles.js';
import { and, asc, desc, eq, gt, inArray, lt, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import {
  agentScopeBindings,
  agentScopeMembers,
  agentScopeEvents,
  agentSessions,
  hosts,
  versions,
  type AgentSession,
} from '../../db/schema.js';
import type { Env } from '../../env.js';
import { NotFoundError } from '../../http/errors.js';
import { decrypt } from '../../security/secret-box.js';
import type { Keyring } from '../../security/keyring.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { AgentMessagingService } from '../agent-messaging.js';
import { AgentRoomChat } from '../agent-room-chat/index.js';
import type { AgentMessagingDb } from '../agent-messaging/types.js';
import { normalizeWorkspace, readWorkspace, workspaceInputSchema } from '../agent-messaging/workspace.js';
import { isFreshPresenceTimestamp } from '../agent-presence.js';
import { messagingHostEligible } from '../agent-messaging/eligibility.js';
import { activeHostEngines, readFleetEngineState } from '../engine-switch.js';
import { compactContextAck, repositoryIdentity, roomReadSchema, roomSendSchema } from './model.js';
import { ResourceClaims } from './claims.js';

export const COORDINATION_ENABLED = 'agent_coordination_enabled';
export const contextUpdateSchema = z
  .object({
    workspace: workspaceInputSchema.optional(),
    project_slug: z.string().min(1).max(191).nullable().optional(),
  })
  .strict();
type Event = typeof agentScopeEvents.$inferSelect;
export class AgentCoordination {
  private ticking: Promise<void> | undefined;
  readonly claims: ResourceClaims;
  constructor(
    readonly db: Database,
    readonly env: Env,
    readonly keyring: Keyring,
    readonly bus: AgentMessagingService,
  ) {
    this.claims = new ResourceClaims(this);
  }
  async enabled(tx: AgentMessagingDb = this.db) {
    const owner = ownerRuntimeFor(tx);
    owner.assertOwner(); return owner.state.snapshot().setting(COORDINATION_ENABLED) === '1';
  }
  /**
   * `now` is injectable so tests can step past the reconnect grace; production
   * always passes the wall clock. Liveness runs first: a session finalized as
   * abandoned here releases its claims in the same commit.
   */
  async reconcileOwned(now = Date.now()): Promise<void> {
    const owner = ownerRuntimeFor(this.db); owner.assertOwner();
    const snapshot = owner.state.snapshot(), draft = owner.state.begin();
    const preview: OwnerMutationContext = { snapshot, draft, revision: { epoch: snapshot.revision.epoch, sequence: snapshot.revision.sequence + 1n }, write() {}, effect() { throw new Error('Reconciliation must not dispatch external effects'); } };
    if (!stageScopeReconciliation(preview, owner, this.keyring) && !claimReconciliationNeeded(owner,snapshot,now) && !livenessReconciliationNeeded(owner,snapshot,this.env,now)) return;
    await mutateOwnerState(owner,{ kind: 'coordination.reconcile', payload: {}, prepare: ctx => {
      stageOwnerLiveness(ctx,owner,this.keyring,this.env,now); stageScopeReconciliation(ctx,owner,this.keyring); stageClaimReconciliation(ctx,owner,this.keyring,now); return null;
    } });
  }
  async state() {
    return { enabled: await this.enabled(), protocol: 1, shell_enforcement: false };
  }
  async setEnabled(enabled: boolean, adminUserId?: number) {
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner,{kind:'coordination.state.set',payload:{enabled,adminUserId:adminUserId ?? null},prepare:ctx => {
      const row = {name:COORDINATION_ENABLED,version:enabled?'1':'0',updatedAt:new Date().toISOString()};
      ctx.draft.upsert('versions',row); ctx.write(async tx => tx.insert(versions).values(row).onDuplicateKeyUpdate({set:{version:row.version,updatedAt:row.updatedAt}}));
      if (adminUserId !== undefined) adminAudit(ctx,'agent_coordination.state',{enabled,admin_user_id:adminUserId});
      stageScopeReconciliation(ctx,owner,this.keyring); stageClaimReconciliation(ctx,owner,this.keyring);
      return null;
    }});
    wsPublisher.publish('agent_coordination.changed',{}); return {enabled,protocol:1,shell_enforcement:false};
  }
  present(session: AgentSession, now = Date.now()) {
    return (
      !session.endedAt &&
      isFreshPresenceTimestamp(
        session.heartbeatAt,
        now - this.env.AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS * 1000,
        now,
      )
    );
  }
  decode(event: Event): Record<string, unknown> {
    return JSON.parse(decrypt(event.bodyEnc, this.keyring)) as Record<string, unknown>;
  }
  async members(tx: AgentMessagingDb, scopeId: string) {
    const rows = await tx
      .select({ member: agentScopeMembers, session: agentSessions, host: hosts })
      .from(agentScopeMembers)
      .innerJoin(agentSessions, eq(agentScopeMembers.sessionId, agentSessions.id))
      .innerJoin(hosts, eq(agentSessions.hostId, hosts.id))
      .where(and(eq(agentScopeMembers.scopeId, scopeId), eq(agentScopeMembers.state, 'active')));
    const engines = await readFleetEngineState(tx);
    const titles = await sessionTaskTitles(
      tx,
      rows.map((r) => r.session),
    );
    return rows
      .map((r) => ({ ...r, taskTitle: titles.get(r.session.id) ?? null }))
      .filter(
        (r) =>
          this.present(r.session) &&
          r.host.status === 'active' &&
          !r.host.internalRole &&
          messagingHostEligible(r.host) &&
          activeHostEngines(r.host.engines, engines).includes(
            r.session.engine as 'codex' | 'claude' | 'grok' | 'kimi',
          ),
      );
  }
  async context(id: string | null, token: string | null) {
    const owner = ownerRuntimeFor(this.db);
    coordinationSession(owner,owner.state.snapshot(),id,token,true); await this.reconcileOwned();
    const snapshot = owner.state.snapshot(), session = coordinationSession(owner,snapshot,id,token,true);
    return scopeSnapshot(owner,snapshot,session,claim => ownedClaimView(claim));
  }
  async update(id: string, token: string, input: unknown) {
    const body = contextUpdateSchema.parse(input);
    const owner = ownerRuntimeFor(this.db);
    const result = await mutateOwnerState(owner,{kind:'coordination.context.update',principal:`session:${id}`,payload:JSON.parse(JSON.stringify(body)) as Json,authorize:snapshot => {coordinationSession(owner,snapshot,id,token);},prepare:ctx => {
      let session = coordinationSession(owner,ctx.snapshot,id,token)!;
      if (body.workspace) session = stageUpdate(ctx,'agentSessions',id,{workspace:normalizeWorkspace(body.workspace,readWorkspace(session.workspace))});
      if (body.project_slug !== undefined) {
        const repositoryKey = repositoryIdentity(session);
        if (body.project_slug === null) stageDelete(ctx,'agentScopeBindings',repositoryKey);
        else {
          const project = ctx.draft.table('coordProjects').by('slug',body.project_slug)[0];
          if (!project || project.archivedAt) throw new NotFoundError('Active CoCo project not found');
          const row = {repositoryKey,projectSlug:body.project_slug,updatedAt:new Date().toISOString()};
          ctx.draft.upsert('agentScopeBindings',row); ctx.write(async tx => tx.insert(agentScopeBindings).values(row).onDuplicateKeyUpdate({set:{projectSlug:row.projectSlug,updatedAt:row.updatedAt}}));
        }
      }
      stageScopeReconciliation(ctx,owner,this.keyring); stageClaimReconciliation(ctx,owner,this.keyring);
      return compactContextAck(scopeSnapshot(owner,ctx.draft.view(),session,claim => ownedClaimView(claim)),session) as Json;
    }});
    wsPublisher.publish('agent_coordination.changed',{}); return result as ReturnType<typeof compactContextAck<ReturnType<typeof scopeSnapshot>>>;
  }
  async memberPage(scopeId: string, offset: number) {
    const owner = ownerRuntimeFor(this.db);
    const snapshot = owner.state.snapshot(); coordinationSession(owner,snapshot,null,null); requireScopeMembership(owner,snapshot,scopeId,null);
    const rows = scopeMembers(owner,snapshot,scopeId);
    return {members:rows.slice(offset,offset+50).map(row=>scopeMemberView(row)),next_member_offset:rows.length>offset+50?offset+50:null};
  }
  async read(id: string | null, token: string | null, input: unknown) {
    const body = roomReadSchema.parse(input);
    const owner = ownerRuntimeFor(this.db);
    const before = owner.state.snapshot(); requireScopeMembership(owner,before,body.scope_id,coordinationSession(owner,before,id,token));
    const events = await this.db.select().from(agentScopeEvents).where(and(eq(agentScopeEvents.scopeId,body.scope_id),ne(agentScopeEvents.kind,'chat'),body.after!==undefined?gt(agentScopeEvents.sequence,body.after):undefined,body.before!==undefined?lt(agentScopeEvents.sequence,body.before):undefined)).orderBy(body.after!==undefined?asc(agentScopeEvents.sequence):desc(agentScopeEvents.sequence)).limit(body.limit+1);
    const snapshot = owner.state.snapshot(), session = coordinationSession(owner,snapshot,id,token), scope = requireScopeMembership(owner,snapshot,body.scope_id,session), members = scopeMembers(owner,snapshot,scope.id);
    const more = events.length>body.limit, selected = events.slice(0,body.limit).sort((a,b)=>a.sequence-b.sequence);
    const { oldestDispatchedAt: _retentionHead, ...publicScope } = scope;
    return {scope:publicScope,cursor:scope.sequence,resync_required:body.after!==undefined&&body.after>scope.sequence,events:selected.map(event=>({id:event.id,sequence:event.sequence,kind:event.kind,actor:event.actor,body:this.decode(event),created_at:event.createdAt})),has_more:more,next_after:body.after!==undefined&&more?selected.at(-1)?.sequence:null,next_before:body.after===undefined&&more?selected[0]?.sequence:null,members:members.slice(body.member_offset,body.member_offset+50).map(row=>scopeMemberView(row,session??undefined)),member_count:members.length,next_member_offset:members.length>body.member_offset+50?body.member_offset+50:null};
  }
  private roomChatService?: AgentRoomChat;
  /**
   * Compatibility alias of the shared room-chat send: scope chat lives in
   * `agent_room_events` and is the same conversation `agent_chat_send` posts to
   * with `room_id` equal to the scope ID. New `chat` rows are never written to
   * `agent_scope_events`; the SCOPE/1 dispatcher below only drains rows that
   * predate that change.
   */
  async send(id: string, token: string, input: unknown) {
    const body = roomSendSchema.parse(input);
    this.roomChatService ??= new AgentRoomChat(this.db, this.env, this.keyring, this.bus);
    return this.roomChatService.send(
      { sessionId: id, token },
      { room_id: body.scope_id, content: body.content, client_request_id: body.client_request_id },
    );
  }
  async tick() {
    if (this.ticking) return this.ticking;
    this.ticking = this.tickOnce().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }
  private async tickOnce() {
    const owner=ownerRuntimeFor(this.db);
    await this.reconcileOwned();
    if(owner.state.snapshot().setting('agent_coordination_enabled')!=='1'||owner.state.snapshot().setting('agent_messaging_enabled')!=='1')return;
    const pending=owner.state.snapshot().table('agentScopeEvents').all().filter(event=>event.dispatched===0&&Date.parse(event.createdAt)<=Date.now()-2000).sort((a,b)=>a.sequence-b.sequence).slice(0,SCOPE_DISPATCH_PAGE);
    if(!pending.length)return;
    const rows=await this.db.select().from(agentScopeEvents).where(inArray(agentScopeEvents.id,pending.map(row=>row.id)));
    const contents=new Map(rows.map(row=>[row.id,{...row,body:this.decode(row)}]));
    await mutateOwnerState(owner,{kind:'coordination.events.dispatch',payload:{ids:pending.map(row=>row.id)},prepare:ctx=>{
      const current=pending.flatMap(row=>{const event=ctx.draft.table('agentScopeEvents').get(row.id),body=contents.get(row.id);return event?.dispatched===0&&body?[body]:[];});
      for(const scopeId of new Set(current.map(row=>row.scopeId)))stageScopeDispatch(ctx,owner,this.keyring,current.filter(row=>row.scopeId===scopeId));
      if(current.length) ctx.write(async tx => {
        const page = await pendingScopeEvents(tx, owner.state.limits.rowsPerTable);
        const retained = new Set(page.map(event => event.id));
        for (const event of ctx.draft.table('agentScopeEvents').all())
          if (!retained.has(event.id)) ctx.draft.remove('agentScopeEvents', event.id);
        for (const event of page) ctx.draft.upsert('agentScopeEvents', event);
      });
      return null;
    }});
    wsPublisher.publish('agent_coordination.changed',{});return;
  }
}
