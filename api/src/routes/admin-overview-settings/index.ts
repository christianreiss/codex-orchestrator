import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../index.js';
import { registerAdminOverviewRoutes } from '../admin/overview/index.js';
import { registerAdminSettingsRoutes } from '../admin/settings/index.js';

export async function registerAdminOverviewSettingsRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
): Promise<void> {
  await registerAdminOverviewRoutes(app, ctx);
  await registerAdminSettingsRoutes(app, ctx);
}
