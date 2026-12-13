/** `/auth` retrieve: what the host holds versus the canonical head of its account. */
import { recordAuthCall } from './owner.js';
import { ProviderAccountsService } from '../../services/provider-accounts.js';
import { AccountSwitchService } from '../../services/account-switch.js';
import { createPooledAuthStoreService as createCanonicalAuthStoreService } from '../../services/pooled-auth-store.js';
import { type FastifyInstance } from 'fastify';
import { type Host } from '../../db/schema.js';
import { type RouteContext } from '../index.js';
import { ValidationError } from '../../http/errors.js';
import { compareRfc3339 } from '../../util/timestamp.js';
import { type Engine, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { createGrokAuthOwner } from '../../services/grok-auth-owner.js';
import { createKimiAuthOwner } from '../../services/kimi-auth-owner.js';
import { grokProjectionMetadata } from '../../services/grok-auth.js';
import { kimiProjectionMetadata } from '../../services/kimi-auth.js';
import { createRunnerValidationService } from '../../services/runner-validation.js';
import { createRunnerClient } from '../../services/runner-client.js';
import { assertReasonableLastRefresh, touchHostAuthFields, touchHostAuthState } from '../../services/canonical-auth-store.js';
import { readKimiUsage } from '../../services/kimi-usage.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { parseHostLoginRejection } from '../../services/host-login-rejection.js';
import { extractDigest, accountIdFrom } from './shared.js';
import { buildHostPayload } from './host-payload.js';
import { type RequestVersionProjector } from './request-versions.js';
import { readQuotaControls, readAuthQuotaSnapshots } from '../../services/auth-quota-view.js';

export async function handleRetrieve(
  app: FastifyInstance,
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  runnerValidation: ReturnType<typeof createRunnerValidationService>,
  projectVersions: RequestVersionProjector,
  authStore: ReturnType<typeof createCanonicalAuthStoreService>,
): Promise<Record<string, unknown>> {
  if (payload.rejected_canonical !== undefined) {
    // Settle the report first, so this very answer (and the lease picker
    // behind it) already treats a failed head as failed.
    const report = parseHostLoginRejection(payload.rejected_canonical, engine);
    const outcome = await authStore.recordHostLoginRejection({ ...report, engine, hostId: host.id, hostFqdn: host.fqdn });
    if (outcome.result === 'applied') {
      app.log.warn(
        { host_id: host.id, account_id: outcome.accountId, payload_id: outcome.payloadId },
        'host reported that the provider rejected the refresh of a canonical Claude login',
      );
      await new AccountSwitchService(ctx.db, ctx.keyring)
        .evaluate(engine)
        .catch((err) => app.log.warn({ err }, 'account policy evaluation failed'));
    } else {
      app.log.debug({ host_id: host.id, result: outcome.result, detail: outcome.detail }, 'rejected-canonical report not applied');
    }
    const { rejected_canonical: _report, ...rest } = payload;
    const answer = await handleRetrieve(app, ctx, host, rest, engine, runnerValidation, projectVersions, authStore);
    return { ...answer, rejected_canonical_result: outcome.result };
  }
  if (engine === ENGINE_GROK) {
    if (payload.metadata_only === true) {
      // Startup must reach account selection even when the old/default head
      // needs login. Doctor must never spend a rotating refresh credential.
      const row = await runnerValidation.resolveCanonicalPayload(engine, accountIdFrom(payload.account_id));
      const snapshot = row ? runnerValidation.validateCanonicalPayload(row) : null;
      const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, row?.accountId ?? accountIdFrom(payload.account_id));
      return {
        ...base,
        account_pool: true,
        metadata_only: true,
        status: snapshot ? 'available' : 'missing',
        verification_state: row?.verificationState ?? 'unknown',
        canonical_generation: row?.generation ?? null,
        canonical_last_refresh: snapshot?.last_refresh ?? null,
        ...(snapshot ? grokProjectionMetadata(snapshot.auth) : {}),
        // status/verification_state describe one head; a launch leases from the
        // pool, so status also needs to know whether any account is leasable.
        pool_verified_accounts: await new ProviderAccountsService(ctx.db, ctx.keyring).countLeasable(engine),
        usage: { supported: false },
      };
    }
    const refresh = payload.refresh_if_generation;
    if (refresh !== undefined && (!Number.isSafeInteger(refresh) || Number(refresh) < 0))
      throw new ValidationError('refresh_if_generation must be a non-negative integer', {
        param: 'refresh_if_generation',
      });
    const snapshot = await createGrokAuthOwner({
      db: ctx.db,
      keyring: ctx.keyring,
      runner: createRunnerClient({ env: ctx.env }),
    }).ensureFresh({
      accountId: accountIdFrom(payload.account_id),
      sourceHostId: host.id,
      sessionId: typeof payload.session_id === 'string' ? payload.session_id : undefined,
      refreshIfGeneration: refresh === undefined ? undefined : Number(refresh),
    });
    projectVersions.invalidate();
    const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, snapshot.row.accountId ?? undefined);
    await touchHostAuthState(ctx.db, host.id, snapshot.row.id, snapshot.digest, engine);
    await touchHostAuthFields(ctx.db, host.id, snapshot.last_refresh, snapshot.digest, engine);
    return {
      ...base,
      account_pool: true,
      account_id: snapshot.row.accountId,
      canonical_digest: snapshot.digest,
      canonical_last_refresh: snapshot.last_refresh,
      canonical_generation: snapshot.canonical_generation,
      ...grokProjectionMetadata(snapshot.auth),
      verification_state: 'verified',
      refresh_state: snapshot.refresh_state,
      status: extractDigest(payload, false) === snapshot.digest ? 'valid' : 'outdated',
      auth: snapshot.auth,
      usage: {
        supported: false,
        short_used_percent: null,
        short_resets_at: null,
        weekly_used_percent: null,
        weekly_resets_at: null,
      },
    };
  }
