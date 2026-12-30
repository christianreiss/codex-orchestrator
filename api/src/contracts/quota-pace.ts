/**
 * Wire types of `GET /admin/accounts/pace` and `GET /admin/accounts/pace/chart`.
 *
 * Import-free on purpose, like `services/account-view.ts`: the console imports these types
 * (`import type`, erased from its bundle), and a type checker follows a file's own imports into
 * the API tree, which the console's CI job does not install. The pace (`services/quota-pace.ts`),
 * its chart (`quota-pace/chart.ts`) and the banked-reset advice (`banked-resets/`) re-export them
 * under their old names. Add no import here; `test/unit/contract/wire-contracts.test.ts` checks.
 */

/** `util/engine.ts` `Engine`, written out because this file imports nothing. */
type Engine = 'codex' | 'claude' | 'grok' | 'kimi';

/**
 * `hot`: the pool runs dry within 24 h or before the engine's next weekly reset, so the operator
 * has to act (warning tone); `tight`: it runs dry later, after an account has refilled (neutral).
 */
export type PaceVerdict = 'room' | 'on_course' | 'tight' | 'hot' | 'unknown';
export type PaceFreshness = 'fresh' | 'aged' | 'reset_passed' | 'assumed_reset' | 'unavailable';
export type PaceMark = 'ahead' | 'behind' | 'on_pace';
export type WindowRateBasis = 'history' | 'history_partial' | 'window_average' | null;
/** `history_weighted`: recent readings weigh more (`PACE_HALF_LIFE_MS`); `history_24h` is the flat basis of older caches. */
export type DemandBasis = 'history_weighted' | 'history_24h' | 'history_partial' | 'window_average' | null;
export type PaceReason = 'partial_coverage' | 'window_average' | 'mixed_plans' | 'aged_with_sessions' | 'assumed_reset';
export type PaceExclusion =
  | 'paused'
  | 'removing'
  | 'unverified'
  | 'login_required'
  | 'unlimited'
  | 'no_reading'
  | 'reset_passed';

export interface WindowPace {
  used_percent: number;
  observed_at: string | null;
  freshness: PaceFreshness;
  resets_at: string | null;
  starts_at: string | null;
  /** Elapsed share of the window, 0..1 (null: length unknown). */
  elapsed: number | null;
  /** Linear expected value T·e. */
  expected: number | null;
  delta: number | null;
  rate_per_hour: number | null;
  rate_basis: WindowRateBasis;
  /** Rate that lands on the target at reset: (T - u) / hours left. */
  required_per_hour: number | null;
  /** u + rate × hours left. */
  projected_own: number | null;
  reaches_target_at: string | null;
}

export interface PaceAccount {
  account_id: number;
  label: string;
  mark: PaceMark | null;
  mark_text: string;
  /** At most 14 characters, for the TUI PACE column and `quota_pool.accounts[].pace`. */
  cell: string;
  long: WindowPace;
  short: WindowPace | null;
  /** Points that expire unused at this account's current reset, at the pool rate. */
  expiring_points: number;
  required_per_hour: number | null;
  /** The account's quota reserve; its target is `target_percent` less this. */
  reserve_percent: number;
}

export interface PaceBand {
  floor_per_hour: number;
  ceiling_per_hour: number;
  add_to_floor: number | null;
  add_to_ceiling: number | null;
  agents_to_floor: number | null;
  agents_to_ceiling: number | null;
}

export interface PaceText {
  headline: string;
  sentence: string;
  line: string;
  /** At most 24 characters. */
  statusline: string;
  /** The 5-hour "right now" line. */
  right_now: string;
  /**
   * What to do about a dry forecast (`hot`, `tight`), for the always-visible line: the banked-reset
   * advice when there is one, else the number of agents to stop, else "add an account". Null
   * otherwise.
   */
  action: string | null;
}

