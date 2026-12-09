import { and, eq, gt, or } from 'drizzle-orm';
import type { PersistenceTransaction } from '../control-plane/persistence.js';
import { authPayloads, claudeUsageSnapshots, grokAuthRefreshState, kimiAuthRefreshState, providerAccounts, providerAccountSessions } from '../db/schema.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { Engine } from '../util/engine.js';
import {
  accountCeiling,
  policyCeiling,
  readAccountPolicy,
  readLiveSwitch,
  scopeSwitchModes,
  switchUrgent,
  SWITCH_TARGET_RULES,
  type AccountPolicy,
} from './account-policy.js';
import { readGrokUsage } from './grok-usage.js';
import { quotaWindowScore, reservedScore } from './account-selection.js';
import { effectiveReserve, readStoredDrains } from './account-drain/store.js';
import { poolPosition } from './account-switch.js';
import { quotaAttemptGate, quotaRecoveryAllowed, quotaResumeGate, quotaSnapshot, type QuotaRecovery } from './quota-observation.js';
import { readQuotaExhaustion, type QuotaExhaustion } from './quota-exhaustion.js';
import type { QuotaPolicy } from './quota-policy.js';
import { SettingsService } from './settings.js';
import { accountProof, proofInput } from './account-proof.js';
import { ownedRefreshState } from '../control-plane/streams/provider-leases.js';
import { AUTH_SWITCH_WINDOW } from './watchdog-lifecycle.js';

/**
 * How long a recovery waits for the live switch of its session before it falls
 * back to the reset of the account it failed on. Claude (cxx 0.9.222) switches
 * at once, also mid-turn; a restart-only engine waits for an idle point, and a
 * wrapper before 0.9.222 for a turn boundary, which a transcript that does not
 * end on a finished turn can hold back for about fifteen minutes.
 */
export const QUOTA_SWITCH_WAIT_MS = 20 * 60_000;
/** How often a recovery looks whether its session has moved. */
export const QUOTA_SWITCH_POLL_MS = 15_000;
/** The same once the switch is late and the reset of the failed account is what it waits for. */
export const QUOTA_SWITCH_LATE_POLL_MS = 5 * 60_000;
/** The margin every reset wait adds, as in `quotaResumeGate`. */
const RESET_MARGIN_MS = 60_000;

export interface PoolQuotaAccount {
  id: number;
  label: string;
  /** Enabled and verified (no `login_required`): the account can carry on and take launches. */
  usable: boolean;
  /** Its login is proven to work right now: only then may a running session be moved onto it. */
  proven: boolean;
  /** The pool score (`poolPosition`, the quota reserve added): 100 for a marked or blocked account. */
  score: number | null;
  /** The raw pool score without the reserve (`PoolPosition.used`). */
  used: number | null;
  /** The account's quota reserve (0-50). */
  reserve_percent: number;
  exhausted: QuotaExhaustion | null;
  /** When a full account has room again; null while that is unknown (or it is not full). */
  available_at: number | null;
  /** The window that keeps it full, for the auto-resume switches of its quota policy. */
  wait_kind: 'short' | 'long';
  policy: QuotaPolicy;
}

export interface PoolQuotaState {
  policy: AccountPolicy;
  /** The score from which an account hands over (`policyCeiling`). */
  ceiling: number;
  accounts: PoolQuotaAccount[];
}

/**
 * The pool as the quota recovery sees it: every account of the engine with the
 * score the policy uses, without credential reads, plan lookups or writes, so
 * it may be read inside a schedule or watchdog command.
 */
