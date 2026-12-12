import { stageUpdate } from '../../control-plane/state/rows.js';
import {ownerRuntimeFor,mutateOwnerState,withOwnerBackgroundScope} from '../../control-plane/state/runtime.js';
import {legacyDrainFor} from '../../control-plane/legacy-drain.js';
import { and, eq, gt } from 'drizzle-orm';
import { agentSessions, providerAccountSessions } from '../../db/schema.js';
import { AgentCoordination } from '../../services/agent-coordination/index.js';
import { NativeStopService } from '../../services/native-stop.js';
import { activityInputSchema } from '../../services/agent-activity.js';
import { taskResultSchema } from '../../services/agent-messaging/task-execution.js';
import { workspaceInputSchema } from '../../services/agent-messaging/workspace.js';
import { RebootHandoffs } from '../../services/reboot-handoffs.js';
import { HostDaemonService } from '../../services/host-daemon/service.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../index.js';
import { ApiError, ForbiddenError, ValidationError } from '../../http/errors.js';
import { clientGone } from '../../http/long-poll.js';
import { ok } from '../../http/reply.js';
import { createAdminEventsService } from '../../services/admin-events.js';
import {
  AGENT_BRIDGE_EVENT_TYPES,
  createAgentPortalService,
  type AgentEventInput,
  PORTAL_ACK_OUTCOMES,
} from '../../services/agent-portal.js';
import { createHostAuthService } from '../../services/host-auth.js';
import { createInsecureWindowService } from '../../services/insecure-window.js';
import { parseEngine } from '../../util/engine.js';
import { assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { createAgentMessagingService, messagingHostEligible } from '../../services/agent-messaging.js';
import { WATCHDOG_FAILURES } from '../../services/watchdog-lifecycle.js';
import { WatchdogsService } from '../../services/watchdogs.js';
import { WATCHDOG_OBSERVATION_ID } from '../../services/agent-activity.js';
import { isInternalHost } from '../../services/internal-hosts.js';

const BRIDGE_TOKEN_HEADER = 'x-agent-bridge-token';
const JSON_OBJECT_SCHEMA = z.object({}).catchall(z.unknown());

/**
 * The watchdog activity report a Finish `watchdog_observation` stands for
 * (cxx 0.9.222: `observation_id`, `failure`, `observed_at`, `binding_generation`,
 * optional `native_session_id`, `quota_limit`, `retry_not_before`,
 * `termination_unconfirmed`, `last_progress_at`, `account_id`). Null when it is
 * not one: an unknown shape is ignored, never a reason to refuse the Finish.
 */
export function finishObservationReport(raw: unknown): Record<string, unknown> | null {
  const v = z
    .object({
      observation_id: z.string().regex(WATCHDOG_OBSERVATION_ID),
      failure: z.enum(WATCHDOG_FAILURES),
      observed_at: z.string().optional(),
      last_progress_at: z.string().optional(),
      native_session_id: z.string().optional(),
      quota_limit: z.boolean().optional(),
      retry_not_before: z.string().optional(),
      termination_unconfirmed: z.boolean().optional(),
      account_id: z.number().int().optional(),
      binding_generation: z.number().int().optional(),
    })
    .safeParse(raw);
  if (!v.success) return null;
  const o = v.data;
  const progress = o.last_progress_at ?? o.observed_at;
  if (!progress) return null;
  return {
    last_progress_at: progress,
    failure: o.failure,
    observation_id: o.observation_id,
    ...(o.native_session_id ? { native_session_id: o.native_session_id } : {}),
    ...(o.quota_limit ? { quota_limit: true } : {}),
    ...(o.retry_not_before ? { retry_not_before: o.retry_not_before } : {}),
    ...(o.termination_unconfirmed ? { termination_unconfirmed: true } : {}),
    ...(o.account_id && o.account_id > 0 ? { account_id: o.account_id } : {}),
    ...(o.binding_generation && o.binding_generation > 0 ? { binding_generation: o.binding_generation } : {}),
  };
}

export async function registerAgentPortalAdminHostRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
): Promise<void> {
  const portal = createAgentPortalService(ctx.db, ctx.env, ctx.keyring);
  const messaging = createAgentMessagingService(ctx.db, ctx.env, ctx.keyring);
  const watchdogs = new WatchdogsService(ctx.db, ctx.keyring);
  const events = createAdminEventsService(ctx.db);

  app.get('/admin/agent-portal/state', { preHandler: app.requireAdmin }, async () =>
    ok(await portal.state()),
  );

  app.post('/admin/agent-portal/state', { preHandler: app.requireAdmin }, async (req) => {
    const body = z.object({ enabled: z.boolean() }).parse(req.body ?? {});
    const result = await portal.setEnabled(body.enabled);
    await events.record({
      type: 'agent_portal.state',
      payload: {
        enabled: body.enabled,
        canceled: result.canceled,
        revoked_sessions: result.revoked_sessions,
        admin_user_id: req.admin?.user.id ?? null,
      },
    });
    return ok(result);
  });

  const insecure = createInsecureWindowService({ db: ctx.db, env: ctx.env });
  const hostAuth = createHostAuthService({ db: ctx.db, env: ctx.env, insecure });
  const authenticateHost = async (req: FastifyRequest, purpose: string) => {
    const raw = await hostAuth.authenticate(req);
    return raw.secure === 1 ? raw : await insecure.enforce(raw, purpose, req.clientIp);
  };

  const reboot = new RebootHandoffs(ctx.db, ctx.keyring);
  const rebootHandler = (operation: 'ready' | 'observe' | 'disarm' | 'finish') => async (req: FastifyRequest) => {
      const host = await authenticateHost(req, 'reboot_handoff');
      const body = z.object({ request_id: z.guid(), boot_id: z.guid().optional(), failed: z.boolean().optional(), task_result: taskResultSchema.optional() }).strict().parse(req.body);
      if (operation === 'disarm') return reboot.disarm(host.id, body.request_id);
      if (operation === 'finish') return reboot.finish(host.id, body.request_id, body.failed ?? true, body.task_result);
      if (operation === 'observe') return reboot.observe(host.id, body.request_id);
      if (!body.boot_id) throw new ValidationError('boot_id required');
      const record = await reboot.ready(host.id, body.request_id, body.boot_id);
      assertHostEngineEnabled(host, parseEngine(record.engine), await readFleetEngineState(ctx.db));
      if (!(await messaging.isEnabled()) || !messagingHostEligible(host)) throw new ForbiddenError('Agent messaging is disabled');
      return record;
  };
  app.post('/host/reboot-handoffs/ready', rebootHandler('ready'));
  app.post('/host/reboot-handoffs/observe', rebootHandler('observe'));
  app.post('/host/reboot-handoffs/disarm', rebootHandler('disarm'));
  app.post('/host/reboot-handoffs/finish', rebootHandler('finish'));

  app.get('/host/agent-portal/state', async (req) => {
    const host = await authenticateHost(req, 'agent_portal_state');
    return { enabled: await portal.isEnabled(), host_id: host.id };
  });

  app.post('/host/agent-sessions', async (req) => {
    const host = await authenticateHost(req, 'agent_session_register');
    const body = z
      .object({
        reboot_request_id: z.guid().optional(),
        reboot_boot_id: z.guid().optional(),
        engine: z.string(),
        username: z.string(),
        cwd: z.string(),
        workspace: workspaceInputSchema.optional(),
        upstream_session_id: z.string().nullable().optional(),
        provider_session_id: z.string().max(64).optional(),
        invocation_kind: z.enum(['interactive', 'execute', 'peer_delivery']),
        resumed: z.boolean().optional(),
        session_id: z.guid().optional(),
        bridge_token: z.string().min(43).max(128).regex(/^[A-Za-z0-9_-]+$/).optional(),
        delivery_message_id: z.guid().optional(),
        delivery_claim_id: z.guid().optional(),
        daemon_operation_id: z.guid().optional(),
        daemon_claim_id: z.guid().optional(),
        agent_address: z.string().nullable().optional(),
        binding_generation: z.number().int().nonnegative().nullable().optional(),
        continuity: z.enum(['native', 'reset']).optional(),
        adapter_protocol: z.string().nullable().optional(),
        adapter_capabilities: JSON_OBJECT_SCHEMA.nullable().optional(),
      })
      .parse(req.body ?? {});
    const engine = parseEngine(body.engine);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    const owner = ownerRuntimeFor(ctx.db);
    const [providerLease] = body.provider_session_id ? owner ? owner.state.snapshot().table('providerAccountSessions').by('hostId',host.id).filter(row=>row.id===body.provider_session_id&&row.engine===engine&&(row.ownershipMode==='connection'||Date.parse(row.expiresAt)>Date.now())) : await ctx.db.select().from(providerAccountSessions).where(and(
      eq(providerAccountSessions.id, body.provider_session_id), eq(providerAccountSessions.hostId, host.id),
      eq(providerAccountSessions.engine, engine), gt(providerAccountSessions.expiresAt, new Date().toISOString()),
    )) : [];
    if (body.provider_session_id && !providerLease) throw new ForbiddenError('Provider account lease is unavailable');
    const sessionId = body.session_id ?? randomUUID();
    const bridgeToken = body.bridge_token ?? randomBytes(32).toString('base64url');
    const [portalEnabled, messagingEnabled] = await Promise.all([
      portal.isEnabled(),
      messaging.isEnabled(),
    ]);
    let portalResult: Awaited<ReturnType<typeof portal.registerAgent>> = { enabled: false };
    let messagingResult: Record<string, unknown> = { enabled: false };
    if (messagingEnabled && messagingHostEligible(host)) {
      messagingResult = await messaging.registerSession(host, {
        rebootRequestId: body.reboot_request_id,
        rebootBootId: body.reboot_boot_id,
        engine,
        username: body.username,
        cwd: body.cwd,
        workspace: body.workspace,
        upstreamSessionId: body.upstream_session_id,
        invocationKind: body.invocation_kind,
        resumed: body.resumed,
        sessionId,
        bridgeToken,
        deliveryMessageId: body.delivery_message_id,
        deliveryClaimId: body.delivery_claim_id,
        requestedAddress: body.agent_address,
        expectedBindingGeneration: body.binding_generation,
        continuity: body.continuity,
        adapterProtocol: body.adapter_protocol,
        adapterCapabilities: body.adapter_capabilities,
      });
    }
    const remoteAddress = messagingResult.address as { id?: string } | undefined;
    const daemonPeer = body.invocation_kind === 'peer_delivery' && remoteAddress?.id
      ? await new HostDaemonService(ctx).bindPeer(host.id, sessionId, remoteAddress.id) : false;
    if (portalEnabled && (body.invocation_kind !== 'peer_delivery' || body.daemon_operation_id || daemonPeer)) {
      portalResult = await portal.registerAgent(host, {
        engine,
        username: body.username,
        cwd: body.cwd,
        workspace: body.workspace,
        upstreamSessionId: body.upstream_session_id,
        invocationKind: body.invocation_kind,
        resumed: body.resumed,
        sessionId,
        bridgeToken,
      });
    }
    // bindPeer runs before registration to decide Portal eligibility. Link the
    // newly registered Portal row as well, before the child can publish a reply.
    if (daemonPeer && remoteAddress?.id && portalResult.enabled) {
      await new HostDaemonService(ctx).bindPeer(host.id, sessionId, remoteAddress.id);
    }
    if (body.daemon_operation_id && body.daemon_claim_id) {
      const address = messagingResult.address as { id?: string; address?: string } | undefined;
      const addressId = address?.id ?? address?.address?.replace(/^agent:/, '');
      if (!addressId) throw new ForbiddenError('Messaging identity required for daemon session');
      await new HostDaemonService(ctx).bind(host.id, body.daemon_operation_id, body.daemon_claim_id, sessionId, addressId);
    }
    const enabled = portalResult.enabled || messagingResult.enabled === true;
    if (!enabled) {
      return {
        enabled: false,
        capabilities: { portal: false, agent_messaging: false },
      };
    }
    if (providerLease) {
      // Serialize registration retries before attaching the immutable account binding.
      if(owner)await mutateOwnerState(owner,{kind:'session.provider.bind',payload:{sessionId,providerSessionId:providerLease.id},prepare(command){
        const registered=command.draft.table('agentSessions').get(sessionId),lease=command.draft.table('providerAccountSessions').get(providerLease.id);
        // A live account switch (binding generation > 1) legitimately moves the session's account.
        const moved=(lease?.bindingGeneration??1)>1;
        if(!registered||registered.hostId!==host.id||registered.engine!==engine||registered.endedAt||(registered.providerAccountId&&registered.providerAccountId!==providerLease.accountId&&!moved)||!lease||lease.hostId!==host.id||lease.engine!==engine||lease.accountId!==providerLease.accountId||(lease.ownershipMode!=='connection'&&Date.parse(lease.expiresAt)<=Date.now()))throw new ForbiddenError('Provider account binding changed');
        if(registered.providerAccountId!==lease.accountId||registered.providerSessionId!==lease.id)stageUpdate(command,'agentSessions',sessionId,{providerAccountId:lease.accountId,providerSessionId:lease.id});
        return null;
      }});
      else await ctx.db.transaction(async tx => {
        const [registered] = await tx.select().from(agentSessions).where(and(
          eq(agentSessions.id, sessionId), eq(agentSessions.hostId, host.id), eq(agentSessions.engine, engine),
        )).for('update');
        if (!registered || (registered.providerAccountId && registered.providerAccountId !== providerLease.accountId && (providerLease.bindingGeneration ?? 1) <= 1))
          throw new ForbiddenError('Provider account binding changed');
        await tx.update(agentSessions).set({ providerAccountId: providerLease.accountId, providerSessionId: providerLease.id }).where(eq(agentSessions.id, sessionId));
      });
    }
    const coordination = new AgentCoordination(ctx.db, ctx.env, ctx.keyring, messaging);
    let scopeContext: Record<string, unknown> | null = null;
    // Server-owned hosts (the Fleet Advisor) are outside scope coordination. Any
    // scope_context makes the wrapper prepend a claim-before-write instruction
    // the session could never satisfy, so none is sent.
    if (messagingResult.enabled === true && !isInternalHost(host)) {
      let coordinationEnabled: boolean | undefined;
      try {
        coordinationEnabled = await coordination.enabled();
        if (coordinationEnabled) scopeContext = await coordination.context(sessionId, bridgeToken);
      } catch (error) {
        // Naming and the authenticated binding have already committed. Optional
        // room enrichment must not strand that launch on a database/read error.
        // Domain failures still fence revoked credentials and stale bindings.
        if (error instanceof ApiError) throw error;
        const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.cause?.code
          ?? (error as { code?: unknown } | null)?.code;
        req.log.warn({ session_id: sessionId, code: typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'unknown' },
          'Optional scope snapshot unavailable after session registration');
        scopeContext = { ...(coordinationEnabled === undefined ? {} : { enabled: coordinationEnabled }),
          protocol: 1, available: false, reason: 'snapshot_unavailable' };
      }
    }
    return {
      ...(scopeContext ? { scope_context: scopeContext } : {}),
      enabled: true,
      session_id: sessionId,
      bridge_token: bridgeToken,
      expires_at:
        (messagingResult.expires_at as string | undefined) ??
        (portalResult.enabled ? portalResult.expires_at : undefined),
      capabilities: {
        portal: portalResult.enabled,
        agent_messaging: messagingResult.enabled === true,
        // Watchdog failure reports carry `observation_id` / `account_id` /
        // `binding_generation` and Finish `watchdog_observation` (cxx 0.9.222).
        watchdog_observation_v1: true,
      },
      ...(messagingResult.address
        ? {
            agent_address: messagingResult.address,
            name_status: messagingResult.name_status,
            ...(messagingResult.renamed_from ? { renamed_from: messagingResult.renamed_from } : {}),
          }
        : {}),
    };
  });

  app.post('/host/agent-sessions/:id/native-control', async req => {
    const id = stringParam(req.params, 'id');
    const body = z.object({ protocol: z.literal(1), instance_id: z.guid(), report: z.object({ request_id: z.guid(), status: z.enum(['accepted', 'exited', 'refused']) }).strict().optional() }).strict().parse(req.body);
    const token = requireBridgeToken(req);
    const owner = ownerRuntimeFor(ctx.db);
    if (owner && !body.report) legacyDrainFor(owner)?.renew('session', id, token, {instanceId: body.instance_id});
    const controls = new NativeStopService(ctx.db);
    if (!body.report && !(await portal.isEnabled()) && await messaging.isEnabled()) {
      // Messaging delivery also needs the native instance. Stop orders belong to the portal.
      await messaging.authenticateBridge(id, token);
      const binding = await controls.poll(id, body.instance_id);
      return { ...binding, request_id: null };
    }
    await portal.authenticateBridge(id, token, undefined, Boolean(body.report));
    return controls.poll(id, body.instance_id, body.report);
  });

  app.post('/host/agent-sessions/:id/activity', async (req) =>
    portal.reportActivity(stringParam(req.params, 'id'), requireBridgeToken(req), activityInputSchema.parse(req.body)),
  );

  app.post('/host/agent-sessions/:id/heartbeat', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireBridgeToken(req);
    const body = z
      .object({
        status: z.enum(['starting', 'active', 'waiting', 'offline']).optional(),
        active_turn_id: z.string().nullable().optional(),
        relay_action: z.enum(['poll', 'close']).optional(),
        upstream_session_id: z.string().nullable().optional(),
        adapter_protocol: z.string().nullable().optional(),
        adapter_capabilities: JSON_OBJECT_SCHEMA.nullable().optional(),
        receive_capable: z.boolean().optional(),
        binding_generation: z.number().int().nonnegative().nullable().optional(),
        continuity: z.enum(['native', 'reset']).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    const [portalEnabled, messagingEnabled] = await Promise.all([portal.isEnabled(), messaging.isEnabled()]);
    const portalResult = portalEnabled
      ? await portal.heartbeatAgent(id, token, {
          status: body.status,
          activeTurnId: body.active_turn_id,
          relayAction: body.relay_action,
        })
      : null;
    const messagingResult = messagingEnabled
      ? await messaging.heartbeatSession(id, token, {
          status: body.status,
          upstreamSessionId: body.upstream_session_id,
          adapterProtocol: body.adapter_protocol,
          adapterCapabilities: body.adapter_capabilities,
          receiveCapable: body.receive_capable,
          expectedBindingGeneration: body.binding_generation,
          continuity: body.continuity,
          // Liveness only. A session with no address is not a conflict here,
          // and must not take the portal half of this heartbeat down with it.
          skipIfUnbound: true,
        })
      : null;
    return {
      enabled: Boolean(portalResult || messagingResult),
      capabilities: { portal: Boolean(portalResult), agent_messaging: Boolean(messagingResult) },
      portal: portalResult,
      agent_messaging: messagingResult,
    };
  });

  app.post('/host/agent-sessions/:id/events', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireBridgeToken(req);
    const body = z
      .object({
        client_event_id: z.string(),
        type: z.enum(AGENT_BRIDGE_EVENT_TYPES),
        payload: z.object({}).catchall(z.unknown()).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    if (!(await portal.isEnabled())) return { enabled: false };
    return await portal.addAgentEvent(
      id,
      token,
      {
        clientEventId: body.client_event_id,
        type: body.type,
        source: 'engine',
        payload: body.payload,
      } satisfies AgentEventInput,
    );
  });

  app.post('/host/agent-sessions/:id/finish', {config:{ownerResponse:'committed-action'}}, async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireBridgeToken(req);
    const body = z
      .object({ status: z.enum(['completed', 'failed']), summary: z.string().optional(), watchdog_failure: z.enum(WATCHDOG_FAILURES).optional(), watchdog_observation: z.unknown().optional() })
      .parse(req.body ?? {});
    // The newest failure report the wrapper could not deliver (cxx 0.9.222,
    // `watchdog_observation_v1`) is applied as that report first, while the
    // session is still live, so a refusal whose upload failed still marks the
    // account it names. Deduped by its id; never fails the Finish.
    if (body.watchdog_observation !== undefined) {
      const report = finishObservationReport(body.watchdog_observation);
      if (report) {
        try {
          await watchdogs.activity(id, token, report, { finishing: true });
        } catch (error) {
          req.log.warn({ session_id: id, code: (error as { code?: unknown })?.code ?? 'unknown' }, 'Finish watchdog observation not applied');
        }
      }
    }
    const [portalEnabled, messagingEnabled] = await Promise.all([portal.isEnabled(), messaging.isEnabled()]);
    const portalResult = portalEnabled ? await portal.finishAgent(id, token, body) : null;
    const messagingResult = messagingEnabled ? await messaging.finishSession(id, token, body.status, body.watchdog_failure) : null;
    if (messagingEnabled) {
      const coordination = new AgentCoordination(ctx.db, ctx.env, ctx.keyring, messaging);
      if (await coordination.enabled()) {
        // Finish has fenced the native binding. Fleet maintenance must not
        // inherit the ended session's response proofs into its next command.
        // Commit claim/presence reconciliation before acknowledging exit. The
        // owner worker dispatches persisted scope events; an unrelated backlog
        // must not consume the terminal request's bounded cleanup budget.
        if (ownerRuntimeFor(ctx.db)) await withOwnerBackgroundScope(() => coordination.reconcileOwned());
        else await coordination.tick();
      }
    }
    return {
      enabled: Boolean(portalResult || messagingResult),
      capabilities: { portal: Boolean(portalResult), agent_messaging: Boolean(messagingResult) },
      portal: portalResult,
      agent_messaging: messagingResult,
    };
  });

  app.post('/host/agent-sessions/:id/commands/claim', async (req, reply) => {
    const id = stringParam(req.params, 'id');
    const token = requireBridgeToken(req);
    const body = z
      .object({
        wait_seconds: z.number().int().min(0).max(25).optional(),
        claim_id: z.guid(),
      })
      .parse(req.body ?? {});
    const deadline = Date.now() + (body.wait_seconds ?? 20) * 1000;
    let waiting = true;
    while (waiting) {
      const message = await portal.claimMessage(id, token, body.claim_id);
      if (message) return { message };
      waiting = Date.now() < deadline && !clientGone(reply);
      if (!waiting) break;
      await delay(500);
    }
    return { message: null };
  });

  app.post('/host/agent-commands/:messageId/ack', async (req) => {
    const messageId = stringParam(req.params, 'messageId');
    const token = requireBridgeToken(req);
    const body = z
      .object({
        session_id: z.string(),
        lease_owner: z.string(),
        outcome: z.enum(PORTAL_ACK_OUTCOMES),
        upstream_id: z.string().nullable().optional(),
        error: z.string().nullable().optional(),
      })
      .parse(req.body ?? {});
    return await portal.acknowledgeMessage(
      body.session_id,
      token,
      {
        messageId,
        leaseOwner: body.lease_owner,
        outcome: body.outcome,
        upstreamId: body.upstream_id,
        error: body.error,
      },
    );
  });
}

function stringParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | null)?.[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`${key} is required`, { param: key });
  }
  return value.trim();
}

function requireBridgeToken(req: FastifyRequest): string {
  const raw = req.headers[BRIDGE_TOKEN_HEADER];
  const token = Array.isArray(raw) ? raw[0] : raw;
  if (typeof token !== 'string' || !token) {
    throw new ForbiddenError('Agent bridge token required', 'agent_bridge_token_required');
  }
  return token;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
