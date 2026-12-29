import { observeAdmissionInterest, observeRescueStart, pendingWithInterest } from '../control-plane/state/admission-interest.js';
import { bindOwnerHostPrincipal, requestHost } from '../control-plane/state/admission.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { eq } from 'drizzle-orm';
import {
  hosts as hostsTable,
  insecureAuthRequests,
  insecureDomainAllows,
  type Host,
} from '../db/schema.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { ForbiddenError, LockedError } from '../http/errors.js';
import { isoOffsetSeconds } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { sha256Hex } from '../security/hash.js';
import { supersedeAgentGrants } from './insecure-agent-grants.js';
import { isRescueMediaHost } from './rescue-identity.js';
import { ENGINE_CODEX, type Engine } from '../util/engine.js';

/**
 * Tracks per-host insecure access
 * windows with sliding extension on each hit, grace period after closure,
 * domain-allow auto-extension, and the optional approval workflow.
 *
 * Window contract:
 *   - stored window minutes are clamped to [0, 480]; the default (when none
 *     is set on the host row) is 10 minutes.
 *   - hitting a still-open window pushes both `enabled_until` and the grace
 *     tail forward.
 *   - `store` is always admitted as a candidate after normal API-key, host,
 *     IP, and reverse-DNS authentication. It neither requires nor extends the
 *     retrieve window; runner validation still gates canonical persistence.
 *   - a matching `insecure_domain_allows` row opens the window automatically.
 *   - an open fleet window (`insecure-fleet-window.ts`) admits every insecure
 *     host and is checked before all of the above, so nothing below can shorten
 *     the fleet deadline or turn it into an approval prompt. The start of a
 *     rescue medium is the exception (`InsecureEnforceOptions.rescueEngine`).
 */

export const MIN_INSECURE_WINDOW_MINUTES = 0;
export const MAX_INSECURE_WINDOW_MINUTES = 480;
export const DEFAULT_INSECURE_WINDOW_MINUTES = 10;
/** Window a freshly registered insecure host gets to install and sync. */
export const PROVISIONING_WINDOW_MINUTES = 30;
const APPROVAL_DENY_COOLDOWN_SECONDS = 60;
/** After a restart, a rescue request that ended this recently is taken for one of the medium asking now. */
const RESCUE_RUN_MEMORY_MS = 30 * 60_000;

/** A pending approval auto-denies once it has been waiting this long. */
export const PENDING_APPROVAL_TTL_MS = 5 * 60_000;

/**
 * A pending approval nobody is waiting on any more.
 *
 * An interactive wrapper parked on the approval box re-hits `/auth` every five
 * seconds, and each hit stamps `updated_at` (see `enforce`). A request whose
 * stamp is older than this has lost its caller — the operator Ctrl-C'd, or it
 * came from a one-shot headless run — so approving it would grant a window
 * nobody asked to use. Six missed polls is the margin for a slow network.
 */
export const PENDING_HEARTBEAT_TTL_MS = 30_000;

/** Why a pending request stopped being worth an operator's decision. */
export type StalePendingReason = 'timeout' | 'abandoned';

/**
 * Classify a pending request as live (`null`) or stale.
 *
 * `timeout` outranks `abandoned`: a request that sat the full TTL is recorded
 * as denied (and so starts the deny cooldown) whether or not its caller is
 * still polling, exactly as before the heartbeat existed.
 */
export function stalePendingReason(
  req: { status: string; requestedAt: string; updatedAt: string },
  nowMs: number = Date.now(),
): StalePendingReason | null {
  if (req.status !== 'pending') return null;
  const requested = parseDate(req.requestedAt);
  if (requested && nowMs - requested.getTime() >= PENDING_APPROVAL_TTL_MS) return 'timeout';
  const seen = parseDate(req.updatedAt) ?? requested;
  if (seen && nowMs - seen.getTime() >= PENDING_HEARTBEAT_TTL_MS) return 'abandoned';
  return null;
}

export type InsecureCommand = 'auth' | 'store' | 'retrieve' | 'mcp' | 'host_lane_get' | 'host_lane_set' | string;

/**
 * True while the host's allowed window is open. This is the read-only view of
 * the window: unlike `enforce`, it neither slides `insecure_enabled_until` nor
 * opens an approval request, so a polling caller cannot hold its own window
 * open forever. Callers that authorize per operation (Agent Messaging) use
 * this; callers that represent real host traffic use `enforce`.
 *
 * The window is `insecure_enabled_until` only. `insecure_grace_until` is a
 * separate tail used by the auth lane and does not grant access here.
 */