export interface EnginePace {
  engine: Engine;
  computed_at: string;
  horizon_until: string | null;
  target_percent: number;
  strategy: string;
  assumes_expiring_first: boolean;
  verdict: PaceVerdict;
  raw_verdict: PaceVerdict;
  verdict_since: string;
  confidence: 'normal' | 'low';
  reasons: PaceReason[];
  demand: {
    per_hour: number | null;
    basis: DemandBasis;
    recent_per_hour: number | null;
    active_sessions: number;
    per_agent_per_hour: number | null;
  };
  band: PaceBand | null;
  waste: { total: number; by_account: Array<{ account_id: number; points: number; at: string }> };
  dry: Array<{ from: string; until: string }>;
  now: { with_room: number; counted: number; next_short_reset_at: string | null };
  accounts: PaceAccount[];
  excluded: Array<{ account_id: number; label: string; reason: PaceExclusion }>;
  text: PaceText;
  /**
   * The 14-day chart (`quota-pace/chart.ts`), attached by the worker. Cached
   * with the pace but served only by `GET /admin/accounts/pace/chart`.
   */
  chart?: PaceChart;
  /** Claude: when to spend the pool's banked resets (`banked-resets/pace.ts`), absent without one. */
  banked?: PaceBankedAdvice;
}

// ---------------------------------------------------------------------------
// The 14-day chart (`quota-pace/chart.ts`)

export interface ChartPoint {
  at: string;
  used: number;
  /** The stretch from the previous point to this one had no reading (drawn as an estimate). */
  unobserved?: true;
}

export interface ChartReset {
  at: string;
  when: 'past' | 'future';
  /**
   * Used share at the reset: the last reading before it (past), the forecast
   * (future), null when nothing was read in that window or there is no rate.
   */
  used_percent: number | null;
  /** Past: the last reading was older than 10 min at the reset, so the share is a lower bound. */
  lower_bound: boolean;
  /** Points left below the target at the reset: expired (past) or expiring at the current pace (future). */
  expiring_points: number | null;
  /** Past: no reading since this reset; the line after it is assumed to start from 0 %. */
  assumed: boolean;
}

export interface ChartAccount {
  account_id: number;
  label: string;
  /** Stable colour slot: the account's place among the engine's accounts by id. */
  slot: number;
  counted: boolean;
  excluded_reason: PaceExclusion | null;
  freshness: PaceFreshness | null;
  observed_at: string | null;
  measured: ChartPoint[];
  forecast: ChartPoint[];
  resets: ChartReset[];
}

export type ChartSummaryPart = { text: string } | { at: string };

export interface PaceChart {
  engine: EnginePace['engine'];
  computed_at: string;
  from: string;
  until: string;
  target_percent: number;
  /** The pace's own horizon (its latest current reset); the forecast past it runs the same pool on. */
  horizon_until: string | null;
  /** False for engines that keep only the newest reading (Grok, Kimi): no measured line, only that reading. */
  history: boolean;
  demand_per_hour: number | null;
  accounts: ChartAccount[];
  /** Pool average of the counted accounts. */
  average: { measured: ChartPoint[]; forecast: ChartPoint[]; measured_accounts: number; counted: number };
  /** Times with no quota on any counted account, within the chart. */
  dry: Array<{ from: string; until: string; beyond_horizon: boolean }>;
  /** One sentence for the operator, with instants for the console to render in local time. */
  summary: ChartSummaryPart[];
}

// ---------------------------------------------------------------------------
// Banked-reset advice (`banked-resets/advice.ts`, `banked-resets/pace.ts`)

export type BankedAdviceState = 'use_now' | 'window' | 'hold' | 'expires_unused' | 'not_usable' | 'on_demand';

export interface BankedResetAdvice {
  state: BankedAdviceState;
  from: string | null;
  until: string | null;
  /** Dry hours avoided (weekly/full), null otherwise. */
  gain_hours: number | null;
  text: string;
}

/** `EnginePace.banked`: advice per account and grant (`<account id>:<grant key>`), and the pool's one-line recommendation. */
export interface PaceBankedAdvice {
  advice: Record<string, BankedResetAdvice>;
  line: string | null;
}

// ---------------------------------------------------------------------------
// Responses

/** One engine in `GET /admin/accounts/pace`: the cached pace without its chart. */
export type EnginePaceView = Omit<EnginePace, 'chart'>;

/** `GET /admin/accounts/pace`. Engines switched off fleet-wide, or without an account, are omitted. */
export interface QuotaPaceResponse {
  computed_at: string;
  engines: Partial<Record<Engine, EnginePaceView>>;
}

/** `GET /admin/accounts/pace/chart`: the same engines' 14-day charts. */
export interface QuotaPaceChartResponse {
  computed_at: string;
  engines: Partial<Record<Engine, PaceChart>>;
}