if (engine === ENGINE_KIMI) {
    if (payload.metadata_only === true) {
      // Startup must reach account selection even when the old/default head
      // needs login. Doctor must never spend a rotating refresh credential.
      const row = await runnerValidation.resolveCanonicalPayload(engine, accountIdFrom(payload.account_id));
      const snapshot = row ? runnerValidation.validateCanonicalPayload(row) : null;
      const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, row?.accountId ?? accountIdFrom(payload.account_id));
      return {
        ...base,
        account_pool: true,
        metadata_only: true,
        status: snapshot ? 'available' : 'missing',
        verification_state: row?.verificationState ?? 'unknown',
        canonical_generation: row?.generation ?? null,
        canonical_last_refresh: snapshot?.last_refresh ?? null,
        ...(snapshot ? kimiProjectionMetadata(snapshot.auth) : {}),
        // status/verification_state describe one head; a launch leases from the
        // pool, so status also needs to know whether any account is leasable.
        pool_verified_accounts: await new ProviderAccountsService(ctx.db, ctx.keyring).countLeasable(engine),
        usage: row?.accountId ? await readKimiUsage(ctx.db, row.accountId) : { supported: false },
      };
    }
    const refresh = payload.refresh_if_generation;
    if (refresh !== undefined && (!Number.isSafeInteger(refresh) || Number(refresh) < 0))
      throw new ValidationError('refresh_if_generation must be a non-negative integer', {
        param: 'refresh_if_generation',
      });
    const snapshot = await createKimiAuthOwner({
      db: ctx.db,
      keyring: ctx.keyring,
      runner: createRunnerClient({ env: ctx.env }),
    }).ensureFresh({
      accountId: accountIdFrom(payload.account_id),
      sourceHostId: host.id,
      sessionId: typeof payload.session_id === 'string' ? payload.session_id : undefined,
      refreshIfGeneration: refresh === undefined ? undefined : Number(refresh),
    });
    projectVersions.invalidate();
    const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, snapshot.row.accountId ?? undefined);
    await touchHostAuthState(ctx.db, host.id, snapshot.row.id, snapshot.digest, engine);
    await touchHostAuthFields(ctx.db, host.id, snapshot.last_refresh, snapshot.digest, engine);
    return {
      ...base,
      account_pool: true,
      account_id: snapshot.row.accountId,
      canonical_digest: snapshot.digest,
      canonical_last_refresh: snapshot.last_refresh,
      canonical_generation: snapshot.canonical_generation,
      access_token_digest: snapshot.access_token_digest, expires_at: snapshot.expires_at,
      verification_state: 'verified',
      refresh_state: snapshot.refresh_state,
      status: extractDigest(payload, false) === snapshot.digest ? 'valid' : 'outdated',
      auth: snapshot.auth,
      usage: await readKimiUsage(ctx.db, snapshot.row.accountId!),
    };
  }
  const providedDigest = extractDigest(payload, false);
  const incomingLast =
    typeof payload.last_refresh === 'string' && payload.last_refresh.trim() !== ''
      ? payload.last_refresh.trim()
      : null;
  if (incomingLast) assertReasonableLastRefresh(incomingLast, 'last_refresh');

  const accountId = accountIdFrom(payload.account_id);
  const canonicalRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
  const validated = runnerValidation.validateCanonicalPayload(canonicalRow);
  const canonicalDigest = validated?.digest ?? null;
  const canonicalLast = validated?.last_refresh ?? null;
  const canonicalAuth = canonicalRow ? runnerValidation.canonicalAuthFromPayload(canonicalRow) : null;

  // Bump api_calls. Atomic SQL increment — avoids lost updates from concurrent
  // requests reading the same stale `host.apiCalls` snapshot.
  const apiCalls = await recordAuthCall(ctx.db, host);

  const versions = await projectVersions(engine);
  const quota = await readQuotaControls(
    ctx,
    host.vip === 1,
    engine,
    accountId ?? canonicalRow?.accountId ?? undefined,
  );
  const baseResponse: Record<string, unknown> = {
    account_pool: true,
    account_id: accountId ?? canonicalRow?.accountId ?? undefined,
    canonical_last_refresh: canonicalLast,
    canonical_digest: canonicalDigest,
    canonical_generation: canonicalRow?.generation ?? undefined,
    host: buildHostPayload(host, await readFleetEngineState(ctx.db)),
    api_calls: apiCalls,
    versions,
    ...quota,
    cdx_silent: versions.cdx_silent,
    engine,
  };
  Object.assign(baseResponse, await readAuthQuotaSnapshots(
    ctx, host, engine, accountId ?? canonicalRow?.accountId ?? undefined, quota.quota_unlimited,
  ));

  if (!canonicalRow || !canonicalDigest) {
    return {
      ...baseResponse,
      status: 'missing',
      action: 'store',
    };
  }
  if (!canonicalAuth) {
    baseResponse.verification_state = canonicalRow.verificationState === 'failed' ? 'failed' : 'unknown';
    if (canonicalRow.verificationReason) {
      baseResponse.verification_reason = canonicalRow.verificationReason;
    }
    return { ...baseResponse, status: 'outdated' };
  }

  // Launch-gate state: host startup must not wait on the runner. The background
  // auth-verification worker keeps canonical payloads fresh; retrieve serves the
  // latest stored verdict and only refuses on a known provider-side failure.
  let servedAuth = canonicalAuth!;
  let servedDigest = canonicalDigest;
  let servedLast = canonicalLast!;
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
      auth: canonicalAuth!,
      digest: canonicalDigest,
      lastRefresh: canonicalLast!,
      ttlSeconds,
    });
    baseResponse.verification_state = verdict.state;
    if (verdict.reason) baseResponse.verification_reason = verdict.reason;
    if (verdict.state !== 'verified') {
      // Pending, unknown, and failed rows are quarantine. Surface their
      // verdict for diagnostics, but never distribute their credential bytes.
      return { ...baseResponse, status: 'outdated' };
    }
    servedAuth = verdict.auth;
    servedDigest = verdict.digest;
    servedLast = verdict.lastRefresh;
    // Keep the advertised canonical metadata consistent with a refreshed blob.
    baseResponse.canonical_digest = servedDigest;
    baseResponse.canonical_last_refresh = servedLast;
  }

  const matchesCanonical = providedDigest && servedDigest && providedDigest === servedDigest;

  if (matchesCanonical) {
    await touchHostAuthState(ctx.db, host.id, canonicalRow.id, servedDigest, engine);
    await touchHostAuthFields(ctx.db, host.id, servedLast, servedDigest, engine);
    return { ...baseResponse, status: 'valid' };
  }
  // The presented login is one the server already holds for another account:
  // the scope was moved and its credentials file was not (a switch whose write
  // never happened). There is nothing to upload, and refresh times of two
  // different accounts say nothing about each other, so the bound account's
  // head is served whatever the local timestamp is.
  const boundAccountId = accountId ?? canonicalRow.accountId ?? undefined;
  const presentedAccountId =
    providedDigest && boundAccountId !== undefined
      ? await new ProviderAccountsService(ctx.db, ctx.keyring).accountOfDigest(engine, providedDigest)
      : undefined;
  if (presentedAccountId !== undefined && presentedAccountId !== boundAccountId) {
    return { ...baseResponse, status: 'outdated', auth: servedAuth, presented_account_id: presentedAccountId };
  }
  if (compareOptionalAuthStamps(incomingLast, servedLast) >= 0) {
    // No canonical blob was served: this host explicitly reported a distinct
    // same/newer local generation that still needs to pass the store gate.
    // Preserve that presented state for admin drift reporting instead of
    // falsely marking the host synchronized before the upload succeeds.
    if (providedDigest && incomingLast) {
      await touchHostAuthFields(ctx.db, host.id, incomingLast, providedDigest, engine);
    }
    return { ...baseResponse, status: 'upload_required', action: 'store' };
  }
  // Otherwise, host is outdated — serve the (verified) canonical auth.
  await touchHostAuthState(ctx.db, host.id, canonicalRow.id, servedDigest, engine);
  await touchHostAuthFields(ctx.db, host.id, servedLast, servedDigest, engine);
  return {
    ...baseResponse,
    status: 'outdated',
    auth: servedAuth,
  };
}

export async function buildRetrieveBaseResponse(
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  projectVersions: RequestVersionProjector,
  accountId = accountIdFrom(payload.account_id),
): Promise<Record<string, unknown>> {
  // Atomic SQL increment — avoids lost updates from concurrent requests
  // reading the same stale `host.apiCalls` snapshot.
  const apiCalls = await recordAuthCall(ctx.db, host);

  const versions = await projectVersions(engine);
  const quota = await readQuotaControls(ctx, host.vip === 1, engine, accountId);
  const baseResponse: Record<string, unknown> = {
    host: buildHostPayload(host, await readFleetEngineState(ctx.db)),
    api_calls: apiCalls,
    versions,
    ...quota,
    cdx_silent: versions.cdx_silent,
    engine,
  };
  Object.assign(baseResponse, await readAuthQuotaSnapshots(
    ctx, host, engine, accountId, quota.quota_unlimited,
  ));
  return baseResponse;
}

export function compareOptionalAuthStamps(a: string | null, b: string | null): number {
  if (!a) return b ? -1 : 0;
  if (!b) return 1;
  return compareRfc3339(a, b) ?? -1;
}
