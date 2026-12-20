import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../../index.js';
import type { Database } from '../../../db/client.js';
import { ValidationError } from '../../../http/errors.js';
import { AccountSwitchService, headVerdict, mythosHeldScopes, poolPosition, type PoolPosition } from '../../../services/account-switch.js';
import { ownerRuntimeFor } from '../../../control-plane/state/runtime.js';
import { effectiveReserve, reserveSuspended } from '../../../services/account-drain/store.js';
import { accountCeiling, accountPolicyKey, parseStoredPolicy, policyCeiling, readAccountPolicy, type AccountPolicy } from '../../../services/account-policy.js';
import { drainHandover, drainMaxTarget, drainViews, readStoredDrains, type DrainAccount, type DrainView } from '../../../services/account-drain.js';
import { grokPoolWindow, type GrokUsageWindow } from '../../../services/grok-usage.js';
import { ProviderAccountsService } from '../../../services/provider-accounts.js';
import { readQuotaLimits } from '../../../services/quota-limits.js';
import { ENGINES, type Engine } from '../../../util/engine.js';

import { accountIdOf as idOf, drainStartSchema, startDrain, stopAccountDrain } from '../../../services/account-actions.js';

type Listed = Awaited<ReturnType<ProviderAccountsService['list']>>[number];

/**
 * The listed accounts with their pool position, scored like the live-switching
 * pool: an active overdrive drain suspends the account's reserve
 * (`effectiveReserve`). The console and the companion read accounts this way.
 */
export async function withPoolPositions<T extends Listed>(db: Database, listed: T[], now: number): Promise<Array<T & { pool: PoolPosition }>> {
  const drains = new Map<number, Awaited<ReturnType<typeof readStoredDrains>>[number]>();
  for (const engine of ENGINES) {
    if (!listed.some((a) => a.engine === engine)) continue;
    for (const d of await readStoredDrains(db, engine)) drains.set(d.account_id, d);
  }
  // An account without a head pointer is not usable in the pool, whatever its newest credential reads (`headVerdict`).
  const owned = ownerRuntimeFor(db).state.snapshot();
  // The release before the weekly reset shrinks the reserve (`releasedReserve`), per engine policy.
  const releasePolicy = (engine: string) => {
    const { reserve_release_hours, reserve_floor_percent } = parseStoredPolicy(owned.setting(accountPolicyKey(engine as Engine)));
    return { reserve_release_hours, reserve_floor_percent };
  };
  return listed.map((account) => ({
    ...account,
    pool: poolPosition(
      {
        ...account,
        verification_state: headVerdict(owned, account),
        reserve_percent: effectiveReserve(account.reserve_percent, drains.get(account.id)),
        ...releasePolicy(account.engine),
      },
      now,
    ),
  }));
}

/** The listed accounts with their drain (`drain: null` without one) and the highest target a drain may have. */
type ListedAccount = Awaited<ReturnType<ProviderAccountsService['list']>>[number] & { pool: PoolPosition };

