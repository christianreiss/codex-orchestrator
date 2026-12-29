/**
 * The planned renewal of a resting Claude/Codex login (docs/interface-api.md →
 * Account switch safety → Planned renewal; `GET /admin/accounts` `renewal`).
 *
 * The server renews an idle pool account's expired access token itself, through
 * the account policy worker's pre-verification and the refresh-spend path
 * (account-refresh-spend.ts). It spends the refresh token only once no host can
 * still be renewing the same sign-in: `NATIVE_REFRESH_WINDOW_MS` after the
 * access token expired. Until then the login is not proven, and nothing the
 * operator does helps, so the console shows the planned renewal as neutral
 * words (operator rule C1, decision 2026-12-15): only a renewal that ran and
 * failed is a warning.
 *
 * - `scheduled` from the moment the proof lapses (`access_expired`: expiry
 *   within `ACCESS_PROOF_MARGIN_MS`) until `due_at` + `RENEWAL_OVERDUE_GRACE_MS`;
 * - `overdue` after that (a host still holding it, a slow pass): still neutral;
 * - `failed` when an attempt ran and the server cannot renew this head itself:
 *   a fence the spend never lifts (`uncertain`, `rotated`), an `unverifiable`,
 *   `rotated_elsewhere` or `login_rejected` attempt at or after `due_at`, or
 *   `RENEWAL_UNAVAILABLE_FAILURES` consecutive `runner_unavailable` attempts.
 *
 * - `recovering` while the provider refused the refresh token and a host may still
 *   bring the login it renewed itself (`LOGIN_RECOVERY_MS`): neutral, never OK; its
 *   `due_at` is the end of the wait. Shown for every engine the spend serves.
 *
 * Only engines the worker pre-verifies (`serverRenewalEngines`: switched on,
 * two or more usable accounts) get one; elsewhere nothing renews a resting
 * login until a host uses it, and `renewal` is null. Grok and Kimi are renewed
 * centrally on demand and never read `access_expired`: always null.
 */
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { ownedAccountUsable } from '../control-plane/streams/provider-leases.js';
import { ENGINES, type Engine } from '../util/engine.js';
import type { ProofGap } from './account-proof.js';
import { RENEWAL_OVERDUE_GRACE_MS, type RenewalRow } from './account-view.js';
import {
  NATIVE_REFRESH_WINDOW_MS,
  RENEWAL_UNAVAILABLE_FAILURES,
  refreshSpendAttemptFrom,
  refreshSpendIntentFrom,
  type RefreshSpendAttempt,
  type RefreshSpendIntent,
} from './account-refresh-record.js';
import { engineDisabled } from './engine-switch/flags.js';

export { RENEWAL_OVERDUE_GRACE_MS };
export type { RenewalRow };

/** Credential kinds the refresh-spend path renews. */
const RENEWED_KINDS = new Set(['claude_oauth', 'codex_oauth']);
/** Intent states on the current head that the spend never lifts: only a new head does. */
const TERMINAL_FENCES = new Set(['uncertain', 'rotated']);
/** Attempt codes that mean the server cannot renew this head itself. */
const FAILED_CODES = new Set(['unverifiable', 'rotated_elsewhere', 'login_rejected']);

/**
 * Engines whose resting accounts the account policy worker pre-verifies and so
 * renews: switched on, with two or more usable accounts (a pool).
 */
export function serverRenewalEngines(snapshot: OwnerStateSnapshot): Engine[] {
  return ENGINES.filter(
    (engine) => !engineDisabled(snapshot, engine) && snapshot.accounts.by('engine', engine).filter((a) => !a.mergedIntoAccountId && ownedAccountUsable(snapshot, a)).length >= 2,
  );
}

export interface RenewalInput {
  engine: string;
  /** provider_accounts.state */
  state: string;
  /** Enabled, verified head, no `login_required` (`ownedAccountUsable`). */
  usable: boolean;
  /** The engine is one the server renews (`serverRenewalEngines`). */
  serverRenews: boolean;
  credentialKind: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  proofGap: ProofGap | null;
  headPayloadId: number | null;
  intent: RefreshSpendIntent | null;
  attempt: RefreshSpendAttempt | null;
}

