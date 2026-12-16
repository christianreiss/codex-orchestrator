import { retryEmulatedWork } from '../../services/quota-emulation-work.js';
import { registerCoordinationRoutes } from './coordination.js';
import { createWorkflowsService, registerWorkflowBridgeRoutes } from './workflows.js';
import { queuePolicySchema } from '../../services/agent-messaging/smart-queue.js';
import { AGENT_DISCOVERY_FQDN_LIMIT } from '../../services/agent-messaging/discovery.js';
import { RebootHandoffs } from '../../services/reboot-handoffs.js';
import { skillReadGate } from '../../services/skill-read-gate.js';
import { taskResultSchema, type TaskResult } from '../../services/agent-messaging/task-execution.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ForbiddenError, ValidationError } from '../../http/errors.js';
import { clientGone } from '../../http/long-poll.js';
import { relayLongPoll } from '../../http/relay-long-poll.js';
import { createAdminEventsService } from '../../services/admin-events.js';
import {
  createAgentMessagingService,
  type AgentMessagingOutcome,
} from '../../services/agent-messaging.js';
import { createHostAuthService } from '../../services/host-auth.js';
import { createInsecureWindowService } from '../../services/insecure-window.js';
import { parseEngine } from '../../util/engine.js';
import type { ExplicitClaimBlocker } from '../../services/agent-messaging/owned-claim.js';
import { adminSpaHtmlPreHandler } from '../admin/pages/static.js';
import type { RouteContext } from '../index.js';
import { registerAgentGroupRoutes } from './groups.js';
import { sha256Hex } from '../../security/hash.js';
import { PlansService } from '../../services/plans.js';

// RFC 1035 length plus room for one trailing root dot.
const fqdnSchema = z.string().trim().min(1).max(254);
const BRIDGE_TOKEN_HEADER = 'x-agent-bridge-token';
const RELAY_TOKEN_HEADER = 'x-agent-relay-token';
const JSON_OBJECT_SCHEMA = z.object({}).catchall(z.unknown());

// The mutation gate that used to live here — owner and admin only — is now
// `agent_messaging.manage` in `security/route-capabilities.ts`, applied by the
// capabilities plugin. The same five host and CLI-approval routes that shared
// this gate are `hosts.security_transition` there, and reveal is its own
// capability. `app.requireAdmin` below still authenticates; it never
// authorized.

