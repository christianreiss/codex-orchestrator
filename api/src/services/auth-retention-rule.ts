/**
 * When a stored credential generation may be deleted. The one rule for the
 * owner worker (`ops/maintenance-obligations.ts`) and the SQL prune.
 *
 * Claude and Codex keep a superseded login for its stored `purge_after`
 * (180 days). Grok and Kimi renew on the server every few minutes to hours, so
 * their replaced logins go after 7 days (operator decision 2026-12-12).
 */
export const AUTH_HISTORY_RETENTION_DAYS = 180;
export const RENEWED_LOGIN_RETENTION_DAYS = 7;
export const RENEWED_LOGIN_ENGINES = ['grok', 'kimi'] as const;

export interface AuthRetentionRow {
  id: number;
  accountId: number | null;
  engine: string;
  generation: number | null;
  sourceKind: string;
  createdAt: string;
  accessExpiresAt: string | null;
  supersededAt: string | null;
  purgeAfter: string | null;
}
export interface AuthRetentionContext {
  /** Engine heads, account heads, and what a Grok/Kimi refresh in flight names as its base or its candidate. */
  protectedIds: ReadonlySet<number>;
  accounts: ReadonlyMap<number, { state: string; generation: number | null }>;
}
export interface RefreshReference {
  basePayloadId: number | null;
  pendingPayloadId: number | null;
}

export function authRetentionContext(input: {
  heads: Iterable<{ payloadId: number }>;
  accounts: Iterable<{ id: number; state: string; payloadId: number | null; generation: number | null }>;
  refreshes: Iterable<RefreshReference>;
}): AuthRetentionContext {
  const protectedIds = new Set<number>();
  const accounts = new Map<number, { state: string; generation: number | null }>();
  for (const head of input.heads) protectedIds.add(head.payloadId);
  for (const account of input.accounts) {
    if (account.payloadId != null) protectedIds.add(account.payloadId);
    accounts.set(account.id, account);
  }
  for (const refresh of input.refreshes) {
    if (refresh.basePayloadId != null) protectedIds.add(refresh.basePayloadId);
    if (refresh.pendingPayloadId != null) protectedIds.add(refresh.pendingPayloadId);
  }
  return { protectedIds, accounts };
}

/** The instant from which a row may be deleted; null: it stays. */
export function authRowDueAt(row: AuthRetentionRow, context: AuthRetentionContext): number | null {
  if (context.protectedIds.has(row.id)) return null;
  const account = row.accountId == null ? undefined : context.accounts.get(row.accountId);
  const removed = account?.state === 'removed';
  if ((RENEWED_LOGIN_ENGINES as readonly string[]).includes(row.engine)) {
    // An uploaded login of a removed account stays as its tombstone: the
    // fingerprint is what refuses that login later. Renewed ones never left the server.
    if (removed && row.sourceKind !== `${row.engine}_refresh`) return null;
    // Newer than the head: a candidate that may still be promoted.
    if (!removed && (row.generation ?? 0) > (account?.generation ?? -1)) return null;
    // A candidate that lost has no `superseded_at`. The access expiry is a floor:
    // after it an old login can no longer be verified, with or without its row.
    const at = Math.max(Date.parse(row.supersededAt ?? row.createdAt) + RENEWED_LOGIN_RETENTION_DAYS * 86_400_000, row.accessExpiresAt ? Date.parse(row.accessExpiresAt) : 0);
    return Number.isFinite(at) ? at : null;
  }
  if (removed || !row.supersededAt || !row.purgeAfter) return null;
  const at = Math.max(Date.parse(row.supersededAt), Date.parse(row.purgeAfter)) + 1;
  return Number.isFinite(at) ? at : null;
}
