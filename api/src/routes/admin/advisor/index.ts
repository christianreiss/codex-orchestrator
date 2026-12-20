import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { AdvisorService } from '../../../services/advisor.js';

/**
 * Console view of the Fleet Advisor (services/advisor/admin.ts). Health and the
 * session list are metadata (`admin.read`); one session's turns carry the
 * caller's question and the advisor's answer, so they sit behind the same
 * capability as a daemon session transcript. Stopping is a messaging mutation.
 */
export async function registerAdminAdvisorRoutes(app: FastifyInstance, ctx: RouteContext) {
  const admin = new AdvisorService(ctx).admin();
  const id = (req: FastifyRequest) => z.object({ id: z.guid() }).parse(req.params).id;
  app.get('/admin/advisor/health', { preHandler: app.requireAdmin }, () => admin.health());
  app.get('/admin/advisor/sessions', { preHandler: app.requireAdmin }, (req) => admin.sessions(req.query));
  app.get('/admin/advisor/sessions/:id', { preHandler: app.requireAdmin }, (req) => admin.session(id(req)));
  app.post('/admin/advisor/sessions/:id/close', { preHandler: app.requireAdmin }, (req) =>
    admin.close(id(req), `admin:${req.admin!.user.id}`),
  );
}
