/**
 * The admin console's verdict on an account's login (`GET /admin/accounts`
 * `login_health`). Pure: no I/O. The console never shows a login as OK when
 * the server has no current evidence that it works (incident 2026-11-29: a
 * head whose access token had expired three days earlier and whose refresh
 * token was dead still read "verified", because the server cannot probe an
 * expired OAuth head without spending its refresh token).
 *
 * Total order, first match wins:
 * 1. `rejected` — only a new sign-in repairs it: a host reported the
 *    provider refused the refresh, Grok/Kimi central refresh says
 *    `login_required`, or the refresh token itself has expired.
 * 2. `failed`   — the last verification failed for another reason.
 * 3. `pending`  — no head, or the head was never verified.
 * 4. `ok`       — proven (account-proof.ts), or verified with a valid access
 *    token and a check no older than the verification worker's longest
 *    re-check interval plus grace (`checkMaxAgeMs`).
 * 5. `unchecked`— verified, but the access token has expired (or its expiry is
 *    unknown for an OAuth login) or nothing has checked it for too long.
 */
import { accountProof, type ProofInput } from './account-proof.js';

export type LoginHealth = 'ok' | 'unchecked' | 'rejected' | 'failed' | 'pending';

/** The verification worker re-checks a healthy head at most every 6 h (AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS). */
export const LOGIN_CHECK_GRACE_MS = 15 * 60_000;
export const DEFAULT_LOGIN_CHECK_MAX_AGE_MS = 21_600_000 + LOGIN_CHECK_GRACE_MS;

export interface LoginHealthInput extends Omit<ProofInput, 'state'> {
  /** The account has a credential head at all. */
  hasHead: boolean;
  /** auth_payloads.refresh_expires_at (Claude reports one; others null). */
  refreshExpiresAt: string | null;
  /** The head is an OAuth login (it has an access token that expires). */
  oauth: boolean;
  /** A check older than this no longer counts for `ok` without a proof. */
  checkMaxAgeMs?: number;
}

const past = (iso: string | null, now: number) => {
  if (!iso) return false;
  const at = Date.parse(iso);
  return Number.isFinite(at) && at <= now;
};

/**
 * The access expiry as the proof predicate must see it: an OAuth login whose
 * expiry is unknown is treated as expired (`''` never parses), never as an API key.
 */
export const proofAccessExpiry = (accessExpiresAt: string | null, oauth: boolean): string | null =>
  accessExpiresAt ?? (oauth ? '' : null);

export function loginHealth(input: LoginHealthInput, now = Date.now()): LoginHealth {
  if (input.refreshState === 'login_required' || past(input.refreshExpiresAt, now)) return 'rejected';
  if (input.verificationState === 'failed') return 'failed';
  if (!input.hasHead || input.verificationState !== 'verified') return 'pending';
  const accessExpiresAt = proofAccessExpiry(input.accessExpiresAt, input.oauth);
  // Login health judges the login, not the account's lifecycle: a paused account can still have a good login.
  if (accountProof({ ...input, accessExpiresAt, state: 'enabled' }, now).proven) return 'ok';
  if (accessExpiresAt !== null) {
    const expires = Date.parse(accessExpiresAt);
    if (!Number.isFinite(expires) || expires <= now) return 'unchecked';
  }
  const checked = input.verificationCheckedAt ? Date.parse(input.verificationCheckedAt) : NaN;
  if (!Number.isFinite(checked)) return 'unchecked';
  return now - checked <= (input.checkMaxAgeMs ?? DEFAULT_LOGIN_CHECK_MAX_AGE_MS) ? 'ok' : 'unchecked';
}