export function insecureWindowActive(host: Pick<Host, 'insecureEnabledUntil'>): boolean {
  return insecureWindowActiveAt(host, Date.now());
}

export function insecureWindowActiveAt(host: Pick<Host, 'insecureEnabledUntil'>, now: number): boolean {
  const until = host.insecureEnabledUntil;
  if (!until) return false;
  const ms = until instanceof Date ? until.getTime() : new Date(until).getTime();
  return Number.isFinite(ms) && ms > now;
}

export interface InsecureWindowService {
  /**
   * Ensures the host is currently allowed to make insecure-mode requests.
   * Mutates `insecure_enabled_until` to slide the window on a hit. Returns
   * the (possibly refreshed) host row.
   */
  enforce(host: Host, command: InsecureCommand, requestIp?: string | null, options?: InsecureEnforceOptions): Promise<Host>;
}

/**
 * `unattended` marks traffic no human is waiting on: a communicator's own
 * scheduled resync or a running session's lease heartbeat. It is admitted while
 * the window (or a domain/fleet allow) is open, exactly like attended traffic,
 * but with the window closed it is refused without opening an approval request
 * or registering waiter interest. Nobody could answer such a request, and a
 * background loop retrying it every minute turned into an operator popup and
 * companion push every minute (web01, 2026-11-05).
 */
export interface InsecureEnforceOptions {
  unattended?: boolean;
  /**
   * A rescue medium's `start` for this engine (`POST /rescue/v1/session`).
   * One launcher asks once and exits, so the request counts as waited for from
   * its first hit until it times out. Another asks every ten seconds for as long
   * as the medium runs, also with nobody in front of it, so a denied or
   * unanswered request is the only one of that run: the next one needs a medium
   * that was silent for two minutes (`observeRescueStart`).
   *
   * A medium can be lost, so only the host's own window admits it: a stored
   * fleet window or domain rule, opened for other hosts, does not.
   */
  rescueEngine?: Engine;
}

const unattendedRefusal = () => new LockedError('Insecure host approval pending', 'insecure_pending');

export interface InsecureWindowDeps {
  db: Database;
  env: Env;
}

