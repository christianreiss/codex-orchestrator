import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import {persistAuditLog} from './audit-log.js';
import { admissionInterestAt, pendingWithInterest } from '../control-plane/state/admission-interest.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../control-plane/state/rows.js';
import { adminAudit } from '../control-plane/state/admin.js';
import type { ManagedHost as Host } from '../control-plane/state/host-registration.js';
import type { Json } from '../control-plane/commands.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { insecureAgentGrants, insecureDomainAllows, versions } from '../db/schema.js';
import { supersedeAgentGrants } from './insecure-agent-grants.js';
import { randomUUID } from 'node:crypto';
import { isoOffsetSeconds, nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { NotFoundError, ValidationError, ConflictError } from '../http/errors.js';
import type { AdminEventsWriter } from './admin-events-writer.js';
import {
  clampInsecureMinutes,
  computeGraceUntil,
  DEFAULT_INSECURE_WINDOW_MINUTES,
  MAX_INSECURE_WINDOW_MINUTES,
} from './host-management.js';
import { SettingsService } from './settings.js';
import { clampFleetWindowMinutes, INSECURE_FLEET_WINDOW_KEY, readFleetWindow, type FleetWindowState } from './insecure-fleet-window.js';
import {
  insecureWindowActive,
  offeredWindowMinutes,
  PENDING_APPROVAL_TTL_MS,
  stalePendingReason,
} from './insecure-window.js';


/**
 * What an operator approval is worth: eight hours, the same grant the fleet
 * window hands out by default.
 *
 * Deliberately not the host's stored `insecure_window_minutes` (10 by default).
 * That number is the *sliding* window for unattended traffic — a host that keeps
 * talking keeps itself open ten minutes at a time. An approval is a different
 * act: a human looked at the request and said yes, and making them look again
 * ten minutes later is the behaviour that drove operators to open the fleet
 * window instead. `approve()` and `allowDomain()` also write this onto
 * `insecure_window_minutes`, so the subsequent slides in `enforce()` are eight
 * hours too rather than collapsing back to ten minutes on the next request.
 */
const APPROVAL_WINDOW_MINUTES = MAX_INSECURE_WINDOW_MINUTES;

/** Cap on how many sibling requests one domain allow resolves in a sweep. */
const DOMAIN_SWEEP_LIMIT = 200;

/** True when `fqdn` is `domain` itself or a subdomain of it. */
function fqdnMatchesDomain(fqdn: string | null | undefined, domain: string): boolean {
  if (typeof fqdn !== 'string') return false;
  const f = fqdn.toLowerCase().trim();
  if (!f) return false;
  if (f === domain) return true;
  const suffix = `.${domain}`;
  return f.endsWith(suffix) && f.length > suffix.length;
}

export interface InsecureWindowAdminOptions {
  db: Database;
  env: Env;
  events: AdminEventsWriter;
}

export interface InsecureRequestRow {
  id: number;
  host_id: number;
  fqdn: string;
  request_ip: string | null;
  requested_at: string;
  resolved_at: string | null;
  updated_at: string;
  status: string;
  /** The engine whose wrapper asked (recorded on the request; `codex` for older rows). */
  engine: string;
  /** When the request auto-denies if nobody answers it. */
  expires_at: string | null;
  /**
   * True once the requesting wrapper has polled again after opening it, i.e.
   * a human is parked on the approval box. One-shot headless calls stay false.
   */
  live: boolean;
}

export interface InsecureDomainAllowRow {
  id: number;
  domain: string;
  window_minutes: number;
  enabled_until: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InsecureWindowActor {
  admin_user_id: number;
  device_id: string;
}

/** The agent behind `host_insecure_enable` / `host_insecure_revoke`. */
export interface AgentGrantActor {
  host_id: number;
  agent_address: string;
  address_id: string;
  session_id: string;
}

export interface AgentGrantResult {
  host_id: number;
  /** Null when the call granted nothing (zero minutes). */
  grant_id: string | null;
  granted_minutes: number;
  /** The host's window deadline after the call. */
  enabled_until: string | null;
  /** The host's window deadline before the call. */
  previous_until: string | null;
  /** The host's stored sliding duration, which a grant never changes. */
  window_minutes: number | null;
}

export interface AgentRevokeResult {
  grant_id: string;
  host_id: number;
  revoked: true;
  /** False when nothing of the grant was left to take back. */
  window_changed: boolean;
  enabled_until: string | null;
}

export interface ActiveInsecureWindow {
  host_id: number;
  fqdn: string;
  enabled_until: string;
  /** An independent domain grant may reopen this host after disabling it. */
  domain_allow: string | null;
}

function parseDate(s: string | Date | null | undefined): Date | null {
  if (!s) return null;
  if (s instanceof Date) return Number.isNaN(s.getTime()) ? null : s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function expiresAt(requestedAt: string): string | null {
  const requested = parseDate(requestedAt);
  if (!requested) return null;
  return isoOffsetSeconds(PENDING_APPROVAL_TTL_MS / 1000, requested);
}

function normalizeDomainCandidate(domain: string | null | undefined): string | null {
  if (typeof domain !== 'string') return null;
  let normalized = domain.toLowerCase().trim();
  if (!normalized) return null;
  if (normalized.startsWith('*.')) normalized = normalized.slice(2);
  normalized = normalized.replace(/^\.+|\.+$/g, '');
  if (!normalized || !normalized.includes('.')) return null;
  if (/\s/.test(normalized)) return null;
  if (normalized.includes('..')) return null;
  return normalized;
}

function resolveParentDomain(fqdn: string | null | undefined): string | null {
  if (typeof fqdn !== 'string') return null;
  const trimmed = fqdn.toLowerCase().trim();
  if (!trimmed) return null;
  const parts = trimmed.split('.').filter((p) => p !== '');
  if (parts.length < 3) return null;
  return normalizeDomainCandidate(parts.slice(1).join('.'));
}

export class InsecureWindowAdminService {
  constructor(private readonly opts: InsecureWindowAdminOptions) {}

  private get db(): Database {
    return this.opts.db;
  }
  private get env(): Env {
    return this.opts.env;
  }

  private get settings(): SettingsService {
    this.settingsCache ??= new SettingsService(this.opts.db);
    return this.settingsCache;
  }
  private settingsCache: SettingsService | undefined;

  private async owned<T>(kind: string, payload: Record<string, unknown>, prepare: (ctx: OwnerMutationContext, publish: (type: string, payload: Record<string, unknown>) => void) => T, authorize?: (snapshot: OwnerStateSnapshot) => void): Promise<T> {
    const owner = ownerRuntimeFor(this.db);
    let result!: T; const events: Array<() => void> = [];
    await mutateOwnerState(owner, { kind, authorize, payload: JSON.parse(JSON.stringify(payload)) as Json, prepare(ctx) {
      result = prepare(ctx, (type, payload) => events.push(() => wsPublisher.publish(type, payload)));
      return () => JSON.parse(JSON.stringify(result ?? null)) as Json;
    } });
    for (const event of events) event();
    return result;
  }

  private ownedLog(ctx: OwnerMutationContext, hostId: number | null, action: string, details: Record<string, unknown>): void {
    ctx.write(async tx => persistAuditLog(tx, { hostId, action, details: JSON.stringify(details), createdAt: nowIso() }));
  }

  private ownedGrant(ctx: OwnerMutationContext, host: Host, minutes: number): Date {
    const now = Date.now(); const current = parseDate(host.insecureEnabledUntil)?.getTime() ?? 0;
    const until = new Date(Math.max(current, now) + minutes * 60_000);
    stageUpdate(ctx, 'hosts', host.id, { insecureEnabledUntil: until, insecureSessionRenewalBlocked: 0, insecureGraceUntil: this.grace(until, minutes), insecureWindowMinutes: minutes, updatedAt: nowIso() });
    supersedeAgentGrants(ctx, host.id);
    return until;
  }

  private grace(until: Date, minutes: number): Date | null {
    return computeGraceUntil(until, minutes, clampInsecureMinutes(this.env.INSECURE_GRACE_MINUTES, 60));
  }

  /**
   * Retire every pending request nobody should be asked about any more.
   *
   * Called on read by `listPending` and on a timer by the insecure worker —
   * the timer is what makes a request left open in an unattended dashboard
   * disappear, since nothing else reads it.
   */
  async sweepStaleRequests(): Promise<number> {
    const owner = ownerRuntimeFor(this.db);
    const stale = owner.state.snapshot().table('insecureAuthRequests').by('status', 'pending').some(req => {
      const host = owner.state.snapshot().hosts.get(req.hostId);
      return stalePendingReason(pendingWithInterest(owner, req)) || !host || host.secure === 1 || insecureWindowActive(host);
    });
    if (!stale) return 0;
    return this.owned('insecure.requests.expire', {}, (ctx, publish) => {
      let count = 0;
      for (const req of ctx.draft.table('insecureAuthRequests').by('status', 'pending')) {
        const host = ctx.draft.table('hosts').get(req.hostId);
        const reason = stalePendingReason(pendingWithInterest(owner, req)) ?? (!host || host.secure === 1 || insecureWindowActive(host) ? 'superseded' : null);
        if (!reason) continue;
        stageUpdate(ctx, 'insecureAuthRequests', req.id, { status: reason === 'timeout' ? 'denied' : 'expired', resolvedAt: nowIso(), updatedAt: nowIso() });
        const details = { host_id: req.hostId, fqdn: host?.fqdn ?? null, request_id: req.id, reason };
        this.ownedLog(ctx, req.hostId, 'admin.insecure.auto_denied', { ...details, ...(reason === 'timeout' ? { ttl_seconds: PENDING_APPROVAL_TTL_MS / 1000 } : {}) });
        adminAudit(ctx, 'insecure.denied', details, nowIso(), req.hostId); publish('insecure.denied', details); count++;
      }
      return count;
    });
  }

  // ────────── fleet-wide window ──────────

  /** Read-only view of the fleet window, for the admin summary and the UI. */
  async fleetWindowState(): Promise<FleetWindowState> {
    return readFleetWindow(this.settings);
  }

  /** Safe access projection; independent of daemon availability or engine. */
  async accessWindows(): Promise<{
    active_windows: ActiveInsecureWindow[];
    fleet_window: { open: boolean; enabled_until: string | null };
  }> {
    const now = Date.now();
    const [allHosts, domains, fleet] = await Promise.all([
      Promise.resolve(ownerRuntimeFor(this.db).state.snapshot().hosts.all().filter(host => !host.internalRole)),
      Promise.resolve(ownerRuntimeFor(this.db).state.snapshot().table('insecureDomainAllows').all()),
      this.fleetWindowState(),
    ]);
    const activeDomains = domains.filter((d) => d.revokedAt === null &&
      (d.enabledUntil === null || (parseDate(d.enabledUntil)?.getTime() ?? 0) > now));
    const active_windows = allHosts.flatMap((h) => {
      const until = parseDate(h.insecureEnabledUntil);
      if (h.secure === 1 || !until || until.getTime() <= now) return [];
      return [{
        host_id: Number(h.id), fqdn: h.fqdn, enabled_until: until.toISOString(),
        domain_allow: activeDomains.find((d) => fqdnMatchesDomain(h.fqdn, d.domain))?.domain ?? null,
      }];
    }).sort((a, b) => a.fqdn.localeCompare(b.fqdn) || a.host_id - b.host_id);
    return { active_windows, fleet_window: { open: fleet.open, enabled_until: fleet.until?.toISOString() ?? null } };
  }

  /**
   * Open (or re-set) the fleet window for `durationMinutes`.
   *
   * Re-opening replaces the deadline rather than adding to it, unlike the
   * per-host `enable()` which is deliberately additive: "until 17:00" has to
   * keep meaning 17:00 however many times an operator presses the button.
   */
  async openFleetWindow(durationMinutes: number | null): Promise<{
    until: Date;
    windowMinutes: number;
    hostsOpened: number;
    approvalsResolved: number;
  }> {
    const minutes = clampFleetWindowMinutes(durationMinutes ?? undefined);
    const raw = isoOffsetSeconds(minutes * 60);
    const until = new Date(raw);
    return this.owned('insecure.fleet.open', { minutes }, (ctx, publish) => {
      const at = nowIso(); const version = { name: INSECURE_FLEET_WINDOW_KEY, version: raw, updatedAt: at };
      ctx.draft.upsert('versions', version);
      ctx.write(async tx => tx.insert(versions).values(version).onDuplicateKeyUpdate({ set: { version: raw, updatedAt: at } }));
      let hostsOpened = 0; const approved: number[] = [];
      for (const host of ctx.draft.table('hosts').all()) {
        if (host.secure === 1) continue;
        stageUpdate(ctx, 'hosts', host.id, { insecureEnabledUntil: until, insecureGraceUntil: null, insecureSessionRenewalBlocked: 0, updatedAt: at });
        supersedeAgentGrants(ctx, host.id, at);
        publish('host.updated', { id: host.id }); hostsOpened++;
      }
      for (const req of ctx.draft.table('insecureAuthRequests').by('status', 'pending')) {
        stageUpdate(ctx, 'insecureAuthRequests', req.id, { status: 'approved', resolvedAt: at, updatedAt: at }); approved.push(req.id);
        this.ownedLog(ctx, req.hostId, 'admin.insecure.approval', { request_id: req.id, source: 'fleet_window' });
      }
      const details = { action: 'fleet_window_opened', enabled_until: raw, window_minutes: minutes, hosts_opened: hostsOpened, approvals_resolved: approved.length, cleared_request_ids: approved };
      this.ownedLog(ctx, null, 'admin.insecure.fleet_window_open', details); adminAudit(ctx, 'insecure.approval.changed', details);
      publish('insecure.approval.changed', { source: 'fleet_window_opened', enabled_until: raw, cleared_request_ids: approved });
      return { until, windowMinutes: minutes, hostsOpened, approvalsResolved: approved.length };
    });
  }

  /**
   * Close the fleet window and everything standing behind it.
   *
   * Order is load-bearing: sweep, then audit, then compare-and-delete the key.
   * The key is the retry token — while it survives, the next worker tick knows
   * work is owed, so a crash at any point recovers within one tick. Deleting
   * first would discard that token and could leave the fleet open indefinitely.
   *
   * The comparison elects a single closer. If it loses — an operator opened a fresh
   * window in the moment between our read and our sweep — the sweep just cleared
   * that new window's host stamps, so they are written back rather than left for
   * `enforce()` to repair one host at a time.
   */
  async closeFleetWindow(reason: 'manual' | 'expired', actor?: InsecureWindowActor): Promise<{
    closed: boolean;
    hosts: number;
    domains: number;
  }> {
    return this.owned('insecure.fleet.close', { reason, actor }, (ctx, publish) => {
      const raw = ctx.snapshot.setting(INSECURE_FLEET_WINDOW_KEY); const until = parseDate(raw);
      const now = Date.now(); const at = nowIso();
      // A queued expiry cannot revoke a newer grant.
      if (reason === 'expired' && (!until || until.getTime() > now)) return { closed: false, hosts: 0, domains: 0 };
      let hostCount = 0; let domainCount = 0;
      for (const host of ctx.draft.table('hosts').all()) {
        if (host.secure === 1) continue;
        const enabled = parseDate(host.insecureEnabledUntil)?.getTime() ?? 0; const grace = parseDate(host.insecureGraceUntil)?.getTime() ?? 0;
        if (reason === 'expired' && until && enabled > until.getTime() || enabled <= now && grace <= now) continue;
        stageUpdate(ctx, 'hosts', host.id, { insecureEnabledUntil: null, insecureGraceUntil: null, insecureSessionRenewalBlocked: reason === 'manual' ? 1 : 0, updatedAt: at });
        this.ownedLog(ctx, host.id, 'admin.host.insecure_disable', { fqdn: host.fqdn, source: `fleet_window_${reason}`, ...(actor ? { actor } : {}) });
        publish('host.updated', { id: host.id }); hostCount++;
      }
      for (const domain of ctx.draft.table('insecureDomainAllows').all()) {
        if (domain.revokedAt || domain.enabledUntil && (parseDate(domain.enabledUntil)?.getTime() ?? 0) <= now) continue;
        stageUpdate(ctx, 'insecureDomainAllows', domain.id, { enabledUntil: at, updatedAt: at }); domainCount++;
      }
      if (raw !== null) {
        ctx.draft.remove('versions', INSECURE_FLEET_WINDOW_KEY);
        ctx.write(async tx => tx.delete(versions).where(eq(versions.name, INSECURE_FLEET_WINDOW_KEY)));
        const details = { action: 'fleet_window_closed', reason, hosts_disabled: hostCount, domains_expired: domainCount, ...(actor ? { actor } : {}) };
        this.ownedLog(ctx, null, 'admin.insecure.fleet_window_close', { ...details, enabled_until: raw }); adminAudit(ctx, 'insecure.approval.changed', details);
        publish('insecure.approval.changed', { source: 'fleet_window_closed', reason });
      }
      return { closed: raw !== null, hosts: hostCount, domains: domainCount };
    });
  }

  /** Close the window if its deadline has passed. The worker's whole job. */
  async sweepIfLapsed(): Promise<boolean> {
    const state = await this.fleetWindowState();
    if (!state.lapsed) return false;
    const result = await this.closeFleetWindow('expired');
    return result.closed;
  }

  // ────────── enable / disable ──────────

  /**
   * An operator's enable; `actor` is a paired companion device's administrator
   * (audited like `disable`). Additive, and it stores the duration as the
   * host's sliding window. Agents use `agentGrant`, which does neither.
   */
  async enable(hostId: number, durationMinutes: number | null, actor?: InsecureWindowActor): Promise<Host> {
    const actorDetails = actor ? { actor } : {};
    return this.owned('insecure.host.enable', { hostId, durationMinutes, actor }, (ctx, publish) => {
      const host = ctx.draft.table('hosts').get(hostId);
      if (!host) throw new NotFoundError('Host not found');
      if (host.secure === 1) throw new ValidationError('Host is secure; insecure window not applicable');
      const fallback = offeredWindowMinutes(host) ?? DEFAULT_INSECURE_WINDOW_MINUTES;
      const minutes = clampInsecureMinutes(durationMinutes ?? fallback, fallback);
      const until = this.ownedGrant(ctx, host, minutes);
      const details = { host_id: hostId, fqdn: host.fqdn, enabled_until: until.toISOString(), window_minutes: minutes, ...actorDetails };
      this.ownedLog(ctx, hostId, 'admin.host.insecure_enable', details); adminAudit(ctx, 'insecure.requested', details, nowIso(), hostId);
      publish('insecure.approval.changed', { host_id: hostId, fqdn: host.fqdn, source: 'admin_enable' });
      return ctx.draft.table('hosts').get(hostId)!;
    });
  }

  /**
   * An agent's grant (`host_insecure_enable`). Bounded and leaves no trace on
   * the host's settings:
   *
   * - The deadline becomes `max(current, now + minutes)`: repeating a call never
   *   stacks past now + 480 minutes, and a grant never shortens a window.
   * - `insecure_window_minutes`, the sliding duration operators set, is not
   *   written. Host traffic still slides an open window by that stored value.
   * - Zero minutes grants nothing and writes nothing, not even the renewal fence.
   * - One live grant per agent and host: repeating extends it under the same id.
   *
   * The row keeps the window as it stood before the chain's first grant, which
   * is what `agentRevoke` restores. `authorize` rechecks the caller's bridge
   * inside the serialized command.
   */
  async agentGrant(hostId: number, durationMinutes: number | null, reason: string | null, actor: AgentGrantActor, authorize: (snapshot: OwnerStateSnapshot) => void): Promise<AgentGrantResult> {
    return this.owned('insecure.host.agent_grant', { hostId, durationMinutes, reason, actor }, (ctx, publish) => {
      const host = ctx.draft.table('hosts').get(hostId);
      if (!host) throw new NotFoundError('Host not found');
      if (host.secure === 1) throw new ValidationError('Host is secure; insecure window not applicable');
      const fallback = host.insecureWindowMinutes ?? DEFAULT_INSECURE_WINDOW_MINUTES;
      const minutes = clampInsecureMinutes(durationMinutes ?? fallback, fallback);
      const now = Date.now(); const at = nowIso();
      const before = parseDate(host.insecureEnabledUntil); const current = before?.getTime() ?? 0;
      const result: AgentGrantResult = { host_id: hostId, grant_id: null, granted_minutes: minutes, enabled_until: current > now ? before!.toISOString() : null, previous_until: current > now ? before!.toISOString() : null, window_minutes: host.insecureWindowMinutes ?? null };
      if (minutes === 0) return result;
      // A closed window ends the old chain: nothing of it is left to restore.
      const closed = current <= now;
      if (closed) for (const old of [...ctx.draft.table('insecureAgentGrants').by('hostId', hostId)]) stageDelete(ctx, 'insecureAgentGrants', old.id);
      const grantedUntil = new Date(now + minutes * 60_000).toISOString();
      const mine = closed ? undefined : [...ctx.draft.table('insecureAgentGrants').by('hostId', hostId)].find(row => row.grantorAddressId === actor.address_id && !row.revokedAt && !row.supersededAt);
      let grantId: string;
      if (mine) {
        grantId = mine.id;
        stageUpdate(ctx, 'insecureAgentGrants', mine.id, { grantorSessionId: actor.session_id, reason, grantedMinutes: minutes, grantedUntil: grantedUntil > mine.grantedUntil ? grantedUntil : mine.grantedUntil, updatedAt: at });
      } else {
        grantId = randomUUID();
        const row = { id: grantId, hostId, grantorHostId: actor.host_id, grantorAddressId: actor.address_id, grantorSessionId: actor.session_id, reason, grantedMinutes: minutes, grantedUntil, previousUntil: before?.toISOString() ?? null, previousGraceUntil: parseDate(host.insecureGraceUntil)?.toISOString() ?? null, previousRenewalBlocked: host.insecureSessionRenewalBlocked ? 1 : 0, supersededAt: null, revokedAt: null, createdAt: at, updatedAt: at };
        ctx.draft.upsert('insecureAgentGrants', row);
        ctx.write(async tx => { await tx.insert(insecureAgentGrants).values(row); });
      }
      const until = new Date(Math.max(current, Date.parse(grantedUntil)));
      if (until.getTime() !== current || host.insecureSessionRenewalBlocked)
        stageUpdate(ctx, 'hosts', hostId, { insecureEnabledUntil: until, insecureSessionRenewalBlocked: 0, insecureGraceUntil: this.grace(until, host.insecureWindowMinutes ?? DEFAULT_INSECURE_WINDOW_MINUTES), updatedAt: at });
      Object.assign(result, { grant_id: grantId, enabled_until: until.toISOString() });
      const details = { host_id: hostId, fqdn: host.fqdn, grant_id: grantId, reason, granted_minutes: minutes, enabled_until: result.enabled_until, previous_until: result.previous_until, window_minutes: result.window_minutes, source: 'secure_host', actor: { host_id: actor.host_id, agent_address: actor.agent_address, session_id: actor.session_id } };
      this.ownedLog(ctx, hostId, 'admin.host.insecure_enable', details); adminAudit(ctx, 'insecure.requested', details, at, hostId);
      publish('insecure.approval.changed', { host_id: hostId, fqdn: host.fqdn, source: 'agent_grant' });
      return result;
    }, authorize);
  }

  /**
   * Take back one's own grant (`host_insecure_revoke`). Only the granting agent
   * address may; anyone else gets the same 404 as an unknown id.
   *
   * The window falls back to the later of what stood before the chain's first
   * grant and the other live agent grants' own deadlines, and never grows; a
   * window that was already open keeps at least now + its stored duration. A
   * grant an operator act superseded is only marked revoked. Closing the window
   * restores the renewal fence an operator Disable had set. Idempotent.
   */
  async agentRevoke(grantId: string, actor: AgentGrantActor, authorize: (snapshot: OwnerStateSnapshot) => void): Promise<AgentRevokeResult> {
    return this.owned('insecure.host.agent_revoke', { grantId, actor }, (ctx, publish) => {
      const grant = ctx.draft.table('insecureAgentGrants').get(grantId);
      if (!grant || grant.grantorAddressId !== actor.address_id) throw new NotFoundError('Grant not found', 'insecure_grant_not_found');
      const host = ctx.draft.table('hosts').get(grant.hostId);
      const open = (until: Date | null) => until && until.getTime() > Date.now() ? until.toISOString() : null;
      const result: AgentRevokeResult = { grant_id: grantId, host_id: grant.hostId, revoked: true, window_changed: false, enabled_until: open(parseDate(host?.insecureEnabledUntil)) };
      if (grant.revokedAt) return result;
      const now = Date.now(); const at = nowIso();
      stageUpdate(ctx, 'insecureAgentGrants', grantId, { revokedAt: at, updatedAt: at });
      const current = parseDate(host?.insecureEnabledUntil)?.getTime() ?? 0;
      if (host && host.secure !== 1 && !grant.supersededAt && current > now) {
        // Within a chain the window only grows, so the chain's first grant is the
        // one with the earliest previous deadline; timestamps can tie, deadlines tell.
        const prior = (row: { previousUntil: string | null }) => Date.parse(row.previousUntil ?? '') || 0;
        const chain = [...ctx.draft.table('insecureAgentGrants').by('hostId', host.id)].filter(row => !row.supersededAt).sort((a, b) => prior(a) - prior(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        const base = chain[0]!;
        // A window already open before the chain slid on with host traffic the
        // grants never caused; it keeps what that slide holds (now + the stored
        // duration, never more than now), so a revoke is never an agent Disable.
        const stored = host.insecureWindowMinutes ?? DEFAULT_INSECURE_WINDOW_MINUTES;
        const wasOpen = prior(base) > Date.parse(base.createdAt);
        const keep = Math.max(prior(base), wasOpen ? Math.min(current, now + stored * 60_000) : 0, ...chain.filter(row => !row.revokedAt).map(row => Date.parse(row.grantedUntil) || 0));
        if (keep < current) {
          const until = keep > now ? new Date(keep) : null;
          const baseGrace = parseDate(base.previousGraceUntil);
          stageUpdate(ctx, 'hosts', host.id, until
            ? { insecureEnabledUntil: until, insecureGraceUntil: this.grace(until, stored), updatedAt: at }
            : { insecureEnabledUntil: null, insecureGraceUntil: baseGrace && baseGrace.getTime() > now ? baseGrace : null, insecureSessionRenewalBlocked: base.previousRenewalBlocked, updatedAt: at });
          Object.assign(result, { window_changed: true, enabled_until: until?.toISOString() ?? null });
        }
      }
      const details = { host_id: grant.hostId, fqdn: host?.fqdn ?? null, grant_id: grantId, superseded: grant.supersededAt !== null, window_changed: result.window_changed, enabled_until: result.enabled_until, source: 'secure_host', actor: { host_id: actor.host_id, agent_address: actor.agent_address, session_id: actor.session_id } };
      this.ownedLog(ctx, grant.hostId, 'admin.host.insecure_revoke', details); adminAudit(ctx, 'insecure.approval.changed', details, at, grant.hostId);
      publish('insecure.approval.changed', { host_id: grant.hostId, source: 'agent_revoke' });
      return result;
    }, authorize);
  }

  async disable(hostId: number, actor?: InsecureWindowActor): Promise<Host> {
    return this.owned('insecure.host.disable', { hostId, actor }, (ctx, publish) => {
      const host = ctx.draft.table('hosts').get(hostId);
      if (!host) throw new NotFoundError('Host not found');
      const fleet = parseDate(ctx.snapshot.setting(INSECURE_FLEET_WINDOW_KEY));
      if (fleet && fleet.getTime() > Date.now()) throw new ConflictError('Fleet insecure window is open; close it first', 'insecure_fleet_window_open');
      stageUpdate(ctx, 'hosts', hostId, { insecureEnabledUntil: null, insecureSessionRenewalBlocked: 1, insecureGraceUntil: null, updatedAt: nowIso() });
      const details = { host_id: hostId, fqdn: host.fqdn, action: 'disabled', ...(actor ? { actor } : {}) };
      this.ownedLog(ctx, hostId, 'admin.host.insecure_disable', details); adminAudit(ctx, 'insecure.approval.changed', details, nowIso(), hostId);
      publish('insecure.approval.changed', { host_id: hostId });
      return ctx.draft.table('hosts').get(hostId)!;
    });
  }

  // ────────── pending list ──────────

  async listPending(limit = 50): Promise<InsecureRequestRow[]> {
    await this.sweepStaleRequests();
    const cap = Math.min(Math.max(1, limit), 200);
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); const snapshot = owner.state.snapshot();
    return [...snapshot.table('insecureAuthRequests').by('status', 'pending')].sort((a,b) => a.id-b.id).slice(0,cap).map(row => ({ id: row.id, host_id: row.hostId, fqdn: snapshot.hosts.get(row.hostId)?.fqdn ?? '', request_ip: row.requestIp, requested_at: row.requestedAt, resolved_at: row.resolvedAt, updated_at: row.updatedAt, status: row.status, engine: row.engine, expires_at: expiresAt(row.requestedAt), live: admissionInterestAt(owner, row.id) !== undefined }));
  }

  // ────────── findRequest ──────────

  async approve(requestId: number, durationMinutes: number | null, audit?: Record<string, unknown>) {
    return this.owned('insecure.request.approve', { requestId, durationMinutes, audit }, (ctx, publish) => {
      const req = ctx.draft.table('insecureAuthRequests').get(requestId);
      if (!req) throw new NotFoundError('Request not found');
      if (req.status !== 'pending' || stalePendingReason(pendingWithInterest(ownerRuntimeFor(this.db), req))) throw new ConflictError('Request already resolved');
      const host = ctx.draft.table('hosts').get(req.hostId);
      if (!host) throw new NotFoundError('Host not found');
      if (host.secure === 1) throw new ValidationError('Host is secure; insecure window not applicable');
      const minutes = clampInsecureMinutes(durationMinutes ?? APPROVAL_WINDOW_MINUTES, APPROVAL_WINDOW_MINUTES);
      const until = this.ownedGrant(ctx, host, minutes); const fresh = ctx.draft.table('hosts').get(host.id)!;
      stageUpdate(ctx, 'insecureAuthRequests', requestId, { status: 'approved', resolvedAt: nowIso(), updatedAt: nowIso() });
      const details = { host_id: host.id, fqdn: host.fqdn, request_id: requestId };
      this.ownedLog(ctx, host.id, 'admin.host.insecure_enable', { ...details, enabled_until: until.toISOString(), window_minutes: minutes, source: 'approval' });
      this.ownedLog(ctx, host.id, 'admin.insecure.approval', details); adminAudit(ctx, 'insecure.approved', details, nowIso(), host.id);
      if (audit) adminAudit(ctx, 'companion.approval.resolved', { ...audit, request_id: requestId });
      publish('insecure.approved', { host_id: host.id, request_id: requestId });
      return { requestId, host: fresh, enabledUntil: until.toISOString(), graceUntil: fresh.insecureGraceUntil?.toISOString() ?? null, windowMinutes: minutes };
    });
  }

  async deny(requestId: number, audit?: Record<string, unknown>) {
    return this.owned('insecure.request.deny', { requestId, audit }, (ctx, publish) => {
      const req = ctx.draft.table('insecureAuthRequests').get(requestId);
      if (!req) throw new NotFoundError('Request not found');
      if (req.status !== 'pending' || stalePendingReason(pendingWithInterest(ownerRuntimeFor(this.db), req))) throw new ConflictError('Request already resolved');
      const host = ctx.draft.table('hosts').get(req.hostId); if (!host) throw new NotFoundError('Host not found');
      stageUpdate(ctx, 'insecureAuthRequests', requestId, { status: 'denied', resolvedAt: nowIso(), updatedAt: nowIso() });
      const details = { host_id: host.id, fqdn: host.fqdn, request_id: requestId };
      this.ownedLog(ctx, host.id, 'admin.insecure.denied', details); adminAudit(ctx, 'insecure.denied', details, nowIso(), host.id);
      if (audit) adminAudit(ctx, 'companion.approval.resolved', { ...audit, request_id: requestId });
      publish('insecure.denied', { host_id: host.id, request_id: requestId });
      return { requestId, host };
    });
  }

  // ────────── approve ──────────

  // ────────── deny ──────────

  // ────────── allow-domain (open window for the parent domain) ──────────

  /**
   * Allow a whole domain, and resolve every pending request it now covers.
   *
   * The sweep is the point. `enforce()`'s domain branch admits any host whose
   * FQDN matches an active allow, so the moment this row is written, every other
   * pending request under the same domain is already decided — leaving them in
   * the operator's list asks for clicks whose answer the gate has stopped
   * reading. The match uses the same suffix rule as `findActiveDomainAllow`
   * (see `fqdnMatchesDomain`), so the set the UI clears is exactly the set the
   * gate would wave through.
   *
   * `permanent` writes `enabled_until = NULL`, which `findActiveDomainAllow`
   * already treats as always-active. It is a separate flag rather than a
   * zero-minute duration because 0 is a legal window length meaning "closed",
   * and `window_minutes` still has a job here: it is how long a *host* window
   * stays open when the domain branch admits it.
   */
  async allowDomain(
    requestId: number,
    domainInput: string | null,
    durationMinutes: number | null,
    permanent = false,
  ): Promise<{
    requestId: number;
    host: Host;
    domain: InsecureDomainAllowRow;
    enabledUntil: string;
    graceUntil: string | null;
    windowMinutes: number;
    clearedRequestIds: number[];
  }> {
    return this.owned('insecure.domain.allow', { requestId, domainInput, durationMinutes, permanent }, (ctx, publish) => {
      const req = ctx.draft.table('insecureAuthRequests').get(requestId); if (!req) throw new NotFoundError('Request not found');
      if (req.status !== 'pending' || stalePendingReason(pendingWithInterest(ownerRuntimeFor(this.db), req))) throw new ConflictError('Request already resolved');
      const host = ctx.draft.table('hosts').get(req.hostId); if (!host) throw new NotFoundError('Host not found');
      if (host.secure === 1) throw new ValidationError('Host is secure; insecure window not applicable');
      const domain = normalizeDomainCandidate(domainInput) ?? resolveParentDomain(host.fqdn);
      if (!domain) throw new ValidationError('Domain must be a subdomain like cluster.example.com', { param: 'domain' });
      const fqdn = host.fqdn.toLowerCase().trim(); const suffix = '.' + domain;
      if (fqdn.length <= suffix.length || !fqdn.endsWith(suffix)) throw new ValidationError('Domain must be a parent of the host FQDN', { param: 'domain' });
      const minutes = clampInsecureMinutes(durationMinutes ?? APPROVAL_WINDOW_MINUTES, APPROVAL_WINDOW_MINUTES);
      const at = nowIso(); const enabled = permanent ? null : new Date(Date.now()+minutes*60_000).toISOString();
      const existing = ctx.draft.table('insecureDomainAllows').all().find(row => row.domain.toLowerCase() === domain.toLowerCase());
      const values = { domain, windowMinutes: minutes, enabledUntil: enabled, revokedAt: null, updatedAt: at, createdAt: existing?.createdAt ?? at };
      const allow: InsecureDomainAllowRow = { id: existing?.id ?? 0, domain, window_minutes: minutes, enabled_until: enabled, revoked_at: null, created_at: values.createdAt, updated_at: at };
      if (existing) stageUpdate(ctx, 'insecureDomainAllows', existing.id, values);
      else ctx.write(async tx => { const [inserted] = await tx.insert(insecureDomainAllows).values(values); allow.id = Number(inserted.insertId); ctx.draft.upsert('insecureDomainAllows', { ...values, id: allow.id }); });
      const until = this.ownedGrant(ctx, host, minutes); const fresh = ctx.draft.table('hosts').get(host.id)!;
      const clearedRequestIds: number[] = [];
      const candidates = [req, ...[...ctx.draft.table('insecureAuthRequests').by('status', 'pending')].filter(row => row.id !== requestId).sort((a,b) => a.id-b.id).slice(0, DOMAIN_SWEEP_LIMIT)];
      for (const candidate of candidates) {
        const sibling = ctx.draft.table('hosts').get(candidate.hostId);
        if (!sibling || sibling.secure === 1 || !fqdnMatchesDomain(sibling.fqdn, domain)) continue;
        if (candidate.id !== requestId) this.ownedGrant(ctx, sibling, minutes);
        stageUpdate(ctx, 'insecureAuthRequests', candidate.id, { status: 'approved', resolvedAt: at, updatedAt: at }); clearedRequestIds.push(candidate.id);
        this.ownedLog(ctx, sibling.id, 'admin.insecure.approval', { fqdn: sibling.fqdn, request_id: candidate.id, ...(candidate.id !== requestId ? { source: 'domain_sweep', domain } : {}) });
        this.ownedLog(ctx, sibling.id, 'admin.host.insecure_enable', { fqdn: sibling.fqdn, request_id: candidate.id, source: 'approval_domain', window_minutes: minutes, enabled_until: ctx.draft.table('hosts').get(sibling.id)!.insecureEnabledUntil!.toISOString() });
        if (candidate.id !== requestId) publish('host.updated', { id: sibling.id });
      }
      ctx.write(async tx => persistAuditLog(tx, { hostId: host.id, action: 'admin.insecure.domain_allow', createdAt: at, details: JSON.stringify({ fqdn: host.fqdn, domain, domain_id: allow.id, enabled_until: enabled, window_minutes: minutes, request_id: requestId }) }));
      adminAudit(ctx, 'insecure.domain.allowed', () => ({ host_id: host.id, fqdn: host.fqdn, domain, domain_id: allow.id, request_id: requestId, permanent, cleared_request_ids: clearedRequestIds }), at, host.id);
      // Publication reads the generated ID only after persistence finishes.
      const notification = { host_id: host.id, domain, get domain_id() { return allow.id; }, request_id: requestId, cleared_request_ids: clearedRequestIds };
      publish('insecure.domain.allowed', notification);
      return { requestId, host: fresh, domain: allow, enabledUntil: until.toISOString(), graceUntil: fresh.insecureGraceUntil?.toISOString() ?? null, windowMinutes: minutes, clearedRequestIds };
    });
  }

  // ────────── revoke domain ──────────

  async revokeDomain(allowId: number): Promise<InsecureDomainAllowRow> {
    return this.owned('insecure.domain.revoke', { allowId }, (ctx, publish) => {
      const allow = ctx.draft.table('insecureDomainAllows').get(allowId); if (!allow) throw new NotFoundError('Domain allow not found');
      const at = nowIso(); stageUpdate(ctx, 'insecureDomainAllows', allowId, { revokedAt: at, updatedAt: at });
      const details = { domain: allow.domain, domain_id: allowId };
      this.ownedLog(ctx, null, 'admin.insecure.domain_revoke', details); adminAudit(ctx, 'insecure.domain.revoked', details);
      publish('insecure.domain.revoked', { domain: allow.domain, id: allowId });
      return { id: allowId, domain: allow.domain, window_minutes: allow.windowMinutes, enabled_until: allow.enabledUntil, revoked_at: at, created_at: allow.createdAt, updated_at: at };
    });
  }
}
