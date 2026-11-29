import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../index.js';
import type { WatchdogsService } from '../../services/watchdogs.js';
import { AccountSwitchService } from '../../services/account-switch.js';
import { accountProverFor } from '../../services/account-live-proof.js';
import { dismissQuotaStop, listQuotaStops, resumeQuotaStop } from '../../services/quota-stops.js';

/** Sessions stopped at a provider usage limit (services/quota-stops.ts). */
export async function registerAdminQuotaStopRoutes(app: FastifyInstance, ctx: RouteContext, watchdogs: WatchdogsService) {
  const switches = new AccountSwitchService(ctx.db, ctx.keyring, { prover: accountProverFor(ctx) });
  app.get('/admin/quota-stops', { preHandler: app.requireAdmin }, (req) =>
    listQuotaStops(ctx.db, { all: z.object({ all: z.enum(['0', '1']).optional() }).parse(req.query).all === '1' }),
  );
  app.post('/admin/quota-stops/:id/resume', { preHandler: app.requireAdmin }, (req) => {
    const { id } = z.object({ id: z.guid() }).parse(req.params);
    const actor = `admin:${req.admin!.user.id}`;
    return resumeQuotaStop(
      ctx.db,
      ctx.keyring,
      {
        armContinuation: async (input) =>
          (await watchdogs.enable({ target: input.target, task_key: input.task_key, continuation: input.continuation, duration_seconds: 7200, progress_timeout_seconds: 600 }, input.actor)).id,
        requestSwitch: async (input) =>
          !!(await switches.requestSwitch({ hostId: input.hostId, engine: input.engine, scopeId: input.scopeId, target: 'auto', reason: 'admin', actor: req.admin?.user.email ?? input.actor })).account_switch,
      },
      id,
      req.body,
      actor,
    );
  });
  app.post('/admin/quota-stops/:id/dismiss', { preHandler: app.requireAdmin }, (req) => {
    const { id } = z.object({ id: z.guid() }).parse(req.params);
    return dismissQuotaStop(ctx.db, id, req.body, `admin:${req.admin!.user.id}`);
  });
}
