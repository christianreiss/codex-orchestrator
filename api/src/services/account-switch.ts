import { and, eq } from 'drizzle-orm';
import { readQuotaExhaustion } from './quota-exhaustion.js';
import { silentUsageHosts, windowNow, type AccountRow } from './account-view.js';
import type { Database } from '../db/client.js';
import { providerAccounts, providerAccountSessions } from '../db/schema.js';
import { ApiError, ConflictError, NotFoundError, ServiceUnavailableError } from '../http/errors.js';
import type { Keyring } from '../security/keyring.js';
import { nowIso } from '../util/timestamp.js';
import type { Engine } from '../util/engine.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { isLiveLease, ownedAccount, ownedAccountUsable } from '../control-plane/streams/provider-leases.js';
import { patchCanonicalPayload } from '../control-plane/streams/canonical-state.js';
import { pickLaunchAccount, projectPool } from '../control-plane/streams/provider-pool.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { appendAuditLog, persistAuditLog } from './audit-log.js';
import { wsPublisher } from '../ws/publisher.js';
import { accountScore, quotaWindowScore, releasedReserve, reservePercentOf } from './account-selection.js';
import { emulationBlocks } from './quota-emulation.js';
import { grokPoolWindow, type GrokUsageWindow } from './grok-usage.js';
import { ProviderAccountsService } from './provider-accounts.js';
import { readQuotaLimits } from './quota-limits.js';
import { checkTargetReading } from './account-switch/target-reading.js';
import { AccountPauseRounds, type PauseReportState, type PauseScopeView } from './account-switch/pause.js';
import {
  SWITCH_TARGET_RULES,
  accountCeiling,
  accountPolicyKey,
  parseStoredPolicy,
  policyCeiling,
  poolHeadroomTarget,
  poolRecommendation,
  readAccountPolicy,
  readLiveSwitch,
  rebalanceMove,
  rebalanceTarget,
  scopeSwitchModes,
  SWITCH_MODES_ARMING_MS,
  ALWAYS_LIVE_SWITCH_ENGINES,
  decodeSwitchModes,
  encodeSwitchModes,
  drainOf,
  drainReached,
  selectForLaunch,
  switchUrgent,
  drainPulls,
  type AccountPolicy,
  type PolicyCandidate,
  type PoolRecommendation,
  type SwitchMode,
} from './account-policy.js';
import { drainMaxTarget, drainViews, readStoredDrains, settleDrains, startAutoDrain, weeklyScore, type DrainView } from './account-drain.js';
import { effectiveReserve } from './account-drain/store.js';
import { isFleetEngineEnabled } from './engine-switch.js';
import { accountUsable, type ProofGap } from './account-proof.js';
import { accountHasMythos, scopeRequiresMythos } from './model-entitlements.js';
import type { AccountProver, LiveProofResult } from './account-live-proof.js';

type Lease = typeof providerAccountSessions.$inferSelect;
/**
 * Who asked for a switch. `policy` and `drain` requests are re-derived on
 * every pass; the others stand. `unusable` is the policy's urgent move off a
 * bound account that cannot carry on (any mode, no dwell, proven target only):
 * re-derived like `policy`, but never withdrawn by the manual policy. `model`
 * is the same kind of move off a bound account that may not serve the model
 * the scope runs (Claude Mythos on an account without the CVP flag), onto an
 * account that may (`claudeMythosRule`).
 */
export type SwitchReason = 'policy' | 'drain' | 'unusable' | 'model' | 'admin' | 'host' | 'agent';
const derived = (reason: string | null | undefined) => reason === 'policy' || reason === 'drain' || reason === 'unusable' || reason === 'model';

export { readLiveSwitch };

const UNSUPPORTED = 'account_switch_unsupported_engine';
const unsupported = () =>
  new ConflictError(
    'Live account switching is not available for this engine or this launch; the next launch uses the pool policy',
    UNSUPPORTED,
  );

export interface SwitchDirective {
  account_id: number;
  account_label: string;
  /** The provider's own e-mail of the target (null: unknown), for a sign-in prompt naming the account. */
  account_email: string | null;
  binding_generation: number;
  reason: SwitchReason;
  requested_at: string | null;
  /**
   * False when the account the scope is leaving is paused or no longer
   * verified. The server will not confirm that account's credentials any more,
   * so the wrapper must not wait for that confirmation before it switches.
   */
  bound_account_usable: boolean;
  /**
   * The move cannot wait for the next launch: an explicit request, or the
   * account being left is unusable or at the policy ceiling. A scope that can
   * only restart its backend acts on urgent directives only.
   */
  urgent: boolean;
  /**
   * How the scope switches (Codex, Grok, Kimi only): `live` when every launch
   * of the scope can adopt credentials in place, otherwise `restart`.
   */
  mode?: SwitchMode;
}

interface PolicyScope {
  host_id: number;
  scope_id: string;
  account_id: number;
  binding_generation: number;
  bound_at: string | null;
  bound_reason: string | null;
  previous_account_id: number | null;
  switch_modes: SwitchMode[];
  /** A lease of the scope runs Claude Mythos (`scopeRequiresMythos`): only CVP-verified targets. */
  requires_mythos: boolean;
  account_switch: Pick<SwitchDirective, 'account_id' | 'reason' | 'requested_at'> | null;
  /** The row this view was read from: what a policy write must still find. */
  basis: ScopeBasis;
}

export interface PoolAccount {
  id: number;
  label: string;
  email: string | null;
  state: string;
  /**
   * The head is verified and, for Grok/Kimi, the central refresher has not
   * ended at `login_required`: the stored verdict that lets a BOUND account
   * carry on. A move TARGET needs `proven` as well.
   */
  verified: boolean;
  /** The login is proven to work right now (services/account-proof.ts): required of every move target. */
  proven: boolean;
  /** Why it is not proven (null when proven). */
  proof_gap: ProofGap | null;
  short_used_percent: number | null;
  short_resets_at: string | null;
  weekly_used_percent: number | null;
  weekly_resets_at: string | null;
  /** When the newest usage reading of the account was taken (null: never). */
  fetched_at: string | null;
  /** The pool score with the quota reserve added (`PoolPosition.score`): what every ceiling compares. */
  score: number | null;
  /** The raw pool score (`PoolPosition.used`): what agents and people are told is used (absent: `score`). */
  used?: number | null;
  /**
   * The quota reserve that counts, 0-50: `provider_accounts.reserve_percent`,
   * or 0 while an overdrive drain runs on the account (`effectiveReserve`).
   * Absent: 0.
   */
  reserve_percent?: number;
  /** The configured reserve, also while an overdrive drain suspends it (absent: `reserve_percent`). */
  reserve_configured_percent?: number;
  /** The reserve is shrinking ahead of the weekly reset (`releasedReserve`). */
  reserve_releasing?: boolean;
  emulation_blocked: boolean;
  /** Unlimited by quota policy: no window to save, so no reset to order by. */
  unlimited: boolean;
  active_sessions: number;
  last_selected_at: string | null;
  /** The provider refused a turn with its usage limit: full until then (absent or null: not marked). */
  exhausted_until?: string | null;
  /** The provider plan's name while it is trusted for target rules (`SWITCH_TARGET_RULES`); null: unknown. */
  plan?: string | null;
  /** Claude: marked CVP-verified, so it may serve Mythos (`claudeMythosRule`); false elsewhere. Absent: false. */
  cvp_verified?: boolean;
}

/**
 * Live Claude scopes that run Mythos (`scopeRequiresMythos`) and that no other
 * account may take, counted per bound account: no other account is marked
 * CVP-verified and proven (`claudeMythosRule`). Host-0 leases are no scopes.
 * Snapshot reads only.
 */
