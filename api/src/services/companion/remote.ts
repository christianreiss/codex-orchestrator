import { daemonSessionDeliverable } from '../host-daemon/standing.js';
import { addOwnerResponseProof, ownerRuntimeFor, mutateOwnerState } from '../../control-plane/state/runtime.js';
import { stageDelete } from '../../control-plane/state/rows.js';
import { and, asc, desc, eq, gt, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { RouteContext } from '../../routes/index.js';
import {
  agentEvents,
  companionDaemonFollows,
  companionFollows,
  hosts as hostsTable,
  hostDaemons,
  hostDaemonPortalBindings,
  hostDaemonSessions,
  hostDaemonOperations,
} from '../../db/schema.js';
import { HostDaemonService } from '../host-daemon/service.js';
import { activeHostEngines, assertHostEngineEnabled } from '../host-engine-policy.js';
import { createAgentPortalService } from '../agent-portal.js';
import { needsOperator } from '../agent-portal/owned.js';
import { readFleetEngineState } from '../engine-switch.js';
import { isEngine, type Engine } from '../../util/engine.js';
import { isInternalHost, visibleHost } from '../internal-hosts.js';
import { hostPresenceViews } from '../host-presence.js';
import { insecureWindowActive } from '../insecure-window.js';
import { readFleetWindow } from '../insecure-fleet-window.js';
import { SettingsService } from '../settings.js';
import { ForbiddenError, ServiceUnavailableError } from '../../http/errors.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { decrypt } from '../../security/secret-box.js';
import { DAEMON_PERMISSION_MODES, permissionModesFor } from '../host-daemon/permission-mode.js';

export const companionStartSchema = z
  .object({
    host_id: z.number().int().positive(),
    engine: z.enum(['codex', 'claude', 'grok', 'kimi']),
    cwd: z.string().max(1024).optional(),
    title: z.string().trim().max(160).default(''),
    task: z.string().trim().max(32768).default(''),
    client_message_id: z.guid(),
    // C7: `plan` runs every turn in native plan mode until the plan is approved.
    permission_mode: z.enum(DAEMON_PERMISSION_MODES).optional(),
  })
  .strict()
  .refine((body) => body.permission_mode !== 'plan' || body.task.length > 0, {
    path: ['task'],
    message: 'Plan mode needs a task to plan',
  });

export function contactPrompt(task: string): string {
  return `This session was started by the operator from the Android companion. Confirm your managed identity with agent_self and use agent_session_name for a concise task title. Send a real greeting to the operator through cxx portal say --text with your current name and readiness, and include --summary (one sentence, at most 160 characters). ${task ? 'Then handle the operator task below. Send your result or question through cxx portal say or cxx portal ask, including --summary.' : 'Only establish contact. Do not inspect or change project files and do not begin any other work. After the greeting, end this turn; the host daemon can resume this same native transcript when the operator sends an instruction.'}${task ? `\n\nOperator task:\n${task}` : ''}`;
}

/** Daemon health reasons a host card passes through unchanged; anything else is `daemon_error`. */
const HOST_CARD_REASONS = [
  'installation_pending',
  'heartbeat_expired',
  'reconnecting',
  'service_user_mismatch',
  'no_engine_ready',
  'engines_partially_ready',
  'busy',
  'host_access_blocked',
  'insecure_window_closed',
  'messaging_or_api_disabled',
];
/** The fleet view (`?view=fleet`) also passes `migration_pending` through. */
const FLEET_REASONS = [...HOST_CARD_REASONS, 'migration_pending'];
const allowReasons = (reasons: string[], allowed: string[]) =>
  reasons.map((reason) => (allowed.includes(reason) ? reason : 'daemon_error'));

export type FleetHostStatus = 'ready' | 'busy' | 'setting_up' | 'offline' | 'problem' | 'no_remote_start';

/**
 * One status word per fleet host, first match wins:
 * an inactive host or a failed daemon view is `problem`; a host without an
 * enabled daemon (none configured, switched off or past its timed deadline)
 * is `offline` without a live connection, else `no_remote_start`. With a daemon:
 * a configuration fault (blocked, messaging/API off, wrong service user) is
 * `problem`; a disconnected daemon is `offline`, or `problem` while the host
 * itself is still connected; an install or migration in progress is
 * `setting_up`; a daemon error or no ready engine is `problem`; a closed
 * insecure window is `no_remote_start`; no free slot is `busy`; a startable
 * host is `ready`; anything else is `no_remote_start`.
 */
export function fleetHostStatus(host: {
  active: boolean;
  online: boolean;
  degraded?: boolean;
  /** The fleet-allowlisted daemon health reasons. */
  reasons: string[];
  daemon: { startable: boolean; slots_free: number } | null;
}): FleetHostStatus {
  if (!host.active || host.degraded) return 'problem';
  const daemon = host.daemon;
  if (!daemon) return host.online ? 'no_remote_start' : 'offline';
  const has = (...codes: string[]) => host.reasons.some((reason) => codes.includes(reason));
  if (has('host_access_blocked', 'messaging_or_api_disabled', 'service_user_mismatch')) return 'problem';
  if (has('reconnecting', 'heartbeat_expired')) return host.online ? 'problem' : 'offline';
  if (has('installation_pending', 'migration_pending')) return 'setting_up';
  if (has('daemon_error', 'no_engine_ready')) return 'problem';
  if (has('insecure_window_closed')) return 'no_remote_start';
  if (has('busy') || daemon.slots_free <= 0) return 'busy';
  return daemon.startable ? 'ready' : 'no_remote_start';
}

/**
 * The resumable/live distinction of a projected daemon conversation (S5 `liveness`).
 * `sleeping`: idle or waiting, resumable on a startable host, wakes on a message.
 */
export function daemonLiveness(presence: string, resumable: boolean): 'live' | 'sleeping' | 'offline' | 'ended' {
  if (presence === 'ended') return 'ended';
  if (resumable) return 'sleeping';
  return ['working', 'listening', 'idle'].includes(presence) ? 'live' : 'offline';
}

/**
 * A daemon session sleeps (`liveness: 'sleeping'`): idle or waiting (a standing
 * agent in any resting state, host-daemon/standing.ts), with an
 * agent address, a bound Portal session that has an upstream session id, and
 * a startable host that offers its engine. The console's `daemonSleeping`
 * (frontend lib/agents/daemon.ts) applies the same rule.
 */
export function daemonResumable(
  row: { status: string; addressId: string | null; engine: string; standingName?: string | null },
  bound: Record<string, unknown> | undefined,
  host: { startable: boolean; engines: string[] } | undefined,
): boolean {
  return (
    daemonSessionDeliverable(row) &&
    !!row.addressId &&
    !!bound?.upstream_session_id &&
    !!host?.startable &&
    host.engines.includes(row.engine)
  );
}

/**
 * The admin snapshot's `sleeping` overlay: a Portal session bound to a
 * resumable daemon session is listed as sleeping, whatever its own connection
 * says (after the CLI exits it reads offline or ended, yet a message wakes
 * it). Overview, the Agents rail badge and Chatty's starters count the same
 * rows as the Agents list this way. Daemon sessions of every operator count,
 * as in the console's host-daemon list.
 */
export async function withSleepingLiveness<T extends Record<string, unknown>>(ctx: RouteContext, sessions: T[]): Promise<T[]> {
  if (!sessions.length) return sessions;
  try {
    return await overlaySleeping(ctx, sessions);
  } catch {
    // The overlay only refines the listing; a failing daemon read never hides the snapshot.
    return sessions;
  }
}
async function overlaySleeping<T extends Record<string, unknown>>(ctx: RouteContext, sessions: T[]): Promise<T[]> {
  const owner = ownerRuntimeFor(ctx.db); owner?.assertOwner();
  const rows = owner
    ? owner.state.snapshot().table('hostDaemonSessions').all()
    : await ctx.db.select().from(hostDaemonSessions);
  const candidates = rows.filter((row) => row.sessionId && daemonSessionDeliverable(row) && row.addressId);
  if (!candidates.length) return sessions;
  const hosts = await new CompanionRemote(ctx).hosts();
  const byId = new Map(sessions.map((s) => [String(s.id), s]));
  const sleeping = new Set(
    candidates
      .filter((row) => daemonResumable(row, byId.get(row.sessionId!), hosts.find((h) => h.host_id === row.hostId)))
      .map((row) => row.sessionId!),
  );
  return sleeping.size
    ? sessions.map((s) => (sleeping.has(String(s.id)) ? { ...s, liveness: 'sleeping' } : s))
    : sessions;
}

export function hostStartable(host: {
  health: { reasons: string[] };
  engines: string[];
  free_slots: number;
}): boolean {
  return (
    host.engines.length > 0 &&
    host.free_slots > 0 &&
    host.health.reasons.every((r) => r === 'engines_partially_ready')
  );
}

/** Device-facing projections only. No runtime credentials or operation output in host cards. */
export class CompanionRemote {
  readonly daemon: HostDaemonService;
  constructor(private readonly ctx: RouteContext) {
    this.daemon = new HostDaemonService(ctx);
  }
  /** Ordinary fleet hosts: no server-owned (internal) host, no expired temporary host. */
  private async visibleHosts() {
    const owner = ownerRuntimeFor(this.ctx.db); owner?.assertOwner();
    const rows = owner
      ? owner.state.snapshot().hosts.all().filter((row) => !isInternalHost(row))
      : await this.ctx.db.select().from(hostsTable).where(visibleHost);
    const now = Date.now();
    return rows.filter((row) => !row.expiresAt || Date.parse(row.expiresAt) > now);
  }
  async hosts() {
    const owner = ownerRuntimeFor(this.ctx.db); owner?.assertOwner();
    const rows = owner ? owner.state.snapshot().table('hostDaemons').all() : await this.ctx.db.select().from(hostDaemons);
    const visible = new Set((await this.visibleHosts()).map((host) => host.id));
    return Promise.all(
      rows
        .filter((r) => r.settings.enabled && visible.has(r.hostId))
        .map(async (r) => {
          const view = await this.daemon.view(r.hostId);
          const used = view.sessions.filter((s) =>
            ['queued', 'running', 'stopping'].includes(s.status),
          ).length;
          const host = {
            host_id: view.host_id,
            fqdn: view.fqdn,
            default_cwd: view.default_cwd,
            access: view.access,
            engines: view.engines,
            // Per engine: the permission modes a start on this host accepts.
            permission_modes: Object.fromEntries(
              view.engines.map((engine) => [engine, permissionModesFor(engine, view.permission_mode_version)]),
            ),
            health: {
              ...view.health,
              used_slots: used,
              reasons: allowReasons(view.health.reasons, HOST_CARD_REASONS),
            },
            free_slots: Math.max(0, view.max_parallel - used),
          };
          // `view` reports a timed daemon past its deadline as not enabled (as in the fleet view).
          return { ...host, startable: view.enabled && hostStartable(host) };
        }),
    );
  }
  /**
   * `GET /hosts?view=fleet`: every visible host, with or without a daemon.
   * One host's failing daemon view degrades that host only.
   * `pendingByHost` is null when the caller may not see host-access requests.
   */
  async fleet(pendingByHost: Map<number, number> | null) {
    const owner = ownerRuntimeFor(this.ctx.db); owner?.assertOwner();
    const [rows, daemonRows, fleetEngines, fleetWindow] = await Promise.all([
      this.visibleHosts(),
      owner ? Promise.resolve(owner.state.snapshot().table('hostDaemons').all()) : this.ctx.db.select().from(hostDaemons),
      readFleetEngineState(this.ctx.db),
      readFleetWindow(new SettingsService(this.ctx.db)),
    ]);
    const presence = await hostPresenceViews(this.ctx.db, rows);
    const daemons = new Map(daemonRows.map((row) => [row.hostId, row]));
    const fleetUntil = fleetWindow.open && fleetWindow.until ? fleetWindow.until.toISOString() : null;
    const hosts = await Promise.all(
      [...rows]
        .sort((a, b) => a.fqdn.localeCompare(b.fqdn) || a.id - b.id)
        .map(async (row) => {
          const active = row.status === 'active';
          const online = presence.get(row.id)?.presence === 'online';
          let degraded = false;
          let daemon: {
            state: string; slots_total: number; slots_free: number; sessions_running: number;
            startable: boolean; default_cwd: string;
          } | null = null;
          let reasons: string[] = active ? [] : ['host_access_blocked'];
          if (daemons.get(row.id)?.settings.enabled) {
            try {
              const view = await this.daemon.view(row.id);
              // `view` reports a timed daemon past its deadline as not enabled.
              if (view.enabled) {
                const used = view.sessions.filter((s) => ['queued', 'running', 'stopping'].includes(s.status)).length;
                const free = Math.max(0, view.max_parallel - used);
                reasons = allowReasons(view.health.reasons, FLEET_REASONS);
                daemon = {
                  state: view.health.state,
                  slots_total: view.max_parallel,
                  slots_free: free,
                  sessions_running: view.sessions.filter((s) => ['running', 'stopping'].includes(s.status)).length,
                  startable: hostStartable({ health: { reasons }, engines: view.engines, free_slots: free }),
                  default_cwd: view.default_cwd,
                };
              }
            } catch {
              degraded = true;
              reasons = ['daemon_error'];
            }
          }
          const hostOpen = row.secure !== 1 && insecureWindowActive(row);
          const hostUntil = hostOpen ? new Date(row.insecureEnabledUntil!).toISOString() : null;
          const until = [hostUntil, fleetUntil].filter((at): at is string => !!at).sort().at(-1) ?? null;
          return {
            id: row.id,
            fqdn: row.fqdn,
            short_name: row.fqdn.split('.')[0] || row.fqdn,
            status: fleetHostStatus({ active, online, degraded, reasons, daemon }),
            reasons,
            secure: row.secure === 1,
            engines: activeHostEngines(row.engines, fleetEngines).filter((engine) => isEngine(engine)),
            daemon,
            access: row.secure === 1 ? null : { open: hostOpen || fleetWindow.open, until, fleet: fleetWindow.open },
            pending_requests: pendingByHost ? (pendingByHost.get(row.id) ?? 0) : null,
            last_seen_at: presence.get(row.id)?.last_contact_at ?? null,
          };
        }),
    );
    return {
      generated_at: new Date().toISOString(),
      fleet_window: { open: fleetWindow.open, until: fleetUntil },
      hosts,
    };
  }
  async find(id: string, userId: number) {
    const owner = ownerRuntimeFor(this.ctx.db); owner?.assertOwner();
    const row = owner ? owner.state.snapshot().table('hostDaemonSessions').get(id) : (await this.ctx.db.select().from(hostDaemonSessions).where(eq(hostDaemonSessions.id, id)))[0];
    if (!row) return null;
    if (row.owner !== `admin:${userId}`)
      throw new ForbiddenError('This remote conversation belongs to another operator');
    const host = await this.daemon.host(row.hostId);
    if (host.status !== 'active') throw new ForbiddenError('Host is inactive');
    assertHostEngineEnabled(host, row.engine as Engine, await readFleetEngineState(this.ctx.db));
    if (row.sessionId)
      await createAgentPortalService(this.ctx.db, this.ctx.env, this.ctx.keyring).listEvents(
        row.sessionId,
        0,
        1,
        true,
      );
    return row;
  }
  async hasOperation(clientId: string, userId: number) {
    const owner = ownerRuntimeFor(this.ctx.db);
    if (owner) { owner.assertOwner(); return owner.state.snapshot().table('hostDaemonOperations').all().some(row => row.clientKey === `admin:${userId}:${clientId}`); }
    return !!(
      await this.ctx.db
        .select()
        .from(hostDaemonOperations)
        .where(eq(hostDaemonOperations.clientKey, `admin:${userId}:${clientId}`))
        .limit(1)
    ).length;
  }
  async project(userId: number, sessions: Array<Record<string, unknown>>) {
    const owner = ownerRuntimeFor(this.ctx.db); owner?.assertOwner(); const state = owner?.state.snapshot();
    const rows = state ? state.table('hostDaemonSessions').all().filter(row => row.owner === `admin:${userId}`) : await this.ctx.db
      .select()
      .from(hostDaemonSessions)
      .where(eq(hostDaemonSessions.owner, `admin:${userId}`));
    const hosts = await this.hosts();
    const bindings = rows.length
      ? state ? rows.flatMap(row => state.table('hostDaemonPortalBindings').by('daemonSessionId', row.id)) : await this.ctx.db
          .select()
          .from(hostDaemonPortalBindings)
          .where(
            inArray(
              hostDaemonPortalBindings.daemonSessionId,
              rows.map((r) => r.id),
            ),
          )
      : [];
    const byId = new Map(sessions.map((s) => [String(s.id), s]));
    const aliases = new Map(bindings.map((b) => [b.portalSessionId, b.daemonSessionId]));
    const sessionsByDaemon = new Map<string, Array<Record<string, unknown>>>();
    for (const binding of bindings) {
      const session = byId.get(binding.portalSessionId);
      if (!session) continue;
      const group = sessionsByDaemon.get(binding.daemonSessionId);
      if (group) group.push(session);
      else sessionsByDaemon.set(binding.daemonSessionId, [session]);
    }
    const projected: Array<Record<string, unknown>> = sessions.filter((s) => !aliases.has(String(s.id)));
    for (const row of rows) {
      // Established launches follow Portal's visibility/retention rules.
      const related = sessionsByDaemon.get(row.id) ?? [];
      const notices = related.flatMap(s => (s.notices ?? []) as Array<Record<string, unknown>>);
      const rank: Record<string,number> = {important:1,critical:2,blocker:3};
      notices.sort((a,b) => (rank[String(b.severity)] ?? 0) - (rank[String(a.severity)] ?? 0));
      const bound = (row.sessionId ? byId.get(row.sessionId) : undefined) ?? (notices.length ? related[0] : undefined);
      if (row.sessionId && !bound) continue;
      const host = hosts.find((h) => h.host_id === row.hostId);
      if (!host?.engines.includes(row.engine) && !bound) continue;
      const resumable = daemonResumable(row, bound, host);
      const running = row.status === 'running';
      // The persisted operation state survives lost connections. Only a fresh
      // daemon or a reachable bound agent can justify live working presence.
      const daemonOnline = !!host && host.health.state !== 'disabled' &&
        !host.health.reasons.some((reason) =>
          ['heartbeat_expired', 'reconnecting', 'installation_pending'].includes(reason));
      const writable = resumable || (running && bound?.relay_ready === true && bound.read_only !== true);
      const presence = writable
        ? running
          ? (bound?.presence ?? 'working')
          : 'listening'
        : ['queued', 'running', 'stopping'].includes(row.status)
          ? daemonOnline ? 'working' : 'offline'
          : ['closed', 'failed', 'unknown'].includes(row.status)
            ? 'ended'
            : 'offline';
      projected.push({
        ...bound,
        id: row.id,
        daemon_session: true,
        portal_session_id: row.sessionId,
        host: host?.fqdn ?? bound?.host,
        cwd: row.cwd,
        engine: row.engine,
        permission_mode: row.permissionMode ?? 'default',
        session_name: bound?.session_name ?? row.title,
        task_title: row.title,
        upstream_session_id: bound?.upstream_session_id ?? null,
        presence,
        // Always set here, so a bound Portal session's own value never leaks through `...bound`.
        liveness: daemonLiveness(String(presence), resumable),
        relay_ready: writable,
        read_only:
          (['closed', 'failed', 'unknown'].includes(row.status) && !resumable) ||
          (['idle', 'waiting'].includes(row.status) && !bound?.upstream_session_id),
        remote_status:
          ['idle', 'waiting'].includes(row.status) && !bound?.upstream_session_id ? 'unknown' : row.status,
        notices,
        attention: notices[0] ?? bound?.attention ?? null,
        pending_prompt: bound?.pending_prompt ?? null,
        last_event_at: bound?.last_event_at ?? row.createdAt,
        preview: null,
        // S5 fields (owned path; a legacy bound session has none, so they stay absent).
        // `needs_operator` is derived again from the notices merged across all bindings.
        ...(owner || (bound && 'needs_operator' in bound)
          ? {
              needs_operator: needsOperator(
                (bound?.pending_prompt ?? null) as Parameters<typeof needsOperator>[0],
                notices as unknown as Parameters<typeof needsOperator>[1],
                (bound?.attention ?? null) as Parameters<typeof needsOperator>[2],
              ),
              active_turn_started_at: bound?.active_turn_started_at ?? null,
              last_operator_message: bound?.last_operator_message ?? null,
            }
          : {}),
      });
    }
    if (owner && state) {
      const verify = (current: OwnerStateSnapshot) => {
        if (state.table('hostDaemonSessions') === current.table('hostDaemonSessions') &&
            state.table('hostDaemonPortalBindings') === current.table('hostDaemonPortalBindings')) return;
        for (const row of rows) {
          const now = current.table('hostDaemonSessions').get(row.id);
          if (!now || now.owner !== row.owner || now.sessionId !== row.sessionId ||
              current.table('hostDaemonPortalBindings').by('daemonSessionId', row.id)
                .some(binding => aliases.get(binding.portalSessionId) !== row.id))
            throw new ServiceUnavailableError('Remote conversation changed. Retry the snapshot.', 'companion_snapshot_changed');
        }
        for (const binding of bindings) {
          if (current.table('hostDaemonPortalBindings').get(binding.portalSessionId)?.daemonSessionId !== binding.daemonSessionId)
            throw new ServiceUnavailableError('Remote binding changed. Retry the snapshot.', 'companion_snapshot_changed');
        }
      };
      owner.assertOwner();
      verify(owner.state.snapshot());
      addOwnerResponseProof('companion-remote-bindings', verify);
    }
    return { sessions: projected, aliases };
  }
  async events(id: string, userId: number, after: number, tail: boolean) {
    const remote = await this.find(id, userId);
    if (!remote) return null;
    const state = ownerRuntimeFor(this.ctx.db)?.state.snapshot();
    const bindings = state ? state.table('hostDaemonPortalBindings').by('daemonSessionId', id) : await this.ctx.db
      .select()
      .from(hostDaemonPortalBindings)
      .where(eq(hostDaemonPortalBindings.daemonSessionId, id));
    if (!bindings.length) return { events: [], next_cursor: after };
    const rows = await this.ctx.db
      .select()
      .from(agentEvents)
      .where(
        and(
          inArray(
            agentEvents.sessionId,
            bindings.map((b) => b.portalSessionId),
          ),
          ...(tail ? [] : [gt(agentEvents.id, after)]),
        ),
      )
      .orderBy(tail ? desc(agentEvents.id) : asc(agentEvents.id))
      .limit(250);
    if (tail) rows.reverse();
    return {
      events: rows.map((e) => ({
        cursor: e.id,
        session_id: id,
        type: e.eventType,
        source: e.source,
        payload: JSON.parse(decrypt(e.payloadEnc, this.ctx.keyring)) as Record<string, unknown>,
        created_at: e.createdAt,
      })),
      next_cursor: rows.at(-1)?.id ?? after,
    };
  }
  async follow(deviceId: string, id: string, value: boolean) {
    const owner = ownerRuntimeFor(this.ctx.db);
    if (owner) {
      await mutateOwnerState(owner, { kind: 'companion.remote.follow', payload: { deviceId, id, value }, prepare(context) {
        const bindings = context.draft.table('hostDaemonPortalBindings').by('daemonSessionId', id);
        if (value) {
          const remote = { deviceId, daemonSessionId: id }; context.draft.upsert('companionDaemonFollows', remote);
          context.write(async tx => { await tx.insert(companionDaemonFollows).values(remote).onDuplicateKeyUpdate({ set: { daemonSessionId: id } }); });
          for (const binding of bindings) { const row = { deviceId, sessionId: binding.portalSessionId }; context.draft.upsert('companionFollows', row); context.write(async tx => { await tx.insert(companionFollows).values(row).onDuplicateKeyUpdate({ set: { sessionId: row.sessionId } }); }); }
        } else {
          stageDelete(context, 'companionDaemonFollows', [deviceId, id]);
          for (const binding of bindings) stageDelete(context, 'companionFollows', [deviceId, binding.portalSessionId]);
        }
        return null;
      } }); return;
    }
    const bindings = await this.ctx.db
      .select()
      .from(hostDaemonPortalBindings)
      .where(eq(hostDaemonPortalBindings.daemonSessionId, id));
    if (value) {
      await this.ctx.db
        .insert(companionDaemonFollows)
        .values({ deviceId, daemonSessionId: id })
        .onDuplicateKeyUpdate({ set: { daemonSessionId: id } });
      for (const b of bindings)
        await this.ctx.db
          .insert(companionFollows)
          .values({ deviceId, sessionId: b.portalSessionId })
          .onDuplicateKeyUpdate({ set: { sessionId: b.portalSessionId } });
    } else {
      await this.ctx.db
        .delete(companionDaemonFollows)
        .where(
          and(eq(companionDaemonFollows.deviceId, deviceId), eq(companionDaemonFollows.daemonSessionId, id)),
        );
      if (bindings.length)
        await this.ctx.db.delete(companionFollows).where(
          and(
            eq(companionFollows.deviceId, deviceId),
            inArray(
              companionFollows.sessionId,
              bindings.map((b) => b.portalSessionId),
            ),
          ),
        );
    }
  }
}
