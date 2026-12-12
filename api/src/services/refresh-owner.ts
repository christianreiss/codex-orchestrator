import { randomUUID } from 'node:crypto';
import { and, eq, gt } from 'drizzle-orm';
import { ownerPresence } from '../control-plane/presence.js';
import { ownerRuntimeFor, withOwnerBackgroundScope } from '../control-plane/state/runtime.js';
import { canonicalState, canonicalTransaction, patchCanonicalPayload } from '../control-plane/streams/canonical-state.js';
import { ownedProviderSession } from '../control-plane/streams/provider-leases.js';
import type { Database } from '../db/client.js';
import { authPayloads, providerAccountSessions, type grokAuthRefreshState, type kimiAuthRefreshState } from '../db/schema.js';
import { ApiError, ConflictError, NotFoundError, ServiceUnavailableError } from '../http/errors.js';
import type { Keyring } from '../security/keyring.js';
import { decrypt, encrypt } from '../security/secret-box.js';
import { nowIso } from '../util/timestamp.js';
import { persistAuditLog } from './audit-log.js';
import { createCanonicalAuthStoreService, type CanonicalAuthStoreService } from './canonical-auth-store.js';
import { assertFleetEngineEnabled } from './engine-switch.js';
import type { makeAccountLock } from './provider-account-lock.js';
import { resolveProviderAccount } from './provider-account-reference.js';
import type { RunnerClient, RunnerVerifyInput, RunnerVerifyResult } from './runner-client.js';
import { createRunnerValidationService, type CanonicalPayloadRow } from './runner-validation.js';

/**
 * The refresh state machine of the engines whose login only the server renews
 * (Grok, Kimi). A canonical login has exactly one refresher, this one: hosts
 * and the runner never receive the refresh token.
 *
 *   idle -> refreshing (intent stored) -> one POST -> answer stored encrypted
 *        -> candidate row (pending_verification) -> runner check -> head -> idle
 *
 * A candidate whose access ran out while the runner was away can no longer be
 * checked; its refresh token is unspent, so the renewal continues from it.
 *
 * A refresh token is sent at most once. A lost outcome ends in `uncertain`, a
 * refusal in `login_required`; both need a new login. A stored answer is
 * finished by the next caller, never requested again.
 */

/** Access life the runner needs for its check (`REFRESH_BUFFER_SECONDS` in runner/grok.py and runner/kimi.py). */
const RUNNER_MIN_LIFETIME_MS = 300_000;
/** A login the provider issues with less life than that is renewed at most this often. */
const LAPSED_RENEWAL_EVERY_MS = 60_000;

export type RefreshEngine = 'grok' | 'kimi';
type RefreshStateRow = typeof grokAuthRefreshState.$inferSelect;
export interface RefreshCredential {
  native: Record<string, unknown>;
  refresh: string | null;
  expiresAt: string;
  clientId: string;
}
/** What differs between the engines. Everything else is the machine above. */
export interface RefreshProvider<C extends RefreshCredential> {
  engine: RefreshEngine;
  label: string;
  table: typeof grokAuthRefreshState | typeof kimiAuthRefreshState;
  stateTable: 'grokAuthRefreshState' | 'kimiAuthRefreshState';
  setState(db: Database, accountId: number, patch: Partial<RefreshStateRow>): Promise<void>;
  withLock: ReturnType<typeof makeAccountLock>;
  defaultMinValiditySeconds: number;
  select(auth: Record<string, unknown>): C | null;
  /** Remaining access life, in seconds, below which the login is renewed. */
  renewBelowSeconds(credential: C, minValiditySeconds: number): number;
  /** A login that must not be renewed; asked before anything is stored or sent. */
  refuse?(auth: Record<string, unknown>, credential: C): { errorCode: string; message: string } | null;
  /** Throwing means nothing was sent: the caller may retry. */
  endpoint(auth: Record<string, unknown>, request: typeof fetch, deadline: number): string | Promise<string>;
  headers?(auth: Record<string, unknown>): Record<string, string>;
  /** Builds the renewed login; throws when the answer is not a usable one. */
  renewed(answer: Record<string, unknown>, from: { auth: Record<string, unknown>; credential: C; receivedAt: string; lastRefresh: string }): Record<string, unknown>;
  hostProjection(auth: Record<string, unknown>): Record<string, unknown>;
  runnerProjection(auth: Record<string, unknown>): Record<string, unknown>;
  projectionMetadata(auth: Record<string, unknown>): Record<string, unknown>;
  verify(runner: RunnerClient): ((input: RunnerVerifyInput) => Promise<RunnerVerifyResult>) | undefined;
  /** Stores the renewed login as a candidate, before it is checked. */
  stage(store: CanonicalAuthStoreService, auth: Record<string, unknown>, base: CanonicalPayloadRow): Promise<CanonicalPayloadRow>;
  promote(store: CanonicalAuthStoreService, payloadId: number, base: CanonicalPayloadRow): Promise<boolean>;
}

