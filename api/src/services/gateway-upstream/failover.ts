/**
 * Failover policy for the upstream forward. Keys are used sticky round robin:
 * every request starts at the provider's current key, and a key that answers
 * after the ones before it failed becomes the new current key, so the gateway
 * stays on it until it fails in turn (see `orderCandidates`).
 *
 * Keys with a monthly credit come first, soonest reset first; see
 * `requestOrder` for the three tiers.
 *
 * Failover happens only before the first response byte reaches the client, and
 * only for answers that say "this key, not this request": a connection failure,
 * 401, 403, 429, or the provider's refusal of a used-up credit (Anthropic's
 * "credit balance is too low", OpenAI's `insufficient_quota`, recognised from a
 * small error body; see `mayBeCreditRefusal`). The last key's refusal is passed through unchanged
 * and leaves the current key alone, unless the route has the emulated fallback
 * (`exhaustible` in `index.ts`): then it is recorded the same way and the
 * fallback answers instead. Every other status (including 5xx and Anthropic's
 * 529) is committed as the answer.
 *
 * A 401 does not invalidate a key on the spot: OpenAI answers 401 for a
 * restricted key that lacks one scope, so any gateway client could otherwise
 * switch a working key off. It puts the key in a short cooldown and asks for a
 * background re-verification; only that verification marks it invalid.
 */
import type { IncomingHttpHeaders } from 'node:http';
import type { CreditRank } from '../provider-credit/state.js';

export type StatusClass = 'unauthorized' | 'forbidden' | 'rate_limited' | 'credit_exhausted' | 'commit';

export function classifyStatus(status: number): StatusClass {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  return 'commit';
}

/**
 * Whether an answer may be the provider's refusal of a used-up credit, so its
 * small error body is worth reading. Anthropic documents the message but not
 * the status; its 401 and 429 already fail over on their own. OpenAI answers a
 * used-up quota with 429, like a rate limit, so only the body tells them apart.
 */
export function mayBeCreditRefusal(provider: string, status: number): boolean {
  if (provider === 'openai') return status === 429;
  return provider === 'anthropic' && status >= 400 && status < 500 && status !== 401 && status !== 404 && status !== 429;
}

export const RETRY_AFTER_DEFAULT_S = 30;
export const RETRY_AFTER_MIN_S = 1;
export const RETRY_AFTER_MAX_S = 300;
/** After a 401 the key waits this long while its re-verification runs. */
export const UNAUTHORIZED_COOLDOWN_S = 60;
/** After the provider refused for a used-up credit; the key also moves to the exhausted tier. */
export const CREDIT_EXHAUSTED_COOLDOWN_S = RETRY_AFTER_MAX_S;

function header(headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Cooldown after a 429, from `retry-after-ms` / `retry-after`, clamped to 1–300 s (default 30 s). */
export function retryAfterSeconds(
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>,
  now = Date.now(),
): number {
  const clamp = (s: number) => Math.min(RETRY_AFTER_MAX_S, Math.max(RETRY_AFTER_MIN_S, Math.ceil(s)));
  const ms = Number(header(headers, 'retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return clamp(ms / 1000);
  const raw = header(headers, 'retry-after')?.trim();
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return clamp(seconds);
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return clamp((at - now) / 1000);
  }
  return RETRY_AFTER_DEFAULT_S;
}

/** In-process cooldowns per provider key id. Lost on restart, which is fine. */
export class KeyCooldowns {
  private readonly until = new Map<number, number>();

  set(id: number, seconds: number, now = Date.now()): void {
    const next = now + seconds * 1000;
    if ((this.until.get(id) ?? 0) < next) this.until.set(id, next);
  }

  /** Milliseconds-epoch the key cools down until, or null when it is ready. */
  coolingUntil(id: number, now = Date.now()): number | null {
    const at = this.until.get(id);
    if (at === undefined) return null;
    if (at <= now) {
      this.until.delete(id);
      return null;
    }
    return at;
  }
}

/** A key as the order sees it: its manual position and its monthly credit, if any. */
export interface OrderedKey {
  id: number;
  sortOrder: number;
  /** Null: no credit configured. */
  credit?: CreditRank | null;
}

const bySortOrder = (a: OrderedKey, b: OrderedKey) => a.sortOrder - b.sortOrder || a.id - b.id;

/**
 * The order a request tries a provider's usable keys in, ignoring cooldowns.
 * Three tiers:
 *
 *  1. Keys with credit left, soonest reset first (the credit that lapses
 *     first is used up first), then `sort_order`, then id.
 *  2. Keys without a credit: sticky round robin as before, `sort_order` then
 *     id rotated so the provider's current key (the one that last answered)
 *     comes first; a current key that is not in this tier starts at the top.
 *  3. Keys whose credit is used up (by this server's estimate, or because the
 *     provider refused for it this cycle): still a fallback, in `sort_order`.
 *
 * The provider's preferred key (`preferredId`, chosen by the admin) leads ahead
 * of the three tiers while its credit is not used up; once it is (by the
 * estimate or because the provider refused), it stays in its tier and the
 * normal order applies until the credit renews. A pinned key (`pinnedId`, the
 * route's `provider_key_id`) leads ahead of everything, credit or not; the
 * others keep their order behind it. A preferred or pinned key that is not
 * among `keys` (paused, rejected, deleted) changes nothing.
 */
export function requestOrder<T extends OrderedKey>(
  keys: readonly T[],
  currentId: number | null = null,
  pinnedId: number | null = null,
  preferredId: number | null = null,
): T[] {
  const credit = keys
    .filter((key) => key.credit && !key.credit.exhausted)
    .sort((a, b) => a.credit!.resetAt - b.credit!.resetAt || bySortOrder(a, b));
  const plain = keys.filter((key) => !key.credit).sort(bySortOrder);
  const start = Math.max(0, plain.findIndex((key) => key.id === currentId));
  const exhausted = keys.filter((key) => key.credit?.exhausted).sort(bySortOrder);
  const tiers = [...credit, ...plain.slice(start), ...plain.slice(0, start), ...exhausted];
  const preferred = preferredId === null ? -1 : tiers.findIndex((key) => key.id === preferredId && !key.credit?.exhausted);
  const ordered = lead(tiers, preferred);
  return lead(ordered, pinnedId === null ? -1 : ordered.findIndex((key) => key.id === pinnedId));
}

/** `keys` with the entry at `index` moved to the front; unchanged for -1 or 0. */
function lead<T>(keys: T[], index: number): T[] {
  return index <= 0 ? keys : [keys[index]!, ...keys.slice(0, index), ...keys.slice(index + 1)];
}

/**
 * Candidate order of one request: `requestOrder` (with the route's pin), then
 * keys in cooldown move to the end (earliest-ready first) but stay
 * candidates, so a single key in cooldown is still tried rather than refusing
 * the request. A pinned key in cooldown therefore waits behind the ready ones.
 */
export function orderCandidates<T extends OrderedKey>(
  keys: readonly T[],
  cooldowns: KeyCooldowns,
  now = Date.now(),
  currentId: number | null = null,
  pinnedId: number | null = null,
  preferredId: number | null = null,
): T[] {
  const ordered = requestOrder(keys, currentId, pinnedId, preferredId);
  const ready = ordered.filter((key) => cooldowns.coolingUntil(key.id, now) === null);
  const cooling = ordered
    .filter((key) => cooldowns.coolingUntil(key.id, now) !== null)
    .sort((a, b) => cooldowns.coolingUntil(a.id, now)! - cooldowns.coolingUntil(b.id, now)!);
  return [...ready, ...cooling];
}
