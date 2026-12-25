/**
 * The monthly API credit of one provider key as of now: the stored cycle
 * (`provider_api_keys.credit_*`) plus the spend still coalescing in memory
 * (`gateway-upstream/telemetry.ts`), rolled over when the cycle has ended.
 *
 * A stored cycle that is not the current one reads as a fresh cycle (nothing
 * spent, nothing flagged), so no job has to reset rows at the boundary. Spend
 * that was buffered before a manual correction (`credit_adjusted_at` changed)
 * is not counted: the correction replaces it.
 *
 * Calibration: a cycle is *fully metered* when its start is a reset this
 * server saw (a detected renewal, `credit_renewed_at`, learned the reset day)
 * and this server metered the key's credit configuration from before the
 * cycle began (`credit_metered_from` at or before the cycle start). A typed
 * reset day is not enough: if it is wrong, the cycle boundary is wrong and the
 * gap says nothing about the estimate. The provider's refusal of a used-up
 * credit is the only provider reading there is, so the estimate at that moment
 * (`credit_refused_spent_micros`) against the credit is the estimate's error,
 * but only for a fully metered cycle.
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
  /** Since when the current credit configuration is metered (0181); absent on older fixtures. */
  creditMeteredFrom?: string | null;
  /** The estimate when the provider first refused this cycle (0181). */
  creditRefusedSpentMicros?: number | null;
  /** When a refused credit was last seen working again (0181). */
  creditRenewedAt?: string | null;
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
  /** Pending micros at the moment of the refusal (`exhaustedAt`); the stored cycle's spend is added at flush. */
  refusedAtMicros?: number | null;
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
  /** Since when the current credit configuration is metered; null when unknown. */
  meteredFrom: string | null;
  /** The cycle starts at a reset this server saw and was metered from then: the estimate at a refusal measures its error. */
  fullyMetered: boolean;
  /** The estimate of this cycle's spend when the provider first refused; null without a refusal. */
  refusedSpentMicros: number | null;
  /** When a refused credit was last seen working again (the reset day is learned from it). */
  renewedAt: string | null;
}

/** The estimate's error in percent of the credit at a refusal of a fully metered cycle: negative = estimated too low. */
export function estimateErrorPercent(view: CreditView): number | null {
  if (!view.exhaustedAt || view.refusedSpentMicros === null || !view.fullyMetered) return null;
  const credit = view.amountCents * MICROS_PER_CENT;
  return Math.round(((view.refusedSpentMicros - credit) / credit) * 1000) / 10;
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
  const storedRefusal = storedCurrent && row.creditExhaustedAt ? (row.creditRefusedSpentMicros ?? null) : null;
  const pendingRefusal =
    pendingCurrent && pending!.exhaustedAt && !(storedCurrent && row.creditExhaustedAt)
      ? (storedCurrent ? row.creditSpentMicros : 0) + (pending!.refusedAtMicros ?? pending!.micros)
      : null;
  const meteredFrom = row.creditMeteredFrom ?? null;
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
    meteredFrom,
    fullyMetered: !!row.creditRenewedAt && meteredFrom !== null && Date.parse(meteredFrom) <= Date.parse(period.start),
    refusedSpentMicros: exhaustedAt ? (storedRefusal ?? pendingRefusal) : null,
    renewedAt: row.creditRenewedAt ?? null,
  };
}

/** What the failover order needs from a key's credit. */
export interface CreditRank {
  exhausted: boolean;
  /** Milliseconds epoch of the next reset. */
  resetAt: number;
  /** Milliseconds epoch of the provider's refusal this cycle; a later success on the key is a renewal. */
  refusedAt?: number | null;
}

export function creditRank(view: CreditView | null): CreditRank | null {
  return view
    ? { exhausted: view.exhausted, resetAt: Date.parse(view.periodEnd), refusedAt: view.exhaustedAt ? Date.parse(view.exhaustedAt) : null }
    : null;
}

/**
 * The provider's refusal of a used-up credit. Anthropic answers "Your credit
 * balance is too low to access the Anthropic API…" (documented on its API
 * credits page; the HTTP status is not, so the body decides). OpenAI answers
 * 429 with the error code `insufficient_quota` (a rate limit carries
 * `rate_limit_exceeded`). Matched on a small error body only; the text is never
 * stored or echoed.
 */
export function isCreditExhaustedBody(provider: string, text: string): boolean {
  if (provider === 'anthropic') return /credit balance is too low/i.test(text);
  if (provider !== 'openai') return false;
  try {
    const error = (JSON.parse(text) as { error?: { code?: unknown; type?: unknown } | null } | null)?.error;
    return error?.code === 'insufficient_quota' || error?.type === 'insufficient_quota';
  } catch {
    return false;
  }
}
