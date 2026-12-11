import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../index.js';
import { AccountSwitchService } from '../../services/account-switch.js';
import { accountProverFor } from '../../services/account-live-proof.js';
import {
  accountIdOf,
  accountQuotaPolicyInputSchema,
  createAccountVerifier,
  drainStartSchema,
  readAccountQuotaPolicy,
  startDrain,
  stopAccountDrain,
  updateAccount,
  verifyAccount,
  writeQuotaPolicy,
} from '../../services/account-actions.js';
import { ProviderAccountsService } from '../../services/provider-accounts.js';
import type { Engine } from '../../util/engine.js';
import { ValidationError } from '../../http/errors.js';

/** The companion's body for a state or reserve change: no label, no removing (console-only). */
const updateInput = z
  .object({
    state: z.enum(['enabled', 'paused']).optional(),
    reserve_percent: z.number().int().min(0).max(50).optional(),
  })
  .strict();
const drainInput = z.object({ target_percent: z.number().int().optional(), overdrive: z.boolean().optional() }).strict();
const emptyInput = z.object({}).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new ValidationError(result.error.issues[0]?.message ?? 'Invalid account input');
  return result.data;
}

type Principal = { user: { email?: string | null; name: string }; device: { id: number | string } };

/**
 * Account controls for the Android companion (docs/interface-api.md →
 * Companion account actions): the console's start/change/stop drain, pause and
 * resume, reserve, verify and per-account quota policy, with the same
 * answers. Every route needs `auth.read_metadata` and `auth.manage`; the audit
 * actor is `<email> via app device #<id>`. Rename, remove, sign-in, pool policy,
 * scope switch and fleet limit stay console-only.
 */
export function registerCompanionAccountActions(
  app: FastifyInstance,
  ctx: RouteContext,
  deps: { auth(req: FastifyRequest, capability: 'auth.read_metadata' | 'auth.manage'): Promise<Principal> },
) {
  const switches = new AccountSwitchService(ctx.db, ctx.keyring, { prover: accountProverFor(ctx) });
  const verifier = createAccountVerifier(ctx);
  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  const authorize = async (req: FastifyRequest) => {
    await deps.auth(req, 'auth.read_metadata');
    const { user, device } = await deps.auth(req, 'auth.manage');
    return { id: accountIdOf((req.params as { id: string }).id), actor: `${user.email || user.name} via app device #${device.id}`, run: { ctx, switches, log: req.log } };
  };

  app.patch('/companion/v1/accounts/:id', async (req) => {
    const { id, actor, run } = await authorize(req);
    return updateAccount(run, id, parse(updateInput, req.body), actor);
  });
  app.post('/companion/v1/accounts/:id/drain', async (req) => {
    const { id, actor, run } = await authorize(req);
    return startDrain(run, id, parse(drainInput, req.body) as z.infer<typeof drainStartSchema>, actor);
  });
  app.delete('/companion/v1/accounts/:id/drain', async (req) => {
    const { id, actor, run } = await authorize(req);
    return stopAccountDrain(run, id, actor);
  });
  app.post('/companion/v1/accounts/:id/verify', async (req) => {
    const { id, actor } = await authorize(req);
    parse(emptyInput, req.body);
    return verifyAccount(ctx, verifier, id, actor);
  });
  app.get('/companion/v1/accounts/:id/quota-policy', async (req) => {
    const { id } = await authorize(req);
    return readAccountQuotaPolicy(ctx, id);
  });
  app.put('/companion/v1/accounts/:id/quota-policy', async (req) => {
    const { id, actor } = await authorize(req);
    const input = parse(accountQuotaPolicyInputSchema, req.body);
    const account = await accounts.get(id);
    await writeQuotaPolicy(ctx, { engine: account.engine as Engine, id: account.id }, input, actor);
    return readAccountQuotaPolicy(ctx, id);
  });
}
