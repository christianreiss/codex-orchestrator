/**
 * Whether a provider account's login is proven to work right now: the
 * condition for making it the target of a move (policy, drain, explicit
 * switch, quota continuation). Moving running work is a production decision;
 * a stored `verified` alone says nothing about today, since the server never
 * probes an OAuth head whose access token expired (canonical-auth-store.ts,
 * `unverifiableWithoutRefreshSpend`). Pure: no I/O, usable inside an owner
 * `prepare`. See docs/interface-api.md → Account switch safety.
 */

/** An OAuth access token must stay valid at least this long after the proof is used. */
export const ACCESS_PROOF_MARGIN_MS = 15 * 60_000;
/** A runner probe or provider-accepted traffic older than this no longer proves the login. */
export const PROOF_MAX_AGE_MS = 30 * 60_000;

export type ProofGap =
  | 'account_unusable'
  | 'not_verified'
  | 'login_required'
  | 'access_expired'
  | 'check_stale'
  | 'never_checked';

export interface ProofInput {
  /** provider_accounts.state */
  state: string;
  /** auth_payloads.verification_state of the current head (null: no head). */
  verificationState: string | null;
  /** auth_payloads.verification_checked_at (runner probe or traffic touch). */
  verificationCheckedAt: string | null;
  /** auth_payloads.access_expires_at; null for credentials without one (API keys). */
  accessExpiresAt: string | null;
  /** Grok/Kimi central refresh state, or `login_required` from a host rejection report. */
  refreshState?: string | null;
}

export interface Proof {
  proven: boolean;
  /** Why it is not proven (null when proven). */
  gap: ProofGap | null;
}

export function accountProof(input: ProofInput, now = Date.now()): Proof {
  if (input.state !== 'enabled') return { proven: false, gap: 'account_unusable' };
  if (input.verificationState !== 'verified') return { proven: false, gap: 'not_verified' };
  if (input.refreshState === 'login_required') return { proven: false, gap: 'login_required' };
  if (input.accessExpiresAt !== null) {
    const expires = Date.parse(input.accessExpiresAt);
    if (!Number.isFinite(expires) || expires <= now + ACCESS_PROOF_MARGIN_MS) return { proven: false, gap: 'access_expired' };
  }
  const checked = input.verificationCheckedAt ? Date.parse(input.verificationCheckedAt) : NaN;
  if (!Number.isFinite(checked)) return { proven: false, gap: 'never_checked' };
  if (now - checked > PROOF_MAX_AGE_MS) return { proven: false, gap: 'check_stale' };
  return { proven: true, gap: null };
}

export const accountProven = (input: ProofInput, now = Date.now()): boolean => accountProof(input, now).proven;
