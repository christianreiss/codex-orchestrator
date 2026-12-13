import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../../index.js';
import { type Engine } from '../../../util/engine.js';
import type { EnginePace } from '../../../services/quota-pace.js';
import type { QuotaPaceChartResponse, QuotaPaceResponse } from '../../../contracts/quota-pace.js';
import { computeEnginePace, paceEngines } from '../../../services/quota-pace/inputs.js';
import { previousVerdict, readEnginePace, writeEnginePace } from '../../../services/quota-pace/cache.js';
import { ownerRuntimeFor } from '../../../control-plane/state/runtime.js';

/**
 * GET /admin/accounts/pace — every engine's quota pace from the owner cache
 * (`ops/quota-pace-worker.ts`), without its chart. Engines switched off
 * fleet-wide, or without an account, are omitted. A cold cache (right after
 * boot) computes once.
 *
 * GET /admin/accounts/pace/chart — the same engines' 14-day charts from the
 * same cache entries, so the Overview and every pace caption do not carry
 * them.
 */
export async function registerAdminAccountPaceRoutes(app: FastifyInstance, ctx: RouteContext) {
  async function cached(): Promise<Array<[Engine, EnginePace]>> {
    const owner = ownerRuntimeFor(ctx.db);
    owner.assertOwner();
    const shown = paceEngines(owner.state.snapshot());
    const out: Array<[Engine, EnginePace]> = [];
    for (const engine of shown) {
      let pace = readEnginePace(engine);
      if (!pace) {
        pace = await computeEnginePace(ctx.db, ctx.keyring, engine, previousVerdict(engine));
        writeEnginePace(engine, pace);
      }
      out.push([engine, pace]);
    }
    return out;
  }
  app.get('/admin/accounts/pace', { preHandler: app.requireAdmin }, async () => {
    const engines: QuotaPaceResponse['engines'] = {};
    for (const [engine, { chart: _chart, ...pace }] of await cached()) engines[engine] = pace;
    return { computed_at: new Date().toISOString(), engines } satisfies QuotaPaceResponse;
  });
  app.get('/admin/accounts/pace/chart', { preHandler: app.requireAdmin }, async () => {
    const engines: QuotaPaceChartResponse['engines'] = {};
    for (const [engine, pace] of await cached()) if (pace.chart) engines[engine] = pace.chart;
    return { computed_at: new Date().toISOString(), engines } satisfies QuotaPaceChartResponse;
  });
}