export function mythosHeldScopes(
  snapshot: OwnerStateSnapshot,
  engine: Engine,
  targets: readonly { id: number; cvp_verified: boolean; proven: boolean }[],
): Map<number, number> {
  const held = new Map<number, number>();
  if (engine !== 'claude') return held;
  const groups = new Map<string, Lease[]>();
  for (const row of snapshot.table('providerAccountSessions').by('engine', engine)) {
    if (row.hostId <= 0 || !isLiveLease(row)) continue;
    const key = `${row.hostId}\u0000${row.scopeId}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    if (!scopeRequiresMythos(snapshot, engine, group)) continue;
    const bound = group[0]!.accountId;
    if (targets.some((a) => a.id !== bound && a.cvp_verified && a.proven)) continue;
    held.set(bound, (held.get(bound) ?? 0) + 1);
  }
  return held;
}

/** How long a plan reading keeps deciding target rules after its last successful fetch. */
export const SWITCH_PLAN_TRUST_MS = 24 * 3_600_000;

/** A listed plan's name while it is recent enough for a target rule; one failed poll does not discard it. */
export function trustedPlan(plan: { name: string | null; observed_at: string | null } | null | undefined, now: number): string | null {
  const at = plan?.observed_at ? Date.parse(plan.observed_at) : NaN;
  return plan?.name && Number.isFinite(at) && now - at <= SWITCH_PLAN_TRUST_MS ? plan.name : null;
}

/**
 * Server notice for every agent whose scope moved accounts: names the new and
 * the previous account with their usage so the agent keeps working instead of
 * reacting to a quota figure that suddenly dropped.
 */
export function accountSwitchNoticeContent(
  engine: Engine,
  from: PoolAccount | undefined,
  to: PoolAccount | undefined,
  reason: string | null,
  /** `in_place`: a restart-capable launch (Kimi) took the new login without restarting its backend. */
  mode: SwitchMode | 'in_place' = 'live',
  /**
   * The new account's drain target while it is drained on purpose
   * (`PoolRecommendation.drain_target_percent`): its high usage is then
   * expected, and saying so here keeps the agent from raising a false alarm.
   */
  drainTargetPercent: number | null = null,
): string {
  const usage = (a: PoolAccount | undefined) => {
    if (!a) return 'usage unknown';
    const parts = [
      a.short_used_percent === null ? null : `5h ${Math.round(a.short_used_percent)}%`,
      a.weekly_used_percent === null ? null : `weekly ${Math.round(a.weekly_used_percent)}%`,
    ].filter(Boolean);
    return parts.length ? parts.join(', ') : 'no usage reading yet';
  };
  const name = (a: PoolAccount | undefined, id: string) => (a ? `${a.label} (#${a.id})` : id);
  return `ACCOUNT/1 switched: this ${engine} session now runs on ${name(to, 'the new account')}, ${usage(to)}; previously ${name(from, 'the old account')}, ${usage(from)}. Reason: ${reason ?? 'unspecified'}. ${drainTargetPercent === null ? '' : `${name(to, 'The new account')} is being drained to ${drainTargetPercent}% weekly usage on purpose, so its high usage is expected and no reason to stop. `}${mode === 'restart' ? 'The wrapper restarted the session backend at an idle point and resumed the conversation' : mode === 'in_place' ? 'The wrapper switched in place: the running session backend took the new login without a restart' : 'The wrapper rewrote the login right away; the next model request uses it (a request already in flight finishes on the old login)'}; keep working. Quota figures now refer to the new account, and the first request rebuilds the prompt cache. Use account_status for the pool.`;
}

/** Where one listed account stands in its engine's pool (`/admin/accounts` `pool`). */
export interface PoolPosition {
  /**
   * The score every ceiling compares: `used` plus the account's quota reserve
   * (`reservedScore`, at most 100). Equal to `used` without a reserve.
   */
  score: number | null;
  /** max(short, weekly) used percent; a passed reset is no reading, unlimited is 0, an emulated block or a provider refusal is 100. What people read. */
  used: number | null;
  /** The account's quota reserve that counts (0-50): points kept for the operator's own use. */
  reserve_percent: number;
  /** The reserve is shrinking ahead of the weekly reset (`releasedReserve`): `reserve_percent` is below the one given. */
  reserve_releasing: boolean;
  /** The short and weekly window as scored (null without a current reading), for pool averages. */
  short: number | null;
  weekly: number | null;
  /** Enabled and verified: the account can take new work and live switches. */
  usable: boolean;
  emulation_blocked: boolean;
  /** Until when the provider's own usage-limit refusal holds (null: not marked). */
  exhausted_until: string | null;
}

/** The fields of a `ProviderAccountsService.list()` row that decide its pool position. */
export interface PoolPositionInput {
  /** Grok scores its one billing window (`usage.current_window`); absent: the short and weekly fields. */
  engine?: string;
  state: string;
  verification_state: string;
  usage: object;
  quota_policy?: { unlimited?: boolean } | null;
  quota_snapshot?: { short?: Parameters<typeof emulationBlocks>[0] } | null;
  /** The account's exhaustion marker (`quota-exhaustion.ts`), when one is on record. */
  quota_exhausted?: { until: string } | null;
  /** Grok/Kimi central refresh state; `login_required` makes the account unusable. */
  refresh_state?: string | null;
  /** The account's quota reserve (`provider_accounts.reserve_percent`); absent: none. */
  reserve_percent?: number | null;
  /** The engine policy's `reserve_release_hours`: the reserve shrinks to its floor over these hours before the weekly reset. Absent: no release. */
  reserve_release_hours?: number | null;
  /** The engine policy's `reserve_floor_percent`: the points of the reserve the release never frees. Absent: 0. */
  reserve_floor_percent?: number | null;
}

/**
 * The verdict a listed account counts with in the pool. The list shows the
 * newest credential's verdict when the head pointer is empty; a launch or a
 * switch commit can serve only the head (`ownedAccountUsable`), so without
 * one the account counts as not verified.
 */
export function headVerdict(snapshot: OwnerStateSnapshot, account: { id: number; verification_state: string }): string {
  return snapshot.accounts.get(account.id)?.payloadId ? account.verification_state : 'pending';
}

/**
 * The single scoring rule of the pool, shared by the policy, live switching,
 * agent warnings and the admin list, so they never disagree about an account.
 */
export function poolPosition(account: PoolPositionInput, now: number): PoolPosition {
  const usage = account.usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const unlimited = account.quota_policy?.unlimited === true;
  // An emulated budget that blocks managed work makes the account full
  // for the policy: running scopes move away and nothing moves onto it.
  const blocked = !unlimited && emulationBlocks(account.quota_snapshot?.short);
  const short = quotaWindowScore(num(usage.short_used_percent), str(usage.short_resets_at), now);
  // Grok's billing window is its long window (operator decision 6); only a
  // weekly period counts as the weekly one, a monthly one scores unlabelled.
  const billing = account.engine === 'grok' ? grokPoolWindow(usage.current_window as GrokUsageWindow | null | undefined, now) : null;
  const weekly = billing ? billing.weekly : quotaWindowScore(num(usage.weekly_used_percent), str(usage.weekly_resets_at), now);
  // The provider refused a turn on this account with its usage limit. That
  // outranks every reading, which only repeats the last successful response.
  const until = account.quota_exhausted?.until;
  const exhausted = !unlimited && !!until && Date.parse(until) > now;
  // The reserve shrinks before a proven weekly reset; a monthly Grok period has none (`grokPoolWindow`).
  const weeklyResetsAt = billing ? billing.weekly_resets_at : str(usage.weekly_resets_at);
  const reserve = releasedReserve(account.reserve_percent, { weeklyResetsAt, releaseHours: account.reserve_release_hours, floor: account.reserve_floor_percent, now });
  const { used, score } = accountScore({ windows: [short, billing ? billing.score : weekly], unlimited, full: blocked || exhausted, reserve });
  return {
    score,
    used,
    reserve_percent: reserve,
    reserve_releasing: reserve < reservePercentOf(account.reserve_percent),
    short,
    weekly,
    usable: accountUsable({ state: account.state, verificationState: account.verification_state, refreshState: account.refresh_state ?? null }),
    emulation_blocked: blocked,
    exhausted_until: exhausted ? until : null,
  };
}

/**
 * How long after a live switch a reading is checked against the other accounts'
 * windows while the bound account has no window of its own to compare with,
 * and how long a reading refused as another account's has to keep arriving
 * before it is believed after all.
 */
export const SWITCH_STALE_READING_MS = 30 * 60_000;

/**
 * After a live switch Claude Code's statusline keeps showing the rate limits of
 * the last response, which the previous account served, while the reporter
 * already files them under the new binding. A reading is another account's
 * when its reset matches that account's current window and not the bound
 * account's own: reset times identify an account's window. While the bound
 * account has a running window on record, that holds however long ago the
 * switch was (a session can sit on its last response for hours). Without one
 * there is nothing to contradict the report, so it is only doubted for the
 * first half hour after the switch.
 */
export function staleSwitchReading(
  report: { short_resets_at: string | null; weekly_resets_at: string | null },
  boundAt: string | null | undefined,
  bound: Pick<PoolAccount, 'short_resets_at' | 'weekly_resets_at'> | undefined,
  others: Pick<PoolAccount, 'short_resets_at' | 'weekly_resets_at'>[],
  now: number,
): boolean {
  const at = boundAt ? Date.parse(boundAt) : NaN;
  const justSwitched = Number.isFinite(at) && now - at <= SWITCH_STALE_READING_MS;
  const same = (a: string | null | undefined, b: string | null | undefined) => {
    if (!a || !b) return false;
    const x = Date.parse(a);
    const y = Date.parse(b);
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 60_000;
  };
  const window = (key: 'short_resets_at' | 'weekly_resets_at') => {
    const reset = report[key];
    if (!reset || same(reset, bound?.[key])) return false;
    const own = bound?.[key] ? Date.parse(bound[key] as string) : NaN;
    if (!justSwitched && !(Number.isFinite(own) && own > now)) return false;
    return others.some((o) => same(reset, o[key]));
  };
  return window('weekly_resets_at') || window('short_resets_at');
}

/**
 * Readings refused as another account's, by account and reset times. The
 * refusal rests on what is stored, and what is stored can itself be wrong
 * (two accounts whose first readings were filed crosswise would refuse each
 * other's true readings until the windows end). A stale statusline stops
 * repeating itself with the session's next response; a reading that keeps
 * arriving for `SWITCH_STALE_READING_MS` is therefore taken as the truth.
 */
const refusedReadings = new Map<string, { since: number; last: number }>();
const REFUSED_READING_GAP_MS = 15 * 60_000;

function refusedLongEnough(key: string, now: number): boolean {
  if (refusedReadings.size > 2000) {
    for (const [k, v] of refusedReadings) if (now - v.last > REFUSED_READING_GAP_MS) refusedReadings.delete(k);
  }
  const seen = refusedReadings.get(key);
  if (!seen || now - seen.last > REFUSED_READING_GAP_MS) {
    refusedReadings.set(key, { since: now, last: now });
    return false;
  }
  seen.last = now;
  if (now - seen.since < SWITCH_STALE_READING_MS) return false;
  refusedReadings.delete(key);
  return true;
}

/** How long an operator, host or agent request may wait for its scope before it is withdrawn. */
export const SWITCH_REQUEST_TTL_MS = 24 * 3_600_000;

/**
 * A move onto a login the provider rejects within this long is rolled back to
 * the account the scope ran on before (when that one is usable and proven).
 */
export const ROLLBACK_WINDOW_MS = 15 * 60_000;

/** Recent withdrawals and blocked moves per scope, for the console (in memory). */
const recentWithdrawals = new Map<string, { withdrawn: string; at: string; to_account_id: number | null; requested_reason: string | null; proof_gap: string | null }>();
const SCOPE_NOTE_MS = 6 * 3_600_000;
const scopeKeyOf = (engine: string, hostId: number, scopeId: string) => `${engine}:${hostId}:${scopeId}`;

/** Unfinished credential writes already audited (host, engine, scope, binding generation). */
const unfinishedWrites = new Set<string>();

/**
 * Which agent rows move with a scope's switch. Agent sessions record their
 * provider account for quota notices, quota_get and the quota continuation.
 * One bound through a live lease of this scope (`provider_session_id`,
 * migration 0161) moves with it, so a Grok or Kimi launch (one scope each)
 * takes only its own sessions along. One without that record carries no
 * scope, so it moves only when no other live scope of this host and engine
 * still uses the previous account; otherwise it heals on its next
 * registration. `leases` are the host's live leases of the engine BEFORE the
 * move. A replay (`repair`) moves the rows of this scope that are not on the
 * target yet, and rows without a lease record only when they are still on the
 * scope's previous account.
 */
function recentOf(engine: string, row: Lease) {
  const note = recentWithdrawals.get(scopeKeyOf(engine, row.hostId, row.scopeId));
  return note && Date.now() - Date.parse(note.at) <= SCOPE_NOTE_MS ? note : null;
}

function agentRowFilter(leases: readonly Lease[], scopeId: string, from: number | null, target: number, repair: boolean) {
  const own = new Set(leases.filter((r) => r.scopeId === scopeId).map((r) => r.id));
  const live = new Set(leases.map((r) => r.id));
  const shared = from !== null && leases.some((r) => r.scopeId !== scopeId && r.accountId === from);
  return (r: { providerSessionId: string | null; providerAccountId: number | null }) => {
    if (r.providerAccountId === target) return false;
    if (r.providerSessionId && live.has(r.providerSessionId)) return own.has(r.providerSessionId) && (repair || r.providerAccountId === from);
    if (from === null || r.providerAccountId !== from) return false;
    return !shared;
  };
}

const generationOf = (row: Pick<Lease, 'bindingGeneration'>) => row.bindingGeneration ?? 1;

/** Identifies one switch request: asking again for the same account is another request. */
const requestKey = (row: Pick<Lease, 'desiredAccountId' | 'desiredReason' | 'desiredAt'>) =>
  JSON.stringify([row.desiredAccountId ?? null, row.desiredReason ?? null, row.desiredAt ?? null]);

/** The scope state a decision was made on. A write that names it fails (`account_switch_stale`) once any part changed. */
interface ScopeBasis {
  accountId: number;
  generation: number;
  /** `requestKey` of the pending request (or of none). Absent: whatever is pending may be replaced. */
  request?: string;
}
const basisOf = (row: Lease): ScopeBasis => ({ accountId: row.accountId, generation: generationOf(row), request: requestKey(row) });

/** Bound accounts without a proven target already raised (engine, host, scope, account), with when. */
const blockedMoves = new Map<string, number>();
/** The bound account's proof gap when its move was blocked (scope view). */
const blockedGaps = new Map<string, ProofGap | null>();
/**
 * Why a move off an unusable bound account was blocked: no proven target at
 * all, or (Claude) proven accounts exist but none is CVP-verified while the
 * scope runs Mythos (`claudeMythosRule`).
 */
export type BlockedMoveReason = 'bound_account_unusable' | 'mythos_target_unavailable';
const blockedReasons = new Map<string, BlockedMoveReason>();
/** Renewing, checking and reading an account the operator waits for takes longer than a bare check. */
const DEMAND_TIMEOUT_MS = 25_000;
const BLOCKED_MOVE_REPEAT_MS = 6 * 3_600_000;

const EXPLICIT_REASONS: ReadonlySet<SwitchReason> = new Set(['admin', 'host', 'agent']);
const unproven = (gap: ProofGap | null | 'live_check_failed', live?: LiveProofResult) =>
  new ConflictError(
    'The target account\'s login is not proven to work right now; nothing moved',
    'account_switch_target_unproven',
    { proof_gap: gap, ...(live ? { live_check: live.code, ...(live.reason ? { live_reason: live.reason } : {}) } : {}) },
  );

export interface AccountSwitchOptions {
  /**
   * Live proof of a target (services/account-live-proof.ts). Without it an
   * unproven target of an explicit request is refused outright.
   */
  prover?: AccountProver;
}

export class AccountSwitchService {
  private readonly accounts: ProviderAccountsService;
  /** Pause rounds: the quiet moment a switch needs, made on request. */
  private readonly pauses: AccountPauseRounds;
  private readonly prover: AccountProver | undefined;
  /** Per engine the account new launches go to, as `checkNextLaunch` last saw it. */
  private readonly nextLaunch = new Map<Engine, number>();
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    options: AccountSwitchOptions = {},
  ) {
    this.accounts = new ProviderAccountsService(db, keyring);
    this.pauses = new AccountPauseRounds(db);
    this.prover = options.prover;
  }

  /** A session's report in a pause round (`POST /auth/sessions/pause`). */
  reportPause(input: { hostId: number; engine: Engine; sessionId: string; state: PauseReportState; round?: string; reason?: string | null }) {
    return this.pauses.report(input);
  }

  /** When the policy worker should look at this engine's pause rounds again (0: nothing waits). */
  pauseNextAt(engine: Engine): number {
    return this.pauses.nextAt(engine);
  }

  private async leases(filter: { hostId?: number; engine: Engine; scopeId?: string }): Promise<Lease[]> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return owner.state
      .snapshot()
      .table('providerAccountSessions')
      .by(filter.hostId === undefined ? 'engine' : 'hostId', filter.hostId ?? filter.engine)
      .filter(
        (r) =>
          r.engine === filter.engine &&
          (filter.hostId === undefined || r.hostId === filter.hostId) &&
          (filter.scopeId === undefined || r.scopeId === filter.scopeId) &&
          isLiveLease(r),
      );
  }

  /** Every account of the engine with its quota position (no credential reads). */
  async pool(engine: Engine, includeLoginEmail = true): Promise<PoolAccount[]> {
    const listed = await this.accounts.list(engine, { includeLoginEmail });
    const drains = await readStoredDrains(this.db, engine);
    const owned = ownerRuntimeFor(this.db).state.snapshot();
    const now = Date.now();
    const releasePolicy = parseStoredPolicy(owned.setting(accountPolicyKey(engine)));
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    // The listed row already carries the effective quota policy and snapshot.
    return listed
      .filter((a) => a.state !== 'removed')
      .map((a) => {
        const usage = a.usage as Record<string, unknown>;
        const verification = headVerdict(owned, a);
        // An active overdrive drain suspends the reserve for scoring and limits; the release before the weekly reset shrinks it.
        const position = poolPosition(
          { ...a, verification_state: verification, reserve_percent: effectiveReserve(a.reserve_percent, drains.find((d) => d.account_id === a.id)), reserve_release_hours: releasePolicy.reserve_release_hours, reserve_floor_percent: releasePolicy.reserve_floor_percent },
          now,
        );
        const billing = a.engine === 'grok' ? grokPoolWindow(usage.current_window as GrokUsageWindow | null | undefined, now) : null;
        return {
          id: a.id,
          label: a.label,
          email: a.provider_email ?? (a.label.includes('@') ? a.label : null),
          state: a.state,
          // The head's verdict, whatever the account state (a paused account
          // keeps reading verified); `state` and `proven` say the rest.
          verified: verification === 'verified' && a.refresh_state !== 'login_required',
          proven: position.usable && a.proven === true,
          proof_gap: position.usable ? (a.proven === true ? null : (a.proof_gap ?? 'never_checked')) : (a.proof_gap ?? 'account_unusable'),
          short_used_percent: num(usage.short_used_percent),
          short_resets_at: str(usage.short_resets_at),
          weekly_used_percent: billing ? billing.weekly : num(usage.weekly_used_percent),
          weekly_resets_at: billing ? billing.weekly_resets_at : str(usage.weekly_resets_at),
          fetched_at: str(usage.fetched_at),
          score: position.score,
          used: position.used,
          reserve_percent: position.reserve_percent,
          reserve_configured_percent: reservePercentOf(a.reserve_percent),
          reserve_releasing: position.reserve_releasing,
          emulation_blocked: position.emulation_blocked,
          unlimited: a.quota_policy?.unlimited === true,
          active_sessions: a.sessions.length,
          last_selected_at: a.last_selected_at,
          exhausted_until: position.exhausted_until,
          plan: trustedPlan(a.plan, now),
          // Claude: may serve Claude Mythos (`claudeMythosRule`); absent: may not.
          ...(a.cvp_verified === true ? { cvp_verified: true } : {}),
        };
      });
  }

  private async label(engine: Engine, id: number): Promise<string> {
    return (await this.identity(engine, id)).label;
  }

  /** The account's label and the provider's own e-mail (null: unknown), for sign-in prompts on hosts. */
  async identity(engine: Engine, id: number): Promise<{ label: string; email: string | null }> {
    try {
      const account = await this.accounts.get(id, engine);
      return { label: account.label, email: account.providerEmail ?? (account.label.includes('@') ? account.label : null) };
    } catch {
      return { label: `#${id}`, email: null };
    }
  }

  async directiveFor(row: Lease | undefined, pool?: PoolAccount[], modes?: readonly SwitchMode[]): Promise<SwitchDirective | null> {
    if (!row?.desiredAccountId || row.desiredAccountId === row.accountId) return null;
    const mode = row.engine === 'claude' || !modes?.length ? undefined : modes.includes('live') ? 'live' : 'restart';
    const accounts = pool ?? (await this.pool(row.engine as Engine));
    const usable = this.usable(accounts, row.accountId);
    const reason = (row.desiredReason as SwitchReason | null) ?? 'admin';
    const who = await this.identity(row.engine as Engine, row.desiredAccountId);
    return {
      account_id: row.desiredAccountId,
      account_label: who.label,
      account_email: who.email,
      binding_generation: generationOf(row),
      reason,
      requested_at: row.desiredAt ?? null,
      bound_account_usable: usable,
      urgent: await this.urgent(row.engine as Engine, reason, usable, accounts.find((a) => a.id === row.accountId)?.score ?? null, row.accountId, row.desiredAccountId),
      ...(mode ? { mode } : {}),
    };
  }

  private async urgent(engine: Engine, reason: string, usable: boolean, score: number | null, boundId: number, targetId: number): Promise<boolean> {
    const policy = await readAccountPolicy(this.db, engine);
    return switchUrgent(reason, usable, score, accountCeiling(policy, boundId, policyCeiling(policy, await this.limitPercent())), drainPulls(policy, boundId, targetId));
  }

  /**
   * The scope-level half of the gate: the modes the live leases of a scope
   * all advertise, or none when the engine's live switching is off. Claude
   * scopes always switch live.
   */
  async scopeModes(engine: Engine, rows: readonly Lease[]): Promise<SwitchMode[]> {
    if (!(await readLiveSwitch(this.db, engine))) return [];
    return scopeSwitchModes(engine, rows);
  }

  /** Whether the scope of a session can be moved while it runs (false: unknown session). */
  async liveForSession(hostId: number, engine: Engine, sessionId: string): Promise<boolean> {
    if (!(await readLiveSwitch(this.db, engine))) return false;
    const rows = await this.leases({ hostId, engine });
    const row = rows.find((r) => r.id === sessionId);
    if (!row) return false;
    return scopeSwitchModes(engine, rows.filter((r) => r.scopeId === row.scopeId)).length > 0;
  }

  /** binding_generation + pending directive for a session (merged into responses). */
  async sessionBinding(hostId: number, engine: Engine, sessionId: string) {
    const rows = await this.leases({ hostId, engine });
    const row = rows.find((r) => r.id === sessionId);
    if (!row) return { binding_generation: null, account_switch: null };
    const modes = engine === 'claude' ? undefined : await this.scopeModes(engine, rows.filter((r) => r.scopeId === row.scopeId));
    // Whether the server counts this lease as able to pause; absent for a
    // lease that never can. A wrapper that can announces itself again when
    // it reads false (a lease the server re-reserved has lost the flag).
    const capable = this.pauses.capable(hostId, engine, sessionId);
    const bound = await this.identity(engine, row.accountId);
    return {
      binding_generation: generationOf(row),
      account_switch: await this.directiveFor(row, undefined, modes),
      ...(capable === null ? {} : { pause_capable: capable }),
      // The bound account, named for a sign-in prompt (additive).
      bound_account_label: bound.label,
      bound_account_email: bound.email,
      // POST /auth/sessions/adopted is available; the generation this lease last reported.
      adoption_report: true,
      adopted_generation: row.adoptedGeneration ?? null,
      // POST /auth/sessions/modes restates `switch_modes` without an acquire.
      modes_restate: true,
    };
  }

  /**
   * A launch restates what it can do on a switch (`POST /auth/sessions/modes`,
   * cxx 0.9.222+): only this lease's `switch_modes` changes (absent or empty:
   * cannot switch). No acquire: the account's last selection, admission, the
   * Grok/Kimi projection and the lease's binding stay as they are. A scope
   * left without a common mode has its pending switch withdrawn
   * (`withdrawUnexecutable`).
   */
  async restateModes(input: { hostId: number; engine: Engine; sessionId: string; switchModes: unknown }): Promise<{ session_id: string; switch_modes: SwitchMode[]; scope_switch_modes: SwitchMode[]; withdrawn: boolean }> {
    const { hostId, engine, sessionId } = input;
    const stored = encodeSwitchModes(input.switchModes);
    const check = (row: Lease | undefined) => {
      if (!row || row.hostId !== hostId || row.engine !== engine || !isLiveLease(row)) throw new NotFoundError('Account session not found');
      return row;
    };
    const owner = ownerRuntimeFor(this.db);
    const scopeId = (await mutateOwnerState(owner, {
      kind: 'provider.session.modes',
      payload: { hostId, engine, sessionId, switchModes: stored },
      prepare({ snapshot, draft, write }) {
        const row = check(snapshot.table('providerAccountSessions').get(sessionId));
        if ((row.switchModes ?? null) !== stored) {
          draft.upsert('providerAccountSessions', { ...row, switchModes: stored });
          write((tx) => tx.update(providerAccountSessions).set({ switchModes: stored }).where(eq(providerAccountSessions.id, sessionId)));
        }
        return row.scopeId as never;
      },
    })) as unknown as string;
    const withdrawn = await this.withdrawUnexecutable(hostId, engine, scopeId, sessionId);
    const rows = await this.leases({ hostId, engine, scopeId });
    return { session_id: sessionId, switch_modes: decodeSwitchModes(stored), scope_switch_modes: await this.scopeModes(engine, rows), withdrawn };
  }

  /**
   * A pending switch of a Codex, Grok or Kimi scope whose launches no longer
   * share a switch mode is a directive nobody executes: it is withdrawn
   * (`provider_account.switch_withdrawn`, `withdrawn: "scope_cannot_switch"`).
   * Claude scopes always switch live. Called after a restatement, an acquire
   * and a release, and by the policy pass (a pending lease whose arming
   * window ran out). True when it withdrew one.
   *
   * Not while a lease without stated modes is younger than the arming window:
   * a cxx 0.9.222 launch acquires without modes (and without
   * `switch_modes_pending`) and states them seconds later, once its switch
   * supervisor runs; withdrawing at its join would drop an operator's switch
   * for nothing. The switch itself stays blocked meanwhile (`scopeSwitchModes`
   * counts such a lease as cannot-switch). `settled` names a lease that just
   * stated its modes explicitly (a restatement), which is not still arming.
   */
  async withdrawUnexecutable(hostId: number, engine: Engine, scopeId: string, settled: string | null = null): Promise<boolean> {
    if (ALWAYS_LIVE_SWITCH_ENGINES.has(engine)) return false;
    const rows = await this.leases({ hostId, engine, scopeId });
    const first = rows[0];
    if (!first?.desiredAccountId || first.desiredAccountId === first.accountId) return false;
    if (scopeSwitchModes(engine, rows).length) return false;
    const now = Date.now();
    const arming = rows.some((r) => r.id !== settled && !r.switchModes && now - Date.parse(r.createdAt) < SWITCH_MODES_ARMING_MS);
    if (arming) return false;
    try {
      await this.updateScope(
        hostId,
        engine,
        scopeId,
        basisOf(first),
        { desiredAccountId: null, desiredReason: null, desiredAt: null },
        this.withdrawal(engine, scopeId, first, 'scope_cannot_switch', 'host', null),
      );
      return true;
    } catch (error) {
      // A concurrent change of the scope decides; the next pass looks again.
      if (error instanceof ConflictError || error instanceof NotFoundError) return false;
      throw error;
    }
  }

  /**
   * A launch's native CLI now runs on the credentials of `generation`
   * (`POST /auth/sessions/adopted`, cxx 0.9.222+). Idempotent: the stored
   * generation only grows. A generation the scope has not reached, or an
   * account that is not the scope's at that generation, is refused (409
   * `account_switch_stale`); a report for an older generation is accepted and
   * changes nothing. The quota and login continuations after a switch wait
   * for this report (`continueAdoption` in quota-pool.ts).
   */
  async recordAdoption(input: { hostId: number; engine: Engine; sessionId: string; accountId: number; generation: number }): Promise<{ adopted_generation: number; binding_generation: number; current: boolean }> {
    const { hostId, engine, sessionId, generation } = input;
    const accountId = (await this.accounts.canonicalId(input.accountId, engine)) ?? input.accountId;
    const now = nowIso();
    const check = (row: Lease | undefined) => {
      if (!row || row.hostId !== hostId || row.engine !== engine || !isLiveLease(row)) throw new NotFoundError('Account session not found');
      const bound = generationOf(row);
      if (generation > bound || (generation === bound && row.accountId !== accountId))
        throw new ConflictError('The reported binding is not this session\'s', 'account_switch_stale', { binding_generation: bound, account_id: row.accountId });
      const next = Math.max(row.adoptedGeneration ?? 0, generation);
      return { row, bound, next, changed: next !== (row.adoptedGeneration ?? null) };
    };
    const owner = ownerRuntimeFor(this.db);
    const result = (await mutateOwnerState(owner, {
      kind: 'provider.session.adopted',
      payload: { hostId, engine, sessionId, accountId, generation },
      prepare({ snapshot, draft, write }) {
        const { row, bound, next, changed } = check(snapshot.table('providerAccountSessions').get(sessionId));
        if (changed) {
          draft.upsert('providerAccountSessions', { ...row, adoptedGeneration: next, adoptedAt: now });
          write((tx) => tx.update(providerAccountSessions).set({ adoptedGeneration: next, adoptedAt: now }).where(eq(providerAccountSessions.id, sessionId)));
        }
        return { bound, next } as never;
      },
    })) as unknown as { bound: number; next: number };
    return { adopted_generation: result.next, binding_generation: result.bound, current: result.next >= result.bound };
  }

  /**
   * A session on `accountId` failed with "Login expired" / 401. A free live
   * check of the account (no refresh spend) settles whether the provider
   * rejects the login; a definitive rejection marks the head failed, and the
   * policy pass that follows moves the scope off it — back to the account it
   * ran on before when the move was less than ROLLBACK_WINDOW_MS ago
   * (`rebalance`). A login the check proves is no account failure (the
   * session's own credentials are stale: adoption, not the account). A check
   * without an answer leaves a contradiction: the stored proof is dropped, so
   * the account stops reading OK until the policy worker's next check.
   */
  async authFailure(input: { hostId: number; engine: Engine; leaseId: string | null; accountId: number; actor?: string | null }): Promise<{ account_rejected: boolean; rolled_back_to: number | null }> {
    const { engine, accountId } = input;
    const live = await this.proveTarget(engine, accountId, 'auth_failure', input.actor ?? null, 'auth_failure');
    const rejected = live.code === 'rejected' || live.code === 'login_required';
    if (live.code === 'unavailable') await this.dropProof(engine, accountId).catch(() => undefined);
    if (!rejected) return { account_rejected: false, rolled_back_to: null };
    await this.evaluate(engine).catch(() => 0);
    if (!input.leaseId) return { account_rejected: true, rolled_back_to: null };
    const row = (await this.leases({ hostId: input.hostId, engine })).find((r) => r.id === input.leaseId);
    const back = row?.desiredAccountId && row.desiredReason === 'unusable' && row.desiredAccountId === row.previousAccountId ? row.desiredAccountId : null;
    return { account_rejected: true, rolled_back_to: back };
  }

  /** Forgets when the account's head was last proven: `never_checked` until a check answers. */
  private async dropProof(engine: Engine, accountId: number): Promise<void> {
    const snapshot = ownerRuntimeFor(this.db).state.snapshot();
    const account = snapshot.accounts.get(accountId);
    const head = account?.payloadId ? snapshot.table('authPayloads').get(account.payloadId) : undefined;
    if (!account || account.engine !== engine || head?.verificationState !== 'verified' || !head.verificationCheckedAt) return;
    await patchCanonicalPayload(this.db, head.id, { verificationCheckedAt: null });
    wsPublisher.publish('accounts.updated', { engine, account_id: accountId });
  }

  /** The scope of a live lease of this host (null: unknown session). */
  async scopeOf(hostId: number, engine: Engine, sessionId: string): Promise<string | null> {
    return (await this.leases({ hostId, engine })).find((r) => r.id === sessionId)?.scopeId ?? null;
  }

  /**
   * When and why the scope of a session was bound to its account
   * (`bound_reason`, null at launch; both null: unknown session), and whether
   * the scope runs Claude Mythos (`poolView` then advises CVP-verified targets only).
   */
  async boundState(hostId: number, engine: Engine, sessionId: string): Promise<{ boundAt: string | null; boundReason: string | null; requiresMythos: boolean }> {
    const rows = await this.leases({ hostId, engine });
    const row = rows.find((r) => r.id === sessionId);
    return row
      ? { boundAt: row.boundAt ?? row.createdAt, boundReason: row.boundReason ?? null, requiresMythos: this.requiresMythos(engine, rows.filter((r) => r.scopeId === row.scopeId)) }
      : { boundAt: null, boundReason: null, requiresMythos: false };
  }

  /** Whether the scope of a live lease of this host runs Claude Mythos (false: unknown lease or no requirement). */
  async leaseRequiresMythos(hostId: number, engine: Engine, leaseId: string | null | undefined): Promise<boolean> {
    if (!leaseId || engine !== 'claude') return false;
    return (await this.boundState(hostId, engine, leaseId)).requiresMythos;
  }

  /**
   * The account a host's usage report is filed under. The number in the report
   * is only a claim: the account comes from a live lease of the reporting host,
   * so a host cannot file a reading for an account it does not run on. A report
   * that names its session is held to that session's binding. One that names
   * only an account (a statusline outside a wrapper launch) needs a live lease
   * of this host on that account, or the account to be the only one there is.
   * A report that names neither stays unattributed, as before account pools.
   */
  async usageReportAccount(
    hostId: number,
    engine: Engine,
    input: { sessionId?: string; accountId?: number; short_resets_at: string | null; weekly_resets_at: string | null },
    now = Date.now(),
  ): Promise<{ accountId?: number } | { ignored: 'stale_account' | 'session_required' }> {
    let boundAt: string | null = null;
    let accountId: number;
    if (input.sessionId !== undefined) {
      const session = await this.accounts.session(hostId, engine, input.sessionId);
      // After a live switch the statusline may still carry the previous
      // account; its reading must not be filed under the new one.
      if (input.accountId !== undefined && input.accountId !== session.accountId) return { ignored: 'stale_account' };
      accountId = session.accountId;
      boundAt = session.boundAt ?? null;
    } else if (input.accountId !== undefined) {
      accountId = input.accountId;
      const held = (await this.leases({ hostId, engine })).filter((row) => row.accountId === accountId);
      if (!held.length) {
        const live = (await this.accounts.list(engine)).filter((a) => a.state !== 'removed');
        if (live.length !== 1 || live[0]!.id !== accountId) return { ignored: 'session_required' };
      }
      boundAt = held.map((row) => row.boundAt ?? null).sort((a, b) => (b ?? '').localeCompare(a ?? ''))[0] ?? null;
    } else {
      return {};
    }
    // The reporter files by binding, but the payload can still be the previous
    // account's last response (same reset times).
    const pool = await this.pool(engine);
    const bound = pool.find((a) => a.id === accountId);
    if (staleSwitchReading(input, boundAt, bound, pool.filter((a) => a.id !== accountId), now)) {
      const minute = (at: string | null) => (at ? Math.round(Date.parse(at) / 60_000) : 0);
      const key = `${engine}:${accountId}:${minute(input.short_resets_at)}:${minute(input.weekly_resets_at)}`;
      if (!refusedLongEnough(key, now)) return { ignored: 'stale_account' };
    }
    return { accountId };
  }

  private usable(pool: PoolAccount[], id: number) {
    const account = pool.find((a) => a.id === id);
    return !!account && account.state === 'enabled' && account.verified;
  }

  /** Whether `id` may be the target of a move: usable and its login proven right now. */
  private proven(pool: PoolAccount[], id: number) {
    const account = pool.find((a) => a.id === id);
    return !!account && this.usable(pool, id) && account.proven;
  }

  private gapOf(pool: PoolAccount[], id: number): ProofGap | null {
    return pool.find((a) => a.id === id)?.proof_gap ?? 'account_unusable';
  }

  /** A synchronous live proof of a move target (≤ ~8 s); without a prover nothing can be proven here. */
  async proveTarget(engine: Engine, accountId: number, trigger: string, actor: string | null, reason = 'switch_target'): Promise<LiveProofResult> {
    if (!this.prover) return { ok: false, code: 'unavailable', reason: 'no live check available here' };
    try {
      // Whoever asks needs the account now, so an expired sign-in is renewed here. Not after a session's
      // sign-in error (that session holds it) and not for a rollback, which must answer at once.
      const demand = reason === 'switch_target' || reason === 'drain_target';
      return await this.prover(engine, accountId, { reason, actor, trigger, ...(demand ? { allowSpend: true, demand, ...(trigger === 'admin' ? { timeoutMs: DEMAND_TIMEOUT_MS } : {}) } : {}) });
    } catch (err) {
      return { ok: false, code: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Writes the same scope columns on every live lease of a scope. */
  private async updateScope(
    hostId: number,
    engine: Engine,
    scopeId: string,
    expect: ScopeBasis,
    changes: Partial<Pick<Lease, 'accountId' | 'bindingGeneration' | 'desiredAccountId' | 'desiredReason' | 'desiredAt' | 'boundAt' | 'boundReason'>>,
    audit: { action: string; details: Record<string, unknown> } | null,
  ): Promise<void> {
    const matches = (rows: Lease[]) => {
      const first = rows[0];
      if (!first) throw new NotFoundError('Account session not found');
      if (first.accountId !== expect.accountId || generationOf(first) !== expect.generation)
        throw new ConflictError('The account binding changed; retry with the current state', 'account_switch_stale');
      if (expect.request !== undefined && requestKey(first) !== expect.request)
        throw new ConflictError('The pending switch changed', 'account_switch_stale');
    };
    const owner = ownerRuntimeFor(this.db);
    const now = nowIso();
    await mutateOwnerState(owner, {
      kind: 'provider.scope.update',
      payload: { hostId, engine, scopeId, changes } as never,
      prepare({ snapshot, draft, write }) {
        const rows = snapshot
          .table('providerAccountSessions')
          .all()
          .filter((r) => r.hostId === hostId && r.engine === engine && r.scopeId === scopeId && isLiveLease(r));
        matches(rows);
        for (const row of rows) draft.upsert('providerAccountSessions', { ...row, ...changes });
        write(async (tx) => {
          await tx
            .update(providerAccountSessions)
            .set(changes)
            .where(
              and(
                eq(providerAccountSessions.hostId, hostId),
                eq(providerAccountSessions.engine, engine),
                eq(providerAccountSessions.scopeId, scopeId),
              ),
            );
          if (audit) await persistAuditLog(tx, { hostId, action: audit.action, details: JSON.stringify(audit.details), createdAt: now });
        });
        return null;
      },
    });
    if (audit?.action === 'provider_account.switch_withdrawn') {
      if (recentWithdrawals.size > 2000) recentWithdrawals.clear();
      const d = audit.details;
      recentWithdrawals.set(scopeKeyOf(engine, hostId, scopeId), {
        withdrawn: String(d.withdrawn ?? 'requested'),
        at: now,
        to_account_id: typeof d.to_account_id === 'number' ? d.to_account_id : null,
        requested_reason: typeof d.requested_reason === 'string' ? d.requested_reason : null,
        proof_gap: typeof d.proof_gap === 'string' ? d.proof_gap : null,
      });
    }
    wsPublisher.publish('accounts.updated', { host_id: hostId, scope_id: scopeId });
    if (changes.desiredAccountId) wsPublisher.publish('provider.scope.switch', { host_id: hostId, engine, scope_id: scopeId });
  }

  /**
   * Records a pending switch for a scope. Target `auto` asks the policy (or,
   * failing that, the least-used usable account). Requesting the bound account
   * clears a pending switch. A policy or drain request never replaces or clears
   * a request it did not decide on (`basis`); an explicit one replaces any.
   */
  async requestSwitch(input: {
    hostId: number;
    engine: Engine;
    scopeId: string;
    target: number | 'auto';
    reason: SwitchReason;
    actor?: string | null;
    /** Why a pending request is being cleared (audit only). */
    withdrawn?: 'requested' | 'readings' | 'expired' | 'target_unavailable' | 'target_unproven' | 'manual';
    /** The scope as the policy pass read it; derived reasons only. */
    basis?: ScopeBasis;
  }): Promise<{ bound_account_id: number; binding_generation: number; account_switch: SwitchDirective | null; spends_reserve?: true }> {
    const { hostId, engine, scopeId, reason } = input;
    if (!(await readLiveSwitch(this.db, engine))) throw unsupported();
    const rows = await this.leases({ hostId, engine, scopeId });
    const first = rows[0];
    if (!first) throw new NotFoundError('Account session not found');
    const explicit = EXPLICIT_REASONS.has(reason);
    const expect: ScopeBasis = explicit ? { accountId: first.accountId, generation: generationOf(first) } : (input.basis ?? basisOf(first));
    if (first.accountId !== expect.accountId || generationOf(first) !== expect.generation)
      throw new ConflictError('The account binding changed; retry with the current state', 'account_switch_stale');
    // A scope with a launch that cannot switch is not asked to; a pending
    // request it already has can still be withdrawn.
    const modes = await this.scopeModes(engine, rows);
    const withdrawing = input.target !== 'auto' && input.target === first.accountId;
    if (!modes.length && !withdrawing) throw unsupported();
    const pool = await this.pool(engine);
    // A scope running Claude Mythos only moves to a CVP-verified account (`claudeMythosRule`).
    const mythos = this.requiresMythos(engine, rows);
    // Explicit requests (operator, host, agent) may prove an unproven target
    // live, once; policy and drain requests only ever name proven targets.
    let target: number | null;
    let liveProven = false;
    if (input.target === 'auto') {
      const policy = await readAccountPolicy(this.db, engine);
      const forcedPolicy = { ...policy, mode: 'auto' as const, min_dwell_minutes: 0 };
      const limit = await this.limitPercent();
      // A Mythos scope on an account that may not serve it leaves it whatever its usage (a `model` move).
      const pick = (candidates: PolicyCandidate[]) =>
        mythos && !pool.find((a) => a.id === first.accountId)?.cvp_verified
          ? selectForLaunch(forcedPolicy, candidates.filter((c) => c.id !== first.accountId), policy.hard_ceiling, Date.now())
          : rebalanceTarget(forcedPolicy, first.accountId, candidates, null, Date.now(), limit);
      const forced = pick(this.allowedCandidates(engine, first.accountId, modes, pool, false, mythos));
      target = forced?.id ?? first.accountId;
      if (!forced && explicit) {
        // No proven account would take it: the account the policy would pick
        // among the stored-usable ones may still be provable now.
        const unprovenPick = pick(this.allowedCandidates(engine, first.accountId, modes, pool, true, mythos));
        if (unprovenPick && unprovenPick.id !== first.accountId) {
          const live = await this.proveTarget(engine, unprovenPick.id, reason, input.actor ?? null);
          if (!live.ok) throw unproven(this.gapOf(pool, unprovenPick.id), live);
          target = unprovenPick.id;
          liveProven = true;
        }
      }
    } else {
      target = (await this.accounts.canonicalId(input.target, engine)) ?? input.target;
    }
    if (target !== first.accountId && !this.usable(pool, target))
      throw new ConflictError('The target account is not enabled and verified', 'account_switch_target_unavailable');
    if (target !== first.accountId && !this.targetAllowed(engine, first.accountId, target, modes, pool, mythos))
      throw mythos && !pool.find((a) => a.id === target)?.cvp_verified
        ? new ConflictError(
            'This running session uses Claude Mythos, which only accounts marked CVP-verified may serve; the target account is not CVP-verified',
            'account_switch_target_unavailable',
            { rule: 'engine_target_rule', requirement: 'mythos' },
          )
        : new ConflictError('The target account cannot take over this running session', 'account_switch_target_unavailable');
    // A target at its quota reserve: an agent never moves onto it; an
    // operator's explicit choice (console or host) may, and the audit says so.
    const reserved = target !== first.accountId ? await this.atReserve(engine, pool.find((a) => a.id === target)) : null;
    if (reserved && reason === 'agent')
      throw new ConflictError(
        `The target account keeps ${reserved.reserve_percent}% of its quota for the operator and is at its fleet limit; choose another account or "auto"`,
        'account_switch_target_reserved',
        { reserve_percent: reserved.reserve_percent },
      );
    const spendsReserve = !!reserved && EXPLICIT_REASONS.has(reason);
    // Moving running work is a production decision: the target's login must
    // be proven to work now (docs/interface-api.md → Account switch safety).
    if (target !== first.accountId && !liveProven && !this.proven(pool, target)) {
      if (!explicit) throw unproven(this.gapOf(pool, target));
      const live = await this.proveTarget(engine, target, reason, input.actor ?? null);
      if (!live.ok) throw unproven(this.gapOf(pool, target), live);
    }
    const generation = generationOf(first);
    if (target === first.accountId) {
      if (first.desiredAccountId)
        await this.updateScope(
          hostId,
          engine,
          scopeId,
          expect,
          { desiredAccountId: null, desiredReason: null, desiredAt: null },
          this.withdrawal(engine, scopeId, first, input.withdrawn ?? 'requested', reason, input.actor ?? null),
        );
      return { bound_account_id: first.accountId, binding_generation: generation, account_switch: null };
    }
    const requestedAt = nowIso();
    await this.updateScope(
      hostId,
      engine,
      scopeId,
      expect,
      { desiredAccountId: target, desiredReason: reason, desiredAt: requestedAt },
      {
        action: 'provider_account.switch_requested',
        details: { engine, scope_id: scopeId, from_account_id: first.accountId, to_account_id: target, reason, actor: input.actor ?? null, ...(spendsReserve ? { spends_reserve: true } : {}) },
      },
    );
    return {
      bound_account_id: first.accountId,
      binding_generation: generation,
      // The operator's explicit choice runs on the account's reserve.
      ...(spendsReserve ? { spends_reserve: true as const } : {}),
      account_switch: {
        account_id: target,
        account_label: (await this.identity(engine, target)).label,
        account_email: (await this.identity(engine, target)).email,
        binding_generation: generation,
        reason,
        requested_at: requestedAt,
        bound_account_usable: this.usable(pool, first.accountId),
        urgent: await this.urgent(engine, reason, this.usable(pool, first.accountId), pool.find((a) => a.id === first.accountId)?.score ?? null, first.accountId, target),
        ...(engine === 'claude' || !modes.length ? {} : { mode: modes.includes('live') ? ('live' as const) : ('restart' as const) }),
      },
    };
  }

  /**
   * The target's reserve when it holds the account back: it keeps a quota
   * reserve and its score with the reserve added is at or above its ceiling.
   * Null without a reserve (a reserve of 0 changes nothing).
   */
  private async atReserve(engine: Engine, account: PoolAccount | undefined): Promise<{ reserve_percent: number } | null> {
    const reserve = account?.reserve_percent ?? 0;
    if (!account || !reserve || account.unlimited) return null;
    const policy = await readAccountPolicy(this.db, engine);
    const ceiling = accountCeiling(policy, account.id, policyCeiling(policy, await this.limitPercent()));
    return (account.score ?? 0) >= ceiling ? { reserve_percent: reserve } : null;
  }

  /** Audit row for a pending request that ends without a switch. */
  private withdrawal(engine: Engine, scopeId: string, row: Lease, why: string, by: SwitchReason, actor: string | null, proofGap: ProofGap | null = null) {
    return {
      action: 'provider_account.switch_withdrawn',
      details: {
        engine,
        scope_id: scopeId,
        from_account_id: row.accountId,
        to_account_id: row.desiredAccountId ?? null,
        requested_reason: row.desiredReason ?? null,
        requested_at: row.desiredAt ?? null,
        withdrawn: why,
        by,
        actor,
        ...(proofGap ? { proof_gap: proofGap } : {}),
      },
    };
  }

  /**
   * Called by the wrapper that performs the switch (after flushing the old
   * account). The commit can be repeated: a wrapper that never saw the answer,
   * or died before it wrote the credentials, sends the same request again and
   * gets the same binding back (`replayed`), without a second move, audit row
   * or notice. `credentialsReady` is the route's check that the target's
   * credentials can be served; without them the binding must not move, since
   * the scope would then be bound to an account it holds no login for.
   */
  async commitSwitch(input: {
    hostId: number;
    engine: Engine;
    sessionId: string;
    scopeId: string;
    accountId: number;
    generation: number;
    credentialsReady?: boolean;
    /** The pause round the wrapper commits in (absent: a natural gap between turns). */
    pauseRound?: string;
    /**
     * The proof of the exact head the route will serve (`accountProof`); absent:
     * the pool's proof of the account. Predicate only: a commit never waits
     * for a live probe.
     */
    targetProof?: { proven: boolean; gap: ProofGap | null };
    /**
     * Runs after every check and before the binding moves (Grok/Kimi: the
     * central refresh of the target). A throw withdraws the request and
     * answers 409 `account_switch_target_unavailable`; nothing moves.
     */
    prepareTarget?: () => Promise<void>;
  }): Promise<{ previous_account_id: number | null; account_id: number; binding_generation: number; reason: string | null; moved_addresses: string[]; replayed: boolean }> {
    const { hostId, engine, sessionId, scopeId, generation } = input;
    if (!(await readLiveSwitch(this.db, engine))) throw unsupported();
    const rows = await this.leases({ hostId, engine, scopeId });
    const session = rows.find((r) => r.id === sessionId);
    if (!session) throw new NotFoundError('Account session not found');
    if (!(await this.scopeModes(engine, rows)).length) throw unsupported();
    const target = (await this.accounts.canonicalId(input.accountId, engine)) ?? input.accountId;
    if (session.accountId === target && generationOf(session) === generation + 1) {
      // A replay is answered only once the agent-row projection agrees with
      // the binding: a commit whose agent rows never moved (an older server
      // that moved them in a second step and died between) is repaired here.
      const repaired = await this.commitScope({ hostId, engine, scopeId, sessionId, target, generation, pauseRound: undefined, boundAt: nowIso(), audit: null });
      return { previous_account_id: null, account_id: target, binding_generation: generation + 1, reason: null, moved_addresses: repaired.moved, replayed: true };
    }
    if (session.desiredAccountId !== target || generationOf(session) !== generation)
      throw new ConflictError('The switch request is no longer pending', 'account_switch_stale');
    // A commit inside a pause round must still be inside it: once the round
    // is over the sessions run again and this is no quiet moment any more.
    this.pauses.assertCommit(session, input.pauseRound);
    const pauseDetails = this.pauses.commitDetails(session, input.pauseRound);
    const pool = await this.pool(engine);
    const withdraw = (why: string, gap: ProofGap | null = null) =>
      this.updateScope(
        hostId,
        engine,
        scopeId,
        // Only the request this commit is for: one made meanwhile stands.
        basisOf(session),
        { desiredAccountId: null, desiredReason: null, desiredAt: null },
        this.withdrawal(engine, scopeId, session, why, 'host', null, gap),
      );
    if (!this.usable(pool, target)) {
      await withdraw('target_unavailable');
      throw new ConflictError('The target account is not enabled and verified', 'account_switch_target_unavailable');
    }
    // The engine's own target rule on fresh readings (Grok: the plan), as at
    // request time: a target that changed while the request waited (a
    // SuperGrok Heavy account observed Free since) withdraws the request.
    const commitModes = await this.scopeModes(engine, rows);
    // Claude: a scope that runs Mythos (now, also when it began after the request) needs a CVP-verified target.
    const commitMythos = this.requiresMythos(engine, rows);
    if (!this.targetAllowed(engine, session.accountId, target, commitModes, pool, commitMythos)) {
      await withdraw('target_unavailable');
      throw new ConflictError('The target account cannot take over this running session', 'account_switch_target_unavailable', {
        withdrawn: 'target_unavailable',
        rule: 'engine_target_rule',
        ...(commitMythos ? { requirement: 'mythos' } : {}),
      });
    }
    // The proof may have gone stale while the request waited for its turn
    // boundary. The commit does not probe: it withdraws, starts a live check
    // in the background (a policy request comes back once it is proven) and
    // refuses. The code is one every wrapper drops (`supervisor.go`).
    const proof = input.targetProof ?? { proven: this.proven(pool, target), gap: this.gapOf(pool, target) };
    if (!proof.proven) {
      await withdraw('target_unproven', proof.gap);
      if (this.prover)
        void this.prover(engine, target, { reason: 'switch_commit', actor: null, trigger: 'commit_unproven' }).catch(() => undefined);
      throw new ConflictError("The target account's login is not proven to work right now; the switch was withdrawn", 'account_switch_target_unavailable', {
        withdrawn: 'target_unproven',
        proof_gap: proof.gap,
      });
    }
    if (input.credentialsReady === false)
      throw new ServiceUnavailableError('Selected account is unavailable', 'account_unavailable');
    if (input.prepareTarget) {
      try {
        await input.prepareTarget();
      } catch (err) {
        await withdraw('target_unavailable');
        throw new ConflictError("The target account's login could not be renewed; the switch was withdrawn", 'account_switch_target_unavailable', {
          withdrawn: 'target_unavailable',
          cause: err instanceof Error && 'code' in err ? (err as { code?: unknown }).code ?? null : null,
        });
      }
    }
    const boundAt = nowIso();
    // One serialized step moves the leases, the agent rows and the audit row,
    // after re-checking everything a concurrent change could have broken
    // (docs/interface-api.md → Account switch safety, commit atomicity).
    const committed = await this.commitScope({
      hostId,
      engine,
      scopeId,
      sessionId,
      target,
      generation,
      pauseRound: input.pauseRound,
      boundAt,
      onTargetUnavailable: () => withdraw('target_unavailable'),
      audit: {
        engine,
        scope_id: scopeId,
        session_id: sessionId,
        from_account_id: session.accountId,
        to_account_id: target,
        reason: session.desiredReason ?? null,
        binding_generation: generation + 1,
        ...(pauseDetails ? { pause: pauseDetails } : {}),
      },
    });
    if (committed.replayed)
      return { previous_account_id: null, account_id: target, binding_generation: generation + 1, reason: null, moved_addresses: committed.moved, replayed: true };
    return {
      previous_account_id: session.accountId,
      account_id: target,
      binding_generation: generation + 1,
      reason: session.desiredReason ?? null,
      moved_addresses: committed.moved,
      replayed: false,
    };
  }

  /**
   * The serialized half of a commit: inside ONE owner command (or one SQL
   * transaction) it re-reads the scope's live leases and re-checks the source
   * binding, generation and pending target, that every lease of the scope can
   * still switch (a sibling that joined without a switch mode makes the
   * commit stale), the named pause round and its deadline, and that the
   * target is still enabled with a usable head; then it moves every lease,
   * the agent rows bound through the scope and the target's
   * `last_selected_at`, and writes the `switched` audit row. A replay (the
   * scope already carries the target at `generation + 1`) moves no lease and
   * writes no audit row; it only repairs agent rows of the scope that are not
   * on the bound account yet. `audit: null` asks for a repair only.
   */
  private async commitScope(input: {
    hostId: number;
    engine: Engine;
    scopeId: string;
    sessionId: string;
    target: number;
    generation: number;
    pauseRound: string | undefined;
    boundAt: string;
    audit: Record<string, unknown> | null;
    /** The target turned unusable inside the step: the request is withdrawn, nothing moved. */
    onTargetUnavailable?: () => Promise<void>;
  }): Promise<{ replayed: boolean; moved: string[] }> {
    try {
      return await this.commitScopeOnce(input);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'account_switch_target_unavailable' && input.onTargetUnavailable) {
        await input.onTargetUnavailable().catch(() => undefined);
        throw new ConflictError('The target account is not enabled and verified; the switch was withdrawn', 'account_switch_target_unavailable', { withdrawn: 'target_unavailable' });
      }
      throw err;
    }
  }

  private async commitScopeOnce(input: {
    hostId: number;
    engine: Engine;
    scopeId: string;
    sessionId: string;
    target: number;
    generation: number;
    pauseRound: string | undefined;
    boundAt: string;
    audit: Record<string, unknown> | null;
  }): Promise<{ replayed: boolean; moved: string[] }> {
    const { hostId, engine, scopeId, sessionId, target, generation, boundAt } = input;
    const pauses = this.pauses;
    const owner = ownerRuntimeFor(this.db);
    const now = nowIso();
    /** Decides from the scope's rows what the step does; throws on every stale case. */
    const decide = (rows: Lease[], targetUsable: () => boolean, targetServesScope: () => boolean): { replayed: boolean; session: Lease } => {
      const session = rows.find((r) => r.id === sessionId);
      if (!session) throw new NotFoundError('Account session not found');
      if (session.accountId === target && generationOf(session) === generation + 1) return { replayed: true, session };
      if (input.audit === null) return { replayed: true, session };
      if (rows.some((r) => r.accountId !== session.accountId || generationOf(r) !== generation) || session.desiredAccountId !== target)
        throw new ConflictError('The switch request is no longer pending', 'account_switch_stale');
      if (!scopeSwitchModes(engine, rows).length)
        throw new ConflictError('A launch of this scope cannot switch any more; the switch waits', 'account_switch_stale', { cause: 'scope_cannot_switch' });
      pauses.assertCommit(session, input.pauseRound);
      if (!targetUsable()) throw new ConflictError('The target account is not enabled and verified', 'account_switch_target_unavailable', { withdrawn: null });
      // Claude Mythos, re-read in the step: a heartbeat that reported Mythos or
      // an unflagged target since the pre-check must not move the scope.
      if (!targetServesScope())
        throw new ConflictError('The target account cannot take over this running session', 'account_switch_target_unavailable', {
          withdrawn: null,
          rule: 'engine_target_rule',
          requirement: 'mythos',
        });
      return { replayed: false, session };
    };
    const moved: string[] = [];
    const outcome = (await mutateOwnerState(owner, {
      kind: 'provider.scope.commit',
      payload: { hostId, engine, scopeId, sessionId, target, generation, pauseRound: input.pauseRound ?? null, repair: input.audit === null } as never,
      prepare(command) {
        const { snapshot, draft, write } = command;
        const all = snapshot.table('providerAccountSessions').all().filter((r) => r.hostId === hostId && r.engine === engine && isLiveLease(r));
        const rows = all.filter((r) => r.scopeId === scopeId);
        const { replayed, session } = decide(
          rows,
          () => {
            const account = ownedAccount(snapshot, target, engine);
            return !!account && account.id === target && ownedAccountUsable(snapshot, account);
          },
          () => !scopeRequiresMythos(snapshot, engine, rows) || accountHasMythos(ownedAccount(snapshot, target, engine)),
        );
        const from = replayed ? (session.previousAccountId ?? null) : session.accountId;
        const moves = agentRowFilter(all, scopeId, from, target, replayed);
        moved.length = 0;
        for (const row of draft.table('agentSessions').all()) {
          if (row.hostId !== hostId || row.engine !== engine || row.endedAt || !moves(row)) continue;
          stageUpdate(command, 'agentSessions', row.id, { providerAccountId: target });
          if (row.agentBusAddressId) moved.push(row.agentBusAddressId);
        }
        if (replayed) return { replayed: true } as never;
        const changes = { accountId: target, bindingGeneration: generation + 1, desiredAccountId: null, desiredReason: null, desiredAt: null, boundAt, boundReason: session.desiredReason ?? null, previousAccountId: session.accountId };
        for (const row of rows) draft.upsert('providerAccountSessions', { ...row, ...changes });
        const account = ownedAccount(snapshot, target, engine)!;
        draft.upsert('providerAccounts', { ...account, lastSelectedAt: boundAt });
        write(async (tx) => {
          await tx
            .update(providerAccountSessions)
            .set(changes)
            .where(and(eq(providerAccountSessions.hostId, hostId), eq(providerAccountSessions.engine, engine), eq(providerAccountSessions.scopeId, scopeId)));
          await tx.update(providerAccounts).set({ lastSelectedAt: boundAt }).where(eq(providerAccounts.id, target));
          await persistAuditLog(tx, { hostId, action: 'provider_account.switched', details: JSON.stringify(input.audit), createdAt: now });
        });
        return { replayed: false } as never;
      },
    })) as unknown as { replayed: boolean };
    if (!outcome.replayed) {
      wsPublisher.publish('accounts.updated', { host_id: hostId, scope_id: scopeId });
    }
    return { replayed: outcome.replayed, moved };
  }

  /**
   * A wrapper says the credentials of a committed switch are still not on
   * disk. The scope runs with the new binding over the previous login until
   * it succeeds, so the operator gets one audit row per scope and binding.
   */
  async reportUnfinishedWrite(hostId: number, engine: Engine, scopeId: string, accountId: number, generation: number): Promise<void> {
    // Every report keeps the scope eligible for a pause round: the write
    // waits for a quiet moment the scope may not have by itself.
    this.pauses.noteUnfinishedWrite(hostId, engine, scopeId, generation);
    const key = `${hostId}:${engine}:${scopeId}:${generation}`;
    if (unfinishedWrites.has(key)) return;
    if (unfinishedWrites.size > 2000) unfinishedWrites.clear();
    unfinishedWrites.add(key);
    await appendAuditLog(this.db, {
      hostId,
      action: 'provider_account.switch_write_unfinished',
      details: JSON.stringify({ engine, scope_id: scopeId, account_id: accountId, binding_generation: generation }),
      createdAt: nowIso(),
    });
  }

  /**
   * The engine's own rule whether a running scope may move between two
   * accounts (`SWITCH_TARGET_RULES`: Grok the plan, Claude the CVP flag while
   * the scope requires Mythos).
   */
  private targetAllowed(engine: Engine, from: number, to: number, modes: readonly SwitchMode[], pool: PoolAccount[], requiresMythos = false): boolean {
    const rule = SWITCH_TARGET_RULES[engine];
    return !rule || rule({ engine, from, to, modes, pool: pool.map((a) => ({ id: a.id, plan: a.plan ?? null, cvp_verified: a.cvp_verified === true })), requiresMythos });
  }

  /** Accounts a running scope on `from` may move to under the engine's rule (`from` itself stays a candidate). */
  private allowedCandidates(engine: Engine, from: number, modes: readonly SwitchMode[], pool: PoolAccount[], includeUnproven = false, requiresMythos = false) {
    return this.candidates(pool, from, includeUnproven).filter((c) => c.id === from || this.targetAllowed(engine, from, c.id, modes, pool, requiresMythos));
  }

  /** Whether live leases of one scope require Mythos (`scopeRequiresMythos`, snapshot reads). */
  private requiresMythos(engine: Engine, rows: readonly Lease[]): boolean {
    return scopeRequiresMythos(ownerRuntimeFor(this.db).state.snapshot(), engine, rows);
  }

  /**
   * The Mythos side of a scope (Claude): whether it requires Mythos, whether
   * the bound account may serve it, and whether a switch to an account that
   * may is pending. `required: null` for a scope without the requirement and
   * for every other engine. Null: unknown session.
   */
  async modelAccess(hostId: number, engine: Engine, sessionId: string): Promise<{ required: 'mythos' | null; satisfied: boolean; switch_requested: boolean } | null> {
    const all = await this.leases({ hostId, engine });
    const row = all.find((r) => r.id === sessionId);
    if (!row) return null;
    const rows = all.filter((r) => r.scopeId === row.scopeId);
    if (!this.requiresMythos(engine, rows)) return { required: null, satisfied: true, switch_requested: false };
    const snapshot = ownerRuntimeFor(this.db).state.snapshot();
    const mythos = (id: number | null | undefined) => typeof id === 'number' && accountHasMythos(ownedAccount(snapshot, id, engine));
    return {
      required: 'mythos',
      satisfied: mythos(row.accountId),
      switch_requested: !!row.desiredAccountId && row.desiredAccountId !== row.accountId && mythos(row.desiredAccountId),
    };
  }

  /**
   * Whether an account other than the scope's bound one could take a Mythos
   * scope now: enabled, verified, marked CVP-verified and proven, the same
   * test as the policy's `model` move (and `mythosHeld`), so a kept join is
   * one the policy can move. False means a Mythos launch joining a scope
   * bound elsewhere has nowhere to go (`POST /auth/sessions` refuses it with
   * 409 `mythos_account_unavailable`).
   */
  async mythosCandidateExists(engine: Engine, boundAccountId: number): Promise<boolean> {
    const pool = await this.pool(engine, false);
    return pool.some((a) => a.id !== boundAccountId && a.cvp_verified === true && this.usable(pool, a.id) && this.proven(pool, a.id));
  }

  /**
   * Live Mythos scopes per bound account that no other account may take: no
   * other usable, proven, CVP-verified account exists (`claudeMythosRule`).
   * A drain cannot move them off (`DrainView.blocked_reason`).
   */
  async mythosHeld(engine: Engine, pool?: PoolAccount[]): Promise<Map<number, number>> {
    const snapshot = ownerRuntimeFor(this.db).state.snapshot();
    if (engine !== 'claude' || !snapshot.table('providerAccountSessions').by('engine', engine).length) return new Map();
    const accounts = pool ?? (await this.pool(engine, false));
    return mythosHeldScopes(snapshot, engine, accounts.map((a) => ({ id: a.id, cvp_verified: a.cvp_verified === true, proven: this.proven(accounts, a.id) })));
  }

  /**
   * The policy's candidates for a scope bound to `bound`: every proven
   * account as a target, plus the bound account itself while its stored
   * verdict lets it carry on (it is no target, so it needs no proof; a stale
   * check alone must never look like a dead account and move every scope).
   * A bound account missing here is one that cannot carry on: the policy
   * moves off it at once. `includeUnproven` lists every usable account.
   */
  private candidates(pool: PoolAccount[], bound: number | null, includeUnproven = false) {
    return this.choices(pool.filter((a) => this.usable(pool, a.id) && (includeUnproven || a.proven || a.id === bound)));
  }

  /** Launch candidates: the proven usable accounts, or every usable one when none is proven (`acquireOwnedProvider`). */
  private launchCandidates(pool: PoolAccount[]) {
    const usable = pool.filter((a) => this.usable(pool, a.id));
    const proven = usable.filter((a) => a.proven);
    return this.choices(proven.length ? proven : usable);
  }

  private choices(accounts: PoolAccount[]) {
    const now = Date.now();
    return accounts
      .map((a) => ({
        id: a.id,
        score: a.score,
        weekly: a.unlimited ? null : weeklyScore(a, now),
        active: a.active_sessions,
        lastSelectedAt: a.last_selected_at,
        weeklyResetsAt: a.unlimited ? null : a.weekly_resets_at,
      }));
  }

  /** A blocked move of the scope's bound account still on record (`raiseBlockedMove`). */
  private attentionOf(engine: Engine, row: Lease): { kind: 'no_proven_target' | 'mythos_target_unavailable'; at: string; bound_proof_gap: ProofGap | null } | null {
    const key = `${engine}:${row.hostId}:${row.scopeId}:${row.accountId}`;
    const at = blockedMoves.get(key);
    if (at === undefined || Date.now() - at > BLOCKED_MOVE_REPEAT_MS) return null;
    // A move requested since then resolves it.
    if (row.desiredAccountId) return null;
    // A Mythos scope whose only proven alternatives are not CVP-verified is no sign-in problem: its own kind.
    const kind = blockedReasons.get(key) === 'mythos_target_unavailable' ? 'mythos_target_unavailable' : 'no_proven_target';
    return { kind, at: new Date(at).toISOString(), bound_proof_gap: blockedGaps.get(key) ?? null };
  }

  private async leaseGroups(engine: Engine) {
    const groups = new Map<string, Lease[]>();
    for (const row of await this.leases({ engine })) {
      if (row.hostId <= 0) continue;
      const key = `${row.hostId}\u0000${row.scopeId}`;
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    return [...groups.values()];
  }

  private scopeBinding(engine: Engine, group: Lease[], live: boolean) {
    const first = group[0]!;
    return {
      host_id: first.hostId,
      scope_id: first.scopeId,
      account_id: first.accountId,
      binding_generation: generationOf(first),
      bound_at: first.boundAt ?? first.createdAt,
      bound_reason: first.boundReason ?? null,
      previous_account_id: first.previousAccountId ?? null,
      switch_modes: live ? scopeSwitchModes(engine, group) : [],
      // A lease runs Claude Mythos: only CVP-verified accounts take the scope (`claudeMythosRule`).
      requires_mythos: this.requiresMythos(engine, group),
    };
  }

  /** Policy only consumes local binding fields, never host labels or display directives. */
  private async policyScopes(engine: Engine) {
    const groups = await this.leaseGroups(engine);
    return groups.map((group) => {
      const first = group[0]!;
      const pending = first.desiredAccountId && first.desiredAccountId !== first.accountId
        ? { account_id: first.desiredAccountId, reason: (first.desiredReason as SwitchReason | null) ?? 'admin', requested_at: first.desiredAt ?? null }
        : null;
      return { ...this.scopeBinding(engine, group, true), account_switch: pending, basis: basisOf(first) };
    });
  }

  /** Live scopes of an engine with their binding (admin view). */
  async scopes(engine: Engine, known?: PoolAccount[]) {
    const groups = await this.leaseGroups(engine);
    if (!groups.length) return [];
    const pool = known ?? (groups.some(([first]) => first?.desiredAccountId) ? await this.pool(engine) : undefined);
    const live = await readLiveSwitch(this.db, engine);
    const hostIds = [...new Set(groups.map(([first]) => first!.hostId))];
    const owner = ownerRuntimeFor(this.db);
    const hostsView = owner.state.snapshot().hosts;
    const fqdns = new Map(hostIds.map((id) => [id, hostsView.get(id)?.fqdn]));
    const labels = new Map<number, Promise<string>>();
    for (const [first] of groups) {
      if (first && !labels.has(first.accountId)) labels.set(first.accountId, this.label(engine, first.accountId));
    }
    return Promise.all(groups.map(async (group) => {
      const first = group[0]!;
      const binding = this.scopeBinding(engine, group, live);
      return {
        ...binding,
        host_fqdn: fqdns.get(first.hostId) ?? `#${first.hostId}`,
        account_label: await labels.get(first.accountId)!,
        sessions: group.length,
        account_switch: await this.directiveFor(first, pool, binding.switch_modes),
        pause: this.pauses.view(group) as PauseScopeView | null,
        attention: this.attentionOf(engine, first),
        last_withdrawal: recentOf(engine, first),
      };
    }));
  }

  /**
   * Pool view and the warning recommendation for one bound account.
   * `headroom` says whether another usable account (any usable account when
   * nothing is bound) can take work below the policy ceiling: the CLI's single
   * verdict for "the whole pool is high". `launch_account_id` is the account a
   * new launch would be assigned now (same selection as `POST /auth/sessions`).
   */
  async poolView(engine: Engine, boundAccountId: number | null, warnPercent?: number, boundAt: string | null = null, live?: boolean, boundReason: string | null = null, requiresMythos = false) {
    const [policy, pool, limitPercent] = await Promise.all([
      readAccountPolicy(this.db, engine),
      this.pool(engine),
      this.limitPercent(),
    ]);
    const now = Date.now();
    const bound = pool.find((a) => a.id === boundAccountId) ?? null;
    // The caller's scope runs Claude Mythos: only accounts the engine's target
    // rule allows (CVP-verified) count as targets for headroom and advice.
    const mythos = !!bound && requiresMythos;
    const allowed = (id: number) => !mythos || this.targetAllowed(engine, bound!.id, id, ['live'], pool, true);
    const launchCandidates = this.launchCandidates(pool);
    const launchable = new Set(launchCandidates.map((c) => c.id));
    // The bound account carries on by its stored verdict; another account
    // counts (headroom, advice) only as a target a switch may go to, so only
    // when proven. Without a bound account the question is a new launch.
    const view = (a: PoolAccount) => ({
      id: a.id,
      label: a.label,
      score: a.score,
      used: a.used ?? a.score,
      reserve_percent: a.reserve_percent ?? 0,
      usable: a.id === bound?.id ? this.usable(pool, a.id) : bound ? this.proven(pool, a.id) && allowed(a.id) : launchable.has(a.id),
      weeklyResetsAt: a.unlimited ? null : a.weekly_resets_at,
      weekly: a.unlimited ? null : weeklyScore(a, now),
      // Enabled and verified, held back only by its proof: the advice names it rather than call it full.
      unproven: !!bound && a.id !== bound.id && this.usable(pool, a.id) && !a.proven && allowed(a.id),
      proofGap: a.proof_gap,
    });
    const candidates = mythos ? this.allowedCandidates(engine, bound!.id, ['live'], pool, false, true) : this.candidates(pool, bound?.id ?? null);
    // With the scope's `boundAt` and `boundReason` the advice respects the dwell
    // and the drain's explicit-move guard like the policy itself: it does not
    // announce a move the evaluator will not request.
    // A Mythos scope on an account that may not serve it gets the policy's `model` move, whatever its usage.
    const planned = bound
      ? mythos && !bound.cvp_verified
        ? selectForLaunch({ ...policy, mode: 'auto' }, candidates.filter((c) => c.id !== bound.id), policy.hard_ceiling, Date.now())?.id ?? null
        : rebalanceTarget(policy, bound.id, candidates, boundAt, Date.now(), limitPercent, boundReason)?.id ?? null
      : null;
    const recommendation: PoolRecommendation = poolRecommendation(
      policy,
      bound ? view(bound) : null,
      pool.map(view),
      warnPercent ?? limitPercent,
      limitPercent,
      live ?? (await readLiveSwitch(this.db, engine)),
      planned,
    );
    // The account a launch would really get: the launch pick itself (`acquireOwnedProvider`).
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const snapshot = owner.state.snapshot();
    const launch = pickLaunchAccount(snapshot, projectPool(snapshot, engine, now), { threshold: limitPercent }).account;
    const ceiling = policyCeiling(policy, limitPercent);
    const stored = await readStoredDrains(this.db, engine);
    const views = drainViews(stored, (id) => pool.find((a) => a.id === id), (id) => accountCeiling(policy, id, ceiling), now, stored.length ? await this.mythosHeld(engine, pool) : undefined);
    // What hosts and agents read: a refused window is full (`windowNow`). The pool above keeps
    // the readings, because the drain and the ranking judge by them.
    const withDrain = await Promise.all(
      pool.map(async (a) => {
        const marker = { quota_exhausted: await readQuotaExhaustion(this.db, a.id, now) };
        return {
          ...a,
          short_used_percent: windowNow(marker, 'short', a.short_used_percent, null, now).used,
          weekly_used_percent: windowNow(marker, 'long', a.weekly_used_percent, null, now).used,
          drain: (views.get(a.id) as DrainView | undefined) ?? null,
        };
      }),
    );
    return {
      policy,
      accounts: withDrain,
      recommendation,
      bound_account_id: bound?.id ?? null,
      headroom: poolHeadroomTarget(policy, pool.map(view), bound?.id ?? null, limitPercent) !== null,
      launch_account_id: launch?.id ?? null,
    };
  }

  /**
   * `poolView` for a running session: what quota_get answers and the QUOTA/1
   * notice says, with the facts `GET /auth/accounts` passes too. When its scope
   * was bound (the advice announces no move the policy will not request yet),
   * whether it can change accounts while it runs, and whether it runs Mythos.
   */
  async sessionPoolView(hostId: number, engine: Engine, leaseId: string | null, accountId: number, warnPercent?: number) {
    const { boundAt, boundReason, requiresMythos } = leaseId ? await this.boundState(hostId, engine, leaseId) : { boundAt: null, boundReason: null, requiresMythos: false };
    const live = engine === 'claude' || (!!leaseId && (await this.liveForSession(hostId, engine, leaseId)));
    return this.poolView(engine, accountId, warnPercent, boundAt, live, boundReason, requiresMythos);
  }

  /** The fleet quota limit (`/admin/quota-mode`), clamped like the auth routes. */
  private async limitPercent(): Promise<number> {
    return (await readQuotaLimits(this.db)).limitPercent;
  }

  /**
   * Clears requests that can no longer happen: the target was paused, removed
   * or lost its verification, or an operator, host or agent request has waited
   * `SWITCH_REQUEST_TTL_MS` for a switch that never came (no wrapper
   * that can switch, a session that never goes idle). Policy requests are
   * re-derived on every pass and need no age limit; under the manual policy
   * the strategy asks for nothing, so its pending requests are withdrawn
   * (`manual`) instead of being carried out by the wrapper.
   */
  private async expireRequests(engine: Engine, pool: PoolAccount[], policy: AccountPolicy, scopes: PolicyScope[], now = Date.now()): Promise<boolean> {
    let changed = false;
    for (const scope of scopes) {
      const pending = scope.account_switch;
      if (!pending) continue;
      const asked = pending.requested_at ? Date.parse(pending.requested_at) : NaN;
      // A target the engine's rule no longer allows (Claude: the scope began
      // running Mythos, or the target lost its CVP flag) can never be committed.
      const withdrawn = !this.usable(pool, pending.account_id) || (scope.requires_mythos && !this.targetAllowed(engine, scope.account_id, pending.account_id, scope.switch_modes, pool, true))
        ? 'target_unavailable'
        : pending.reason === 'policy' && policy.mode !== 'auto'
          ? 'manual'
          : !derived(pending.reason) && Number.isFinite(asked) && now - asked > SWITCH_REQUEST_TTL_MS
            ? 'expired'
            : null;
      if (!withdrawn) continue;
      try {
        await this.requestSwitch({ hostId: scope.host_id, engine, scopeId: scope.scope_id, target: scope.account_id, reason: 'policy', withdrawn, basis: scope.basis });
        changed = true;
      } catch {
        // A scope that changed meanwhile is looked at again on the next pass.
      }
    }
    return changed;
  }

  /**
   * Applies the automatic policy to every live scope of an engine: a scope whose
   * account should move gets a pending `policy` switch. A pending policy switch
   * follows the current readings (retargeted or withdrawn); admin and agent
   * requests stay.
   */
  async evaluate(engine: Engine): Promise<number> {
    // Account drains latch first, for every engine: Codex and Kimi drains
    // steer launches only, but end on their readings all the same.
    let pool: PoolAccount[] | undefined;
    if ((await readStoredDrains(this.db, engine)).length) {
      pool = await this.pool(engine, false);
      await settleDrains(this.db, engine, pool, Date.now(), drainMaxTarget(engine, await readAccountPolicy(this.db, engine), await this.limitPercent()));
    }
    // Auto-drain (Claude under auto): an account whose weekly reset is under 24 h away is drained to 100 %.
    const before = await readAccountPolicy(this.db, engine);
    if (before.auto_drain && before.mode === 'auto' && (await isFleetEngineEnabled(this.db, engine))) {
      pool ??= await this.pool(engine, false);
      await startAutoDrain(this.db, { engine, pool, policy: before, limitPercent: await this.limitPercent() });
    }
    // Claude always; another engine only once its live switching is on.
    if (!(await readLiveSwitch(this.db, engine))) return 0;
    const policy: AccountPolicy = await readAccountPolicy(this.db, engine);
    pool ??= await this.pool(engine, false);
    // Also under the manual policy: a request nobody can carry out must not
    // wait on its scope for ever.
    const owner = ownerRuntimeFor(this.db);
    const leasesBefore = owner.state.snapshot().table('providerAccountSessions');
    let scopes = await this.policyScopes(engine);
    const expired = await this.expireRequests(engine, pool, policy, scopes);
    if (expired || leasesBefore !== owner.state.snapshot().table('providerAccountSessions')) {
      scopes = await this.policyScopes(engine);
    }
    // A target with an old reading is read before anything moves onto it, and
    // the pass decides again on the fresh figure; each account once per pass.
    const checked = new Set<number>();
    let requested = 0;
    for (;;) {
      const pass = await this.rebalance(engine, policy, pool, scopes, checked);
      requested += pass.requested;
      if (!pass.again) break;
      pool = await this.pool(engine, false);
      scopes = await this.policyScopes(engine);
    }
    const current = pool;
    // After the requests are settled: a scope whose switch has waited long
    // enough, or cannot wait, is paused for it. Operator and agent requests
    // count as well, so this runs under the manual policy too.
    const limitPercent = await this.limitPercent();
    const now = Date.now();
    await this.pauses.tick(engine, {
      policy,
      usable: (id) => this.usable(current, id),
      score: (id) => current.find((a) => a.id === id)?.score ?? null,
      ceiling: policyCeiling(policy, limitPercent),
      // A drain past the ceiling raises its account's own (`accountCeiling`).
      ceilingOf: (id) => accountCeiling(policy, id, policyCeiling(policy, limitPercent)),
      // A drain that is done hands its scopes back at once, like a full account.
      urgent: (id) => {
        const account = current.find((a) => a.id === id);
        return !!account && drainReached(drainOf(policy, id), { id, score: account.score, weekly: weeklyScore(account, now) });
      },
    });
    return requested;
  }

  /** Makes an account the operator needs ready: its sign-in renewed and proven, then its quota read. */
  async makeReady(engine: Engine, accountId: number, actor: string | null): Promise<LiveProofResult> {
    const account = (await this.pool(engine)).find((a) => a.id === accountId);
    const live: LiveProofResult = account?.proven ? { ok: true, code: 'proven' } : await this.proveTarget(engine, accountId, 'admin', actor, 'drain_target');
    if (live.ok && account) await this.refreshTarget(engine, account);
    return live;
  }

  /**
   * Reads the quota of `target` when its reading is old. True: something the
   * decision rests on changed (a new reading, or a refused login), so decide again.
   */
  private async refreshTarget(engine: Engine, target: { id: number; fetched_at: string | null }): Promise<boolean> {
    const reading = await checkTargetReading({ db: this.db, keyring: this.keyring }, engine, target);
    // The worker proves or repairs the login; until then it is no target.
    if (reading === 'rejected') await this.dropProof(engine, target.id).catch(() => undefined);
    return reading === 'read' || reading === 'rejected';
  }

  /**
   * The policy worker's own readings of push-first accounts (Claude):
   * - when new launches start going to another account, that one is read once;
   *   a pick that stays the same asks nothing, however long the fleet rests;
   * - an account whose sessions run on a host that reports no usage
   *   (`silentUsageHosts`) is read instead, at most every USAGE_SILENCE_MS;
   * - an account whose drain waits for its quota is read once its sign-in works.
   */
  async refreshReadings(engine: Engine): Promise<void> {
    if (engine !== 'claude' || !(await isFleetEngineEnabled(this.db, engine))) return;
    const now = Date.now();
    for (const row of (await this.accounts.list(engine)) as unknown as AccountRow[])
      if (row.state === 'enabled' && silentUsageHosts(row, now).length) await this.refreshTarget(engine, { id: row.id, fetched_at: row.usage.fetched_at ?? null });
    const waiting = (await readStoredDrains(this.db, engine)).filter((d) => d.state === 'active').map((d) => d.account_id);
    if (waiting.length)
      for (const account of await this.pool(engine, false)) if (waiting.includes(account.id) && account.proven && weeklyScore(account, now) === null) await this.refreshTarget(engine, account);
    const snapshot = ownerRuntimeFor(this.db).state.snapshot();
    const next = pickLaunchAccount(snapshot, projectPool(snapshot, engine, Date.now()), { threshold: await this.limitPercent() }).account;
    if (!next || this.nextLaunch.get(engine) === next.id) return;
    this.nextLaunch.set(engine, next.id);
    const target = (await this.pool(engine, false)).find((a) => a.id === next.id);
    if (target) await this.refreshTarget(engine, target);
  }

  /** Changes the reason of a pending derived request to the same target, keeping its request time. */
  private async relabel(engine: Engine, scope: PolicyScope, reason: SwitchReason): Promise<void> {
    const pending = scope.account_switch!;
    await this.updateScope(
      scope.host_id,
      engine,
      scope.scope_id,
      scope.basis,
      { desiredReason: reason },
      {
        action: 'provider_account.switch_requested',
        details: { engine, scope_id: scope.scope_id, from_account_id: scope.account_id, to_account_id: pending.account_id, reason, previous_reason: pending.reason, actor: null },
      },
    );
  }

  /**
   * The automatic policy's part of `evaluate`: requests, retargets and
   * withdrawals. Every target is a proven account (`candidates`). A scope
   * whose bound account cannot carry on (paused, failed, `login_required`)
   * moves off it under ANY mode, at once (no dwell), onto a proven account
   * only; with none, it stays and the operator gets one attention event.
   */
  private async rebalance(engine: Engine, policy: AccountPolicy, pool: PoolAccount[], scopes: PolicyScope[], checked: Set<number>): Promise<{ requested: number; again: boolean }> {
    const limitPercent = await this.limitPercent();
    // Under the manual policy only drains and dead bound
    // accounts move scopes: starting a drain is the operator's explicit
    // instruction, and an account that cannot carry on leaves nothing to keep.
    const automatic = policy.mode === 'auto' || !!policy.drains?.length;
    let requested = 0;
    for (const scope of scopes) {
      const boundUsable = this.usable(pool, scope.account_id);
      const pending = scope.account_switch;
      // A request of any reason that no launch of the scope can execute any
      // more (modes cleared, a pending lease whose arming window ran out) is
      // withdrawn, whatever the policy.
      if (pending && !scope.switch_modes.length) {
        await this.withdrawUnexecutable(scope.host_id, engine, scope.scope_id).catch(() => false);
        continue;
      }
      // A Mythos scope on an account that may not serve Mythos (the CVP flag)
      // gets every model request refused: like a dead account, it moves to an
      // account that may under ANY mode, at once (reason `model`).
      const modelUnmet = scope.requires_mythos && !pool.find((a) => a.id === scope.account_id)?.cvp_verified;
      // Under the manual policy a usable bound account stays; an `unusable`
      // or `model` request left over from when it could not carry on is withdrawn below.
      if (!automatic && boundUsable && !modelUnmet && pending?.reason !== 'unusable' && pending?.reason !== 'model') continue;
      // Admin and agent requests stand; a policy, drain, unusable or model
      // request follows the readings (a policy one only while the policy is automatic).
      if (pending && !(pending.reason === 'drain' || pending.reason === 'unusable' || pending.reason === 'model' || (pending.reason === 'policy' && policy.mode === 'auto'))) continue;
      // A scope whose launches cannot switch keeps its account until the next launch.
      if (!scope.switch_modes.length) continue;
      // The engine's rule filters before the policy picks: a vetoed favourite
      // must not hide an allowed account behind it (Claude: a Mythos scope sees only CVP-verified accounts).
      const allowed = this.allowedCandidates(engine, scope.account_id, scope.switch_modes, pool, false, scope.requires_mythos);
      let move: { target: { id: number }; reason: 'policy' | 'drain' | 'unusable' | 'model' } | null;
      if (boundUsable) blockedMoves.delete(`${engine}:${scope.host_id}:${scope.scope_id}:${scope.account_id}`);
      if (!boundUsable) {
        const others = allowed.filter((c) => c.id !== scope.account_id);
        // A move onto a login the provider rejected right away goes back to
        // the account the scope ran on before, when that one can still take it.
        const back = await this.rollbackTarget(engine, scope, pool);
        const target = back ?? selectForLaunch({ ...policy, mode: 'auto' }, others, policy.hard_ceiling, Date.now());
        move = target ? { target, reason: 'unusable' } : null;
        if (back && pending?.account_id !== back.id)
          await appendAuditLog(this.db, {
            hostId: scope.host_id,
            action: 'provider_account.switch_rolled_back',
            details: JSON.stringify({ engine, scope_id: scope.scope_id, from_account_id: scope.account_id, to_account_id: back.id, bound_at: scope.bound_at, bound_proof_gap: this.gapOf(pool, scope.account_id) }),
            createdAt: nowIso(),
          }).catch(() => undefined);
        // A Mythos scope stays on its paused CVP account while no other CVP-verified account is proven: named as such.
        if (!move)
          await this.raiseBlockedMove(engine, scope.host_id, scope.scope_id, scope.account_id, pool, scope.requires_mythos && this.candidates(pool, scope.account_id).some((c) => c.id !== scope.account_id) ? 'mythos_target_unavailable' : 'bound_account_unusable');
      } else if (modelUnmet) {
        // No CVP-verified target: nothing happens (the session gets the
        // provider's refusals; `model_access.satisfied` says so to the wrapper).
        const target = selectForLaunch({ ...policy, mode: 'auto' }, allowed.filter((c) => c.id !== scope.account_id), policy.hard_ceiling, Date.now());
        move = target ? { target, reason: 'model' } : null;
      } else if (!automatic) {
        move = null;
      } else {
        move = rebalanceMove(policy, scope.account_id, allowed, scope.bound_at, Date.now(), limitPercent, scope.bound_reason);
      }
      let target = move?.target ?? null;
      // A scope that can only restart its backend is moved only when it
      // cannot carry on or a drain moves it (every drain pulls); a balancing
      // move waits for the next launch.
      if (target && !scope.switch_modes.includes('live')) {
        const bound = pool.find((a) => a.id === scope.account_id);
        const pulls = drainPulls(policy, scope.account_id, target.id);
        if (!switchUrgent(move!.reason, boundUsable, bound?.score ?? null, accountCeiling(policy, scope.account_id, policyCeiling(policy, limitPercent)), pulls)) target = null;
      }
      if (pending && target?.id === pending.account_id) {
        // Same target, another reason (a strategy pick that became a drain's, or back): the label follows,
        // the request time stays (the pause schedule counts from it).
        if (pending.reason !== move!.reason) await this.relabel(engine, scope, move!.reason).catch(() => undefined);
        continue;
      }
      if (!target) {
        if (!pending) continue;
        // The reading that asked for the move no longer holds (for example a
        // stale reading right after a switch, or a target whose proof went
        // stale): withdraw it instead of moving.
        try {
          await this.requestSwitch({ hostId: scope.host_id, engine, scopeId: scope.scope_id, target: scope.account_id, reason: 'policy', withdrawn: 'readings', basis: scope.basis });
        } catch {
          // Re-evaluated on the next pass.
        }
        continue;
      }
      const account = pool.find((a) => a.id === target.id);
      if (account && !checked.has(account.id)) {
        checked.add(account.id);
        if (await this.refreshTarget(engine, account)) return { requested, again: true };
      }
      try {
        await this.requestSwitch({ hostId: scope.host_id, engine, scopeId: scope.scope_id, target: target.id, reason: move!.reason, basis: scope.basis });
        requested += 1;
      } catch {
        // A scope that changed meanwhile is re-evaluated on the next pass.
      }
    }
    return { requested, again: false };
  }

  /**
   * The account to roll a scope back to: its previous account, when the
   * switch onto the (now unusable) bound account is less than
   * ROLLBACK_WINDOW_MS old and the previous account is usable, allowed by the
   * engine's rule, not exhausted, and proven — or proven by a free live check
   * now (no refresh spend). Null: the policy's normal pick applies.
   */
  private async rollbackTarget(
    engine: Engine,
    scope: { account_id: number; bound_at: string | null; previous_account_id: number | null; switch_modes: SwitchMode[]; requires_mythos?: boolean },
    pool: PoolAccount[],
  ): Promise<{ id: number; score: number | null; weekly: number | null; active: number; lastSelectedAt: string | null; weeklyResetsAt: string | null } | null> {
    const previous = scope.previous_account_id;
    const at = scope.bound_at ? Date.parse(scope.bound_at) : NaN;
    if (!previous || previous === scope.account_id || !Number.isFinite(at) || Date.now() - at > ROLLBACK_WINDOW_MS) return null;
    const account = pool.find((a) => a.id === previous);
    if (!account || !this.usable(pool, previous) || account.exhausted_until || !this.targetAllowed(engine, scope.account_id, previous, scope.switch_modes, pool, scope.requires_mythos === true)) return null;
    if (!account.proven) {
      const live = await this.proveTarget(engine, previous, 'rollback', null, 'rollback_target');
      if (!live.ok) return null;
    }
    return this.choices([account])[0] ?? null;
  }

  /**
   * A scope's bound account cannot carry on and no proven account can take
   * it: it stays, and the operator learns of it once per scope and account
   * (audit `provider_account.move_blocked` and an `accounts.updated` event
   * with `attention`), again after BLOCKED_MOVE_REPEAT_MS.
   */
  private async raiseBlockedMove(engine: Engine, hostId: number, scopeId: string, accountId: number, pool: PoolAccount[], reason: BlockedMoveReason = 'bound_account_unusable'): Promise<void> {
    const key = `${engine}:${hostId}:${scopeId}:${accountId}`;
    const now = Date.now();
    if (now - (blockedMoves.get(key) ?? -Infinity) < BLOCKED_MOVE_REPEAT_MS && blockedReasons.get(key) === reason) return;
    if (blockedMoves.size > 2000) blockedMoves.clear();
    blockedMoves.set(key, now);
    if (blockedGaps.size > 2000) blockedGaps.clear();
    blockedGaps.set(key, this.gapOf(pool, accountId));
    if (blockedReasons.size > 2000) blockedReasons.clear();
    blockedReasons.set(key, reason);
    const candidates = pool
      .filter((a) => a.id !== accountId && a.state !== 'removed')
      .map((a) => ({ account_id: a.id, proof_gap: a.proof_gap }));
    await appendAuditLog(this.db, {
      hostId,
      action: 'provider_account.move_blocked',
      details: JSON.stringify({
        engine,
        scope_id: scopeId,
        account_id: accountId,
        reason,
        bound_proof_gap: this.gapOf(pool, accountId),
        candidates,
      }),
      createdAt: nowIso(),
    }).catch(() => undefined);
    wsPublisher.publish('accounts.updated', { engine, host_id: hostId, scope_id: scopeId, account_id: accountId, attention: reason === 'mythos_target_unavailable' ? reason : 'no_proven_target' });
  }
}

