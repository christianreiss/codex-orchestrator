/**
 * Watches a gateway surface for requests this server refuses itself, and keeps
 * the last one on the app key (`services/gateway-key-refusals.ts`). An answer
 * of the provider, also an error, is the client's business and passes by.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { toApiError } from './plugins/envelope.js';
import { noteKeyOutcome } from '../services/gateway-key-refusals.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** What this server answered with instead of an answer, also inside a stream that had begun. */
    gatewayFailure?: unknown;
  }
}

/** The client left, or the server is restarting: nobody has to do anything about it. */
const TRANSIENT = new Set(['request_cancelled', 'gateway_stopping']);

/** The features a request asks for: a client's connection test and its real requests differ in them. */
function kindOf(req: FastifyRequest): string {
  const tools = (req.body as { tools?: unknown } | null | undefined)?.tools;
  const names = Array.isArray(tools)
    ? tools.map((tool) => String((tool as { type?: unknown } | null)?.type ?? 'custom').slice(0, 40))
    : [];
  return [req.routeOptions.url ?? '', ...[...new Set(names)].sort()].join(' ').slice(0, 400);
}

export function installKeyRefusals(scope: FastifyInstance, db: object): void {
  scope.addHook('onError', async (req, _reply, error) => { req.gatewayFailure ??= error; });
  scope.addHook('onResponse', async (req, reply) => {
    const key = req.openaiKey ?? req.claudeApiKey;
    if (!key) return;
    const failure = req.gatewayFailure ? toApiError(req.gatewayFailure) : null;
    if (failure && TRANSIENT.has(failure.code)) return;
    // A 4xx is the client's own mistake, unless the provider would have taken the request.
    const refused = failure !== null && (failure.status >= 500 || failure.status === 402 || (failure.status >= 400 && req.gatewayFallback != null));
    if (!refused && reply.statusCode >= 400) return;
    try {
      await noteKeyOutcome(db, key.id, kindOf(req), refused ? { code: failure.code, message: failure.message } : null);
    } catch (err) {
      req.log.warn({ err, key_id: key.id }, 'the refusal of an app key could not be kept');
    }
  });
}
