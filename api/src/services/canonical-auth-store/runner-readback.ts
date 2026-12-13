import type { Engine } from '../../util/engine.js';
import { ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import type { RunnerClient } from '../runner-client.js';
import type { NormalizedAuthEntry, RunnerValidationService } from '../runner-validation.js';
import { inspectCredential } from '../auth-generation.js';
import { isObjectRecord } from './credential-rules.js';
import { assertReasonableLastRefresh, compareCanonicalStamps, normalizeLastRefresh } from './stamps.js';

/** What a runner probe wrote back into its credential file, made canonical or refused. */
export function prepareRunnerUpdatedAuth(
  updatedAuth: unknown,
  sourceAuth: Record<string, unknown>,
  uploadLastRefresh: string,
  engine: Engine,
  runnerValidation: RunnerValidationService,
):
  | {
      ok: true;
      canonical: Record<string, unknown>;
      encoded: string;
      digest: string;
      entries: NormalizedAuthEntry[];
    }
  | { ok: false; reason?: string } {
  if (!updatedAuth || typeof updatedAuth !== 'object' || Array.isArray(updatedAuth)) return { ok: false };
  const returned = { ...(updatedAuth as Record<string, unknown>) };
  const sourceIdentity = inspectCredential(sourceAuth, engine);
  const updatedIdentity = inspectCredential(returned, engine);
  if (!sourceIdentity) return { ok: false, reason: 'updated_auth_source_credential_uninspectable' };
  if (!updatedIdentity) return { ok: false, reason: 'updated_auth_no_inspectable_credential' };
  if (updatedIdentity.kind !== sourceIdentity.kind) {
    return { ok: false, reason: 'updated_auth_credential_kind_changed' };
  }
  if (sourceIdentity.refresh && !updatedIdentity.refresh) {
    return { ok: false, reason: 'updated_auth_refresh_token_lost' };
  }
  const updated = projectNativeOauthBearer(returned, updatedIdentity, engine);
  // Codex and Claude own their native credential files and may rewrite them
  // without our wrapper-only generation field. The runner just observed that
  // rewrite during this verified probe, so inherit the upload generation
  // instead of discarding the refreshed token.
  const rawUpdatedLast = typeof updated.last_refresh === 'string' ? updated.last_refresh.trim() : '';
  const updatedLast = rawUpdatedLast || uploadLastRefresh;
  try {
    assertReasonableLastRefresh(updatedLast, 'updated_auth.last_refresh');
  } catch {
    return { ok: false, reason: 'updated_auth_invalid_last_refresh' };
  }
  updated.last_refresh = normalizeLastRefresh(updatedLast);
  if (compareCanonicalStamps(updatedLast, uploadLastRefresh) < 0) {
    return { ok: false, reason: 'updated_auth_older_than_upload' };
  }
  const withFallback = runnerValidation.ensureAuthsFallback(updated, engine);
  const entries = runnerValidation.normalizeAuthEntries(withFallback, engine);
  if (!runnerValidation.hasUsableEngineCredential(withFallback, engine)) {
    return { ok: false, reason: 'updated_auth_no_usable_tokens' };
  }
  const canonical = runnerValidation.canonicalizeAuthPayload(
    withFallback,
    entries,
    normalizeLastRefresh(updatedLast),
    engine,
  );
  const encoded = JSON.stringify(canonical);
  return {
    ok: true,
    canonical,
    encoded,
    digest: runnerValidation.calculateDigest(encoded),
    entries,
  };
}

function projectNativeOauthBearer(
  auth: Record<string, unknown>,
  identity: NonNullable<ReturnType<typeof inspectCredential>>,
  engine: Engine,
): Record<string, unknown> {
  if (identity.kind === 'api_key') return auth;
  const target = engine === ENGINE_CLAUDE ? 'api.anthropic.com' : engine === ENGINE_GROK ? 'cli-chat-proxy.grok.com' : engine === ENGINE_KIMI ? 'api.kimi.com' : 'api.openai.com';
  const rawAuths = isObjectRecord(auth.auths) ? auth.auths : {};
  const rawNativeEntry = isObjectRecord(rawAuths[target]) ? rawAuths[target] : {};
  return {
    ...auth,
    auths: {
      ...rawAuths,
      [target]: {
        ...rawNativeEntry,
        token: identity.access,
        token_type:
          typeof rawNativeEntry.token_type === 'string' && rawNativeEntry.token_type.trim()
            ? rawNativeEntry.token_type
            : 'bearer',
      },
    },
  };
}

export function runnerReadbackFailure(verdict: Awaited<ReturnType<RunnerClient['verify']>>): string | null {
  if (verdict.auth_readback === 'error') {
    return typeof verdict.auth_readback_error === 'string' && verdict.auth_readback_error.trim()
      ? verdict.auth_readback_error.trim()
      : 'post-probe credential file unreadable';
  }
  if (verdict.auth_readback === 'updated' && verdict.updated_auth === undefined) {
    return 'runner reported changed credentials without replacement bytes';
  }
  return null;
}