export async function poolQuotaState(db: PersistenceTransaction, engine: Engine, now = Date.now()): Promise<PoolQuotaState> {
  const owner = ownerRuntimeFor(db);
  owner?.assertOwner();
  const state = owner?.state.snapshot();
  const rows = state
    ? state.accounts.by('engine', engine)
    : await db.select().from(providerAccounts).where(eq(providerAccounts.engine, engine));
  const policy = await readAccountPolicy(db, engine);
  const drains = await readStoredDrains(db, engine);
  const limit = Math.max(50, Math.min(100, await new SettingsService(db).getInt('quota_limit_percent', 95)));
  const ceiling = policyCeiling(policy, limit);
  const accounts: PoolQuotaAccount[] = [];
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (row.state === 'removed' || row.mergedIntoAccountId) continue;
    const snapshot = await quotaSnapshot(db, row.id, engine, now);
    if (!snapshot) continue;
    const payload = !row.payloadId
      ? undefined
      : state
        ? state.table('authPayloads').get(row.payloadId)
        : (await db.select().from(authPayloads).where(eq(authPayloads.id, row.payloadId)))[0];
    const verification = payload?.verificationState;
    const refresh = state
      ? ownedRefreshState(state, row)
      : engine === 'grok'
        ? ((await db.select({ state: grokAuthRefreshState.state }).from(grokAuthRefreshState).where(eq(grokAuthRefreshState.accountId, row.id)))[0]?.state ?? null)
        : engine === 'kimi'
          ? ((await db.select({ state: kimiAuthRefreshState.state }).from(kimiAuthRefreshState).where(eq(kimiAuthRefreshState.accountId, row.id)))[0]?.state ?? null)
          : null;
    const measured = snapshot.windows.filter((w) => w.source !== 'emulated');
    const window = (kind: 'short' | 'long') => measured.find((w) => w.kind === kind);
    const exhausted = snapshot.unlimited ? null : await readQuotaExhaustion(db, row.id, now);
    const position = poolPosition(
      {
        state: row.state,
        verification_state: verification ?? 'pending',
        usage: {
          short_used_percent: window('short')?.used_percent ?? null,
          short_resets_at: window('short')?.resets_at ?? null,
          weekly_used_percent: window('long')?.used_percent ?? null,
          weekly_resets_at: window('long')?.resets_at ?? null,
        },
        quota_policy: { unlimited: snapshot.unlimited },
        quota_snapshot: snapshot,
        quota_exhausted: exhausted,
        refresh_state: refresh,
        // An active overdrive drain suspends the reserve.
        reserve_percent: effectiveReserve(row.reservePercent, drains.find((d) => d.account_id === row.id)),
      },
      now,
    );
    const blockers: { at: number; kind: 'short' | 'long' }[] = [];
    if (exhausted) blockers.push({ at: Date.parse(exhausted.until), kind: exhausted.window ?? 'short' });
    for (const w of measured) {
      const at = Date.parse(w.resets_at ?? '');
      // A window that keeps the account at its ceiling only with the reserve added still blocks it until its reset.
      if (Number.isFinite(at) && (reservedScore(quotaWindowScore(w.used_percent, w.resets_at, now), position.reserve_percent, snapshot.unlimited) ?? 0) >= accountCeiling(policy, row.id, ceiling)) blockers.push({ at, kind: w.kind });
    }
    const emulated = Date.parse(snapshot.short?.resets_at ?? '');
    if (position.emulation_blocked && Number.isFinite(emulated)) blockers.push({ at: emulated, kind: 'short' });
    accounts.push({
      id: row.id,
      label: row.label,
      usable: position.usable,
      proven: position.usable && accountProof(proofInput(row.state, payload, refresh), now).proven,
      score: position.score,
      used: position.used,
      reserve_percent: position.reserve_percent,
      exhausted,
      available_at: blockers.length ? Math.max(...blockers.map((b) => b.at)) : null,
      wait_kind: blockers.some((b) => b.kind === 'long') ? 'long' : 'short',
      policy: snapshot.policy,
    });
  }
  return { policy, ceiling, accounts };
}

/** Usable accounts that can take work below their ceiling (a drain past the ceiling has its own, `accountCeiling`). */
export function poolHeadroom(state: PoolQuotaState): PoolQuotaAccount[] {
  return state.accounts.filter((a) => a.usable && (a.score ?? 0) < accountCeiling(state.policy, a.id, state.ceiling));
}

/**
 * Accounts other than `accountId` a running session may be MOVED to now:
 * headroom whose login is also proven (docs/interface-api.md → Account
 * switch safety). The account a session is already on carries on by its
 * stored verdict (`poolHeadroom`).
 */
export function poolMoveTargets(state: PoolQuotaState, accountId: number): PoolQuotaAccount[] {
  return poolHeadroom(state).filter((a) => a.proven && a.id !== accountId);
}

/** The running session a continuation is for: its host and the lease it registered with (`agent_sessions.provider_session_id`). */
export interface ContinueScope {
  hostId: number;
  /** The session's provider lease (null: a session registered without one). */
  leaseId: string | null;
}

