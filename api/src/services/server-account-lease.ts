/**
 * One account choice for every piece of server-side runner work: the emulated
 * gateways, the server's Claude judges, Chatty and AI assist. Each run takes a
 * host-0 lease from the engine's account pool, so it follows the same rules as
 * a host launch (policy, ceiling, quota reserve, exhaustion, balancing) instead
 * of always spending the engine's canonical head.
 *
 * Host-0 connection leases are never reaped (they end with their task), so the
 * caller must call `release()` on every path once the run is over.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { ApiError, ServiceUnavailableError } from '../http/errors.js';
import type { Engine } from '../util/engine.js';
import { assertQuotaReserve, readAccountReserve } from './account-reserve.js';
import { inspectCredential } from './auth-generation.js';
import type { ProviderAccountsService } from './provider-accounts.js';
import { accountQuotaLimit, readQuotaLimits, type QuotaLimits } from './quota-limits.js';
import { readQuotaPolicy } from './quota-policy.js';
import type { CanonicalPayloadRow, RunnerValidationService } from './runner-validation.js';
import { MYTHOS_UNAVAILABLE, modelEntitlement } from './model-entitlements.js';

/** The engine's renewal owner (Grok, Kimi): the single server-side refresher. */
export interface RenewalOwner {
  ensureFresh(input: { accountId?: number; minValiditySeconds?: number }): Promise<{
    row: CanonicalPayloadRow;
    auth: Record<string, unknown>;
    expires_at: string;
  }>;
}

export interface ServerAccountDeps {
  db: Database;
  accounts: ProviderAccountsService;
  validation: RunnerValidationService;
  /** Grok and Kimi only: without one those engines have no usable credential. */
  owner?: RenewalOwner;
}

export interface ServerAccountOptions {
  /** Grok/Kimi: remaining access lifetime the run needs (`ensureFresh`). */
  minValiditySeconds?: number;
  /**
   * Kimi: hand the runner the access expiry as epoch seconds. The runner checks
   * the remaining lifetime before it writes its `expires_at = 0` projection.
   */
  kimiExpiresAt?: boolean;
  /** Heartbeat interval for SQL (timed) leases; default 30 s. */
  heartbeatMs?: number;
  /**
   * The model the run uses. A model that needs an entitlement on this engine
   * (Claude Mythos) leases only an account that has it (`accountHasMythos`);
   * with none usable the run is refused like an empty pool (503 `account_unavailable`).
   */
  model?: string | null;
  /** Taken when it can serve; Iris Chat asks for the account whose prompt cache is warm. */
  prefer?: number;
  /** Accounts that already refused this run. */
  exclude?: readonly number[];
}

export interface ServerAccountLease {
  /** The leased account; null on the legacy canonical-head path. */
  accountId: number | null;
  row: CanonicalPayloadRow;
  auth: Record<string, unknown>;
  /** Gives the lease back. Idempotent, never throws. */
  release(): Promise<void>;
}

/** Upper bound on accounts tried for one run (each failed pick is excluded). */
const MAX_PICKS = 16;

/**
 * Lease an account for one server-side run and load its credential.
 *
 * An account that cannot serve right now (no credential, expired access, a
 * Grok/Kimi login to renew, its quota reserve or the `quota_hard_fail` limit)
 * is skipped: the lease is released, the account excluded and the pool asked
 * again. When no account is left, the last refusal is thrown (429
 * `quota_reserve`, 503 `quota_exhausted`), else 503 `account_unavailable`.
 *
 * An engine without any leasable account keeps the old behaviour: the
 * canonical head, refused at its limit and its quota reserve. Returns null when
 * that head has no usable credential either.
 */
export async function acquireServerAccount(
  deps: ServerAccountDeps,
  engine: Engine,
  options: ServerAccountOptions = {},
): Promise<ServerAccountLease | null> {
  const { db, accounts } = deps;
  const mythos = modelEntitlement(engine, options.model) === 'mythos';
  if ((await accounts.countLeasable(engine)) === 0) {
    // No pool: only a head whose account may serve the model.
    if (mythos) throw mythosAccountUnavailable();
    return canonicalHead(deps, engine, options);
  }

  const limits = await readQuotaLimits(db);
  const exclude: number[] = [...(options.exclude ?? [])];
  let refusal: unknown = null;

  for (let pick = 0; pick < MAX_PICKS; pick++) {
    const leaseId = randomUUID();
    let lease: Awaited<ReturnType<ProviderAccountsService['acquire']>>;
    try {
      lease = await accounts.acquire(0, engine, leaseId, leaseId, limits.limitPercent, undefined, 'connection', {
        ...(exclude.length ? { exclude } : {}),
        ...(options.prefer !== undefined && !exclude.includes(options.prefer) ? { prefer: options.prefer } : {}),
        ...(mythos ? { model: options.model } : {}),
      });
    } catch (error) {
      // No account that may serve Mythos (left): the pool's own "none available".
      const none = error instanceof ApiError && (error.code === 'account_unavailable' || error.code === MYTHOS_UNAVAILABLE);
      // Nothing left to pick: the reason the earlier picks were refused says more than "none available".
      if (refusal && none) throw refusal;
      if (error instanceof ApiError && error.code === MYTHOS_UNAVAILABLE) throw mythosAccountUnavailable();
      throw error;
    }
    const accountId = lease.account.id;
    const release = releaseOnce(accounts, engine, leaseId);
    try {
      // The reserve first: its refusal says when the account is free again.
      await assertQuotaReserve(db, engine, accountId);
      if (await accountOverHardLimit(db, accounts, engine, accountId, limits)) throw quotaExhaustedError();
      const loaded = await loadCredential(deps, engine, accountId, options);
      if (!loaded) throw new ServiceUnavailableError('Selected account has no usable credentials', 'account_unavailable');
      return { accountId, row: loaded.row, auth: loaded.auth, release: release.run };
    } catch (error) {
      await release.run();
      if (!skippable(error)) throw error;
      refusal = error;
      exclude.push(accountId);
    }
  }
  throw refusal ?? new ServiceUnavailableError('No provider account available', 'account_unavailable');
}

