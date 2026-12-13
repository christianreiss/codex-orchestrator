import { withNativePrincipal } from '../../control-plane/state/native-principal.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { semanticTableToken } from '../../control-plane/state/store.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { livenessDueAt } from '../../control-plane/state/owner-liveness.js';
import { GitDirectorNotifications } from '../../services/git-director/notifications.js';
import { normalizePath } from '../../services/git-director.js';
import { SettingsService } from '../../services/settings.js';
import { GitDirectorService } from '../../services/git-director.js';
import { remoteGitOwner } from '../../services/git-director/remote.js';
import { ForbiddenError } from '../../http/errors.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../index.js';
import { UnauthorizedError } from '../../http/errors.js';
import type { AgentMessagingService } from '../../services/agent-messaging.js';
import { AgentCoordination } from '../../services/agent-coordination/index.js';

export function registerCoordinationRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
  messaging: AgentMessagingService,
) {
  const service = new AgentCoordination(ctx.db, ctx.env, ctx.keyring, messaging);
  const director = new GitDirectorService({ db: ctx.db, settings: new SettingsService(ctx.db), notifications: new GitDirectorNotifications(messaging), cloneArchiveDays: ctx.env.GIT_DIRECTOR_CLONE_ARCHIVE_DAYS });
  const bridge = (req: FastifyRequest) => {
    const token = req.headers['x-agent-bridge-token'];
    if (typeof token !== 'string' || !token) throw new UnauthorizedError('Bridge credential required');
    return {
      id: z
        .string()
        .guid()
        .parse((req.params as { id: string }).id),
      token,
    };
  };
  const operations: Record<string, (id: string, token: string, body: unknown) => Promise<unknown>> = {
    'context/get': (id, token) => service.context(id, token),
    'context/update': (id, token, body) => service.update(id, token, body),
    'rooms/list': (id, token) => service.context(id, token),
    'rooms/read': (id, token, body) => service.read(id, token, body),
    'rooms/send': (id, token, body) => service.send(id, token, body),
    'claims/acquire': (id, token, body) => service.claims.acquire(id, token, body),
    'claims/status': (id, token, body) => service.claims.status(id, token, body),
    'claims/release': (id, token, body) => service.claims.release(id, token, body),
  };
  const invoke = (path: string, req: FastifyRequest) => {
    const { id, token } = bridge(req);
    return operations[path]!(id, token, req.body ?? {});
  };
  app.post('/host/agent-sessions/:id/agent-messaging/context/get', (req) => invoke('context/get', req));
  app.post('/host/agent-sessions/:id/agent-messaging/context/update', (req) => invoke('context/update', req));
  app.post('/host/agent-sessions/:id/agent-messaging/rooms/list', (req) => invoke('rooms/list', req));
  app.post('/host/agent-sessions/:id/agent-messaging/rooms/read', (req) => invoke('rooms/read', req));
  app.post('/host/agent-sessions/:id/agent-messaging/rooms/send', (req) => invoke('rooms/send', req));
  app.post('/host/agent-sessions/:id/agent-messaging/git/remote', async (req) => {
    const { id, token } = bridge(req);
    await messaging.self(id, token);
    const { session } = await messaging.authenticateBridge(id, token);
    const canonicalPath = z.string().startsWith('/').refine((v) => !v.includes('\0') && !v.split('/').includes('..'), 'Canonical absolute path required').transform(normalizePath);
    const input = z.object({
      target_host_id: z.number().int().positive(), claim_id: z.guid(),
      common_dir: canonicalPath, branch: z.string().min(1).max(255),
      operation: z.enum(['register', 'join', 'list', 'merge_request', 'merge_status', 'release']),
      args: z.object({ worktree_path: canonicalPath }).catchall(z.unknown()),
    }).strict().parse(req.body);
    if (!(await director.getEnabled())) throw new ForbiddenError('Git Director is disabled');
    const proof = { sessionId: id, generation: session.bindingGeneration, claimId: input.claim_id,
      hostId: input.target_host_id, commonDir: input.common_dir, branch: input.branch, worktreePath: input.args.worktree_path };
    if (input.args.target_branch !== undefined && input.args.target_branch !== input.branch)
      throw new ForbiddenError('Target branch must match the claimed remote branch', 'git_remote_scope_mismatch');
    const { host } = await remoteGitOwner(ctx.db, proof);
    const args = { ...input.args, clone_dir: input.common_dir, engine: session.engine, username: session.username };
    // Only this bridge-authenticated route can supply private provenance. A
    // remote host key cannot impersonate the originating managed session.
    if (input.operation === 'register') return withNativePrincipal({ sessionId: id, bridgeToken: token }, () => director.register(args, host, proof));
    const runtime=ownerRuntimeFor(ctx.db),snapshot=runtime.state.snapshot();
    const registration=snapshot.table('gitWorktrees').by('hostId',host.id).flatMap(worktree=>{
      const clone=snapshot.table('gitClones').get(worktree.cloneId);
      return clone&&worktree.worktreePath===input.args.worktree_path&&clone.cloneDir===input.common_dir&&worktree.status==='active'?[{worktree,clone}]:[];
    })[0];
    if (!registration || registration.worktree.agentSessionId !== id || registration.worktree.agentBindingGeneration !== session.bindingGeneration)
      throw new ForbiddenError('Remote registration belongs to another session binding', 'git_remote_binding_stale');
    if (typeof input.args.request_id === 'string') {
      const request=snapshot.table('gitMergeRequests').get(input.args.request_id);
      if (!request || request.worktreeId !== registration.worktree.id)
        throw new ForbiddenError('Remote request belongs to another worktree', 'git_remote_scope_mismatch');
    }
    const methods = { join: 'join', list: 'list', merge_request: 'requestMerge', merge_status: 'mergeStatus', release: 'release' } as const;
    const method = methods[input.operation];
    return withNativePrincipal({ sessionId: id, bridgeToken: token }, () => director[method](args, host));
  });
  app.post('/host/agent-sessions/:id/agent-messaging/claims/acquire', (req) => invoke('claims/acquire', req));
  app.post('/host/agent-sessions/:id/agent-messaging/claims/status', (req) => invoke('claims/status', req));
  app.post('/host/agent-sessions/:id/agent-messaging/claims/release', (req) => invoke('claims/release', req));
  app.get('/admin/agent-messaging/scopes/state', { preHandler: app.requireAdmin }, () => service.state());
  app.post('/admin/agent-messaging/scopes/state', { preHandler: app.requireAdmin }, async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    return service.setEnabled(enabled, req.admin!.user.id);
  });
  app.get('/admin/agent-messaging/scopes', { preHandler: app.requireAdmin }, async () =>
    (await messaging.isEnabled())
      ? service.context(null, null)
      : { enabled: false, rooms: [], claims: [], reason: 'messaging_disabled' },
  );
  app.get('/admin/agent-messaging/scopes/:scopeId/members', { preHandler: app.requireAdmin }, (req) =>
    service.memberPage(
      z
        .string()
        .guid()
        .parse((req.params as { scopeId: string }).scopeId),
      z.coerce
        .number()
        .int()
        .nonnegative()
        .default(0)
        .parse((req.query as { offset?: string }).offset),
    ),
  );
  app.post('/admin/agent-messaging/scopes/resolve', { preHandler: app.requireAdmin }, async (req) => {
    const result = await service.claims.release(null, null, req.body, req.admin!.user.id);
    return result;
  });
  const owner = ownerRuntimeFor(ctx.db);
  const key = 'coordination:event', pendingKey = 'coordination:pending', gitKey='coordination:git-expiry', livenessKey='coordination:liveness';
  let closed = false, running: Promise<void> | undefined, again = false;
  const armPending = () => {
    const snapshot=owner.state.snapshot();
    owner.deadlines.cancel(gitKey);
    const leases=snapshot.table('gitMergeRequests').all().filter(row=>row.verdict==='allow'&&!row.completedAt&&row.leaseExpiresAt).map(row=>Date.parse(row.leaseExpiresAt!)).filter(Number.isFinite);
    if(leases.length)owner.deadlines.schedule(gitKey,Math.max(Date.now()+1,Math.min(...leases)),run);
    // Grace periods elapse without any state or presence change, so they need
    // their own wake-up. The floor stops a due item that something else still
    // holds (a present successor, an armed reboot) from spinning the tick.
    owner.deadlines.cancel(livenessKey);
    const liveness=livenessDueAt(owner,snapshot,ctx.env.AGENT_PORTAL_BRIDGE_TTL_SECONDS*1000);
    if(liveness!==null)owner.deadlines.schedule(livenessKey,Math.max(Date.now()+30_000,liveness),run);
    if(snapshot.setting('agent_coordination_enabled')!=='1'||snapshot.setting('agent_messaging_enabled')!=='1'){owner.deadlines.cancel(pendingKey);return;}
    const due = owner.state.snapshot().table('agentScopeEvents').all().filter(row => row.dispatched === 0).map(row => Date.parse(row.createdAt)+2000).filter(Number.isFinite);
    owner.deadlines.cancel(pendingKey);
    if (due.length) owner.deadlines.schedule(pendingKey, Math.max(Date.now()+1,Math.min(...due)), run);
  };
  const run = () => {
    if (closed) return;
    if (running) { again=true; return; }
    let failed=false;
    running=service.tick().then(()=>director.reconcileOwned()).catch(error=>{
      failed=true;
      app.log.error({err:error},'Scope coordination event failed');
      if (!closed) owner.deadlines.schedule(key,Date.now()+5000,run);
    }).finally(()=>{
      running=undefined;
      if (!closed) { if(!failed)armPending(); if(again){again=false; schedule();} }
    });
  };
  const schedule=()=>{if(!closed)owner.deadlines.schedule(key,Date.now(),run);};
  let observed = owner.state.snapshot();
  const unsubscribeState=owner.state.subscribe(snapshot=>{
    const relevant=['agentSessions','hosts','versions','agentScopeBindings','agentResourceClaims','agentScopeEvents','gitWorktrees','gitMergeRequests'] as const;
    const changed=relevant.some(table=>semanticTableToken(observed,table)!==semanticTableToken(snapshot,table)); observed=snapshot;
    if(changed)schedule();
  });
  const presence = ownerPresence(owner);
  const unsubscribePresence=presence.subscribe(change => {
    // An edge that leaves the same sessions and daemons connected (an external client's
    // back-to-back polls attach and detach one connection each) changes nothing the tick reads.
    if (change.kind !== 'metadata' ? presence.flipsConnected(change) : change.attachment.scope.topic === 'session') schedule();
  }, { metadata: true });
  schedule();
  app.addHook('onClose',async()=>{closed=true;unsubscribeState();unsubscribePresence();owner.deadlines.cancel(key);owner.deadlines.cancel(pendingKey);owner.deadlines.cancel(gitKey);owner.deadlines.cancel(livenessKey);await running;});
  return;
}

