import type { OwnerRuntime } from '../control-plane/state/runtime.js';
import { isLiveLease } from '../control-plane/streams/provider-lease-rules.js';
import { usageSilent } from './account-view.js';

/** One Claude account a host's sessions use without usage reports (host page, 2026-12-15). */
export interface HostUsageSilence {
  account_id: number;
  account_label: string;
  /** The earliest bind of a live session of this host to the account. */
  since: string;
  /** The account's newest usage reading, from any host or the server; null: never read. */
  last_reading_at: string | null;
}

/**
 * The Claude accounts whose live sessions on this host have held them for
 * `USAGE_SILENCE_MS` while no usage reading of the account arrived in that
 * time: the same rule as the accounts row (`usageSilent` in account-view.ts,
 * `silentUsageHosts`). Claude usage comes only from a host's statusline (or a
 * server read after a reset); the server never polls it, so this only reads
 * what is on record. Ordered by account ID.
 */
export function hostUsageSilence(owner: OwnerRuntime, hostId: number, now = Date.now()): HostUsageSilence[] {
  owner.assertOwner();
  const snapshot = owner.state.snapshot();
  const since = new Map<number, string>();
  for (const lease of snapshot.table('providerAccountSessions').by('hostId', hostId)) {
    if (lease.engine !== 'claude' || !isLiveLease(lease, now)) continue;
    const bound = lease.boundAt ?? lease.createdAt;
    if (!bound) continue;
    const earlier = since.get(lease.accountId);
    if (!earlier || Date.parse(bound) < Date.parse(earlier)) since.set(lease.accountId, bound);
  }
  const silent: HostUsageSilence[] = [];
  for (const [accountId, bound] of [...since].sort((a, b) => a[0] - b[0])) {
    const account = snapshot.table('providerAccounts').get(accountId as never);
    if (!account || account.engine !== 'claude' || account.state === 'removing' || account.state === 'removed') continue;
    const newest = [...snapshot.table('claudeUsageSnapshots').by('accountId', accountId)].sort((a, b) => b.id - a.id)[0];
    const fetched = newest?.fetchedAt ?? null;
    if (usageSilent('claude', bound, fetched, now)) silent.push({ account_id: accountId, account_label: account.label, since: bound, last_reading_at: fetched });
  }
  return silent;
}
