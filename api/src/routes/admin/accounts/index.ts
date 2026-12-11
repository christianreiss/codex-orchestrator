import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { ValidationError } from '../../../http/errors.js';
import { ProviderAccountsService } from '../../../services/provider-accounts.js';
import { createPooledAuthStoreService } from '../../../services/pooled-auth-store.js';
import { createRunnerValidationService } from '../../../services/runner-validation.js';
import { createRunnerClient } from '../../../services/runner-client.js';
import { wsPublisher } from '../../../ws/publisher.js';
import { AccountSwitchService } from '../../../services/account-switch.js';
import { accountProverFor } from '../../../services/account-live-proof.js';
import { refreshAccountUsageNow, type AccountUsageRefresh } from '../../../services/account-usage-refresh.js';
import { readAccountPolicy, readLiveSwitch, writeAccountPolicy, writeLiveSwitch } from '../../../services/account-policy.js';
import { registerAdminAccountDrainRoutes, withAccountDrains, withPoolPositions } from './drain.js';
import { isEngine } from '../../../util/engine.js';
import { RESERVE_MAX_PERCENT } from '../../../services/account-selection.js';
import { accountIdOf as idOf, accountUpdateSchema, updateAccount, verifyAccount } from '../../../services/account-actions.js';
import { LOGIN_CHECK_GRACE_MS } from '../../../services/account-login-health.js';
import { createLoginRunnerClient } from '../../../services/login-runner-client.js';
import { ProviderLoginService, type LoginActor } from '../../../services/provider-login.js';
import { adminSpaHtmlPreHandler } from '../pages/static.js';
import type { Engine } from '../../../util/engine.js';

const create = z
  .object({
    engine: z.enum(['codex', 'claude', 'grok', 'kimi']),
    label: z.string().trim().min(1).max(191).optional(),
    payload: z.string().min(1).max(262144),
  })
  .strict();
const loginHint = z.string().trim().min(3).max(254).optional();
const loginStart = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('renew'), account_id: z.number().int().positive(), login_hint: loginHint }).strict(),
  z
    .object({
      mode: z.literal('add'),
      engine: z.enum(['codex', 'claude', 'grok', 'kimi']),
      label: z.string().trim().min(1).max(191).optional(),
      login_hint: loginHint,
    })
    .strict(),
]);
const loginCode = z.object({ code: z.string().min(1).max(4096) }).strict();
function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new ValidationError(result.error.issues[0]?.message ?? 'Invalid account input');
  return result.data;
}

/**
 * The rows `GET /admin/accounts` serves: the list with login health, pool position and drains.
 * Chatty's starters read the same rows so their "Needs you" counts match the Overview.
 */
export async function listConsoleAccounts(ctx: Pick<RouteContext, 'db' | 'keyring' | 'env'>, accounts = new ProviderAccountsService(ctx.db, ctx.keyring)) {
  const now = Date.now();
  // Same scoring as the live-switching pool, so the console's quota state
  // agrees with what agents are told (`poolRecommendation`).
  // A verification counts for `login_health: ok` while the worker's longest re-check interval (plus grace) has not passed.
  const ttl = Math.max(0, Number(ctx.env.AUTH_RUNNER_VERIFY_TTL_SECONDS ?? 900));
  const loginCheckMaxAgeMs = Math.max(ttl, Number(ctx.env.AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS ?? 21600)) * 1000 + LOGIN_CHECK_GRACE_MS;
  const listed = await accounts.list(undefined, { loginCheckMaxAgeMs });
  return withAccountDrains(ctx.db, await withPoolPositions(ctx.db, listed, now), now);
}

