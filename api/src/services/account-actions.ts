import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { RouteContext } from '../routes/index.js';
import { NotFoundError, ValidationError } from '../http/errors.js';
import { versions, quotaEmulationStates } from '../db/schema.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageDelete } from '../control-plane/state/rows.js';
import { persistAuditLog } from './audit-log.js';
import { wsPublisher } from '../ws/publisher.js';
import { readQuotaLimits } from './quota-limits.js';
import { ProviderAccountsService } from './provider-accounts.js';
import { AccountSwitchService } from './account-switch.js';
import { createRunnerValidationService } from './runner-validation.js';
import { createPooledAuthStoreService } from './pooled-auth-store.js';
import { createRunnerClient } from './runner-client.js';
import { afterClaudeModelAccess, refreshAccountUsageNow, type AccountUsageRefresh } from './account-usage-refresh.js';
import { readClaudeModelAccess } from './claude-model-access.js';
import { accountProverFor } from './account-live-proof.js';
import { RESERVE_MAX_PERCENT } from './account-selection.js';
import { forgetEnginePace } from './quota-pace/cache.js';
import { accountCeiling, policyCeiling, readAccountPolicy } from './account-policy.js';
import { drainViews, readStoredDrains, startAccountDrain, stopDrain } from './account-drain.js';
import { quotaPolicySchema, quotaPolicyKey, readQuotaPolicy } from './quota-policy.js';
import { readEmulation, emulationSettingsSchema, emulationKey, parseEmulation } from './quota-emulation.js';
import { ENGINE_CLAUDE, isEngine, type Engine } from '../util/engine.js';

/**
 * The account actions the console (`/admin/accounts/*`) and the Android
 * companion (`/companion/v1/accounts/*`) share. Each takes the acting
 * operator's audit string explicitly: the console passes the admin's e-mail,
 * the companion `<email> via app device #<id>`.
 */

export const accountIdOf = (value: unknown) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new ValidationError('Invalid account ID');
  return id;
};

export const accountUpdateSchema = z
  .object({
    label: z.string().trim().min(1).max(191).optional(),
    state: z.enum(['enabled', 'paused']).optional(),
    // Quota reserve: points of the subscription the fleet leaves for the operator (0-50).
    reserve_percent: z.number().int().min(0).max(RESERVE_MAX_PERCENT).optional(),
    // Claude only: the account's organization is verified in Anthropic's
    // Cyber Verification Program and may serve Mythos (model-entitlements.ts).
    // The operator's fallback: while Anthropic's model list decided for the
    // current head (claude-model-access.ts), a contrary value is 409 cvp_detected.
    cvp_verified: z.boolean().optional(),
  })
  .strict();

export const drainStartSchema = z
  .object({
    target_percent: z.number().int().optional(),
    // Overdrive: the drain may run into the account's quota reserve. Absent on a change: kept.
    overdrive: z.boolean().optional(),
    // Accepted from older consoles and ignored: every drain pulls (2026-11-30).
    pull: z.boolean().optional(),
  })
  .strict();

type Logger = { info(obj: object, msg: string): void; warn(obj: object, msg?: string): void };
export interface AccountActionDeps {
  ctx: RouteContext;
  switches: AccountSwitchService;
  log: Logger;
}

export async function updateAccount(
  { ctx, switches, log }: AccountActionDeps,
  id: number,
  changes: z.infer<typeof accountUpdateSchema>,
  actor: string | null,
) {
  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  const result = await accounts.update(id, changes, actor);
  if (result.state_changed) {
    log.info({ account_id: id, engine: result.engine, from: result.from, to: result.to }, 'provider account state changed');
    // A paused account cannot carry on: the policy moves its running scopes
    // to a proven account now (an `unusable` move, any policy mode). A
    // resumed one may take scopes back under the automatic policy.
    await switches.evaluate(result.engine).catch((err) => log.warn({ err }, 'account policy evaluation failed'));
  } else if (result.reserve_changed || result.cvp_changed) {
    // A raised reserve may put the account at its ceiling: the policy moves
    // its running scopes now; a lowered one may take scopes back. A changed
    // CVP flag changes where Mythos scopes may go (the Claude target rule).
    await switches.evaluate(result.engine).catch((err) => log.warn({ err }, 'account policy evaluation failed'));
  }
  // The pace counts each account up to its own target (ceiling minus reserve): recompute it.
  if (result.reserve_changed) forgetEnginePace(result.engine);
  return {
    status: 'ok',
    state: result.to,
    state_changed: result.state_changed,
    reserve_percent: result.reserve_percent,
    reserve_changed: result.reserve_changed,
    cvp_verified: result.cvp_verified,
    cvp_changed: result.cvp_changed,
  };
}

