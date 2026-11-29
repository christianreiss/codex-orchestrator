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
  /** auth_payloads.refresh_expires_at: a refresh token past it needs a new login (`login_required`). */
  refreshExpiresAt?: string | null;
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
  if (input.refreshExpiresAt) {
    const refreshEnds = Date.parse(input.refreshExpiresAt);
    if (Number.isFinite(refreshEnds) && refreshEnds <= now) return { proven: false, gap: 'login_required' };
  }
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

/**
 * Whether an account may carry on or take new work by its stored verdict: the
 * rule for the account a scope is BOUND to and for launches without a proven
 * account. Enabled, a verified head, and for Grok/Kimi no `login_required`
 * from the central refresher (its refresh grant was refused: only a new login
 * repairs it, even though the head still reads `verified`).
 */
export function accountUsable(input: Pick<ProofInput, 'state' | 'verificationState' | 'refreshState'>): boolean {
  return input.state === 'enabled' && input.verificationState === 'verified' && input.refreshState !== 'login_required';
}

/** The payload columns a proof reads (`auth_payloads`; owner snapshot rows carry them too). */
export interface ProofPayload {
  verificationState?: string | null;
  verificationCheckedAt?: string | null;
  accessExpiresAt?: string | null;
  refreshExpiresAt?: string | null;
  credentialKind?: string | null;
}

/**
 * Credential kinds whose access token the server renews itself on demand
 * (Grok, Kimi: the server is their single refresher, and a switch renews the
 * target before it moves, `prepareTarget`). Their short access lifetime (Kimi
 * issues 15-minute tokens) is no evidence about the login; their refresh
 * state is.
 */
const SERVER_REFRESHED_KINDS = new Set(['grok_oauth', 'kimi_oauth']);

/**
 * The proof input of an account head. An OAuth head (credential metadata says
 * so) without a stored access expiry counts as expired: nothing shows its
 * access token is still good. A legacy head without credential metadata has
 * no expiry to check; its fresh runner check alone decides. A server-refreshed
 * head (Grok, Kimi) is judged by its check and refresh state, not its expiry.
 */
export function proofInput(
  state: string,
  payload: ProofPayload | null | undefined,
  refreshState: string | null = null,
  /** The expiry read from the credential itself, when the column is empty (Claude list rows). */
  fallbackAccessExpiresAt: string | null = null,
): ProofInput {
  const serverRefreshed = !!payload?.credentialKind && SERVER_REFRESHED_KINDS.has(payload.credentialKind);
  const expires = serverRefreshed ? null : (payload?.accessExpiresAt ?? fallbackAccessExpiresAt ?? null);
  const oauth = !serverRefreshed && !!payload?.credentialKind && payload.credentialKind !== 'api_key';
  return {
    state,
    verificationState: payload?.verificationState ?? null,
    verificationCheckedAt: payload?.verificationCheckedAt ?? null,
    accessExpiresAt: expires ?? (oauth ? '' : null),
    refreshState,
    refreshExpiresAt: payload?.refreshExpiresAt ?? null,
  };
}