export async function registerAdminAccountsRoutes(app: FastifyInstance, ctx: RouteContext) {
  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  const validation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const store = createPooledAuthStoreService({
    db: ctx.db,
    keyring: ctx.keyring,
    runnerValidation: validation,
    runner: createRunnerClient({ env: ctx.env }),
  });
  // Console provider sign-in (docs/interface-api.md "Console provider sign-in").
  const logins = new ProviderLoginService({
    db: ctx.db,
    store,
    accounts,
    client: createLoginRunnerClient({ env: ctx.env }),
  });
  app.addHook('onClose', async () => logins.shutdown());
  const actorOf = (req: { admin?: { user: { id: number; email: string } } }): LoginActor => ({
    id: req.admin?.user.id ?? null,
    email: req.admin?.user.email ?? null,
  });
  const loginIdOf = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[a-f0-9-]{16,80}$/.test(value)) throw new ValidationError('Invalid sign-in attempt ID');
    return value;
  };
  // Every login answer may carry a sign-in URL or code: never cache one.
  const noStore = { onSend: async (_req: unknown, reply: { header(k: string, v: string): unknown }, payload: unknown) => { reply.header('cache-control', 'no-store'); return payload; } };
  app.get('/admin/accounts/logins', { preHandler: app.requireAdmin, ...noStore }, async (req) => logins.overview(actorOf(req)));
  app.post('/admin/accounts/logins', { preHandler: app.requireAdmin, ...noStore }, async (req, reply) => {
    const input = parse(loginStart, req.body);
    const started = await logins.start(
      input.mode === 'renew'
        ? { mode: 'renew', accountId: input.account_id, loginHint: input.login_hint ?? null }
        : { mode: 'add', engine: input.engine, label: input.label ?? null, loginHint: input.login_hint ?? null },
      actorOf(req),
    );
    reply.code(201);
    return started;
  });
  app.get('/admin/accounts/logins/:id', { preHandler: app.requireAdmin, ...noStore }, async (req) =>
    logins.view(loginIdOf((req.params as { id: string }).id), actorOf(req)),
  );
  app.post('/admin/accounts/logins/:id/code', { preHandler: app.requireAdmin, ...noStore }, async (req) => {
    const input = parse(loginCode, req.body);
    return logins.submitCode(loginIdOf((req.params as { id: string }).id), input.code, actorOf(req));
  });
  app.post('/admin/accounts/logins/:id/retry', { preHandler: app.requireAdmin, ...noStore }, async (req) =>
    logins.retry(loginIdOf((req.params as { id: string }).id), actorOf(req)),
  );
  app.delete('/admin/accounts/logins/:id', { preHandler: app.requireAdmin, ...noStore }, async (req) =>
    logins.cancel(loginIdOf((req.params as { id: string }).id), actorOf(req)),
  );
  app.get('/admin/accounts', { preHandler: [adminSpaHtmlPreHandler(ctx), app.requireAdmin] }, async () => ({
    accounts: await listConsoleAccounts(ctx, accounts),
  }));
  // An operator's switch or drain onto an unproven account proves it live first.
  const switches = new AccountSwitchService(ctx.db, ctx.keyring, { prover: accountProverFor(ctx) });
  const engineOf = (value: unknown): Engine => {
    if (typeof value !== 'string' || !isEngine(value)) throw new ValidationError('Unknown engine');
    return value;
  };
  app.get('/admin/accounts/policy/:engine', { preHandler: app.requireAdmin }, async (req) =>
    readAccountPolicy(ctx.db, engineOf((req.params as { engine: string }).engine)),
  );
  app.post('/admin/accounts/policy/:engine', { preHandler: app.requireAdmin }, async (req) => {
    const engine = engineOf((req.params as { engine: string }).engine);
    const policy = await writeAccountPolicy(ctx.db, engine, req.body, req.admin?.user.email ?? null);
    wsPublisher.publish('accounts.updated', { engine, policy: true });
    // A stricter band or ceiling may move running scopes right away.
    void switches.evaluate(engine).catch((err) => req.log.warn({ err }, 'account policy evaluation failed'));
    return policy;
  });
  // Live switching of running scopes, per engine. Claude always; Codex, Grok
  // and Kimi only once the operator turns it on (default off: not yet
  // verified with two real accounts). Off keeps launch-time selection.
  app.get('/admin/accounts/live-switch/:engine', { preHandler: app.requireAdmin }, async (req) => {
    const engine = engineOf((req.params as { engine: string }).engine);
    return { engine, live_switch: await readLiveSwitch(ctx.db, engine), always: engine === 'claude' };
  });
  app.post('/admin/accounts/live-switch/:engine', { preHandler: app.requireAdmin }, async (req) => {
    const engine = engineOf((req.params as { engine: string }).engine);
    const body = (req.body ?? {}) as { live_switch?: unknown };
    const on = await writeLiveSwitch(ctx.db, engine, body.live_switch, req.admin?.user.email ?? null);
    wsPublisher.publish('accounts.updated', { engine, policy: true });
    // Turning it on may move running scopes that can switch right away.
    if (on) void switches.evaluate(engine).catch((err) => req.log.warn({ err }, 'account policy evaluation failed'));
    return { engine, live_switch: on, always: engine === 'claude' };
  });
  registerAdminAccountDrainRoutes(app, ctx, switches);
  app.get('/admin/accounts/scopes', { preHandler: app.requireAdmin }, async (req) =>
    switches.scopes(engineOf((req.query as { engine?: string }).engine ?? 'claude')),
  );
  app.post('/admin/accounts/scopes/switch', { preHandler: app.requireAdmin }, async (req) => {
    const input = parse(
      z
        .object({
          engine: z.enum(['codex', 'claude', 'grok', 'kimi']),
          host_id: z.number().int().positive(),
          scope_id: z.string().regex(/^[a-zA-Z0-9_-]{16,64}$/),
          account_id: z.union([z.number().int().positive(), z.literal('auto')]),
        })
        .strict(),
      req.body,
    );
    const result = await switches.requestSwitch({
      hostId: input.host_id,
      engine: input.engine,
      scopeId: input.scope_id,
      target: input.account_id,
      reason: 'admin',
      actor: req.admin?.user.email ?? null,
    });
    return { binding_generation: result.binding_generation, account_switch: result.account_switch, ...(result.spends_reserve ? { spends_reserve: true } : {}) };
  });
  app.post('/admin/accounts', { preHandler: app.requireAdmin }, async (req) => {
    const input = parse(create, req.body);
    const result = await store.storeCandidate({
      auth: decode(input.payload, input.engine),
      engine: input.engine,
      enrollAccount: true,
      sourceHostId: null,
      requireLastRefresh: false,
      sourceKind: 'admin',
      logAction: 'account.enrolled',
    });
    if (input.label && result.account_id) await accounts.update(result.account_id, { label: input.label });
    wsPublisher.publish('accounts.updated', { account_id: result.account_id });
    return metadata(result);
  });
  app.patch('/admin/accounts/:id', { preHandler: app.requireAdmin }, async (req) => {
    const id = idOf((req.params as { id: string }).id);
    const changes = parse(accountUpdateSchema, req.body);
    return updateAccount({ ctx, switches, log: req.log }, id, changes, req.admin?.user.email ?? null);
  });
  app.delete('/admin/accounts/:id', { preHandler: app.requireAdmin }, async (req) => {
    const id = idOf((req.params as { id: string }).id);
    const result = await accounts.update(id, { state: 'removing' }, req.admin?.user.email ?? null);
    if (result.state_changed) await switches.evaluate(result.engine).catch((err) => req.log.warn({ err }, 'account policy evaluation failed'));
    return { status: 'ok' };
  });
  app.post('/admin/accounts/:id/credentials', { preHandler: app.requireAdmin }, async (req) => {
    const account = await accounts.get(idOf((req.params as { id: string }).id));
    const input = parse(z.object({ payload: z.string().min(1).max(262144) }).strict(), req.body);
    const engine = account.engine as Engine;
    const result = await store.storeCandidate({
      accountId: account.id,
      engine,
      auth: decode(input.payload, engine),
      sourceHostId: null,
      requireLastRefresh: false,
      sourceKind: 'admin',
      logAction: 'account.credentials.replaced',
    });
    wsPublisher.publish('accounts.updated', { account_id: account.id });
    return metadata(result);
  });
  // Verify: see `verifyAccount` (services/account-actions.ts).
  const verifier = { accounts, validation, store, prover: accountProverFor(ctx) };
  app.post('/admin/accounts/:id/verify', { preHandler: app.requireAdmin }, async (req) =>
    verifyAccount(ctx, verifier, idOf((req.params as { id: string }).id), req.admin?.user.email ?? null),
  );
}

function decode(payload: string, engine: Engine): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    /* A Claude API key is also accepted by the existing auth panel. */
  }
  if (engine === 'claude' && !payload.trim().startsWith('{')) return { api_key: payload.trim() };
  throw new ValidationError('Credentials must be a JSON object');
}

function metadata(result: {
  account_id?: number;
  status: string;
  verification_state: string;
  canonical_generation?: number;
}) {
  return {
    account_id: result.account_id,
    status: result.status,
    verification_state: result.verification_state,
    canonical_generation: result.canonical_generation,
  };
}
