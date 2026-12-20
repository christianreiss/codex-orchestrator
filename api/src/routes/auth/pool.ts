/** The account pool as hosts see it: per-session extras, the `quota_pool` block of `/auth`, and `GET /auth/accounts`. */
import { AccountSwitchService, readLiveSwitch } from '../../services/account-switch.js';
import { type Engine, ENGINE_CLAUDE } from '../../util/engine.js';
import { hostBankedResets } from '../../services/banked-resets/host.js';
import { accountPaceCell, hostPaceSummary, readEnginePace } from '../../services/quota-pace/cache.js';
import { assertHostEngineAssigned } from '../../services/host-engine-policy.js';
import { resolveAuthRequestEngine } from './engine-resolution.js';
import { assertApiNotDisabled, maybeEnforceInsecure, unattendedRequest, opaqueId } from './shared.js';
import { type AuthRoutesCore } from './core.js';

/**
 * Binding generation, pending switch and (for pools) the quota recommendation.
 * Claude always; another engine only when its live switching is on and
 * every launch of the scope advertises a switch mode, so that with the
 * setting off its answers stay exactly what they were.
 */
export function createSessionExtras(switches: AccountSwitchService) {
  const sessionExtras = async (hostId: number, engine: Engine, sessionId: unknown) => {
    if (typeof sessionId !== 'string') return {};
    if (engine !== ENGINE_CLAUDE && !(await switches.liveForSession(hostId, engine, sessionId).catch(() => false))) return {};
    return await switches.sessionBinding(hostId, engine, sessionId).catch(() => ({}));
  };
  return sessionExtras;
}

export function createWithPoolExtras(
  switches: AccountSwitchService,
  sessionExtras: ReturnType<typeof createSessionExtras>,
) {
  const withPoolExtras = async (
    result: Record<string, unknown>,
    hostId: number,
    engine: Engine,
    sessionId: unknown,
  ): Promise<Record<string, unknown>> => {
    if (!result || typeof result !== 'object') return result;
    const extras: Record<string, unknown> = await sessionExtras(hostId, engine, sessionId);
    const accountId = typeof result.account_id === 'number' ? result.account_id : null;
    if (accountId !== null) {
      try {
        const { boundAt, boundReason, requiresMythos } = typeof sessionId === 'string' ? await switches.boundState(hostId, engine, sessionId) : { boundAt: null, boundReason: null, requiresMythos: false };
        const live =
          engine === ENGINE_CLAUDE ||
          (typeof sessionId === 'string' && (await switches.liveForSession(hostId, engine, sessionId).catch(() => false)));
        // A scope running Claude Mythos is advised CVP-verified targets only.
        const view = await switches.poolView(engine, accountId, undefined, boundAt, live, boundReason, requiresMythos);
        // Cache only: the hot path never reads history; a cold cache omits pace.
        const pace = readEnginePace(engine);
        if (view.accounts.length > 1)
          extras.quota_pool = {
            recommendation: view.recommendation,
            policy: { mode: view.policy.mode, strategy: view.policy.strategy },
            bound_account_id: view.bound_account_id,
            headroom: view.headroom,
            launch_account_id: view.launch_account_id,
            live_switch: live,
            accounts: view.accounts.map((a) => ({
              id: a.id,
              label: a.label,
              state: a.state,
              verified: a.verified,
              short_used_percent: a.short_used_percent,
              short_resets_at: a.short_resets_at,
              weekly_used_percent: a.weekly_used_percent,
              weekly_resets_at: a.weekly_resets_at,
              fetched_at: a.fetched_at,
              score: a.score,
              emulation_blocked: a.emulation_blocked,
              drain: a.drain,
              ...(pace && accountPaceCell(pace, a.id) ? { pace: accountPaceCell(pace, a.id) } : {}),
            })),
            ...(pace ? { pace: hostPaceSummary(pace) } : {}),
          };
      } catch {
        // Pool details are advisory; the auth answer stands without them.
      }
    }
    return { ...result, ...extras };
  };
  return withPoolExtras;
}

export function registerPoolRoutes(core: AuthRoutesCore): void {
  const { app, versions, hostAuth, insecure, accounts, switches, ctx } = core;
  // GET /auth/accounts — the engine's pool for `clx accounts` and agent tools.
  app.get('/auth/accounts', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const engine = resolveAuthRequestEngine(req, query);
    assertHostEngineAssigned(host, engine);
    // Labels are usually e-mail addresses: same window as credential retrieval.
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, unattendedRequest(req));
    let boundAccountId: number | null = null;
    let boundAt: string | null = null;
    let boundReason: string | null = null;
    let requiresMythos = false;
    let binding: Record<string, unknown> = { binding_generation: null, account_switch: null };
    // Claude always; another engine when its setting is on and, for a named
    // session, every launch of that scope can switch.
    let live = await readLiveSwitch(ctx.db, engine);
    if (query.session_id !== undefined) {
      const session = await accounts.session(host.id, engine, opaqueId(query.session_id, 'session_id'));
      boundAccountId = session.accountId;
      boundAt = session.boundAt ?? session.createdAt;
      boundReason = session.boundReason ?? null;
      requiresMythos = await switches.leaseRequiresMythos(host.id, engine, session.id);
      binding = await switches.sessionBinding(host.id, engine, session.id);
      live = engine === ENGINE_CLAUDE || (live && (await switches.liveForSession(host.id, engine, session.id)));
    }
    // A scope running Claude Mythos is advised CVP-verified targets only (account_status, `clx accounts`).
    const view = await switches.poolView(engine, boundAccountId, undefined, boundAt, live, boundReason, requiresMythos);
    const pace = readEnginePace(engine);
    // Claude: banked resets per account and for the pool (agents point them out; spending stays manual).
    const banked = engine === ENGINE_CLAUDE ? await hostBankedResets(ctx.db, view.accounts.map((a) => a.id), pace) : null;
    return {
      engine,
      policy: view.policy,
      bound_account_id: boundAccountId,
      ...binding,
      live_switch: live,
      accounts: view.accounts.map(({ last_selected_at: _ignored, ...a }) => {
        const cell = pace ? accountPaceCell(pace, a.id) : undefined;
        const resets = banked?.accounts.get(a.id);
        return { ...a, ...(cell ? { pace: cell } : {}), ...(resets ? { banked_resets: resets } : {}) };
      }),
      recommendation: view.recommendation,
      ...(pace ? { pace: hostPaceSummary(pace) } : {}),
      ...(banked ? { banked_resets: banked.pool } : {}),
    };
  });
}
