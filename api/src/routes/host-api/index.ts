import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../index.js';
import { registerAuthRoutes } from '../auth/index.js';
import { registerHostRoutes } from '../host/index.js';
import { registerInstallRoutes } from '../install/index.js';
import { registerSyncCacheRoutes } from '../sync-cache.js';

/**
 * The wrapper-facing /auth, /sync/*, /host/*, /versions, /cron/*,
 * /install* and /seed/auth/* routes.
 */
export async function registerHostApiRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  await registerAuthRoutes(app, ctx);
  await registerHostRoutes(app, ctx);
  await registerInstallRoutes(app, ctx);
  await registerSyncCacheRoutes(app, ctx);
}
