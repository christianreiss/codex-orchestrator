/**
 * The `upstream` source of the gateway surfaces: forward a request 1:1 to the
 * surface's fixed provider with a stored provider API key.
 *
 * `forward()` runs as a preHandler, after the kill switch and the gateway-key
 * check, and owns the reply from the moment it commits an upstream answer
 * (`reply.hijack()`); until then it throws ordinary `ApiError`s that the
 * envelope renders in the surface's wire shape.
 *
 *  1. The provider's fleet engine master switch must be on (503 `api_disabled`,
 *     reason `provider_engine_disabled`). An owner response proof re-checks it,
 *     the surface kill switch and the surface default source on every chunk,
 *     so flipping any of them cuts an open stream.
 *  2. Candidates are the provider's `active`, not-`invalid` keys in request
 *     order (`requestOrder` in `failover.ts`): the route's pinned key, then the
 *     provider's preferred key unless its credit is used up, then keys with monthly credit left,
 *     soonest reset first; then keys without a credit, rotated to start at the
 *     provider's current key (sticky round robin); then keys whose credit is
 *     used up; cooling keys last (503 `upstream_unconfigured` when none). A
 *     key without a credit whose answer is committed becomes the current key.
 *  3. Failover only before the first byte reaches the client, see
 *     `failover.ts`. A buffered body is replayed; a streamed upload gets one
 *     attempt. A header timeout is 504 `upstream_timeout`; a connection lost
 *     after the request may have been sent is 502 `upstream_connection_lost`
 *     (never retried on another key); when every key fails to connect, 502
 *     `upstream_unreachable`.
 *  4. The committed answer streams through unchanged (status, allowed headers,
 *     body bytes; no decompression, no redirects followed). An upstream error
 *     after the headers were sent destroys the client socket. For a key with
 *     a monthly credit a pass-through tap (`meter.ts`) reads the usage from a
 *     side copy and adds its estimated price to the key's cycle.
 *  5. Every exit before a provider acted on the request throws an
 *     `UpstreamNotSentError` (`not-sent.ts`) with the status, code and envelope
 *     it always had. A route with a fallback source forwards `exhaustible`:
 *     then a candidate list that is entirely cooling is not tried, and the
 *     last key's 401/403/429 is recorded as usual but thrown as not-sent
 *     instead of being passed through, so the fallback can answer. The owner
 *     response proof is registered only when an answer is committed, so a
 *     request that falls back never carries it.
 *
 *  6. A `credit_drain` route forwards `creditOnly`: the candidates are only the
 *     keys with monthly credit left, whatever the pin or the preferred key
 *     says. Without one, or once the provider refused all of them for a
 *     used-up credit, no other key is tried: `credit_used_up` (402).
 *
 *  7. Iris Chat forwards through a `door` of its own (`services/chat/credit.ts`):
 *     the public surface's switch, default source and pins say nothing about it.
 *
 * Nothing records request or answer bodies; key telemetry is `last_used_at`,
 * the `last_error_*` columns and, for keys with a credit, the cycle's spend.
 */
