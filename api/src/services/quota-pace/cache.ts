/**
 * The owner's pace cache: one entry per engine, written by
 * `ops/quota-pace-worker.ts` (and once by a cold admin read). Every reader —
 * the admin console, every host's `/auth`, `GET /auth/accounts`, `quota_get`
 * and the statusline report — reads the same entry, so they agree, and none of
 * them computes: the hot paths never touch history. The previous verdict for
 * hysteresis lives here too; a restart starts again from the raw verdict.
 */
import type { Engine } from '../../util/engine.js';
import type { EnginePace, PreviousVerdict } from '../quota-pace.js';

interface Entry {
  pace: EnginePace;
  /** Owner-state revision the pace was computed from (worker bookkeeping). */
  revision: string | null;
}

const entries = new Map<Engine, Entry>();

/** The cached pace of an engine, or null on a cold cache. Never computes. */
export function readEnginePace(engine: Engine): EnginePace | null {
  return entries.get(engine)?.pace ?? null;
}

export function readEnginePaceEntry(engine: Engine): Readonly<Entry> | null {
  return entries.get(engine) ?? null;
}

/** The verdict hysteresis starts from. */
export function previousVerdict(engine: Engine): PreviousVerdict | null {
  const pace = entries.get(engine)?.pace;
  return pace ? { verdict: pace.verdict, since: pace.verdict_since } : null;
}

export function writeEnginePace(engine: Engine, pace: EnginePace, revision: string | null = null): void {
  entries.set(engine, { pace, revision });
}

export function forgetEnginePace(engine: Engine): void {
  entries.delete(engine);
}

/** Tests and restarts: forget every entry. */
export function resetPaceCache(): void {
  entries.clear();
}

/** `quota_pool.pace` on `/auth` and `/sync/bootstrap`, and `pace` on `GET /auth/accounts`. */
export function hostPaceSummary(pace: EnginePace) {
  return {
    verdict: pace.verdict,
    headline: pace.text.headline,
    line: pace.text.line,
    statusline: pace.text.statusline,
    computed_at: pace.computed_at,
  };
}

/** `accounts[].pace`: the account's cell text, "not counted" when excluded, absent when unknown. */
export function accountPaceCell(pace: EnginePace, accountId: number): string | undefined {
  const counted = pace.accounts.find((a) => a.account_id === accountId);
  if (counted) return counted.cell;
  return pace.excluded.some((e) => e.account_id === accountId) ? 'not counted' : undefined;
}

/** `pace` on `quota_get`: advisory only, `recommendation` keeps the pause meaning. */
export function agentPaceSummary(pace: EnginePace) {
  return {
    verdict: pace.verdict,
    sentence: pace.text.sentence,
    confidence: pace.confidence,
    band: pace.band
      ? { floor_per_hour: pace.band.floor_per_hour, ceiling_per_hour: pace.band.ceiling_per_hour, demand_per_hour: pace.demand.per_hour }
      : null,
    computed_at: pace.computed_at,
  };
}

/** `pace` on the `/claude/usage/report` response, for the statusline. */
export function statuslinePace(pace: EnginePace) {
  return { statusline: pace.text.statusline, computed_at: pace.computed_at };
}