export async function registerAgentMessagingRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
): Promise<void> {
  const messaging = createAgentMessagingService(ctx.db, ctx.env, ctx.keyring);
  const plans = new PlansService({ db: ctx.db, keyring: ctx.keyring, publicBaseUrl: ctx.env.PUBLIC_BASE_URL });
  registerAgentGroupRoutes(app, ctx, messaging);
  registerCoordinationRoutes(app, ctx, messaging);
  registerWorkflowBridgeRoutes(app, createWorkflowsService(ctx, messaging), messaging);
  const reboot = new RebootHandoffs(ctx.db, ctx.keyring);
  const rebootHandler = (operation: 'prepare' | 'arm' | 'status' | 'restore' | 'disarm') => async (req: FastifyRequest) => {
      const id = stringParam(req.params, 'id');
      const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
      await messaging.self(id, token);
      if (operation === 'disarm') {
        const body = z.object({ request_id: z.guid() }).strict().parse(req.body);
        const { session } = await messaging.authenticateBridge(id, token);
        return reboot.disarm(session.hostId, body.request_id);
      }
      // Only prepare: gating arm/status/restore/disarm could strand a handoff (card #7, M6).
      if (operation === 'prepare') {
        skillReadGate.assertRead(id, 'reboot-safe', 'agent_reboot');
        return reboot.prepare(id, token, req.body);
      }
      if (operation === 'arm') {
        const body = z.object({ request_id: z.guid() }).strict().parse(req.body);
        return reboot.arm(id, body.request_id);
      }
      z.object({}).strict().parse(req.body ?? {});
      return operation === 'restore' ? reboot.restore(id) : reboot.status(id);
  };
  app.post('/host/agent-sessions/:id/agent-messaging/reboot/prepare', rebootHandler('prepare'));
  app.post('/host/agent-sessions/:id/agent-messaging/reboot/arm', rebootHandler('arm'));
  app.post('/host/agent-sessions/:id/agent-messaging/reboot/status', rebootHandler('status'));
  app.post('/host/agent-sessions/:id/agent-messaging/reboot/restore', rebootHandler('restore'));
  app.post('/host/agent-sessions/:id/agent-messaging/reboot/disarm', rebootHandler('disarm'));

  const events = createAdminEventsService(ctx.db);
  const adminSpa = adminSpaHtmlPreHandler(ctx);
  const actor = (req: FastifyRequest): number | null => req.admin?.user.id ?? null;

  // Admin state and operations. Content is never returned by a listing; reveal
  // is an explicit role-gated POST and records an audit row without broadcast.
  app.get('/admin/agent-messaging/state', { preHandler: app.requireAdmin }, async () =>
    await messaging.state(),
  );
  app.post(
    '/admin/agent-messaging/state',
    { preHandler: app.requireAdmin },
    async (req) => {
      const body = z.object({ enabled: z.boolean() }).strict().parse(req.body ?? {});
      const result = await messaging.setEnabled(body.enabled);
      await events.record(
        {
          type: 'agent_messaging.state.changed',
          payload: { ...result, admin_user_id: actor(req) },
        },
        { broadcast: false },
      );
      return result;
    },
  );
  app.get('/admin/agent-messaging', { preHandler: [adminSpa, app.requireAdmin] }, async () =>
    await messaging.listAdminAddresses(),
  );
  app.get('/admin/agent-messaging/addresses', { preHandler: app.requireAdmin }, async () =>
    await messaging.listAdminAddresses(),
  );
  app.patch(
    '/admin/agent-messaging/addresses/:id',
    { preHandler: app.requireAdmin },
    async (req) => {
      const id = stringParam(req.params, 'id');
      const body = z.object({ alias: z.string().nullable().optional() }).strict().parse(req.body ?? {});
      const result = await messaging.setAddressAlias(id, body.alias ?? null);
      await events.record(
        {
          type: 'agent_messaging.address.changed',
          payload: { address_id: id, alias: body.alias ?? null, admin_user_id: actor(req) },
        },
        { broadcast: false },
      );
      return result;
    },
  );
  app.post(
    '/admin/agent-messaging/addresses/:id/enabled',
    { preHandler: app.requireAdmin },
    async (req) => {
      const id = stringParam(req.params, 'id');
      const body = z.object({ enabled: z.boolean() }).strict().parse(req.body ?? {});
      const result = await messaging.setAddressEnabled(id, body.enabled);
      await events.record(
        {
          type: 'agent_messaging.address.changed',
          payload: { ...result, admin_user_id: actor(req) },
        },
        { broadcast: false },
      );
      return result;
    },
  );
  app.get('/admin/agent-messaging/conversations', { preHandler: app.requireAdmin }, async (req) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    return await messaging.listAdminConversations({
      status: optionalString(query.status),
      limit: optionalPositiveInt(query.limit),
      includeService: query.include_service === '1' || query.include_service === 'true',
      participant: optionalString(query.participant),
    });
  });
  app.post(
    '/admin/agent-messaging/conversations/:id/cancel',
    { preHandler: app.requireAdmin },
    async (req) => {
      const id = stringParam(req.params, 'id');
      const body = z.object({ reason: z.string().nullable().optional() }).strict().parse(req.body ?? {});
      const result = await messaging.adminCancelConversation(id, body.reason);
      await events.record(
        {
          type: 'agent_messaging.conversation.changed',
          payload: { conversation_id: id, status: 'canceled', admin_user_id: actor(req) },
        },
        { broadcast: false },
      );
      return result;
    },
  );
  app.get('/admin/agent-messaging/messages', { preHandler: app.requireAdmin }, async (req) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    return await messaging.listAdminMessages({
      conversationId: optionalString(query.conversation_id),
      messageId: optionalString(query.message_id),
      status: optionalString(query.status),
      needs: parseNeeds(optionalString(query.needs)),
      limit: optionalPositiveInt(query.limit),
      includeService: query.include_service === '1' || query.include_service === 'true',
      participant: optionalString(query.participant),
    });
  });
  // The transcript read behind the console's conversation and delivery views:
  // the listing's selection with decoded bodies, one audit row per read (as the
  // room-chat read), which names the scope and how many bodies it returned.
  app.post(
    '/admin/agent-messaging/messages/read',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const body = z
        .object({
          conversation_id: z.string().trim().min(1).optional(),
          message_id: z.string().trim().min(1).optional(),
          status: z.string().trim().min(1).optional(),
          needs: z.literal('fresh_start').optional(),
          limit: z.number().int().positive().optional(),
          include_service: z.boolean().optional(),
          participant: z.string().trim().max(96).optional(),
        })
        .strict()
        .parse(req.body ?? {});
      const result = await messaging.readAdminMessages({
        conversationId: body.conversation_id,
        messageId: body.message_id,
        status: body.status,
        needs: body.needs,
        limit: body.limit,
        includeService: body.include_service,
        participant: body.participant,
      });
      await events.record(
        {
          type: 'agent_messaging.messages.revealed',
          payload: {
            conversation_id: body.conversation_id ?? null,
            message_id: body.message_id ?? null,
            participant: body.participant || null,
            count: (result.messages as unknown[]).length,
            admin_user_id: actor(req),
          },
        },
        { broadcast: false },
      );
      reply.header('cache-control', 'no-store');
      reply.header('pragma', 'no-cache');
      return result;
    },
  );
  app.post(
    '/admin/agent-messaging/messages/:id/reveal',
    { preHandler: app.requireAdmin },
    async (req, reply) => {
      const id = stringParam(req.params, 'id');
      const result = await messaging.revealMessage(id);
      await events.record(
        {
          type: 'agent_messaging.message.revealed',
          payload: { message_id: id, admin_user_id: actor(req) },
        },
        { broadcast: false },
      );
      reply.header('cache-control', 'no-store');
      reply.header('pragma', 'no-cache');
      return result;
    },
  );
  app.post('/admin/agent-messaging/messages/:id/quota-retry', { preHandler: app.requireAdmin }, async req => {
    z.object({}).strict().parse(req.body);
    const result = await retryEmulatedWork(ctx.db, z.guid().parse(stringParam(req.params, 'id')), `admin:${actor(req)}`);
    await events.record({ type: 'agent_messaging.message.changed', payload: result }, { broadcast: false });
    return result;
  });
  app.post('/admin/agent-messaging/messages/:id/fresh-start', { preHandler: app.requireAdmin }, async req => {
    const body = z.object({ version: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }).strict().parse(req.body);
    return messaging.approveMessageFreshStart(stringParam(req.params, 'id'), body.version, body.reason, `admin:${actor(req)}`);
  });
  app.post('/admin/agent-messaging/messages/:id/discard', { preHandler: app.requireAdmin }, async req => {
    const body = z.object({ version: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }).strict().parse(req.body);
    const result = await messaging.discardMessageFreshStart(stringParam(req.params, 'id'), body.version, `admin:${actor(req)}`);
    // The reason lives in the paper trail, not on the message row.
    await events.record(
      { type: 'agent_messaging.fresh_start.discarded', payload: { ...result, version: body.version, reason: body.reason, admin_user_id: actor(req) } },
      { broadcast: false },
    );
    return result;
  });
  app.post(
    '/admin/agent-messaging/messages/:id/redrive',
    { preHandler: app.requireAdmin },
    async (req) => {
      const id = stringParam(req.params, 'id');
      const result = await messaging.redriveMessage(id);
      await events.record(
        {
          type: 'agent_messaging.message.changed',
          payload: { redrive_of_message_id: id, admin_user_id: actor(req) },
        },
        { broadcast: false },
      );
      return result;
    },
  );
  // There is no per-host switch. The fleet switch above is the only switch;
  // an insecure host is bounded by its allowed window, which is managed on
  // Host Detail like every other insecure-window decision.

  // Session-bound model/adapter API. All routes require the short-lived bridge
  // capability inherited through the private cxx Unix broker.
  app.post('/host/agent-sessions/:id/agent-messaging/self', async req => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    z.object({}).strict().parse(req.body ?? {});
    const self = await messaging.self(id, token);
    // The active plan role of this address with its brief (card #2), so the
    // agent_self ritual after resume or compaction delivers it with no extra call.
    // A cxx with plan_notice_version >= 1 also gets the digest it compares
    // before re-injecting the same text (L2, card #2 §5.2).
    return { ...self, plan: await plans.selfPlan(String(self.uuid)), ...plans.sessionBrief(id, { text: false }) };
  });
  // Read by `cxx agent plan-approved` (Claude PostToolUse on ExitPlanMode). Its
  // own route, not a `self` field: agent_self shows that response to the agent.
  app.post('/host/agent-sessions/:id/agent-messaging/plan-approval-note', async req => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    z.object({}).strict().parse(req.body ?? {});
    const self = await messaging.self(id, token);
    return { note: plans.approvalNote(String(self.uuid)) };
  });
  app.post('/host/agent-sessions/:id/agent-messaging/translate', async req => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ value: z.string().min(1).max(96) }).strict().parse(req.body ?? {});
    return await messaging.translate(body.value, id, token);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/list', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({
        scope: z.enum(['fleet', 'directory', 'checkout', 'project']).optional(),
        engine: z.enum(['codex', 'claude', 'grok', 'kimi']).optional(),
        host_id: z.number().int().positive().optional(),
        // One host name or a list; matched case-insensitively, trailing dot ignored.
        fqdn: z.union([fqdnSchema, z.array(fqdnSchema).min(1).max(AGENT_DISCOVERY_FQDN_LIMIT)]).optional(),
        include_offline: z.boolean().optional(),
        name: z.string().trim().min(1).max(96).optional(),
        role: z.string().trim().min(1).max(64).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return await messaging.listAddresses(id, token, {
      scope: body.scope,
      engine: body.engine ? parseEngine(body.engine) : undefined,
      hostId: body.host_id,
      fqdns: body.fqdn === undefined ? undefined : typeof body.fqdn === 'string' ? [body.fqdn] : body.fqdn,
      includeOffline: body.include_offline,
      name: body.name,
      role: body.role?.toLowerCase(),
      limit: body.limit,
      offset: body.offset,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/send', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({
        to: z.string(),
        content: z.string(),
        client_message_id: z.guid(),
        conversation_id: z.guid().nullable().optional(),
        ttl_seconds: z.number().int().nullable().optional(),
        kind: z.enum(['message', 'request']).optional(),
        forward_message_id: z.guid().optional(),
        ...queuePolicySchema.shape,
      })
      .strict()
      .parse(req.body ?? {});
    return await messaging.sendMessage(id, token, {
      to: body.to,
      content: body.content,
      clientMessageId: body.client_message_id,
      conversationId: body.conversation_id,
      ttlSeconds: body.ttl_seconds,
      kind: body.kind,
      forwardMessageId: body.forward_message_id,
      queue: body.delivery_timing || body.delivery_class || body.coalesce_key || body.related_work_id ? { delivery_timing: body.delivery_timing, delivery_class: body.delivery_class, coalesce_key: body.coalesce_key, related_work_id: body.related_work_id } : undefined,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/reply', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({ message_id: z.guid(), content: z.string(), client_message_id: z.guid(), ttl_seconds: z.number().int().nullable().optional(), claim_id: z.guid().optional(), task_result: taskResultSchema.optional(), ...queuePolicySchema.shape })
      .strict()
      .parse(req.body ?? {});
    return await messaging.replyMessage(id, token, body.message_id, {
      content: body.content,
      clientMessageId: body.client_message_id,
      ttlSeconds: body.ttl_seconds,
      claimId: body.claim_id,
      taskResult: body.task_result,
      queue: body.delivery_timing || body.delivery_class || body.coalesce_key || body.related_work_id ? { delivery_timing: body.delivery_timing, delivery_class: body.delivery_class, coalesce_key: body.coalesce_key, related_work_id: body.related_work_id } : undefined,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/wait', async (req, reply) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ conversation_id: z.guid(), after: z.number().int().nonnegative().optional(), seconds: z.number().int().min(0).max(25).optional() }).strict().parse(req.body ?? {});
    const deadline = Date.now() + (body.seconds ?? 20) * 1000;
    while (true) {
      const result = await messaging.waitForMessages(id, token, body.conversation_id, body.after ?? 0);
      if ((result.messages as unknown[]).length > 0 || Date.now() >= deadline || clientGone(reply)) return result;
      await delay(400);
    }
  });
  app.post('/host/agent-sessions/:id/agent-messaging/digest', async req => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ digest_id: z.guid(), after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0), limit: z.number().int().min(1).max(20).default(20) }).strict().parse(req.body ?? {});
    return messaging.getDigest(id, token, body.digest_id, body.after, body.limit);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/message', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ message_id: z.guid() }).strict().parse(req.body ?? {});
    return await messaging.getMessage(id, token, body.message_id);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/processed', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ message_id: z.guid() }).strict().parse(req.body ?? {});
    return await messaging.processedWork(id, token, body.message_id);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/cancel', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ conversation_id: z.guid(), reason: z.string().nullable().optional() }).strict().parse(req.body ?? {});
    return await messaging.cancelConversation(id, token, body.conversation_id, body.reason);
  });
  // The ring. Read-only and, unlike `deliveries/claim`, usable before the
  // session has ever bound receive-capable -- that is the state it exists to
  // rescue. It takes no body: a mailbox is not a query.
  app.post('/host/agent-sessions/:id/agent-messaging/mailbox', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    z.object({}).strict().parse(req.body ?? {});
    // The turn-boundary hooks read this; with plan_notice_version >= 1 it also
    // carries the session's plan brief and its digest (card #2 §5.2, L2).
    return { ...(await messaging.peekMailbox(id, token)), ...plans.sessionBrief(id) };
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/open', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({
        topic: z.string().nullable().optional(),
        purpose: z.string().nullable().optional(),
        ttl_seconds: z.number().int().min(300).max(21600).nullable().optional(),
        max_members: z.number().int().min(2).max(8).nullable().optional(),
        join_existing: z.boolean().nullable().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    await messaging.self(id, token);
    skillReadGate.assertRead(id, 'conference', 'agent_conf_open');
    return await messaging.openConference(id, token, {
      topic: body.topic,
      purpose: body.purpose,
      ttlSeconds: body.ttl_seconds,
      maxMembers: body.max_members,
      joinExisting: body.join_existing,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/invite', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({
        conference_id: z.guid(),
        to: z.array(z.string()).min(1).max(8),
        note: z.string().nullable().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return await messaging.inviteToConference(id, token, {
      conferenceId: body.conference_id,
      to: body.to,
      note: body.note,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/join', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({
        // A string, never a number: `0042` must keep its leading zeros.
        pin: z.string().regex(/^[0-9]{4}$/).nullable().optional(),
        conference_id: z.guid().nullable().optional(),
        purpose: z.string().nullable().optional(),
        content: z.string().nullable().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return await messaging.joinConference(id, token, {
      pin: body.pin,
      conferenceId: body.conference_id,
      purpose: body.purpose,
      content: body.content,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/list', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    z.object({}).strict().parse(req.body ?? {});
    return await messaging.listConferences(id, token);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/roster', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ conference_id: z.guid() }).strict().parse(req.body ?? {});
    return await messaging.conferenceRoster(id, token, body.conference_id);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/say', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({ conference_id: z.guid(), content: z.string(), to: z.string().nullable().optional() })
      .strict()
      .parse(req.body ?? {});
    return await messaging.conferenceSay(id, token, {
      conferenceId: body.conference_id,
      content: body.content,
      to: body.to,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/dispatch', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({
        conference_id: z.guid(),
        to: z.string(),
        task: z.string(),
        eta_seconds: z.number().int().min(0).max(14400).nullable().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return await messaging.conferenceDispatch(id, token, {
      conferenceId: body.conference_id,
      to: body.to,
      task: body.task,
      etaSeconds: body.eta_seconds,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/conf/adjourn', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({ conference_id: z.guid(), reason: z.string().nullable().optional(), force: z.boolean().optional() })
      .strict()
      .parse(req.body ?? {});
    return await messaging.adjournConference(id, token, {
      conferenceId: body.conference_id,
      reason: body.reason,
      force: body.force,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/bind', async (req) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z
      .object({
        upstream_session_id: z.string().nullable().optional(),
        adapter_protocol: z.string().nullable().optional(),
        adapter_capabilities: JSON_OBJECT_SCHEMA.nullable().optional(),
        receive_capable: z.boolean(),
        binding_generation: z.number().int().nonnegative().nullable().optional(),
        continuity: z.enum(['native', 'reset']).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return await messaging.heartbeatSession(id, token, {
      upstreamSessionId: body.upstream_session_id,
      adapterProtocol: body.adapter_protocol,
      adapterCapabilities: body.adapter_capabilities,
      receiveCapable: body.receive_capable,
      expectedBindingGeneration: body.binding_generation,
      continuity: body.continuity,
    });
  });
  app.post('/host/agent-sessions/:id/agent-messaging/deliveries/claim', async (req, reply) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ claim_id: z.guid(), wait_seconds: z.number().int().min(0).max(25).optional(), informational_only: z.boolean().optional(), immediate_only: z.boolean().optional(), message_id: z.guid().optional(), receiver_generation: z.guid().optional() }).strict().parse(req.body ?? {});
    const deadline = Date.now() + (body.wait_seconds ?? 20) * 1000;
    while (true) {
      // An explicit agent_accept claim also names its blocker when one is known (feedback c7efe03e).
      let blocked: ExplicitClaimBlocker | null = null;
      const delivery = await messaging.claimForSession(id, token, body.claim_id, body.receiver_generation, body.informational_only || body.immediate_only, body.immediate_only, body.message_id, (reason) => { blocked = reason; });
      if (delivery || Date.now() >= deadline || clientGone(reply)) return delivery || !blocked ? { delivery } : { delivery, blocked };
      await delay(400);
    }
  });
  app.post('/host/agent-sessions/:id/agent-messaging/deliveries/:messageId/renew', async (req) => {
    const id = stringParam(req.params, 'id');
    const messageId = stringParam(req.params, 'messageId');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = z.object({ claim_id: z.guid() }).strict().parse(req.body ?? {});
    return await messaging.renewSessionDelivery(id, token, messageId, body.claim_id);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/deliveries/:messageId/ack', async (req) => {
    const id = stringParam(req.params, 'id');
    const messageId = stringParam(req.params, 'messageId');
    const token = requireToken(req, BRIDGE_TOKEN_HEADER, 'agent_bridge_token_required');
    const body = deliveryAckSchema.parse(req.body ?? {});
    return await messaging.acknowledgeSessionDelivery(id, token, messageId, ackInput(body));
  });

  // One outbound-only per-user relay. Registration uses host authentication;
  // every poll after it uses the generation-fenced short-lived relay token.
  const insecure = createInsecureWindowService({ db: ctx.db, env: ctx.env });
  const hostAuth = createHostAuthService({ db: ctx.db, env: ctx.env, insecure });
  app.post('/host/agent-messaging/translate', async req => {
    const host = await hostAuth.authenticate(req);
    const body = z.object({ value: z.string().min(1).max(96) }).strict().parse(req.body ?? {});
    return await messaging.translateForHost(host, body.value);
  });
  // Read-only operator inventory outside a managed lifecycle. The host key
  // authenticates one host, so the listing is pinned to it server-side.
  app.post('/host/agent-messaging/list', async req => {
    const host = await hostAuth.authenticate(req);
    const body = z
      .object({ engine: z.enum(['codex', 'claude', 'grok', 'kimi']).optional(), include_offline: z.boolean().optional() })
      .strict()
      .parse(req.body ?? {});
    return await messaging.listAddressesForHost(host, {
      engine: body.engine ? parseEngine(body.engine) : undefined,
      includeOffline: body.include_offline,
    });
  });
  app.post('/host/agent-relays/register', async (req) => {
    const host = await hostAuth.authenticate(req);
    const body = z
      .object({ username: z.string(), instance_id: z.guid(), wrapper_version: z.string(), capabilities: JSON_OBJECT_SCHEMA.nullable().optional() })
      .strict()
      .parse(req.body ?? {});
    return await messaging.registerRelay(host, {
      username: body.username,
      instanceId: body.instance_id,
      wrapperVersion: body.wrapper_version,
      capabilities: body.capabilities,
    });
  });
  app.post('/host/agent-relays/:id/heartbeat', async (req) => {
    const id = stringParam(req.params, 'id');
    return await messaging.heartbeatRelay(id, requireToken(req, RELAY_TOKEN_HEADER, 'agent_relay_token_required'));
  });
  app.post('/host/agent-relays/:id/stop', async (req) => {
    const id = stringParam(req.params, 'id');
    return await messaging.stopRelay(id, requireToken(req, RELAY_TOKEN_HEADER, 'agent_relay_token_required'));
  });
  app.post('/host/agent-relays/:id/deliveries/claim', async (req, reply) => {
    const id = stringParam(req.params, 'id');
    const token = requireToken(req, RELAY_TOKEN_HEADER, 'agent_relay_token_required');
    const body = z.object({ claim_id: z.guid(), wait_seconds: z.number().int().min(0).max(25).optional() }).strict().parse(req.body ?? {});
    const deadline = Date.now() + (body.wait_seconds ?? 20) * 1000;
    const delivery = await relayLongPoll(
      () => messaging.claimForRelay(id, token, body.claim_id),
      deadline,
      () => clientGone(reply),
      reply.raw,
      // Daemon slots poll with one credential; only an idle answer for that exact credential is shared.
      { key: `${id}:${sha256Hex(token)}`, check: () => messaging.relayIdle(id, token) },
    );
    return { delivery };
  });
  app.post('/host/agent-relays/:id/deliveries/:messageId/renew', async (req) => {
    const id = stringParam(req.params, 'id');
    const messageId = stringParam(req.params, 'messageId');
    const token = requireToken(req, RELAY_TOKEN_HEADER, 'agent_relay_token_required');
    const body = z.object({ claim_id: z.guid() }).strict().parse(req.body ?? {});
    return await messaging.renewRelayDelivery(id, token, messageId, body.claim_id);
  });
  app.post('/host/agent-relays/:id/deliveries/:messageId/reply', async (req) => {
    const id = stringParam(req.params, 'id');
    const messageId = stringParam(req.params, 'messageId');
    const token = requireToken(req, RELAY_TOKEN_HEADER, 'agent_relay_token_required');
    const body = z
      .object({
        claim_id: z.guid(),
        content: z.string(),
        task_result: taskResultSchema.optional(),
        client_message_id: z.guid(),
        delivery_session_id: z.guid().nullable().optional(),
        upstream_session_id: z.string().nullable().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return await messaging.replyFromRelayDelivery(id, token, messageId, {
      claimId: body.claim_id,
      content: body.content,
      taskResult: body.task_result,
      clientMessageId: body.client_message_id,
      deliverySessionId: body.delivery_session_id,
      upstreamSessionId: body.upstream_session_id,
    });
  });
  app.post('/host/agent-relays/:id/deliveries/:messageId/ack', async (req) => {
    const id = stringParam(req.params, 'id');
    const messageId = stringParam(req.params, 'messageId');
    const token = requireToken(req, RELAY_TOKEN_HEADER, 'agent_relay_token_required');
    const body = deliveryAckSchema.extend({ delivery_session_id: z.guid().nullable().optional() }).parse(req.body ?? {});
    return await messaging.acknowledgeRelayDelivery(id, token, messageId, {
      ...ackInput(body),
      deliverySessionId: body.delivery_session_id,
    });
  });
}

const deliveryAckSchema = z
  .object({
    claim_id: z.guid(),
    outcome: z.enum(['accepted', 'completed', 'retry', 'dead', 'ambiguous']),
    task_result: taskResultSchema.optional(),
    upstream_session_id: z.string().nullable().optional(),
    error_code: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
  })
  .strict();

function ackInput(body: z.infer<typeof deliveryAckSchema>): {
  claimId: string;
  outcome: AgentMessagingOutcome;
  taskResult?: TaskResult;
  upstreamSessionId?: string | null;
  errorCode?: string | null;
  error?: string | null;
} {
  return {
    claimId: body.claim_id,
    outcome: body.outcome,
    taskResult: body.task_result,
    upstreamSessionId: body.upstream_session_id,
    errorCode: body.error_code,
    error: body.error,
  };
}

function requireToken(req: FastifyRequest, header: string, code: string): string {
  const raw = req.headers[header];
  const token = Array.isArray(raw) ? raw[0] : raw;
  if (typeof token !== 'string' || !token.trim()) throw new ForbiddenError('Scoped agent credential required', code);
  return token.trim();
}

function stringParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | null)?.[key];
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${key} is required`, { param: key });
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseNeeds(value: string | undefined): 'fresh_start' | undefined {
  if (value === undefined || value === 'fresh_start') return value;
  throw new ValidationError('needs must be fresh_start', { param: 'needs' });
}

function optionalPositiveInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new ValidationError('limit must be a positive integer', { param: 'limit' });
  return parsed;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
