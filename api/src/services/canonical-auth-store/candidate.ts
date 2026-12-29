import { canonicalState } from '../../control-plane/streams/canonical-state.js';
import type { Database } from '../../db/client.js';
import { ConflictError, ServiceUnavailableError, ValidationError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { compareRfc3339, nowIso } from '../../util/timestamp.js';
import {
  compareCredentialFreshness,
  fingerprintMatches,
  inspectCredential,
  pairFingerprints,
  refreshCredentialExpired,
  type CredentialIdentity,
} from '../auth-generation.js';
import { lineageRows, matchingCredentials, type CredentialRow } from '../credential-history.js';
import { normalizeGrokAuth, selectGrokCredential } from '../grok-auth.js';
import { normalizeKimiAuth, selectKimiCredential } from '../kimi-auth.js';
import type { CanonicalPayloadRow, NormalizedAuthEntry, RunnerValidationService } from '../runner-validation.js';
import { unverifiableWithoutRefreshSpend } from './credential-rules.js';
import { assertReasonableLastRefresh, compareCanonicalStamps, nextCanonicalStamp, normalizeLastRefresh } from './stamps.js';
import type { StoreAuthCandidateInput, StoreAuthCandidateResult } from '../canonical-auth-store.js';

/**
 * The steps of a candidate store before any runner call: the owned-login
 * checks of Grok and Kimi, the candidate's canonical form, its place in the
 * account's history, and the decision that follows from both. Only the reads
 * are asynchronous; `arbitrate` and `finalHeadCheck` decide from what they are
 * given.
 */

export type ValidatedCanonical = NonNullable<ReturnType<RunnerValidationService['validateCanonicalPayload']>>;

export interface ExistingOptions {
  generation?: number;
  candidateResult?: StoreAuthCandidateResult['candidate_result'];
  definitive?: boolean;
}

/** Answer with a stored row instead of storing the candidate. */
export interface ExistingDecision {
  kind: 'existing';
  row: CanonicalPayloadRow;
  canonical: ValidatedCanonical;
  status: 'valid' | 'outdated';
  options?: ExistingOptions;
}

/** Grok: the account owner's checks before the shared rules see the upload. */
export async function checkGrokLogin(
  input: StoreAuthCandidateInput,
  db: Database,
  runnerValidation: RunnerValidationService,
  ownerAccountId: number | undefined,
): Promise<StoreAuthCandidateInput> {
  const { engine, accountId } = input;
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
  return input;
}

/** Kimi: the account owner's checks before the shared rules see the upload. */
export async function checkKimiLogin(
  input: StoreAuthCandidateInput,
  db: Database,
  runnerValidation: RunnerValidationService,
  ownerAccountId: number | undefined,
): Promise<StoreAuthCandidateInput> {
  const { engine, accountId } = input;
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
  return input;
}

/** The candidate in canonical form: its generation stamp, entries, body and digest. */
export interface ClassifiedCandidate {
  lastRefresh: string;
  withFallback: Record<string, unknown>;
  entries: NormalizedAuthEntry[];
  canonical: Record<string, unknown>;
  encoded: string;
  digest: string;
}

export function classifyCandidate(input: StoreAuthCandidateInput, runnerValidation: RunnerValidationService): ClassifiedCandidate {
  const { engine } = input;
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
  return { lastRefresh, withFallback, entries, canonical, encoded, digest };
}

/** The head the candidate competes with, and where the candidate's credential already occurs. */
export interface CandidateHistory {
  currentRow: CanonicalPayloadRow | null;
  current: ValidatedCanonical | null;
  currentDistributable: Record<string, unknown> | null;
  candidateIdentity: CredentialIdentity;
  currentIdentity: CredentialIdentity | null;
  currentIdentityMatches: boolean;
  historicalIdentityMatch: CredentialRow | undefined;
  quarantinedIdentityMatch: CredentialRow | undefined;
}

export async function readHistory(
  input: StoreAuthCandidateInput,
  candidate: ClassifiedCandidate,
  db: Database,
  keyring: Keyring,
  runnerValidation: RunnerValidationService,
): Promise<CandidateHistory> {
  const { engine, accountId } = input;
  const currentRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
  const current = runnerValidation.validateCanonicalPayload(currentRow);
  const currentDistributable = currentRow ? runnerValidation.canonicalAuthFromPayload(currentRow) : null;
  const candidateIdentity = inspectCredential(candidate.withFallback, engine);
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
  return { currentRow, current, currentDistributable, candidateIdentity, currentIdentity, currentIdentityMatches, historicalIdentityMatch, quarantinedIdentityMatch };
}

/** One sign-in's refresh expiry varies by milliseconds between renewals; another sign-in is further apart. */
const SIGN_IN_GAP_MS = 60 * 60_000;

/** Whether the candidate comes from an earlier Claude sign-in than the head. */
function olderSignIn(candidate: CredentialIdentity, current: CredentialIdentity): boolean {
  if (candidate.kind !== 'claude_oauth' || current.kind !== 'claude_oauth') return false;
  return Date.parse(candidate.refreshExpiresAt ?? '') < Date.parse(current.refreshExpiresAt ?? '') - SIGN_IN_GAP_MS;
}

/** Go on to the live gate; the flags say how the stored generation must be stamped. */
export interface VerifyDecision {
  kind: 'verify';
  mustAdvanceSelectedStamp: boolean;
  runnerRefreshOfCurrent: boolean;
  hasInternalRunnerVerdict: boolean;
}

/**
 * Arbitrates the candidate against the head and its history: answer with the
 * head, refuse, or go on to the live gate. `runnerConfigured` is the runner's
 * state when the store reached this point.
 */
export function arbitrate(
  input: StoreAuthCandidateInput,
  candidate: ClassifiedCandidate,
  history: CandidateHistory,
  runnerConfigured: boolean,
): ExistingDecision | VerifyDecision {
  const { engine } = input;
  const { lastRefresh, digest } = candidate;
  const { currentRow, current, currentDistributable, candidateIdentity, currentIdentity, currentIdentityMatches, historicalIdentityMatch, quarantinedIdentityMatch } = history;
  const sourceKind = input.sourceKind ?? (input.sourceHostId === null ? 'legacy' : 'host');
  const nonVerifiedRunnerReadback = input.runnerPending === true || input.runnerFailed === true;
  if (
    !nonVerifiedRunnerReadback &&
    !input.runnerVerified &&
    currentIdentityMatches &&
    currentRow &&
    current &&
    currentRow.verificationState === 'verified' &&
    currentDistributable !== null
  ) {
    return { kind: 'existing', row: currentRow, canonical: current, status: 'valid', options: {
      generation: currentRow.generation ?? undefined,
      candidateResult: 'current',
    } };
  }
  if (
    historicalIdentityMatch &&
    !quarantinedIdentityMatch &&
    currentRow?.verificationState === 'verified' &&
    current &&
    currentDistributable !== null
  ) {
    return { kind: 'existing', row: currentRow, canonical: current, status: 'outdated', options: {
      generation: currentRow.generation ?? undefined,
      candidateResult: 'historical_replay',
      definitive: currentRow.verificationState === 'verified',
    } };
  }
  if (refreshCredentialExpired(candidateIdentity)) {
    if (
      !quarantinedIdentityMatch &&
      currentRow?.verificationState === 'verified' &&
      current &&
      currentDistributable !== null
    ) {
      return { kind: 'existing', row: currentRow, canonical: current, status: 'outdated', options: {
        generation: currentRow.generation ?? undefined,
        candidateResult: 'older_internal',
        definitive: currentRow.verificationState === 'verified',
      } };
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
      return { kind: 'existing', row: currentRow, canonical: current, status: 'outdated', options: {
        generation: currentRow.generation ?? undefined,
        candidateResult: 'older_internal',
        definitive: currentRow.verificationState === 'verified',
      } };
    }
    // Claude keeps the refresh expiry of the sign-in through every renewal, so an earlier one means an
    // older sign-in. A host still running on it must not push out the newer sign-in while that works;
    // once its access token has lapsed, the older login may repair the account.
    if (olderSignIn(candidateIdentity, currentIdentity) && !unverifiableWithoutRefreshSpend(currentIdentity)) {
      return { kind: 'existing', row: currentRow, canonical: current, status: 'outdated', options: {
        generation: currentRow.generation ?? undefined,
        candidateResult: 'older_internal',
        definitive: true,
      } };
    }
  }
  if (
    (input.runnerVerified || input.runnerPending || input.runnerFailed) &&
    input.expectedCanonicalDigest &&
    currentRow &&
    current &&
    current.digest !== input.expectedCanonicalDigest
  ) {
    return { kind: 'existing', row: currentRow, canonical: current, status: 'outdated' };
  }
  const runnerRefreshOfCurrent =
    (input.runnerVerified === true || input.runnerPending === true || input.runnerFailed === true) &&
    typeof input.expectedCanonicalDigest === 'string' &&
    current?.digest === input.expectedCanonicalDigest;
  let mustAdvanceSelectedStamp = false;
  const hasInternalRunnerVerdict =
    input.runnerVerified === true || input.runnerPending === true || input.runnerFailed === true;
  const canLiveVerify = hasInternalRunnerVerdict || runnerConfigured;
  if (currentRow?.verificationState === 'failed' && !canLiveVerify) {
    throw new ServiceUnavailableError(
      'Auth runner unavailable; failed canonical cannot be replaced without live verification',
      'runner_unreachable',
    );
  }
  if (!hasInternalRunnerVerdict && !runnerConfigured) {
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
      return { kind: 'existing', row: currentRow, canonical: current, status: 'valid' };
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
      return { kind: 'existing', row: currentRow, canonical: current, status: 'outdated' };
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

  // An OAuth candidate past its access-token lifetime cannot be
  // live-verified without spending its refresh token, and a probe-side spend
  // races host-side native refreshes of the same rotating grant (a replayed
  // spent token gets the whole family revoked or locked out — the fleet's
  // daily forced re-logins). Never probe such a candidate: a verified
  // canonical wins arbitration non-definitively, and without one the store
  // stays gated until the uploading host refreshes natively and re-submits.
  if (!hasInternalRunnerVerdict && unverifiableWithoutRefreshSpend(candidateIdentity)) {
    if (currentRow?.verificationState === 'verified' && current && currentDistributable !== null) {
      return { kind: 'existing', row: currentRow, canonical: current, status: 'outdated', options: {
        generation: currentRow.generation ?? undefined,
      } };
    }
    throw new ServiceUnavailableError(
      'Access token expired; live verification would spend the refresh token. Awaiting native host refresh.',
      'candidate_unverifiable_expired',
    );
  }
  return { kind: 'verify', mustAdvanceSelectedStamp, runnerRefreshOfCurrent, hasInternalRunnerVerdict };
}

/**
 * The CAS after the slow runner call: a head that moved meanwhile wins unless
 * the candidate is strictly newer. Only the row observed before the probe may
 * be repaired by restamping.
 */
export function finalHeadCheck(
  currentRow: CanonicalPayloadRow | null,
  latestRow: CanonicalPayloadRow | null,
  latest: ValidatedCanonical | null,
  digestToStore: string,
  lastRefreshToStore: string,
): ExistingDecision | null {
  if (latestRow && latest && latestRow.id !== currentRow?.id) {
    if (digestToStore === latest.digest) {
      return { kind: 'existing', row: latestRow, canonical: latest, status: 'valid' };
    }
    // The row changed while the runner call was in flight. Even if that new
    // row is pending/failed, it may represent a genuinely newer login. Only
    // the exact row observed before the probe may be repaired by restamping;
    // never leapfrog a different lineage during this final CAS.
    if (compareCanonicalStamps(lastRefreshToStore, latest.last_refresh) <= 0) {
      return { kind: 'existing', row: latestRow, canonical: latest, status: 'outdated' };
    }
  }
  return null;
}

