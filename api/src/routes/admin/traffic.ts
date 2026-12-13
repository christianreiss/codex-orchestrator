import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../index.js';
import { trafficCensus } from '../../observability/traffic-census.js';

/**
 * The traffic census (observability/traffic-census.ts): the running interval and
 * the last complete one, in full. Per API process, in memory, never stored.
 */
export async function registerAdminTrafficRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.get('/admin/traffic', { preHandler: app.requireAdmin }, async () => ({
    interval_seconds: ctx.env.TRAFFIC_CENSUS_INTERVAL_SECONDS,
    current: trafficCensus.snapshot(),
    last: trafficCensus.last(),
  }));
}