export type RefreshState = 'idle' | 'refreshing' | 'pending_verification' | 'uncertain' | 'login_required';
export interface AuthFreshInput {
  accountId?: number;
  sourceHostId?: number;
  sessionId?: string;
  /** Server-side launch path only: the just-acquired lease precedes attachment. */
  bootstrapSession?: boolean;
  refreshIfGeneration?: number;
  minValiditySeconds?: number;
  deadlineMs?: number;
}
export interface AuthSnapshot {
  row: CanonicalPayloadRow;
  auth: Record<string, unknown>;
  digest: string;
  last_refresh: string;
  canonical_generation: number;
  access_token_digest: string;
  expires_at: string;
  refresh_state: RefreshState;
}
export interface AuthOwnerDeps {
  db: Database;
  keyring: Keyring;
  runner: RunnerClient;
  fetchImpl?: typeof fetch;
}

const SETTLED = { attemptId: null, basePayloadId: null, baseGeneration: null, pendingPayloadId: null, responseEnc: null, nextAttemptAt: null, errorCode: null };

export function createRefreshOwner<C extends RefreshCredential>(deps: AuthOwnerDeps, provider: RefreshProvider<C>) {
  const { engine, label, table } = provider;
  const request = deps.fetchImpl ?? fetch;
  const { unavailable, loginRequired } = refusals(engine, label);

  async function ensureFresh(input: AuthFreshInput = {}): Promise<AuthSnapshot> {
    // Switched off fleet-wide: the owner spends no refresh credential.
    await assertFleetEngineEnabled(deps.db, engine);
    const deadline = Date.now() + Math.min(6000, Math.max(1, input.deadlineMs ?? 6000));
    const minValidity = Math.max(0, input.minValiditySeconds ?? provider.defaultMinValiditySeconds);
    const validation = createRunnerValidationService({ db: deps.db, keyring: deps.keyring });
    const initial = await validation.resolveCanonicalPayload(engine, input.accountId);
    const accountId = initial?.accountId ?? input.accountId;
    if (!accountId) throw new ServiceUnavailableError(`No verified ${label} subscription account is available`, 'account_unavailable');
    if (input.refreshIfGeneration !== undefined && (!Number.isSafeInteger(input.refreshIfGeneration) || input.refreshIfGeneration < 0)) {
      throw new ConflictError('refresh_if_generation must name the observed canonical generation', `${engine}_generation_conflict`);
    }
    if (input.refreshIfGeneration !== undefined && (!input.sessionId || !input.sourceHostId)) {
      throw new ConflictError(`Reactive ${label} renewal requires a live pinned account session`, `${engine}_session_required`);
    }
    const resolvedAccount = await resolveProviderAccount(deps.db, accountId, engine);
    if (!resolvedAccount || resolvedAccount.state === 'removed') throw new NotFoundError(`${label} account was removed`);
    const account = resolvedAccount;
    return provider.withLock(deps.db, account.id, async owner => {
      const db = owner.db;
      const validation = createRunnerValidationService({ db, keyring: deps.keyring });
      const store = createCanonicalAuthStoreService({ db, keyring: deps.keyring, runnerValidation: validation, runner: deps.runner }, account.id, input.sourceHostId);
      const selectedAccount = await resolveProviderAccount(db, account.id, engine);
      if (!selectedAccount || selectedAccount.id !== account.id || selectedAccount.state === 'removed') throw new ConflictError(`${label} account changed during renewal`, `${engine}_generation_conflict`);
      if (input.sessionId) await assertSession(db, engine, label, input, account.id);
      if (selectedAccount.state !== 'enabled' && !input.sessionId) throw new ServiceUnavailableError(`${label} account is not enabled`, 'account_unavailable');
      const base = await validation.resolveCanonicalPayload(engine, account.id);
      const full = validation.validateCanonicalPayload(base);
      if (!base || !full || base.verificationState !== 'verified') throw loginRequired(`No verified ${label} canonical login is available`);
      const credential = provider.select(full.auth);
      if (!credential) throw loginRequired(`${label} requires a modern subscription login`);
      if (input.refreshIfGeneration !== undefined && (base.generation ?? 0) < input.refreshIfGeneration) throw new ConflictError(`Observed ${label} generation is newer than canonical`, `${engine}_generation_conflict`);
      const force = input.refreshIfGeneration !== undefined && input.refreshIfGeneration === base.generation;
      const stored = async () => (await db.select().from(table).where(eq(table.accountId, account.id)))[0] as RefreshStateRow | undefined;
      let state: RefreshStateRow | undefined;
      const owned = canonicalState(db);
      if (owned) {
        // The owner keeps everything but the captured answer in memory.
        const metadata = owned.table(provider.stateTable).get(account.id);
        if (metadata) state = { ...metadata, responseEnc: metadata.state === 'idle' ? null : ((await stored())?.responseEnc ?? null) };
      } else state = await stored();

      async function setState(next: RefreshState, extra: Partial<RefreshStateRow> = {}) {
        await provider.setState(db, account.id, { ...extra, state: next, updatedAt: nowIso() });
        if (ownerRuntimeFor(db)) {
          const metadata = canonicalState(db)!.table(provider.stateTable).get(account.id)!;
          state = { ...metadata, responseEnc: extra.responseEnc === undefined ? (state?.responseEnc ?? null) : extra.responseEnc };
        } else state = await stored();
      }
      async function audit(action: string, detail: Record<string, unknown> = {}) {
        await canonicalTransaction(db, `auth.${engine}.audit`, async (tx) => { await persistAuditLog(tx, { engine, action: `${engine}.auth.refresh.${action}`, details: JSON.stringify({ account_id: account.id, attempt_id: state?.attemptId, base_generation: base!.generation, ...detail }), createdAt: nowIso() });});
      }
      async function snapshot(row: CanonicalPayloadRow, refreshState: RefreshState): Promise<AuthSnapshot> {
        if (input.sessionId) await assertSession(db, engine, label, input, account.id);
        const payload = validation.validateCanonicalPayload(row);
        if (!payload || row.verificationState !== 'verified') throw loginRequired(`${label} canonical login is not verified`);
        const selected = provider.select(payload.auth);
        if (!selected || Date.parse(selected.expiresAt) <= Date.now() + minValidity * 1000) throw new ServiceUnavailableError(`${label} bearer lifetime is insufficient for this operation`, `${engine}_lifetime_insufficient`);
        if (input.refreshIfGeneration !== undefined && (row.generation ?? 0) <= input.refreshIfGeneration) throw new ServiceUnavailableError(`${label} successor generation is not yet available`, `${engine}_refresh_pending`);
        const metadata = provider.projectionMetadata(payload.auth) as { access_token_digest: string; expires_at: string };
        return { row, auth: provider.hostProjection(payload.auth), digest: payload.digest, last_refresh: payload.last_refresh, canonical_generation: row.generation ?? 0, ...metadata, refresh_state: refreshState };
      }
      async function loadCandidate(payloadId: number) {
        const pending = (await db.select().from(authPayloads).where(eq(authPayloads.id, payloadId)))[0];
        const payload = pending ? validation.validateCanonicalPayload(pending) : null;
        return pending && payload && pending.accountId === account.id ? { pending, payload } : null;
      }
      async function verifyPending(payloadId: number) {
        const loaded = await loadCandidate(payloadId);
        if (!loaded) {
          await setState('uncertain', { errorCode: 'candidate_missing' });
          throw unavailable('refresh_uncertain');
        }
        const { pending, payload: candidate } = loaded;
        const remaining = deadline - Date.now();
        const verify = provider.verify(deps.runner);
        if (remaining <= 50 || !verify || !deps.runner.isConfigured()) throw unavailable('refresh_pending');
        const verdict = await verify({ authJson: provider.runnerProjection(candidate.auth), timeoutSeconds: remaining / 1000 });
        if (!verdict.ok || !verdict.reachable || !verdict.definitive) {
          if (verdict.definitive && verdict.reachable) {
            await patchCanonicalPayload(db,payloadId,{ verificationState: 'failed', verificationCheckedAt: nowIso(), verificationReason: `${label} subscription bearer was rejected` });
            await setState('login_required', { errorCode: 'bearer_rejected' });
            await audit('failed');
            throw loginRequired(`${label} subscription renewal was rejected`);
          }
          await setState('pending_verification', { errorCode: 'verification_unavailable' });
          throw unavailable('refresh_pending');
        }
        if (!(await provider.promote(store, payloadId, base!))) throw new ConflictError(`${label} generation changed before renewal promotion`, `${engine}_generation_conflict`);
        await setState('idle', SETTLED);
        await audit('accepted', { payload_id: payloadId, generation: pending.generation });
        return snapshot({ ...pending, verificationState: 'verified' }, 'idle');
      }

      // Known replacement material wins over freshness of a predecessor. Resume
      // only static verification; never spend the predecessor's grant again.
      if (state?.pendingPayloadId === base.id && base.verificationState === 'verified') {
        await setState('idle', SETTLED);
        return snapshot(base, 'idle');
      }
      // Captured material belongs to its recorded predecessor, never whichever
      // head a later caller happens to resolve. Keep it durable on conflicts.
      if (state?.responseEnc && (state.basePayloadId !== base.id || state.baseGeneration !== base.generation))
        throw new ConflictError(`${label} canonical changed after refresh response capture`, `${engine}_generation_conflict`);
      // Where the renewal starts: the head, or the candidate that outlived its access.
      let source = { credential, auth: full.auth, lastRefresh: full.last_refresh };
      let waiting: number | null = null;
      if (state?.pendingPayloadId && (state.state === 'pending_verification' || (state.state === 'refreshing' && state.responseEnc))) {
        const loaded = await loadCandidate(state.pendingPayloadId);
        const held = loaded && provider.select(loaded.payload.auth);
        const lapsed = held && state.basePayloadId === base.id && Date.parse(held.expiresAt) < Date.now() + RUNNER_MIN_LIFETIME_MS && Date.parse(loaded.pending.createdAt) < Date.now() - LAPSED_RENEWAL_EVERY_MS;
        if (state.state === 'pending_verification' && !(lapsed && held.refresh)) return verifyPending(state.pendingPayloadId);
        if (held) {
          source = { credential: held, auth: loaded.payload.auth, lastRefresh: loaded.payload.last_refresh };
          waiting = state.pendingPayloadId;
        }
      }
      if (state?.state === 'refreshing' && !state.responseEnc) {
        await setState('uncertain', { errorCode: 'owner_lost_after_intent' });
        await audit('uncertain');
      }
      if (!force && !waiting && !state?.responseEnc && Date.parse(credential.expiresAt) > Date.now() + provider.renewBelowSeconds(credential, minValidity) * 1000) {
        return snapshot(base, (state?.state ?? 'idle') as RefreshState);
      }
      if (state?.state === 'uncertain' && !state.responseEnc) throw unavailable('refresh_uncertain');
      if (state?.state === 'login_required') throw loginRequired(`${label} subscription login must be renewed`);
      if (state?.nextAttemptAt && Date.parse(state.nextAttemptAt) > Date.now()) throw unavailable('refresh_transient');

      let body: string;
      let receivedAt: string;
      if (state?.responseEnc && state.state !== 'pending_verification') {
        try {
          const capture = JSON.parse(decrypt(state.responseEnc, deps.keyring)) as { body: string; received_at: string };
          body = capture.body;
          receivedAt = capture.received_at;
        } catch {
          await setState('uncertain', { errorCode: 'response_unreadable' });
          throw unavailable('refresh_uncertain');
        }
      } else {
        if (!source.credential.refresh) {
          await setState('login_required', { errorCode: 'refresh_token_missing' });
          throw loginRequired(`${label} subscription refresh token is missing`);
        }
        const refusal = provider.refuse?.(source.auth, source.credential);
        if (refusal) {
          await setState('login_required', { errorCode: refusal.errorCode });
          throw loginRequired(refusal.message);
        }
        let endpoint: string;
        try { endpoint = await provider.endpoint(source.auth, request, deadline); } catch { throw unavailable('refresh_transient'); }
        if (Date.now() >= deadline) throw unavailable('refresh_transient');
        const attempt = { attemptId: randomUUID(), basePayloadId: base.id, baseGeneration: base.generation };
        await setState('refreshing', { ...attempt, pendingPayloadId: waiting, responseEnc: null, errorCode: null, nextAttemptAt: null, startedAt: nowIso() });
        await audit('started');
        // Persistence/owner queueing can consume the caller's whole budget.
        // Nothing has been sent yet: leave the grant retryable, not uncertain.
        if (Date.now() >= deadline) {
          if (waiting) await setState('pending_verification', { errorCode: 'deadline_before_send' });
          else await setState('idle', { attemptId: null, basePayloadId: null, baseGeneration: null, errorCode: 'deadline_before_send' });
          await audit('deferred', { error_code: 'deadline_before_send' });
          throw unavailable('refresh_transient');
        }
        let response: Response;
        try {
          // Once sent, conserve the rotating response independently of the
          // caller's admission/verification deadline. A tiny remaining caller
          // budget must never manufacture an ambiguous spend.
          response = await request(endpoint, { method: 'POST', redirect: 'error', headers: { ...provider.headers?.(source.auth), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: source.credential.refresh, client_id: source.credential.clientId }), signal: AbortSignal.timeout(15000) });
          body = await response.text();
        } catch {
          await setState('uncertain', { errorCode: 'transport_outcome_unknown' });
          await audit('uncertain');
          throw unavailable('refresh_uncertain');
        }
        receivedAt = nowIso();
        if (!response.ok) {
          let error = '';
          try { error = String((JSON.parse(body) as { error?: unknown }).error ?? ''); } catch { /* ambiguous upstream body */ }
          if (error === 'invalid_grant' || error === 'invalid_client') {
            await setState('login_required', { errorCode: error });
            await audit('failed');
            throw loginRequired(`${label} subscription refresh grant was rejected`);
          }
          if (error === 'temporarily_unavailable' || error === 'server_error' || response.status === 429) {
            const retry = Number(response.headers.get('retry-after'));
            // A waiting candidate stays the source of the next attempt.
            await setState(waiting ? 'pending_verification' : 'idle', { errorCode: error || 'rate_limited', nextAttemptAt: new Date(Date.now() + Math.min(60, Number.isFinite(retry) && retry > 0 ? retry : 5) * 1000).toISOString() });
            await audit('transient');
            throw unavailable('refresh_transient');
          }
          await setState('uncertain', { errorCode: 'provider_outcome_unknown' });
          await audit('uncertain');
          throw unavailable('refresh_uncertain');
        }
        // Rotation has happened. Capture before parsing, checking identity or
        // calling the runner, so later failures cannot discard replacement RTs.
        // This is conservation of a completed server-owned spend. Caller
        // revocation must still deny candidate promotion and disclosure below,
        // but cannot discard replacement material the provider already issued.
        await withOwnerBackgroundScope(() => setState('refreshing', { ...attempt, responseEnc: encrypt(JSON.stringify({ body, received_at: receivedAt }), deps.keyring) }));
      }

      let replacement: Record<string, unknown>;
      try {
        const lastRefresh = new Date(Math.max(Date.parse(receivedAt), Date.parse(source.lastRefresh) + 1)).toISOString();
        replacement = provider.renewed(JSON.parse(body) as Record<string, unknown>, { auth: source.auth, credential: source.credential, receivedAt, lastRefresh });
      } catch {
        await setState('uncertain', { errorCode: 'response_invalid' });
        throw unavailable('refresh_uncertain');
      }
      const pending = await provider.stage(store, replacement, base);
      await setState('pending_verification', { pendingPayloadId: pending.id });
      return verifyPending(pending.id);
    }, deadline);
  }

  return { ensureFresh };
}

