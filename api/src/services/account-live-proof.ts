import { createAccountRefreshSpender, type SpendRefresh } from './account-refresh-spend.js';
import { RENEW_AHEAD_MS } from './account-refresh-record.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { ENGINE_GROK, ENGINE_KIMI, type Engine } from '../util/engine.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { appendAuditLog } from './audit-log.js';
import { inspectCredential } from './auth-generation.js';
import { createCanonicalAuthStoreService, unverifiableWithoutRefreshSpend, type CanonicalAuthStoreService } from './canonical-auth-store.js';
import { createGrokAuthOwner } from './grok-auth-owner.js';
import { createKimiAuthOwner } from './kimi-auth-owner.js';
import { accountProof, proofInput } from './account-proof.js';
import { resolveProviderAccount } from './provider-account-reference.js';
import { createRunnerClient, type RunnerClient } from './runner-client.js';
import { createRunnerValidationService, type RunnerValidationService } from './runner-validation.js';

/**
 * Live proof of one provider account's login (docs/interface-api.md →
 * Account switch safety, decision 3): the check that makes an account a
 * permitted target of a move when its stored proof is stale.
 *
 * - Claude/Codex with a valid access token: a free runner probe
 *   (`ensureServedVerification` with `forceLive`; the runner never spends the
 *   refresh token).
 * - Claude/Codex with an expired access token: only through the injected
 *   refresh-spend hook (`spendRefresh`, package runner-refresh) and only when
 *   the caller allows a spend; otherwise `unverifiable`.
 * - Grok/Kimi: the central `ensureFresh` (the server is their single
 *   refresher), then a forced probe of the head.
 *
 * The verdict is always `accountProof` of the head as stored afterwards: a
 * `verified` answer that did not come from a live probe (a cached or
 * unprobeable head) is no proof. A definitive rejection is stored by the probe
 * itself (head `failed`, or Grok/Kimi `login_required`), audited here as
 * `provider_account.live_check_failed` and published as `accounts.updated`.
 * A non-definitive outcome (runner down, timeout) stores nothing.
 */

export type LiveProofCode =
  | 'proven'
  /** The provider definitively refused the login; the head is failed now. */
  | 'rejected'
  /** Grok/Kimi: the refresh grant was refused; only a new login repairs it. */
  | 'login_required'
  /** Claude/Codex access token expired and no permitted refresh spend proved it. */
  | 'unverifiable'
  /** Another holder already rotated the refresh token (refresh-spend path); not a failure. */
  | 'rotated_elsewhere'
  /** Runner down, timeout, transient provider error: unproven, nothing stored. */
  | 'unavailable'
  /** The account is not enabled (or gone). */
  | 'account_unusable'
  /** The account has no readable credential head. */
  | 'no_credentials';

export interface LiveProofResult {
  ok: boolean;
  code: LiveProofCode;
  reason?: string | null;
}

export interface LiveProofOptions {
  /** May an expired Claude/Codex access token be proven by spending its refresh token (when spend-safe)? */
  allowSpend?: boolean;
  /** The account is needed now: renew it even if a host fetched its login a moment ago. */
  demand?: boolean;
  /** Why the proof is wanted (audit): `switch_target`, `drain_target`, `preverify`, … */
  reason: string;
  actor?: string | null;
  /** What started it (audit): `admin`, `host`, `agent`, `policy_worker`, `commit_unproven`, … */
  trigger?: string;
  /** Overall budget; the probe keeps running past it and stores its verdict, the caller gets `unavailable`. */
  timeoutMs?: number;
}

export type AccountProver = (engine: Engine, accountId: number, options: LiveProofOptions) => Promise<LiveProofResult>;

export interface AccountLiveProofDeps {
  db: Database;
  keyring: Keyring;
  runner: RunnerClient;
  /**
   * The Claude/Codex refresh-spend path (package runner-refresh). It decides
   * spend safety itself, stores the outcome (new verified head, `failed` on a
   * definitive `invalid_grant`) and returns the code; it does not audit
   * `live_check_failed` (this service does). Unset: expired access tokens are
   * `unverifiable`.
   */
  spendRefresh?: (engine: Engine, accountId: number, options: LiveProofOptions) => Promise<LiveProofResult>;
  /** Test seams. */
  store?: Pick<CanonicalAuthStoreService, 'ensureServedVerification'>;
  validation?: Pick<RunnerValidationService, 'resolveCanonicalPayload' | 'validateCanonicalPayload'>;
  ensureFresh?: (engine: 'grok' | 'kimi', accountId: number, deadlineMs: number) => Promise<unknown>;
}