async function listedEngine({ ctx }: AccountActionDeps, id: number) {
  const account = await new ProviderAccountsService(ctx.db, ctx.keyring).get(id);
  if (!isEngine(account.engine)) throw new NotFoundError('Account not found');
  return account.engine as Engine;
}

async function drainAnswer({ ctx, switches }: AccountActionDeps, engine: Engine, id: number) {
  const policy = await readAccountPolicy(ctx.db, engine);
  const limit = (await readQuotaLimits(ctx.db)).limitPercent;
  const pool = await switches.pool(engine);
  const views = drainViews(await readStoredDrains(ctx.db, engine), (a) => pool.find((p) => p.id === a), (a) => accountCeiling(policy, a, policyCeiling(policy, limit)), Date.now(), await switches.mythosHeld(engine, pool));
  return { account_id: id, drain: views.get(id) ?? null };
}

export async function startDrain(deps: AccountActionDeps, id: number, input: z.infer<typeof drainStartSchema>, actor: string | null) {
  const { ctx, switches, log } = deps;
  const engine = await listedEngine(deps, id);
  // Ready first, then judged: the operator needs this account, so nothing unknown refuses it.
  const running = (await readStoredDrains(ctx.db, engine)).some((d) => d.account_id === id && d.state === 'active');
  const live = running ? null : await switches.makeReady(engine, id, actor);
  const pool = await switches.pool(engine);
  const { superseded } = await startAccountDrain(ctx.db, {
    engine,
    accountId: id,
    account: pool.find((a) => a.id === id),
    policy: await readAccountPolicy(ctx.db, engine),
    limitPercent: (await readQuotaLimits(ctx.db)).limitPercent,
    target_percent: input.target_percent,
    overdrive: input.overdrive,
    actor,
    prove: async () => live ?? { ok: false, code: 'unavailable' },
  });
  // Launch steering holds at once; running scopes move on this pass.
  void switches.evaluate(engine).catch((err) => log.warn({ err }, 'account policy evaluation failed'));
  // One active drain per engine: the drain this one ended, if any.
  const answer = await drainAnswer(deps, engine, id);
  return superseded.length ? { ...answer, superseded: superseded.map((d) => ({ account_id: d.account_id, account_label: pool.find((a) => a.id === d.account_id)?.label ?? null })) } : answer;
}

export async function stopAccountDrain(deps: AccountActionDeps, id: number, actor: string | null) {
  const { ctx, switches, log } = deps;
  const engine = await listedEngine(deps, id);
  await stopDrain(ctx.db, id, actor);
  void switches.evaluate(engine).catch((err) => log.warn({ err }, 'account policy evaluation failed'));
  return drainAnswer(deps, engine, id);
}

/** A Verify may refresh and probe; it gets more time than a switch's synchronous proof. */
const VERIFY_TIMEOUT_MS = 25_000;
const NO_USAGE_READ = new Set(['rejected', 'login_required', 'no_credentials', 'account_unusable']);

/**
 * Verify is a real live check (docs/interface-api.md → Account switch
 * safety, decision 3): an enabled account is proven through the live-proof
 * service, which may spend a Claude/Codex refresh token when that is
 * spend-safe (nobody holds the account). The answer says what happened
 * (`live_check`); `verification_state` is the head's verdict afterwards.
 * A paused account, or a quarantined candidate awaiting its verdict, is
 * checked by the runner probe as before (no spend).
 * After the check an enabled account's quota is read at once (`usage`,
 * 2026-12-10), unless the check showed the login cannot work; a usage
 * failure never changes the verify answer.
 */
