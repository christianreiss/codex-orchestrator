import type { FastifyRequest } from 'fastify';
import ipaddr from 'ipaddr.js';
import type { Env } from '../env.js';

/**
 * The one rule for forwarded headers: they count only when `TRUST_X_FORWARDED`
 * is on and the peer on the socket is inside `TRUSTED_PROXY_CIDRS`. It decides
 * the client address (`req.clientIp`), and through Fastify's `trustProxy` also
 * `req.protocol` and `req.host`. Nothing else may read an `X-Forwarded-*`
 * header. `req.ip` picks another hop than `req.clientIp`; do not use it.
 *
 * The bundled browser and the chat runner do what websites, agents and models
 * decide, so they never speak for a client, however wide the list is. The
 * gateway of their networks is the server itself, where a reverse proxy may run.
 */
type ProxyEnv = Pick<Env, 'TRUST_X_FORWARDED' | 'TRUSTED_PROXY_CIDRS'> & Partial<Pick<Env, 'SIDECAR_SUBNETS' | 'SIDECAR_GATEWAYS'>>;
type Cidr = [ipaddr.IPv4 | ipaddr.IPv6, number];

export interface ProxyTrust {
  trusts(peer: string | undefined): boolean;
  /** What is wrong with the two settings, for the boot log. */
  problem: string | null;
}

const list = (value: string | undefined): string[] => (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);

export function proxyTrust(env: ProxyEnv): ProxyTrust {
  if (!env.TRUST_X_FORWARDED) return { trusts: () => false, problem: null };
  const cidrs: Cidr[] = [];
  const invalid: string[] = [];
  for (const entry of list(env.TRUSTED_PROXY_CIDRS)) {
    try {
      cidrs.push(ipaddr.parseCIDR(entry) as Cidr);
    } catch {
      invalid.push(entry);
    }
  }
  const problem =
    cidrs.length === 0
      ? 'TRUST_X_FORWARDED is on but TRUSTED_PROXY_CIDRS names no valid network: every forwarded header is ignored, clients appear with the proxy address, and behind an HTTPS proxy the console cookie loses its Secure flag'
      : invalid.length > 0
        ? `TRUSTED_PROXY_CIDRS entries ignored because they are not networks in CIDR form: ${invalid.join(', ')}`
        : null;
  const sidecars = list(env.SIDECAR_SUBNETS).map((entry) => ipaddr.parseCIDR(entry) as Cidr);
  const gateways = list(env.SIDECAR_GATEWAYS);
  return {
    trusts: (peer) => {
      const ip = normaliseIp(peer ?? '');
      return ipMatches(ip, cidrs) && (gateways.includes(ip) || !ipMatches(ip, sidecars));
    },
    problem,
  };
}

/** Fastify's `trustProxy`: only the peer on the socket is ever asked about. */
export function trustProxyOption(env: ProxyEnv): false | ((address: string, hop: number) => boolean) {
  if (!env.TRUST_X_FORWARDED) return false;
  const trust = proxyTrust(env);
  return (address, hop) => hop === 0 && trust.trusts(address);
}

/** The configured public URL, else the one this request came in on. No trailing slash. */
export function publicBaseUrl(req: Pick<FastifyRequest, 'protocol' | 'host'>, configured: string | undefined): string {
  if (configured) return configured.replace(/\/+$/, '');
  const protocol = req.protocol === 'https' ? 'https' : 'http';
  return `${protocol}://${req.host || 'localhost'}`;
}

/** A dotted IPv4 address followed by a port, as some proxies write it. */
const IPV4_WITH_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;

export function normaliseIp(s: string): string {
  if (!s) return s;
  // Strip IPv6-mapped IPv4 (::ffff:1.2.3.4)
  if (s.startsWith('::ffff:')) return normaliseIp(s.slice(7));
  // Strip [v6]:port or ip:port if present
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end !== -1) return s.slice(1, end);
  }
  const v4 = IPV4_WITH_PORT.exec(s);
  if (v4) return v4[1]!;
  return s;
}

function ipMatches(ip: string, cidrs: Cidr[]): boolean {
  try {
    const addr = ipaddr.parse(ip);
    for (const range of cidrs) {
      if (addr.kind() !== range[0].kind()) continue;
      if ((addr as ipaddr.IPv4).match(range as [ipaddr.IPv4, number])) return true;
    }
  } catch {
    return false;
  }
  return false;
}