export function createInsecureWindowService(deps: InsecureWindowDeps): InsecureWindowService {
  const { db, env } = deps;
  /** When the caller of this request counts as last seen. */
  const seenAt = (request: { requestedAt: string }, options: InsecureEnforceOptions, now: number) =>
    options.rescueEngine ? timeoutOf(request) : now;

  return {
    async enforce(host, command, requestIp = null, options = {}) {
      const owner = ownerRuntimeFor(db);
      owner.assertOwner();
      const admitted = owner.state.snapshot().hosts.get(host.id);
      if (!admitted || admitted.credentialLookupHash !== sha256Hex(host.apiKey)) throw new ForbiddenError('Host credentials changed', 'invalid_api_key');
      if (admitted.secure === 1 || command === 'store') return requestHost(admitted, host.apiKey);
      const waiting = owner.state.snapshot().table('insecureAuthRequests').by('hostId', host.id).find(row => row.status === 'pending');
      const ownWindowOnly = options.rescueEngine !== undefined;
      const activeDomain = !ownWindowOnly && owner.state.snapshot().table('insecureDomainAllows').all().some(row => !row.revokedAt && (!row.enabledUntil || (parseDate(row.enabledUntil)?.getTime() ?? 0) > Date.now()) && (admitted.fqdn.toLowerCase() === row.domain.toLowerCase() || admitted.fqdn.toLowerCase().endsWith('.' + row.domain.toLowerCase())));
      const fleetActive = !ownWindowOnly && (parseDate(owner.state.snapshot().setting('insecure_fleet_window_until'))?.getTime() ?? 0) > Date.now();
      // What a rescue medium asked before this run of starts does not answer for it.
      const rescueSince = !ownWindowOnly ? 0 : observeRescueStart(owner, host.id, Date.now(), () => {
        const last = latestRequest(owner.state.snapshot().table('insecureAuthRequests').by('hostId', host.id));
        return last && ['pending', 'denied'].includes(last.status) && Date.now() - endOf(last) < RESCUE_RUN_MEMORY_MS ? 0 : Date.now();
      });
      if (options.unattended && !insecureWindowActive(admitted) && !activeDomain && !fleetActive) throw unattendedRefusal();
      if (waiting && !insecureWindowActive(admitted) && !activeDomain && !fleetActive && !stalePendingReason(pendingWithInterest(owner, waiting))) {
        if (observeAdmissionInterest(owner, waiting.id, seenAt(waiting, options, Date.now()))) wsPublisher.publish('insecure.requested', { host_id: host.id, fqdn: admitted.fqdn, request_id: waiting.id, live: true });
        throw new LockedError('Insecure host approval pending', 'insecure_pending');
      }
      let denied = false; const notifications: Array<() => void> = [];
      await mutateOwnerState(owner, { kind: 'host.insecure.admit', payload: { hostId: host.id, command, requestIp }, prepare(ctx) {
        const current = ctx.draft.table('hosts').get(host.id);
        if (!current || current.credentialLookupHash !== sha256Hex(host.apiKey)) throw new ForbiddenError('Host credentials changed', 'invalid_api_key');
        if (current.secure === 1) return null;
        const now = new Date(); const at = now.toISOString();
        const updateHost = (until: Date, grace: Date | null) => {
          const patch = { insecureEnabledUntil: until, insecureGraceUntil: grace, updatedAt: at };
          ctx.draft.upsert('hosts', { ...current, ...patch });
          ctx.write(async tx => tx.update(hostsTable).set(patch).where(eq(hostsTable.id, current.id)));
        };
        const fleetUntil = ownWindowOnly ? null : parseDate(ctx.snapshot.setting('insecure_fleet_window_until'));
        const enabled = parseDate(current.insecureEnabledUntil);
        if (fleetUntil && fleetUntil > now) {
          if (!enabled || enabled < fleetUntil) updateHost(fleetUntil, null);
          return null;
        }
        const minutes = clampWindow(current.insecureWindowMinutes);
        if (enabled && enabled > now) {
          const until = new Date(Math.max(enabled.getTime(), now.getTime() + minutes * 60_000));
          const grace = computeGrace(until, minutes, env);
          if (until.getTime() !== enabled.getTime() || parseDate(current.insecureGraceUntil)?.getTime() !== grace?.getTime()) updateHost(until, grace);
          return null;
        }
        const fqdn = current.fqdn.toLowerCase();
        const domain = ownWindowOnly ? undefined : ctx.draft.table('insecureDomainAllows').all().find(row => {
          const deadline = parseDate(row.enabledUntil); const suffix = row.domain.toLowerCase();
          return !row.revokedAt && (!row.enabledUntil || deadline && deadline > now) && Boolean(suffix) && (fqdn === suffix || fqdn.endsWith('.' + suffix));
        });
        if (domain) {
          const until = new Date(now.getTime() + minutes * 60_000); updateHost(until, computeGrace(until, minutes, env));
          supersedeAgentGrants(ctx, current.id, at);
          // Use slides a rule that has an end; one without (permanent) stays without.
          if (domain.enabledUntil) {
            const patch = { enabledUntil: isoLocalAtom(new Date(now.getTime() + clampWindow(domain.windowMinutes) * 60_000)), updatedAt: at };
            ctx.draft.upsert('insecureDomainAllows', { ...domain, ...patch });
            ctx.write(async tx => tx.update(insecureDomainAllows).set(patch).where(eq(insecureDomainAllows.id, domain.id)));
          }
          notifications.push(() => wsPublisher.publish('insecure.domain.allowed', { host_id: current.id, fqdn: current.fqdn, domain: domain.domain }));
          return null;
        }
        const pending = ctx.draft.table('insecureAuthRequests').by('hostId', current.id).find(row => row.status === 'pending');
        if (pending) {
          const stale = stalePendingReason(pendingWithInterest(owner, pending), now.getTime());
          if (stale) {
            const patch = { status: stale === 'timeout' ? 'denied' : 'expired', resolvedAt: at, updatedAt: at };
            ctx.draft.upsert('insecureAuthRequests', { ...pending, ...patch });
            ctx.write(async tx => tx.update(insecureAuthRequests).set(patch).where(eq(insecureAuthRequests.id, pending.id)));
            notifications.push(() => wsPublisher.publish('insecure.denied', { host_id: current.id, fqdn: current.fqdn, request_id: pending.id, reason: stale }));
            if (stale === 'timeout' && !options.rescueEngine) { denied = true; return null; }
          } else {
            const first = observeAdmissionInterest(owner, pending.id, seenAt(pending, options, now.getTime()));
            if (first) notifications.push(() => wsPublisher.publish('insecure.requested', { host_id: current.id, fqdn: current.fqdn, request_id: pending.id, live: true }));
            return 'pending';
          }
        }
        const latest = latestRequest(ctx.draft.table('insecureAuthRequests').by('hostId', current.id));
        const resolved = latest && (options.rescueEngine ? endOf(latest) : parseDate(latest.resolvedAt)?.getTime());
        if (latest?.status === 'denied' && resolved && (now.getTime()-resolved < APPROVAL_DENY_COOLDOWN_SECONDS*1000 || options.rescueEngine && resolved >= rescueSince)) { denied = true; return null; }
        // Stored as seen until it times out, a rescue request also outlives a restart of this server.
        const updatedAt = options.rescueEngine ? new Date(timeoutOf({ requestedAt: at })).toISOString() : at;
        const values = { hostId: current.id, status: 'pending', requestIp: requestIp ? requestIp.slice(0,64) : null, requestedAt: at, updatedAt, resolvedAt: null, engine: options.rescueEngine ?? ENGINE_CODEX };
        let requestId = 0;
        ctx.write(async tx => {
          const [inserted] = await tx.insert(insecureAuthRequests).values(values);
          requestId = Number(inserted.insertId);
          ctx.draft.upsert('insecureAuthRequests', { ...values, id: requestId });
        });
        notifications.push(() => {
          if (options.rescueEngine) observeAdmissionInterest(owner, requestId, seenAt(values, options, now.getTime()));
          wsPublisher.publish('insecure.requested', { host_id: current.id, fqdn: current.fqdn, command, ...(options.rescueEngine ? { request_id: requestId, live: true } : {}) });
        });
        return 'pending';
      } });
      for (const notify of notifications) notify();
      if (denied) throw new ForbiddenError('Insecure host approval denied', 'insecure_denied');
      const current = owner.state.snapshot().hosts.get(host.id)!;
      if (current.secure === 1 || insecureWindowActiveAt(current, Date.now())) { const admittedHost = requestHost(current, host.apiKey); bindOwnerHostPrincipal(db, admittedHost,true); return admittedHost; }
      throw new LockedError('Insecure host approval pending', 'insecure_pending');
    },
  };
}