/** When the server may first spend the refresh token of a login whose access token expires at `accessExpiresAt`. */
export const renewalDueAt = (accessExpiresAt: number): number => accessExpiresAt + NATIVE_REFRESH_WINDOW_MS;

/** Pure: the planned renewal of one account, or null when the server does not renew it. */
export function accountRenewal(input: RenewalInput, now = Date.now()): RenewalRow | null {
  if (input.engine !== 'claude' && input.engine !== 'codex') return null;
  if (!input.usable || input.state !== 'enabled' || input.headPayloadId === null) return null;
  if (input.intent?.state === 'recovering' && input.intent.base_payload_id === input.headPayloadId)
    return { state: 'recovering', due_at: input.intent.recover_until ?? new Date(now).toISOString(), failure: null };
  if (!input.serverRenews) return null;
  if (!input.credentialKind || !RENEWED_KINDS.has(input.credentialKind)) return null;
  if (input.proofGap !== 'access_expired') return null;
  const expires = input.accessExpiresAt ? Date.parse(input.accessExpiresAt) : NaN;
  if (!Number.isFinite(expires)) return null;
  const refreshEnds = input.refreshExpiresAt ? Date.parse(input.refreshExpiresAt) : NaN;
  if (Number.isFinite(refreshEnds) && refreshEnds <= now) return null;
  const due = renewalDueAt(expires);
  const dueAt = new Date(due).toISOString();

  const fence = input.intent && input.intent.base_payload_id === input.headPayloadId && TERMINAL_FENCES.has(input.intent.state) ? input.intent : null;
  if (fence) {
    const rotated = fence.state === 'rotated';
    return {
      state: 'failed',
      due_at: dueAt,
      failure: {
        code: rotated ? 'rotated_elsewhere' : 'unverifiable',
        at: fence.updated_at || null,
        reason: rotated
          ? 'its refresh token was already used elsewhere'
          : 'an earlier renewal of this sign-in has an unknown outcome, so the server never sends its refresh token again',
        attempts: 1,
      },
    };
  }
  const attempt = input.attempt && input.attempt.payload_id === input.headPayloadId ? input.attempt : null;
  const attemptAt = attempt ? Date.parse(attempt.at) : NaN;
  if (
    attempt &&
    ((FAILED_CODES.has(attempt.code) && Number.isFinite(attemptAt) && attemptAt >= due) ||
      (attempt.code === 'runner_unavailable' && attempt.attempts >= RENEWAL_UNAVAILABLE_FAILURES))
  )
    return { state: 'failed', due_at: dueAt, failure: { code: attempt.code, at: attempt.at, reason: attempt.reason, attempts: attempt.attempts } };
  return { state: now > due + RENEWAL_OVERDUE_GRACE_MS ? 'overdue' : 'scheduled', due_at: dueAt, failure: null };
}

/** The renewal of a listed account from the owner snapshot (`ProviderAccountsService.list`). */
export function ownedAccountRenewal(
  snapshot: OwnerStateSnapshot,
  account: NonNullable<ReturnType<OwnerStateSnapshot['accounts']['get']>>,
  facts: { renewing: ReadonlySet<string>; credentialKind: string | null; accessExpiresAt: string | null; refreshExpiresAt: string | null; proofGap: ProofGap | null },
  now = Date.now(),
): RenewalRow | null {
  if (account.engine !== 'claude' && account.engine !== 'codex') return null;
  return accountRenewal(
    {
      engine: account.engine,
      state: account.state,
      usable: !account.mergedIntoAccountId && ownedAccountUsable(snapshot, account),
      serverRenews: facts.renewing.has(account.engine),
      credentialKind: facts.credentialKind,
      accessExpiresAt: facts.accessExpiresAt,
      refreshExpiresAt: facts.refreshExpiresAt,
      proofGap: facts.proofGap,
      headPayloadId: account.payloadId ?? null,
      intent: refreshSpendIntentFrom(snapshot, account.id),
      attempt: refreshSpendAttemptFrom(snapshot, account.id),
    },
    now,
  );
}
