import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { ApiError, ValidationError } from '../errors.js';
import { selectFormatter } from '../envelope/select.js';
import { isOkResult } from '../reply.js';
import { trafficCensus } from '../../observability/traffic-census.js';

/**
 * Two responsibilities:
 *   1. `onSend` hook reshapes successful JSON payloads into the right envelope
 *      shape based on the request URL prefix. Handlers that set
 *      reply.envelopeRaw = true (binary, SSE, raw text) are passed through.
 *   2. Global error handler converts ApiError / unknown errors into the same
 *      shape using the envelope dispatcher.
 */
export const envelopePlugin = fp(
  async function envelopePlugin(app: FastifyInstance) {
    app.addHook('onSend', async (request, reply, payload) => {
      if (reply.envelopeRaw) return payload;

      // Streaming / binary / non-JSON content types: pass through
      const ct = reply.getHeader('content-type');
      const isJson = typeof ct === 'string' && ct.includes('application/json');
      if (!isJson && ct !== undefined) return payload;

      // Errors are handled in setErrorHandler; envelope wraps successful payloads.
      if (reply.statusCode >= 400) return payload;

      let data: unknown;
      if (typeof payload === 'string') {
        try {
          data = JSON.parse(payload);
        } catch {
          return payload; // not JSON, leave alone
        }
      } else if (payload && typeof payload === 'object' && !(payload instanceof Buffer)) {
        // Fastify sends these bodies directly. Even a JSON asset or partial download
        // must keep its original bytes (including its range and content length).
        if (('pipe' in payload && typeof payload.pipe === 'function') ||
            ('getReader' in payload && typeof payload.getReader === 'function') ||
            payload instanceof Response) return payload;
        data = payload;
      } else {
        return payload;
      }

      // Unwrap ok(data) results
      if (isOkResult(data)) data = data.data;

      const formatter = selectFormatter(request.url);
      const shaped = formatter.success(data ?? null);
      reply.header('content-type', 'application/json; charset=utf-8');
      const serialized = JSON.stringify(shaped);
      reply.header('content-length', Buffer.byteLength(serialized));
      return serialized;
    });

    app.setErrorHandler((err: unknown, request: FastifyRequest, reply: FastifyReply) => {
      const apiErr = toApiError(err);
      trafficCensus.error('http', apiErr.code);
      if (apiErr.status >= 500) {
        request.log.error({ err }, apiErr.message);
      } else {
        request.log.warn({ err: { code: apiErr.code, message: apiErr.message } }, 'request error');
      }

      if (apiErr.headers) {
        for (const [k, v] of Object.entries(apiErr.headers)) reply.header(k, v);
      }

      const formatter = selectFormatter(request.url);
      reply.envelopeRaw = true; // we render the final body here
      reply
        .status(apiErr.status)
        .header('content-type', 'application/json; charset=utf-8')
        .send(JSON.stringify(formatter.failure(apiErr)));
    });

    // Not-found is intentionally left to the route layer (routes/index.ts wires
    // the SPA fallback under /admin/* and a default JSON 404 elsewhere). That
    // keeps the static plugin and the envelope plugin from fighting over which
    // 404 wins.
  },
  { name: 'envelope' },
);

/** A known error as it is; anything else without its text, as `server_error`. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof ZodError) {
    // Do not include input values: validation may concern credentials or text.
    return new ValidationError(err.issues.map(issue => `${issue.path.join('.') || 'request'}: ${issue.code === 'invalid_value' ? 'Invalid option' : issue.message}`).join('; '));
  }
  if (
    err &&
    typeof err === 'object' &&
    'statusCode' in err &&
    typeof (err as { statusCode: number }).statusCode === 'number'
  ) {
    const fe = err as { statusCode: number; message?: string; code?: string };
    const status = fe.statusCode;
    if (status === 400) {
      return new ApiError(fe.message ?? 'Bad request', {
        status,
        code: fe.code ?? 'bad_request',
        type: 'invalid_request_error',
      });
    }
    if (status === 401) {
      return new ApiError(fe.message ?? 'Unauthorized', {
        status,
        code: 'unauthorized',
        type: 'authentication_error',
      });
    }
    if (status === 404) {
      return new ApiError(fe.message ?? 'Not found', {
        status,
        code: 'not_found',
        type: 'not_found_error',
      });
    }
    if (status === 415) {
      return new ApiError(fe.message ?? 'Unsupported media type', {
        status,
        code: 'unsupported_media_type',
        type: 'invalid_request_error',
      });
    }
    if (status >= 500) {
      return new ApiError('Internal server error', {
        status,
        code: fe.code ?? 'server_error',
        type: 'api_error',
      });
    }
    return new ApiError(fe.message ?? 'Error', { status });
  }
  return new ApiError('Internal server error', { status: 500, code: 'server_error' });
}
