/**
 * The monthly API credit of one provider key as of now: the stored cycle
 * (`provider_api_keys.credit_*`) plus the spend still coalescing in memory
 * (`gateway-upstream/telemetry.ts`), rolled over when the cycle has ended.
 *
 * A stored cycle that is not the current one reads as a fresh cycle (nothing
 * spent, nothing flagged), so no job has to reset rows at the boundary. Spend
 * that was buffered before a manual correction (`credit_adjusted_at` changed)
 * is not counted: the correction replaces it.
 */
import { billingPeriod, isCycleDay } from './period.js';

/** USD micros per cent. */
export const MICROS_PER_CENT = 10_000;
/** A monthly credit above this many cents ($1,000,000) is refused as a typo. */
export const CREDIT_MAX_CENTS = 100_000_000;

export interface CreditRow {
  creditCents: number | null;
  creditResetDay: number | null;
  creditPeriodStart: string | null;
  creditSpentMicros: number;
  creditUnmetered: number;
  creditUnpricedModel: string | null;
  creditExhaustedAt: string | null;
  creditAdjustedAt: string | null;
}

/** Spend observed since the last flush, for one key and one cycle. */
export interface PendingSpend {
  periodStart: string;
  /** The row's `credit_adjusted_at` when this spend began; another value drops it. */
  adjustedAt: string | null;
  micros: number;
  unmetered: number;
  unpricedModel: string | null;
  exhaustedAt: string | null;
}

export interface CreditView {
  amountCents: number;
  resetDay: number;
  periodStart: string;
  /** Exclusive end of the cycle: the next reset. */
  periodEnd: string;
  spentMicros: number;
  /** Credit minus spend; negative once the estimate passes the credit. */
  remainingMicros: number;
  /** Used up: by this server's estimate or because the provider refused for it this cycle. */
  exhausted: boolean;
  /** The provider itself refused a request for a used-up credit this cycle. */
  exhaustedAt: string | null;
  /** Answers this cycle whose usage could not be read (the spend is a lower bound). */
  unmetered: number;
  /** Last model this cycle that was priced with the fallback rate. */
  unpricedModel: string | null;
  adjustedAt: string | null;
}

export function creditView(row: CreditRow, pending: PendingSpend | null | undefined, now = new Date()): CreditView | null {
  if (row.creditCents === null || row.creditCents === undefined || row.creditCents <= 0) return null;
  const resetDay = isCycleDay(row.creditResetDay) ? row.creditResetDay : 1;
  const period = billingPeriod(now, resetDay);
  const storedCurrent = row.creditPeriodStart === period.start;
  const pendingCurrent = !!pending && pending.periodStart === period.start && pending.adjustedAt === (row.creditAdjustedAt ?? null);
  const spentMicros = (storedCurrent ? row.creditSpentMicros : 0) + (pendingCurrent ? pending!.micros : 0);
  const exhaustedAt = (pendingCurrent ? pending!.exhaustedAt : null) ?? (storedCurrent ? row.creditExhaustedAt : null);
  const remainingMicros = row.creditCents * MICROS_PER_CENT - spentMicros;
  return {
    amountCents: row.creditCents,
    resetDay,
    periodStart: period.start,
    periodEnd: period.end,
    spentMicros,
    remainingMicros,
    exhausted: remainingMicros <= 0 || exhaustedAt !== null,
    exhaustedAt,
    unmetered: (storedCurrent ? row.creditUnmetered : 0) + (pendingCurrent ? pending!.unmetered : 0),
    unpricedModel: (pendingCurrent ? pending!.unpricedModel : null) ?? (storedCurrent ? row.creditUnpricedModel : null),
    adjustedAt: row.creditAdjustedAt ?? null,
  };
}

/** What the failover order needs from a key's credit. */
export interface CreditRank {
  exhausted: boolean;
  /** Milliseconds epoch of the next reset. */
  resetAt: number;
}

export function creditRank(view: CreditView | null): CreditRank | null {
  return view ? { exhausted: view.exhausted, resetAt: Date.parse(view.periodEnd) } : null;
}

/**
 * The provider's refusal of a used-up credit. Anthropic answers "Your credit
 * balance is too low to access the Anthropic API…" (documented on its API
 * credits page; the HTTP status is not, so the body decides). Matched on a
 * small error body only; the text is never stored or echoed.
 */
export function isCreditExhaustedBody(text: string): boolean {
  return /credit balance is too low/i.test(text);
}
