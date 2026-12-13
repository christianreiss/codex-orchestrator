import { isDeepStrictEqual } from 'node:util';
import { persistAuditLog } from './audit-log.js';
import { canonicalTransaction, canonicalContext, canonicalState, insertCanonicalPayload, patchCanonicalPayload, setOwnedGrokState, setOwnedKimiState } from '../control-plane/streams/canonical-state.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { wsPublisher } from '../ws/publisher.js';
import { and, eq } from 'drizzle-orm';
import {
  authCanonicalHeads,
  providerAccounts,
  authEntries,
  authPayloads,
  hostAuthDigests,
  hostAuthStates,
  hosts as hostsTable,
} from '../db/schema.js';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import { encrypt } from '../security/secret-box.js';
import { ConflictError, ServiceUnavailableError, ValidationError } from '../http/errors.js';
import { compareRfc3339, nowIso } from '../util/timestamp.js';
import type { Engine } from '../util/engine.js';
import type { RunnerClient, RunnerVerifyResult } from './runner-client.js';
import type {
  CanonicalPayloadRow,
  NormalizedAuthEntry,
  RunnerValidationService,
} from './runner-validation.js';
import { ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, ENGINE_HOST_FIELDS } from '../util/engine.js';
import { normalizeGrokAuth, projectGrokAuth, selectGrokCredential } from './grok-auth.js';
import { normalizeKimiAuth, projectKimiAuth, projectKimiRunnerAuth, selectKimiCredential } from './kimi-auth.js';
import { withGrokAccountLock } from './grok-auth-lock.js';
import { withKimiAccountLock } from './kimi-auth-lock.js';
import { ProviderAccountsService } from './provider-accounts.js';
import { createRunnerValidationService } from './runner-validation.js';
import {
  compareCredentialFreshness,
  credentialMetadata,
  fingerprintMatches,
  inspectCredential,
  pairFingerprints,
  refreshCredentialExpired,
} from './auth-generation.js';
import { retentionDeadline } from './auth-generation-retention.js';
import { highestGeneration, lineageRows, matchingCredentials } from './credential-history.js';
import { assertFleetEngineEnabledForAdmin } from './engine-switch.js';
import { sharesConsumableCredentialLineage, unverifiableWithoutRefreshSpend } from './canonical-auth-store/credential-rules.js';
import { createHostRejections, type HostLoginRejectionInput, type HostLoginRejectionOutcome } from './canonical-auth-store/host-rejection.js';
import { createRefreshLedger } from './canonical-auth-store/refresh-ledger.js';
import { createRefreshSpend } from './canonical-auth-store/refresh-spend.js';
import { prepareRunnerUpdatedAuth, runnerReadbackFailure } from './canonical-auth-store/runner-readback.js';
import { assertReasonableLastRefresh, compareCanonicalStamps, nextCanonicalStamp, normalizeLastRefresh } from './canonical-auth-store/stamps.js';

export { assertReasonableLastRefresh } from './canonical-auth-store/stamps.js';
export { unverifiableWithoutRefreshSpend } from './canonical-auth-store/credential-rules.js';
export type { HostLoginRejectionInput, HostLoginRejectionOutcome } from './canonical-auth-store/host-rejection.js';

// All route groups and the verification worker construct their own service
// instance. Keep the store coordinator process-wide so those independent
// instances still serialize a shared per-engine refresh-token lineage.
const engineStoreTails = new Map<string, Promise<void>>();
const verificationInflight = new Map<string, Promise<EnsureServedVerificationResult>>();

// Subset of Database used by the helpers below, satisfied by both a plain
// Database handle and a transaction handle (MySqlTransaction extends
// MySqlDatabase but lacks the `$client` property, so it isn't directly
// assignable to Database).
type DbLike = Pick<Database, 'insert' | 'update' | 'select' | 'delete'>;

export interface CanonicalAuthStoreDeps {
  db: Database;
  keyring: Keyring;
  runnerValidation: RunnerValidationService;
  runner: RunnerClient;
}

export interface StoreAuthCandidateInput {
  accountId?: number;
  /** Host binding before launch is a hint; active reservations and admin targets are strict. */
  accountHint?: boolean;
  /** Explicit operator enrollment; opaque token changes alone never create another account. */
  enrollAccount?: boolean;
  /**
   * A recognised provider identity that matches no account may enroll a new
   * account implicitly (secure hosts, admin and seed surfaces). Defaults to true.
   */
  autoEnroll?: boolean;
  auth: Record<string, unknown>;
  engine: Engine;
  sourceHostId: number | null;
  requireLastRefresh: boolean;
  logAction: string;
  logDetails?: Record<string, unknown>;
  /** Internal: the runner already produced this payload during re-verification. */
  runnerVerified?: boolean;
  /** Internal: the runner rotated to this payload but its final probe was retryable. */
  runnerPending?: boolean;
  /** Internal: the runner rotated to this payload before definitively rejecting it. */
  runnerFailed?: boolean;
  /** Internal failure detail persisted beside a runner-rejected replacement. */
  runnerFailureReason?: string;
  /** Internal CAS guard for runner-refreshed replacements. */
  expectedCanonicalDigest?: string;
  /** `web_login`: a console sign-in (provider-login.ts), always a new lineage. */
  sourceKind?: 'host' | 'admin' | 'seed' | 'runner' | 'legacy' | 'grok_refresh' | 'kimi_refresh' | 'web_login';
  baseCanonicalGeneration?: number | null;
}

export interface StoreAuthCandidateResult {
  account_id?: number;
  /** Set by the pooled store: this upload created the account. */
  account_created?: boolean;
  account_label?: string;
  status: 'updated' | 'valid' | 'outdated';
  /** Present only when the selected payload has a stored verified verdict. */
  auth?: Record<string, unknown>;
  canonical_last_refresh: string;
  canonical_digest: string;
  verification_state: 'pending' | 'verified' | 'failed' | 'unknown';
  pending_payload_id: number;
  runner_applied: boolean;
  runner_skipped_reason?: string;
  engine: Engine;
  canonical_generation?: number;
  candidate_result?: 'accepted' | 'current' | 'historical_replay' | 'older_internal';
  candidate_rejected_definitive?: boolean;
}

export interface EnsureServedVerificationInput {
  accountId?: number;
  engine: Engine;
  hostId: number | null;
  row: {
    id: number;
    accountId?: number | null;
    verificationState: string;
    verificationCheckedAt: string | null;
    verificationReason?: string | null;
  };
  auth: Record<string, unknown>;
  digest: string;
  lastRefresh: string;
  ttlSeconds: number;
  /** Internal worker override when the exact stored bytes require normalization. */
  forceLive?: boolean;
  /** Reissue a live-verified generation whose body is safe but ledger metadata is not. */
  reissueCanonical?: boolean;
}

/**
 * What the runner actually did, when it was actually called.
 *
 * Absent means no live probe ran on this call — a TTL-cached verdict, a
 * credential that cannot be probed without spending its refresh token, or a
 * head that changed underneath. Callers that report reachability or latency to
 * an operator must say "not probed" in that case rather than inventing a
 * plausible-looking `reachable: false`.
 */
export interface VerificationProbeInfo {
  reachable: boolean;
  definitive: boolean;
  latencyMs?: number;
}

export interface EnsureServedVerificationResult {
  /**
   * verified — token chain proved live (cached within TTL, or freshly probed).
   * failed   — runner reached the provider and the credentials do not work.
   * unknown  — runner not configured or unreachable; caller keeps legacy
   *            offline/cached behaviour and must NOT treat this as proof.
   */
  state: 'verified' | 'failed' | 'unknown';
  auth: Record<string, unknown>;
  digest: string;
  lastRefresh: string;
  refreshed: boolean;
  reason?: string;
  probe?: VerificationProbeInfo;
}

