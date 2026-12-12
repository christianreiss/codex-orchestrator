import { bindOwnerHostPrincipal, ownerRuntimeFor, resolveOwnerHost, requestHost } from '../control-plane/state/admission.js';
import { mutateOwnerState, withOwnerBackgroundScope } from '../control-plane/state/runtime.js';
import { readTransportAdmission } from './host-auth-admission.js';
import { wsPublisher } from '../ws/publisher.js';
import type { FastifyRequest } from 'fastify';
import { and, eq, gt } from 'drizzle-orm';
import net from 'node:net';
import ipaddr from 'ipaddr.js';
import { hosts as hostsTable, mcpSessionTokens, type Host } from '../db/schema.js';
import type { Database } from '../db/client.js';
import { ApiError, ForbiddenError, LockedError, UnauthorizedError } from '../http/errors.js';
import { extractApiKey, hashApiKey } from '../util/api-key-helpers.js';
import { nowIso } from '../util/timestamp.js';
import { createInsecureWindowService, insecureWindowActive, type InsecureWindowService } from './insecure-window.js';
import { appendAuditLog } from './audit-log.js';
import { SettingsService } from './settings.js';
import { assertReverseDnsMatch } from './reverse-dns.js';
import type { Env } from '../env.js';
import { assertHostNotExpired, pruneHosts, recordHostContact } from './host-lifecycle.js';
import { observeRequestApiLevel } from './communicator-api-version.js';

/**
 * Host authentication helpers. Foundation already provides
 * `app.resolveHostFromKey` / `app.requireHost`; this service adds the
 * audit hooks the legacy PHP AuthService performed and exposes a
 * unified resolve that's reusable from cron/seed contexts.
 */
export interface HostAuthService {
  /**
   * Resolve a host by API key from a Fastify request. Throws on a
   * missing, invalid, or disabled host.
   */
  authenticate(req: FastifyRequest, options?: { checkApiDisabled: true }): Promise<Host>;
  /**
   * The decision of `authenticate` for a host another check has already
   * identified, by its key or by an MCP session token: expiry, IP binding and
   * reverse DNS, and for an insecure host its access window. Throws the
   * refusal. `/mcp` and `app.requireHost` use it through `app.admitHost`.
   *
   * It records an address only for a host that has none. A roaming host is
   * admitted from a new address without moving the stored one: `/auth` does
   * that, and every move closes the host's other communicator connections.
   */
  admit(req: FastifyRequest, host: Host): Promise<Host>;
  /**
   * Remove inactive, expired temporary and abandoned unprovisioned hosts.
   * A zero inactivity_window_days disables only the inactivity criterion.
   */
  pruneInactiveHosts(now?: Date): Promise<number>;
}

export interface HostAuthDeps {
  db: Database;
  env: Env;
  insecure?: InsecureWindowService;
  settings?: SettingsService;
}

interface ParsedBypassCidr {
  range: [ipaddr.IPv4 | ipaddr.IPv6, number];
}

