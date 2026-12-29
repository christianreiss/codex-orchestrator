/**
 * The refresh spend's durable records, as pure data: the fence (`account_refresh_spend:<id>`) and
 * the attempt record (`account_refresh_attempt:<id>`), with their snapshot readers and the native
 * refresh window. A leaf module, so the account listing (account-renewal.ts, provider-accounts.ts)
 * can read them without importing the spend itself, whose imports lead back to the listing (an
 * import cycle that leaves the bundled server's top-level await unsettled). The spend
 * (account-refresh-spend.ts) re-exports everything here.
 */
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { PROVIDER_LEASE_TTL_MS } from '../control-plane/streams/provider-lease-rules.js';
import { ENGINE_CLAUDE, type Engine } from '../util/engine.js';

/**
 * How long past access expiry a running CLI could still be refreshing the head.
 * Codex refreshes within 5 minutes of its JWT expiry and Claude Code at expiry;
 * one lease TTL more lets that host's upload of the rotated login land.
 */
export const NATIVE_REFRESH_WINDOW_MS = 5 * 60_000 + PROVIDER_LEASE_TTL_MS;
export type SpendRefreshCode = 'holder_present' | 'recovering' | 'login_rejected' | 'rotated_elsewhere' | 'runner_unavailable' | 'unverifiable';

/**
 * How long a login whose refresh token was refused may be repaired by a host before it counts as
 * broken (operator rule 2026-12-29). A refusal alone proves nothing: a host that renewed the login
 * without telling the server holds the living token (incident 2026-12-28/29, account Buffies).
 */
export const LOGIN_RECOVERY_MS = 10 * 60_000;

export type RefreshSpendState = 'idle' | 'refreshing' | 'captured' | 'done' | 'uncertain' | 'recovering' | 'rejected' | 'rotated' | 'superseded';
/** Durable fence, one `versions` row per account. Holds no credential material. */
export interface RefreshSpendIntent {
  engine: Engine;
  state: RefreshSpendState;
  attempt_id: string;
  base_payload_id: number;
  base_digest: string;
  base_generation: number;
  candidate_payload_id: number | null;
  error_code: string | null;
  /** `recovering`: until when hosts may still bring the living login, and the provider's refusal. */
  recover_until?: string | null;
  reason?: string | null;
  started_at: string;
  updated_at: string;
}

export const refreshSpendIntentKey = (accountId: number) => `account_refresh_spend:${accountId}`;

/** The fence of an account as a snapshot holds it (`readRefreshSpendIntent`). */
export function refreshSpendIntentFrom(snapshot: OwnerStateSnapshot, accountId: number): RefreshSpendIntent | null {
  const raw = snapshot.table('versions').get(refreshSpendIntentKey(accountId))?.version;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RefreshSpendIntent;
    return parsed && typeof parsed === 'object' && typeof parsed.state === 'string' ? parsed : null;
  } catch {
    // An unreadable fence is still a fence: never treat it as permission.
    return { engine: ENGINE_CLAUDE, state: 'uncertain', attempt_id: '', base_payload_id: -1, base_digest: '', base_generation: 0, candidate_payload_id: null, error_code: 'intent_unreadable', started_at: '', updated_at: '' };
  }
}

/**
 * Until when (epoch ms) the server waits for a host to repair this head after its refresh token was
 * refused, or null when it does not. An unreadable deadline is one that has passed.
 */
export function loginRecoveryUntil(snapshot: OwnerStateSnapshot, account: { id: number; payloadId?: number | null }): number | null {
  const intent = refreshSpendIntentFrom(snapshot, account.id);
  if (intent?.state !== 'recovering' || intent.base_payload_id !== account.payloadId) return null;
  const until = Date.parse(intent.recover_until ?? '');
  return Number.isFinite(until) ? until : 0;
}

/**
 * The last refresh-spend attempt of an account that did not renew its login,
 * one `versions` row per account (`account_refresh_attempt:<id>`), so the
 * console can tell a planned renewal from one that failed
 * (docs/interface-api.md → Account switch safety → Planned renewal). It is a
 * record, never a fence: the spend never reads it. Keyed to the head it was
 * made for; a new head makes it moot. Holds no credential material.
 *
 * Recorded: `runner_unavailable` (counted, consecutive), `unverifiable`,
 * `rotated_elsewhere` and `login_rejected`. Never recorded: a success (the
 * head changes), `holder_present` and `recovering` (a host may still renew
 * or repair it: no failure), and a runner that is not configured (how the installation is set
 * up, decision D-9).
 */
export interface RefreshSpendAttempt {
  payload_id: number;
  code: SpendRefreshCode;
  reason: string | null;
  at: string;
  /** Consecutive attempts on this head with this code. */
  attempts: number;
}

export const refreshSpendAttemptKey = (accountId: number) => `account_refresh_attempt:${accountId}`;
/** Consecutive `runner_unavailable` attempts before a renewal counts as failed (the repo's "three recovery attempts" rule). */
export const RENEWAL_UNAVAILABLE_FAILURES = 3;

export function refreshSpendAttemptFrom(snapshot: OwnerStateSnapshot, accountId: number): RefreshSpendAttempt | null {
  const raw = snapshot.table('versions').get(refreshSpendAttemptKey(accountId))?.version;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RefreshSpendAttempt;
    return parsed && typeof parsed === 'object' && typeof parsed.code === 'string' && typeof parsed.payload_id === 'number' ? parsed : null;
  } catch {
    return null;
  }
}