export interface CanonicalAuthStoreService {
  storeCandidate(input: StoreAuthCandidateInput): Promise<StoreAuthCandidateResult>;
  servedVerificationSnapshot(input: EnsureServedVerificationInput): EnsureServedVerificationResult;
  ensureServedVerification(input: EnsureServedVerificationInput): Promise<EnsureServedVerificationResult>;
  /** Internal owner-only ledger operations; no provider calls before the candidate is durable. */
  recordGrokRefreshCandidate(auth: Record<string, unknown>, base: CanonicalPayloadRow): Promise<CanonicalPayloadRow>;
  recordKimiRefreshCandidate(auth: Record<string, unknown>, base: CanonicalPayloadRow): Promise<CanonicalPayloadRow>;
  promoteGrokRefreshCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean>;
  promoteKimiRefreshCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean>;
  /**
   * A host reports that Claude Code could not refresh the exact canonical it
   * installed. Fails that account head only while it is still the verified
   * head with that digest and an access token the refresh was due for.
   */
  recordHostLoginRejection(input: HostLoginRejectionInput): Promise<HostLoginRejectionOutcome>;
  /**
   * Refresh spend (account-refresh-spend.ts): promote a runner-refreshed
   * Claude/Codex candidate stored pending, only while `base` is still the
   * account head. False when a host upload (or anything else) moved it.
   */
  promoteRefreshSpendCandidate(payloadId: number, base: CanonicalPayloadRow): Promise<boolean>;
  /**
   * Refresh spend: the provider definitively rejected the head's refresh
   * token. Fails the head only while it is still the verified head with that
   * digest; false when it moved on or was not verified.
   */
  failRefreshSpendHead(input: { engine: Engine; accountId: number; digest: string; reason: string }): Promise<boolean>;
}

