import { HOUR_MS, simulatePool, spanText, type SimAccount } from '../quota-pace.js';
import type { BankedResetKind } from './claude.js';
import type { BankedResetGrantState } from './view.js';
import type { BankedResetAdvice } from '../../contracts/quota-pace.js';

/**
 * When to spend a banked reset, from the pool's own pace simulation
 * (`quota-pace.ts` `simulatePool`). Pure: the quota-pace worker feeds it the
 * pace it just computed and caches the answer next to it.
 *
 * - weekly/full: every hour from now (or the grant's start) to its end is a
 *   candidate; spending the reset there refills the account to the target and
 *   keeps its schedule. The gain is the dry hours avoided against not spending
 *   it. The corridor is the contiguous run of candidates around the best one
 *   that gain at least 90 % of the best, starting no earlier than an hour
 *   before the pool first runs dry (equal gain sooner only gives up the option). Grants are placed one after another,
 *   soonest end first, each with the earlier ones applied.
 * - No gain before the grant ends: `expires_unused`, with the hours where the
 *   account has used the most and its own reset is still a day away (it gives
 *   back the most there).
 * - fable: gives back what Fable used of the weekly limit; worth it once that
 *   is high and the weekly reset is two days away or more.
 * - session: worth it when the 5-hour window is full with more than 90 min to go.
 *
 * Edges are whole hours and move only by more than two hours (hysteresis), so
 * the advice does not flicker with every reading.
 */

// The wire types live in the import-free contract the console imports; their names stay here.
export type { BankedAdviceState, BankedResetAdvice } from '../../contracts/quota-pace.js';

/**
 * Names one account's grant in the advice map. `grant_key` alone does not: several accounts can
 * hold the same grant, and each account's advice follows its own usage and reset.
 */
export const bankedAdviceKey = (accountId: number, grantKey: string) => `${accountId}:${grantKey}`;

export interface AdviceGrant {
  accountId: number;
  grant_key: string;
  kind: BankedResetKind;
  state: BankedResetGrantState;
  resets_left: number;
  starts_at: string | null;
  ends_at: string | null;
  use_requires_limit: boolean;
  percent_used: Record<string, number>;
}

export interface AdviceInput {
  now: number;
  /** Pool demand in points per hour (null: unknown, no simulation). */
  demand: number | null;
  /** The counted accounts as the pace simulated them. */
  accounts: readonly SimAccount[];
  labels: ReadonlyMap<number, string>;
  /** 5-hour window per account. */
  short: ReadonlyMap<number, { used: number | null; resetsAt: number | null }>;
  cooldownUntil: ReadonlyMap<number, number | null>;
  grants: readonly AdviceGrant[];
  /** The last advice, by `bankedAdviceKey`. */
  previous?: ReadonlyMap<string, BankedResetAdvice>;
}

export const ADVICE_CORRIDOR_SHARE = 0.9;
export const ADVICE_MIN_GAIN_HOURS = 0.25;
export const ADVICE_HYSTERESIS_MS = 2 * HOUR_MS;
const MAX_SPAN_MS = 35 * 86_400_000;
const LIVE = new Set<BankedResetGrantState>(['usable', 'held', 'pending']);

const ms = (iso: string | null | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
};
const iso = (t: number) => new Date(t).toISOString();
const ceilHour = (t: number) => Math.ceil(t / HOUR_MS) * HOUR_MS;
const inText = (t: number, now: number) => (t <= now + 30 * 60_000 ? 'now' : `in ${spanText(t - now)}`);

/** Capacity of the account at `t` on a simulated polyline. */
export function capacityAt(path: ReadonlyArray<{ t: number; capacity: number }> | undefined, t: number): number | null {
  if (!path?.length) return null;
  let value = path[0]!.capacity;
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!;
    if (p.t > t) {
      const prev = path[i - 1];
      if (!prev || p.t === prev.t) return value;
      return prev.capacity + ((p.capacity - prev.capacity) * (t - prev.t)) / (p.t - prev.t);
    }
    value = p.capacity;
  }
  return value;
}