async function assertSession(db: Database, engine: RefreshEngine, label: string, input: AuthFreshInput, accountId: number) {
  if (!input.sourceHostId || !input.sessionId) throw new ConflictError(`${label} account session is required`, `${engine}_session_required`);
  const runtime=ownerRuntimeFor(db);
  if (runtime) {
    const lease = ownedProviderSession(runtime, input.sourceHostId, engine, input.sessionId);
    const bootstrap = input.bootstrapSession === true && input.refreshIfGeneration === undefined &&
      Date.parse(lease.expiresAt) > Date.now();
    if (lease.accountId !== accountId ||
      (lease.ownershipMode === 'connection' && !ownerPresence(runtime).hasProvider(lease.id) && !bootstrap))
      throw new NotFoundError('Account session not found');
    return;
  }
  const rows = await db.select().from(providerAccountSessions).where(and(eq(providerAccountSessions.id, input.sessionId), eq(providerAccountSessions.hostId, input.sourceHostId), eq(providerAccountSessions.engine, engine), eq(providerAccountSessions.accountId, accountId), gt(providerAccountSessions.expiresAt, nowIso()))).limit(1);
  if (!rows.length) throw new NotFoundError('Account session not found');
}

type Unavailable = 'refresh_pending' | 'refresh_transient' | 'refresh_uncertain';
function refusals(engine: string, label: string) {
  return {
    unavailable: (code: Unavailable) =>
      new ServiceUnavailableError(code === 'refresh_uncertain' ? `${label} refresh outcome is uncertain; a new subscription login is required` : `A fresh ${label} subscription bearer is not yet available`, `${engine}_${code}`),
    loginRequired: (message: string) => new ApiError(message, { status: 401, code: `${engine}_login_required` }),
  };
}
