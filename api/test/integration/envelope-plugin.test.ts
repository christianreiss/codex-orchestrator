import { Readable } from 'node:stream';
import { describe, it, expect } from 'vitest';
import { buildTestApp } from '../helpers/build-app.js';
import { ApiError } from '../../src/http/errors.js';
import { quotaReserveError } from '../../src/services/account-reserve.js';

describe('envelope plugin integration', () => {
  it('preserves JSON response streams and byte ranges', async () => {
    const app = await buildTestApp();
    const body = '{ "version": "test" }\n';
    app.get('/asset.json', (_req, reply) =>
      reply.type('application/json').send(Readable.from([body.slice(0, 8), body.slice(8)])));
    app.get('/artifact.json', (_req, reply) =>
      reply.code(206).type('application/json').header('Content-Range', 'bytes 0-3/12')
        .send(Readable.from(['{"an'])));
    app.get('/web-stream.json', (_req, reply) =>
      reply.type('application/json').send(new Response(body).body));
    app.get('/web-response.json', () =>
      new Response(body, { headers: { 'content-type': 'application/json' } }));
    try {
      for (const url of ['/asset.json', '/web-stream.json', '/web-response.json']) {
        const response = await app.inject(url);
        expect(response.statusCode, url).toBe(200);
        expect(response.headers['content-type'], url).toMatch(/application\/json/);
        expect(response.payload, url).toBe(body);
      }
      const partial = await app.inject('/artifact.json');
      expect(partial.statusCode).toBe(206);
      expect(partial.headers['content-range']).toBe('bytes 0-3/12');
      expect(partial.payload).toBe('{"an');
    } finally {
      await app.close();
    }
  });

  it('wraps standard handler payload with root fields and legacy data copy', async () => {
    const app = await buildTestApp();
    app.get('/echo', async () => ({ hello: 'world' }));
    const r = await app.inject({ method: 'GET', url: '/echo' });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toEqual({
      status: 'ok',
      data: { hello: 'world' },
      hello: 'world',
    });
    await app.close();
  });

  it('keeps non-ok domain status at root while preserving legacy data envelope', async () => {
    const app = await buildTestApp();
    app.get('/auth-like', async () => ({ status: 'outdated', auth: { ok: true } }));
    const r = await app.inject({ method: 'GET', url: '/auth-like' });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toEqual({
      status: 'outdated',
      data: { status: 'outdated', auth: { ok: true } },
      auth: { ok: true },
    });
    await app.close();
  });

  it('shapes OpenAI errors via /v1/* formatter', async () => {
    const app = await buildTestApp();
    app.post('/v1/chat/completions', async () => {
      throw new ApiError('invalid model', {
        status: 400,
        code: 'model_not_found',
        type: 'invalid_request_error',
        param: 'model',
      });
    });
    const r = await app.inject({ method: 'POST', url: '/v1/chat/completions' });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toEqual({
      error: {
        message: 'invalid model',
        type: 'invalid_request_error',
        code: 'model_not_found',
        param: 'model',
      },
    });
    await app.close();
  });

  it('shapes Anthropic errors via /anthropic/v1/* formatter', async () => {
    const app = await buildTestApp();
    app.post('/anthropic/v1/messages', async () => {
      throw new ApiError('auth failed', {
        status: 401,
        code: 'invalid_api_key',
        type: 'authentication_error',
      });
    });
    const r = await app.inject({ method: 'POST', url: '/anthropic/v1/messages' });
    expect(r.statusCode).toBe(401);
    expect(JSON.parse(r.payload)).toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: 'auth failed', code: 'invalid_api_key' },
    });
    await app.close();
  });

  it('answers a quota reserve refusal as a rate-limit error in each surface\'s shape, with Retry-After', async () => {
    const app = await buildTestApp();
    const refusal = { account_id: 3, label: 'Private', reserve_percent: 20, used: 76, ceiling: 95, available_at: new Date(Date.now() + 3_600_000).toISOString() };
    for (const url of ['/v1/chat/completions', '/anthropic/v1/messages', '/grok/v1/chat/completions', '/kimi/v1/chat/completions'])
      app.post(url, async () => { throw quotaReserveError(refusal); });
    try {
      const openai = await app.inject({ method: 'POST', url: '/v1/chat/completions' });
      expect(openai.statusCode).toBe(429);
      expect(Number(openai.headers['retry-after'])).toBeGreaterThan(3500);
      expect(JSON.parse(openai.payload).error).toMatchObject({ type: 'rate_limit_error', code: 'quota_reserve' });
      expect(JSON.parse(openai.payload).error.message).toContain('20% reserved for the operator');
      const anthropic = await app.inject({ method: 'POST', url: '/anthropic/v1/messages' });
      expect(anthropic.statusCode).toBe(429);
      expect(JSON.parse(anthropic.payload)).toMatchObject({ type: 'error', error: { type: 'rate_limit_error', code: 'quota_reserve' } });
      for (const url of ['/grok/v1/chat/completions', '/kimi/v1/chat/completions']) {
        const r = await app.inject({ method: 'POST', url });
        expect(r.statusCode, url).toBe(429);
        expect(JSON.parse(r.payload).error, url).toMatchObject({ type: 'rate_limit_error', code: 'quota_reserve' });
      }
    } finally {
      await app.close();
    }
  });

  it('passes raw bodies (binary, sse) through unchanged when envelopeRaw is set', async () => {
    const app = await buildTestApp();
    app.get('/binary', async (_req, reply) => {
      reply.envelopeRaw = true;
      reply.header('content-type', 'application/octet-stream');
      return Buffer.from([1, 2, 3]);
    });
    const r = await app.inject({ method: 'GET', url: '/binary' });
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload).toEqual(Buffer.from([1, 2, 3]));
    await app.close();
  });

  it('returns standard not-found envelope for unmatched routes', async () => {
    const app = await buildTestApp();
    const r = await app.inject({ method: 'GET', url: '/does/not/exist' });
    expect(r.statusCode).toBe(404);
    expect(JSON.parse(r.payload)).toMatchObject({ status: 'error', code: 'not_found' });
    await app.close();
  });
});
