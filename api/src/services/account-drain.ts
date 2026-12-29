import type { Database } from '../db/client.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import type { Engine } from '../util/engine.js';
import { wsPublisher } from '../ws/publisher.js';
import { quotaWindowScore, reserveFloorOf, reservedScore, reservePercentOf, weeklyDeadline } from './account-selection.js';
import { appendAuditLog } from './audit-log.js';
import { nowIso } from '../util/timestamp.js';
import {
  DRAIN_PULL_ROOM_POINTS,
  RESET_HORIZON_MS,
  fullDrainAllowed,
  policyCeiling,
  readAccountPolicy,
  readAutoDrain,
  type AccountPolicy,
} from './account-policy.js';
import { readQuotaExhaustion } from './quota-exhaustion.js';
import {
  DRAIN_ENDED_KEEP_MS,
  mutateEngineDrains,
  readStoredDrain,
  readStoredDrains,
  writeDrain,
  type DrainEndReason,
  type DrainWrite,
  type StoredDrain,
} from './account-drain/store.js';

export { readStoredDrains } from './account-drain/store.js';

/**
 * The lifecycle of an account drain: start, stop, and `settle`, which latches
 * what the live readings already decided (services/account-policy.ts reads
 * the drain from the readings, so selection is right before the latch).
 * - active → returning: `target_reached` (weekly reading at the target, or
 *   at the engine's current maximum when the policy lowered it below the
 *   target) or `provider_limit` (the provider refused a turn at the weekly
 *   limit; a refusal of the 5-hour window or of an unknown one passes).
 *   Returning scopes move back to the pool at once.
 * - active|returning → ended: `window_reset` (a later weekly reset than at
 *   the start, or `until` passed) and `account_unusable` (paused, removed,
 *   unverified, unlimited) and `stopped` (the operator), all with no forced
 *   move: the strategy decides from then on (rule 5 in account-policy.ts).
 * Every drain pulls running scopes onto its account (operator decision
 * 2026-11-30: a drain takes precedence over the other accounts); `pull` is no
 * longer a choice, a start ignores it and every drain reports `pull: true`.
 * - active → ended `superseded`: at most one drain per engine is active, so
 *   starting one ends the other in the same step (`startAccountDrain`). A
 *   start the provider's weekly refusal blocks (`account_drain_provider_limit`)
 *   is refused before that step and ends nothing.
 * An ended drain stays on record for DRAIN_ENDED_KEEP_MS, then settle removes it.
 */

/** The fields of a pool account a drain reads (`PoolAccount` in services/account-switch.ts). */
export interface DrainAccount {
  id: number;
  /** The account's name, for the operator's messages (`PoolAccount.label`). */
  label?: string | null;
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
  /** Why not (`PoolAccount.proof_gap`), and how many sessions run on it: a sign-in in use is no reason to wait. */
  proof_gap?: string | null;
  active_sessions?: number;
  /** The quota reserve that counts (`PoolAccount.reserve_percent`, 0 under overdrive; absent: 0). `score` already carries it. */
  reserve_percent?: number;
  /** The configured reserve, also while overdrive suspends it (`PoolAccount.reserve_configured_percent`; absent: `reserve_percent`). */
  reserve_configured_percent?: number;
  /** The reserve is shrinking ahead of the weekly reset (`PoolAccount.reserve_releasing`): `reserve_percent` is below the configured one. */
  reserve_releasing?: boolean;
}


/** Resets closer together than this are the same window (as for the exhaustion marker). */
const SAME_RESET_MS = 60_000;
/** The end of a drain whose weekly reset is not known yet: no window lasts longer. */
const WEEK_MS = 7 * 86_400_000;
/** Live-check answers no waiting repairs: a person has to sign in. */
const BROKEN_SIGN_IN = new Set(['rejected', 'login_required', 'no_credentials', 'account_unusable']);
/** The default target, bounded by the engine's maximum. */
export const DRAIN_DEFAULT_TARGET = 95;
export const DRAIN_MIN_TARGET = 50;

/**
 * open: takes work; queued: would take work, but another open drain of the
 * engine goes first (only legacy duplicates, settle ends them); waiting: below
 * target but held (`waiting_reason`); returning: done, sessions go back.
 */