export function createCanonicalAuthStoreService(deps: CanonicalAuthStoreDeps, ownerAccountId?: number, ownerSourceHostId?: number): CanonicalAuthStoreService {
  const { db, keyring, runnerValidation, runner } = deps;

  // In-process single-flight for the launch-gate live probe, keyed by
  // `${engine}:${payloadId}`. Without it, ~103 codex hosts hitting an
  // expired-but-refreshable canonical at the same moment each spawn a `codex
  // exec` probe and race the refresh-token rotation: the first rotates the
  // token, the rest reuse the now-dead one and get a false "refresh token
  // already used" → spurious `failed` verdicts and a fleet re-login storm. The
  // API runs single-instance, so collapsing concurrent probes here is enough.
  async function persistLegacyEntries(
    txDb: DbLike, payloadId: number, entries: NormalizedAuthEntry[],
    canonical: Record<string, unknown>, engine: Engine, now: string,
  ): Promise<void> {
    // Older layouts may carry information that normalizing the stored body cannot reproduce.
    // Keep only those entries. The encrypted canonical and its audit are committed in full.
    const decoded = runnerValidation.normalizeAuthEntries(canonical, engine);
    const byTarget = new Map(decoded.map(entry => [entry.target, entry]));
    const legacy = entries.filter(entry => !isDeepStrictEqual(entry, byTarget.get(entry.target)));
    if (legacy.length) await txDb.insert(authEntries).values(legacy.map(e => ({
      payloadId, target: e.target, token: encrypt(e.token, keyring), tokenType: e.tokenType ?? undefined,
      organization: e.organization ?? undefined, project: e.project ?? undefined,
      apiBase: e.apiBase ?? undefined, meta: e.meta ?? undefined, createdAt: now,
    })));
  }

  async function storeCandidate(input: StoreAuthCandidateInput): Promise<StoreAuthCandidateResult> {
    // The one chokepoint every credential write passes (host, admin, seed,
    // bootstrap). A switched-off engine accepts no new canonical auth.
    await assertFleetEngineEnabledForAdmin(db, input.engine);
    if (input.engine === ENGINE_GROK && ownerAccountId === undefined) {
      const auth = normalizeGrokAuth(input.auth, true);
      const account = await new ProviderAccountsService(db, keyring).resolveCandidate(auth, ENGINE_GROK, input.accountId, input.sourceHostId, input.accountHint, input.enrollAccount);
      return withGrokAccountLock(db, account.id, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        const store = createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, account.id, input.sourceHostId ?? undefined);
        return store.storeCandidate({ ...input, accountId: account.id, auth });
      }, Date.now() + 30_000);
    }
    if (input.engine === ENGINE_KIMI && ownerAccountId === undefined) {
      const auth = normalizeKimiAuth(input.auth, true);
      const account = await new ProviderAccountsService(db, keyring).resolveCandidate(auth, ENGINE_KIMI, input.accountId, input.sourceHostId, input.accountHint, input.enrollAccount);
      return withKimiAccountLock(db, account.id, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        const store = createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, account.id, input.sourceHostId ?? undefined);
        return store.storeCandidate({ ...input, accountId: account.id, auth });
      }, Date.now() + 30_000);
    }
    return withEngineStoreLock(`${input.engine}:${input.accountId ?? 'legacy'}`, () => storeCandidateLocked(input));
  }

  async function storeCandidateLocked(input: StoreAuthCandidateInput): Promise<StoreAuthCandidateResult> {
    const { engine, accountId } = input;
    if (engine === ENGINE_GROK) {
      if (accountId !== ownerAccountId) throw new ConflictError('Grok canonical store requires its account owner', 'grok_owner_required');
      input = { ...input, auth: normalizeGrokAuth(input.auth, true) };
      const head = await runnerValidation.resolveCanonicalPayload(engine, accountId);
      const current = runnerValidation.validateCanonicalPayload(head);
      const identity = selectGrokCredential(input.auth);
      const existing = current ? selectGrokCredential(current.auth) : null;
      if (head && input.sourceHostId !== null && input.baseCanonicalGeneration !== head.generation && identity?.access !== existing?.access) {
        throw new ConflictError('Grok canonical generation changed; retrieve before retrying the login upload', 'grok_generation_conflict', { account_id: accountId, canonical_generation: head.generation });
      }
      const state = canonicalState(db).table('grokAuthRefreshState').get(accountId!);
      if (state && state.state !== 'idle' && identity?.refresh === existing?.refresh) {
        throw new ConflictError('This Grok refresh credential is fenced; a distinct subscription login is required', 'grok_login_required');
      }
      // An explicit new login is a new lineage, even when its issue timestamp
      // predates a just-completed server renewal. Historical-pair checks remain.
      if (current && identity?.refresh !== existing?.refresh && compareRfc3339(String(input.auth.last_refresh), current.last_refresh)! <= 0) {
        input = { ...input, auth: { ...input.auth, last_refresh: nextCanonicalStamp(current.last_refresh, true) } };
      }
    }
    if (engine === ENGINE_KIMI) {
      if (accountId !== ownerAccountId) throw new ConflictError('Kimi canonical store requires its account owner', 'kimi_owner_required');
      input = { ...input, auth: normalizeKimiAuth(input.auth, true) };
      const head = await runnerValidation.resolveCanonicalPayload(engine, accountId);
      const current = runnerValidation.validateCanonicalPayload(head);
      const identity = selectKimiCredential(input.auth);
      const existing = current ? selectKimiCredential(current.auth) : null;
      if (head && input.sourceHostId !== null && input.baseCanonicalGeneration !== head.generation && identity?.access !== existing?.access) {
        throw new ConflictError('Kimi canonical generation changed; retrieve before retrying the login upload', 'kimi_generation_conflict', { account_id: accountId, canonical_generation: head.generation });
      }
      const state = canonicalState(db).table('kimiAuthRefreshState').get(accountId!);
      if (state && state.state !== 'idle' && identity?.refresh === existing?.refresh) {
        throw new ConflictError('This Kimi refresh credential is fenced; a distinct subscription login is required', 'kimi_login_required');
      }
      // An explicit new login is a new lineage, even when its issue timestamp
      // predates a just-completed server renewal. Historical-pair checks remain.
      if (current && identity?.refresh !== existing?.refresh && compareRfc3339(String(input.auth.last_refresh), current.last_refresh)! <= 0) {
        input = { ...input, auth: { ...input.auth, last_refresh: nextCanonicalStamp(current.last_refresh, true) } };
      }
    }
    const rawLastRefresh = typeof input.auth.last_refresh === 'string' ? input.auth.last_refresh.trim() : '';
    const suppliedLastRefresh = rawLastRefresh || (input.requireLastRefresh ? '' : nowIso());
    if (!suppliedLastRefresh) {
      throw new ValidationError('last_refresh is required', { param: 'auth.last_refresh' });
    }
    assertReasonableLastRefresh(suppliedLastRefresh, 'auth.last_refresh');
    const lastRefresh = normalizeLastRefresh(suppliedLastRefresh);

    const withFallback = runnerValidation.ensureAuthsFallback(input.auth, engine);
    const entries = runnerValidation.normalizeAuthEntries(withFallback, engine);
    if (!runnerValidation.hasUsableEngineCredential(withFallback, engine)) {
      throw new ValidationError('payload contains no usable auth tokens', { param: 'auth' });
    }

    const canonical = runnerValidation.canonicalizeAuthPayload(withFallback, entries, lastRefresh, engine);
    const encoded = JSON.stringify(canonical);
    const digest = runnerValidation.calculateDigest(encoded);

    const currentRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
    const current = runnerValidation.validateCanonicalPayload(currentRow);
    const currentDistributable = currentRow ? runnerValidation.canonicalAuthFromPayload(currentRow) : null;
    const sourceKind = input.sourceKind ?? (input.sourceHostId === null ? 'legacy' : 'host');
    const nonVerifiedRunnerReadback = input.runnerPending === true || input.runnerFailed === true;
    const candidateIdentity = inspectCredential(withFallback, engine);
    const currentIdentity = current ? inspectCredential(current.auth, engine) : null;
    if (!candidateIdentity) {
      throw new ValidationError('payload contains no inspectable engine credential', { param: 'auth' });
    }
    const candidateFingerprints = pairFingerprints(candidateIdentity, keyring);
    const sameCredential = (await matchingCredentials(db, engine, { pair: [...candidateFingerprints.values()] })).filter((row) =>
      accountId === undefined ? !row.accountId : row.accountId === accountId);
    const currentIdentityMatches = currentRow
      ? fingerprintMatches(
          currentRow.pairFingerprint,
          candidateFingerprints.get(currentRow.fingerprintKid ?? ''),
        )
      : false;
    const historicalIdentityMatch = sameCredential.find(
      (row) =>
        row.id !== currentRow?.id &&
        row.verificationState === 'verified' &&
        fingerprintMatches(row.pairFingerprint, candidateFingerprints.get(row.fingerprintKid ?? '')),
    );
    const newestUnresolvedQuarantine = (await lineageRows(db, engine, accountId, { state: 'verified', not: true, above: currentRow === null ? null : (currentRow.generation ?? 0) }))
      .sort((a, b) => (b.generation ?? 0) - (a.generation ?? 0))[0];
    const quarantinedIdentityMatch =
      newestUnresolvedQuarantine?.verificationState === 'pending' &&
      fingerprintMatches(
        newestUnresolvedQuarantine.pairFingerprint,
        candidateFingerprints.get(newestUnresolvedQuarantine.fingerprintKid ?? ''),
      )
        ? newestUnresolvedQuarantine
        : undefined;
    if (
      !nonVerifiedRunnerReadback &&
      !input.runnerVerified &&
      currentIdentityMatches &&
      currentRow &&
      current &&
      currentRow.verificationState === 'verified' &&
      currentDistributable !== null
    ) {
      return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'valid', {
        generation: currentRow.generation ?? undefined,
        candidateResult: 'current',
      });
    }
    if (
      historicalIdentityMatch &&
      !quarantinedIdentityMatch &&
      currentRow?.verificationState === 'verified' &&
      current &&
      currentDistributable !== null
    ) {
      return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'outdated', {
        generation: currentRow.generation ?? undefined,
        candidateResult: 'historical_replay',
        definitive: currentRow.verificationState === 'verified',
      });
    }
    if (refreshCredentialExpired(candidateIdentity)) {
      if (
        !quarantinedIdentityMatch &&
        currentRow?.verificationState === 'verified' &&
        current &&
        currentDistributable !== null
      ) {
        return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'outdated', {
          generation: currentRow.generation ?? undefined,
          candidateResult: 'older_internal',
          definitive: currentRow.verificationState === 'verified',
        });
      }
      throw new ValidationError('credential refresh token is expired', { param: 'auth' });
    }
    const isExplicitDescendant =
      sourceKind === 'runner' || input.runnerVerified || input.runnerPending || input.runnerFailed;
    if (
      sourceKind === 'host' && engine !== ENGINE_GROK && engine !== ENGINE_KIMI &&
      !isExplicitDescendant &&
      !quarantinedIdentityMatch &&
      currentIdentity &&
      currentRow?.verificationState === 'verified' &&
      current &&
      currentDistributable !== null
    ) {
      const freshness = compareCredentialFreshness(candidateIdentity, currentIdentity);
      if (freshness !== null && freshness <= 0) {
        return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'outdated', {
          generation: currentRow.generation ?? undefined,
          candidateResult: 'older_internal',
          definitive: currentRow.verificationState === 'verified',
        });
      }
    }
    if (
      (input.runnerVerified || input.runnerPending || input.runnerFailed) &&
      input.expectedCanonicalDigest &&
      currentRow &&
      current &&
      current.digest !== input.expectedCanonicalDigest
    ) {
      return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'outdated');
    }
    const runnerRefreshOfCurrent =
      (input.runnerVerified === true || input.runnerPending === true || input.runnerFailed === true) &&
      typeof input.expectedCanonicalDigest === 'string' &&
      current?.digest === input.expectedCanonicalDigest;
    let mustAdvanceSelectedStamp = false;
    const hasInternalRunnerVerdict =
      input.runnerVerified === true || input.runnerPending === true || input.runnerFailed === true;
    const canLiveVerify = hasInternalRunnerVerdict || runner.isConfigured();
    if (currentRow?.verificationState === 'failed' && !canLiveVerify) {
      throw new ServiceUnavailableError(
        'Auth runner unavailable; failed canonical cannot be replaced without live verification',
        'runner_unreachable',
      );
    }
    if (!hasInternalRunnerVerdict && !runner.isConfigured()) {
      throw new ServiceUnavailableError(
        'Auth runner unavailable; canonical store requires live verification',
        'runner_unreachable',
      );
    }
    // Pending/failed rows are quarantine, never distributable canonical
    // credentials. Only a live-verified candidate may repair that state.
    const currentRepairable =
      runnerRefreshOfCurrent ||
      (!nonVerifiedRunnerReadback && quarantinedIdentityMatch !== undefined && canLiveVerify) ||
      (currentRow?.verificationState === 'failed' && canLiveVerify) ||
      (currentRow?.verificationState === 'pending' && canLiveVerify) ||
      (currentRow?.verificationState === 'verified' && currentDistributable === null && canLiveVerify);
    if (currentRow && current) {
      if (digest === current.digest && !currentRepairable) {
        return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'valid');
      }
      const generationOrder = compareCanonicalStamps(lastRefresh, current.last_refresh);
      // An explicit console sign-in is a new lineage even when the head carries
      // a later stamp (a just-completed renewal, a future-stamped head), as for
      // Grok/Kimi above. It still has to pass the live gate below, and is then
      // restamped strictly after the head. Admin uploads keep the old rule.
      const explicitNewLogin =
        sourceKind === 'web_login' &&
        engine !== ENGINE_GROK &&
        engine !== ENGINE_KIMI &&
        currentIdentity !== null &&
        candidateIdentity.refresh !== '' &&
        candidateIdentity.refresh !== currentIdentity.refresh;
      if (generationOrder < 0 && !currentRepairable && !explicitNewLogin) {
        return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'outdated');
      }
      // A proven/pending newest lineage must not make an older, still-valid
      // credential permanently unable to repair the fleet. If it verifies,
      // restamp it strictly after the failed/pending row. A different candidate
      // on an exact timestamp tie is likewise allowed through the live gate,
      // then restamped after verification. Deferring the restamp until after
      // the runner call lets native updated_auth legitimately echo the submitted
      // generation instead of looking older than a synthetic pre-probe stamp.
      if (generationOrder <= 0 && (currentRepairable || explicitNewLogin || digest !== current.digest)) {
        mustAdvanceSelectedStamp = true;
      }
    }

    let verificationState: 'pending' | 'verified' | 'failed' = input.runnerVerified
      ? 'verified'
      : input.runnerFailed
        ? 'failed'
        : 'pending';
    let canonicalToStore = canonical;
    let encodedToStore = encoded;
    let digestToStore = digest;
    let entriesToStore = entries;
    let runnerApplied = false;
    let runnerSkippedReason = input.runnerFailureReason?.slice(0, 500);
    let postPersistError: ServiceUnavailableError | undefined;
    let invalidateSelectedReason: string | undefined;

    // An OAuth candidate past its access-token lifetime cannot be
    // live-verified without spending its refresh token, and a probe-side spend
    // races host-side native refreshes of the same rotating grant (a replayed
    // spent token gets the whole family revoked or locked out — the fleet's
    // daily forced re-logins). Never probe such a candidate: a verified
    // canonical wins arbitration non-definitively, and without one the store
    // stays gated until the uploading host refreshes natively and re-submits.
    if (!hasInternalRunnerVerdict && unverifiableWithoutRefreshSpend(candidateIdentity)) {
      if (currentRow?.verificationState === 'verified' && current && currentDistributable !== null) {
        return returnExisting(input, currentRow.id, currentRow.verificationState, current, 'outdated', {
          generation: currentRow.generation ?? undefined,
        });
      }
      throw new ServiceUnavailableError(
        'Access token expired; live verification would spend the refresh token. Awaiting native host refresh.',
        'candidate_unverifiable_expired',
      );
    }

    if (runner.isConfigured() && !input.runnerVerified && !input.runnerPending && !input.runnerFailed) {
      const verdict =
        engine === ENGINE_CLAUDE
          ? await runner.verifyClaude({ authJson: canonical })
          : engine === ENGINE_GROK ? await (runner.verifyGrok?.({ authJson: projectGrokAuth(canonical) }) ?? Promise.resolve<RunnerVerifyResult>({ ok: false, status: 'unconfigured', reachable: false }))
          : engine === ENGINE_KIMI ? await (runner.verifyKimi?.({ authJson: projectKimiRunnerAuth(canonical) }) ?? Promise.resolve<RunnerVerifyResult>({ ok: false, status: 'unconfigured', reachable: false }))
          : await runner.verify({ authJson: canonical });
      const readbackFailure = runnerReadbackFailure(verdict);
      const applied = prepareRunnerUpdatedAuth(
        verdict.updated_auth,
        canonical,
        lastRefresh,
        engine,
        runnerValidation,
      );
      const definitiveUnusableReadback =
        !verdict.ok &&
        verdict.definitive === true &&
        (readbackFailure !== null || (verdict.updated_auth !== undefined && !applied.ok));
      if (definitiveUnusableReadback) {
        // Current native CLIs may clear their temporary credential file after
        // an explicit provider rejection. That is not a replacement lineage to
        // quarantine: the submitted credential is simply dead, and wrappers
        // must receive the normal 422 path so they can repair from canonical
        // auth or enter login recovery.
        throw new ValidationError(
          `auth candidate failed live verification${verdict.reason ? `: ${verdict.reason}` : ''}`,
          { param: 'auth' },
        );
      }
      if (readbackFailure) {
        throw new ServiceUnavailableError(
          `Auth runner could not safely read refreshed credentials: ${readbackFailure}`,
          'runner_updated_auth_invalid',
        );
      }
      if (verdict.updated_auth !== undefined && !applied.ok) {
        const reason = applied.reason ?? 'updated_auth_invalid';
        throw new ServiceUnavailableError(
          `Auth runner returned unusable refreshed credentials: ${reason}`,
          'runner_updated_auth_invalid',
        );
      }
      if (!verdict.ok) {
        // Native CLIs may rewrite formatting or drop wrapper-only fields while
        // leaving the selected credential unchanged. Canonicalization collapses
        // that harmless raw rewrite back to the submitted digest, so apply the
        // ordinary verdict semantics instead of quarantining an identical
        // credential generation as though a refresh had consumed it.
        if (!applied.ok || applied.digest === digest) {
          if (verdict.definitive) {
            throw new ValidationError(
              `auth candidate failed live verification${verdict.reason ? `: ${verdict.reason}` : ''}`,
              { param: 'auth' },
            );
          }
          // Keep the runner's own words: a reachable runner whose probe was
          // merely inconclusive is otherwise indistinguishable from an outage.
          const runnerReason = typeof verdict.reason === 'string' ? verdict.reason.slice(0, 200) : undefined;
          throw new ServiceUnavailableError(
            verdict.reachable === true && runnerReason
              ? `Auth runner verification was inconclusive; canonical store is gated: ${runnerReason}`
              : 'Auth runner unavailable; canonical store is gated',
            'runner_unreachable',
            { runner_reachable: verdict.reachable === true, ...(runnerReason ? { runner_reason: runnerReason } : {}) },
          );
        }
        // The native CLI changed its credential file before its final verdict.
        // Preserve that new lineage as pending after a retryable failure, or
        // failed after a definitive rejection; the submitted pre-refresh token
        // may already have been consumed and must never remain the only copy.
        canonicalToStore = applied.canonical;
        encodedToStore = applied.encoded;
        digestToStore = applied.digest;
        entriesToStore = applied.entries;
        verificationState = verdict.definitive ? 'failed' : 'pending';
        runnerApplied = true;
        runnerSkippedReason = `${
          verdict.definitive
            ? 'runner refreshed credentials then definitively rejected them'
            : 'runner refresh pending retry'
        }${verdict.reason ? `: ${verdict.reason}` : ''}`.slice(0, 500);
        if (
          currentRow?.verificationState === 'verified' &&
          currentIdentity &&
          sharesConsumableCredentialLineage(candidateIdentity, currentIdentity)
        ) {
          invalidateSelectedReason = `${
            verdict.definitive
              ? 'runner changed credentials before definitive rejection'
              : 'runner changed credentials before inconclusive verdict'
          }; prior selected credential may have been consumed${
            verdict.reason ? `: ${verdict.reason}` : ''
          }`.slice(0, 500);
        }
        postPersistError = new ServiceUnavailableError(
          verdict.definitive
            ? 'Auth runner refreshed credentials before rejecting them; replacement saved failed and requires login'
            : 'Auth runner refreshed credentials but the live probe was inconclusive; refresh saved pending retry',
          // Wrappers already classify this code as unsafe for offline fallback:
          // the pre-refresh local token may have been consumed even though the
          // replacement was safely retained server-side as pending or failed.
          'runner_updated_auth_invalid',
        );
      } else {
        verificationState = 'verified';
        if (applied.ok) {
          canonicalToStore = applied.canonical;
          encodedToStore = applied.encoded;
          digestToStore = applied.digest;
          entriesToStore = applied.entries;
          runnerApplied = true;
        }
      }
    }

    // Canonical digest changes must also advance the canonical timestamp. This
    // gives wrappers an ordering key for delayed response races, including a
    // runner rotation whose native file omitted last_refresh or retained the
    // submitted value. Auth ordering retains nanoseconds; synthetic rotations
    // advance by 1 ms for compatibility with existing clients. If the selected
    // lineage already occupies the +300s ceiling, nextCanonicalStamp fails
    // closed instead of minting an invalid future generation.
    if (
      current &&
      compareCanonicalStamps(String(canonicalToStore.last_refresh ?? lastRefresh), current.last_refresh) <=
        0 &&
      (mustAdvanceSelectedStamp || digestToStore !== current.digest)
    ) {
      const advancedStamp = nextCanonicalStamp(current.last_refresh, runnerRefreshOfCurrent || runnerApplied);
      canonicalToStore = runnerValidation.canonicalizeAuthPayload(
        canonicalToStore,
        entriesToStore,
        advancedStamp,
        engine,
      );
      encodedToStore = JSON.stringify(canonicalToStore);
      digestToStore = runnerValidation.calculateDigest(encodedToStore);
    }

    const lastRefreshToStore = String(canonicalToStore.last_refresh ?? lastRefresh);
    // Re-read after the potentially slow runner call. This is the CAS check
    // that prevents an in-flight stale probe from overwriting a newer store.
    const latestRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
    const latest = runnerValidation.validateCanonicalPayload(latestRow);
    if (latestRow && latest && latestRow.id !== currentRow?.id) {
      if (digestToStore === latest.digest) {
        return returnExisting(input, latestRow.id, latestRow.verificationState, latest, 'valid');
      }
      // The row changed while the runner call was in flight. Even if that new
      // row is pending/failed, it may represent a genuinely newer login. Only
      // the exact row observed before the probe may be repaired by restamping;
      // never leapfrog a different lineage during this final CAS.
      if (compareCanonicalStamps(lastRefreshToStore, latest.last_refresh) <= 0) {
        return returnExisting(input, latestRow.id, latestRow.verificationState, latest, 'outdated');
      }
    }

    const now = nowIso();
    const finalLastRefresh = String(canonicalToStore.last_refresh ?? lastRefreshToStore);
    const finalIdentity = inspectCredential(canonicalToStore, engine);
    if (!finalIdentity) {
      throw new ValidationError('canonical payload contains no inspectable credential', { param: 'auth' });
    }
    const finalMetadata = credentialMetadata(finalIdentity, keyring.active());
    const parentRow = latestRow ?? currentRow;
    let nextGeneration = (await highestGeneration(db, engine, parentRow?.generation ?? 0)) + 1;
    const promotesCanonical = verificationState === 'verified';
    let payloadId = 0;
    await canonicalTransaction(db, 'auth.canonical.write', async (tx) => {
      await lockAccount(engine, accountId, input.sourceHostId);
      if(canonicalContext()){
        const head=(await readHeads(engine,accountId))[0];
        if((head?.payloadId??null)!==(parentRow?.id??null))throw new ConflictError('Canonical changed during verification','canonical_generation_conflict');
        nextGeneration=(await highestGeneration(db,engine,parentRow?.generation??0))+1;
      }
      payloadId = await insertCanonicalPayload(tx, {
        lastRefresh: finalLastRefresh,
        sha256: digestToStore,
        sourceHostId: input.sourceHostId,
        createdAt: now,
        body: encrypt(encodedToStore, keyring),
        verificationState,
        verificationCheckedAt: verificationState === 'pending' ? null : now,
        verificationReason: runnerSkippedReason ?? null,
        engine,
        accountId,
        generation: nextGeneration,
        sourceKind,
        parentPayloadId: parentRow?.id ?? null,
        ...finalMetadata,
        supersededAt: promotesCanonical ? null : now,
        purgeAfter: promotesCanonical ? null : retentionDeadline(now),
      }, keyring);


      if (invalidateSelectedReason && currentRow?.verificationState === 'verified') {
        // The native CLI already replaced the candidate before returning a
        // non-OK verdict. Its predecessor may have been consumed; atomically
        // fail the selected head while retaining the replacement in quarantine
        // so no retrieve can fleet stale pre-refresh bytes.
        const heads = await readHeads(engine, accountId);
        if (heads[0]?.payloadId === currentRow.id) {
          await patchCanonicalPayload(tx, currentRow.id, {
              verificationState: 'failed',
              verificationCheckedAt: now,
              verificationReason: invalidateSelectedReason,
            });
        }
      }

      if (promotesCanonical && parentRow) {
        await patchCanonicalPayload(tx, parentRow.id, { supersededAt: now, purgeAfter: retentionDeadline(now) });
      }
      if (promotesCanonical) {
        await writeHead(tx,engine, accountId, payloadId, nextGeneration, now);
      }

      await persistLegacyEntries(tx, payloadId, entriesToStore, canonicalToStore, engine, now);
      if (promotesCanonical && input.sourceHostId !== null) {
        await recordHostCanonical(
          tx,
          input.sourceHostId,
          payloadId,
          digestToStore,
          finalLastRefresh,
          engine,
          now,
        );
      }
      await writeStoreLog(
        tx,
        input,
        promotesCanonical ? 'updated' : 'outdated',
        digestToStore,
        now,
        runnerApplied,
        runnerSkippedReason,
        promotesCanonical ? 'accepted' : undefined,
      );
    });

    if (promotesCanonical) {
      wsPublisher.publish('auth.canonical', { engine, account_id: accountId ?? null, generation: nextGeneration });
    } else if (invalidateSelectedReason) {
      wsPublisher.publish('auth.invalidated', { engine, account_id: accountId ?? null });
    }
    const result: StoreAuthCandidateResult = {
      status: promotesCanonical ? 'updated' : 'outdated',
      ...(promotesCanonical ? { auth: engine === ENGINE_GROK ? projectGrokAuth(canonicalToStore) : engine === ENGINE_KIMI ? projectKimiAuth(canonicalToStore) : canonicalToStore } : {}),
      canonical_last_refresh: finalLastRefresh,
      canonical_digest: digestToStore,
      verification_state: verificationState,
      pending_payload_id: payloadId,
      runner_applied: runnerApplied,
      canonical_generation: nextGeneration,
      ...(promotesCanonical ? { candidate_result: 'accepted' as const } : {}),
      ...(runnerSkippedReason ? { runner_skipped_reason: runnerSkippedReason } : {}),
      engine,
      account_id: accountId,
    };
    if (engine === ENGINE_GROK && promotesCanonical) {
      await setOwnedGrokState(db,accountId!,{ state: 'idle', attemptId: null, basePayloadId: null, baseGeneration: null, pendingPayloadId: null, responseEnc: null, nextAttemptAt: null, errorCode: null, updatedAt: now });
    }
    if (engine === ENGINE_KIMI && promotesCanonical) {
      await setOwnedKimiState(db,accountId!,{ state: 'idle', attemptId: null, basePayloadId: null, baseGeneration: null, pendingPayloadId: null, responseEnc: null, nextAttemptAt: null, errorCode: null, updatedAt: now });
    }
    if (postPersistError) throw postPersistError;
    return result;
  }

  async function returnExisting(
    input: StoreAuthCandidateInput,
    payloadId: number,
    rawState: string,
    canonical: { auth: Record<string, unknown>; digest: string; last_refresh: string },
    status: 'valid' | 'outdated',
    options: {
      generation?: number;
      candidateResult?: StoreAuthCandidateResult['candidate_result'];
      definitive?: boolean;
    } = {},
  ): Promise<StoreAuthCandidateResult> {
    const now = nowIso();
    const verificationState = normalizeVerificationState(rawState);
    const rows = await db.select().from(authPayloads).where(eq(authPayloads.id, payloadId));
    const storedRow = rows[0];
    const safeAuth =
      verificationState === 'verified' && storedRow
        ? runnerValidation.canonicalAuthFromPayload(storedRow as CanonicalPayloadRow)
        : null;
    const distributable = safeAuth !== null;
    const responseVerificationState =
      verificationState === 'verified' && !distributable ? 'unknown' : verificationState;
    const responseStatus = distributable ? status : 'outdated';
    const responseCandidateResult = distributable ? options.candidateResult : undefined;
    const generation = options.generation ?? storedRow?.generation ?? undefined;
    await canonicalTransaction(db, 'auth.canonical.write', async (tx) => {
      if(canonicalContext()){await lockAccount(input.engine,input.accountId,input.sourceHostId);if(distributable&&(await readHeads(input.engine,input.accountId))[0]?.payloadId!==payloadId)throw new ConflictError('Canonical changed before response','canonical_generation_conflict');}

      if (distributable && input.sourceHostId !== null) {
        await recordHostCanonical(
          tx,
          input.sourceHostId,
          payloadId,
          canonical.digest,
          canonical.last_refresh,
          input.engine,
          now,
        );
      }
      await writeStoreLog(
        tx,
        input,
        responseStatus,
        canonical.digest,
        now,
        false,
        undefined,
        responseCandidateResult,
      );
    });
    return {
      status: responseStatus,
      ...(distributable ? { auth: safeAuth } : {}),
      canonical_last_refresh: canonical.last_refresh,
      canonical_digest: canonical.digest,
      verification_state: responseVerificationState,
      pending_payload_id: payloadId,
      runner_applied: false,
      engine: input.engine,
      account_id: input.accountId,
      ...(generation !== undefined ? { canonical_generation: generation } : {}),
      ...(responseCandidateResult ? { candidate_result: responseCandidateResult } : {}),
      ...(options.definitive && distributable ? { candidate_rejected_definitive: true } : {}),
    };
  }

  async function withEngineStoreLock<T>(engine: string, fn: () => Promise<T>): Promise<T> {
    const previous = engineStoreTails.get(engine) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    engineStoreTails.set(engine, tail);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (engineStoreTails.get(engine) === tail) engineStoreTails.delete(engine);
    }
  }

  async function recordHostCanonical(
    tx: DbLike,
    hostId: number,
    payloadId: number,
    digest: string,
    lastRefresh: string,
    engine: Engine,
    now: string,
  ): Promise<void> {
    const c = canonicalContext();
    if (c) {
      const previous = c.draft.table('hostAuthDigests').by('hostId', hostId)
        .find(row => row.engine === engine && row.digest === digest);
      if (!previous) {
        const value = { hostId, engine, digest, lastSeen: now, createdAt: now };
        const [result] = await tx.insert(hostAuthDigests).values(value);
        c.draft.upsert('hostAuthDigests', { ...value, id: Number(result.insertId) });
      } else if (previous.lastSeen < now) {
        await tx.update(hostAuthDigests).set({ lastSeen: now }).where(eq(hostAuthDigests.id, previous.id));
        c.draft.upsert('hostAuthDigests', { ...previous, lastSeen: now });
      }
      await touchHostAuthState(tx, hostId, payloadId, digest, engine);
      await touchHostAuthFields(tx, hostId, lastRefresh, digest, engine);
      return;
    }
    await tx
      .insert(hostAuthDigests)
      .values({ hostId, digest, lastSeen: now, createdAt: now, engine })
      .onDuplicateKeyUpdate({ set: { lastSeen: now } });
    await touchHostAuthState(tx, hostId, payloadId, digest, engine);
    await touchHostAuthFields(tx, hostId, lastRefresh, digest, engine);
  }

  async function writeStoreLog(
    tx: DbLike,
    input: StoreAuthCandidateInput,
    status: StoreAuthCandidateResult['status'],
    digest: string,
    now: string,
    runnerApplied: boolean,
    runnerSkippedReason?: string,
    candidateResult?: StoreAuthCandidateResult['candidate_result'],
  ): Promise<void> {
    await persistAuditLog(tx, {
      hostId: input.sourceHostId,
      action: input.logAction,
      details: JSON.stringify({
        status,
        engine: input.engine,
        ...(input.accountId !== undefined ? { account_id: input.accountId } : {}),
        digest,
        runner_applied: runnerApplied,
        source_kind: input.sourceKind ?? (input.sourceHostId === null ? 'legacy' : 'host'),
        ...(input.baseCanonicalGeneration !== undefined && input.baseCanonicalGeneration !== null
          ? { base_canonical_generation: input.baseCanonicalGeneration }
          : {}),
        ...(candidateResult ? { candidate_result: candidateResult } : {}),
        ...(runnerSkippedReason ? { runner_skipped_reason: runnerSkippedReason } : {}),
        ...(input.logDetails ?? {}),
      }),
      createdAt: now,
    });
  }

  // ensureServedVerification proves the canonical auth a host is about to launch
  // with actually works, bounded by a TTL so the common path stays probe-free.
  // This is the launch-gate counterpart to storeCandidate's upload-gate verify:
  // uploads are checked before acceptance, retrieves before being reported green.
  function servedVerificationSnapshot(input: EnsureServedVerificationInput): EnsureServedVerificationResult {
    const { row, auth, digest, lastRefresh } = input;
    const unchanged: EnsureServedVerificationResult = {
      state: 'unknown',
      auth: input.engine === ENGINE_GROK ? projectGrokAuth(auth) : input.engine === ENGINE_KIMI ? projectKimiAuth(auth) : auth,
      digest,
      lastRefresh,
      refreshed: false,
    };

    if (row.verificationState === 'failed') {
      return {
        ...unchanged,
        state: 'failed',
        reason: row.verificationReason ?? 'runner verification failed',
      };
    }
    if (row.verificationState === 'verified') return { ...unchanged, state: 'verified' };
    return unchanged;
  }

  async function ensureServedVerification(
    input: EnsureServedVerificationInput,
  ): Promise<EnsureServedVerificationResult> {
    if (input.engine === ENGINE_GROK && ownerAccountId === undefined) {
      const payload = (await db.select().from(authPayloads).where(eq(authPayloads.id, input.row.id)))[0];
      if (!payload?.accountId) return { state: 'unknown', auth: projectGrokAuth(input.auth), digest: input.digest, lastRefresh: input.lastRefresh, refreshed: false };
      return withGrokAccountLock(db, payload.accountId, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        return createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, payload.accountId!).ensureServedVerification(input);
      }, Date.now() + 30_000);
    }
    if (input.engine === ENGINE_KIMI && ownerAccountId === undefined) {
      const payload = (await db.select().from(authPayloads).where(eq(authPayloads.id, input.row.id)))[0];
      if (!payload?.accountId) return { state: 'unknown', auth: projectKimiAuth(input.auth), digest: input.digest, lastRefresh: input.lastRefresh, refreshed: false };
      return withKimiAccountLock(db, payload.accountId, async owner => {
        const validation = createRunnerValidationService({ db: owner.db, keyring });
        return createCanonicalAuthStoreService({ ...deps, db: owner.db, runnerValidation: validation }, payload.accountId!).ensureServedVerification(input);
      }, Date.now() + 30_000);
    }
    const {
      engine,
      hostId,
      row,
      auth,
      digest,
      lastRefresh,
      ttlSeconds,
      forceLive = false,
      reissueCanonical = false,
    } = input;
    const unchanged: EnsureServedVerificationResult = {
      state: 'unknown',
      auth: engine === ENGINE_GROK ? projectGrokAuth(auth) : engine === ENGINE_KIMI ? projectKimiAuth(auth) : auth,
      digest,
      lastRefresh,
      refreshed: false,
    };

    // Without a runner we cannot prove the token works; preserve legacy
    // behaviour and report 'unknown' so the gate neither blocks nor falsely
    // claims verification.
    if (!runner.isConfigured()) return unchanged;

    // Trust a recent verdict: within the TTL a previously-verified payload is
    // served as-is, keeping the common launch path probe-free.
    const checkedMs = row.verificationCheckedAt ? Date.parse(row.verificationCheckedAt) : NaN;
    const withinTtl = Number.isFinite(checkedMs) && Date.now() - checkedMs <= Math.max(0, ttlSeconds) * 1000;
    if (!forceLive && row.verificationState === 'verified' && withinTtl) {
      return { ...unchanged, state: 'verified' };
    }
    if (!forceLive && row.verificationState === 'failed' && withinTtl) {
      return {
        ...unchanged,
        state: 'failed',
        reason: row.verificationReason ?? 'runner verification failed',
      };
    }

    // Past the probe-free fast paths: dedupe concurrent live probes for this
    // exact canonical row (see verificationInflight).
    const inflightKey = `${engine}:${row.id}`;
    const pending = verificationInflight.get(inflightKey);
    if (pending) return pending;

    // Set only where a runner verdict is actually obtained, and attached to
    // whichever branch returns. Every branch below already decides the *state*;
    // this records that a live call happened at all, so an operator-facing
    // caller can distinguish "runner said no" from "runner was never asked".
    let probeInfo: VerificationProbeInfo | undefined;

    const accountId = input.accountId ?? input.row.accountId ?? undefined;
    const attempt = withEngineStoreLock(
      `${engine}:${accountId ?? 'legacy'}`, async (): Promise<EnsureServedVerificationResult> => {
      // The queue may have waited behind an upload. Never probe or rotate the
      // stale row supplied by the worker after another store became canonical.
      const selectedRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
      const selected = runnerValidation.validateCanonicalPayload(selectedRow);
      const retryingQuarantine = row.verificationState === 'pending' && selectedRow?.id !== row.id;
      if (retryingQuarantine) {
        const queuedRows = await db.select().from(authPayloads).where(eq(authPayloads.id, row.id));
        const queued = queuedRows[0];
        if (
          !queued ||
          queued.verificationState !== 'pending' ||
          queued.sha256 !== digest ||
          queued.engine !== engine
        ) {
          if (!selectedRow || !selected) return unchanged;
          const snapshot = servedVerificationSnapshot({
            ...input,
            row: selectedRow,
            auth: selected.auth,
            digest: selected.digest,
            lastRefresh: selected.last_refresh,
          });
          return { ...snapshot, refreshed: false };
        }
      } else if (selectedRow && selected && selected.digest !== digest) {
        const snapshot = servedVerificationSnapshot({
          ...input,
          row: selectedRow,
          auth: selected.auth,
          digest: selected.digest,
          lastRefresh: selected.last_refresh,
        });
        return { ...snapshot, refreshed: false };
      }

      // An OAuth credential past its access-token lifetime is not
      // live-verifiable without spending the refresh token (see the candidate
      // gate in storeCandidateLocked). Keep the row's stored verdict: verified
      // lineage stays served — the hosts hold the refresh token and heal it
      // natively — while pending/failed rows wait for a superseding upload.
      if (unverifiableWithoutRefreshSpend(inspectCredential(auth, engine))) {
        return { ...servedVerificationSnapshot(input), refreshed: false };
      }

      const verdict =
        engine === ENGINE_CLAUDE
          ? await runner.verifyClaude({ authJson: auth })
          : engine === ENGINE_GROK ? await (runner.verifyGrok?.({ authJson: projectGrokAuth(auth) }) ?? Promise.resolve<RunnerVerifyResult>({ ok: false, status: 'unconfigured', reachable: false }))
          : engine === ENGINE_KIMI ? await (runner.verifyKimi?.({ authJson: projectKimiRunnerAuth(auth) }) ?? Promise.resolve<RunnerVerifyResult>({ ok: false, status: 'unconfigured', reachable: false }))
          : await runner.verify({ authJson: auth });

      probeInfo = {
        reachable: verdict.reachable === true,
        definitive: verdict.definitive === true,
        ...(typeof verdict.latency_ms === 'number' ? { latencyMs: verdict.latency_ms } : {}),
      };

      const now = nowIso();
      const readbackFailure = runnerReadbackFailure(verdict);
      const refreshed = prepareRunnerUpdatedAuth(
        verdict.updated_auth,
        auth,
        lastRefresh,
        engine,
        runnerValidation,
      );
      let unsafeReason: string | null = readbackFailure
        ? `runner credential readback failed: ${readbackFailure}`
        : null;
      if (!unsafeReason && verdict.updated_auth !== undefined && !refreshed.ok) {
        unsafeReason = `runner refreshed auth but returned unusable credentials: ${
          refreshed.reason ?? 'updated_auth_invalid'
        }`;
      }
      if (!verdict.ok && verdict.definitive === true && unsafeReason) {
        // An explicit provider rejection can make the native CLI clear its
        // temporary file. Mark the selected head failed with the real reason;
        // an empty/unreadable file is not a rotated credential generation.
        const reason = (verdict.reason ?? 'runner verification failed').slice(0, 500);
        await markPayloadFailed(db, row.id, now, reason);
        return { ...unchanged, state: 'failed', reason };
      }
      if (unsafeReason) {
        const reason = unsafeReason;
        await markPayloadFailed(db, row.id, now, reason);
        return { ...unchanged, state: 'failed', reason };
      }

      // A changed readback from a non-OK probe is useful forensic history, but
      // it is not canonical proof. Quarantine it and fail the old head so no
      // host receives either unverified credential set.
      if (!verdict.ok && refreshed.ok && refreshed.digest !== digest) {
        const definitive = verdict.definitive === true;
        const failureReason = definitive
          ? `runner refreshed credentials then definitively rejected them${
              verdict.reason ? `: ${verdict.reason}` : ''
            }`.slice(0, 500)
          : undefined;
        try {
          await storeCandidateLocked({
            auth: verdict.updated_auth as Record<string, unknown>,
            engine,
            sourceHostId: hostId,
            requireLastRefresh: false,
            logAction: definitive ? 'auth.reverify_refresh_failed' : 'auth.reverify_refresh_pending',
            runnerPending: !definitive,
            runnerFailed: definitive,
            runnerFailureReason: failureReason,
            expectedCanonicalDigest: retryingQuarantine ? selected?.digest : digest,
            sourceKind: 'runner',
              accountId,
          });
          const reason = (
            failureReason ??
            `runner changed credentials but the final live probe was inconclusive${
              verdict.reason ? `: ${verdict.reason}` : ''
            }`
          ).slice(0, 500);
          await markPayloadFailed(db, row.id, now, reason);
          return { ...unchanged, state: 'failed', reason };
        } catch {
          const reason = definitive
            ? 'runner refreshed auth before definitive rejection but failed replacement persistence'
            : 'runner refreshed auth after an inconclusive probe but canonical persistence failed';
          await markPayloadFailed(db, row.id, now, reason);
          return { ...unchanged, state: 'failed', reason };
        }
      }

      // Runner outage (transport failure): do NOT downgrade the payload. Report
      // 'unknown' so the gate falls back to its offline/cached-credentials logic
      // instead of refusing launch during an infrastructure blip.
      if (!verdict.reachable) return unchanged;
      // A reachable-but-inconclusive protocol/runner failure without changed
      // credential bytes is not evidence that the known-good head is bad.
      if (!verdict.ok && !verdict.definitive) return unchanged;
      if (!verdict.ok) {
        await patchCanonicalPayload(db, row.id, {
            verificationState: 'failed',
            verificationCheckedAt: now,
            verificationReason: (verdict.reason ?? 'runner verification failed').slice(0, 500),
          });
        wsPublisher.publish('auth.invalidated', { engine, account_id: accountId ?? null });
        return { ...unchanged, state: 'failed', reason: verdict.reason };
      }

      // Verified. If the runner refreshed the token, persist the refreshed blob
      // as a fresh canonical so the host receives live credentials rather than a
      // possibly-rotated pre-refresh refreshToken (reuses the tested store gate).
      if (refreshed.ok && refreshed.digest !== digest) {
        try {
          const stored = await storeCandidateLocked({
            auth: verdict.updated_auth as Record<string, unknown>,
            engine,
            sourceHostId: hostId,
            requireLastRefresh: false,
            logAction: 'auth.reverify_refresh',
            runnerVerified: true,
            expectedCanonicalDigest: retryingQuarantine ? selected?.digest : digest,
            sourceKind: 'runner',
              accountId,
          });
          if (stored.verification_state !== 'verified' || !stored.auth) {
            throw new ServiceUnavailableError(
              'Runner-refreshed credentials were not promoted as verified',
              'runner_updated_auth_invalid',
            );
          }
          if (retryingQuarantine) {
            await markPayloadFailed(
              db,
              row.id,
              now,
              'runner refreshed credential; verified replacement promoted',
            );
          }
          return {
            state: 'verified',
            auth: stored.auth,
            digest: stored.canonical_digest,
            lastRefresh: stored.canonical_last_refresh,
            refreshed: true,
          };
        } catch {
          // The runner changed the credential lineage. If that writeback
          // cannot be made canonical, the pre-refresh blob must not be stamped
          // verified and served as though the rotation never happened.
          const reason = 'runner refreshed auth but canonical persistence failed';
          await patchCanonicalPayload(db, row.id, { verificationState: 'failed', verificationCheckedAt: now, verificationReason: reason });
          return { ...unchanged, state: 'failed', reason };
        }
      }

      // Legacy rows may have been verified before canonical output matched the
      // native Codex auth-mode selector. The worker probes the normalized bytes
      // and must persist those exact bytes as a fresh verified generation; it
      // must never merely restamp the old conflicting/raw shape as verified.
      const probedDigest = runnerValidation.calculateDigest(JSON.stringify(auth));
      if (probedDigest !== digest || reissueCanonical) {
        try {
          const stored = await storeCandidateLocked({
            auth,
            engine,
            sourceHostId: hostId,
            requireLastRefresh: false,
            logAction: probedDigest !== digest ? 'auth.reverify_normalize' : 'auth.reverify_reissue',
            runnerVerified: true,
            expectedCanonicalDigest: retryingQuarantine ? selected?.digest : digest,
            sourceKind: 'runner',
              accountId,
          });
          if (stored.verification_state !== 'verified' || !stored.auth) {
            throw new ServiceUnavailableError(
              'Runner-verified normalized credentials were not promoted',
              'runner_updated_auth_invalid',
            );
          }
          if (retryingQuarantine) {
            await markPayloadFailed(
              db,
              row.id,
              now,
              'runner verified normalized credential; replacement promoted',
            );
          }
          return {
            state: 'verified',
            auth: stored.auth,
            digest: stored.canonical_digest,
            lastRefresh: stored.canonical_last_refresh,
            refreshed: true,
          };
        } catch {
          const reason = 'runner verified normalized auth but canonical persistence failed';
          await markPayloadFailed(db, row.id, now, reason);
          return { ...unchanged, state: 'failed', reason };
        }
      }

      if (retryingQuarantine) {
        const promoted = await promotePendingQuarantine(row.id, engine, selectedRow, now, accountId);
        if (!promoted) {
          const currentRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
          const current = runnerValidation.validateCanonicalPayload(currentRow);
          if (!currentRow || !current) return unchanged;
          const snapshot = servedVerificationSnapshot({
            ...input,
            row: currentRow,
            auth: current.auth,
            digest: current.digest,
            lastRefresh: current.last_refresh,
          });
          return { ...snapshot, refreshed: false };
        }
      } else {
        await patchCanonicalPayload(db, row.id, { verificationState: 'verified', verificationCheckedAt: now, verificationReason: null });
      }
      return { ...unchanged, state: 'verified' };
    });

    const probe = attempt.then((result) => {
      const served = engine === ENGINE_GROK ? { ...result, auth: projectGrokAuth(result.auth) } : engine === ENGINE_KIMI ? { ...result, auth: projectKimiAuth(result.auth) } : result;
      return probeInfo ? { ...served, probe: probeInfo } : served;
    });

    verificationInflight.set(inflightKey, probe);
    try {
      return await probe;
    } finally {
      verificationInflight.delete(inflightKey);
    }
  }

  async function promotePendingQuarantine(
    payloadId: number,
    engine: Engine,
    expectedHead: Awaited<ReturnType<RunnerValidationService['resolveCanonicalPayload']>>,
    now: string,
    accountId?: number,
  ): Promise<boolean> {
    let promoted = false;
    let promotedGeneration = 0;
    await canonicalTransaction(db, 'auth.canonical.write', async (tx) => {
      await lockAccount(engine, accountId);
      const pending = canonicalState(db).table('authPayloads').get(payloadId);
      if (!pending || pending.engine !== engine || pending.verificationState !== 'pending') return;

      const heads = await readHeads(engine, accountId);
      const head = heads[0];
      if (
        head &&
        (!expectedHead ||
          head.payloadId !== expectedHead.id ||
          head.generation !== (expectedHead.generation ?? head.generation))
      ) {
        return;
      }

      if (expectedHead && expectedHead.id !== payloadId) {
        await patchCanonicalPayload(tx, expectedHead.id, { supersededAt: now, purgeAfter: retentionDeadline(now) });
      }
      await patchCanonicalPayload(tx, payloadId, {
          verificationState: 'verified',
          verificationCheckedAt: now,
          verificationReason: null,
          supersededAt: null,
          purgeAfter: null,
        });

      const generation = pending.generation ?? Math.max(expectedHead?.generation ?? 0, 0) + 1;
      await writeHead(tx, engine, accountId, payloadId, generation, now);
      promoted = true;
      promotedGeneration = generation;
    });
    if (promoted) wsPublisher.publish('auth.canonical', { engine, account_id: accountId ?? null, generation: promotedGeneration });
    return promoted;
  }

  async function lockAccount(engine: Engine, accountId?: number, sourceHostId: number | null | undefined = ownerSourceHostId) {
    if (accountId === undefined) return;
    const owned=canonicalState(db);
    const account=owned.table('providerAccounts').get(accountId);
    if(!account||account.engine!==engine||account.state==='removed'||account.mergedIntoAccountId)throw new ConflictError('Account is retired','account_removed');
    if(account.state==='removing'&&!owned.table('providerAccountSessions').all().some(lease=>lease.accountId===accountId&&lease.hostId===sourceHostId&&(lease.ownershipMode==='connection'||Date.parse(lease.expiresAt)>Date.now())))throw new ConflictError('Account is retired','account_removed');
    return;
  }

  async function readHeads(engine: Engine, accountId?: number) {
    const owned=canonicalState(db);
    const row=accountId===undefined?owned.table('authCanonicalHeads').get(engine):owned.table('providerAccounts').get(accountId);return row&&row.engine===engine&&row.payloadId!=null?[{payloadId:row.payloadId,generation:row.generation??0}]:[];
  }

  async function writeHead(
    tx: DbLike,
    engine: Engine,
    accountId: number | undefined,
    payloadId: number,
    generation: number,
    now: string,
  ) {
    const c=canonicalContext();
    if(c){
      if(accountId!==undefined){const account=c.draft.table('providerAccounts').get(accountId);if(!account)throw new ConflictError('Account removed','account_removed');const patch={payloadId,generation,updatedAt:now};await tx.update(providerAccounts).set(patch).where(eq(providerAccounts.id,accountId));c.draft.upsert('providerAccounts',{...account,...patch});}
      const head=c.draft.table('authCanonicalHeads').get(engine);
      if(accountId!==undefined&&head&&c.draft.table('authPayloads').get(head.payloadId)?.accountId!==accountId)return;
      const value={engine,payloadId,generation,updatedAt:now};
      await tx.insert(authCanonicalHeads).values(value).onDuplicateKeyUpdate({set:{payloadId,generation,updatedAt:now}});c.draft.upsert('authCanonicalHeads',value);return;
    }
    if (accountId !== undefined) {
      await tx
        .update(providerAccounts)
        .set({ payloadId, generation, updatedAt: now })
        .where(and(eq(providerAccounts.id, accountId), eq(providerAccounts.engine, engine)));
      const heads = await tx.select().from(authCanonicalHeads).where(eq(authCanonicalHeads.engine, engine));
      if (heads[0]) {
        const rows = await tx.select().from(authPayloads).where(eq(authPayloads.id, heads[0].payloadId));
        if (rows[0]?.accountId !== accountId) return;
      }
    }
    const existing = await tx.select().from(authCanonicalHeads).where(eq(authCanonicalHeads.engine, engine));
    if (existing.length) {
      await tx.update(authCanonicalHeads).set({ payloadId, generation, updatedAt: now }).where(eq(authCanonicalHeads.engine, engine));
    } else {
      await tx.insert(authCanonicalHeads).values({ engine, payloadId, generation, updatedAt: now });
    }
  }

  const ledger = createRefreshLedger({ db, keyring, runnerValidation, ownerAccountId, lockAccount, readHeads, persistLegacyEntries, promotePendingQuarantine });
  const { recordHostLoginRejection } = createHostRejections({ db, keyring, runnerValidation, withEngineStoreLock });
  const spend = createRefreshSpend({ db, runnerValidation, withEngineStoreLock, promotePendingQuarantine });
  return {
    storeCandidate,
    servedVerificationSnapshot,
    ensureServedVerification,
    recordGrokRefreshCandidate: ledger.recordGrokRefreshCandidate,
    promoteGrokRefreshCandidate: ledger.promoteGrokRefreshCandidate,
    recordKimiRefreshCandidate: ledger.recordKimiRefreshCandidate,
    promoteKimiRefreshCandidate: ledger.promoteKimiRefreshCandidate,
    recordHostLoginRejection,
    promoteRefreshSpendCandidate: spend.promoteRefreshSpendCandidate,
    failRefreshSpendHead: spend.failRefreshSpendHead,
  };
}

