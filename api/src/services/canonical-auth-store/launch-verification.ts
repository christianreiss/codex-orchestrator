import { eq } from 'drizzle-orm';
import { patchCanonicalPayload } from '../../control-plane/streams/canonical-state.js';
import { authPayloads } from '../../db/schema.js';
import type { Database } from '../../db/client.js';
import { ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../util/engine.js';
import { ServiceUnavailableError } from '../../http/errors.js';
import { nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import { inspectCredential } from '../auth-generation.js';
import { projectGrokAuth } from '../grok-auth.js';
import { projectKimiAuth, projectKimiRunnerAuth } from '../kimi-auth.js';
import type { RunnerClient, RunnerVerifyResult } from '../runner-client.js';
import type { CanonicalPayloadRow, RunnerValidationService } from '../runner-validation.js';
import type {
  EnsureServedVerificationInput,
  EnsureServedVerificationResult,
  StoreAuthCandidateInput,
  StoreAuthCandidateResult,
  VerificationProbeInfo,
} from '../canonical-auth-store.js';
import { unverifiableWithoutRefreshSpend } from './credential-rules.js';
import { prepareRunnerUpdatedAuth, runnerReadbackFailure } from './runner-readback.js';

// In-process single-flight for the launch-gate live probe, keyed by
// `${engine}:${payloadId}`. Without it, ~103 codex hosts hitting an
// expired-but-refreshable canonical at the same moment each spawn a `codex
// exec` probe and race the refresh-token rotation: the first rotates the
// token, the rest reuse the now-dead one and get a false "refresh token
// already used" → spurious `failed` verdicts and a fleet re-login storm. The
// API runs single-instance, so collapsing concurrent probes here is enough.
const verificationInflight = new Map<string, Promise<EnsureServedVerificationResult>>();

/** What the launch gate borrows from the store: its lock, the locked store path and quarantine promotion. */
export interface LaunchVerificationCore {
  readonly db: Database;
  readonly runner: RunnerClient;
  readonly runnerValidation: RunnerValidationService;
  withEngineStoreLock<T>(engine: string, fn: () => Promise<T>): Promise<T>;
  storeCandidateLocked(input: StoreAuthCandidateInput): Promise<StoreAuthCandidateResult>;
  promotePendingQuarantine(payloadId: number, engine: Engine, expectedHead: CanonicalPayloadRow | null, now: string, accountId?: number): Promise<boolean>;
}

/**
 * The launch gate (`ensureServedVerification`) for Claude, Codex and a Grok
 * or Kimi store already bound to its account; the facade dispatches unbound
 * Grok/Kimi calls under their account lock first.
 */
export function createLaunchVerification(core: LaunchVerificationCore) {
  const { db, runner, runnerValidation, withEngineStoreLock, storeCandidateLocked, promotePendingQuarantine } = core;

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
        await markPayloadFailed(db, row.id, now, reason, { engine, accountId, headFailed: !retryingQuarantine });
        return { ...unchanged, state: 'failed', reason };
      }
      if (unsafeReason) {
        const reason = unsafeReason;
        await markPayloadFailed(db, row.id, now, reason, { engine, accountId, headFailed: !retryingQuarantine });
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
          await markPayloadFailed(db, row.id, now, reason, { engine, accountId, headFailed: !retryingQuarantine });
          return { ...unchanged, state: 'failed', reason };
        } catch {
          const reason = definitive
            ? 'runner refreshed auth before definitive rejection but failed replacement persistence'
            : 'runner refreshed auth after an inconclusive probe but canonical persistence failed';
          await markPayloadFailed(db, row.id, now, reason, { engine, accountId, headFailed: !retryingQuarantine });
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
        await markPayloadFailed(db, row.id, now, verdict.reason ?? 'runner verification failed', { engine, accountId, headFailed: !retryingQuarantine });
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
            // The retired candidate never was the head: nothing to announce.
            await patchCanonicalPayload(db, row.id, {
              verificationState: 'failed',
              verificationCheckedAt: now,
              verificationReason: 'runner refreshed credential; verified replacement promoted',
            });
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
          await markPayloadFailed(db, row.id, now, reason, { engine, accountId, headFailed: !retryingQuarantine });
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
            // The retired candidate never was the head: nothing to announce.
            await patchCanonicalPayload(db, row.id, {
              verificationState: 'failed',
              verificationCheckedAt: now,
              verificationReason: 'runner verified normalized credential; replacement promoted',
            });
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
          await markPayloadFailed(db, row.id, now, reason, { engine, accountId, headFailed: !retryingQuarantine });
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


  return { servedVerificationSnapshot, ensureServedVerification };
}

/**
 * Fails a payload. `auth.invalidated` is published only when that payload was
 * the head: a quarantined candidate being retried was never served.
 */
async function markPayloadFailed(
  db: Database,
  payloadId: number,
  checkedAt: string,
  reason: string,
  scope: { engine: Engine; accountId: number | undefined; headFailed: boolean },
): Promise<void> {
  await patchCanonicalPayload(db, payloadId, {
      verificationState: 'failed',
      verificationCheckedAt: checkedAt,
      verificationReason: reason.slice(0, 500),
    });
  if (scope.headFailed) wsPublisher.publish('auth.invalidated', { engine: scope.engine, account_id: scope.accountId ?? null });
}