type Lease = typeof providerAccountSessions.$inferSelect;
const liveLease = (row: Lease, now: string) => row.ownershipMode === 'connection' || row.expiresAt > now;

/** The live lease of a session and the live leases of its scope (none: unknown lease). Snapshot or SQL reads only. */
export async function continueLeases(db: PersistenceTransaction, engine: Engine, scope: ContinueScope): Promise<{ lease: Lease; scope: Lease[]; host: Lease[] } | null> {
  if (!scope.leaseId) return null;
  const now = new Date().toISOString();
  const owner = ownerRuntimeFor(db);
  owner?.assertOwner();
  const rows = owner
    ? owner.state.snapshot().table('providerAccountSessions').all().filter((r) => r.hostId === scope.hostId && r.engine === engine)
    : await db
        .select()
        .from(providerAccountSessions)
        .where(and(eq(providerAccountSessions.hostId, scope.hostId), eq(providerAccountSessions.engine, engine), or(eq(providerAccountSessions.ownershipMode, 'connection'), gt(providerAccountSessions.expiresAt, now))));
  const live = rows.filter((r) => liveLease(r as Lease, now)) as Lease[];
  const lease = live.find((r) => r.id === scope.leaseId);
  return lease ? { lease, scope: live.filter((r) => r.scopeId === lease.scopeId), host: live } : null;
}

/** Why a running scope has no account a switch would really move it to. */
export type ScopeMoveBlock = 'live_switch_off' | 'no_scope' | 'scope_cannot_switch' | 'restart_not_urgent' | 'no_eligible_target';

/** A Grok plan reading keeps deciding the target rule this long (as `SWITCH_PLAN_TRUST_MS` in account-switch.ts). */
const PLAN_TRUST_MS = 24 * 3_600_000;

/**
 * The accounts a running scope could REALLY be moved to now, by the rules the
 * switch itself applies (account-switch.ts `rebalance` / `requestSwitch`):
 * live switching on for the engine; every launch of the scope advertises a
 * switch mode (`scopeSwitchModes`; Claude always switches live); a scope that
 * can only restart is moved only for an urgent reason (`switchUrgent`: its
 * account is unusable or at the policy ceiling, which a provider refusal makes
 * it); the engine's target rule (`SWITCH_TARGET_RULES`, Grok: equal or higher
 * plan); a proven login; room below the target's ceiling (`poolMoveTargets`).
 * Without a scope a recovery must not wait for a switch: only Claude, whose
 * every launch switches live, keeps its former behaviour for a session
 * registered without a lease. Snapshot reads only: callable inside an owner
 * command.
 */
export async function scopeMoveTargets(
  db: PersistenceTransaction,
  engine: Engine,
  state: PoolQuotaState,
  input: ContinueScope & { fromAccountId: number },
): Promise<{ targets: PoolQuotaAccount[]; blocked: ScopeMoveBlock | null }> {
  if (!(await readLiveSwitch(db, engine))) return { targets: [], blocked: 'live_switch_off' };
  const leases = await continueLeases(db, engine, input);
  if (!leases && engine !== 'claude') return { targets: [], blocked: 'no_scope' };
  const modes = scopeSwitchModes(engine, leases?.scope ?? []);
  if (!modes.length) return { targets: [], blocked: 'scope_cannot_switch' };
  const from = state.accounts.find((a) => a.id === input.fromAccountId);
  if (!modes.includes('live') && !switchUrgent('policy', !!from?.usable, from?.score ?? null, accountCeiling(state.policy, input.fromAccountId, state.ceiling)))
    return { targets: [], blocked: 'restart_not_urgent' };
  let targets = poolMoveTargets(state, input.fromAccountId);
  const rule = SWITCH_TARGET_RULES[engine];
  if (rule && targets.length) {
    const now = Date.now();
    const plans = await Promise.all(
      [input.fromAccountId, ...targets.map((a) => a.id)].map(async (id) => {
        const plan = engine === 'grok' ? (await readGrokUsage(db, id)).plan : null;
        const at = plan?.observed_at ? Date.parse(plan.observed_at) : NaN;
        return { id, plan: plan?.name && Number.isFinite(at) && now - at <= PLAN_TRUST_MS ? plan.name : null };
      }),
    );
    targets = targets.filter((a) => rule({ engine, from: input.fromAccountId, to: a.id, modes, pool: plans }));
  }
  return targets.length ? { targets, blocked: null } : { targets: [], blocked: 'no_eligible_target' };
}

