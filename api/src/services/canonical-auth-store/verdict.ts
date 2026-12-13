import { ServiceUnavailableError, ValidationError } from '../../http/errors.js';
import type { Engine } from '../../util/engine.js';
import type { CredentialIdentity } from '../auth-generation.js';
import type { RunnerVerifyResult } from '../runner-client.js';
import type { CanonicalPayloadRow, NormalizedAuthEntry, RunnerValidationService } from '../runner-validation.js';
import type { ClassifiedCandidate, ValidatedCanonical } from './candidate.js';
import { sharesConsumableCredentialLineage } from './credential-rules.js';
import { prepareRunnerUpdatedAuth, runnerReadbackFailure } from './runner-readback.js';
import { compareCanonicalStamps, nextCanonicalStamp } from './stamps.js';
import type { StoreAuthCandidateInput } from '../canonical-auth-store.js';

/** What the commit step stores, and what it says about it afterwards. */
export interface StorePlan {
  verificationState: 'pending' | 'verified' | 'failed';
  canonical: Record<string, unknown>;
  encoded: string;
  digest: string;
  entries: NormalizedAuthEntry[];
  runnerApplied: boolean;
  runnerSkippedReason: string | undefined;
  /** Thrown after the commit: the replacement is stored, the caller still learns it is not usable. */
  postPersistError: ServiceUnavailableError | undefined;
  /** Fail the selected head in the same commit: its credential may have been consumed. */
  invalidateSelectedReason: string | undefined;
}

/** The plan before any runner verdict: the candidate as submitted, with the caller's internal verdict. */
export function initialPlan(input: StoreAuthCandidateInput, candidate: ClassifiedCandidate): StorePlan {
  return {
    verificationState: input.runnerVerified
      ? 'verified'
      : input.runnerFailed
        ? 'failed'
        : 'pending',
    canonical: candidate.canonical,
    encoded: candidate.encoded,
    digest: candidate.digest,
    entries: candidate.entries,
    runnerApplied: false,
    runnerSkippedReason: input.runnerFailureReason?.slice(0, 500),
    postPersistError: undefined,
    invalidateSelectedReason: undefined,
  };
}

/**
 * Interprets the live gate's verdict on the candidate: refuse it, store it
 * verified, or keep the runner's changed credential as pending or failed
 * quarantine.
 */
export function interpretVerdict(
  verdict: RunnerVerifyResult,
  plan: StorePlan,
  context: {
    engine: Engine;
    candidate: ClassifiedCandidate;
    runnerValidation: RunnerValidationService;
    currentRow: CanonicalPayloadRow | null;
    currentIdentity: CredentialIdentity | null;
    candidateIdentity: CredentialIdentity;
  },
): StorePlan {
  const { engine, runnerValidation, currentRow, currentIdentity, candidateIdentity } = context;
  const { canonical, lastRefresh, digest } = context.candidate;
  plan = { ...plan };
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
    plan.canonical = applied.canonical;
    plan.encoded = applied.encoded;
    plan.digest = applied.digest;
    plan.entries = applied.entries;
    plan.verificationState = verdict.definitive ? 'failed' : 'pending';
    plan.runnerApplied = true;
    plan.runnerSkippedReason = `${
      verdict.definitive
        ? 'runner refreshed credentials then definitively rejected them'
        : 'runner refresh pending retry'
    }${verdict.reason ? `: ${verdict.reason}` : ''}`.slice(0, 500);
    if (
      currentRow?.verificationState === 'verified' &&
      currentIdentity &&
      sharesConsumableCredentialLineage(candidateIdentity, currentIdentity)
    ) {
      plan.invalidateSelectedReason = `${
        verdict.definitive
          ? 'runner changed credentials before definitive rejection'
          : 'runner changed credentials before inconclusive verdict'
      }; prior selected credential may have been consumed${
        verdict.reason ? `: ${verdict.reason}` : ''
      }`.slice(0, 500);
    }
    plan.postPersistError = new ServiceUnavailableError(
      verdict.definitive
        ? 'Auth runner refreshed credentials before rejecting them; replacement saved failed and requires login'
        : 'Auth runner refreshed credentials but the live probe was inconclusive; refresh saved pending retry',
      // Wrappers already classify this code as unsafe for offline fallback:
      // the pre-refresh local token may have been consumed even though the
      // replacement was safely retained server-side as pending or failed.
      'runner_updated_auth_invalid',
    );
  } else {
    plan.verificationState = 'verified';
    if (applied.ok) {
      plan.canonical = applied.canonical;
      plan.encoded = applied.encoded;
      plan.digest = applied.digest;
      plan.entries = applied.entries;
      plan.runnerApplied = true;
    }
  }
  return plan;
}

/**
 * Canonical digest changes must also advance the canonical timestamp. This
 * gives wrappers an ordering key for delayed response races, including a
 * runner rotation whose native file omitted last_refresh or retained the
 * submitted value. Auth ordering retains nanoseconds; synthetic rotations
 * advance by 1 ms for compatibility with existing clients. If the selected
 * lineage already occupies the +300s ceiling, nextCanonicalStamp fails
 * closed instead of minting an invalid future generation.
 */
export function restampAfterHead(
  plan: StorePlan,
  context: {
    engine: Engine;
    lastRefresh: string;
    current: ValidatedCanonical | null;
    mustAdvanceSelectedStamp: boolean;
    runnerRefreshOfCurrent: boolean;
    runnerValidation: RunnerValidationService;
  },
): StorePlan {
  const { engine, lastRefresh, current, mustAdvanceSelectedStamp, runnerRefreshOfCurrent, runnerValidation } = context;
  if (
    current &&
    compareCanonicalStamps(String(plan.canonical.last_refresh ?? lastRefresh), current.last_refresh) <=
      0 &&
    (mustAdvanceSelectedStamp || plan.digest !== current.digest)
  ) {
    const advancedStamp = nextCanonicalStamp(current.last_refresh, runnerRefreshOfCurrent || plan.runnerApplied);
    const canonical = runnerValidation.canonicalizeAuthPayload(
      plan.canonical,
      plan.entries,
      advancedStamp,
      engine,
    );
    const encoded = JSON.stringify(canonical);
    return { ...plan, canonical, encoded, digest: runnerValidation.calculateDigest(encoded) };
  }
  return plan;
}
