import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Env } from '../../env.js';
import { normaliseIp, proxyTrust, type ProxyTrust } from '../proxy-trust.js';

declare module 'fastify' {
  interface FastifyRequest {
    clientIp: string;
  }
}

/**
 * Resolves the real client IP, honouring X-Forwarded-For only when the direct
 * caller is inside one of the configured trusted proxy CIDRs.
 */
export function makeClientIpPlugin(env: Env) {
  const trust = proxyTrust(env);

  return fp(
    async function clientIpPlugin(app: FastifyInstance) {
      if (trust.problem) app.log.warn(trust.problem);
      app.decorateRequest('clientIp', '');

      app.addHook('onRequest', async (req) => {
        req.clientIp = resolveClientIp(req, trust);
      });
    },
    { name: 'client-ip' },
  );
}

function resolveClientIp(req: FastifyRequest, trust: ProxyTrust): string {
  const direct = normaliseIp(req.socket.remoteAddress ?? '') || '0.0.0.0';
  if (!trust.trusts(direct)) return direct;

  const xff = headerOne(req, 'x-forwarded-for');
  if (xff) {
    // Each proxy appends the address it saw, so only the entries our own proxies
    // wrote are facts: from the right, the first one that is not such a proxy.
    // Whatever stands left of it came with the request.
    const hops = xff.split(',').map((hop) => normaliseIp(hop.trim())).filter(Boolean);
    const client = hops.findLast((hop) => !trust.trusts(hop)) ?? hops[0];
    if (client) return client;
  }
  const real = headerOne(req, 'x-real-ip');
  if (real) return normaliseIp(real);
  return direct;
}

function headerOne(req: FastifyRequest, key: string): string | undefined {
  const v = req.headers[key];
  if (Array.isArray(v)) return v.join(',');
  return typeof v === 'string' && v.length ? v : undefined;
}