/**
 * How long a continuation after a switch waits for evidence that the running
 * session uses the new binding before it goes on anyway (`continueAdoption`).
 * The wait is always bounded: an idle Claude or Kimi session reports adoption
 * only at its next model request, which the continuation itself is; a Codex
 * launch stops reporting after about a minute of server errors; a wrapper
 * before cxx 0.9.222 never reports. Counted from the scope's `bound_at`.
 */
export const CONTINUE_ADOPTION_GRACE_MS = 120_000;

/** What the server knows about the running session's use of its scope's new binding. */
export interface ContinueAdoption {
  /** The account and generation the session's lease is bound to. */
  account_id: number;
  binding_generation: number;
  bound_at: string | null;
  /** This lease's launch reports native adoption (`POST /auth/sessions/adopted`, cxx 0.9.222+). */
  reports: boolean;
  /** The launch reported the current generation as adopted. */
  adopted: boolean;
  /** Ready to continue on `account_id`: adopted, the evidence below, or the bounded wait is over. */
  ready: boolean;
  /** Why it is not ready (null when ready). */
  waiting: 'not_adopted' | 'adoption_grace' | null;
}

/**
 * Whether the running session already USES the credentials of the account its
 * scope was moved to. The binding moving on the server (`commitSwitch`, the
 * agent row following it) only says the switch was granted: the wrapper may
 * not have received the answer or written the credentials yet, and a
 * continuation delivered then runs on the old login. A launch that reports
 * native adoption is ready once it reported the current binding generation. A
 * launch that never reported (an older wrapper) is also taken as adopted once its
 * host filed a usage reading for the new account after the move (Claude's
 * statusline; only while no other launch of the host outside this scope is
 * bound to that account, since a reading names no session) or
 * `CONTINUE_ADOPTION_GRACE_MS` after the move, which bounds every wait. Null: the
 * session has no live lease (nothing to gate on; the caller decides).
 */
export async function continueAdoption(db: PersistenceTransaction, engine: Engine, scope: ContinueScope, now = Date.now()): Promise<ContinueAdoption | null> {
  const leases = await continueLeases(db, engine, scope);
  if (!leases) return null;
  const { lease, host } = leases;
  const generation = lease.bindingGeneration ?? 1;
  const reports = lease.adoptedGeneration !== null && lease.adoptedGeneration !== undefined;
  const adopted = reports && (lease.adoptedGeneration ?? 0) >= generation;
  const base = { account_id: lease.accountId, binding_generation: generation, bound_at: lease.boundAt ?? null, reports, adopted };
  if (adopted) return { ...base, ready: true, waiting: null };
  const bound = Date.parse(lease.boundAt ?? lease.createdAt);
  // Bounded for every launch, reporting or not (see CONTINUE_ADOPTION_GRACE_MS).
  if (!Number.isFinite(bound) || now - bound >= CONTINUE_ADOPTION_GRACE_MS) return { ...base, ready: true, waiting: null };
  if (reports) return { ...base, ready: false, waiting: 'not_adopted' };
  const shared = host.some((r) => r.scopeId !== lease.scopeId && r.accountId === lease.accountId);
  if (engine === 'claude' && !shared && (await usageFiledSince(db, scope.hostId, lease.accountId, bound))) return { ...base, ready: true, waiting: null };
  return { ...base, ready: false, waiting: 'adoption_grace' };
}

/** A Claude statusline reading of the host filed under `accountId` after `since`: the session's CLI answers on that login. */
async function usageFiledSince(db: PersistenceTransaction, hostId: number, accountId: number, since: number): Promise<boolean> {
  const owner = ownerRuntimeFor(db);
  const rows = owner
    ? owner.state.snapshot().table('claudeUsageSnapshots').by('accountId', accountId)
    : await db.select().from(claudeUsageSnapshots).where(and(eq(claudeUsageSnapshots.accountId, accountId), eq(claudeUsageSnapshots.hostId, hostId)));
  return rows.some((r) => r.hostId === hostId && Date.parse(r.createdAt) > since);
}

/**
 * Whether a turn that failed on `accountId` can go on elsewhere: the engine
 * switches accounts in a running session, the operator chose automatic
 * distribution, and another usable account has room. This is the account
 * policy's side of the split; waiting for a reset stays with the quota policy's
 * `short_auto_resume` / `long_auto_resume`. With the session's `scope` the
 * targets are the ones a switch of exactly that scope would use
 * (`scopeMoveTargets`); without it any proven account with room counts.
 */
