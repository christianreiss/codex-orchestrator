/**
 * Pure helpers for the account distribution policy form. Import-free at runtime so `node --test`
 * can load it; the limits mirror the server contract (`POST /admin/accounts/policy/:engine`).
 */
export const SPREAD_POINTS = { eng: 10, normal: 20, locker: 30 } as const;

export type PolicyStrategyName = "balanced" | "exhaust" | "reset_aware";

/** One line per strategy for the policy form: what it does, in the operator's terms. */
export const STRATEGY_OPTIONS: ReadonlyArray<{ value: PolicyStrategyName; label: string; hint: string; explanation: string }> = [
  {
    value: "balanced",
    label: "Balanced",
    hint: "Raise all accounts together",
    explanation: "Accounts are raised together. A running scope only moves once the account it is on is further ahead of the least-used account than the band allows.",
  },
  {
    value: "exhaust",
    label: "Exhaust",
    hint: "Use one account up to its limit, then the next",
    explanation: "Account 1 is used while it is below “Prefer below”, then the next one. Only when every account is past that does work continue, up to “Use up to”.",
  },
  {
    value: "reset_aware",
    label: "Expiring first",
    hint: "Use the account closest to its weekly reset first",
    explanation: "The account whose weekly quota resets soonest is used first, while it is below “Prefer below”, then the next soonest; a freshly reset account comes last. In the last hours before its reset an account is used up to “Use up to”. Quota left over at a reset is lost, so it is spent before quota that keeps for days. An account with a 5-hour window is used as if it reset within a day while it is less than one window ahead of its weekly pace, so its 5-hour windows are not left unused.",
  },
];

/**
 * The saved policy as short facts for the one-line summary above the policy form:
 * ["Automatic", "Expiring first", "Prefer below 95 % · use up to 100 %", "Use up 24 h before reset", "Dwell 15 min", "Pausing off"].
 * `pause` is left out on engines without pause rounds.
 */
export function policyFacts(policy: {
  mode: string; strategy: string; soft_ceiling: number; hard_ceiling: number; min_dwell_minutes: number;
  spread?: string; spread_points?: number; pause?: "on" | "off"; use_up_before_reset_hours?: number; reserve_release_hours?: number; reserve_floor_percent?: number;
}): string[] {
  const pausing = policy.pause === undefined ? [] : [policy.pause === "on" ? "Pausing on" : "Pausing off"];
  const release = policy.reserve_release_hours;
  const floor = policy.reserve_floor_percent ?? 0;
  const releasing = release === undefined ? [] : [release > 0 ? `Release reserve ${release} h before reset${floor > 0 ? `, keep ${floor} pt` : ""}` : "Reserve kept to reset"];
  if (policy.mode === "manual") return ["Manual", ...releasing, ...pausing];
  const strategy = STRATEGY_OPTIONS.find((option) => option.value === policy.strategy);
  const limits = usesCeilings((strategy?.value ?? "balanced") as PolicyStrategyName)
    ? `Prefer below ${policy.soft_ceiling} % · use up to ${policy.hard_ceiling} %`
    : `Band ${({ eng: "tight", normal: "normal", locker: "loose" } as Record<string, string>)[policy.spread ?? "normal"] ?? policy.spread} (${policy.spread_points ?? SPREAD_POINTS[(policy.spread ?? "normal") as keyof typeof SPREAD_POINTS] ?? "?"} points)`;
  const hours = policy.use_up_before_reset_hours;
  const useUp = policy.strategy === "reset_aware" && hours !== undefined ? [hours > 0 ? `Use up ${hours} h before reset` : "No use-up before reset"] : [];
  return ["Automatic", strategy?.label ?? policy.strategy, limits, ...useUp, ...releasing, `Dwell ${policy.min_dwell_minutes} min`, ...pausing];
}

/**
 * The saved policy as label/value pairs for the policy row above the account table (2026-12-16):
 * [{ label: "Mode", value: "Automatic" }, { label: "Strategy", value: "Expiring first" },
 *  { label: "Limits", value: "95 / 100 %", hint: "Prefer below 95 %, use up to 100 %" }, …].
 * The same facts as `policyFacts`, which stays the row's accessible text.
 */
