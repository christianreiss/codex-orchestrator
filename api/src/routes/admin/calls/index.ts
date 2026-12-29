import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ValidationError } from '../../../http/errors.js';
import { callService } from '../../../services/calls/service.js';
import type { RouteContext } from '../../index.js';

/** The switch for calls of agents (docs/calls.md). The calls themselves belong to the app. */
export async function registerAdminCallRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const calls = callService(ctx);
  app.get('/admin/calls', { preHandler: app.requireAdmin }, () => calls.view());
  app.put('/admin/calls', { preHandler: app.requireAdmin }, async (req) => {
    const { data } = z.strictObject({ enabled: z.boolean() }).safeParse(req.body);
    if (!data) throw new ValidationError('enabled must be true or false', { param: 'enabled' });
    await calls.setEnabled(data.enabled, req.admin!.user.id);
    return calls.view();
  });
}