export async function poolContinuePossible(db: PersistenceTransaction, engine: Engine, accountId: number, now = Date.now(), scope?: ContinueScope): Promise<boolean> {
  if (!(await readLiveSwitch(db, engine))) return false;
  const state = await poolQuotaState(db, engine, now);
  if (state.policy.mode !== 'auto') return false;
  if (!scope) return poolMoveTargets(state, accountId).length > 0;
  return (await scopeMoveTargets(db, engine, state, { ...scope, fromAccountId: accountId })).targets.length > 0;
}

/** The pool decides a recovery of `accountId` rather than that account alone. */
function pooled(state: PoolQuotaState, accountId: number): boolean {
  return state.policy.mode === 'auto' && state.accounts.some((a) => a.usable && a.id !== accountId);
}

/**
 * Whether the recovery of a turn that failed on `accountId` follows the pool:
 * an engine with live switching, the `auto` account policy and another usable
 * account. Then the reset of `accountId` is not a time to wait for by itself;
 * `quotaRecoveryGate` produces the wait.
 */
export async function poolRecoveryApplies(db: PersistenceTransaction, engine: Engine, accountId: number, now = Date.now()): Promise<boolean> {
  return (await readLiveSwitch(db, engine)) && pooled(await poolQuotaState(db, engine, now), accountId);
}

/**
 * Whether a watchdog stamped with a quota interruption may keep running. Where
 * the pool decides the recovery (`poolRecoveryApplies`) the auto-resume switch
 * of the account it failed on says nothing: the session goes on elsewhere, and
 * `quotaRecoveryGate` produces any wait. Otherwise that account's quota policy
 * decides, as before. (Incident 2026-11-30: a supervisor watchdog was blocked
 * `quota_policy_disabled` one second after a drain moved its session.)
 */
export async function watchdogQuotaAllowed(
  db: PersistenceTransaction,
  engine: Engine,
  row: { quotaAccountId: number | null; quotaWindow: string | null; quotaStopId: string | null },
): Promise<boolean> {
  if (!row.quotaAccountId) return true;
  if (await poolRecoveryApplies(db, engine, row.quotaAccountId)) return true;
  return quotaRecoveryAllowed(db, engine, row.quotaAccountId, row.quotaWindow, !!row.quotaStopId);
}

export type QuotaGate =
  | { stop: string }
  /** `reset_at`: the reset the wait is for, when `wait_until` is only the next look. */
  | { wait_until: string; reason: 'quota_wait' | 'quota_switch_wait'; reset_at?: string }
  | { ready: true; account_id: number | null; account_label: string | null };

/**
 * When an interrupted session may go on. The account it failed on is where the
 * interruption was observed, not where the recovery has to happen:
 *
 * - The session now runs on a usable account with room (its live switch is
 *   committed), the account it failed on has room again, or the session is gone
 *   and a new launch would get an account with room: ready.
 * - Another account has room but the session has not moved yet: look again
 *   shortly, for at most `QUOTA_SWITCH_WAIT_MS` after `switchSince`.
 * - No usable account has room: wait for the earliest one to get it back
 *   (+60 s), where the quota policy of that account lets a recovery wait for
 *   its window.
 *
 * Other engines, the manual account policy and a pool of one account keep the
 * gate of the single account (`quotaResumeGate`). The native-session fence and
 * the attempt budget are the same on every path.
 */
