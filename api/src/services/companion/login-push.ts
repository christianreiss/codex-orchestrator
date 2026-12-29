import type { Database } from '../../db/client.js';
import type { Keyring } from '../../security/keyring.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { dependencyRevision } from '../../ops/schedule-obligations.js';
import { sha256Hex } from '../../security/hash.js';
import { refreshSpendAttemptKey, refreshSpendIntentKey } from '../account-refresh-record.js';
import { displayName, loginUnchecked, needsAttention, type AccountRow } from '../account-view.js';
import { readFleetEngineState } from '../engine-switch.js';
import { loginEndsAt } from '../login-expiry.js';
import { ProviderAccountsService } from '../provider-accounts.js';

/**
 * Broken sign-in pushes (operator rule 2026-12-29): an account whose login the server could not
 * repair by itself is reported once per device and login, `login:<account>:<payload id>`. The rule is
 * the console's own (`needsAttention`, or a renewal that failed: `loginUnchecked`), so a planned
 * renewal and a login still being repaired (`recovering`) say nothing. Kind `account_login`, only to
 * devices with push protocol 4. The outbox forgets a job a day after it expired, so a login still
 * broken after LOGIN_PUSH_TTL_MS is reported again.
 */
export const LOGIN_PUSH_PREFIX = 'login:';
export const LOGIN_PUSH_KIND = 'account_login';
/** Devices that render `account_login` pushes announce push protocol 4. */
export const LOGIN_PUSH_PROTOCOL = 4;
export const LOGIN_PUSH_TTL_MS = 7 * 86_400_000;

const ENGINE_WORDS: Record<string, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok', kimi: 'Kimi' };
type Account = { id: number; payloadId?: number | null };

// A sign-in that ends for good soon (`loginEndsAt`) is reported ahead: no renewal moves its end, so only a
// new sign-in keeps the account usable without a gap (operator rule 2026-12-29).
const endsAt = (row: AccountRow) => Date.parse(row.refresh_expires_at ?? '');
/** One key per end, whatever head carries it: renewals repeat the end with other milliseconds. */
const endingSourceKey = (row: AccountRow) => `${LOGIN_PUSH_PREFIX}${row.id}:ends:${new Date(endsAt(row)).toISOString().slice(0, 13)}`;

export const loginSourceKey = (account: Account) => `${LOGIN_PUSH_PREFIX}${account.id}:${account.payloadId ?? 0}`;

/** What the login scan depends on: the logins, their refresh state and the server's own renewals; hourly for expiries. */
export function loginPushRevision(snapshot: OwnerStateSnapshot, now = Date.now()): string {
  const spends = snapshot.table('providerAccounts').all()
    .map((a) => `${snapshot.setting(refreshSpendIntentKey(a.id)) ?? ''}|${snapshot.setting(refreshSpendAttemptKey(a.id)) ?? ''}`);
  return `${dependencyRevision(snapshot, ['providerAccounts', 'authPayloads', 'grokAuthRefreshState', 'kimiAuthRefreshState'])}:${Math.floor(now / 3_600_000)}:${sha256Hex(spends.join('\n'))}`;
}

/** Accounts of switched-on engines whose login only a person can repair, judged like the console judges them. */
export async function brokenLogins(db: Database, keyring: Keyring, now = Date.now()): Promise<AccountRow[]> {
  const fleet: Record<string, boolean> = { ...(await readFleetEngineState(db)) };
  const rows = (await new ProviderAccountsService(db, keyring).list(undefined, { decryptBodies: false })) as unknown as AccountRow[];
  return rows.filter((row) => fleet[row.engine] !== false && (needsAttention(row, now) || loginUnchecked(row, now)));
}

/** Working logins that end for good soon, with the key of their one push. */
export async function endingLogins(db: Database, keyring: Keyring, now = Date.now()): Promise<{ row: AccountRow; sourceKey: string }[]> {
  const fleet: Record<string, boolean> = { ...(await readFleetEngineState(db)) };
  const rows = (await new ProviderAccountsService(db, keyring).list(undefined, { decryptBodies: false })) as unknown as AccountRow[];
  return rows
    .filter((row) => fleet[row.engine] !== false && row.state === 'enabled' && !needsAttention(row, now) && loginEndsAt(row.refresh_expires_at, now) !== null)
    .map((row) => ({ row, sourceKey: endingSourceKey(row) }));
}

/** FCM data, read fresh at send time; null (canceled) when the login works again or another one replaced it. */
export async function loginPushData(
  db: Database,
  keyring: Keyring,
  job: { sourceKey: string },
  account: Account | undefined,
  now = Date.now(),
): Promise<Record<string, string> | null> {
  if (!account) return null;
  if (job.sourceKey.includes(':ends:')) {
    const ending = (await endingLogins(db, keyring, now)).find((e) => e.sourceKey === job.sourceKey)?.row;
    if (!ending) return null;
    const name = displayName(ending);
    // No `account_label`: the app then shows this summary instead of its words for a broken sign-in.
    return {
      engine: ending.engine,
      account_id: String(ending.id),
      conversation_key: `${LOGIN_PUSH_KIND}:${ending.id}`,
      summary: `${name} (${ENGINE_WORDS[ending.engine] ?? ending.engine}): the sign-in ends on ${new Date(endsAt(ending)).toISOString().slice(0, 16).replace('T', ' ')} UTC and cannot be extended. Sign in again before then.`,
    };
  }
  if (loginSourceKey(account) !== job.sourceKey) return null;
  const row = (await brokenLogins(db, keyring, now)).find((r) => r.id === account.id);
  if (!row) return null;
  const name = displayName(row);
  return {
    engine: row.engine,
    account_id: String(row.id),
    account_label: name,
    conversation_key: `${LOGIN_PUSH_KIND}:${row.id}`,
    summary: `${name} (${ENGINE_WORDS[row.engine] ?? row.engine}): the sign-in no longer works and could not be repaired automatically. Sign in again.`,
  };
}