export async function withAccountDrains<T extends ListedAccount>(db: Database, rows: T[], now: number) {
  const { limitPercent: limit } = await readQuotaLimits(db);
  const perEngine = new Map<string, { policy: AccountPolicy; ceiling: number; handover: number; drains: Awaited<ReturnType<typeof readStoredDrains>> }>();
  for (const engine of ENGINES) {
    if (!rows.some((r) => r.engine === engine)) continue;
    const policy = await readAccountPolicy(db, engine);
    perEngine.set(engine, {
      policy,
      ceiling: policyCeiling(policy, limit),
      handover: drainHandover(engine, policy, limit),
      drains: await readStoredDrains(db, engine),
    });
  }
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const grokWindow = (row: T) => (row.usage as { current_window?: GrokUsageWindow | null }).current_window;
  const accountOf = (row: T): DrainAccount => {
    const usage = row.usage as Record<string, unknown>;
    const billing = row.engine === 'grok' ? grokPoolWindow(grokWindow(row), now) : null;
    return {
      id: row.id,
      state: row.state,
      verified: row.verification_state === 'verified',
      unlimited: row.quota_policy?.unlimited === true,
      score: row.pool.score,
      short_used_percent: num(usage.short_used_percent),
      short_resets_at: str(usage.short_resets_at),
      weekly_used_percent: billing ? billing.weekly : num(usage.weekly_used_percent),
      weekly_resets_at: billing ? billing.weekly_resets_at : str(usage.weekly_resets_at),
      exhausted_until: row.quota_exhausted?.until ?? null,
      reserve_percent: row.pool.reserve_percent,
      reserve_configured_percent: row.reserve_percent ?? 0,
      reserve_releasing: row.pool.reserve_releasing,
    };
  };
  // An engine's drains are viewed together: an open drain behind another one is `queued`.
  const views = new Map<string, Map<number, DrainView>>();
  const snapshot = ownerRuntimeFor(db).state.snapshot();
  for (const [name, engine] of perEngine)
    views.set(
      name,
      drainViews(
        engine.drains,
        (id) => {
          const row = rows.find((r) => r.id === id);
          return row ? accountOf(row) : undefined;
        },
        (id) => accountCeiling(engine.policy, id, engine.ceiling),
        now,
        // A drain handing back a Mythos scope no other CVP-verified account can take names it (`blocked_reason`).
        engine.drains.length
          ? mythosHeldScopes(
              snapshot,
              name as Engine,
              rows.filter((r) => r.engine === name).map((r) => ({ id: r.id, cvp_verified: (r as { cvp_verified?: boolean }).cvp_verified === true, proven: r.pool.usable && r.proven === true })),
            )
          : undefined,
      ),
    );
  return rows.map((row) => {
    const engine = perEngine.get(row.engine);
    // A drain has a weekly target: a Grok account needs a weekly billing period.
    const drainable = engine && (row.engine !== 'grok' || grokWindow(row)?.period === 'weekly');
    return {
      ...row,
      drain: views.get(row.engine)?.get(row.id) ?? null,
      // The account's quota reserve comes off the maximum (a raw weekly target).
      drain_max_percent: drainable ? drainMaxTarget(row.engine as Engine, engine.policy, limit, row.reserve_percent) : null,
      // Overdrive: the highest target when the drain may run into the reserve (null without a reserve to run into).
      drain_overdrive_max_percent:
        drainable && (row.reserve_percent ?? 0) > 0 ? drainMaxTarget(row.engine as Engine, engine.policy, limit, 0) : null,
      // The reserve the console shows as suspended while an overdrive drain runs.
      reserve_suspended: reserveSuspended(engine?.drains.find((d) => d.account_id === row.id)),
      // The reserve shrinking ahead of the weekly reset (`reserve_release_hours`): `pool.reserve_percent` is what still counts.
      reserve_releasing: row.pool.reserve_releasing,
      // A target above this runs the account past the hand-over ceiling (a drain to 100, Claude under auto).
      // It is the engine's ceiling, compared with the pool score that already carries the reserve.
      drain_ceiling_percent: engine && row.engine !== 'grok' ? engine.handover : null,
    };
  });
}

/**
 * Account drains: load one account up to a weekly target, then hand its
 * sessions back to the pool (services/account-drain.ts). Same capability as
 * the policy and scope switch routes beside them.
 */
export function registerAdminAccountDrainRoutes(app: FastifyInstance, ctx: RouteContext, switches: AccountSwitchService) {
  app.post('/admin/accounts/:id/drain', { preHandler: app.requireAdmin }, async (req) => {
    const id = idOf((req.params as { id: string }).id);
    const parsed = drainStartSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid drain input');
    return startDrain({ ctx, switches, log: req.log }, id, parsed.data, req.admin?.user.email ?? null);
  });
  app.delete('/admin/accounts/:id/drain', { preHandler: app.requireAdmin }, async (req) => {
    const id = idOf((req.params as { id: string }).id);
    return stopAccountDrain({ ctx, switches, log: req.log }, id, req.admin?.user.email ?? null);
  });
}