export function policyFactPairs(policy: Parameters<typeof policyFacts>[0]): Array<{ label: string; value: string; hint?: string }> {
  const pausing = policy.pause === undefined ? [] : [{ label: "Pausing", value: policy.pause === "on" ? "On" : "Off" }];
  const release = policy.reserve_release_hours;
  const releasing = release === undefined
    ? []
    : [{
      label: "Reserve",
      value: release > 0 ? `Released ${release} h before reset` : "Kept to reset",
      hint: release > 0
        ? `Each account's quota reserve shrinks over these hours before its weekly reset, so it does not expire unused${(policy.reserve_floor_percent ?? 0) > 0 ? `; ${policy.reserve_floor_percent} points of it are never released` : ", down to 0"}.`
        : "Each account's quota reserve is kept until its weekly reset.",
    }];
  if (policy.mode === "manual") return [{ label: "Mode", value: "Manual" }, ...releasing, ...pausing];
  const strategy = STRATEGY_OPTIONS.find((option) => option.value === policy.strategy);
  const spread = policy.spread ?? "normal";
  const limits = usesCeilings((strategy?.value ?? "balanced") as PolicyStrategyName)
    ? { label: "Limits", value: `${policy.soft_ceiling} / ${policy.hard_ceiling} %`, hint: `Prefer below ${policy.soft_ceiling} %, use up to ${policy.hard_ceiling} %` }
    : { label: "Band", value: ({ eng: "Tight", normal: "Normal", locker: "Loose" } as Record<string, string>)[spread] ?? spread, hint: `${policy.spread_points ?? SPREAD_POINTS[spread as keyof typeof SPREAD_POINTS] ?? "?"} percentage points` };
  const hours = policy.use_up_before_reset_hours;
  const useUp = policy.strategy === "reset_aware" && hours !== undefined
    ? [{ label: "Use up", value: hours > 0 ? `${hours} h before reset` : "Off" }]
    : [];
  return [
    { label: "Mode", value: "Automatic" },
    { label: "Strategy", value: strategy?.label ?? policy.strategy, hint: strategy?.hint },
    limits,
    ...useUp,
    ...releasing,
    { label: "Dwell", value: `${policy.min_dwell_minutes} min` },
    ...pausing,
  ];
}

/** Strategies that fill accounts to "Prefer below" and "Use up to" (soft and hard ceiling); Balanced uses the band instead. */
export const usesCeilings = (strategy: PolicyStrategyName): boolean => strategy !== "balanced";

export interface PolicyDraft {
  mode: "auto" | "manual";
  strategy: PolicyStrategyName;
  soft_ceiling: number;
  hard_ceiling: number;
  min_dwell_minutes: number;
  /** Absent on engines without live switching, and on a server before pause rounds. */
  pause?: "off" | "on";
  pause_after_seconds?: number;
  pause_hold_seconds?: number;
  /** Reset-aware only; absent on a server before it. */
  use_up_before_reset_hours?: number;
  /** Both modes, every strategy; absent on a server before it. */
  reserve_release_hours?: number;
  /** The points of a reserve the release never frees; absent on a server before it. */
  reserve_floor_percent?: number;
}

type PolicyField = "soft_ceiling" | "hard_ceiling" | "min_dwell_minutes" | "pause_after_seconds" | "pause_hold_seconds" | "use_up_before_reset_hours" | "reserve_release_hours" | "reserve_floor_percent";

const whole = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/** Field problems keyed by field name; empty when the draft can be sent. Only the visible fields are judged. */
export function policyIssues(policy: PolicyDraft): Partial<Record<PolicyField, string>> {
  const issues: Partial<Record<PolicyField, string>> = {};
  // Pausing does not depend on the mode: an operator's own switch request is paused for as well.
  if (policy.pause === "on") {
    if (!whole(policy.pause_after_seconds) || policy.pause_after_seconds < 0 || policy.pause_after_seconds > 3600)
      issues.pause_after_seconds = "Enter a whole number of seconds from 0 to 3600.";
    if (!whole(policy.pause_hold_seconds) || policy.pause_hold_seconds < 30 || policy.pause_hold_seconds > 300)
      issues.pause_hold_seconds = "Enter a whole number of seconds from 30 to 300.";
  }
  // The reserve release applies in both modes: the reserve also bounds launches under the manual policy.
  if (policy.reserve_release_hours !== undefined && (!whole(policy.reserve_release_hours) || policy.reserve_release_hours < 0 || policy.reserve_release_hours > 72))
    issues.reserve_release_hours = "Enter a whole number of hours from 0 to 72.";
  if (policy.reserve_floor_percent !== undefined && (!whole(policy.reserve_floor_percent) || policy.reserve_floor_percent < 0 || policy.reserve_floor_percent > 20))
    issues.reserve_floor_percent = "Enter a whole number of points from 0 to 20.";
  if (policy.mode !== "auto") return issues;
  if (usesCeilings(policy.strategy)) {
    if (!whole(policy.soft_ceiling) || policy.soft_ceiling < 50 || policy.soft_ceiling > 99) issues.soft_ceiling = "Enter a whole number from 50 to 99.";
    if (!whole(policy.hard_ceiling) || policy.hard_ceiling > 100) issues.hard_ceiling = "Enter a whole number up to 100.";
    else if (!issues.soft_ceiling && policy.hard_ceiling < policy.soft_ceiling) issues.hard_ceiling = "“Use up to” cannot be below “Prefer below”.";
  }
  if (policy.strategy === "reset_aware" && policy.use_up_before_reset_hours !== undefined && (!whole(policy.use_up_before_reset_hours) || policy.use_up_before_reset_hours < 0 || policy.use_up_before_reset_hours > 72))
    issues.use_up_before_reset_hours = "Enter a whole number of hours from 0 to 72.";
  if (!whole(policy.min_dwell_minutes) || policy.min_dwell_minutes < 0 || policy.min_dwell_minutes > 240) issues.min_dwell_minutes = "Enter a whole number of minutes from 0 to 240.";
  return issues;
}