export type DrainPhase = 'open' | 'queued' | 'waiting' | 'returning' | 'ended';
/**
 * Why an active drain takes no work: its sign-in is being renewed or repaired, no current weekly reading, the provider
 * refused a turn (until `waiting_until`), the 5-hour window is at the ceiling
 * (until its reset), or the account's score is at its ceiling otherwise.
 */
export type DrainWaitingReason = 'sign_in' | 'no_reading' | 'provider_limit' | 'short_window' | 'ceiling';
/**
 * Why a drain cannot hand its account's scopes back: a scope runs Claude
 * Mythos and no other usable, proven, CVP-verified account may take it
 * (`claudeMythosRule`), so it stays on the drained account.
 */
export type DrainBlockedReason = 'mythos_target_unavailable';
export interface DrainView extends Omit<StoredDrain, 'engine'> {
  phase: DrainPhase;
  weekly_percent: number | null;
  /** When a waiting drain opens again, when known. */
  waiting_until: string | null;
  waiting_reason: DrainWaitingReason | null;
  /** queued: the account whose drain goes first. */
  queued_behind: number | null;
  /**
   * While open: whether there is room to pull running scopes
   * (DRAIN_PULL_ROOM_POINTS below target and ceiling); null when not open.
   */
  pull_room: boolean | null;
  /** Returning: why some scopes cannot leave the account (null: none held). */
  blocked_reason: DrainBlockedReason | null;
  /** How many running scopes `blocked_reason` holds on the account (0 without one). */
  blocked_scopes: number;
}

export const weeklyScore = (account: Pick<DrainAccount, 'weekly_used_percent' | 'weekly_resets_at'>, now: number) =>
  quotaWindowScore(account.weekly_used_percent, account.weekly_resets_at, now);

/**
 * The highest target an engine's drain may have: 100 where a refused session
 * goes on by itself (`fullDrainAllowed`: Claude under the `auto` policy; the
 * target is then the account's own ceiling), else the hand-over ceiling, for
 * Codex also the fleet quota limit (Codex refuses launches there). The
 * account's quota reserve comes off either: a drain never spends it, also not
 * one past the ceiling.
 */
export function drainMaxTarget(engine: Engine, policy: AccountPolicy, limitPercent: number, reserve: unknown = 0): number {
  return fullDrainAllowed(engine, policy) ? 100 - reservePercentOf(reserve) : drainHandover(engine, policy, limitPercent, reserve);
}

/** The highest target that stays within the hand-over ceiling, less the account's reserve: the default's bound, and the maximum where a drain cannot pass the ceiling. */
export function drainHandover(engine: Engine, policy: AccountPolicy, limitPercent: number, reserve: unknown = 0): number {
  const ceiling = policyCeiling(policy, limitPercent);
  return (engine === 'codex' ? Math.min(ceiling, limitPercent) : ceiling) - reservePercentOf(reserve);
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
  let reason: DrainWaitingReason | null = null;
  let room: boolean | null = null;
  if (drain.state === 'active' && account) {
    const score = account.score ?? 0;
    const exhausted = account.exhausted_until && Date.parse(account.exhausted_until) > now ? account.exhausted_until : null;
    // The score carries the reserve; the 5-hour window holds the account at its ceiling with it added too.
    const short = reservedScore(quotaWindowScore(account.short_used_percent, account.short_resets_at, now), account.reserve_percent);
    if (weekly !== null && weekly >= drain.target_percent) phase = 'returning';
    else if (account.proven === false && account.proof_gap !== 'check_stale' && !account.active_sessions) reason = 'sign_in';
    else if (weekly === null) reason = 'no_reading';
    else if (score < ceiling) {
      phase = 'open';
      room = weekly <= drain.target_percent - DRAIN_PULL_ROOM_POINTS && score <= ceiling - DRAIN_PULL_ROOM_POINTS;
    } else if (exhausted) {
      reason = 'provider_limit';
      waiting = exhausted;
    } else if (short !== null && short >= ceiling) {
      reason = 'short_window';
      waiting = account.short_resets_at;
    } else reason = 'ceiling';
  }
  return { ...stored, phase, weekly_percent: weekly, waiting_until: waiting, waiting_reason: reason, queued_behind: null, pull_room: room, blocked_reason: null, blocked_scopes: 0 };
}