/**
 * The window length an operator is offered for a host: its stored one. A rescue
 * medium always gets the whole eight hours, because its launcher ends the
 * running session as soon as the window closes, in the middle of a recovery.
 */
export function offeredWindowMinutes(host: Pick<Host, 'fqdn' | 'secure' | 'vip' | 'insecureWindowMinutes'>): number | null {
  return isRescueMediaHost(host) ? MAX_INSECURE_WINDOW_MINUTES : host.insecureWindowMinutes;
}

/** Window length in minutes, clamped to [0, 480]; the stored default when unset. */
export function clampInsecureMinutes(n: number | null | undefined, fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.trunc(n) : fallback;
  if (v < MIN_INSECURE_WINDOW_MINUTES) return MIN_INSECURE_WINDOW_MINUTES;
  if (v > MAX_INSECURE_WINDOW_MINUTES) return MAX_INSECURE_WINDOW_MINUTES;
  return v;
}

export function computeGraceUntil(
  enabledUntil: Date | null,
  windowMinutes: number,
  graceMinutes: number,
): Date | null {
  if (!enabledUntil) return null;
  if (windowMinutes <= 0) return null;
  if (graceMinutes <= 0) return null;
  return new Date(enabledUntil.getTime() + graceMinutes * 60_000);
}

const timeoutOf = (request: { requestedAt: string }) => Date.parse(request.requestedAt) + PENDING_APPROVAL_TTL_MS;

/** When a request stopped waiting: answered, or timed out, however late that was noticed. */
const endOf = (request: { requestedAt: string; resolvedAt: string | null }) =>
  Math.min(parseDate(request.resolvedAt)?.getTime() ?? Infinity, timeoutOf(request));

const latestRequest = <T extends { requestedAt: string }>(requests: readonly T[]): T | undefined =>
  [...requests].sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt))[0];

const clampWindow = (v: number | null | undefined) => clampInsecureMinutes(v, DEFAULT_INSECURE_WINDOW_MINUTES);

const computeGrace = (enabledUntil: Date, windowMinutes: number, env: Env) =>
  computeGraceUntil(enabledUntil, windowMinutes, clampInsecureMinutes(env.INSECURE_GRACE_MINUTES, 60));

function parseDate(v: Date | string | null | undefined): Date | null {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isoLocalAtom(d: Date): string {
  return isoOffsetSeconds(0, d);
}

