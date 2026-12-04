/**
 * The cycle a provider key's monthly API credit applies to. A cycle starts at
 * 00:00 UTC on `cycleDay` of a month and ends where the next one starts. A day
 * past a month's end (29–31) is clamped to that month's last day, so a cycle
 * day of 31 starts on 28/29 February and on 30 April.
 */
export const CYCLE_DAY_MIN = 1;
export const CYCLE_DAY_MAX = 31;

export interface BillingPeriod {
  /** Inclusive, ISO 8601 UTC. */
  start: string;
  /** Exclusive, ISO 8601 UTC. */
  end: string;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** Midnight UTC of the cycle start in `month` of `year`; `month` may run past 0–11. */
function anchor(year: number, month: number, cycleDay: number): number {
  const normalized = new Date(Date.UTC(year, month, 1));
  const y = normalized.getUTCFullYear();
  const m = normalized.getUTCMonth();
  return Date.UTC(y, m, Math.min(cycleDay, daysInMonth(y, m)));
}

export function isCycleDay(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= CYCLE_DAY_MIN && (value as number) <= CYCLE_DAY_MAX;
}

export function billingPeriod(now: Date, cycleDay: number): BillingPeriod {
  const day = isCycleDay(cycleDay) ? cycleDay : 1;
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const current = anchor(year, month, day);
  const [start, end] =
    current <= now.getTime() ? [current, anchor(year, month + 1, day)] : [anchor(year, month - 1, day), current];
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}
