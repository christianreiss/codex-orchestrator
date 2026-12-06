import { describe, expect, it } from 'vitest';
import Fastify, { type RouteHandlerMethod } from 'fastify';
import { streamWithKeepalive } from '../../../src/http/stream/anthropic-sse.js';
import { streamOpenAiWithKeepalive } from '../../../src/services/stream/openai-sse.js';
import { ApiError } from '../../../src/http/errors.js';

/**
 * Emulated streams: an early failure keeps its HTTP status, a slow turn gets
 * keepalives before its events, a late failure becomes the stream's error.
 */
const later = <T>(ms: number, value: () => T) => new Promise<T>((resolve, reject) =>
  setTimeout(() => { try { resolve(value()); } catch (e) { reject(e); } }, ms));
const refused = () => new ApiError('nope', { status: 429, code: 'quota_reserve', type: 'rate_limit_error' });

async function serve(handler: RouteHandlerMethod) {
  const app = Fastify({ logger: false });
  app.get('/s', handler);
  await app.ready();
  const r = await app.inject({ method: 'GET', url: '/s' });
  await app.close();
  return r;
}

describe('streamWithKeepalive (Anthropic)', () => {
  const events = [{ event: 'message_stop', data: { type: 'message_stop' } }];

  it('throws an early failure before any header, so the status survives', async () => {
    const r = await serve(async (_req, reply) => {
      await streamWithKeepalive(reply, () => later(5, () => { throw refused(); }), 20, 200);
      return reply;
    });
    expect(r.statusCode).toBe(429);
    expect(r.headers['content-type']).not.toContain('text/event-stream');
  });

  it('writes a fast turn at once without pings', async () => {
    const r = await serve(async (_req, reply) => {
      await streamWithKeepalive(reply, async () => events, 20, 200);
      return reply;
    });
    expect(r.statusCode).toBe(200);
    expect(r.payload).toBe('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });

  it('pings while a slow turn runs, then sends its events', async () => {
    const r = await serve(async (_req, reply) => {
      await streamWithKeepalive(reply, () => later(120, () => events), 25, 10);
      return reply;
    });
    const names = r.payload.trim().split('\n\n').map((frame) => frame.split('\n')[0]);
    expect(names.filter((n) => n === 'event: ping').length).toBeGreaterThanOrEqual(3);
    expect(names.at(-1)).toBe('event: message_stop');
  });

  it('turns a late failure into the error event', async () => {
    const r = await serve(async (_req, reply) => {
      await streamWithKeepalive(reply, () => later(60, () => { throw refused(); }), 20, 10);
      return reply;
    });
    expect(r.statusCode).toBe(200);
    expect(r.payload.trim().split('\n\n').at(-1)).toBe('event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"nope"}}');
  });
});

describe('streamOpenAiWithKeepalive', () => {
  const events = [{ data: { id: 'c', choices: [] } }];

  it('throws an early failure before any header', async () => {
    const r = await serve(async (_req, reply) => {
      await streamOpenAiWithKeepalive(reply, () => later(5, () => { throw refused(); }), 20, 200);
      return reply;
    });
    expect(r.statusCode).toBe(429);
  });

  it('sends keepalive comments while a slow turn runs, then chunks and [DONE]', async () => {
    const r = await serve(async (_req, reply) => {
      await streamOpenAiWithKeepalive(reply, () => later(120, () => events), 25, 10);
      return reply;
    });
    expect(r.payload.startsWith(': keepalive\n\n')).toBe(true);
    expect(r.payload.endsWith('data: {"id":"c","choices":[]}\n\ndata: [DONE]\n\n')).toBe(true);
  });

  it('sends a late failure as an error frame without [DONE]', async () => {
    const r = await serve(async (_req, reply) => {
      await streamOpenAiWithKeepalive(reply, () => later(60, () => { throw refused(); }), 20, 10);
      return reply;
    });
    expect(r.payload).toContain('data: {"error":{"message":"nope","type":"rate_limit_error","code":"quota_reserve","param":null}}');
    expect(r.payload).not.toContain('[DONE]');
  });
});