/** Whether a drain is handing its scopes back. */
function handingBack(view: DrainView): boolean {
  return view.phase === 'returning';
}

/**
 * The views of an engine's drains together: an open drain behind another open
 * one (earliest weekly reset first, then ID, as launch selection orders them)
 * is `queued`. `ceilingOf` is the account's own ceiling (`accountCeiling`).
 */
export function drainViews(
  drains: StoredDrain[],
  accountOf: (id: number) => DrainAccount | undefined,
  ceilingOf: (id: number) => number,
  now = Date.now(),
  /** Running Mythos scopes per account that no other account may take (`AccountSwitchService.mythosHeld`). */
  mythosHeld?: ReadonlyMap<number, number>,
): Map<number, DrainView> {
  const views = new Map(
    drains.map((d) => {
      const view = drainView(d, accountOf(d.account_id), ceilingOf(d.account_id), now);
      const held = mythosHeld?.get(d.account_id) ?? 0;
      return [d.account_id, held && handingBack(view) ? { ...view, blocked_reason: 'mythos_target_unavailable' as const, blocked_scopes: held } : view];
    }),
  );
  const deadline = (id: number) => weeklyDeadline(accountOf(id)?.weekly_resets_at, now) ?? Infinity;
  const open = [...views.values()]
    .filter((v) => v.phase === 'open')
    .sort((a, b) => (deadline(a.account_id) === deadline(b.account_id) ? a.account_id - b.account_id : deadline(a.account_id) < deadline(b.account_id) ? -1 : 1));
  for (const view of open.slice(1)) views.set(view.account_id, { ...view, phase: 'queued', queued_behind: open[0]!.account_id, pull_room: null });
  return views;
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

/** The drain a duplicate keeps: the operator's latest start or change, then the latest start, then the higher ID. */
const newestFirst = (a: StoredDrain, b: StoredDrain) =>
  Date.parse(b.changed_at) - Date.parse(a.changed_at) || Date.parse(b.started_at) - Date.parse(a.started_at) || b.account_id - a.account_id;

function supersede(drain: StoredDrain, by: number, actor: string | null, now: number): DrainWrite {
  return {
    accountId: drain.account_id,
    next: ended(drain, 'ended', 'superseded', now),
    audit: auditOf(drain, 'provider_account.drain_ended', { reason: 'superseded', state: 'ended', previous_state: drain.state, superseded_by: by, actor }),
  };
}

/**
 * Latches the drains of an engine against the pool's readings. Runs in every
 * policy pass (`AccountSwitchService.evaluate`), for every engine with a drain.
 * `maxTarget` is the engine's current maximum target (`drainMaxTarget`): a
 * drain whose target the policy no longer allows is done at that maximum.
 * Returns the number of drains that changed.
 */
export async function settleDrains(db: Database, engine: Engine, pool: DrainAccount[], now = Date.now(), maxTarget = 100): Promise<number> {
  let changed = 0;
  // The engine policy's reserve release (`reserve_release_hours`, down to `reserve_floor_percent`): see the `target_reached` latch below.
  const releasePolicy = await readAccountPolicy(db, engine);
  const releaseHours = releasePolicy.reserve_release_hours ?? 0;
  // Records from before one drain per engine: the newest keeps running, the others are superseded.
  if ((await readStoredDrains(db, engine)).filter((d) => d.state === 'active').length > 1) {
    const repaired = await mutateEngineDrains(db, engine, (drains) => {
      const [keep, ...rest] = drains.filter((d) => d.state === 'active').sort(newestFirst);
      const writes = keep ? rest.map((d) => supersede(d, keep.account_id, null, now)) : [];
      return { writes, result: writes.map((w) => w.accountId) };
    });
    for (const id of repaired) wsPublisher.publish('accounts.updated', { account_id: id, drain: true });
    changed += repaired.length;
  }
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
    // The engine's maximum less the account's reserve: a raised reserve ends the drain where the reserve begins.
    const reserve = reservePercentOf(account!.reserve_percent);
    const reach = Math.min(drain.target_percent, maxTarget - reserve);
    // A reserve the policy releases before the account's proven weekly reset
    // (`releasedReserve`) moves the point where it begins up to the maximum
    // less the floor, the part of the reserve that is never released. A drain
    // there below its own target waits (the score keeps it at its ceiling)
    // instead of ending, also before the first point is freed, and goes on
    // with every point the release frees. Ending it would hold the account as
    // spent for the rest of its week, so the reserve would expire unused after
    // all. Once the reserve is down to the floor nothing more is freed: the
    // drain ends at the maximum less the floor.
    const floor = reserveFloorOf(account!.reserve_configured_percent ?? account!.reserve_percent, releasePolicy.reserve_floor_percent);
    const released = !drain.overdrive && releaseHours > 0 && reserve > floor && weeklyDeadline(account!.weekly_resets_at, now) !== null;
    const waits = released && weekly !== null && weekly < Math.min(drain.target_percent, maxTarget - floor);
    let reason: DrainEndReason | null = weekly !== null && weekly >= reach && !waits ? 'target_reached' : null;
    if (!reason) {
      // A refusal at the weekly limit is the account being done. One of the 5-hour
      // window passes with it, and so does one whose window is unknown: the pool
      // (quota-pool.ts) also treats an unknown window as the short one.
      const marker = await readQuotaExhaustion(db, drain.account_id, now);
      if (marker && marker.window === 'long') reason = 'provider_limit';
    }
    if (!reason) continue;
    const next = ended(drain, 'returning', reason, now);
    if (await transition(db, drain, next, auditOf(drain, 'provider_account.drain_ended', { reason, state: 'returning', weekly_percent: weekly })))
      changed += 1;
  }
  return changed;
}

