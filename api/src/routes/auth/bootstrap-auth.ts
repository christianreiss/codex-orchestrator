/** The auth half of `/sync/bootstrap`: a presented `auth_candidate` is stored or answered by a retrieve. */
import { ProviderAccountsService } from '../../services/provider-accounts.js';
import { createPooledAuthStoreService as createCanonicalAuthStoreService } from '../../services/pooled-auth-store.js';
import { type FastifyInstance } from 'fastify';
import { type Host } from '../../db/schema.js';
import { type RouteContext } from '../index.js';
import { ApiError, ValidationError } from '../../http/errors.js';
import { nowIso } from '../../util/timestamp.js';
import { type Engine } from '../../util/engine.js';
import { createRunnerValidationService } from '../../services/runner-validation.js';
import { assertReasonableLastRefresh, touchHostAuthFields, touchHostAuthState } from '../../services/canonical-auth-store.js';
import { inspectCredential } from '../../services/auth-generation.js';
import { accountIdFrom } from './shared.js';
import { type RequestVersionProjector } from './request-versions.js';
import { handleRetrieve, buildRetrieveBaseResponse, compareOptionalAuthStamps } from './retrieve.js';

export async function handleBootstrapAuth(
  app: FastifyInstance,
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  runnerValidation: ReturnType<typeof createRunnerValidationService>,
  authStore: ReturnType<typeof createCanonicalAuthStoreService>,
  projectVersions: RequestVersionProjector,
): Promise<Record<string, unknown>> {
  const candidate = readAuthCandidate(payload);
  if (!candidate)
    return handleRetrieve(app, ctx, host, payload, engine, runnerValidation, projectVersions, authStore);

  const fallbackPayload = payload;
  let discoveryError: unknown;
  try {
    // Same enrollment rule as POST /auth store: only a secure host may enroll an
    // unknown Claude subscription, and no host sync enrolls an unknown identity
    // of another engine. Such a login is refused definitively and gets the
    // canonical account back.
    const { account: matchedAccount } = await new ProviderAccountsService(ctx.db, ctx.keyring).resolveCandidateDetailed(
      candidate,
      engine,
      accountIdFrom(payload.account_id),
      host.id,
      payload.session_id === undefined,
      false,
      host.secure === 1,
    );
    payload = { ...payload, account_id: matchedAccount.id };
  } catch (err) {
    if (
      !(err instanceof ValidationError) &&
      !(err instanceof ApiError && (err.code === 'account_removed' || err.code === 'account_enroll_insecure_host' || err.code === 'account_enroll_required' || err.code === 'account_identity_missing'))
    )
      throw err;
    discoveryError = err;
  }
  const accountId = accountIdFrom(payload.account_id);
  const canonicalRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
  const validated = runnerValidation.validateCanonicalPayload(canonicalRow);
  const canonicalDigest = validated?.digest ?? null;
  const canonicalLast = validated?.last_refresh ?? null;
  const canonicalAuth = canonicalRow ? runnerValidation.canonicalAuthFromPayload(canonicalRow) : null;
  const candidateLast = typeof candidate.last_refresh === 'string' ? candidate.last_refresh.trim() : '';
  const fallbackRow =
    canonicalRow ??
    (await runnerValidation.resolveCanonicalPayload(engine, accountIdFrom(fallbackPayload.account_id)));
  const fallbackValidated = runnerValidation.validateCanonicalPayload(fallbackRow);
  const candidateMatchesFailedCanonical =
    fallbackRow?.verificationState === 'failed' && fallbackValidated
      ? credentialPairMatches(
          runnerValidation.ensureAuthsFallback(candidate, engine),
          fallbackValidated.auth,
          engine,
        )
      : null;
  const annotateFailedCanonicalMatch = (response: Record<string, unknown>): Record<string, unknown> =>
    candidateMatchesFailedCanonical === null
      ? response
      : {
          ...response,
          candidate_matches_failed_canonical: candidateMatchesFailedCanonical,
        };
  const serveDefinitiveCandidateFallback = async (): Promise<Record<string, unknown>> => {
    const fallback = annotateFailedCanonicalMatch(
      await handleRetrieve(
        app,
        ctx,
        host,
        canonicalRow ? payload : fallbackPayload,
        engine,
        runnerValidation,
        projectVersions,
        authStore,
      ),
    );
    // This signal authorizes the wrapper to replace a locally newer candidate
    // with the older canonical. Emit it only when the candidate failure was
    // deterministic AND this response actually carries a verified canonical
    // blob. A failed/pending canonical or upload_required response must never
    // grant that authority.
    return servesVerifiedCanonicalAuth(fallback)
      ? {
          ...fallback,
          candidate_credential_rejected: true,
          candidate_rejected_definitive: true,
        }
      : { ...fallback, candidate_credential_rejected: true };
  };
  if (discoveryError) return serveDefinitiveCandidateFallback();
  if (candidateLast) {
    try {
      assertReasonableLastRefresh(candidateLast, 'auth_candidate.last_refresh');
    } catch (err) {
      if (err instanceof ValidationError) return serveDefinitiveCandidateFallback();
      throw err;
    }
  }

  if (canonicalRow && canonicalDigest && canonicalLast && validated && canonicalAuth) {
    const candidateDigest = canonicalizedCandidateDigest(
      candidate,
      candidateLast || canonicalLast,
      engine,
      runnerValidation,
    );
    if (candidateDigest === canonicalDigest && canonicalRow.verificationState === 'verified') {
      // Candidate already matches canonical: this is the common warm-launch
      // path. Startup must not wait on live runner probes; use the latest stored
      // verdict from the background auth-verification worker.
      const baseResponse = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions);
      baseResponse.canonical_generation = canonicalRow.generation ?? undefined;
      baseResponse.account_id = canonicalRow.accountId ?? undefined;
      baseResponse.account_pool = true;
      let servedDigest = canonicalDigest;
      let servedLast = canonicalLast;
      {
        const ttlSeconds = Number(ctx.env.AUTH_RUNNER_VERIFY_TTL_SECONDS ?? 900);
        const verdict = authStore.servedVerificationSnapshot({
          engine,
          hostId: host.id,
          row: {
            id: canonicalRow.id,
            verificationState: canonicalRow.verificationState,
            verificationCheckedAt: canonicalRow.verificationCheckedAt,
            verificationReason: canonicalRow.verificationReason,
          },
          auth: canonicalAuth,
          digest: canonicalDigest,
          lastRefresh: canonicalLast,
          ttlSeconds,
        });
        baseResponse.verification_state = verdict.state;
        if (verdict.reason) baseResponse.verification_reason = verdict.reason;
        if (verdict.state !== 'verified') {
          return {
            ...baseResponse,
            canonical_last_refresh: servedLast,
            canonical_digest: servedDigest,
            status: 'outdated',
          };
        }
        servedDigest = verdict.digest;
        servedLast = verdict.lastRefresh;
      }
      await touchHostAuthState(ctx.db, host.id, canonicalRow.id, servedDigest, engine);
      await touchHostAuthFields(ctx.db, host.id, servedLast, servedDigest, engine);
      return {
        ...baseResponse,
        canonical_last_refresh: servedLast,
        canonical_digest: servedDigest,
        status: 'valid',
      };
    }
    if (
      candidateLast &&
      compareOptionalAuthStamps(candidateLast, canonicalLast) < 0 &&
      canonicalRow.verificationState !== 'failed' &&
      canonicalRow.verificationState !== 'pending'
    ) {
      return handleRetrieve(
        app,
        ctx,
        host,
        retrievePayloadWithCandidateFreshness(payload, candidateLast),
        engine,
        runnerValidation,
        projectVersions,
        authStore,
      );
    }
  }

  // A store attempt can change runner/version state even when it falls back
  // to retrieve. Do not reuse the pre-store bootstrap snapshot in either case.
  projectVersions.invalidate();
  try {
    const stored = await authStore.storeCandidate({
      auth: candidate,
      accountId,
      autoEnroll: host.secure === 1,
      engine,
      sourceHostId: host.id,
      requireLastRefresh: false,
      logAction: 'auth.store',
      logDetails: { source: 'sync.bootstrap' },
      sourceKind: 'host',
      baseCanonicalGeneration:
        typeof payload.base_canonical_generation === 'number' ? payload.base_canonical_generation : null,
    });
    const baseResponse = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions);
    return { ...baseResponse, ...stored, account_pool: true };
  } catch (err) {
    app.log.warn(
      { err, host: host.fqdn, engine },
      'bootstrap auth_candidate store failed; falling back to retrieve',
    );
    // A successful runner probe may already have consumed/rotated the
    // candidate's refresh token. If its replacement bytes are unusable, the
    // pre-refresh candidate is no longer safe to launch and an ordinary
    // retrieve fallback would hide that fact from concurrent wrappers.
    if (err instanceof ApiError && err.code === 'runner_updated_auth_invalid') throw err;
    // Nobody could say which account the candidate belongs to. The retrieve
    // fallback below is scoped to the caller's saved account and would hand
    // out that account's blob for an older-stamped candidate of another one.
    if (err instanceof ApiError && err.code === 'account_identity_unavailable') throw err;
    // Deterministic candidate rejection (422): malformed/unusable credentials
    // or a definitive live-provider rejection. Do NOT carry their freshness
    // into the fallback. That lets retrieve serve a verified canonical and
    // heal the host; the explicit response flag tells the wrapper this is the
    // one safe exception to its local-newer anti-clobber rule.
    if (err instanceof ValidationError) {
      return serveDefinitiveCandidateFallback();
    }
    // CRITICAL (infrastructure failures only, e.g. runner outage): carry the
    // candidate's freshness into the fallback. The bundle payload has no
    // top-level last_refresh, so without this the retrieve compares
    // incoming=0 against the canonical stamp, reports the host "outdated",
    // and serves the OLDER canonical blob — which the wrapper then writes
    // over the fresher local login the store just failed to accept. With the
    // stamp threaded through, retrieve answers `upload_required` (no blob)
    // and the host keeps its newer credentials.
    return annotateFailedCanonicalMatch(
      await handleRetrieve(
        app,
        ctx,
        host,
        retrievePayloadWithCandidateFreshness(canonicalRow ? payload : fallbackPayload, candidateLast),
        engine,
        runnerValidation,
        projectVersions,
        authStore,
      ),
    );
  }
}