export async function quotaRecoveryGate(
  db: PersistenceTransaction,
  input: {
    engine: Engine;
    quota: Pick<QuotaRecovery, 'account_id' | 'native_session_id' | 'reset_at' | 'attempts' | 'attempt_at'> & { window: string | null };
    /** An operator resumed the stop: the auto-resume switches do not apply (quotaRecoveryAllowed). */
    override?: boolean;
    target: { lastUpstreamSessionId: string | null; continuity: string | null } | undefined;
    /** The target's current session, when it has one that has not ended. */
    session: { providerAccountId: number | null; endedAt: string | null } | null | undefined;
    /** Since when the session's switch is awaited (null: the marker's time decides). */
    switchSince?: string | null;
    /**
     * The running session's host and lease. With it a switch is only waited
     * for where this scope can really switch (`scopeMoveTargets`), and a moved
     * session goes on only once it uses the new login (`continueAdoption`).
     * Without it (legacy callers) the agent row decides, as before.
     */
    scope?: ContinueScope | null;
    now: number;
  },
): Promise<QuotaGate> {
  const { engine, quota: q, now } = input;
  if (input.target?.lastUpstreamSessionId !== q.native_session_id || input.target.continuity !== 'native')
    return { stop: 'quota_native_session_changed' };
  const single = async (): Promise<QuotaGate> => {
    const gate = quotaResumeGate(await quotaSnapshot(db, q.account_id, engine, now), q.window, q.reset_at, q.attempts, q.attempt_at, now, input.override === true);
    if ('stop' in gate) return { stop: gate.stop! };
    if ('wait_until' in gate) return { wait_until: gate.wait_until!, reason: 'quota_wait' };
    return { ready: true, account_id: q.account_id, account_label: null };
  };
  /**
   * Null when the session may go on on `accountId` it was moved to; else the
   * wait for its native adoption, which ends no later than the switch wait
   * (then the reset of the failed account decides, as for a late switch).
   */
  const movedAdoption = async (accountId: number): Promise<QuotaGate | null> => {
    if (!input.scope) return null;
    const adoption = await continueAdoption(db, engine, input.scope, now);
    // The scope's binding is the authority: an agent row that is ahead of (or
    // behind) the lease is no switch the session made.
    if (adoption && adoption.account_id !== accountId) {
      // Bounded like any wait for a switch: after it the failed account's own gate decides.
      const since = Date.parse(input.switchSince ?? '');
      if (Number.isFinite(since) && now - since >= QUOTA_SWITCH_WAIT_MS) return single();
      return { wait_until: new Date(now + QUOTA_SWITCH_POLL_MS).toISOString(), reason: 'quota_switch_wait' };
    }
    // No live lease (a session registered without one, or one that just lost it): the agent row decides, as before.
    if (!adoption) return null;
    if (adoption.ready) return null;
    const since = Date.parse(adoption.bound_at ?? '');
    if (Number.isFinite(since) && now - since >= QUOTA_SWITCH_WAIT_MS) {
      const gate = await single();
      if ('wait_until' in gate) return gate;
      // The failed account has room again: going on is right whichever login the CLI holds.
      return 'ready' in gate ? null : gate;
    }
    return { wait_until: new Date(now + QUOTA_SWITCH_POLL_MS).toISOString(), reason: 'quota_switch_wait' };
  };
  if (q.window === AUTH_SWITCH_WINDOW) {
    // After a rejected login there is no reset to wait for: the session goes
    // on once its scope runs on another usable account with room and uses
    // that login; otherwise the one continuation ends without a delivery.
    const session = input.session && !input.session.endedAt ? input.session : null;
    if (!session) return { stop: 'auth_session_ended' };
    const state = await poolQuotaState(db, engine, now);
    const moved = session.providerAccountId && session.providerAccountId !== q.account_id
      ? poolHeadroom(state).find((a) => a.id === session.providerAccountId)
      : undefined;
    const adoption = moved ? await movedAdoption(moved.id) : null;
    if (moved && !adoption) {
      const attempt = quotaAttemptGate(q.attempts, q.attempt_at, now);
      if ('stop' in attempt) return { stop: attempt.stop! };
      if ('wait_until' in attempt) return { wait_until: attempt.wait_until!, reason: 'quota_wait' };
      return { ready: true, account_id: moved.id, account_label: moved.label };
    }
    const since = Date.parse(input.switchSince ?? '');
    if (Number.isFinite(since) && now - since >= QUOTA_SWITCH_WAIT_MS) return { stop: 'auth_switch_late' };
    if (adoption && 'wait_until' in adoption) return adoption;
    return { wait_until: new Date(now + QUOTA_SWITCH_POLL_MS).toISOString(), reason: 'quota_switch_wait' };
  }
  if (!(await readLiveSwitch(db, engine))) return single();
  const state = await poolQuotaState(db, engine, now);
  if (state.accounts.find((account) => account.id === q.account_id)?.policy.unlimited)
    return { stop: 'quota_policy_disabled' };
  const usable = state.accounts.filter((a) => a.usable);
  if (!pooled(state, q.account_id)) {
    // An operator's resume under the manual policy asks for the switch itself
    // (reason `admin`): once that is committed, the session goes on there.
    const session = input.session && !input.session.endedAt ? input.session : null;
    const moved = input.override && session?.providerAccountId && session.providerAccountId !== q.account_id
      ? poolHeadroom(state).find((a) => a.id === session.providerAccountId)
      : undefined;
    if (moved) {
      const adoption = await movedAdoption(moved.id);
      if (adoption) return adoption;
      const attempt = quotaAttemptGate(q.attempts, q.attempt_at, now);
      if ('stop' in attempt) return { stop: attempt.stop! };
      if ('wait_until' in attempt) return { wait_until: attempt.wait_until!, reason: 'quota_wait' };
      return { ready: true, account_id: moved.id, account_label: moved.label };
    }
    return single();
  }
  const headroom = poolHeadroom(state);
  const live = !!input.session && !input.session.endedAt;
  const bound = live ? (input.session!.providerAccountId ?? null) : null;
  const moved = bound !== null && bound !== q.account_id ? headroom.find((a) => a.id === bound) : undefined;
  const recovered = headroom.find((a) => a.id === q.account_id);
  if (moved && !recovered) {
    // The agent row follows the switch commit; the running CLI may still
    // hold the old login (a lost commit answer, a blocked credential write).
    const adoption = await movedAdoption(moved.id);
    if (adoption) return adoption;
  }
  if (moved || recovered || (!live && headroom.length)) {
    const attempt = quotaAttemptGate(q.attempts, q.attempt_at, now);
    if ('stop' in attempt) return { stop: attempt.stop! };
    if ('wait_until' in attempt) return { wait_until: attempt.wait_until!, reason: 'quota_wait' };
    const account = moved ?? (live ? recovered : undefined);
    return { ready: true, account_id: account?.id ?? null, account_label: account?.label ?? null };
  }
  const switchable = input.scope
    ? (await scopeMoveTargets(db, engine, state, { ...input.scope, fromAccountId: q.account_id })).targets.length > 0
    : poolMoveTargets(state, q.account_id).length > 0;
  if (switchable) {
    // The policy moves the scope (Claude at once, a restart engine at an idle point); the session is
    // still bound to the account it failed on (or to another full one).
    const since = Date.parse(input.switchSince ?? state.accounts.find((a) => a.id === q.account_id)?.exhausted?.at ?? '');
    if (Number.isFinite(since) && now - since < QUOTA_SWITCH_WAIT_MS)
      return { wait_until: new Date(now + QUOTA_SWITCH_POLL_MS).toISOString(), reason: 'quota_switch_wait' };
    // The switch is late (a sibling's long turn, a wrapper without live
    // switching). The reset of the failed account decides from here on, but a
    // switch that still comes is not slept through until then.
    const gate = await single();
    if (!('wait_until' in gate) || Date.parse(gate.wait_until) <= now + QUOTA_SWITCH_LATE_POLL_MS) return gate;
    return { wait_until: new Date(now + QUOTA_SWITCH_LATE_POLL_MS).toISOString(), reason: 'quota_wait', reset_at: gate.wait_until };
  }
  if (headroom.length) {
    // Room only on accounts whose login is not proven: nothing moves onto
    // them. The failed account's reset decides; look again soon in case a
    // live check proves one meanwhile.
    const gate = await single();
    if (!('wait_until' in gate) || Date.parse(gate.wait_until) <= now + QUOTA_SWITCH_LATE_POLL_MS) return gate;
    return { wait_until: new Date(now + QUOTA_SWITCH_LATE_POLL_MS).toISOString(), reason: 'quota_wait', reset_at: gate.wait_until };
  }
  // The whole pool is full: the first account to get room back ends the wait,
  // not the one the turn happened to fail on.
  const known = usable.filter((a) => a.available_at !== null);
  const permitted = known.filter((a) => !a.policy.unlimited && (input.override || (a.wait_kind === 'short' ? a.policy.short_auto_resume : a.policy.long_auto_resume)));
  if (!permitted.length) return known.length ? { stop: 'quota_auto_resume_disabled' } : single();
  const due = Math.min(...permitted.map((a) => a.available_at!)) + RESET_MARGIN_MS;
  // A reset that has passed while the reading still says full: look again soon.
  return { wait_until: new Date(Math.max(due, now + RESET_MARGIN_MS)).toISOString(), reason: 'quota_wait' };
}