export async function touchHostAuthFields(
  db: DbLike,
  hostId: number,
  lastRefresh: string,
  digest: string,
  engine: Engine,
): Promise<void> {
  const now = nowIso();
  const patch={ [ENGINE_HOST_FIELDS[engine].lastRefresh]:lastRefresh,[ENGINE_HOST_FIELDS[engine].authDigest]:digest,updatedAt:now };
  const c=canonicalContext(), owner=ownerRuntimeFor(db);
  owner.assertOwner();
  const previous = c?.draft.table('hosts').get(hostId) ?? owner.state.snapshot().hosts.get(hostId);
  const fields = ENGINE_HOST_FIELDS[engine];
  if (previous?.[fields.lastRefresh] === lastRefresh && previous[fields.authDigest] === digest) return;
  if(c){const host=c.draft.table('hosts').get(hostId);if(!host)throw new ConflictError('Host removed');await db.update(hostsTable).set(patch).where(eq(hostsTable.id,hostId));c.draft.upsert('hosts',{...host,...patch});return;}
  await mutateOwnerState(owner,{kind:'auth.host.canonical-fields',payload:{hostId,engine,digest,lastRefresh},prepare(c){const current=c.draft.table('hosts').get(hostId);if(current?.[fields.lastRefresh]===lastRefresh&&current[fields.authDigest]===digest)return null;stageUpdate(c,'hosts',hostId,patch);return null;}});return;
}