const quotaExhaustedError = () => new ServiceUnavailableError('Selected account quota is exhausted', 'quota_exhausted');
const mythosAccountUnavailable = () =>
  new ServiceUnavailableError('No enabled CVP-verified Claude account is available for Claude Mythos', 'account_unavailable');

/** A refusal that concerns this account only, so another account may still serve. */
function skippable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return (
    error.code === 'quota_reserve' ||
    error.code === 'quota_exhausted' ||
    error.code === 'account_unavailable' ||
    error.code === 'credential_expired' ||
    error.code === 'grok_login_required' ||
    error.code === 'kimi_login_required'
  );
}

async function loadCredential(
  deps: ServerAccountDeps,
  engine: Engine,
  accountId: number | undefined,
  options: ServerAccountOptions,
): Promise<{ row: CanonicalPayloadRow; auth: Record<string, unknown> } | null> {
  if (engine === 'grok' || engine === 'kimi') {
    if (!deps.owner) return null;
    const fresh = await deps.owner.ensureFresh({
      ...(accountId === undefined ? {} : { accountId }),
      ...(options.minValiditySeconds === undefined ? {} : { minValiditySeconds: options.minValiditySeconds }),
    });
    if (engine !== 'kimi' || !options.kimiExpiresAt) return { row: fresh.row, auth: fresh.auth };
    const credential = fresh.auth.kimi_code as Record<string, unknown>;
    return {
      row: fresh.row,
      auth: { ...fresh.auth, kimi_code: { ...credential, expires_at: Date.parse(fresh.expires_at) / 1000 } },
    };
  }
  const row = await deps.validation.resolveCanonicalPayload(engine, accountId);
  const auth = row ? deps.validation.canonicalAuthFromPayload(row) : null;
  if (!row || !auth) return null;
  // The server never refreshes a Codex/Claude login; an expired one fails in the runner.
  if (accessExpired(auth, engine)) throw new ServiceUnavailableError('Selected account access has expired', 'credential_expired');
  return { row, auth };
}

/** Legacy installs without an account pool: the engine's canonical head, as before. */
async function canonicalHead(
  deps: ServerAccountDeps,
  engine: Engine,
  options: ServerAccountOptions,
): Promise<ServerAccountLease | null> {
  const loaded = await loadCredential(deps, engine, undefined, options).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === 'credential_expired') return null;
    throw error;
  });
  if (!loaded) return null;
  const { accountId } = loaded.row;
  await assertQuotaReserve(deps.db, engine, accountId);
  if (accountId && (await accountOverHardLimit(deps.db, deps.accounts, engine, accountId, await readQuotaLimits(deps.db)))) throw quotaExhaustedError();
  return { accountId: accountId ?? null, row: loaded.row, auth: loaded.auth, release: async () => {} };
}

function releaseOnce(accounts: ProviderAccountsService, engine: Engine, leaseId: string) {
  let done: Promise<void> | null = null;
  return {
    run(): Promise<void> {
      done ??= (async () => {
        await accounts.release(0, engine, leaseId).catch(() => {});
      })();
      return done;
    },
  };
}

export function accessExpired(auth: Record<string, unknown>, engine: Engine, at = Date.now()): boolean {
  const expiry = inspectCredential(auth, engine)?.accessExpiresAt;
  return !!expiry && Date.parse(expiry) <= at;
}

/** Whether the limits refuse a server-side run on this account, by the rule `/auth` gives a host. */
export async function accountOverHardLimit(db: Database, accounts: Pick<ProviderAccountsService, 'usage'>, engine: Engine, accountId: number, limits: QuotaLimits): Promise<boolean> {
  if (!limits.hardFail || (await readQuotaPolicy(db, engine, accountId)).effective.unlimited) return false;
  const limit = accountQuotaLimit(limits.limitPercent, await readAccountReserve(db, accountId));
  return quotaExhausted(await accounts.usage(accountId, engine), limit);
}

export function quotaExhausted(usage: unknown, threshold: number, at = Date.now()): boolean {
  const data = usage as Record<string, unknown>;
  return [
    ['short_used_percent', 'short_resets_at'],
    ['weekly_used_percent', 'weekly_resets_at'],
  ].some(
    ([p, r]) =>
      typeof data[p!] === 'number' &&
      Number(data[p!]) >= threshold &&
      (!data[r!] || Date.parse(String(data[r!])) > at),
  );
}
