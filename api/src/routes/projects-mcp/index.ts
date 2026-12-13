import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../index.js';
import { registerProjectsClientRoutes } from '../projects-client/index.js';
import { registerMcpRoutes } from '../mcp/index.js';

export async function registerProjectsMcpRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  await registerProjectsClientRoutes(app, ctx);
  await registerMcpRoutes(app, ctx);
}
