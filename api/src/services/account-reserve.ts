/**
 * The per-account quota reserve (`provider_accounts.reserve_percent`, 0-50):
 * points of a subscription the fleet leaves for the operator's own use, since
 * Claude and ChatGPT share one quota between the web chat and coding. The
 * reserve is added to the account's pool score (`reservedScore` in
 * account-selection.ts), so every ceiling comparison stops that much earlier.
 *
 * This module holds the refusal for server-side work: the emulated gateway
 * backends and the server's own runner work lease an account from the pool
 * (`server-account-lease.ts`), which skips one at its reserve and answers this
 * refusal only when every account is there. An engine without a pool still
 * serves its canonical head, refused here at the head's reserve.
 */
import { eq } from 'drizzle-orm';
import type { PersistenceTransaction } from '../control-plane/persistence.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { Database } from '../db/client.js';
import { providerAccounts } from '../db/schema.js';
import { ApiError } from '../http/errors.js';
import type { Engine } from '../util/engine.js';
import { accountCeiling } from './account-policy.js';
import { readEffectiveReserve } from './account-drain/store.js';
import { poolQuotaState } from './quota-pool.js';

/** Why new work on an account would spend the operator's reserve. */
export interface QuotaReserveRefusal {
  account_id: number;
  label: string;
  reserve_percent: number;
  /** The raw pool score (what is used). */
  used: number | null;
  /** The account's ceiling (`accountCeiling`); the fleet stops at `ceiling - reserve_percent`. */
  ceiling: number;
  /** When the window that holds it at its ceiling resets (null: unknown). */
  available_at: string | null;
}

/** The account's reserve that counts now: 0 while an overdrive drain suspends it, or when the account is unknown or the store cannot be read. */
export async function readAccountReserve(db: PersistenceTransaction, accountId: number): Promise<number> {
  const owner = ownerRuntimeFor(db);
  if (owner) return readEffectiveReserve(db as Database, accountId, owner.state.snapshot().accounts.get(accountId)?.reservePercent);
  if (typeof (db as { select?: unknown }).select !== 'function') return 0;
  const [row] = await db.select({ reserve: providerAccounts.reservePercent }).from(providerAccounts).where(eq(providerAccounts.id, accountId));
  return readEffectiveReserve(db as Database, accountId, row?.reserve);
}

/**
 * The refusal for new server-side work on an account at its reserve: the
 * account keeps a reserve and its score with the reserve added is at or above
 * its ceiling. Null when it may serve, and always without a reserve (a reserve
 * of 0 changes nothing).
 */
export async function quotaReserveRefusal(db: PersistenceTransaction, engine: Engine, accountId: number, now = Date.now()): Promise<QuotaReserveRefusal | null> {
  if (!(await readAccountReserve(db, accountId))) return null;
  const state = await poolQuotaState(db, engine, now);
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account || !account.reserve_percent) return null;
  const ceiling = accountCeiling(state.policy, account.id, state.ceiling);
  if ((account.score ?? 0) < ceiling) return null;
  return {
    account_id: account.id,
    label: account.label,
    reserve_percent: account.reserve_percent,
    used: account.used,
    ceiling,
    available_at: account.available_at === null ? null : new Date(account.available_at).toISOString(),
  };
}

/** The 429 the gateway and runner work answer with (`quota_reserve`); the envelope gives it each surface's shape. */
export function quotaReserveError(refusal: QuotaReserveRefusal, now = Date.now()): ApiError {
  const used = refusal.used === null ? 'no reading' : `${Math.round(refusal.used)}%`;
  const retry = refusal.available_at ? Math.max(1, Math.ceil((Date.parse(refusal.available_at) - now) / 1000)) : null;
  return new ApiError(
    `Account ${refusal.label} is at ${used}, its fleet limit of ${Math.max(0, refusal.ceiling - refusal.reserve_percent)}% (${refusal.reserve_percent}% reserved for the operator). Try again after its usage resets.`,
    {
      status: 429,
      code: 'quota_reserve',
      type: 'rate_limit_error',
      extra: { account_id: refusal.account_id, reserve_percent: refusal.reserve_percent, ...(refusal.available_at ? { resets_at: refusal.available_at } : {}) },
      ...(retry ? { headers: { 'retry-after': String(retry) } } : {}),
    },
  );
}

/** Throws `quotaReserveError` when new work on the account would spend its reserve. */
export async function assertQuotaReserve(db: PersistenceTransaction, engine: Engine, accountId: number | null | undefined, now = Date.now()): Promise<void> {
  if (!accountId) return;
  const refusal = await quotaReserveRefusal(db, engine, accountId, now);
  if (refusal) throw quotaReserveError(refusal, now);
}