import { pipeline } from 'node:stream/promises';
import type { Readable, Transform } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { request, type Dispatcher } from 'undici';
import { addOwnerResponseProof } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { Database } from '../../db/client.js';
import type { Env } from '../../env.js';
import { ApiError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { ENGINE_LABELS } from '../../util/engine.js';
import { API_SURFACES, storedProviderKey, storedSource, surfaceDisabled, type ApiSurfaceId } from '../api-surfaces.js';
import { ENGINE_DISABLED_FLAGS, readFleetEngineState } from '../engine-switch.js';
import { isTruthyFlagValue } from '../settings.js';
import { ProviderApiKeyService, type ProviderKeyCandidate, type ProviderKeyMeta } from '../provider-api-keys.js';
import { isConnectFailure } from './base-url.js';
import { isReplayable, readUpstreamBody, UploadTooLargeError } from './body.js';
import { createUpstreamAgent, upstreamConfigFromEnv, type UpstreamConfig } from './client.js';
import {
  KeyCooldowns,
  UNAUTHORIZED_COOLDOWN_S,
  CREDIT_EXHAUSTED_COOLDOWN_S,
  classifyStatus,
  mayBeCreditRefusal,
  orderCandidates,
  retryAfterSeconds,
  type StatusClass,
} from './failover.js';
import { clientResponseHeaders, upstreamRequestHeaders } from './headers.js';
import { PROVIDERS, type ProviderId } from './providers.js';
import { reasonForStatus, recordProviderKeyError, recordProviderKeySpend, recordProviderKeyUse } from './telemetry.js';
import { meterTap, peekErrorBody } from './meter.js';
import { isCreditProvider } from '../provider-credit/pricing.js';
import { isCreditExhaustedBody } from '../provider-credit/state.js';
import { isMeteredPath } from '../provider-credit/usage.js';
import { reasonForError, verifyProviderKey } from './verify.js';
import { UpstreamNotSentError } from './not-sent.js';
import { gatewayKeyPins } from '../gateway-route.js';

type Log = { warn?: (obj: unknown, msg: string) => void };

export interface ForwardOptions {
  /**
   * The route has a fallback source: never try a candidate list that is all
   * cooling, and throw the last key's 401/403/429 as `upstream_refused`
   * instead of passing it through.
   */
  exhaustible?: boolean;
  /**
   * Spend monthly credit only: keys without a credit, or with a used-up one,
   * are no candidates, with or without a fallback that can answer instead.
   */
  creditOnly?: boolean;
  /**
   * The request came through another door than the public surface: the path it
   * stands under, and what must hold while the answer streams (throws when it
   * does not). The surface's switch, source and pins do not apply then; the
   * provider's engine switch does.
   */
  door?: { basePath: string; holds(snapshot: OwnerStateSnapshot): void };
}

/** What the monthly credit of a provider's usable keys can do right now. */
export interface CreditState {
  /** `none`: no usable key has a monthly credit. `paused`: credit is left, but its keys are cooling down. */
  state: 'none' | 'ready' | 'paused' | 'used_up';
  /** The next reset of a used-up credit. */
  renewsAt: string | null;
}

/** 402, not 429: SDKs retry a 429 by themselves, and no retry helps before the credit renews. */
function creditUsedUp(provider: { label: string }, surface: { label: string; wire: string }, keys: readonly ProviderKeyCandidate[]): UpstreamNotSentError {
  const resets = keys.flatMap((key) => (key.credit ? [key.credit.resetAt] : []));
  const resetsAt = resets.length > 0 ? new Date(Math.min(...resets)).toISOString() : null;
  return new UpstreamNotSentError(
    'credit_used_up',
    `The monthly ${provider.label} API credit of the ${surface.label} API is used up${resetsAt ? `; it renews at ${resetsAt}` : ''}.`,
    {
      status: 402,
      code: 'credit_used_up',
      type: surface.wire === 'anthropic' ? 'billing_error' : 'insufficient_quota',
    },
  );
}

export interface GatewayUpstream {
  /** Forward one authenticated request; resolves once the reply is finished. */
  forward(req: FastifyRequest, reply: FastifyReply, surface: ApiSurfaceId, signal: AbortSignal, options?: ForwardOptions): Promise<void>;
  /** Admin verification of one stored key (same guarded agent as the forward). */
  verify(id: number): Promise<ProviderKeyMeta | null>;
  /** Whether a `creditOnly` forward would find a key now. */
  creditState(provider: ProviderId): Promise<CreditState>;
  readonly keys: ProviderApiKeyService;
  readonly config: UpstreamConfig;
  close(): Promise<void>;
}

export interface GatewayUpstreamOptions {
  log?: Log;
  config?: UpstreamConfig;
  /**
   * Test seam: a dispatcher in place of the guarded agent. Its connection
   * errors are not marked by the guarded connector, so they never fail over.
   */
  dispatcher?: Dispatcher;
}

/**
 * The path below the surface prefix plus the raw query, forwarded verbatim.
 * Refused with 400, because a proxy behind a custom base URL may normalise
 * them into a path outside the base: dot segments, and a segment whose
 * percent-decoding contains a separator (`%2f`, `%5c`) or does not decode.
 */
export function upstreamPath(rawUrl: string, basePath: string): string {
  if (!rawUrl.startsWith(`${basePath}/`) && !rawUrl.startsWith(`${basePath}?`) && rawUrl !== basePath)
    throw new ApiError('Route not found', { status: 404, code: 'not_found', type: 'not_found_error' });
  const rest = rawUrl.slice(basePath.length);
  const query = rest.indexOf('?');
  const path = query === -1 ? rest : rest.slice(0, query);
  const unsafe = path.includes('\\') || path.split('/').some((segment) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
  });
  if (unsafe)
    throw new ApiError('Request path must not contain dot segments or encoded separators', {
      status: 400,
      code: 'invalid_request',
      type: 'invalid_request_error',
    });
  return rest;
}

function isHeadersTimeout(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'UND_ERR_HEADERS_TIMEOUT';
}

