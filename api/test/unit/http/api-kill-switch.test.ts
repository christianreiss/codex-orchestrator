import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { apiKillSwitch } from '../../../src/http/plugins/api-kill-switch.js';
import { ApiError } from '../../../src/http/errors.js';

async function app(disabled: boolean) {
  const server = Fastify();
  server.setErrorHandler((error, _request, reply) => {
    const status = error instanceof ApiError ? error.status : 500;
    void reply.code(status).send({ code: error instanceof ApiError ? error.code : 'error' });
  });
  await server.register(apiKillSwitch(async () => disabled));
  for (const url of ['/admin/api/state', '/healthz', '/readyz', '/admin/auth/status', '/auth', '/v1/models'])
    server.get(url, async () => ({ ok: true }));
  await server.ready();
  return server;
}

describe('global API kill switch', () => {
  it('blocks ordinary routes, sign-in included, while traffic is off', async () => {
    const server = await app(true);
    for (const url of ['/admin/auth/status', '/auth', '/v1/models']) {
      const res = await server.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(503);
      expect(res.json().code).toBe('api_disabled');
    }
    await server.close();
  });

  it('keeps the state route and the health probes reachable, so deploys and compose --wait still work', async () => {
    const server = await app(true);
    for (const url of ['/admin/api/state', '/healthz', '/readyz']) {
      expect((await server.inject({ method: 'GET', url })).statusCode, url).toBe(200);
    }
    await server.close();
  });

  it('blocks nothing while traffic is on', async () => {
    const server = await app(false);
    expect((await server.inject({ method: 'GET', url: '/auth' })).statusCode).toBe(200);
    await server.close();
  });
});
