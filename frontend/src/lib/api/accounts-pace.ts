/**
 * Wire types of `GET /admin/accounts/pace`, mirrored from `api/src/services/quota-pace.ts`
 * (`EnginePace`). Types only: the console formats and scales these numbers, it never paces.
 */
import type { AuthEngine } from "./auth";

export type PaceVerdict = "room" | "on_course" | "hot" | "unknown";
export type PaceFreshness = "fresh" | "aged" | "reset_passed" | "assumed_reset" | "unavailable";
export type PaceReason = "partial_coverage" | "window_average" | "mixed_plans" | "aged_with_sessions" | "assumed_reset";
export type PaceExclusion = "paused" | "removing" | "unverified" | "login_required" | "unlimited" | "no_reading" | "reset_passed";
export type PaceDemandBasis = "history_24h" | "history_partial" | "window_average" | null;

/** One quota window of one account against linear pace. */
export interface PaceWindow {
  used_percent: number;
  observed_at: string | null;
  freshness: PaceFreshness;
  resets_at: string | null;
  starts_at: string | null;
  elapsed: number | null;
  expected: number | null;
  delta: number | null;
  rate_per_hour: number | null;
  rate_basis: "history" | "history_partial" | "window_average" | null;
  required_per_hour: number | null;
  projected_own: number | null;
  reaches_target_at: string | null;
}

export interface PaceAccount {
  account_id: number;
  label: string;
  mark: "ahead" | "behind" | "on_pace" | null;
  /** Server caption, e.g. "Behind linear pace by 12 points · 48 points expire at reset"; may be empty. */
  mark_text: string;
  cell: string;
  long: PaceWindow;
  short: PaceWindow | null;
  expiring_points: number;
  required_per_hour: number | null;
}

export interface EnginePace {
  engine: AuthEngine;
  computed_at: string;
  horizon_until: string | null;
  target_percent: number;
  strategy: "balanced" | "exhaust" | "reset_aware" | "manual" | string;
  assumes_expiring_first: boolean;
  verdict: PaceVerdict;
  raw_verdict: PaceVerdict;
  verdict_since: string;
  confidence: "normal" | "low";
  reasons: PaceReason[];
  demand: {
    per_hour: number | null;
    basis: PaceDemandBasis;
    recent_per_hour: number | null;
    active_sessions: number;
    per_agent_per_hour: number | null;
  };
  band: {
    floor_per_hour: number;
    ceiling_per_hour: number;
    add_to_floor: number | null;
    add_to_ceiling: number | null;
    agents_to_floor: number | null;
    agents_to_ceiling: number | null;
  } | null;
  waste: { total: number; by_account: Array<{ account_id: number; points: number; at: string }> };
  dry: Array<{ from: string; until: string }>;
  now: { with_room: number; counted: number; next_short_reset_at: string | null };
  /** Counted accounts only. */
  accounts: PaceAccount[];
  excluded: Array<{ account_id: number; label: string; reason: PaceExclusion }>;
  text: { headline: string; sentence: string; line: string; statusline: string; right_now: string };
}

/** Engines switched off fleet-wide, or without an account, are omitted. */
export interface QuotaPaceResponse {
  computed_at: string;
  engines: Partial<Record<AuthEngine, EnginePace>>;
}
