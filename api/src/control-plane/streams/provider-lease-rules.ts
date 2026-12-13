/**
 * The small rules of a provider lease (`provider_account_sessions`), in one
 * place so the pool, the switch, the quota stops and the refresh fence never
 * disagree about which leases hold. No imports: every reader of leases may use
 * it without pulling in the lease stream.
 */

/** How long a timed provider lease lives per acquire or heartbeat renewal. */
export const PROVIDER_LEASE_TTL_MS = 300_000;

interface LeaseTiming {
  ownershipMode: string | null;
  expiresAt: string;
}

/**
 * Whether a lease holds: a connection-owned lease until it is released or
 * reaped (`reapAbandonedProviders`), a timed one until its expiry. `now` may
 * be an ISO time; both are compared as instants, never as text.
 */
export function isLiveLease(row: LeaseTiming, now: number | string = Date.now()): boolean {
  return row.ownershipMode === 'connection' || Date.parse(row.expiresAt) > (typeof now === 'string' ? Date.parse(now) : now);
}

/**
 * Whether a timed lease has run out and may be removed. Not the negation of
 * `isLiveLease`: a timed lease whose expiry cannot be read is neither live
 * nor expired, so it is never removed for it.
 */
export function leaseExpired(row: LeaseTiming, now: number = Date.now()): boolean {
  return row.ownershipMode !== 'connection' && Date.parse(row.expiresAt) <= now;
}
