import type { Database } from '../db/client.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { isLiveLease } from '../control-plane/streams/provider-lease-rules.js';
import { SettingsService } from './settings.js';
import { readQuotaPolicy } from './quota-policy.js';
import { usageSilent } from './account-view.js';

/**
 * When a host last sent a Claude usage reading with a current window
 * (`POST /claude/usage/report`), whichever account it then lands on and
 * whether the pool keeps it: proof that its statusline runs. Stored in
 * `versions` as `claude_usage_host_reported_<host id>` (an ISO time). A report
 * refused by a closed insecure window or one without a usable window does not
 * count: its readings stay behind all the same.
 */
export const CLAUDE_USAGE_HOST_REPORTED_PREFIX = 'claude_usage_host_reported_';
export const claudeUsageHostReportedKey = (hostId: number) => `${CLAUDE_USAGE_HOST_REPORTED_PREFIX}${hostId}`;
/** The marker moves at most this often (a statusline reports every few minutes while a session works). */
const HOST_REPORTED_STEP_MS = 15 * 60_000;

/** Records a host's usage report (throttled to one write per HOST_REPORTED_STEP_MS). */
export async function noteClaudeUsageReport(db: Database, hostId: number, now = Date.now()): Promise<void> {
  const settings = new SettingsService(db);
  const key = claudeUsageHostReportedKey(hostId);
  const last = Date.parse((await settings.getString(key)) ?? '');
  if (Number.isFinite(last) && now - last < HOST_REPORTED_STEP_MS) return;
  await settings.set(key, new Date(now).toISOString(), { publish: false });
}

/** The host's last usage report on record, or null: never (or before this marker existed). */
export function claudeUsageHostReportedAt(state: { setting(key: string): string | null | undefined }, hostId: number): string | null {
  const raw = state.setting(claudeUsageHostReportedKey(hostId));
  return raw && Number.isFinite(Date.parse(raw)) ? raw : null;
}

/** One Claude account a host's sessions use without usage reports (host page, 2026-12-15). */
export interface HostUsageSilence {
  account_id: number;
  account_label: string;
  /** When the host's earliest live session on the account started. */
  since: string;
  /** The account's newest usage reading, from any host or the server; null: never read. */
  last_reading_at: string | null;
}

/**
 * The Claude accounts that live sessions of this host have used for
 * `USAGE_SILENCE_MS` while the host sent no usage report since they started
 * and no reading of the account arrived in that time: the accounts row's rule
 * (`usageSilent` in account-view.ts, `silentUsageHosts`). Claude usage comes
 * only from a host's statusline or a server read after a reset; the server
 * never polls it, so this only reads what is on record. An account with an
 * unlimited quota policy has nothing to fall behind, as on the row. Ordered by account ID.
 */
export async function hostUsageSilence(db: Pick<Database, 'select'>, hostId: number, now = Date.now()): Promise<HostUsageSilence[]> {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const snapshot = owner.state.snapshot();
  const reported = claudeUsageHostReportedAt(snapshot, hostId);
  const since = new Map<number, string>();
  for (const lease of snapshot.table('providerAccountSessions').by('hostId', hostId)) {
    if (lease.engine !== 'claude' || !isLiveLease(lease, now) || !lease.createdAt) continue;
    const earlier = since.get(lease.accountId);
    if (!earlier || Date.parse(lease.createdAt) < Date.parse(earlier)) since.set(lease.accountId, lease.createdAt);
  }
  const silent: HostUsageSilence[] = [];
  for (const [accountId, started] of [...since].sort((a, b) => a[0] - b[0])) {
    const account = snapshot.table('providerAccounts').get(accountId as never);
    if (!account || account.engine !== 'claude' || account.state === 'removing' || account.state === 'removed') continue;
    const newest = [...snapshot.table('claudeUsageSnapshots').by('accountId', accountId)].sort((a, b) => b.id - a.id)[0];
    const fetched = newest?.fetchedAt ?? null;
    if (!usageSilent('claude', started, fetched, reported, now)) continue;
    if ((await readQuotaPolicy(db, 'claude', accountId)).effective.unlimited) continue;
    silent.push({ account_id: accountId, account_label: account.label, since: started, last_reading_at: fetched });
  }
  return silent;
}
