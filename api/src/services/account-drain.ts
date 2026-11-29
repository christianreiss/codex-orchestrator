import type { Database } from '../db/client.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import type { Engine } from '../util/engine.js';
import { wsPublisher } from '../ws/publisher.js';
import { quotaWindowScore, weeklyDeadline } from './account-selection.js';
import { fullDrainAllowed, policyCeiling, readLiveSwitch, type AccountPolicy } from './account-policy.js';
import { readQuotaExhaustion } from './quota-exhaustion.js';
import {
  DRAIN_ENDED_KEEP_MS,
  readStoredDrain,
  readStoredDrains,
  writeDrain,
  type DrainEndReason,
  type StoredDrain,
} from './account-drain/store.js';

export { accountDrainKey, readStoredDrain, readStoredDrains, type StoredDrain } from './account-drain/store.js';

/**
 * The lifecycle of an account drain: start, stop, and `settle`, which latches
 * what the live readings already decided (services/account-policy.ts reads
 * the drain from the readings, so selection is right before the latch).
 * - active → returning: `target_reached` (weekly reading at the target) or
 *   `provider_limit` (the provider refused a turn and the limit is not the
 *   5-hour window). Returning scopes move back to the pool at once.
 * - active|returning → ended: `window_reset` (a later weekly reset than at
 *   the start, or `until` passed), `account_unusable` (paused, removed,
 *   unverified, unlimited) and `stopped` (the operator). No forced move.
 * An ended drain stays on record for DRAIN_ENDED_KEEP_MS, then settle removes it.
 */

/** The fields of a pool account a drain reads (`PoolAccount` in services/account-switch.ts). */
export interface DrainAccount {
  id: number;
  state: string;
  verified: boolean;
  unlimited: boolean;
  score: number | null;
  short_used_percent: number | null;
  short_resets_at: string | null;
  weekly_used_percent: number | null;
  weekly_resets_at: string | null;
  exhausted_until?: string | null;
  /** The login is proven to work right now (`PoolAccount.proven`); a new drain needs it. */
  proven?: boolean;
}

/** Resets closer together than this are the same window (as for the exhaustion marker). */
const SAME_RESET_MS = 60_000;
/** The default target, bounded by the engine's maximum. */
export const DRAIN_DEFAULT_TARGET = 95;
export const DRAIN_MIN_TARGET = 50;

export type DrainPhase = 'open' | 'waiting' | 'returning' | 'ended';
export interface DrainView extends Omit<StoredDrain, 'engine'> {
  /** open: takes work; waiting: below target but held by the 5-hour window or a refusal; returning: done, sessions go back. */
  phase: DrainPhase;
  weekly_percent: number | null;
  /** When a waiting drain opens again, when known. */
  waiting_until: string | null;
}

export const weeklyScore = (account: Pick<DrainAccount, 'weekly_used_percent' | 'weekly_resets_at'>, now: number) =>
  quotaWindowScore(account.weekly_used_percent, account.weekly_resets_at, now);

/**
 * The highest target an engine's drain may have: 100 where a refused session
 * goes on by itself (`fullDrainAllowed`: Claude under the `auto` policy; the
 * target is then the account's own ceiling), else the hand-over ceiling, for
 * Codex also the fleet quota limit (Codex refuses launches there).
 */
export function drainMaxTarget(engine: Engine, policy: AccountPolicy, limitPercent: number): number {
  return fullDrainAllowed(engine, policy) ? 100 : drainHandover(engine, policy, limitPercent);
}

/** The highest target that stays within the hand-over ceiling: the default's bound, and the maximum where a drain cannot pass the ceiling. */
export function drainHandover(engine: Engine, policy: AccountPolicy, limitPercent: number): number {
  const ceiling = policyCeiling(policy, limitPercent);
  return engine === 'codex' ? Math.min(ceiling, limitPercent) : ceiling;
}

/**
 * A drain as listed: its stored fields and the phase the current readings put
 * it in. `ceiling` is the account's own (`accountCeiling` of the policy with
 * its drains), which a drain past the pool ceiling raises to its target.
 */