export interface AccountVerifier {
  accounts: ProviderAccountsService;
  validation: ReturnType<typeof createRunnerValidationService>;
  store: ReturnType<typeof createPooledAuthStoreService>;
  prover: ReturnType<typeof accountProverFor>;
}

/**
 * One model-list read now for a Verify (claude-model-access.ts); a decisive answer sets the CVP
 * flag. Never throws: a failure is the answer's `unavailable`, and never changes the verify answer.
 */
async function checkModelAccessNow(ctx: RouteContext, accountId: number): Promise<{ outcome: string; served: boolean | null }> {
  try {
    const result = await readClaudeModelAccess({ db: ctx.db, keyring: ctx.keyring }, accountId, { force: true });
    await afterClaudeModelAccess(ctx.db, ctx.keyring, accountId, result);
    return { outcome: result.outcome, served: result.served ?? null };
  } catch {
    return { outcome: 'unavailable', served: null };
  }
}

export function createAccountVerifier(ctx: RouteContext): AccountVerifier {
  const validation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  return {
    accounts: new ProviderAccountsService(ctx.db, ctx.keyring),
    validation,
    store: createPooledAuthStoreService({ db: ctx.db, keyring: ctx.keyring, runnerValidation: validation, runner: createRunnerClient({ env: ctx.env }) }),
    prover: accountProverFor(ctx),
  };
}

export async function verifyAccount(ctx: RouteContext, { accounts, validation, store, prover }: AccountVerifier, id: number, actor: string | null) {
  const account = await accounts.get(id);
  const engine = account.engine as Engine;
  const quarantined = (await validation.resolvePendingQuarantine?.(engine, account.id)) ?? null;
  if (account.state === 'enabled' && !quarantined) {
    const live = await prover(engine, account.id, { allowSpend: true, reason: 'admin_verify', actor, trigger: 'admin', timeoutMs: VERIFY_TIMEOUT_MS });
    const usage: AccountUsageRefresh = NO_USAGE_READ.has(live.code)
      ? { outcome: 'skipped', reason: 'login_not_usable' }
      : await refreshAccountUsageNow(ctx, engine, account.id);
    // Claude: Verify also re-reads Anthropic's model list now (automatic CVP detection, claude-model-access.ts).
    const modelAccess = engine === ENGINE_CLAUDE && !NO_USAGE_READ.has(live.code) ? await checkModelAccessNow(ctx, account.id) : undefined;
    const head = await validation.resolveCanonicalPayload(engine, account.id);
    wsPublisher.publish('accounts.updated', { account_id: account.id });
    return {
      account_id: account.id,
      verification_state: head?.verificationState ?? 'pending',
      reason: live.reason ?? head?.verificationReason ?? null,
      probe: live.code !== 'unverifiable' && live.code !== 'no_credentials' && live.code !== 'account_unusable',
      live_check: { ok: live.ok, code: live.code, reason: live.reason ?? null },
      usage,
      ...(modelAccess ? { model_access: modelAccess } : {}),
    };
  }
  const row = quarantined ?? (await validation.resolveCanonicalPayload(engine, account.id));
  const decoded = validation.validateCanonicalPayload(row);
  if (!row || !decoded) throw new ValidationError('Account has no usable credential payload');
  const result = await store.ensureServedVerification({
    accountId: account.id,
    engine,
    hostId: null,
    row,
    auth: decoded.auth,
    digest: decoded.digest,
    lastRefresh: decoded.last_refresh,
    ttlSeconds: 0,
    forceLive: true,
  });
  wsPublisher.publish('accounts.updated', { account_id: account.id });
  return {
    account_id: account.id,
    verification_state: result.state,
    reason: result.reason,
    probe: result.probe,
    live_check: {
      ok: result.state === 'verified' && !!result.probe,
      // A paused account's login is checked all the same (it is not a move target, so this is no proof for one).
      code: result.state === 'failed' && result.probe ? 'rejected' : result.probe && result.state === 'verified' ? 'proven' : 'unavailable',
      reason: result.reason ?? null,
    },
    // Paused or awaiting its verdict: the quota pollers skip it, so Verify does too.
    usage: { outcome: 'skipped', reason: 'not_enabled' } satisfies AccountUsageRefresh,
  };
}

