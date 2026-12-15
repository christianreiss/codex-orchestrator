import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import net from 'node:net';
import type { Env } from '../../env.js';
import { normaliseIp, proxyTrust, type ProxyTrust } from '../proxy-trust.js';

declare module 'fastify' {
  interface FastifyRequest {
    clientIp: string;
    /**
     * The request carried a header a proxy adds (`X-Forwarded-*`, `X-Real-IP`,
     * `Forwarded`, `Via`) from a peer that is not a trusted proxy, so
     * `clientIp` is that peer, and most likely a proxy every client shares.
     * Limits kept per address cannot tell clients apart.
     */
    forwardedIgnored: boolean;
  }
}

/**
 * Forwarded headers this process could not use, since it started: from a peer
 * outside `TRUSTED_PROXY_CIDRS`, or an `X-Forwarded-For` entry that names no
 * address. Each is logged once and reported by the readiness check, which
 * `bin/install.sh doctor` reads.
 */
const unusable = { untrustedPeer: false, invalidHop: false };

export function forwardedHeaderProblems(): string[] {
  const problems: string[] = [];
  if (unusable.untrustedPeer)
    problems.push('forwarded headers arrive from a peer outside TRUSTED_PROXY_CIDRS, so clients behind it share one address');
  if (unusable.invalidHop) problems.push('a trusted proxy sent an X-Forwarded-For entry that is not an IP address');
  return problems;
}

/** Tests only: forget what was seen. */
export function resetForwardedHeaderProblems(): void {
  unusable.untrustedPeer = false;
  unusable.invalidHop = false;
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
      app.decorateRequest('forwardedIgnored', false);

      app.addHook('onRequest', async (req) => {
        const resolved = resolveClientIp(req, trust);
        req.clientIp = resolved.ip;
        req.forwardedIgnored = resolved.ignored;
        if (resolved.ignored && !unusable.untrustedPeer) {
          unusable.untrustedPeer = true;
          app.log.warn(
            { peer: resolved.ip },
            'Forwarded headers arrive from a peer that TRUSTED_PROXY_CIDRS does not list. They are ignored, every client behind that proxy appears with its address, and sign-in limits fall back to per-account counts. Set TRUST_X_FORWARDED=1 and add the proxy network to TRUSTED_PROXY_CIDRS.',
          );
        }
        if (resolved.invalidHop && !unusable.invalidHop) {
          unusable.invalidHop = true;
          app.log.warn({ hop: resolved.invalidHop }, 'A trusted proxy sent an X-Forwarded-For entry that is not an IP address; the request keeps it as its address and IP binding refuses it.');
        }
      });
    },
    { name: 'client-ip' },
  );
}

function resolveClientIp(
  req: FastifyRequest,
  trust: ProxyTrust,
): { ip: string; ignored: boolean; invalidHop: string | null } {
  const direct = normaliseIp(req.socket.remoteAddress ?? '') || '0.0.0.0';
  const xff = headerOne(req, 'x-forwarded-for');
  const real = headerOne(req, 'x-real-ip');
  // Any header a proxy adds says the peer is one, whether or not it names the client.
  if (!trust.trusts(direct))
    return { ip: direct, ignored: Boolean(xff || real || PROXY_HEADERS.some((name) => headerOne(req, name))), invalidHop: null };

  if (xff) {
    // Each proxy appends the address it saw, so only the entries our own proxies
    // wrote are facts: from the right, the first one that is not such a proxy.
    // Whatever stands left of it came with the request.
    const hops = xff.split(',').map((hop) => normaliseIp(hop.trim())).filter(Boolean);
    const client = hops.findLast((hop) => !trust.trusts(hop)) ?? hops[0];
    if (client) return { ip: client, ignored: false, invalidHop: net.isIP(client) ? null : client.slice(0, 64) };
  }
  if (real) {
    const ip = normaliseIp(real);
    return { ip, ignored: false, invalidHop: net.isIP(ip) ? null : ip.slice(0, 64) };
  }
  return { ip: direct, ignored: false, invalidHop: null };
}

const PROXY_HEADERS = ['forwarded', 'x-forwarded-proto', 'x-forwarded-host', 'via'];

function headerOne(req: FastifyRequest, key: string): string | undefined {
  const v = req.headers[key];
  if (Array.isArray(v)) return v.join(',');
  return typeof v === 'string' && v.length ? v : undefined;
}