/**
 * Starts a drain, or changes the target of a running one. `account`
 * is the pool entry of the account (undefined: not in the engine's pool).
 * Another active drain of the engine ends (`superseded`) in the same step;
 * `superseded` lists the drains that ended so.
 */
export async function startAccountDrain(
  db: Database,
  input: {
    engine: Engine;
    accountId: number;
    account: DrainAccount | undefined;
    policy: AccountPolicy;
    limitPercent: number;
    target_percent?: number;
    /**
     * Overdrive: the drain may run into the account's quota reserve, up to the
     * engine's maximum without it (`effectiveReserve`). Absent on a change of a
     * running drain: kept; absent on a start: off. The auto-drain never sets it.
     */
    overdrive?: boolean;
    actor: string | null;
    now?: number;
    /**
     * Start only while the engine has no active or returning drain (the
     * auto-drain): never supersede, decided inside the same owner command.
     */
    onlyIfNone?: boolean;
    /**
     * The target may go up to the engine's maximum without the reserve, which
     * is not overdrive: the reserve that counts still bounds the drain as it
     * is released before the weekly reset (`settleDrains`). The auto-drain
     * sets it while the policy releases reserves.
     */
    reserveBound?: boolean;
    /**
     * A live proof of the account when its stored proof is stale (≤ ~8 s):
     * a drain steers launches and running sessions onto it.
     */
    prove?: () => Promise<{ ok: boolean; code: string; reason?: string | null }>;
  },
): Promise<{ drain: StoredDrain; superseded: StoredDrain[] }> {
  const { engine, account } = input;
  const now = input.now ?? Date.now();
  if (!account || account.state !== 'enabled' || !account.verified || account.unlimited)
    throw new ConflictError('Only an enabled, verified account with a usage limit can be drained', 'account_drain_unavailable');
  // A monthly or untyped Grok period scores the account but has no weekly target (`grokPoolWindow`).
  if (engine === 'grok' && account.weekly_used_percent === null && account.score !== null)
    throw new ConflictError('A drain needs a weekly limit; this Grok account has another billing period', 'account_drain_unsupported_period');
  const existing = await readStoredDrain(db, input.accountId);
  const editing = existing?.state === 'active';
  // The provider refused the account at its weekly limit (2026-12-15): a new
  // drain would end `provider_limit` in the same pass, after superseding the
  // engine's running drain for nothing. Refused before anything is written.
  // A 5-hour refusal or one of an unknown window passes: the drain waits
  // (`provider_limit` waiting) and opens when the window resets.
  if (!editing) {
    const marker = await readQuotaExhaustion(db, input.accountId, now);
    if (marker?.window === 'long')
      throw new ConflictError(
        `${account.label?.trim() || 'The account'} is at its weekly limit until ${marker.until}; a drain can start after the reset`,
        'account_drain_provider_limit',
        { until: marker.until, window: marker.window },
      );
  }
  const overdrive = input.overdrive ?? (editing && existing.overdrive === true);
  // The configured reserve, also while a running overdrive drain suspends it.
  const configured = reservePercentOf(account.reserve_configured_percent ?? account.reserve_percent);
  // A reserve the policy releases bounds the drain by its floor only, which the release never frees.
  const reserve = overdrive ? 0 : input.reserveBound ? reserveFloorOf(configured, input.policy.reserve_floor_percent) : configured;
  const max = drainMaxTarget(engine, input.policy, input.limitPercent, reserve);
  if (max < DRAIN_MIN_TARGET)
    throw new ConflictError(`The account keeps ${configured}% of its quota in reserve, which leaves no drain target from ${DRAIN_MIN_TARGET}%`, 'account_drain_reserve', {
      max,
      ...(configured > 0 ? { overdrive_max: drainMaxTarget(engine, input.policy, input.limitPercent, 0) } : {}),
    });
  // Past the ceiling only when asked for: the default stays within it. A change
  // that names no target keeps the running one, within what the policy allows
  // now (a drain to 100 started under `auto` stays editable under `manual`).
  const target =
    input.target_percent ?? (editing ? Math.min(existing.target_percent, max) : Math.min(DRAIN_DEFAULT_TARGET, drainHandover(engine, input.policy, input.limitPercent, reserve)));
  if (!Number.isInteger(target) || target < DRAIN_MIN_TARGET || target > max)
    throw new ValidationError(
      `target_percent must be a whole number from ${DRAIN_MIN_TARGET} to ${max}${!overdrive && configured > 0 ? ` (above that runs into the ${configured}% reserve: overdrive)` : ''}`,
      { param: 'target_percent', extra: { min: DRAIN_MIN_TARGET, max, ...(!overdrive && configured > 0 ? { overdrive_max: drainMaxTarget(engine, input.policy, input.limitPercent, 0) } : {}) } },
    );
  const weekly = weeklyScore(account, now);
  const deadline = weekly === null ? null : weeklyDeadline(account.weekly_resets_at, now);
  // An unknown quota refuses no operator's drain (2026-12-29): the server reads it, the drain waits
  // for it (`no_reading`). A Grok account without a weekly reading may have no weekly limit at all.
  if (deadline === null && (engine === 'grok' || input.onlyIfNone))
    throw new ConflictError('The account has no current weekly usage reading with a known reset', 'account_drain_no_reading');
  // A running drain may be lowered to or below its reading: the next pass latches `target_reached`.
  if (!editing && weekly !== null && weekly >= target)
    throw new ConflictError(`The account is already at ${Math.round(weekly)}% weekly usage`, 'account_drain_at_target', { weekly_percent: weekly });
  // A new drain makes the account ready first (`prove` renews and checks its
  // sign-in). Only a sign-in that is really broken refuses it; one that needs
  // longer starts the drain waiting (`sign_in`): nothing moves onto the
  // account before it is proven, and then it does by itself (operator rule
  // 2026-12-29). If the repair fails, the head fails, the drain ends and the
  // operator gets the push.
  if (!editing && account.proven !== true) {
    const live = input.prove ? await input.prove() : null;
    if (!live || (!live.ok && BROKEN_SIGN_IN.has(live.code)))
      throw new ConflictError("The account's login is not proven to work right now; no drain was started", 'account_drain_target_unproven', {
        ...(live ? { live_check: live.code, ...(live.reason ? { live_reason: live.reason } : {}) } : {}),
      });
  }
  const at = new Date(now).toISOString();
  const result = await mutateEngineDrains(db, engine, (drains) => {
    const own = drains.find((d) => d.account_id === input.accountId) ?? null;
    // A change of a running drain skipped the start checks (proof, target):
    // when that drain ended meanwhile, this would start a new one unchecked.
    if (editing && own?.state !== 'active') throw new ConflictError('The drain changed; retry', 'account_drain_changed');
    if (input.onlyIfNone && drains.some((d) => d.state === 'active' || d.state === 'returning'))
      throw new ConflictError('Another drain of the engine is running', 'account_drain_exists');
    const others = drains.filter((d) => d.account_id !== input.accountId && d.state === 'active');
    const writes: DrainWrite[] = others.map((d) => supersede(d, input.accountId, input.actor, now));
    let next: StoredDrain;
    if (own?.state === 'active') {
      if (own.target_percent === target && (own.overdrive === true) === overdrive) next = own;
      else {
        const { overdrive: _was, ...rest } = own;
        next = { ...rest, target_percent: target, pull: true, changed_at: at, ...(overdrive ? { overdrive: true } : {}) };
        writes.push({
          accountId: input.accountId,
          next,
          audit: auditOf(next, 'provider_account.drain_updated', {
            actor: input.actor,
            before: { target_percent: own.target_percent, overdrive: own.overdrive === true },
            overdrive,
          }),
        });
      }
    } else {
      // A restart in the same weekly window keeps the original start: explicit
      // moves away since then stay protected from the pull.
      const resets = deadline === null ? new Date(now + WEEK_MS).toISOString() : account.weekly_resets_at!;
      const sameWindow = !!own && Math.abs(Date.parse(own.long_resets_at) - Date.parse(resets)) <= SAME_RESET_MS;
      next = {
        account_id: input.accountId,
        engine,
        target_percent: target,
        pull: true,
        started_at: sameWindow ? own!.started_at : at,
        started_by: input.actor,
        changed_at: at,
        long_resets_at: resets,
        until: resets,
        state: 'active',
        ended_at: null,
        ended_reason: null,
        ...(overdrive ? { overdrive: true } : {}),
      };
      writes.push({
        accountId: input.accountId,
        next,
        audit: auditOf(next, 'provider_account.drain_started', {
          actor: input.actor,
          weekly_percent: weekly,
          overdrive,
          replaced: own ? own.state : null,
          superseded: others.map((d) => d.account_id),
        }),
      });
    }
    return { writes, result: { drain: next, superseded: writes.filter((w) => w.accountId !== input.accountId).map((w) => w.next!), changed: writes.map((w) => w.accountId) } };
  });
  for (const id of result.changed) wsPublisher.publish('accounts.updated', { account_id: id, drain: true });
  return { drain: result.drain, superseded: result.superseded };
}

