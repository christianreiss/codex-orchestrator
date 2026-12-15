import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { ApiError } from '../errors.js';

/**
 * Routes the kill switch never blocks:
 * - `/admin/api/state` turns it back off;
 * - the liveness and readiness probes carry no fleet data, and blocking them would mark the
 *   container unhealthy, so `compose up --wait` (deploys, `bin/orchestrator start`) fails while
 *   traffic is merely paused.
 */
export const KILL_SWITCH_EXEMPT = new Set(['/admin/api/state', '/healthz', '/readyz']);

/** Admit every HTTP surface consistently, before authentication or handlers. */
export function apiKillSwitch(disabled: () => Promise<boolean>) {
  return fp(async (app: FastifyInstance) => {
    app.addHook('onRequest', async (request) => {
      if (KILL_SWITCH_EXEMPT.has(request.routeOptions.url ?? '')) return;
      if (await disabled()) throw new ApiError('API disabled by administrator', {
        status: 503, code: 'api_disabled',
      });
    });
  }, { name: 'api-kill-switch' });
}