export function drainView(drain: StoredDrain, account: DrainAccount | undefined, ceiling: number, now = Date.now()): DrainView {
  const { engine: _engine, ...stored } = drain;
  const weekly = account && !account.unlimited ? weeklyScore(account, now) : null;
  let phase: DrainPhase = drain.state === 'ended' ? 'ended' : drain.state === 'returning' ? 'returning' : 'waiting';
  let waiting: string | null = null;
  if (drain.state === 'active' && account) {
    if (weekly !== null && weekly >= drain.target_percent) phase = 'returning';
    else if (weekly !== null && (account.score ?? 0) < ceiling) phase = 'open';
    else {
      const short = quotaWindowScore(account.short_used_percent, account.short_resets_at, now);
      waiting = account.exhausted_until ?? (short !== null && short >= ceiling ? account.short_resets_at : null);
    }
  }
  return { ...stored, phase, weekly_percent: weekly, waiting_until: waiting };
}

function ended(drain: StoredDrain, state: 'returning' | 'ended', reason: DrainEndReason, now: number): StoredDrain {
  return { ...drain, state, ended_at: new Date(now).toISOString(), ended_reason: reason };
}

function auditOf(drain: StoredDrain, action: string, details: Record<string, unknown>) {
  return {
    hostId: null,
    engine: drain.engine,
    action,
    details: JSON.stringify({ engine: drain.engine, account_id: drain.account_id, target_percent: drain.target_percent, pull: drain.pull, ...details }),
  };
}

async function transition(db: Database, before: StoredDrain, after: StoredDrain | null, audit: ReturnType<typeof auditOf> | null): Promise<boolean> {
  const written = await writeDrain(db, before.account_id, before, after, audit);
  if (written) wsPublisher.publish('accounts.updated', { account_id: before.account_id, drain: true });
  return written;
}

/**
 * Latches the drains of an engine against the pool's readings. Runs in every
 * policy pass (`AccountSwitchService.evaluate`), for every engine with a drain.
 * Returns the number of drains that changed.
 */
export async function settleDrains(db: Database, engine: Engine, pool: DrainAccount[], now = Date.now()): Promise<number> {
  let changed = 0;
  for (const drain of await readStoredDrains(db, engine)) {
    if (drain.state === 'ended') {
      if (now - Date.parse(drain.ended_at ?? drain.started_at) > DRAIN_ENDED_KEEP_MS && (await writeDrain(db, drain.account_id, drain, null, null))) changed += 1;
      continue;
    }
    const account = pool.find((a) => a.id === drain.account_id);
    const reset = Date.parse(account?.weekly_resets_at ?? '');
    const end: DrainEndReason | null =
      !account || account.state !== 'enabled' || !account.verified || account.unlimited
        ? 'account_unusable'
        : (Number.isFinite(reset) && reset - Date.parse(drain.long_resets_at) > SAME_RESET_MS) || now >= Date.parse(drain.until)
          ? 'window_reset'
          : null;
    if (end) {
      const next = ended(drain, 'ended', end, now);
      if (await transition(db, drain, next, auditOf(drain, 'provider_account.drain_ended', { reason: end, state: 'ended', previous_state: drain.state }))) changed += 1;
      continue;
    }
    if (drain.state !== 'active') continue;
    const weekly = weeklyScore(account!, now);
    let reason: DrainEndReason | null = weekly !== null && weekly >= drain.target_percent ? 'target_reached' : null;
    if (!reason) {
      // A refusal of the 5-hour window passes with it; any other one is the account being done.
      const marker = await readQuotaExhaustion(db, drain.account_id, now);
      if (marker && marker.window !== 'short') reason = 'provider_limit';
    }
    if (!reason) continue;
    const next = ended(drain, 'returning', reason, now);
    if (await transition(db, drain, next, auditOf(drain, 'provider_account.drain_ended', { reason, state: 'returning', weekly_percent: weekly })))
      changed += 1;
  }
  return changed;
}

/**
 * Starts a drain, or changes the target and pull of a running one. `account`
 * is the pool entry of the account (undefined: not in the engine's pool).
 */
