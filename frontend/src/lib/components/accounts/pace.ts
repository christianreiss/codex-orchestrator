/**
 * Display helpers for quota pace (`GET /admin/accounts/pace`). Import-free at runtime so
 * `node --test` can load it. Everything here formats or scales server numbers and puts
 * server codes into words; the pacing itself (rates, band, waste, verdict) is the server's.
 */
import type { EnginePace, PaceDemandBasis, PaceExclusion, PaceReason, PaceVerdict, PaceWindow, QuotaPaceResponse } from "../../api/accounts-pace";

/** The badge word carries the meaning (VIS-4); expiring quota is information, not a fault. */
export const VERDICTS: Record<PaceVerdict, { label: string; variant: "info" | "secondary" | "warning" | "outline" }> = {
  room: { label: "Room to spare", variant: "info" },
  on_course: { label: "On course", variant: "secondary" },
  // A dry span after an account has refilled: the next readings may dissolve it (C1, D-17).
  tight: { label: "Tight", variant: "secondary" },
  // Dry within 24 h or before the next weekly reset: the operator has to act (D-17).
  hot: { label: "Too hot", variant: "warning" },
  unknown: { label: "Usage unavailable", variant: "outline" },
};

/** Same words as the server's `EXCLUSION_WORDS` (`quota-pace.ts`), which sends only the code. */
export const EXCLUSION_WORDS: Record<PaceExclusion, string> = {
  paused: "paused",
  removing: "being removed",
  unverified: "not verified",
  login_required: "sign-in needed",
  unlimited: "unlimited",
  no_reading: "no reading",
  reset_passed: "reset passed, no new reading",
};

/** Why confidence is low, in the operator's terms. */
export const REASON_WORDS: Record<PaceReason, string> = {
  partial_coverage: "Some accounts have no current reading, so the pool is judged on the counted accounts only.",
  window_average: "There is no usage history to measure a rate, so the pace is the average since the window started.",
  mixed_plans: "The accounts are on different plans, so 1% is not the same amount on each; the agents figure is left out.",
  aged_with_sessions: "An account with running sessions last reported its usage more than an hour ago.",
  assumed_reset: "An account's weekly reset passed and nothing has read it since: the forecast assumes it reset (0%) until a reading arrives. Moving work onto it still needs a reading.",
};

export function basisText(basis: PaceDemandBasis): string {
  if (basis === "history_weighted") return "measured over the last 3 days, recent hours weighted most (half as much every 12 h back)";
  if (basis === "history_24h") return "measured over the last 24 h";
  if (basis === "history_partial") return "measured since the first reading (less than 3 days of history)";
  if (basis === "window_average") return "the average since each window started";
  return "";
}

const STRATEGY_WORDS: Record<string, string> = {
  balanced: "Balanced",
  exhaust: "Exhaust",
  reset_aware: "Expiring first",
  manual: "Manual",
};
export const strategyText = (strategy: string): string => STRATEGY_WORDS[strategy] ?? strategy;

/**
 * The server's sentences count in points, for agents and the terminal as well; the console says percent
 * of an account's week.
 */
export const inPercent = (text: string): string =>
  text.replace(/ points\/h\b/g, "% per hour").replace(/(\d) points? expires? at reset/g, "$1% will go unused").replace(/(\d) points?\b/g, "$1%");

/** A rate like the server's `rateText`: two decimals below 1, one below 10, none above. */
export function rateText(x: number): string {
  const a = Math.abs(x);
  const digits = a < 1 ? 2 : a < 10 ? 1 : 0;
  return (x < 0 ? "−" : "") + a.toFixed(digits);
}
export const signedRate = (x: number): string => (x >= 0 ? "+" : "") + rateText(x);
export const perHour = (x: number): string => `${rateText(x)}% per hour`;

/** "about 1 more agent running continuously" / "about 2 fewer agents"; nothing for zero or no figure. */
export function agentsText(n: number | null): string {
  if (n === null || !Number.isFinite(n) || n === 0) return "";
  const count = Math.abs(n);
  return n > 0
    ? `about ${count} more ${count === 1 ? "agent" : "agents"} running continuously`
    : `about ${count} fewer ${count === 1 ? "agent" : "agents"}`;
}

/** "40 min", "9 h" or "2 d 3 h": the server's `spanText` (`quota-pace.ts`), so a span reads the same here and in its sentences. */
export function spanText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours / 24} d`;
}

/** "in 5 d 21 h", counted like the server from the moment it computed the pace; "now" within a minute. */
export function inText(at: string, computedAt: string): string {
  const ms = Date.parse(at) - Date.parse(computedAt);
  return ms <= 60_000 ? "now" : `in ${spanText(ms)}`;
}

const withDelta = (delta: number | null, agents: number | null) =>
  [delta === null ? "" : signedRate(delta), agentsText(agents)].filter(Boolean).join(", ");

/** "To use what expires": the lowest pool rate that lets nothing expire. */
export function floorText(band: NonNullable<EnginePace["band"]>): string {
  const rate = perHour(band.floor_per_hour);
  if (band.add_to_floor !== null && band.add_to_floor <= 0) return `${rate}, already reached at the current pace`;
  const detail = withDelta(band.add_to_floor, band.agents_to_floor);
  return `At least ${rate}${detail ? ` (${detail})` : ""}`;
}

/**
 * The highest pool rate that never fills every account. No agents figure: `agents_to_ceiling` is a
 * single bound, while the server's action names the range.
 */
export function ceilingText(band: NonNullable<EnginePace["band"]>): string {
  const rate = perHour(band.ceiling_per_hour);
  const detail = withDelta(band.add_to_ceiling, null);
  const lead = band.add_to_ceiling !== null && band.add_to_ceiling < 0 ? "Stay below" : "Up to";
  return `${lead} ${rate}${detail ? ` (${detail})` : ""}`;
}

/**
 * "86%", or "≥86%" for an aged reading: usage only grows within a window, so it is a lower bound.
 * A window assumed reset after its reset passed is "0% (assumed)".
 */
export function usedText(window: Pick<PaceWindow, "used_percent" | "freshness">): string {
  if (window.freshness === "assumed_reset") return `${Math.round(window.used_percent)}% (assumed)`;
  return `${window.freshness === "aged" ? "≥" : ""}${Math.round(window.used_percent)}%`;
}

function labelOf(pace: EnginePace, id: number): string {
  return pace.accounts.find((a) => a.account_id === id)?.label ?? pace.excluded.find((a) => a.account_id === id)?.label ?? `Account #${id}`;
}