export function createHostAuthService(deps: HostAuthDeps): HostAuthService {
  const settings = deps.settings ?? new SettingsService(deps.db);
  const bypassCidrs = parseBypassCidrs(deps.env.AUTH_RUNNER_BYPASS_SUBNETS);
  const confirmedNames = new Map<string, number>();
  const insecure = deps.insecure ?? createInsecureWindowService(deps);

  return {
    async admit(req, host) {
      assertHostNotExpired(host);
      const ip = req.clientIp || null;
      try {
        const decision = decideIpBinding(host, ip, Boolean(deps.env.AUTH_RUNNER_IP_BYPASS), bypassCidrs);
        if (decision.kind === 'refuse') throw ipMismatch(decision.family, decision.ip);
        // A session token carries no key to prove the binding with (its host
        // has an empty one); the host's next /auth call records the address.
        if (decision.kind === 'bind' && !host.ip4 && !host.ip6 && host.apiKey)
          host = await bindIp(deps.db, host, decision.ip, decision.family);
        await enforceReverseDns(host, ip, settings, undefined, confirmedNames);
        if (host.secure !== 1) host = await admitInsecure(deps.db, insecure, host, ip);
        return host;
      } catch (err) {
        if (err instanceof ApiError) reportRefusal(deps.db, req, host, ip, err);
        throw err;
      }
    },

    async authenticate(req, options) {
      const key = extractApiKey(req.headers as Record<string, string | string[] | undefined>);
      const ip = req.clientIp || null;
      const assertApiEnabled = async () => {
        if (options?.checkApiDisabled && await settings.getRaw('api_disabled') === '1')
          throw new ForbiddenError('API disabled', 'api_disabled');
      };
      if (!key) {
        await assertApiEnabled();
        throw new UnauthorizedError('API key missing', 'missing_api_key');
      }

      const hash = hashApiKey(key);
      let host: Host | undefined;
      let reverseDnsDefault: boolean | undefined;
      if (options?.checkApiDisabled) {
        const admission = await readTransportAdmission(deps.db, hash, key);
        if (admission?.apiDisabled) throw new ForbiddenError('API disabled', 'api_disabled');
        host = admission?.host;
        reverseDnsDefault = admission?.reverseDnsDefault;
        if (!host) await assertApiEnabled();
      } else if (ownerRuntimeFor(deps.db)) {
        host = resolveOwnerHost(deps.db, hash, key) ?? undefined;
      } else {
        const found = await deps.db.select().from(hostsTable).where(eq(hostsTable.apiKeyHash, hash)).limit(1);
        host = found[0];
        if (!host) {
          const legacy = await deps.db.select().from(hostsTable).where(eq(hostsTable.apiKey, key)).limit(1);
          host = legacy[0];
        }
      }

      if (!host) {
        throw new UnauthorizedError('Invalid API key', 'invalid_api_key');
      }
      if (host.status && host.status !== 'active') {
        throw new ForbiddenError(`Host ${host.status}`, `host_${host.status}`);
      }

      assertHostNotExpired(host);
      const force = req.method === 'DELETE' && (req.query as { force?: string })?.force === '1';
      if (!force) {
        try {
          host = await enforceIpBinding(deps, host, ip, bypassCidrs);
          await enforceReverseDns(host, ip, settings, reverseDnsDefault);
        } catch (err) {
          if (err instanceof UnauthorizedError) reportRefusal(deps.db, req, host, ip, err);
          throw err;
        }
      } else {
        logForceDeleteIpMismatch(req, host, ip);
      }
      if (req.method !== 'DELETE') host = await recordHostContact(deps.db, host, new Date(), true);
      if (ownerRuntimeFor(deps.db)) bindOwnerHostPrincipal(deps.db, host);
      req.authHost = host;
      observeRequestApiLevel(host.id, req.headers);
      return host;
    },

    async pruneInactiveHosts(now = new Date()) {
      return pruneHosts(deps.db, settings, now);
    },
  };
}

async function enforceIpBinding(
  deps: HostAuthDeps,
  host: Host,
  ip: string | null,
  bypassCidrs: ParsedBypassCidr[],
): Promise<Host> {
  const decision = decideIpBinding(host, ip, Boolean(deps.env.AUTH_RUNNER_IP_BYPASS), bypassCidrs);
  if (decision.kind === 'allow') return host;
  if (decision.kind === 'bind') return bindIp(deps.db, host, decision.ip, decision.family);
  throw ipMismatch(decision.family, decision.ip);
}

type IpBindingDecision =
  | { kind: 'allow' }
  | { kind: 'bind' | 'refuse'; ip: string; family: 'ipv4' | 'ipv6' };

/**
 * The binding rule, without side effects: a request from `ip` is let through
 * as is, binds its address, or is refused. `enforceIpBinding` acts on it;
 * `ipBindingRefusal` only reports it.
 */
function decideIpBinding(host: Host, ip: string | null, bypassEnabled: boolean, bypassCidrs: ParsedBypassCidr[]): IpBindingDecision {
  if (!ip) return { kind: 'allow' };
  const family = ipFamily(ip);
  if (!family) return { kind: 'allow' };

  if (bypassEnabled && ipMatchesCidrs(ip, bypassCidrs)) return { kind: 'allow' };

  const bound4 = host.ip4 ?? null;
  const bound6 = host.ip6 ?? null;
  const boundSame = family === 'ipv4' ? bound4 : bound6;

  if (!bound4 && !bound6) return { kind: 'bind', ip, family };
  if (boundSame === ip) return { kind: 'allow' };
  // The same family is bound to another address, or only the other family is
  // bound: roaming or an insecure host's open window may (re)bind it.
  if (host.allowRoamingIps === 1 || canRebindInsecureHost(host)) return { kind: 'bind', ip, family };
  return { kind: 'refuse', ip, family };
}

/**
 * Whether the host's IP binding would refuse a host request from `ip` right
 * now, by the same rule `authenticate` enforces, without binding anything.
 * The installer uses it to warn a host it is about to set up. Only the
 * caller's own address and family are returned, never the bound addresses.
 */
export function ipBindingRefusal(
  env: Pick<Env, 'AUTH_RUNNER_IP_BYPASS' | 'AUTH_RUNNER_BYPASS_SUBNETS'>,
  host: Host,
  ip: string | null,
): { seenIp: string; family: 'ipv4' | 'ipv6' } | null {
  const decision = decideIpBinding(host, ip, Boolean(env.AUTH_RUNNER_IP_BYPASS), parseBypassCidrs(env.AUTH_RUNNER_BYPASS_SUBNETS));
  return decision.kind === 'refuse' ? { seenIp: decision.ip, family: decision.family } : null;
}

