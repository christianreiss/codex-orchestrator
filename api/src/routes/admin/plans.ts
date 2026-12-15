import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../index.js';
import { AdminEventsService } from '../../services/admin-events.js';
import { PlansService } from '../../services/plans.js';
import { adminStateInput } from '../../services/plans/admin.js';
import { parseInput } from '../../services/plans/contract.js';
import type { ConsoleOrderViewer } from '../../services/plans/console.js';
import { createAgentMessagingService } from '../../services/agent-messaging.js';
import { registerPlanNotifier } from '../../services/plans/notice-events.js';
import { adminSpaHtmlPreHandler } from './pages/static.js';

/**
 * Plans (card #2) in the console (§4.3). Capabilities come from the route
 * inventory: `plans.read` for every read (the decrypted verbatim order only for
 * `plans.manage` and the plan's console requester),
 * `plans.review` for acceptance, decline, complaints and decision overrides,
 * `plans.manage` for the module switch, coordinator assignment, cancel,
 * force-close and archive. Every write takes `request_id` and is one owner
 * command under `admin:<user>`, so a retried call replays its stored result.
 *
 * Answers to asked decisions have no plan route: they go through the project
 * question they reference (one answer path, D8).
 *
 * `/admin/plans` and `/admin/plans/:id` are also console pages, so browser
 * navigations get the SPA shell and the API client gets JSON.
 */
/**
 * The console reader of a plan's verbatim order: whether it holds `plans.manage`
 * (always enforced, so the answer is the matrix in both modes). The requester
 * rule is applied by the service.
 */
export async function consoleOrderViewer(app: FastifyInstance, req: FastifyRequest): Promise<ConsoleOrderViewer> {
  const manage = await app.assertCapability(req, 'plans.manage').then(() => true, () => false);
  return { userId: req.admin!.user.id, manage };
}

export async function registerAdminPlanRoutes(app: FastifyInstance, ctx: RouteContext) {
  const plans = new PlansService({ db: ctx.db, keyring: ctx.keyring, publicBaseUrl: ctx.env.PUBLIC_BASE_URL });
  const events = new AdminEventsService(ctx.db);
  // Coordinator notices (card #2 §4.4) follow every committed plan change, whichever route or question answer made it.
  const bus = createAgentMessagingService(ctx.db, ctx.env, ctx.keyring);
  const stopNotices = registerPlanNotifier(ctx.db, (ids, content, noticeId) => bus.noticeAddresses(ids, content, noticeId));
  app.addHook('onClose', async () => stopNotices());
  const adminSpa = adminSpaHtmlPreHandler(ctx);
  const admin = (req: FastifyRequest) => ({ userId: req.admin!.user.id });
  const params = (req: FastifyRequest) => req.params as { id: string; step?: string; key?: string; rev?: string };
  const record = async (req: FastifyRequest, type: string, result: Record<string, unknown>) => {
    if (result.replayed) return result;
    await events.record({ type: `plan.${type}`, payload: { admin_user_id: req.admin!.user.id, plan_id: result.plan_id ?? null, object_key: result.object_key ?? null } }, { broadcast: false });
    return result;
  };

  app.get('/admin/plans/state', { preHandler: app.requireAdmin }, () => plans.adminState());
  app.put('/admin/plans/state', { preHandler: app.requireAdmin }, async (req) => {
    const { enabled } = parseInput(adminStateInput, req.body);
    const state = await plans.setEnabled(enabled);
    // An audit row only: the switch itself publishes settings.changed and plans.changed.
    await events.record({ type: 'plan.module_toggled', payload: { enabled, admin_user_id: req.admin!.user.id } }, { broadcast: false });
    return state;
  });

  app.get('/admin/plans', { preHandler: [adminSpa, app.requireAdmin] }, (req) => plans.adminList(req.query));
  app.get('/admin/plans/:id', { preHandler: [adminSpa, app.requireAdmin] }, async (req) => plans.adminGet(params(req).id, await consoleOrderViewer(app, req)));
  app.get('/admin/plans/:id/journal', { preHandler: app.requireAdmin }, (req) => plans.adminJournal(params(req).id, req.query));
  app.get('/admin/plans/:id/checks', { preHandler: app.requireAdmin }, (req) => plans.adminChecks(params(req).id, req.query));
  app.get('/admin/plans/:id/revisions/:rev', { preHandler: app.requireAdmin }, (req) =>
    plans.adminRevision(params(req).id, z.coerce.number().int().positive().parse(params(req).rev)),
  );

  app.post('/admin/plans/:id/steps/:step/review', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'review', await plans.adminReview(params(req).id, params(req).step!, req.body, admin(req))),
  );
  app.post('/admin/plans/:id/steps/:step/decline', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'decline', await plans.adminDecline(params(req).id, params(req).step!, req.body, admin(req))),
  );
  app.post('/admin/plans/:id/complaints', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'complaint', await plans.adminComplaint(params(req).id, req.body, admin(req))),
  );
  app.post('/admin/plans/:id/decisions/:key/override', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'decision_override', await plans.adminOverride(params(req).id, params(req).key!, req.body, admin(req))),
  );
  app.post('/admin/plans/:id/coordinator', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'coordinator_assigned', await plans.adminAssign(params(req).id, req.body, admin(req))),
  );
  app.post('/admin/plans/:id/cancel', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'canceled', await plans.adminCancel(params(req).id, req.body, admin(req))),
  );
  app.post('/admin/plans/:id/force-close', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'force_closed', await plans.adminForceClose(params(req).id, req.body, admin(req))),
  );
  app.post('/admin/plans/:id/archive', { preHandler: app.requireAdmin }, async (req) =>
    record(req, 'archived', await plans.adminArchive(params(req).id, req.body, admin(req))),
  );
}