/** `started_by` of a drain the server started on its own (`startAutoDrain`). */
export const AUTO_DRAIN_ACTOR = 'auto';
/** An auto-drain starts in the last 24 hours before an account's weekly reset. */
export const AUTO_DRAIN_WINDOW_MS = 24 * 3_600_000;
/** An auto-drain needs this much room below 100 % in the weekly window. */
export const AUTO_DRAIN_ROOM_POINTS = 5;

/**
 * The account an auto-drain starts on now, or null: enabled, verified, proven
 * and limited, its weekly reset (of the newest reading, `weeklyDeadline`) less
 * than AUTO_DRAIN_WINDOW_MS and more than RESET_HORIZON_MS away, at most
 * 100 - AUTO_DRAIN_ROOM_POINTS weekly, not refused by the provider now, and no
 * operator stop of a drain on it in this weekly window, an auto-drain or the
 * operator's own (the stopped record stays on record for DRAIN_ENDED_KEEP_MS,
 * longer than the window lasts; a stop must not be undone by the next pass). Nothing while any drain of the engine is active or returning: an
 * operator's drain always wins. Several: earliest weekly reset, then ID.
 */
export function autoDrainCandidate<T extends DrainAccount>(accounts: T[], drains: StoredDrain[], now: number): T | null {
  if (drains.some((d) => d.state === 'active' || d.state === 'returning')) return null;
  const due: { account: T; reset: number }[] = [];
  for (const account of accounts) {
    if (account.state !== 'enabled' || !account.verified || account.proven !== true || account.unlimited) continue;
    if (account.exhausted_until && Date.parse(account.exhausted_until) > now) continue;
    const reset = weeklyDeadline(account.weekly_resets_at, now);
    if (reset === null || reset - now <= RESET_HORIZON_MS || reset - now >= AUTO_DRAIN_WINDOW_MS) continue;
    const weekly = weeklyScore(account, now);
    // Room below 100, less the account's reserve (the drain stops where the reserve begins).
    if (weekly === null || weekly > 100 - reservePercentOf(account.reserve_percent) - AUTO_DRAIN_ROOM_POINTS) continue;
    const stopped = drains.some(
      (d) => d.account_id === account.id && d.ended_reason === 'stopped' && Math.abs(Date.parse(d.long_resets_at) - reset) <= SAME_RESET_MS,
    );
    if (!stopped) due.push({ account, reset });
  }
  return due.sort((a, b) => a.reset - b.reset || a.account.id - b.account.id)[0]?.account ?? null;
}

