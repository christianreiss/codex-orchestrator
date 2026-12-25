import { ApiError, ConflictError } from '../http/errors.js';
import type { Database } from '../db/client.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { PROVIDERS, type ProviderId } from './gateway-upstream/providers.js';
import { isCreditProvider } from './provider-credit/pricing.js';
import { isEngine, type Engine } from '../util/engine.js';
import { assertFleetEngineEnabledForAdmin } from './engine-switch.js';
import { isApiFallback, isApiSource, storedFallback, type ApiFallback, type ApiSource } from './api-surfaces.js';

/** Omission preserves endpoint routing for existing API clients. */
export async function parseKeyBackend(db: Database, value: unknown): Promise<Engine | null> {
  if (value === undefined) return null;
  if (!isEngine(value)) {
    throw new ApiError('backend_engine must be codex, claude, grok, or kimi', {
      status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'backend_engine',
    });
  }
  await assertFleetEngineEnabledForAdmin(db, value);
  return value;
}

/** Omitted or null follows the surface's default source; otherwise a pin. */
export function parseKeySource(value: unknown): ApiSource | null {
  if (value === undefined || value === null) return null;
  if (!isApiSource(value)) {
    throw new ApiError('source must be emulated, upstream or null', {
      status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'source',
    });
  }
  return value;
}

/** Omitted or null is no fallback. */
export function parseKeyFallback(value: unknown): ApiFallback {
  if (value === undefined || value === null) return null;
  if (!isApiFallback(value)) {
    throw new ApiError('fallback must be emulated, credit_drain or null', {
      status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'fallback',
    });
  }
  return value;
}

/** Omitted is `undefined`; null is no pin; otherwise a positive integer provider key id. */
export function parseProviderKeyPin(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new ApiError('provider_key_id must be a provider key id or null', {
      status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'provider_key_id',
    });
  }
  return value;
}

/**
 * A new pin must name a key of the API's own provider that could answer now:
 * active and not rejected. A key of another provider or an unknown id is
 * `400 invalid_request` (`param: provider_key_id`); a paused or rejected one
 * `409 provider_key_not_usable`. A pin that later stops being usable is kept
 * and skipped at request time.
 */
export async function assertPinnableProviderKey(db: Database, provider: ProviderId, id: number): Promise<void> {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const row = owner.state.snapshot().table('providerApiKeys').get(id);
  if (!row || row.provider !== provider) {
    throw new ApiError(`provider_key_id must name a stored ${provider} provider key`, {
      status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'provider_key_id',
    });
  }
  if (row.state !== 'active' || row.verificationState === 'invalid') {
    throw new ConflictError('Only an active provider key that is not rejected can be pinned', 'provider_key_not_usable');
  }
}

/**
 * `credit_drain` spends the monthly credit of the provider's keys, so it needs
 * a provider with a price table (`400 credit_not_supported`) and at least one
 * usable key that carries a credit (`409 provider_key_no_credit`). Checked when
 * the mode is chosen; if the credit is removed later, the subscription answers.
 */
export function assertCreditDrainable(db: Database, provider: ProviderId): void {
  const { label } = PROVIDERS[provider];
  if (!isCreditProvider(provider)) {
    throw new ApiError(`fallback "credit_drain" needs monthly API credit, which can be tracked for OpenAI and Anthropic keys only, not for ${label}`, {
      status: 400, code: 'credit_not_supported', type: 'invalid_request_error', param: 'fallback',
    });
  }
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const drainable = owner.state.snapshot().table('providerApiKeys').all().some((row) =>
    row.provider === provider && row.state === 'active' && row.verificationState !== 'invalid' && (row.creditCents ?? 0) > 0);
  if (!drainable) {
    throw new ConflictError(`Enter the monthly API credit of at least one active ${label} key first`, 'provider_key_no_credit');
  }
}

/**
 * The route a key ends up with. Valid pairs: (null, null), (emulated, null),
 * (upstream, null), (upstream, emulated), (upstream, credit_drain). An explicit fallback beside any
 * source but `upstream` is `400 invalid_request` (`param: fallback`); an
 * omitted one (`undefined`) keeps the current fallback while it stays valid
 * for the resulting source and is cleared otherwise. `providerKeyId` follows
 * the same rule (`param: provider_key_id`).
 */
export function mergeKeyRoute(
  current: { source: string | null; fallback: string | null; providerKeyId?: number | null },
  changes: { source?: ApiSource | null; fallback?: ApiFallback; providerKeyId?: number | null },
): { source: string | null; fallback: ApiFallback; providerKeyId: number | null } {
  const source = changes.source !== undefined ? changes.source : current.source;
  // The provider key pin follows the same rule as the fallback: it needs `upstream`.
  let providerKeyId: number | null;
  if (changes.providerKeyId !== undefined) {
    if (changes.providerKeyId !== null && source !== 'upstream') {
      throw new ApiError('provider_key_id requires source "upstream"', {
        status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'provider_key_id',
      });
    }
    providerKeyId = changes.providerKeyId;
  } else {
    providerKeyId = source === 'upstream' ? current.providerKeyId ?? null : null;
  }
  if (changes.fallback !== undefined) {
    if (changes.fallback !== null && source !== 'upstream') {
      throw new ApiError('fallback requires source "upstream"', {
        status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'fallback',
      });
    }
    return { source, fallback: changes.fallback, providerKeyId };
  }
  return { source, fallback: source === 'upstream' ? storedFallback(current.fallback) : null, providerKeyId };
}

/**
 * How many gateway keys pin each provider key. Only a key that pins its own
 * `upstream` source counts: anywhere else the stored pin does not apply.
 */
export async function gatewayKeyPinCounts(db: Database): Promise<Map<number, number>> {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const rows = owner.state.snapshot().table('openaiApiKeys').all();
  const counts = new Map<number, number>();
  for (const row of rows) {
    if (row.source !== 'upstream' || row.providerKeyId == null) continue;
    counts.set(row.providerKeyId, (counts.get(row.providerKeyId) ?? 0) + 1);
  }
  return counts;
}
