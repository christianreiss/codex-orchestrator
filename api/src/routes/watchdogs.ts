import {ownerRuntimeFor,ownerReadResponseGuard} from '../control-plane/state/runtime.js';
import { registerQuotaRoutes } from './quota.js';
import { registerAdminQuotaStopRoutes } from './admin/quota-stops.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { RouteContext } from './index.js';
import { AgentSupervisor } from '../services/agent-supervisor.js';
import { WatchdogsService } from '../services/watchdogs.js';
import { createHostAuthService } from '../services/host-auth.js';
import { createInsecureWindowService } from '../services/insecure-window.js';
import { createSseLifecycle } from '../http/sse-lifecycle.js';
import { ForbiddenError, NotFoundError } from '../http/errors.js';

export async function registerWatchdogRoutes(app: FastifyInstance, ctx: RouteContext) {
  await registerQuotaRoutes(app, ctx);
  const service = new WatchdogsService(ctx.db, ctx.keyring);
  const supervisor = new AgentSupervisor(ctx.db, ctx.keyring);
  await registerAdminQuotaStopRoutes(app, ctx, service);
  app.get('/admin/agent-supervisor', { preHandler: app.requireAdmin }, req => supervisor.list(z.object({target:z.string().optional()}).parse(req.query).target));
  app.post('/admin/agent-supervisor/state', { preHandler: app.requireAdmin }, req => supervisor.setEnabled(z.object({enabled:z.boolean()}).strict().parse(req.body).enabled, req.admin!.user.id));
  app.post('/admin/agent-supervisor/pause', { preHandler: app.requireAdmin }, req => {
    const v = z.object({target:z.string(),version:z.number().int().positive()}).strict().parse(req.body);
    return supervisor.pause(v.target, v.version);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/work-state', async req => {
    const { id } = z.object({id:z.guid()}).parse(req.params);
    const token = z.string().min(1).parse(req.headers['x-agent-bridge-token']);
    if (Object.keys((req.body ?? {}) as object).length === 0) {
      const session = await service.bridge(id, token);
      return supervisor.list(`agent:${session.agentBusAddressId}`);
    }
    return supervisor.report(id, token, req.body);
  });
  const trackStream = createSseLifecycle(app);
  const hostAuth = createHostAuthService({
    db: ctx.db,
    env: ctx.env,
    insecure: createInsecureWindowService({ db: ctx.db, env: ctx.env }),
  });
  // The host key authenticates one host and is held to its access window like
  // `/mcp`, so these act on that host's agents only. Another host's watchdog
  // answers like a missing one; fleet-wide selection is `/admin/watchdogs`.
  const hostCaller = async (req: FastifyRequest) => app.admitHost(req, await hostAuth.authenticate(req));
  const notFound = () => new NotFoundError('Watchdog not found', 'watchdog_not_found');
  const ownTarget = (hostId: number, target: unknown) => {
    if (typeof target === 'string' && /^agent:[0-9a-f-]{36}$/i.test(target) && !service.hostOwns(hostId, target))
      throw new ForbiddenError('A host key reaches the agents of its own host only', 'watchdog_other_host');
  };
  app.post('/host/watchdogs/get', async (req) => {
    const host = await hostCaller(req);
    const v = z
      .object({ id: z.guid().optional(), target: z.string().optional() })
      .strict()
      .parse(req.body);
    if (v.id) {
      const watchdog = await service.get(v.id);
      if (!service.hostOwns(host.id, watchdog.target)) throw notFound();
      return watchdog;
    }
    ownTarget(host.id, v.target);
    return service.list(v.target, host.id);
  });
  app.post('/host/watchdogs/enable', async (req) => {
    const host = await hostCaller(req);
    ownTarget(host.id, (req.body as { target?: unknown } | null)?.target);
    return service.enable(req.body, `host:${host.id}`);
  });
  app.post('/host/watchdogs/disable', async (req) => {
    const host = await hostCaller(req);
    const id = (req.body as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && z.guid().safeParse(id).success) {
      const watchdog = await service.get(id);
      if (!service.hostOwns(host.id, watchdog.target)) throw notFound();
    }
    return service.finish(req.body, `host:${host.id}`, true);
  });
  app.get('/admin/watchdogs', { preHandler: app.requireAdmin }, (req) =>
    service.list(z.object({ target: z.string().optional() }).parse(req.query).target),
  );
  app.get('/admin/watchdogs/:id', { preHandler: app.requireAdmin }, (req) =>
    service.get((req.params as { id: string }).id),
  );
  app.post('/admin/watchdogs', { preHandler: app.requireAdmin }, (req) =>
    service.enable(req.body, `admin:${req.admin!.user.id}`),
  );
  app.post('/admin/watchdogs/:id/disable', { preHandler: app.requireAdmin }, (req) =>
    service.finish(
      { ...(req.body as object), id: (req.params as { id: string }).id },
      `admin:${req.admin!.user.id}`,
      true,
    ),
  );
  const bridge = (req: { params: unknown; headers: Record<string, unknown> }) => ({
    id: z.object({ id: z.guid() }).parse(req.params).id,
    token: z.string().min(1).parse(req.headers['x-agent-bridge-token']),
  });
  app.post('/host/agent-sessions/:id/watchdog/activity', async (req) => {
    const { id, token } = bridge(req);
    return service.activity(id, token, req.body);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/watchdog/get', async (req) => {
    const { id, token } = bridge(req),
      session = await service.bridge(id, token);
    const input = z.object({ id: z.guid().optional() }).strict().parse(req.body);
    if (!input.id) return service.snapshot(id, token);
    const watchdog = await service.get(input.id);
    if (watchdog.target !== `agent:${session.agentBusAddressId}`)
      throw new ForbiddenError('Watchdog belongs to another agent');
    return watchdog;
  });
  app.post('/host/agent-sessions/:id/agent-messaging/watchdog/enable', async (req) => {
    const { id, token } = bridge(req),
      session = await service.bridge(id, token);
    const input = z
      .object({
        task_key: z.string(),
        continuation: z.string(),
        duration_seconds: z.number().optional(),
        progress_timeout_seconds: z.number().optional(),
        version: z.number().optional(),
      })
      .strict()
      .parse(req.body);
    return service.enable({ ...input, target: `agent:${session.agentBusAddressId}` }, `session:${id}`, id);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/watchdog/disable', async (req) => {
    const { id, token } = bridge(req);
    await service.bridge(id, token);
    return service.finish(req.body, `session:${id}`, true, id);
  });
  app.post('/host/agent-sessions/:id/agent-messaging/watchdog/finish', async (req) => {
    const { id, token } = bridge(req);
    await service.bridge(id, token);
    return service.finish(req.body, `session:${id}`, false, id);
  });
  app.get('/host/agent-sessions/:id/watchdog/stream', async (req, reply) => {
    const { id, token } = bridge(req);
    // Authenticate before hijacking, and re-authorize every frame.
    await service.snapshot(id, token);
    const runtime=ownerRuntimeFor(ctx.db),checkRead=ownerReadResponseGuard(runtime);checkRead();
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders();
    const controller = new AbortController();
    const close = () => controller.abort();
    const stopStream = trackStream(reply, close);
    try {
      while (!controller.signal.aborted) {
        const snapshot = await service.snapshot(id, token);
        checkRead();
        if (controller.signal.aborted) break;
        if (!reply.raw.write(`event: watchdog\ndata: ${JSON.stringify(snapshot)}\n\n`)) break;
        await delay(15000, undefined, { signal: controller.signal }).catch(() => {});
      }
    } catch {
      /* Revocation or outage closes the feed; reconnect requires fresh auth. */
    } finally {
      stopStream();
    }
  });
}