/** The contiguous run of candidates around `best` scoring at least `share` of it. */
function corridor(scores: ReadonlyArray<{ t: number; score: number }>, share: number) {
  let bestIndex = -1;
  for (let i = 0; i < scores.length; i++) if (bestIndex < 0 || scores[i]!.score > scores[bestIndex]!.score + 1e-9) bestIndex = i;
  if (bestIndex < 0) return null;
  const best = scores[bestIndex]!;
  const floor = best.score * share;
  let lo = bestIndex;
  let hi = bestIndex;
  while (lo > 0 && scores[lo - 1]!.score >= floor) lo--;
  while (hi < scores.length - 1 && scores[hi + 1]!.score >= floor) hi++;
  return { best, from: scores[lo]!.t, until: scores[hi]!.t + HOUR_MS };
}

/** Words of an advice for its corridor, rendered at the current time. */
type Render = (from: number, until: number) => string;

function steady(next: BankedResetAdvice, previous: BankedResetAdvice | undefined, render?: Render): BankedResetAdvice {
  if (!previous || previous.state !== next.state || !next.from || !previous.from || !next.until || !previous.until) return next;
  const moved = Math.abs(Date.parse(next.from) - Date.parse(previous.from)) > ADVICE_HYSTERESIS_MS ||
    Math.abs(Date.parse(next.until) - Date.parse(previous.until)) > ADVICE_HYSTERESIS_MS;
  if (moved) return next;
  // The edges stay; the sentence names them relative to now, so it is written anew.
  const from = Date.parse(previous.from);
  const until = Date.parse(previous.until);
  return { ...next, from: previous.from, until: previous.until, text: render ? render(from, until) : next.text };
}