/** How long a Grok/Kimi token must stay valid after a proof or a switch renewal (Kimi issues 900 s tokens). */
export const SERVER_RENEWAL_MIN_VALIDITY_S = 120;

/** The default budget of a synchronous proof (explicit switch, drain start). */
export const LIVE_PROOF_TIMEOUT_MS = 8_000;

/** Probes in flight per database handle and account; one older than this is not joined any more. */
const inflight = new WeakMap<object, Map<string, { work: Promise<LiveProofResult>; since: number }>>();
const INFLIGHT_JOIN_MS = 60_000;

export async function proveAccountLive(
  deps: AccountLiveProofDeps,
  engine: Engine,
  accountId: number,
  options: LiveProofOptions,
): Promise<LiveProofResult> {
  // Routes and the policy worker share one probe per account.
  const key = `${engine}:${accountId}:${options.allowSpend ? (options.demand ? 'demand' : 'spend') : 'free'}`;
  const running = inflight.get(deps.db) ?? new Map<string, { work: Promise<LiveProofResult>; since: number }>();
  inflight.set(deps.db, running);
  const joined = running.get(key);
  let work: Promise<LiveProofResult>;
  if (joined && Date.now() - joined.since < INFLIGHT_JOIN_MS) work = joined.work;
  else {
    const entry = { work: proveAndRecord(deps, engine, accountId, options), since: Date.now() };
    entry.work = entry.work.finally(() => {
      if (running.get(key) === entry) running.delete(key);
    });
    running.set(key, entry);
    work = entry.work;
  }
  const budget = Math.max(1, options.timeoutMs ?? LIVE_PROOF_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<LiveProofResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, code: 'unavailable', reason: 'live check timed out' }), budget);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function proveAndRecord(deps: AccountLiveProofDeps, engine: Engine, accountId: number, options: LiveProofOptions): Promise<LiveProofResult> {
  let result: LiveProofResult;
  try {
    result = await prove(deps, engine, accountId, options);
  } catch (err) {
    result = { ok: false, code: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
  }
  if (result.code === 'rejected' || result.code === 'login_required') {
    await appendAuditLog(deps.db, {
      hostId: null,
      action: 'provider_account.live_check_failed',
      details: JSON.stringify({
        engine,
        account_id: accountId,
        code: result.code,
        reason: result.reason ?? null,
        actor: options.actor ?? null,
        trigger: options.trigger ?? options.reason,
      }),
      createdAt: nowIso(),
    }).catch(() => undefined);
    wsPublisher.publish('accounts.updated', { engine, account_id: accountId, live_check: 'failed' });
  }
  return result;
}

/** A Claude/Codex sign-in close enough to its access expiry to be renewed ahead (`RENEW_AHEAD_MS`). */
function renewalDue(credential: ReturnType<typeof inspectCredential>): boolean {
  if (!credential || (credential.kind !== 'claude_oauth' && credential.kind !== 'codex_oauth') || !credential.refresh) return false;
  const expires = credential.accessExpiresAt ? Date.parse(credential.accessExpiresAt) : NaN;
  return Number.isFinite(expires) && expires <= Date.now() + RENEW_AHEAD_MS;
}

async function prove(deps: AccountLiveProofDeps, engine: Engine, accountId: number, options: LiveProofOptions): Promise<LiveProofResult> {
  const account = await resolveProviderAccount(deps.db, accountId, engine);
  if (!account || account.state !== 'enabled') return { ok: false, code: 'account_unusable' };
  const validation = deps.validation ?? createRunnerValidationService({ db: deps.db, keyring: deps.keyring });
  const store = deps.store ?? createCanonicalAuthStoreService({ db: deps.db, keyring: deps.keyring, runnerValidation: validation as RunnerValidationService, runner: deps.runner });

  if (engine === ENGINE_GROK || engine === ENGINE_KIMI) {
    // The server is the single refresher and renews on demand (a switch
    // renews its target before it moves): a token about to lapse is renewed
    // here, the engine's own short lifetime (Kimi: 15 minutes) is no failure.
    const deadline = Math.min(6000, options.timeoutMs ?? 6000);
    try {
      if (deps.ensureFresh) await deps.ensureFresh(engine, account.id, deadline);
      else
        await (engine === ENGINE_KIMI ? createKimiAuthOwner : createGrokAuthOwner)({ db: deps.db, keyring: deps.keyring, runner: deps.runner }).ensureFresh({
          accountId: account.id,
          minValiditySeconds: SERVER_RENEWAL_MIN_VALIDITY_S,
          deadlineMs: deadline,
        });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      const reason = err instanceof Error ? err.message : String(err);
      if (code === 'grok_login_required' || code === 'kimi_login_required') return { ok: false, code: 'login_required', reason };
      if (code === 'account_unavailable') return { ok: false, code: 'account_unusable', reason };
      return { ok: false, code: 'unavailable', reason };
    }
  }

  const row = await validation.resolveCanonicalPayload(engine, account.id);
  const decoded = validation.validateCanonicalPayload(row);
  if (!row || !decoded) return { ok: false, code: 'no_credentials' };

  const credential = inspectCredential(decoded.auth, engine);
  const unverifiable = unverifiableWithoutRefreshSpend(credential);
  if (!unverifiable && options.allowSpend && deps.spendRefresh && renewalDue(credential)) {
    // Renewed ahead of its expiry, so the account never has a gap. When that is not possible
    // (a session uses it and renews it itself, no runner), its access token still proves it.
    const renewed = await deps.spendRefresh(engine, account.id, options);
    if (renewed.ok || renewed.code === 'rejected') return renewed;
  }
  if (unverifiable) {
    if (options.allowSpend && deps.spendRefresh) return deps.spendRefresh(engine, account.id, options);
    return { ok: false, code: 'unverifiable', reason: 'access token expired; proving it would spend the refresh token' };
  }

  const verdict = await store.ensureServedVerification({
    accountId: account.id,
    engine,
    hostId: null,
    row,
    auth: decoded.auth,
    digest: decoded.digest,
    lastRefresh: decoded.last_refresh,
    ttlSeconds: 0,
    forceLive: true,
  });
  if (verdict.state === 'failed' && verdict.probe) return { ok: false, code: 'rejected', reason: verdict.reason ?? null };
  if (!verdict.probe) return { ok: false, code: 'unavailable', reason: verdict.state === 'unknown' ? 'runner not reachable' : 'not probed' };
  if (verdict.state !== 'verified') return { ok: false, code: 'unavailable', reason: verdict.reason ?? 'live check inconclusive' };

  // A probe ran and said yes; the stored head decides (a runner refresh may
  // have promoted a new one, whose expiry and check time count).
  const after = await validation.resolveCanonicalPayload(engine, account.id);
  const afterDecoded = validation.validateCanonicalPayload(after);
  const expires = afterDecoded ? inspectCredential(afterDecoded.auth, engine)?.accessExpiresAt ?? null : null;
  const proof = accountProof(proofInput(account.state, after ? { ...after, accessExpiresAt: (after as { accessExpiresAt?: string | null }).accessExpiresAt ?? expires } : null));
  return proof.proven ? { ok: true, code: 'proven' } : { ok: false, code: 'unavailable', reason: `probe succeeded but the head is not proven (${proof.gap})` };
}

/** The prover of a route or worker context (one runner client per context). */
export function accountProverFor(ctx: { db: Database; keyring: Keyring; env: Env }, extra: Pick<AccountLiveProofDeps, 'spendRefresh'> = {}): AccountProver {
  const runner = createRunnerClient({ env: ctx.env });
  const deps: AccountLiveProofDeps = { db: ctx.db, keyring: ctx.keyring, runner, spendRefresh: spendRefreshHook(createAccountRefreshSpender({ db: ctx.db, keyring: ctx.keyring, runner })), ...extra };
  return (engine, accountId, options) => proveAccountLive(deps, engine, accountId, options);
}

/**
 * The refresh-spend path (account-refresh-spend.ts) in the proof's terms. A
 * holder on the account is not a failure: the login stays unproven until that
 * holder's own traffic or a later check proves it.
 */
export function spendRefreshHook(spend: SpendRefresh): NonNullable<AccountLiveProofDeps['spendRefresh']> {
  return async (engine, accountId, options) => {
    const result = await spend(engine, accountId, { actor: options.actor ?? null, trigger: options.trigger ?? options.reason ?? null, demand: options.demand });
    if (result.ok) return { ok: true, code: 'proven' };
    const code: LiveProofCode =
      result.code === 'login_rejected' ? 'rejected'
        : result.code === 'rotated_elsewhere' ? 'rotated_elsewhere'
          : result.code === 'runner_unavailable' ? 'unavailable'
            : 'unverifiable';
    return { ok: false, code, reason: result.reason };
  };
}
