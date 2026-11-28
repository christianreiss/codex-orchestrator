import { ApiError } from '../http/errors.js';
import type { Database } from '../db/client.js';
import { isEngine, type Engine } from '../util/engine.js';
import { assertFleetEngineEnabledForAdmin } from './engine-switch.js';
import { isApiSource, type ApiFallback, type ApiSource } from './api-surfaces.js';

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

/** Omitted or null is no fallback; only `emulated` exists. */
export function parseKeyFallback(value: unknown): ApiFallback {
  if (value === undefined || value === null) return null;
  if (value !== 'emulated') {
    throw new ApiError('fallback must be emulated or null', {
      status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'fallback',
    });
  }
  return value;
}

/**
 * The route a key ends up with. Valid pairs: (null, null), (emulated, null),
 * (upstream, null), (upstream, emulated). An explicit fallback beside any
 * source but `upstream` is `400 invalid_request` (`param: fallback`); an
 * omitted one (`undefined`) keeps the current fallback while it stays valid
 * for the resulting source and is cleared otherwise.
 */
export function mergeKeyRoute(
  current: { source: string | null; fallback: string | null },
  changes: { source?: ApiSource | null; fallback?: ApiFallback },
): { source: string | null; fallback: ApiFallback } {
  const source = changes.source !== undefined ? changes.source : current.source;
  if (changes.fallback !== undefined) {
    if (changes.fallback !== null && source !== 'upstream') {
      throw new ApiError('fallback requires source "upstream"', {
        status: 400, code: 'invalid_request', type: 'invalid_request_error', param: 'fallback',
      });
    }
    return { source, fallback: changes.fallback };
  }
  return { source, fallback: source === 'upstream' && current.fallback === 'emulated' ? 'emulated' : null };
}
