import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../../index.js';
import { ENGINES, type Engine } from '../../../util/engine.js';
import { readFleetEngineState } from '../../../services/engine-switch.js';
import type { EnginePace } from '../../../services/quota-pace.js';
import type { PaceChart } from '../../../services/quota-pace/chart.js';
import { computeEnginePace, paceEngines } from '../../../services/quota-pace/inputs.js';
import { previousVerdict, readEnginePace, writeEnginePace } from '../../../services/quota-pace/cache.js';
import { ProviderAccountsService } from '../../../services/provider-accounts.js';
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
  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  async function cached(): Promise<Array<[Engine, EnginePace]>> {
    const owner = ownerRuntimeFor(ctx.db);
    let shown: Engine[];
    if (owner) {
      owner.assertOwner();
      shown = paceEngines(owner.state.snapshot());
    } else {
      const enabled = await readFleetEngineState(ctx.db);
      const listed = await accounts.list();
      shown = ENGINES.filter((engine) => enabled[engine] && listed.some((a) => a.engine === engine));
    }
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
    const engines: Partial<Record<Engine, EnginePace>> = {};
    for (const [engine, { chart: _chart, ...pace }] of await cached()) engines[engine] = pace;
    return { computed_at: new Date().toISOString(), engines };
  });
  app.get('/admin/accounts/pace/chart', { preHandler: app.requireAdmin }, async () => {
    const engines: Partial<Record<Engine, PaceChart>> = {};
    for (const [engine, pace] of await cached()) if (pace.chart) engines[engine] = pace.chart;
    return { computed_at: new Date().toISOString(), engines };
  });
}