/**
 * Starts the auto-drain of an engine when one is due (`autoDrainCandidate`),
 * through the ordinary start: target 100 (the engine's maximum), until the
 * weekly reset, `started_by: "auto"`, pulling like every drain. Only where a
 * drain may run past the ceiling (`fullDrainAllowed`: Claude under `auto`),
 * with `account_auto_drain_<engine>` on and the engine not suspended (the
 * caller checks the master switch). It ends by the ordinary rules; an
 * operator's start supersedes it, and an operator's stop keeps it off the
 * account until its weekly window resets. Returns the drain started, or null.
 */
export async function startAutoDrain(
  db: Database,
  input: { engine: Engine; pool: DrainAccount[]; policy: AccountPolicy; limitPercent: number; now?: number },
): Promise<StoredDrain | null> {
  const { engine, policy } = input;
  const now = input.now ?? Date.now();
  if (!fullDrainAllowed(engine, policy) || !(await readAutoDrain(db, engine))) return null;
  const account = autoDrainCandidate(input.pool, await readStoredDrains(db, engine), now);
  if (!account) return null;
  // Never overdrive: the reserve bounds an auto-drain. While the policy releases
  // reserves before the weekly reset, the drain aims at the engine's maximum
  // less the floor the release never frees, and the shrinking reserve holds it
  // back on the way (`reserveBound`); without a release the configured reserve
  // comes off the target, as before.
  const reserveBound = (policy.reserve_release_hours ?? 0) > 0;
  const configuredReserve = account.reserve_configured_percent ?? account.reserve_percent;
  const target = Math.min(100, drainMaxTarget(engine, policy, input.limitPercent, reserveBound ? reserveFloorOf(configuredReserve, policy.reserve_floor_percent) : configuredReserve));
  let drain: StoredDrain;
  try {
    ({ drain } = await startAccountDrain(db, {
      engine, accountId: account.id, account, policy, limitPercent: input.limitPercent, target_percent: target, actor: AUTO_DRAIN_ACTOR, now, onlyIfNone: true, reserveBound,
    }));
  } catch (err) {
    // An operator's drain started meanwhile, or the account changed: the next pass looks again.
    if (err instanceof ConflictError || err instanceof ValidationError) return null;
    throw err;
  }
  await appendAuditLog(db, {
    action: 'account.drain.auto_started',
    details: JSON.stringify({ engine, account_id: account.id, target_percent: drain.target_percent, weekly_resets_at: account.weekly_resets_at, weekly_percent: weeklyScore(account, now) }),
    createdAt: nowIso(),
  }).catch(() => undefined);
  return drain;
}

/**
 * Ends a running drain (`stopped`). Idempotent. A stop only stops forcing the
 * account: no session is moved off it and nothing is kept away from it; the
 * strategy decides from now on (operator decision 2026-12-29).
 */
export async function stopDrain(db: Database, accountId: number, actor: string | null, now = Date.now()): Promise<StoredDrain | null> {
  const existing = await readStoredDrain(db, accountId);
  if (!existing || existing.state === 'ended') return existing;
  const next = ended(existing, 'ended', 'stopped', now);
  if (
    !(await transition(
      db,
      existing,
      next,
      auditOf(existing, 'provider_account.drain_ended', { reason: 'stopped', state: 'ended', previous_state: existing.state, actor }),
    ))
  )
    throw new ConflictError('The drain changed; retry', 'account_drain_changed');
  return next;
}

/** Whether a drain is running on the account now (Codex week-partition exemption). */
export async function drainActive(db: Pick<Database, 'select'>, accountId: number): Promise<boolean> {
  return (await readStoredDrain(db, accountId))?.state === 'active';
}