function credentialPairMatches(
  candidate: Record<string, unknown>,
  canonical: Record<string, unknown>,
  engine: Engine,
): boolean | null {
  const candidateIdentity = inspectCredential(candidate, engine);
  const canonicalIdentity = inspectCredential(canonical, engine);
  if (!candidateIdentity || !canonicalIdentity) return null;
  return (
    candidateIdentity.kind === canonicalIdentity.kind &&
    candidateIdentity.access === canonicalIdentity.access &&
    candidateIdentity.refresh === canonicalIdentity.refresh
  );
}

function servesVerifiedCanonicalAuth(response: Record<string, unknown>): boolean {
  return (
    response.status === 'outdated' &&
    response.verification_state === 'verified' &&
    response.auth !== null &&
    typeof response.auth === 'object' &&
    !Array.isArray(response.auth)
  );
}

/**
 * Returns a retrieve payload whose `last_refresh` reflects the freshness of
 * the auth_candidate the host presented. Candidates from vanilla `codex login`
 * carry no last_refresh; "now" is the honest stand-in — the host just minted
 * or presented the file in this very request.
 */
function retrievePayloadWithCandidateFreshness(
  payload: Record<string, unknown>,
  candidateLast: string,
): Record<string, unknown> {
  const stamp = candidateLast || nowIso();
  return { ...payload, last_refresh: stamp };
}

function readAuthCandidate(payload: Record<string, unknown>): Record<string, unknown> | null {
  const candidate = payload.auth_candidate;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  return candidate as Record<string, unknown>;
}


function canonicalizedCandidateDigest(
  candidate: Record<string, unknown>,
  lastRefresh: string,
  engine: Engine,
  runnerValidation: ReturnType<typeof createRunnerValidationService>,
): string | null {
  const withFallback = runnerValidation.ensureAuthsFallback(candidate, engine);
  const entries = runnerValidation.normalizeAuthEntries(withFallback, engine);
  if (entries.length === 0) return null;
  const canonical = runnerValidation.canonicalizeAuthPayload(withFallback, entries, lastRefresh, engine);
  return runnerValidation.calculateDigest(JSON.stringify(canonical));
}
