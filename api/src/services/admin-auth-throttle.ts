import ipaddr from 'ipaddr.js';
import { ApiError } from '../http/errors.js';

/**
 * Limits for the sign-in routes a caller reaches without a session. They are
 * counted in memory, per API process, in fixed windows.
 *
 * Every limit belongs to one address, so nobody can lock an operator out from
 * elsewhere. Failures against one account from all addresses together only
 * lower what each single address may still try on that account.
 *
 * That holds only while addresses tell clients apart. A request whose
 * forwarded headers were ignored comes from a proxy every client shares
 * (`req.forwardedIgnored`), and a limit on that address would lock every
 * operator out at once. Such a request skips the two address-wide limits and
 * keeps the one per address and account.
 */
export const REQUESTS_PER_ADDRESS = 60;
export const REQUEST_WINDOW_MS = 60_000;
export const FAILURES_PER_ADDRESS = 30;
export const FAILURES_PER_ADDRESS_AND_USER = 10;
/** Failures against one account, from anywhere, that count as an attack on it. */
export const FAILURES_PER_USER = 50;
export const FAILURES_PER_ADDRESS_UNDER_ATTACK = 3;
export const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_KEYS = 20_000;

interface Window {
  ends: number;
  count: number;
}

export interface Refusal {
  error: ApiError;
  /** True once per address, account and window, for the audit entry. */
  first: boolean;
}

export class AdminAuthThrottle {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Counts any request to these routes. A shared address is not counted. */
  request(address: string | null, shared = false): Refusal | null {
    if (shared) return null;
    const key = `request|${network(address)}`;
    return this.add(key, REQUEST_WINDOW_MS) > REQUESTS_PER_ADDRESS ? this.refuse([key], key) : null;
  }

  /**
   * Counts an attempt before it is checked, so parallel guesses cannot pass
   * together. `succeeded` takes it back.
   */
  attempt(address: string | null, username: string | null, shared = false): Refusal | null {
    const keys = failureKeys(address, username, shared);
    const underAttack = keys.user !== null && this.count(keys.user) >= FAILURES_PER_USER;
    const allowed = underAttack ? FAILURES_PER_ADDRESS_UNDER_ATTACK : FAILURES_PER_ADDRESS_AND_USER;
    const full: string[] = [];
    if (keys.address !== null && this.count(keys.address) >= FAILURES_PER_ADDRESS) full.push(keys.address);
    if (keys.pair !== null && this.count(keys.pair) >= allowed) full.push(keys.pair);
    if (full.length > 0) return this.refuse(full, keys.pair ?? keys.address ?? 'unknown');
    for (const key of [keys.address, keys.pair, keys.user]) if (key) this.add(key, FAILURE_WINDOW_MS);
    return null;
  }

  /** A sign-in clears what this address failed on the account before it. */
  succeeded(address: string | null, username: string | null, shared = false): void {
    const keys = failureKeys(address, username, shared);
    if (keys.address !== null) this.takeBack(keys.address, 1);
    if (keys.pair === null || keys.user === null) return;
    this.takeBack(keys.user, this.count(keys.pair));
    this.windows.delete(keys.pair);
  }

  private refuse(keys: string[], subject: string): Refusal {
    const ends = Math.max(...keys.map((key) => this.windows.get(key)!.ends));
    const seconds = Math.max(1, Math.ceil((ends - this.now()) / 1000));
    const wait = seconds <= 60 ? 'in a minute' : `in ${Math.ceil(seconds / 60)} minutes`;
    return {
      first: this.add(`refused|${subject}`, ends - this.now()) === 1,
      error: new ApiError(`Too many attempts from your address. Try again ${wait}.`, {
        status: 429,
        code: 'too_many_attempts',
        type: 'rate_limit_error',
        headers: { 'Retry-After': String(seconds) },
      }),
    };
  }

  private count(key: string): number {
    const window = this.windows.get(key);
    return window && window.ends > this.now() ? window.count : 0;
  }

  private add(key: string, lasts: number): number {
    const now = this.now();
    const window = this.windows.get(key);
    if (window && window.ends > now) return ++window.count;
    this.windows.delete(key);
    if (this.windows.size >= MAX_KEYS) this.makeRoom(now);
    this.windows.set(key, { ends: now + lasts, count: 1 });
    return 1;
  }

  private takeBack(key: string, count: number): void {
    const window = this.windows.get(key);
    if (window) window.count = Math.max(0, window.count - count);
  }

  private makeRoom(now: number): void {
    for (const [key, window] of this.windows) if (window.ends <= now) this.windows.delete(key);
    for (const key of this.windows.keys()) {
      if (this.windows.size < MAX_KEYS) return;
      this.windows.delete(key);
    }
  }
}

function failureKeys(address: string | null, username: string | null, shared: boolean) {
  const from = network(address);
  const user = username?.trim().toLowerCase().slice(0, 255) || null;
  return {
    address: shared ? null : `failure|${from}`,
    pair: user === null ? null : `failure|${from}|${user}`,
    user: user === null ? null : `user|${user}`,
  };
}

/** One IPv6 customer holds at least a /64, so that is one address here. */
function network(address: string | null): string {
  if (!address || !ipaddr.IPv6.isValid(address)) return address ?? 'unknown';
  return ipaddr.IPv6.parse(address).parts.slice(0, 4).map((part) => part.toString(16)).join(':');
}