export async function startDrain(
  db: Database,
  input: {
    engine: Engine;
    accountId: number;
    account: DrainAccount | undefined;
    policy: AccountPolicy;
    limitPercent: number;
    target_percent?: number;
    pull?: boolean;
    actor: string | null;
    now?: number;
    /**
     * A live proof of the account when its stored proof is stale (≤ ~8 s):
     * a drain steers launches and, with `pull`, running sessions onto it.
     */
    prove?: () => Promise<{ ok: boolean; code: string; reason?: string | null }>;
  },
): Promise<StoredDrain> {
  const { engine, account } = input;
  const now = input.now ?? Date.now();
  // Grok usage is display-only in owner selection: there is no score to steer by.
  // Codex and Kimi drains steer launches; `pull` needs the engine's live switching.
  if (engine === 'grok') throw new ConflictError('Account drains are not available for Grok', 'account_drain_unsupported_engine');
  if (!account || account.state !== 'enabled' || !account.verified || account.unlimited)
    throw new ConflictError('Only an enabled, verified account with a usage limit can be drained', 'account_drain_unavailable');
  const max = drainMaxTarget(engine, input.policy, input.limitPercent);
  // Past the ceiling only when asked for: the default stays within it.
  const target = input.target_percent ?? Math.min(DRAIN_DEFAULT_TARGET, drainHandover(engine, input.policy, input.limitPercent));
  if (!Number.isInteger(target) || target < DRAIN_MIN_TARGET || target > max)
    throw new ValidationError(`target_percent must be a whole number from ${DRAIN_MIN_TARGET} to ${max}`, { param: 'target_percent', extra: { min: DRAIN_MIN_TARGET, max } });
  const pull = input.pull === true;
  if (pull && !(await readLiveSwitch(db, engine)))
    throw new ValidationError('Running sessions can only be moved onto an account of an engine with live switching', { param: 'pull' });
  const weekly = weeklyScore(account, now);
  if (weekly === null || weeklyDeadline(account.weekly_resets_at, now) === null)
    throw new ConflictError('The account has no current weekly usage reading with a known reset', 'account_drain_no_reading');
  if (weekly >= target) throw new ConflictError(`The account is already at ${Math.round(weekly)}% weekly usage`, 'account_drain_at_target', { weekly_percent: weekly });
  const existing = await readStoredDrain(db, input.accountId);
  // A new drain makes the account the target of launches (and with `pull`
  // of running sessions): its login must be proven to work now. Changing
  // the target or pull of a running drain moves nothing new onto it.
  if (existing?.state !== 'active' && account.proven !== true) {
    const live = input.prove ? await input.prove() : null;
    if (!live?.ok)
      throw new ConflictError("The account's login is not proven to work right now; no drain was started", 'account_drain_target_unproven', {
        ...(live ? { live_check: live.code, ...(live.reason ? { live_reason: live.reason } : {}) } : {}),
      });
  }
  if (existing?.state === 'active') {
    if (existing.target_percent === target && existing.pull === pull) return existing;
    const next = { ...existing, target_percent: target, pull };
    if (!(await transition(db, existing, next, auditOf(next, 'provider_account.drain_updated', { actor: input.actor, before: { target_percent: existing.target_percent, pull: existing.pull } }))))
      throw new ConflictError('The drain changed; retry', 'account_drain_changed');
    return next;
  }
  const at = new Date(now).toISOString();
  const next: StoredDrain = {
    account_id: input.accountId,
    engine,
    target_percent: target,
    pull,
    started_at: at,
    started_by: input.actor,
    long_resets_at: account.weekly_resets_at!,
    until: account.weekly_resets_at!,
    state: 'active',
    ended_at: null,
    ended_reason: null,
  };
  const written = await writeDrain(db, input.accountId, existing, next, auditOf(next, 'provider_account.drain_started', { actor: input.actor, weekly_percent: weekly, replaced: existing ? existing.state : null }));
  if (!written) throw new ConflictError('The drain changed; retry', 'account_drain_changed');
  wsPublisher.publish('accounts.updated', { account_id: input.accountId, drain: true });
  return next;
}

/** Ends a running drain (`stopped`). Its scopes stay until the policy moves them. Idempotent. */
export async function stopDrain(db: Database, accountId: number, actor: string | null, now = Date.now()): Promise<StoredDrain | null> {
  const existing = await readStoredDrain(db, accountId);
  if (!existing || existing.state === 'ended') return existing;
  const next = ended(existing, 'ended', 'stopped', now);
  if (!(await transition(db, existing, next, auditOf(existing, 'provider_account.drain_ended', { reason: 'stopped', state: 'ended', previous_state: existing.state, actor }))))
    throw new ConflictError('The drain changed; retry', 'account_drain_changed');
  return next;
}

/** Whether a drain is running on the account now (Codex week-partition exemption). */
export async function drainActive(db: Pick<Database, 'select'>, accountId: number): Promise<boolean> {
  return (await readStoredDrain(db, accountId))?.state === 'active';
}