/** Points that expire unused at the current pace, per account and reset; below one point is left out. */
export function wasteRows(pace: EnginePace, nameOf?: (id: number) => string | null | undefined) {
  return pace.waste.by_account
    .map((w) => ({ account_id: w.account_id, label: nameOf?.(w.account_id) || labelOf(pace, w.account_id), points: Math.round(w.points), at: w.at }))
    .filter((w) => w.points >= 1);
}

/** Counted accounts whose long-window reading is older than ten minutes but still before its reset. */
export function agedReadings(pace: EnginePace) {
  return pace.accounts
    .filter((a) => a.long.freshness === "aged")
    .map((a) => ({ account_id: a.account_id, label: a.label, used: usedText(a.long), observed_at: a.long.observed_at }));
}

export function excludedRows(pace: EnginePace) {
  return pace.excluded.map((e) => ({ ...e, words: EXCLUSION_WORDS[e.reason] ?? e.reason }));
}

/** The engines to show, in the fleet's order, skipping any the server did not return. */
export function paceEngines(data: Partial<QuotaPaceResponse> | null | undefined, engines: readonly string[]): EnginePace[] {
  const all = (data?.engines ?? {}) as Record<string, EnginePace | undefined>;
  return engines.map((engine) => all[engine]).filter((pace): pace is EnginePace => Boolean(pace));
}

/** Where one account stands against its week: the server's `mark_text`, or null when it has none. */
export function accountMark(data: Partial<QuotaPaceResponse> | null | undefined, engine: string, accountId: number): string | null {
  const pace = (data?.engines as Record<string, EnginePace | undefined> | undefined)?.[engine];
  const text = pace?.accounts.find((a) => a.account_id === accountId)?.mark_text ?? "";
  return text.trim() ? inPercent(text) : null;
}

/**
 * What a polite live region says after a refresh: only verdicts that changed since the last
 * announced state, nothing on the first load (`previous` null) or for an engine seen first.
 */
export function verdictAnnouncement(
  previous: ReadonlyMap<string, PaceVerdict> | null,
  next: readonly Pick<EnginePace, "engine" | "verdict">[],
  label: (engine: string) => string,
): string {
  if (!previous) return "";
  return next
    .filter((pace) => previous.has(pace.engine) && previous.get(pace.engine) !== pace.verdict)
    .map((pace) => `${label(pace.engine)} quota pace is now ${VERDICTS[pace.verdict].label}.`)
    .join(" ");
}

/**
 * Where the current pace sits against the band that uses everything without running dry, as
 * percentages of one 0..max scale (max: 1.2 × the largest of the three rates). Null without a
 * band or without any rate above zero: nothing to draw, never a zero.
 */
export function paceBandGeometry(pace: Pick<EnginePace, "band" | "demand">): { floor: number; ceiling: number; now: number | null } | null {
  if (!pace.band) return null;
  const { floor_per_hour: floor, ceiling_per_hour: ceiling } = pace.band;
  const now = pace.demand.per_hour;
  const top = Math.max(floor, ceiling, now ?? 0) * 1.2;
  if (!Number.isFinite(top) || top <= 0) return null;
  const at = (x: number) => Math.min(100, Math.max(0, (x / top) * 100));
  return { floor: at(floor), ceiling: at(ceiling), now: now === null ? null : at(now) };
}

/** "1.1–2.7% per hour": the pool rates that use what expires and never fill every account. */
export const bandRangeText = (band: NonNullable<EnginePace["band"]>): string => `${rateText(band.floor_per_hour)}–${perHour(band.ceiling_per_hour)}`;

/** The band's accessible name: the same numbers the labels beside it show. */
export function bandLabel(pace: Pick<EnginePace, "band" | "demand">): string {
  if (!pace.band) return "";
  const now = pace.demand.per_hour === null ? "Current pace unavailable" : `Current pace ${perHour(pace.demand.per_hour)}`;
  return `${now}. At ${bandRangeText(pace.band)} nothing goes unused and there is always room.`;
}

/** "52%", "Nothing", or "—" while the pace is unknown (unavailable is never zero). */
export function wasteTotalText(pace: Pick<EnginePace, "demand" | "waste">): string {
  if (pace.demand.per_hour === null) return "—";
  const total = Math.round(pace.waste.total);
  return total >= 1 ? `${total}%` : "Nothing";
}

/**
 * "3 of 3 accounts", or "—" when no account is counted or none has a 5-hour reading
 * (the server then counts every account below its weekly target as having room, while
 * its own sentence says the 5-hour window is unread).
 */
export const roomNowText = (pace: Pick<EnginePace, "now" | "accounts">): string =>
  pace.now.counted > 0 && pace.accounts.some((a) => a.short !== null)
    ? `${pace.now.with_room} of ${pace.now.counted} ${pace.now.counted === 1 ? "account" : "accounts"}`
    : "—";
