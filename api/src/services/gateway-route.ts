/**
 * Where a gateway request goes: its primary source and the fallback source
 * that may answer when the primary provably did nothing.
 *
 * One rule, resolved once per authenticated request:
 *  - The key's `source` is NULL: primary and fallback both come from the
 *    surface defaults (`api_surface_source_<surface>`,
 *    `api_surface_fallback_<surface>`); the key's own `fallback` is ignored.
 *  - The key's `source` is set: it is the primary and the key's own `fallback`
 *    (NULL = none) applies; the surface fallback is ignored.
 *  - The provider key pin (`provider_key_id`, `api_surface_provider_key_<surface>`)
 *    travels with the source: a key that pins its source uses its own pin, a
 *    key that does not takes the surface's. It applies only to an `upstream`
 *    primary and only reorders the provider's keys (that key first).
 *  - A fallback equal to the primary is none. Only `upstream` → `emulated`
 *    exists, so in practice a fallback needs an `upstream` primary.
 *
 * An unknown stored fallback is none (a fallback only ever adds an answer); an
 * unknown stored key `source` stays `503 backend_unavailable` as before.
 */
import type { FastifyRequest } from 'fastify';
import { ApiError } from '../http/errors.js';
import {
  isApiSource,
  storedFallback,
  type ApiFallback,
  type ApiSource,
  type ApiSurfaceId,
  type SurfaceRouting,
} from './api-surfaces.js';
import type { UpstreamNotSentReason } from './gateway-upstream/not-sent.js';

export { fallbackReason } from './gateway-upstream/not-sent.js';

/** The routing pins of the request's gateway key, whichever surface authenticated it. */
export interface GatewayKeyPins {
  id: number;
  backendEngine: string | null;
  source: string | null;
  fallback: string | null;
  providerKeyId: number | null;
}

export interface GatewayRoute {
  primary: ApiSource;
  fallback: ApiFallback;
  /** True when the key pins its source (the surface default source does not apply). */
  pinned: boolean;
  /** The provider key an `upstream` primary tries first; null: the normal failover order. */
  providerKeyId: number | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    gatewayRoute?: GatewayRoute;
    /** Set when the upstream source did nothing and the emulated fallback answers. */
    gatewayFallback?: { from: 'upstream'; reason: UpstreamNotSentReason };
  }
}

/**
 * The single reader of the authenticated key on a gateway request: the
 * OpenAI-wire resolvers set `req.openaiKey`, the Anthropic one
 * `req.claudeApiKey`. Null without an authenticated key.
 */
export function gatewayKeyPins(req: FastifyRequest): GatewayKeyPins | null {
  const key = req.openaiKey ?? req.claudeApiKey;
  if (!key) return null;
  return {
    id: key.id,
    backendEngine: key.backendEngine ?? null,
    source: key.source ?? null,
    fallback: key.fallback ?? null,
    providerKeyId: validPin(key.providerKeyId),
  };
}

function validPin(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** The resolution rule on plain values; `surface` is read only when the key does not pin its source. */
export async function routeFrom(
  key: Pick<GatewayKeyPins, 'source' | 'fallback'> & { providerKeyId?: number | null } | null,
  surface: { source(): Promise<ApiSource>; fallback(): Promise<ApiFallback>; providerKey?(): Promise<number | null> },
): Promise<GatewayRoute> {
  const pinned = key?.source ?? null;
  if (pinned != null && !isApiSource(pinned)) {
    throw new ApiError('API key has an invalid source assignment', {
      status: 503, code: 'backend_unavailable', type: 'api_error',
    });
  }
  if (pinned != null) {
    const fallback = storedFallback(key?.fallback);
    const providerKeyId = pinned === 'upstream' ? validPin(key?.providerKeyId) : null;
    return { primary: pinned, fallback: fallback === pinned ? null : fallback, pinned: true, providerKeyId };
  }
  const primary = await surface.source();
  // Only an upstream primary can fall back or use a pin; the emulated default never reads the flags.
  const fallback = primary === 'upstream' ? await surface.fallback() : null;
  const providerKeyId = primary === 'upstream' && surface.providerKey ? validPin(await surface.providerKey()) : null;
  return { primary, fallback: fallback === primary ? null : fallback, pinned: false, providerKeyId };
}

/**
 * Resolve the request's route exactly once after authentication. An
 * unauthenticated request (an unknown path without a key) gets the surface
 * defaults.
 */
export async function resolveRequestRoute(
  req: FastifyRequest, routing: SurfaceRouting, surface: ApiSurfaceId,
): Promise<GatewayRoute> {
  if (req.gatewayRoute) return req.gatewayRoute;
  const route = await routeFrom(gatewayKeyPins(req), {
    source: async () => (routing.sourceFor ? routing.sourceFor(surface) : 'emulated'),
    fallback: async () => (routing.fallbackFor ? routing.fallbackFor(surface) : null),
    providerKey: async () => (routing.providerKeyFor ? routing.providerKeyFor(surface) : null),
  });
  req.gatewayRoute = route;
  return route;
}