function isUploadTooLarge(err: unknown): boolean {
  return err instanceof UploadTooLargeError || (err as { cause?: unknown } | null)?.cause instanceof UploadTooLargeError;
}

export function createGatewayUpstream(
  ctx: { db: Database; keyring: Keyring; env?: Partial<Env> },
  options: GatewayUpstreamOptions = {},
): GatewayUpstream {
  const config = options.config ?? upstreamConfigFromEnv(ctx.env);
  let agent: Dispatcher | null = options.dispatcher ?? null;
  const dispatcher = () => (agent ??= createUpstreamAgent(config));
  const keys = new ProviderApiKeyService({ db: ctx.db, keyring: ctx.keyring, policy: config.policy });
  const cooldowns = new KeyCooldowns();
  const reverifying = new Set<number>();

  /** Background re-check after a 401; only it may mark the key invalid. */
  function reverify(candidate: ProviderKeyCandidate): void {
    if (reverifying.has(candidate.id)) return;
    reverifying.add(candidate.id);
    void (async () => {
      try {
        const result = await verifyProviderKey(dispatcher(), candidate.provider, candidate.baseUrl, candidate.key);
        await keys.recordVerification(candidate, result, { background: true });
      } catch (err) {
        options.log?.warn?.({ provider_key_id: candidate.id, error: (err as Error)?.name ?? 'Error' }, 'provider key re-verification failed');
      } finally {
        reverifying.delete(candidate.id);
      }
    })();
  }

  /**
   * A key the provider refused for a used-up credit answered a billable
   * request that started after the refusal: the credit works again. Recorded
   * in the background (new cycle, learned reset day); never delays the answer.
   */
  function noteRenewal(id: number): void {
    void keys.recordCreditRenewal(id, { source: 'traffic' }).catch((err) => {
      options.log?.warn?.({ provider_key_id: id, error: (err as Error)?.name ?? 'Error' }, 'provider key credit renewal failed');
    });
  }

  /** Move the provider's current key in the background; never delays or fails the answer. */
  function stick(id: number, expected: number | null): void {
    void keys.setCurrent(id, { reason: 'failover', expected }).catch((err) => {
      options.log?.warn?.({ provider_key_id: id, error: (err as Error)?.name ?? 'Error' }, 'provider key current switch failed');
    });
  }

  /** Side effects of a key-specific answer, whether it fails over or is the last word. */
  function noteKeyFailure(candidate: ProviderKeyCandidate, cls: Exclude<StatusClass, 'commit'>, response: Dispatcher.ResponseData): void {
    if (cls === 'credit_exhausted') {
      recordProviderKeyError(ctx.db, candidate.id, 'credit_exhausted', response.statusCode);
      cooldowns.set(candidate.id, CREDIT_EXHAUSTED_COOLDOWN_S);
      recordProviderKeySpend(ctx.db, candidate.id, { micros: 0, exhausted: true });
      return;
    }
    recordProviderKeyError(ctx.db, candidate.id, reasonForStatus(response.statusCode), response.statusCode);
    if (cls === 'rate_limited') cooldowns.set(candidate.id, retryAfterSeconds(response.headers));
    if (cls === 'unauthorized') {
      cooldowns.set(candidate.id, UNAUTHORIZED_COOLDOWN_S);
      reverify(candidate);
    }
  }

  async function commit(
    req: FastifyRequest,
    reply: FastifyReply,
    response: Pick<Dispatcher.ResponseData, 'statusCode' | 'headers'> & { body: Readable },
    tap: Transform | null = null,
  ): Promise<void> {
    const ours = reply.getHeaders();
    const gatewayRequestId = String(ours['x-request-id'] ?? req.id);
    const headers = clientResponseHeaders(response.headers, ours, gatewayRequestId);
    reply.hijack();
    const raw = reply.raw;
    try {
      raw.writeHead(response.statusCode, headers);
      if (req.method === 'HEAD' || response.statusCode === 204 || response.statusCode === 304) {
        if ('dump' in response.body && typeof response.body.dump === 'function') await response.body.dump().catch(() => undefined);
        else response.body.resume();
        raw.end();
        return;
      }
      if (tap) await pipeline(response.body, tap, raw);
      else await pipeline(response.body, raw);
    } catch {
      // Headers are out: the only honest signal left is a cut connection.
      response.body.destroy();
      if (!raw.destroyed) raw.destroy();
    }
  }

  async function forward(
    req: FastifyRequest,
    reply: FastifyReply,
    surfaceId: ApiSurfaceId,
    signal: AbortSignal,
    options: ForwardOptions = {},
  ): Promise<void> {
    const surface = API_SURFACES[surfaceId];
    const provider = PROVIDERS[surface.provider];
    if (!(await readFleetEngineState(ctx.db))[provider.engine]) {
      throw new UpstreamNotSentError(
        'provider_engine_disabled',
        `${surface.label} API is unavailable: its provider ${provider.label} belongs to the ${ENGINE_LABELS[provider.engine]} engine, which is disabled fleet-wide by the administrator`,
        { status: 503, code: 'api_disabled', type: 'api_error', extra: { reason: 'provider_engine_disabled', engine: provider.engine } },
      );
    }
    const pinned = req.gatewayRoute?.pinned ?? gatewayKeyPins(req)?.source != null;
    // The provider key this route starts with; null keeps the provider's normal order.
    const pinnedKeyId = req.gatewayRoute?.providerKeyId ?? null;
    const routed = req.gatewayRoute !== undefined;
    // Registered right before an answer is committed: only a committed upstream
    // answer is bound to the provider path's authority.
    const bindUpstreamAuthority = () =>
      addOwnerResponseProof(`gateway-upstream:${surfaceId}`, (snapshot) => {
        if (isTruthyFlagValue(snapshot.setting(ENGINE_DISABLED_FLAGS[provider.engine])))
          throw new ApiError(`${provider.label} upstream disabled fleet-wide`, { status: 503, code: 'api_disabled', type: 'api_error' });
        if (options.door) return options.door.holds(snapshot);
        if (surfaceDisabled(surface, snapshot.setting(surface.disabledFlag)))
          throw new ApiError(`${surface.label} API disabled by administrator`, { status: 503, code: 'api_disabled', type: 'api_error' });
        if (!pinned && storedSource(snapshot.setting(surface.sourceFlag)) !== 'upstream')
          throw new ApiError(`${surface.label} API source changed`, { status: 503, code: 'backend_unavailable', type: 'api_error' });
        if (!pinned && routed && storedProviderKey(snapshot.setting(surface.providerKeyFlag)) !== pinnedKeyId)
          throw new ApiError(`${surface.label} API provider key changed`, { status: 503, code: 'backend_unavailable', type: 'api_error' });
      });
    const path = upstreamPath(req.raw.url ?? '', options.door?.basePath ?? surface.basePath);
    const currentId = await keys.currentKeyId(provider.id);
    const preferredId = await keys.preferredKeyId(provider.id);
    const now = Date.now();
    const usable = await keys.candidates(provider.id);
    const spendable = options.creditOnly ? usable.filter((key) => key.credit && !key.credit.exhausted) : usable;
    if (options.creditOnly && spendable.length === 0) throw creditUsedUp(provider, surface, usable);
    const candidates = orderCandidates(spendable, cooldowns, now, currentId, pinnedKeyId, preferredId);
    if (candidates.length === 0) {
      throw new UpstreamNotSentError('upstream_unconfigured', `No usable ${provider.label} API key is configured for the ${surface.label} API`, {
        status: 503,
        code: 'upstream_unconfigured',
        type: 'api_error',
      });
    }
    if (options.exhaustible && candidates.every((candidate) => cooldowns.coolingUntil(candidate.id, now) !== null)) {
      throw new UpstreamNotSentError('upstream_cooling', `Every ${provider.label} API key is cooling down`, {
        status: 503,
        code: 'upstream_cooling',
        type: 'api_error',
      });
    }
    const body = await readUpstreamBody(req, config);
    const attempts = isReplayable(body) ? candidates : candidates.slice(0, 1);
    let timedOut = false;
    let creditRefusals = 0;
    for (const [index, candidate] of attempts.entries()) {
      const last = index === attempts.length - 1;
      signal.throwIfAborted();
      let response: Dispatcher.ResponseData;
      try {
        response = await request(`${candidate.baseUrl}${path}`, {
          method: req.method as Dispatcher.HttpMethod,
          headers: upstreamRequestHeaders(req.headers, provider.id, candidate.key, {
            contentLength: body.kind === 'stream' ? body.length : null,
          }),
          body: body.kind === 'none' ? undefined : body.kind === 'buffer' ? body.bytes : body.stream,
          dispatcher: dispatcher(),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw signal.reason ?? err;
        if (isUploadTooLarge(err)) throw new UploadTooLargeError();
        recordProviderKeyError(ctx.db, candidate.id, reasonForError(err), null);
        if (isHeadersTimeout(err)) {
          throw new ApiError(`${provider.label} did not answer in time`, { status: 504, code: 'upstream_timeout', type: 'api_error' });
        }
        // Only a failure to open the connection proves the provider never
        // saw the request. Anything else (a reset, a close, an unparsable
        // answer) may follow a request it already acted on: no other key.
        if (!isConnectFailure(err)) {
          throw new ApiError(`${provider.label} closed the connection before answering`, {
            status: 502,
            code: 'upstream_connection_lost',
            type: 'api_error',
          });
        }
        timedOut ||= reasonForError(err) === 'timeout';
        continue;
      }
      let cls = classifyStatus(response.statusCode);
      // The answer's body for the client: the original, or a replay of a peeked error body.
      let answerBody: Readable = response.body;
      if (mayBeCreditRefusal(provider.id, response.statusCode)) {
        const peeked = await peekErrorBody(response.body, response.headers);
        answerBody = peeked.stream;
        if (peeked.text !== null && isCreditExhaustedBody(provider.id, peeked.text)) cls = 'credit_exhausted';
      }
      if (cls !== 'commit') {
        noteKeyFailure(candidate, cls, response);
        if (cls === 'credit_exhausted') creditRefusals += 1;
        // A drained route reports the used-up credit itself, not the provider's wording of it.
        const drained = options.creditOnly === true && last && creditRefusals === candidates.length;
        if (!last || options.exhaustible || drained) {
          if (answerBody === response.body) await response.body.dump().catch(() => undefined);
          else answerBody.destroy();
          if (!last) continue;
          // Every key refused: the fallback answers, the refusal is not passed through.
          signal.throwIfAborted();
          if (drained) throw creditUsedUp(provider, surface, usable);
          throw new UpstreamNotSentError('upstream_refused', `Every ${provider.label} API key refused the request`, {
            status: 503,
            code: 'upstream_refused',
            type: 'api_error',
          });
        }
      }
      bindUpstreamAuthority();
      if (cls === 'commit') {
        if (response.statusCode >= 500) recordProviderKeyError(ctx.db, candidate.id, 'upstream_error', response.statusCode);
        else recordProviderKeyUse(ctx.db, candidate.id);
        // This key answered: among keys without a credit it becomes the current
        // key (sticky round robin); keys with a credit are ordered by reset.
        // A pinned route never moves it: its order is its own, not the provider's.
        if (pinnedKeyId === null && !candidate.credit && candidate.id !== currentId) stick(candidate.id, currentId);
        // The candidate list was read after the refusal, so this request started after it.
        if (
          candidate.credit?.refusedAt != null &&
          response.statusCode >= 200 &&
          response.statusCode < 300 &&
          isCreditProvider(provider.id) &&
          isMeteredPath(provider.id, req.method, path)
        )
          noteRenewal(candidate.id);
      }
      if (signal.aborted) {
        answerBody.destroy();
        throw signal.reason;
      }
      const tap =
        candidate.credit && isCreditProvider(provider.id)
          ? meterTap(provider.id, response, isMeteredPath(provider.id, req.method, path), (observed) =>
              recordProviderKeySpend(ctx.db, candidate.id, observed),
              body.kind === 'buffer' ? body.bytes.byteLength : body.kind === 'stream' ? (body.length ?? 0) : 0,
            )
          : null;
      await commit(req, reply, { statusCode: response.statusCode, headers: response.headers, body: answerBody }, tap);
      return;
    }
    throw new UpstreamNotSentError('upstream_unreachable', `${provider.label} could not be reached with any configured key`, {
      status: 502,
      code: 'upstream_unreachable',
      type: 'api_error',
      extra: timedOut ? { reason: 'timeout' } : undefined,
    });
  }

  return {
    forward,
    keys,
    config,
    async creditState(provider) {
      const now = Date.now(), credits = (await keys.candidates(provider)).filter((key) => key.credit);
      const left = credits.filter((key) => !key.credit!.exhausted);
      const state = !credits.length ? 'none' : !left.length ? 'used_up' : left.some((key) => cooldowns.coolingUntil(key.id, now) === null) ? 'ready' : 'paused';
      return { state, renewsAt: state === 'used_up' ? new Date(Math.min(...credits.map((key) => key.credit!.resetAt))).toISOString() : null };
    },
    async verify(id) {
      const candidate = await keys.secret(id);
      if (!candidate) return null;
      const result = await verifyProviderKey(dispatcher(), candidate.provider, candidate.baseUrl, candidate.key);
      return (await keys.recordVerification(candidate, result)) ?? (await keys.get(id));
    },
    async close() {
      if (agent && !options.dispatcher) await (agent as { close?: () => Promise<void> }).close?.();
      agent = null;
    },
  };
}