/**
 * "Prefer below" and "Use up to" (soft and hard ceiling) from the two thumbs of the slider: whole
 * percent from 50 to 100, the soft ceiling at most 99 (the server's bound), the hard one never below it.
 */
export function ceilingsFrom([low, high]: readonly [number, number]): { soft_ceiling: number; hard_ceiling: number } {
  const clamp = (value: number) => Math.min(100, Math.max(50, Math.round(Number.isFinite(value) ? value : 50)));
  const [a, b] = [clamp(low), clamp(high)].sort((x, y) => x - y) as [number, number];
  const soft = Math.min(a, 99);
  return { soft_ceiling: soft, hard_ceiling: Math.max(b, soft) };
}

/** Why a non-CVP account is not offered to a scope that runs a Mythos model. */
export const MYTHOS_TARGET_REASON = "Needs a CVP-verified account for Mythos";

/**
 * Accounts a scope may be moved to: same engine, enabled and verified, not the one it is on. One
 * whose login is not proven right now (`proven: false`) is offered too, marked: the server checks
 * its login first and refuses the switch when that fails. A scope that runs a Mythos model
 * (`requiresMythos`) lists the accounts that are not CVP-verified too, but disabled with the reason:
 * the server refuses that move (`account_switch_target_unavailable`).
 */
export function switchTargets(
  accounts: ReadonlyArray<{ id: number; engine: string; label: string; email?: string | null; state: string; verification_state: string; proven?: boolean; cvp_verified?: boolean }>,
  engine: string,
  currentId: number,
  requiresMythos = false,
): Array<{ value: string; label: string; disabled?: boolean }> {
  return accounts
    .filter((account) => account.engine === engine && account.state === "enabled" && account.verification_state === "verified" && account.id !== currentId)
    .map((account) => {
      const name = account.email && account.email !== account.label ? `${account.label} (${account.email})` : account.label;
      if (requiresMythos && account.cvp_verified !== true) return { value: String(account.id), label: `${name}, ${MYTHOS_TARGET_REASON.charAt(0).toLowerCase()}${MYTHOS_TARGET_REASON.slice(1)}`, disabled: true };
      return { value: String(account.id), label: account.proven === false ? `${name}, sign-in checked first` : name };
    });
}

/** Who asked for a pending switch, finishing "Requested by …". */
export const SWITCH_REASONS: Record<string, string> = {
  policy: "the distribution policy",
  drain: "a drain",
  unusable: "the policy, because its account cannot carry on",
  admin: "an admin",
  host: "the host",
  agent: "an agent",
  model: "a Mythos session that needs a CVP-verified account",
};
export const switchReasonText = (reason: string): string => SWITCH_REASONS[reason] ?? reason.replaceAll("_", " ");

/** Why a scope is on its account (`bound_reason`), finishing "Moved here by …"; null: nothing worth saying. */
export function boundReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (reason === "rollback") return "Moved back: the account it had moved to was rejected right after the move.";
  if (reason === "unusable") return "Moved here because its previous account could not carry on.";
  const by = SWITCH_REASONS[reason];
  return by ? `Moved here by ${by}.` : null;
}

/** Why a pending switch was withdrawn, finishing "Switch to X withdrawn: …". */
const WITHDRAWALS: Record<string, string> = {
  target_unproven: "its sign-in is not proven right now",
  target_unavailable: "the account is no longer enabled and verified",
  readings: "the readings that asked for it no longer hold",
  expired: "it waited 24 hours without being applied",
  manual: "the distribution policy is manual",
  requested: "cancelled",
  stale: "the scope's binding changed meanwhile",
};

