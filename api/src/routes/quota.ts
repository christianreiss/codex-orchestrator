import { ChatGptUsageService } from '../services/chatgpt-usage.js';
import { GrokUsageService } from '../services/grok-usage.js';
import { KimiUsageService } from '../services/kimi-usage.js';
import { createGrokAuthOwner } from '../services/grok-auth-owner.js';
import { createKimiAuthOwner } from '../services/kimi-auth-owner.js';
import { createRunnerClient } from '../services/runner-client.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from './index.js';
import { quotaPolicyInputSchema, readQuotaPolicyView, writeQuotaPolicy } from '../services/account-actions.js';
import { quotaSnapshot } from '../services/quota-observation.js';
import { ProviderAccountsService } from '../services/provider-accounts.js';
import { AccountSwitchService } from '../services/account-switch.js';
import { agentPaceSummary, readEnginePace } from '../services/quota-pace/cache.js';
import { WatchdogsService } from '../services/watchdogs.js';
import { parseEngine, type Engine } from '../util/engine.js';

export async function registerQuotaRoutes(app: FastifyInstance, ctx: RouteContext) {
  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  const resolve = async (params: unknown) => {
    const p = z.object({ engine: z.string().optional(), id: z.coerce.number().int().positive().optional() }).parse(params);
    if (p.id) { const account = await accounts.get(p.id); return { engine: account.engine as Engine, id: account.id }; }
    return { engine: parseEngine(p.engine), id: undefined };
  };
  const getPolicy = async (req: FastifyRequest) => {
    const { engine, id } = await resolve(req.params);
    return readQuotaPolicyView(ctx, { engine, id });
  };
  const putPolicy = async (req: FastifyRequest) => {
    const target = await resolve(req.params);
    const input = quotaPolicyInputSchema.parse(req.body);
    return writeQuotaPolicy(ctx, target, input);
  };
  app.get('/admin/quota-policy/:engine', { preHandler: app.requireAdmin }, getPolicy);
  app.put('/admin/quota-policy/:engine', { preHandler: app.requireAdmin }, putPolicy);
  app.get('/admin/accounts/:id/quota-policy', { preHandler: app.requireAdmin }, getPolicy);
  app.put('/admin/accounts/:id/quota-policy', { preHandler: app.requireAdmin }, putPolicy);
  app.post('/host/agent-sessions/:id/agent-messaging/quota/get', async req => {
    z.object({}).strict().parse(req.body);
    const id = z.object({ id: z.guid() }).parse(req.params).id;
    const token = z.string().min(1).parse(req.headers['x-agent-bridge-token']);
    const session = await new WatchdogsService(ctx.db, ctx.keyring).bridge(id, token);
    if (!session.providerAccountId) return { status: 'unavailable', reason: 'account_binding_unknown', short: null, long: null };
    if (session.engine === 'codex') {
      await new ChatGptUsageService(ctx.db, app.log, { env: ctx.env, keyring: ctx.keyring, accountId: session.providerAccountId }).fetchLatest(false).catch(() => undefined);
    } else if (session.engine === 'kimi') {
      await new KimiUsageService({ db: ctx.db, authOwner: createKimiAuthOwner({ db: ctx.db, keyring: ctx.keyring, runner: createRunnerClient({ env: ctx.env }) }) }).refreshAccount(session.providerAccountId).catch(() => undefined);
    } else if (session.engine === 'grok') {
      await new GrokUsageService({ db: ctx.db, authOwner: createGrokAuthOwner({ db: ctx.db, keyring: ctx.keyring, runner: createRunnerClient({ env: ctx.env }) }) }).refreshAccount(session.providerAccountId).catch(() => undefined);
    }
    const snapshot = await quotaSnapshot(ctx.db, session.providerAccountId, session.engine as Engine);
    if (!snapshot) return { status: 'unavailable', reason: 'account_unavailable', short: null, long: null };
    // Advisory pool pace, from the cache only; present even for a single account.
    const cached = readEnginePace(session.engine as Engine);
    const pace = cached ? { pace: agentPaceSummary(cached) } : {};
    // In a pool the bound account's quota is not the agent's limit.
    try {
      const switches = new AccountSwitchService(ctx.db, ctx.keyring);
      // A session whose scope runs Claude Mythos is advised CVP-verified targets only.
      const mythos = await switches.leaseRequiresMythos(session.hostId, session.engine as Engine, session.providerSessionId);
      const view = await switches.poolView(session.engine as Engine, session.providerAccountId, undefined, null, undefined, null, mythos);
      if (view.accounts.length > 1)
        return {
          ...snapshot,
          ...pace,
          pool: {
            recommendation: view.recommendation,
            policy: { mode: view.policy.mode, strategy: view.policy.strategy },
            accounts: view.accounts.map((a) => ({ id: a.id, label: a.label, state: a.state, verified: a.verified, short_used_percent: a.short_used_percent, weekly_used_percent: a.weekly_used_percent, score: a.score })),
          },
        };
    } catch {
      // Pool details are advisory.
    }
    return { ...snapshot, ...pace };
  });
}