/**
 * Force-delete (`DELETE /auth?force=1`) intentionally skips IP-binding and
 * reverse-DNS enforcement so a host can self-uninstall after its network
 * position changed. That bypass still needs a non-bypassable trail: flag
 * force deletes whose request IP doesn't match either bound address so a
 * leaked key used off-network to deregister a host doesn't go unnoticed.
 */
function logForceDeleteIpMismatch(req: FastifyRequest, host: Host, ip: string | null): void {
  const bound4 = host.ip4 ?? null;
  const bound6 = host.ip6 ?? null;
  if (!bound4 && !bound6) return;
  if (!ip || ip === bound4 || ip === bound6) return;
  req.log.warn(
    { hostId: host.id, fqdn: host.fqdn, ip, boundIp4: bound4, boundIp6: bound6 },
    'force delete used from an IP that does not match the bound IP',
  );
  wsPublisher.publish('host.force_delete_ip_mismatch', { id: host.id, fqdn: host.fqdn, ip });
}

/** One audit entry per host and cause in this time; the log keeps every refusal. */
const REFUSAL_AUDIT_EVERY_MS = 15 * 60_000;
const auditedRefusals = new WeakMap<Database, Map<string, number>>();

/**
 * The refusal names the host, the address the server saw and the bound
 * addresses in the server log, so an operator can tell a moved host or a
 * floating cluster address from a leaked key without capturing traffic. The
 * console's Logs page gets the same cause, without one entry per retry.
 */
function reportRefusal(db: Database, req: FastifyRequest, host: Host, ip: string | null, err: ApiError): void {
  const route = req.routeOptions?.url ?? null;
  req.log.warn(
    { hostId: host.id, fqdn: host.fqdn, ip, boundIp4: host.ip4 ?? null, boundIp6: host.ip6 ?? null, code: err.code, route },
    err.code === 'ip_mismatch'
      ? 'host request refused: source address does not match the bound IP'
      : `host request refused: ${err.message}`,
  );
  let audited = auditedRefusals.get(db);
  if (!audited) auditedRefusals.set(db, (audited = new Map()));
  const key = `${host.id}:${err.code}`;
  const now = Date.now();
  if (now - (audited.get(key) ?? -Infinity) < REFUSAL_AUDIT_EVERY_MS) return;
  audited.set(key, now);
  const details = JSON.stringify({ fqdn: host.fqdn, code: err.code, ip, route });
  // The refused request has no authority of its own, and its answer does not
  // wait for, or depend on, the entry.
  void withOwnerBackgroundScope(() =>
    appendAuditLog(db, { hostId: host.id, action: 'host.access_refused', details, createdAt: nowIso() }),
  ).catch((error: unknown) => {
    audited.delete(key);
    req.log.warn({ err: error, hostId: host.id }, 'could not record a refused host request');
  });
}

/**
 * `ip_family` and `seen_ip` name the refused request's own address family and
 * the source address the server saw -- the caller's own address, which a host
 * behind NAT or with floating cluster addresses cannot know otherwise -- so
 * the operator sees which address to expect. The body never reveals the bound
 * addresses or which family is bound.
 */
function ipMismatch(family: 'ipv4' | 'ipv6', ip: string): UnauthorizedError {
  return new UnauthorizedError('API key not allowed from this IP', 'ip_mismatch', { ip_family: family, seen_ip: ip });
}

async function bindIp(db: Database, host: Host, ip: string, family: 'ipv4' | 'ipv6'): Promise<Host> {
  const owner = ownerRuntimeFor(db);
  if (owner) {
    await mutateOwnerState(owner, { kind: 'host.ip.bind', principal: `host:${host.id}`, payload: { hostId: host.id, ip, family }, prepare(ctx) {
      const current = ctx.draft.table('hosts').get(host.id);
      if (!current || current.credentialLookupHash !== hashApiKey(host.apiKey) || current.status !== 'active') throw new UnauthorizedError('Host authority changed', 'invalid_api_key');
      const request = requestHost(current, host.apiKey); assertHostNotExpired(request);
      const same = family === 'ipv4' ? current.ip4 : current.ip6;
      if ((current.ip4 || current.ip6) && same !== ip && current.allowRoamingIps !== 1 && !canRebindInsecureHost(request)) throw ipMismatch(family, ip);
      const patch = family === 'ipv4' ? { ip4: ip, updatedAt: nowIso() } : { ip6: ip, updatedAt: nowIso() };
      ctx.draft.upsert('hosts', { ...current, ...patch });
      ctx.write(async tx => tx.update(hostsTable).set(patch).where(eq(hostsTable.id, host.id)));
      return null;
    } });
    const current = resolveOwnerHost(db, hashApiKey(host.apiKey), host.apiKey);
    if (!current) throw new UnauthorizedError('Host authority changed', 'invalid_api_key');
    return current;
  }
  const patch = family === 'ipv4' ? { ip4: ip, updatedAt: nowIso() } : { ip6: ip, updatedAt: nowIso() };
  await db.update(hostsTable).set(patch).where(eq(hostsTable.id, host.id));
  return family === 'ipv4'
    ? { ...host, ip4: ip, updatedAt: patch.updatedAt }
    : { ...host, ip6: ip, updatedAt: patch.updatedAt };
}