/** The advice for each live grant, by `bankedAdviceKey`. */
export function bankedResetAdvice(input: AdviceInput): Map<string, BankedResetAdvice> {
  const { now } = input;
  const out = new Map<string, BankedResetAdvice>();
  const byId = new Map(input.accounts.map((a) => [a.id, a]));
  const name = (id: number) => input.labels.get(id) ?? `account ${id}`;
  const set = (g: AdviceGrant, advice: BankedResetAdvice, render?: Render) => {
    const key = bankedAdviceKey(g.accountId, g.grant_key);
    out.set(key, steady(advice, input.previous?.get(key), render));
  };
  const placed = new Map<number, number[]>();
  const withBonuses = () => input.accounts.map((a) => ({ ...a, bonuses: [...(a.bonuses ?? []), ...(placed.get(a.id) ?? [])] }));

  const live = input.grants
    .filter((g) => LIVE.has(g.state) && g.resets_left > 0)
    .sort((a, b) => (ms(a.ends_at) ?? Infinity) - (ms(b.ends_at) ?? Infinity) || a.grant_key.localeCompare(b.grant_key));

  for (const g of live) {
    const end = ms(g.ends_at);
    const account = byId.get(g.accountId);
    if (g.kind === 'session') {
      const short = input.short.get(g.accountId);
      const full = short?.used !== null && short?.used !== undefined && short.used >= 95;
      const far = short?.resetsAt !== null && short?.resetsAt !== undefined && short.resetsAt - now > 90 * 60_000;
      set(g, full && far
        ? { state: 'use_now', from: iso(now), until: iso(short!.resetsAt!), gain_hours: null, text: `Use it now: the 5-hour limit is full and resets only in ${spanText(short!.resetsAt! - now)}.` }
        : { state: 'on_demand', from: null, until: null, gain_hours: null, text: 'Keep it for a full 5-hour limit with more than 90 min to go.' });
      continue;
    }
    if (g.kind === 'fable') {
      const used = g.percent_used.seven_day_overage_included ?? null;
      const reset = account?.resetAt ?? null;
      const far = reset !== null && reset - now >= 48 * HOUR_MS;
      if (used !== null && used >= 50 && far)
        set(g, { state: 'use_now', from: iso(now), until: iso(reset!), gain_hours: null, text: `Worth using: Fable has used ${used} % of the weekly limit and it resets only in ${spanText(reset! - now)}.` });
      else
        set(g, {
          state: 'hold', from: null, until: null, gain_hours: null,
          text: used === null
            ? 'Keep it until Fable has used much of the weekly limit with days to go.'
            : `Keep it: Fable has used ${used} % of the weekly limit${reset !== null && !far ? `, and it resets in ${spanText(reset - now)}` : ''}.`,
        });
      continue;
    }
    // weekly / full
    if (g.state === 'pending' && !ms(g.starts_at)) {
      set(g, { state: 'not_usable', from: null, until: null, gain_hours: null, text: 'Not started yet.' });
      continue;
    }
    if (!account || input.demand === null || end === null) {
      set(g, { state: 'hold', from: null, until: null, gain_hours: null, text: account ? 'No pace yet to plan it by; keep it until this account runs out.' : 'This account is not counted in the pace; keep it until it runs out.' });
      continue;
    }
    const start = ceilHour(Math.max(now, ms(g.starts_at) ?? now, input.cooldownUntil.get(g.accountId) ?? now));
    const last = Math.min(end, now + MAX_SPAN_MS);
    if (start >= last) {
      set(g, { state: 'not_usable', from: null, until: null, gain_hours: null, text: 'No usable time left before it expires.' });
      continue;
    }
    const horizon = Math.min(now + MAX_SPAN_MS, Math.max(last, ...input.accounts.map((a) => a.resetAt)) + 7 * 86_400_000);
    const pool = withBonuses();
    const baseline = simulatePool(pool, input.demand, now, horizon);
    const path = baseline.trajectories.get(account.id);
    const candidates: Array<{ t: number; score: number }> = [];
    // Right now, when nothing holds it back, then every whole hour.
    const times = start <= ceilHour(now) ? [now] : [];
    for (let t = start; t < last; t += HOUR_MS) if (t > now) times.push(t);
    for (const t of times) {
      // Needs the limit: only once the account is out of capacity in the baseline.
      if (g.use_requires_limit && (capacityAt(path, t) ?? 0) > 0.5) continue;
      const trial = pool.map((a) => (a.id === account.id ? { ...a, bonuses: [...(a.bonuses ?? []), t] } : a));
      const gain = baseline.dryHours - simulatePool(trial, input.demand, now, horizon).dryHours;
      candidates.push({ t, score: gain });
    }
    const run = corridor(candidates, ADVICE_CORRIDOR_SHARE);
    if (run && run.best.score >= ADVICE_MIN_GAIN_HOURS) {
      placed.set(account.id, [...(placed.get(account.id) ?? []), run.best.t]);
      // Equal gain earlier only gives up the option: start an hour before the pool first runs dry.
      const need = baseline.dry.find((d) => d.until > now)?.from ?? null;
      const late = need === null ? run.from : Math.min(run.best.t, Math.floor((need - HOUR_MS) / HOUR_MS) * HOUR_MS);
      const from = Math.max(now, run.from, late);
      const until = Math.min(end, run.until);
      const gain = Math.round(run.best.score * 10) / 10;
      const soon = from <= now + HOUR_MS;
      const render: Render = (f, u) => soon
        ? `Use it now on ${name(account.id)}: it saves about ${spanText(gain * HOUR_MS)} without capacity (best before ${inText(u, now)}).`
        : `Use it on ${name(account.id)} between ${inText(f, now)} and ${inText(u, now)}${g.use_requires_limit ? ', once it hits its limit' : ''}: it saves about ${spanText(gain * HOUR_MS)} without capacity.`;
      set(g, { state: soon ? 'use_now' : 'window', from: iso(from), until: iso(until), gain_hours: gain, text: render(from, until) }, render);
      continue;
    }
    // Not needed for the pool before it ends: where it gives back the most.
    const back: Array<{ t: number; score: number }> = [];
    for (let t = start; t < last; t += HOUR_MS) {
      const cap = capacityAt(path, t);
      // The account's own reset (in the baseline) must be a day away or more.
      let reset = account.resetAt;
      while (reset <= t) reset += account.lengthMs;
      if (cap === null || reset - t < 24 * HOUR_MS) continue;
      back.push({ t, score: account.refill - cap });
    }
    const best = corridor(back, ADVICE_CORRIDOR_SHARE);
    if (best && best.best.score > 1) {
      const render: Render = (f, u) =>
        `The pool should not need it before it expires in ${spanText(end - now)}. It gives back the most on ${name(account.id)} between ${inText(f, now)} and ${inText(u, now)}.`;
      const until = Math.min(end, best.until);
      set(g, { state: 'expires_unused', from: iso(best.from), until: iso(until), gain_hours: 0, text: render(best.from, until) }, render);
    } else {
      set(g, {
        state: 'expires_unused', from: null, until: null, gain_hours: 0,
        text: `The pool should not need it before it expires in ${spanText(end - now)}; use it on ${name(account.id)} whenever that account runs low.`,
      });
    }
  }
  return out;
}
