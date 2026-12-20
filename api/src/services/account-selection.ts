/** Quota observations are percentages of each subscription, not token totals. */
export interface AccountChoice {
  id: number;
  score: number | null;
  active: number;
  lastSelectedAt: string | null;
  /**
   * Weekly reset of the newest reading, as reported (it may have passed).
   * Null or absent: never read, or the account has no quota that expires
   * (unlimited). Only the reset-aware strategy reads it.
   */
  weeklyResetsAt?: string | null;
}

/** A weekly reset further away than this is not a weekly deadline. */
export const WEEKLY_DEADLINE_MAX_MS = 8 * 86_400_000;
/** An idle unmeasured account is tried at most once per this interval. */
export const TRIAL_INTERVAL_MS = 600_000;

/**
 * When the weekly quota of an account expires, or null when that is not
 * proven: no reset on record, an unreadable one, one that has already passed
 * (the reading is stale and the new window is unknown) or one implausibly far
 * away. Unknown is never treated as "expiring soon".
 */
export function weeklyDeadline(resetsAt: string | null | undefined, now: number): number | null {
  const reset = resetsAt ? Date.parse(resetsAt) : NaN;
  return Number.isFinite(reset) && reset > now && reset - now <= WEEKLY_DEADLINE_MAX_MS ? reset : null;
}

/** Fewest reservations first, then least recently selected, then ID. */
export const selectionOrder = (a: AccountChoice, b: AccountChoice) =>
  a.active - b.active ||
  (Date.parse(a.lastSelectedAt ?? '') || 0) - (Date.parse(b.lastSelectedAt ?? '') || 0) ||
  a.id - b.id;

/** Whether an unmeasured account may take one launch to publish a reading. */
export const trialDue = (a: AccountChoice, now: number) =>
  a.score === null && a.active === 0 && (!a.lastSelectedAt || now - Date.parse(a.lastSelectedAt) >= TRIAL_INTERVAL_MS);

/**
 * How long after a window's reset the server waits before it reads an
 * account's usage itself, when nothing newer has been reported. It covers the
 * clx statusline throttle (one report per ~5 min) plus the 10 min clock
 * tolerance the report gate allows (`RESET_SLACK_MS`), so an account whose
 * session is still working reports the new window first and is never read by
 * the server. Until then the passed window scores as no reading
 * (`quotaWindowScore`), never as its old figure.
 */
export const RESET_READ_GRACE_MS = 10 * 60_000;

export function quotaWindowScore(used: number | null, resetsAt: string | null, now: number): number | null {
  if (used === null || !Number.isFinite(used)) return null;
  const reset = resetsAt ? Date.parse(resetsAt) : NaN;
  return Number.isFinite(reset) && reset <= now ? null : Math.max(0, Math.min(100, used));
}

/**
 * The largest quota reserve an account may keep. Both wrapper personas clamp
 * `quota_limit_percent` to at least 50, so a larger reserve could not be
 * enforced by the Codex wrapper's hard gate anyway.
 */
export const RESERVE_MAX_PERCENT = 50;

/** A stored or submitted reserve as a whole number 0..RESERVE_MAX_PERCENT; anything else is 0. */
export function reservePercentOf(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0;
  return Math.max(0, Math.min(RESERVE_MAX_PERCENT, n));
}

/**
 * What the reserve release needs: the account's weekly reset, the engine
 * policy's `reserve_release_hours` and its `reserve_floor_percent`.
 */
export interface ReserveRelease {
  weeklyResetsAt: string | null | undefined;
  releaseHours: number | null | undefined;
  /** The points of the reserve that are never released (`reserveFloorOf`); absent: 0. */
  floor?: number | null;
  now: number;
}

/**
 * The part of an account's reserve the release never frees (operator decision
 * 2026-12-20): the policy's `reserve_floor_percent`, but never more than the
 * reserve itself. It keeps the share for the operator's own use (the web chat)
 * until the weekly reset, however far the release has come.
 */
export function reserveFloorOf(configured: unknown, floor: unknown): number {
  return Math.min(reservePercentOf(configured), reservePercentOf(floor));
}

/**
 * The quota reserve after its release before the weekly reset (operator
 * decision 2026-12-19): within `releaseHours` of the account's proven weekly
 * reset (`weeklyDeadline`, never a guess) the reserve shrinks linearly to its
 * floor (`reserveFloorOf`, 0 without one), so what the operator has not used by
 * then goes to the fleet instead of expiring. Whole points, rounded up: never
 * less than the linear share. Without a proven reset, without a release (0
 * hours) or outside the window it is the configured reserve.
 */
export function releasedReserve(configured: unknown, release?: ReserveRelease | null): number {
  const reserve = reservePercentOf(configured);
  const hours = release?.releaseHours ?? 0;
  if (!reserve || !release || !(hours > 0)) return reserve;
  const deadline = weeklyDeadline(release.weeklyResetsAt, release.now);
  if (deadline === null) return reserve;
  const floor = reserveFloorOf(reserve, release.floor);
  const window = hours * 3_600_000;
  const left = deadline - release.now;
  return left >= window ? reserve : Math.max(floor, Math.min(reserve, floor + Math.ceil(((reserve - floor) * left) / window)));
}

/**
 * The pool score with the account's quota reserve added: the fleet treats an
 * account as `reserve` points fuller than it is, so every ceiling comparison
 * (launch threshold, hand-over, drains, headroom) stops that much earlier and
 * the rest stays free for the operator's own use. No reading stays null (a
 * passed reset is no reading), unlimited stays as scored, and full (100) stays
 * 100.
 */
export function reservedScore(score: number | null, reserve: unknown, unlimited = false): number | null {
  if (score === null || unlimited) return score;
  const r = reservePercentOf(reserve);
  return r ? Math.min(100, score + r) : score;
}

/**
 * The single scoring rule of the pool, used by `poolPosition`, the SQL launch
 * selection (`ProviderAccountsService.acquire`) and the owner's launch
 * selection (`control-plane/streams/provider-leases.ts`), so the three never
 * disagree. `windows` are the windows as scored (`quotaWindowScore`, null: no
 * current reading); `full` is a provider refusal or an emulated block.
 * `used` is the raw figure people read; `score` adds the reserve.
 */
export function accountScore(input: {
  windows: ReadonlyArray<number | null>;
  unlimited: boolean;
  full: boolean;
  reserve?: unknown;
}): { used: number | null; score: number | null } {
  const present = input.windows.filter((x): x is number => x !== null);
  const used = input.unlimited ? 0 : input.full ? 100 : present.length ? Math.max(...present) : null;
  return { used, score: reservedScore(used, input.reserve, input.unlimited) };
}

export function selectAccount(
  accounts: AccountChoice[],
  threshold: number,
  now: number,
): AccountChoice | null {
  if (!accounts.length) return null;
  const order = selectionOrder;
  // A bounded trial permits a new/reset account to publish its first reading.
  const trials = accounts.filter((a) => trialDue(a, now));
  if (trials.length) return trials.sort(order)[0]!;
  const measured = accounts.filter((a) => a.score !== null);
  const eligible = measured.filter((a) => a.score! < threshold);
  const candidates = eligible.length ? eligible : measured;
  if (!candidates.length) return [...accounts].sort(order)[0]!;
  const lowest = Math.min(...candidates.map((a) => a.score!));
  const tolerance = eligible.length ? 5 : 0;
  return candidates.filter((a) => a.score! <= lowest + tolerance).sort(order)[0]!;
}