export const quotaPolicyInputSchema = z.object({ policy: quotaPolicySchema.nullable(), emulation: emulationSettingsSchema.optional() }).strict();
export const accountQuotaPolicyInputSchema = z.object({ policy: quotaPolicySchema.nullable() }).strict();
type QuotaTarget = { engine: Engine; id?: number | undefined };

/** A quota policy as the console and the companion read it; an account target has `emulation` too (the console's shape). */
export async function readQuotaPolicyView(ctx: RouteContext, { engine, id }: QuotaTarget) {
  return { ...await readQuotaPolicy(ctx.db, engine, id), emulation: await readEmulation(ctx.db, engine) };
}

/** The account's override and effective policy, no emulation (the companion's shape). */
export async function readAccountQuotaPolicy(ctx: RouteContext, accountId: number) {
  const account = await new ProviderAccountsService(ctx.db, ctx.keyring).get(accountId);
  return readQuotaPolicy(ctx.db, account.engine as Engine, account.id);
}

export async function writeQuotaPolicy(ctx: RouteContext, { engine, id }: QuotaTarget, input: z.infer<typeof quotaPolicyInputSchema>, actor?: string | null) {
  if (id && input.emulation) throw new ValidationError('Emulation is configured per engine');
  const key = quotaPolicyKey(engine, id);
  const owner=ownerRuntimeFor(ctx.db);
  await mutateOwnerState(owner,{kind:'quota.policy.update',payload:{engine,accountId:id??null,policy:input.policy,emulation:input.emulation??null},prepare(command){
    if(id&&command.snapshot.table('providerAccounts').get(id)?.engine!==engine)throw new Error('Quota account changed');
    const now=new Date().toISOString();
    if(input.policy===null)stageDelete(command,'versions',key);
    else{const row={name:key,version:JSON.stringify(input.policy),updatedAt:now};command.draft.upsert('versions',row);command.write(tx=>tx.insert(versions).values(row).onDuplicateKeyUpdate({set:{version:row.version,updatedAt:now}}));}
    if (input.policy?.unlimited) {
      for (const state of command.snapshot.table('quotaEmulationStates').all().filter(r => r.engine === engine && (!id || r.accountId === id))) command.draft.remove('quotaEmulationStates', state.accountId);
      command.write(tx => tx.delete(quotaEmulationStates).where(id ? eq(quotaEmulationStates.accountId, id) : eq(quotaEmulationStates.engine, engine)));
    }
    if (input.emulation) {
      const before = parseEmulation(command.snapshot.setting(emulationKey(engine)));
      const row = { name: emulationKey(engine), version: JSON.stringify(input.emulation), updatedAt: now };
      command.draft.upsert('versions', row);
      command.write(tx => tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: row }));
      if (before.enabled !== input.emulation.enabled) {
        for (const state of command.snapshot.table('quotaEmulationStates').all().filter(r => r.engine === engine)) command.draft.remove('quotaEmulationStates', state.accountId);
        command.write(tx => tx.delete(quotaEmulationStates).where(eq(quotaEmulationStates.engine, engine)));
      }
    }
    command.write(tx=>persistAuditLog(tx, {action:'quota.policy.updated',details:JSON.stringify({engine,account_id:id??null,...input,...(actor?{actor}:{})}),createdAt:now}));return null;
  }});
  wsPublisher.publish('quota.policy.updated',{engine,account_id:id??null});
  return { ...await readQuotaPolicy(ctx.db,engine,id), emulation: await readEmulation(ctx.db,engine) };
}
