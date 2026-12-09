import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import type { Database } from '../../../db/client.js';
import { NotFoundError, ValidationError } from '../../../http/errors.js';
import { AccountSwitchService, poolPosition, type PoolPosition } from '../../../services/account-switch.js';
import { effectiveReserve, reserveSuspended } from '../../../services/account-drain/store.js';
import { accountCeiling, policyCeiling, readAccountPolicy, type AccountPolicy } from '../../../services/account-policy.js';
import { drainHandover, drainMaxTarget, drainViews, readStoredDrains, startAccountDrain, stopDrain, type DrainAccount, type DrainView } from '../../../services/account-drain.js';
import { ProviderAccountsService } from '../../../services/provider-accounts.js';
import { SettingsService } from '../../../services/settings.js';
import { ENGINES, isEngine, type Engine } from '../../../util/engine.js';

const startInput = z
  .object({
    target_percent: z.number().int().optional(),
    // Overdrive: the drain may run into the account's quota reserve. Absent on a change: kept.
    overdrive: z.boolean().optional(),
    // Accepted from older consoles and ignored: every drain pulls (2026-11-30).
    pull: z.boolean().optional(),
  })
  .strict();

const idOf = (value: unknown) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new ValidationError('Invalid account ID');
  return id;
};

async function limitPercent(db: Database) {
  return Math.max(50, Math.min(100, await new SettingsService(db).getInt('quota_limit_percent', 95)));
}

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
  return listed.map((account) => ({ ...account, pool: poolPosition({ ...account, reserve_percent: effectiveReserve(account.reserve_percent, drains.get(account.id)) }, now) }));
}

/** The listed accounts with their drain (`drain: null` without one) and the highest target a drain may have. */
type ListedAccount = Awaited<ReturnType<ProviderAccountsService['list']>>[number] & { pool: PoolPosition };

export async function withAccountDrains<T extends ListedAccount>(db: Database, rows: T[], now: number) {
  const limit = await limitPercent(db);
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
  const accountOf = (row: T): DrainAccount => {
    const usage = row.usage as Record<string, unknown>;
    return {
      id: row.id,
      state: row.state,
      verified: row.verification_state === 'verified',
      unlimited: row.quota_policy?.unlimited === true,
      score: row.pool.score,
      short_used_percent: num(usage.short_used_percent),
      short_resets_at: str(usage.short_resets_at),
      weekly_used_percent: num(usage.weekly_used_percent),
      weekly_resets_at: str(usage.weekly_resets_at),
      exhausted_until: row.quota_exhausted?.until ?? null,
      reserve_percent: row.pool.reserve_percent,
      reserve_configured_percent: row.reserve_percent ?? 0,
    };
  };
  // An engine's drains are viewed together: an open drain behind another one is `queued`.
  const views = new Map<string, Map<number, DrainView>>();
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
      ),
    );
  return rows.map((row) => {
    const engine = perEngine.get(row.engine);
    return {
      ...row,
      drain: views.get(row.engine)?.get(row.id) ?? null,
      // Grok is unscored in selection; Codex and Kimi drains move running sessions only with live switching on.
      // The account's quota reserve comes off the maximum (a raw weekly target).
      drain_max_percent: engine && row.engine !== 'grok' ? drainMaxTarget(row.engine as Engine, engine.policy, limit, row.reserve_percent) : null,
      // Overdrive: the highest target when the drain may run into the reserve (null without a reserve to run into).
      drain_overdrive_max_percent:
        engine && row.engine !== 'grok' && (row.reserve_percent ?? 0) > 0 ? drainMaxTarget(row.engine as Engine, engine.policy, limit, 0) : null,
      // The reserve the console shows as suspended while an overdrive drain runs.
      reserve_suspended: reserveSuspended(engine?.drains.find((d) => d.account_id === row.id)),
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
  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  const listed = async (id: number) => {
    const account = await accounts.get(id);
    if (!isEngine(account.engine)) throw new NotFoundError('Account not found');
    return { account, engine: account.engine as Engine };
  };
  const respond = async (engine: Engine, id: number) => {
    const policy = await readAccountPolicy(ctx.db, engine);
    const limit = await limitPercent(ctx.db);
    const pool = await switches.pool(engine);
    const views = drainViews(await readStoredDrains(ctx.db, engine), (a) => pool.find((p) => p.id === a), (a) => accountCeiling(policy, a, policyCeiling(policy, limit)));
    return { account_id: id, drain: views.get(id) ?? null };
  };
  app.post('/admin/accounts/:id/drain', { preHandler: app.requireAdmin }, async (req) => {
    const id = idOf((req.params as { id: string }).id);
    const parsed = startInput.safeParse(req.body ?? {});
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'Invalid drain input');
    const { engine } = await listed(id);
    const pool = await switches.pool(engine);
    const { superseded } = await startAccountDrain(ctx.db, {
      engine,
      accountId: id,
      account: pool.find((a) => a.id === id),
      policy: await readAccountPolicy(ctx.db, engine),
      limitPercent: await limitPercent(ctx.db),
      target_percent: parsed.data.target_percent,
      overdrive: parsed.data.overdrive,
      actor: req.admin?.user.email ?? null,
      prove: () => switches.proveTarget(engine, id, 'admin', req.admin?.user.email ?? null, 'drain_target'),
    });
    // Launch steering holds at once; running scopes move on this pass.
    void switches.evaluate(engine).catch((err) => req.log.warn({ err }, 'account policy evaluation failed'));
    // One active drain per engine: the drain this one ended, if any.
    const answer = await respond(engine, id);
    return superseded.length ? { ...answer, superseded: superseded.map((d) => ({ account_id: d.account_id, account_label: pool.find((a) => a.id === d.account_id)?.label ?? null })) } : answer;
  });
  app.delete('/admin/accounts/:id/drain', { preHandler: app.requireAdmin }, async (req) => {
    const id = idOf((req.params as { id: string }).id);
    const { engine } = await listed(id);
    await stopDrain(ctx.db, id, req.admin?.user.email ?? null);
    void switches.evaluate(engine).catch((err) => req.log.warn({ err }, 'account policy evaluation failed'));
    return respond(engine, id);
  });
}