/**
 * The scopes table's line for a recent withdrawn switch. `gapText` turns a `proof_gap` into words
 * (account-state `proofGapText`); a `target_unproven` withdrawal names it. `notable`: worth the
 * operator's eye (the move they may expect did not happen), not routine policy churn.
 */
export function withdrawalText(
  withdrawal: { withdrawn: string; to_account_id: number | null; proof_gap: string | null },
  accountName: (id: number) => string,
  gapText: (gap: string) => string,
): { text: string; notable: boolean } {
  const to = withdrawal.to_account_id !== null ? accountName(withdrawal.to_account_id) : "another account";
  const why = WITHDRAWALS[withdrawal.withdrawn] ?? withdrawal.withdrawn.replaceAll("_", " ");
  const gap = withdrawal.withdrawn === "target_unproven" && withdrawal.proof_gap ? ` (${gapText(withdrawal.proof_gap)})` : "";
  return { text: `Switch to ${to} withdrawn: ${why}${gap}.`, notable: ["target_unproven", "target_unavailable", "expired", "stale"].includes(withdrawal.withdrawn) };
}

/** Why a session cannot be held for a switch, in the operator's terms. */
const PAUSE_OBSTACLES: Record<string, string> = {
  timed_lease: "runs without a live connection to the server",
  no_hooks: "was started before pausing was available, or its hooks have not run yet",
  detached: "is not connected right now",
};

export interface ScopePauseInput {
  pending: boolean;
  sessions: number;
  pause?: {
    pausable: boolean;
    blocked_by: ReadonlyArray<{ session_id: string; reason: string }>;
    round: { ready_at: string | null; sessions: ReadonlyArray<{ state: string }> } | null;
    last: { outcome: string; paused: number; asked: number; detail: string | null } | null;
    retry_at: string | null;
  } | null;
}

/**
 * What the scopes table says about pausing for one scope, or null when there is nothing to say.
 * `tone` is "active" while sessions are being held, "blocked" when a pending switch cannot be
 * paused for, and "info" otherwise. `retryAt` is shown as a time by the caller.
 */
export function scopePauseStatus(scope: ScopePauseInput): { tone: "active" | "blocked" | "info"; text: string; retryAt: string | null } | null {
  const pause = scope.pause;
  if (!pause) return null;
  if (pause.round) {
    const paused = pause.round.sessions.filter((session) => session.state === "paused").length;
    const total = pause.round.sessions.length;
    return {
      tone: "active",
      text: pause.round.ready_at ? `All ${total} ${total === 1 ? "session is" : "sessions are"} paused. Switching now.` : `Pausing sessions: ${paused} of ${total} paused.`,
      retryAt: null,
    };
  }
  if (!scope.pending) return null;
  if (!pause.pausable) {
    const first = pause.blocked_by[0];
    const count = pause.blocked_by.length;
    const why = first ? (PAUSE_OBSTACLES[first.reason] ?? "cannot be paused") : "cannot be paused";
    return {
      tone: "blocked",
      text: `Cannot pause for this switch: ${count === 1 ? "1 session" : `${count} sessions`} of ${scope.sessions} ${why}. It waits for a gap between turns.`,
      retryAt: null,
    };
  }
  if (pause.last && pause.last.outcome !== "switched") {
    const ended: Record<string, string> = {
      deadline: `ran out of time with ${pause.last.paused} of ${pause.last.asked} sessions paused`,
      running: "was ended by a session that went on working",
      detached: "ended because a session lost its connection",
      failed: `failed${pause.last.detail ? ` (${pause.last.detail})` : ""}`,
      disabled: "was ended because pausing was switched off",
    };
    return { tone: "info", text: `The last pause ${ended[pause.last.outcome] ?? "ended without a switch"}.`, retryAt: pause.retry_at };
  }
  return null;
}

/** Attention kinds that leave a scope stuck on an account that cannot carry on. */
const STUCK_KINDS = new Set(["no_proven_target", "mythos_target_unavailable"]);

/**
 * Scopes stuck for want of a proven (or, for Mythos, CVP-verified) account whose bound account the list does not already flag.
 * Such a scope needs the operator (sign in again, or verify another account) yet no account row
 * says so, so it counts toward the engine's tab on top of the accounts that need a sign-in.
 */
export function stuckScopeCount(
  scopes: ReadonlyArray<{ account_id: number; attention?: { kind: string } | null }> | undefined,
  alreadyCounted: (accountId: number) => boolean,
): number {
  // A failed or malformed read counts nothing: the tab must never break on it.
  return (Array.isArray(scopes) ? scopes : []).filter((scope) => STUCK_KINDS.has(scope.attention?.kind ?? "") && !alreadyCounted(scope.account_id)).length;
}