export async function touchHostAuthState(
  db: DbLike,
  hostId: number,
  payloadId: number,
  digest: string,
  engine: Engine,
): Promise<void> {
  const now = nowIso();
  const value={hostId,payloadId,seenDigest:digest,seenAt:now,engine};
  const c=canonicalContext(),owner=ownerRuntimeFor(db);
  owner.assertOwner();
  const previous = c?.draft.table('hostAuthStates').get([hostId, engine]) ?? owner.state.snapshot().table('hostAuthStates').get([hostId, engine]);
  if (previous?.payloadId === payloadId && previous.seenDigest === digest) return;
  if(c){await db.insert(hostAuthStates).values(value).onDuplicateKeyUpdate({set:{payloadId,seenDigest:digest,seenAt:now}});c.draft.upsert('hostAuthStates',value);return;}
  await mutateOwnerState(owner,{kind:'auth.host.canonical-state',payload:{hostId,payloadId,digest,engine},prepare(c){const current=c.draft.table('hostAuthStates').get([hostId,engine]);if(current?.payloadId===payloadId&&current.seenDigest===digest)return null;c.draft.upsert('hostAuthStates',value);c.write(tx=>tx.insert(hostAuthStates).values(value).onDuplicateKeyUpdate({set:{payloadId,seenDigest:digest,seenAt:now}}));return null;}});return;
}

async function markPayloadFailed(
  db: Database,
  payloadId: number,
  checkedAt: string,
  reason: string,
): Promise<void> {
  await patchCanonicalPayload(db, payloadId, {
      verificationState: 'failed',
      verificationCheckedAt: checkedAt,
      verificationReason: reason.slice(0, 500),
    });
  wsPublisher.publish('auth.invalidated', {});
}

function normalizeVerificationState(value: string): 'pending' | 'verified' | 'failed' {
  return value === 'verified' || value === 'failed' ? value : 'pending';
}