/**
 * An insecure host is admitted while its window is open (its own, a domain
 * allow or the fleet window), or while it holds an unexpired MCP session
 * token. The token is the authority a launch hands to its session for up to
 * eight hours, longer than the window; without it `cxx secret exec` and
 * `cxx project file`, which present the host key, would stop in the middle of
 * a running session. Nothing here extends an open window or asks an operator
 * for approval: no caller of these routes waits for an answer.
 */
async function admitInsecure(db: Database, insecure: InsecureWindowService, host: Host, ip: string | null): Promise<Host> {
  if (insecureWindowActive(host) || (await hasMcpSession(db, host.id))) return host;
  try {
    return await insecure.enforce(host, 'mcp', ip, { unattended: true });
  } catch (err) {
    if (err instanceof LockedError)
      throw new LockedError(
        "Insecure host access window is closed; open it on the host's page in the console or start a new session",
        'insecure_window_closed',
      );
    throw err;
  }
}

async function hasMcpSession(db: Database, hostId: number): Promise<boolean> {
  const owner = ownerRuntimeFor(db);
  if (owner)
    return owner.state.snapshot().table('mcpSessionTokens').by('hostId', hostId)
      .some((row) => Date.parse(row.expiresAt) > Date.now());
  const rows = await db.select({ id: mcpSessionTokens.id }).from(mcpSessionTokens)
    .where(and(eq(mcpSessionTokens.hostId, hostId), gt(mcpSessionTokens.expiresAt, nowIso()))).limit(1);
  return rows.length > 0;
}

function canRebindInsecureHost(host: Host): boolean {
  // IP authentication may use an existing grant, never create an approval or
  // slide a window. The authenticated route applies its own command policy.
  return host.secure !== 1 && insecureWindowActive(host);
}

/** How long `admit` reuses a confirmed name, so a run of MCP calls is one lookup. */
const REVERSE_DNS_FRESH_MS = 60_000;

async function enforceReverseDns(
  host: Host,
  ip: string | null,
  settings: SettingsService,
  snapshotDefault?: boolean,
  confirmedNames?: Map<string, number>,
): Promise<void> {
  if (!ip) return;
  const mode = host.reverseDnsMode;
  // Explicit host policy does not depend on the fleet default. Avoid a
  // settings query for every transport frame when the result cannot matter.
  const required = mode === 1 || (mode === null && (snapshotDefault ?? await settings.getFlag('reverse_dns_enabled', false)));
  if (!required) return;
  if (host.secure !== 1 && insecureWindowActive(host)) return;
  const now = Date.now();
  const name = `${host.fqdn} ${ip}`;
  if ((confirmedNames?.get(name) ?? 0) > now) return;
  try {
    await assertReverseDnsMatch(host.fqdn, ip);
  } catch {
    throw new UnauthorizedError('Reverse DNS check failed', 'reverse_dns_failed');
  }
  if (!confirmedNames) return;
  for (const [key, until] of confirmedNames) if (until <= now) confirmedNames.delete(key);
  confirmedNames.set(name, now + REVERSE_DNS_FRESH_MS);
}

function ipFamily(ip: string): 'ipv4' | 'ipv6' | null {
  if (net.isIPv4(ip)) return 'ipv4';
  if (net.isIPv6(ip)) return 'ipv6';
  return null;
}

function parseBypassCidrs(raw: string | undefined): ParsedBypassCidr[] {
  if (!raw || !raw.trim()) return [];
  const out: ParsedBypassCidr[] = [];
  for (const part of raw.split(',')) {
    const cidr = part.trim();
    if (!cidr) continue;
    try {
      const parsed = ipaddr.parseCIDR(cidr) as [ipaddr.IPv4 | ipaddr.IPv6, number];
      out.push({ range: parsed });
    } catch {
      // ignore bad entries
    }
  }
  return out;
}

function ipMatchesCidrs(ip: string, cidrs: ParsedBypassCidr[]): boolean {
  if (cidrs.length === 0) return false;
  try {
    const addr = ipaddr.parse(ip);
    for (const c of cidrs) {
      if (addr.kind() !== c.range[0].kind()) continue;
      if ((addr as ipaddr.IPv4).match(c.range as [ipaddr.IPv4, number])) return true;
    }
  } catch {
    return false;
  }
  return false;
}
