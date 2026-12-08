import { isStanding } from './standing.js';
import { assertHeadlessPrompt } from '../headless-prompt.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { DaemonOperations } from '../../control-plane/streams/daemon-operations.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { ChatAttachments } from '../agent-chat/attachments.js';
import { validAnswer, type ChatMetadata } from '../agent-chat/contracts.js';
import { randomUUID, createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, asc, desc, sql } from 'drizzle-orm';
import { agentNameKey, translateAgent } from '../agent-messaging/names.js';
import type { RouteContext } from '../../routes/index.js';
import {
  versions,
  hosts,
  hostDaemons,
  hostSpawns,
  hostDaemonSessions as sessions,
  hostDaemonOperations as operations,
  adminEvents,
  agentPrompts,
  agentBusAddresses,
  agentBusMessages,
  agentEvents,
  agentSessions,
  companionDaemonFollows,
  companionFollows,
  hostDaemonPortalBindings,
} from '../../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../http/errors.js';
import { encrypt, decrypt } from '../../security/secret-box.js';
import { activeHostEngines, assertHostEngineEnabled } from '../host-engine-policy.js';
import { readFleetEngineState } from '../engine-switch.js';
import { wsPublisher } from '../../ws/publisher.js';
import { daemonSettingsSchema, daemonHealth, daemonExpired, daemonAccepting, daemonExecutionEnabled, daemonResident, type DaemonRuntime, type DaemonSettings } from './policy.js';
import { ENGINE_HOST_FIELDS, type Engine } from '../../util/engine.js';
import { messagingHostEligible } from '../agent-messaging.js';
import { advisorSessionStopped, advisorTurnCompleted } from '../advisor-delivery.js';
import { isInternalHost } from '../internal-hosts.js';

import { offerPending, offerCapacity, offerDeadline, offerReceipt } from './offer-receipt.js';
import { daemonAccess, renewDaemonWindow, type DaemonDb } from './access.js';
import { assertPermissionMode, planModePrompt, storedPermissionMode, type DaemonPermissionMode } from './permission-mode.js';
export interface PortalDaemonInput {
  deviceId: string;
  content: string;
  author: string;
  metadata?: ChatMetadata;
  promptId?: string;
  version?: number;
}

const now = () => new Date().toISOString();
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export class HostDaemonService {
  constructor(private ctx: RouteContext) {}
  private get db() {
    return this.ctx.db;
  }
  private get owned() { const owner=ownerRuntimeFor(this.db);return owner?new DaemonOperations(this.ctx,owner):null; }
  async host(id: number) {
    if(this.owned)return this.owned.host(id);
    const [host] = await this.db.select().from(hosts).where(eq(hosts.id, id));
    if (!host) throw new NotFoundError('Host not found');
    return host;
  }
  async settings(id: number) {
    if(this.owned){await this.owned.expirePending(id);return this.owned.settings(id);}
    const [row] = await this.db.select().from(hostDaemons).where(eq(hostDaemons.hostId, id));
    if (row && daemonExpired(row.settings)) {
      await this.expirePending(id);
      return { ...row, settings: { ...row.settings, enabled: false, resident_enabled: row.settings.resident_enabled ?? false } };
    }
    return (
      row ? { ...row, settings: { ...row.settings, resident_enabled: row.settings.resident_enabled ?? false } } : {
        hostId: id,
        settings: { ...daemonSettingsSchema.parse({}), resident_enabled: false },
        runtime: null,
        enabledAt: null,
        updatedAt: now(),
      }
    );
  }
  async view(id: number) {
    const [host, row, work] = await Promise.all([
      this.host(id),
      this.settings(id),
      this.owned?Promise.resolve(this.owned.owner.state.snapshot().table('hostDaemonSessions').by('hostId',id)):this.db.select().from(sessions).where(eq(sessions.hostId, id)),
    ]);
    const engines = activeHostEngines(host.engines, await readFleetEngineState(this.db));
    const runtime = row.runtime
      ? {
          ...row.runtime,
          connected: this.owned?ownerPresence(this.owned.owner).hasDaemon(id,row.runtime.instance_id):row.runtime.connected,
          engines: row.runtime.engines.filter(
            (e) =>
              engines.includes(e as Engine) &&
              (!host.secure || Boolean(host[ENGINE_HOST_FIELDS[e as Engine].authDigest])),
          ),
        }
      : null;
    const health = daemonHealth(
      row.settings,
      runtime,
      row.enabledAt,
      work.filter((s) => ['running', 'stopping'].includes(s.status)).length,
      engines,
      Date.now(),
      Boolean(this.owned),
    );
    const access = daemonAccess(host);
    if (row.settings.migration?.fenced && row.settings.enabled) {
      if (health.state === 'green') health.state = 'yellow';
      health.reasons.unshift('migration_pending');
    }
    if (row.settings.enabled && !access.allowed) {
      if (access.reason === 'host_access_blocked') health.state = 'red';
      else if (health.state === 'green') health.state = 'yellow';
      health.reasons.unshift(access.reason!);
    }
    const flags = this.owned?this.owned.owner.state.snapshot().table('versions').all().filter(v=>['api_disabled','agent_messaging_enabled'].includes(v.name)):await this.db
      .select()
      .from(versions)
      .where(inArray(versions.name, ['api_disabled', 'agent_messaging_enabled']));
    if (
      row.settings.enabled &&
      (flags.some((f) => f.name === 'api_disabled' && f.version === '1') ||
        !flags.some((f) => f.name === 'agent_messaging_enabled' && f.version === '1'))
    ) {
      health.state = 'red';
      health.reasons.unshift('messaging_or_api_disabled');
    }
    const [spawn] = this.owned?this.owned.owner.state.snapshot().table('hostSpawns').by('targetHostId',id).slice(0,1).map(r=>({sourceHostId:r.sourceHostId,operationId:r.id})):await this.db.select({ sourceHostId: hostSpawns.sourceHostId, operationId: hostSpawns.id })
      .from(hostSpawns).where(eq(hostSpawns.targetHostId, id)).limit(1);
    return {
      spawn: spawn ?? null,
      daemon_mode: !row.settings.lifetime_minutes ? 'permanent' : 'timed',
      deadline_expired: daemonExpired(row.settings),
      host_id: id,
      fqdn: host.fqdn,
      ...row.settings,
      residence: {
        requested: daemonResident(row.settings),
        runtime_enabled: this.ctx.env.CXX_COMMUNICATOR_RUNTIME_ENABLED,
      },
      health,
      access,
      engines: runtime?.engines ?? [],
      permission_mode_version: row.runtime?.permission_mode_version ?? 0,
      sessions: work,
    };
  }
  private async assertMobileReady(
    db: DaemonDb,
    hostId: number,
    engine: Engine,
    config: typeof hostDaemons.$inferSelect,
  ) {
    const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
    if (!host || !messagingHostEligible(host)) throw new ForbiddenError('Host access is blocked');
    assertHostEngineEnabled(host, engine, await readFleetEngineState(db));
    const runtime = config.runtime;
    const age = runtime ? Date.now() - Date.parse(runtime.heartbeat_at) : Infinity;
    if (
      !runtime?.connected ||
      !Number.isFinite(age) ||
      age < 0 ||
      age >= 45_000 ||
      runtime.error ||
      runtime.username !== config.settings.username
    )
      throw new ConflictError('Host daemon is not reachable', 'daemon_unreachable');
    if (!runtime.engines.includes(engine) || (host.secure && !host[ENGINE_HOST_FIELDS[engine].authDigest]))
      throw new ConflictError('Engine is not ready on this host', 'daemon_engine_unavailable');
    const work = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.hostId, hostId), inArray(sessions.status, ['queued', 'running', 'stopping'])));
    if (work.length >= config.settings.max_parallel)
      throw new ConflictError('Host has no free slots', 'daemon_busy');
  }
  private async bindPortal(db: DaemonDb, daemonSessionId: string, portalSessionId: string) {
    // Portal may be disabled for non-mobile daemon launches.
    if (!(await db.select().from(agentSessions).where(eq(agentSessions.id, portalSessionId)).limit(1)).length)
      return;
    await db
      .insert(hostDaemonPortalBindings)
      .values({ daemonSessionId, portalSessionId })
      .onDuplicateKeyUpdate({ set: { daemonSessionId } });
    const follows = await db
      .select()
      .from(companionDaemonFollows)
      .where(eq(companionDaemonFollows.daemonSessionId, daemonSessionId));
    for (const f of follows)
      await db
        .insert(companionFollows)
        .values({ deviceId: f.deviceId, sessionId: portalSessionId })
        .onDuplicateKeyUpdate({ set: { sessionId: portalSessionId } });
  }
  private async portalInputEvent(
    db: DaemonDb,
    sessionId: string,
    operationId: string,
    input: PortalDaemonInput,
  ) {
    await db
      .insert(agentEvents)
      .values({
        sessionId,
        clientEventId: `daemon:${operationId}`,
        eventType: 'user_message',
        source: 'portal',
        payloadEnc: encrypt(
          JSON.stringify({
            text: input.content,
            ...(input.metadata ?? {}),
            author: input.author,
            message_id: operationId,
            delivery_status: 'queued',
            ...(input.promptId ? { prompt_id: input.promptId } : {}),
          }),
          this.ctx.keyring,
        ),
        createdAt: now(),
      })
      .onDuplicateKeyUpdate({ set: { clientEventId: `daemon:${operationId}` } });
  }
  async configure(id: number, settings: DaemonSettings) {
    return this.configureSettings(id, () => settings);
  }
  async configureEnabled(id: number, enabled: boolean) {
    return this.configureSettings(id, (settings) => ({ ...settings, enabled }));
  }
  async migration(id: number, requestId: string, command: 'fence' | 'status' | 'release') {
    if(this.owned)return this.owned.migration(id,requestId,command);
    if (command !== 'status') {
      await this.db.transaction(async (tx) => {
        await tx.select().from(hosts).where(eq(hosts.id, id)).for('update');
        const [row] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, id)).for('update');
        if (!row) throw new ConflictError('Resident settings are missing');
        const current = row.settings.migration;
        if (current && current.request_id !== requestId)
          throw new ConflictError('Another migration holds admission', 'daemon_migration_conflict');
        const settings = { ...row.settings };
        if (command === 'fence') settings.migration = { request_id: requestId, fenced: true };
        else delete settings.migration;
        await tx.update(hostDaemons).set({ settings, updatedAt: now() }).where(eq(hostDaemons.hostId, id));
      });
      this.changed(id);
    }
    const row = await this.settings(id);
    const work = await this.db.select().from(sessions).where(eq(sessions.hostId, id));
    const active = await this.db
      .select()
      .from(operations)
      .where(and(eq(operations.hostId, id), eq(operations.status, 'accepted')));
    const addresses = work.map((s) => s.addressId).filter((address): address is string => Boolean(address));
    const claims = addresses.length
      ? await this.db
          .select()
          .from(agentBusMessages)
          .where(
            and(
              inArray(agentBusMessages.targetAddressId, addresses),
              inArray(agentBusMessages.status, ['leased', 'accepted']),
            ),
          )
      : [];
    const running = work.filter((s) => ['running', 'stopping'].includes(s.status)).length;
    return {
      request_id: requestId,
      fenced: row.settings.migration?.request_id === requestId,
      ready:
        row.settings.migration?.request_id === requestId &&
        running === 0 &&
        active.length === 0 &&
        claims.length === 0,
      running,
      accepted: active.length,
      peer_claims: claims.length,
    };
  }
  private async configureSettings(id: number, resolve: (settings: DaemonSettings) => DaemonSettings) {
    if(this.owned){await this.owned.configure(id,resolve);return this.view(id);}
    await this.host(id);
    await this.db.transaction(async (tx) => {
      await tx.select().from(hosts).where(eq(hosts.id, id)).for('update');
      const [old] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, id)).for('update');
      const requested = resolve(old?.settings ?? daemonSettingsSchema.parse({}));
      const settings = { ...requested,
        migration: old?.settings.migration,
        resident_enabled: requested.resident_enabled ?? old?.settings.resident_enabled ?? false,
        lifetime_minutes: requested.lifetime_minutes ?? old?.settings.lifetime_minutes,
        expires_at: old?.settings.expires_at ?? requested.expires_at,
      };
      const active = await tx
        .select()
        .from(sessions)
        .where(and(eq(sessions.hostId, id), inArray(sessions.status, ['running', 'stopping', 'queued'])));
      if (active.length && old?.settings.username !== settings.username)
        throw new ConflictError('Stop sessions before changing the service user');
      const values = {
        settings,
        updatedAt: now(),
        enabledAt: settings.enabled ? (old?.settings.enabled ? old.enabledAt : now()) : null,
      };
      await tx
        .insert(hostDaemons)
        .values({ hostId: id, ...values })
        .onDuplicateKeyUpdate({ set: values });
      if (!settings.enabled) {
        await tx
          .update(operations)
          .set({ status: 'canceled', updatedAt: now() })
          .where(and(eq(operations.hostId, id), inArray(operations.status, ['queued', 'offered'])));
        await tx
          .update(sessions)
          .set({ status: 'closed', lastActivityAt: now() })
          .where(and(eq(sessions.hostId, id), inArray(sessions.status, ['idle', 'waiting', 'queued'])));
      }
    });
    this.changed(id);
    return this.view(id);
  }
  private async assertWorkAccess(db: DaemonDb, id: number, engine?: Engine) {
    const [host] = await db.select().from(hosts).where(eq(hosts.id, id)).for('update');
    if (!host || !daemonAccess(host).allowed)
      throw new ForbiddenError('Host work access is blocked', 'daemon_insecure_window_closed');
    if (engine) assertHostEngineEnabled(host, engine, await readFleetEngineState(db));
    return host;
  }
  async eligible(id: number, engine?: Engine, drain = false) {
    if(this.owned)return this.owned.eligible(id,engine,drain);
    const host = await this.host(id),
      config = await this.settings(id);
    const flags = await this.db
      .select()
      .from(versions)
      .where(inArray(versions.name, ['api_disabled', 'agent_messaging_enabled']));
    if (
      flags.some((f) => f.name === 'api_disabled' && f.version === '1') ||
      !flags.some((f) => f.name === 'agent_messaging_enabled' && f.version === '1')
    )
      throw new ForbiddenError('Agent messaging or API disabled');
    if ((!daemonAccepting(config.settings) && !drain) || host.status !== 'active')
      throw new ForbiddenError('Host daemon is not available', 'daemon_disabled');
    if (!drain && !daemonAccess(host).allowed)
      throw new ForbiddenError('Insecure host window is closed', 'daemon_insecure_window_closed');
    if (engine) assertHostEngineEnabled(host, engine, await readFleetEngineState(this.db));
    return config;
  }
  async connect(id: number, input: Omit<DaemonRuntime, 'generation' | 'heartbeat_at' | 'connected'>) {
    if(this.owned)return this.owned.connect(id,input);
    await this.eligible(id, undefined, true);
    return this.db.transaction(async (tx) => {
      const [config] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, id)).for('update');
      if (!config || input.username !== config.settings.username)
        throw new ForbiddenError('Daemon service user does not match enabled host settings');
      if (
        config.runtime?.connected &&
        config.runtime.instance_id !== input.instance_id &&
        Date.now() - Date.parse(config.runtime.heartbeat_at) < 90_000
      )
        throw new ConflictError('Another daemon instance is connected');
      if (config.settings.lifetime_minutes && !config.settings.expires_at) {
        config.settings = { ...config.settings, expires_at: new Date(Date.now() + config.settings.lifetime_minutes * 60000).toISOString() };
      }
      const runtime: DaemonRuntime = {
        ...input,
        generation: randomUUID(),
        heartbeat_at: now(),
        connected: true,
      };
      await tx.update(hostDaemons).set({ runtime, settings: config.settings, updatedAt: now() }).where(eq(hostDaemons.hostId, id));
      this.changed(id);
      return { generation: runtime.generation, settings: { ...config.settings, enabled: daemonAccepting(config.settings) } };
    });
  }
  async heartbeat(id: number, generation: string, engines: string[], error: string | null, activeSessions: string[] = []) {
    if(this.owned)return this.owned.heartbeat(id,generation,engines,error);
    const config = await this.eligible(id, undefined, true);
    // Retention and idle deadlines are handled by the shared 60-second sweep.
    // Repeating that scan on every transport beat reread all historical work.
    const host = await this.host(id);
    const runtime = config.runtime;
    const age = Date.now() - Date.parse(runtime?.heartbeat_at ?? '');
    if (host.secure === 1 && runtime?.generation === generation && runtime.connected &&
      runtime.error === error && JSON.stringify(runtime.engines) === JSON.stringify(engines) &&
      age >= 0 && age < 45_000) {
      // No access-window renewal or state transition: checkpoint one field.
      // Generation fencing and JSON_SET preserve concurrent runtime changes.
      // Join in the existing host -> daemon lock order. A child UPDATE with
      // an EXISTS host guard locks them backwards and can deadlock configure.
      const [written] = await this.db.execute(sql`UPDATE ${hosts}
        STRAIGHT_JOIN ${hostDaemons} ON ${hostDaemons.hostId} = ${hosts.id}
        SET ${hostDaemons.runtime} = JSON_SET(${hostDaemons.runtime}, '$.heartbeat_at',
          GREATEST(JSON_UNQUOTE(JSON_EXTRACT(${hostDaemons.runtime}, '$.heartbeat_at')), ${now()}))
        WHERE ${hosts.id} = ${id} AND ${hosts.secure} = 1
          AND JSON_UNQUOTE(JSON_EXTRACT(${hostDaemons.runtime}, '$.generation')) = ${generation}
          AND JSON_EXTRACT(${hostDaemons.runtime}, '$.connected') = TRUE
          AND JSON_EXTRACT(${hostDaemons.runtime}, '$.engines') = CAST(${JSON.stringify(engines)} AS JSON)
          AND JSON_EXTRACT(${hostDaemons.runtime}, '$.error') = CAST(${JSON.stringify(error)} AS JSON)`);
      if (written.affectedRows) {
        const work = await this.db.select({ id: sessions.id }).from(sessions)
          .where(and(eq(sessions.hostId, id), eq(sessions.status, 'stopping')));
        this.changed(id);
        return { settings: { ...config.settings, enabled: daemonAccepting(config.settings) }, stop: work.map((s) => s.id) };
      }
    }
    let renewed = false;
    await this.db.transaction(async (tx) => {
      await tx.select().from(hosts).where(eq(hosts.id, id)).for('update');
      const [row] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, id)).for('update');
      if (!row?.runtime || row.runtime.generation !== generation) throw new ConflictError('Daemon generation changed');
      if (!error) renewed = await renewDaemonWindow(tx, id, row.runtime, row.settings, activeSessions);
      await tx.update(hostDaemons).set({
        runtime: { ...row.runtime, engines, error, connected: true, heartbeat_at: now() },
      }).where(eq(hostDaemons.hostId, id));
    });
    if (renewed) wsPublisher.publish('host.updated', { id, source: 'daemon_window' });
    const row = await this.settings(id);
    const work = await this.db.select().from(sessions).where(eq(sessions.hostId, id));
    this.changed(id);
    return { settings: {...row.settings,enabled:daemonAccepting(row.settings)}, stop: work.filter((s) => s.status === 'stopping').map((s) => s.id) };
  }
  async disconnect(id: number, generation: string) {
    if(this.owned)return this.owned.disconnect(id,generation);
    const row = await this.settings(id);
    if (row.runtime?.generation === generation) {
      await this.db
        .update(hostDaemons)
        .set({ runtime: { ...row.runtime, connected: false } })
        .where(
          and(
            eq(hostDaemons.hostId, id),
            sql`JSON_UNQUOTE(JSON_EXTRACT(${hostDaemons.runtime}, '$.generation')) = ${generation}`,
          ),
        );
      this.changed(id);
    }
  }
  private async capacity(db: DaemonDb, hostId: number, settings: DaemonSettings | undefined) {
    const active = await db.select({ status: sessions.status }).from(sessions)
      .where(and(eq(sessions.hostId, hostId), inArray(sessions.status, ['running', 'stopping'])));
    return offerCapacity(settings, active.length);
  }
  async start(
    input: {
      host_id: number;
      engine: Engine;
      cwd?: string;
      title: string;
      prompt: string;
      client_message_id: string;
      permission_mode?: DaemonPermissionMode;
    },
    owner: string,
    portalInput?: PortalDaemonInput,
    options: { internal?: boolean; model?: string } = {},
  ) {
    assertHeadlessPrompt(input.engine, input.prompt);
    // `default` and absence are one request: both pass no native flag.
    if (input.permission_mode !== 'plan') {
      const { permission_mode: _default, ...rest } = input;
      input = rest;
    }
    if(this.owned)return this.owned.start(input,owner,portalInput,options);
    // Server-owned hosts (the Fleet Advisor) take work only from their facade.
    if (isInternalHost(await this.host(input.host_id)) !== Boolean(options.internal))
      throw new NotFoundError('Host not found');
    const config = await this.eligible(input.host_id, input.engine);
    const cwd = input.cwd || config.settings.default_cwd;
    if (cwd && (!cwd.startsWith('/') || cwd.includes('\0')))
      throw new ValidationError('Working directory must be absolute when specified');
    const clientKey = `${owner}:${input.client_message_id}`,
      requestHash = hash(input);
    const result = await this.db.transaction(async (tx) => {
      await this.assertWorkAccess(tx, input.host_id, input.engine);
      const [locked] = await tx
        .select()
        .from(hostDaemons)
        .where(eq(hostDaemons.hostId, input.host_id))
        .for('update');
      if (!locked || !daemonAccepting(locked.settings)) throw new ForbiddenError('Host daemon disabled');
      const receipt = async (op: Pick<typeof operations.$inferSelect, 'id' | 'sessionId' | 'status' | 'createdAt'>) => {
        const ids = { operation_id: op.id, session_id: op.sessionId };
        if (portalInput || options.internal) return ids;
        const capacity = offerPending(op) ? await this.capacity(tx, input.host_id, locked.settings) : null;
        return { ...ids, ...offerReceipt(op, capacity) };
      };
      const [existing] = await tx.select().from(operations).where(eq(operations.clientKey, clientKey));
      if (existing) {
        if (existing.requestHash !== requestHash)
          throw new ConflictError('Idempotency key reused with different input');
        if (portalInput)
          await tx
            .insert(companionDaemonFollows)
            .values({ deviceId: portalInput.deviceId, daemonSessionId: existing.sessionId })
            .onDuplicateKeyUpdate({ set: { daemonSessionId: existing.sessionId } });
        return receipt(existing);
      }
      if (portalInput) await this.assertMobileReady(tx, input.host_id, input.engine, locked);
      assertPermissionMode(input.engine, input.permission_mode, locked.runtime);
      const id = randomUUID(),
        opId = randomUUID();
      await tx.insert(sessions).values({
        id,
        hostId: input.host_id,
        owner,
        engine: input.engine,
        username: locked.settings.username,
        cwd,
        title: input.title,
        model: options.model ?? null,
        permissionMode: storedPermissionMode(input.permission_mode),
        status: 'queued',
        lastActivityAt: now(),
        createdAt: now(),
      });
      const operation = {
        id: opId,
        sessionId: id,
        hostId: input.host_id,
        clientKey,
        requestHash,
        promptEnc: encrypt(input.prompt, this.ctx.keyring),
        portalContentEnc: portalInput ? encrypt(JSON.stringify(portalInput), this.ctx.keyring) : null,
        status: 'queued',
        createdAt: now(),
        updatedAt: now(),
      };
      await tx.insert(operations).values(operation);
      await tx.insert(adminEvents).values({
        type: 'host.daemon.start_requested',
        hostId: input.host_id,
        payload: { owner, session_id: id, operation_id: opId, engine: input.engine },
        createdAt: now(),
      });
      if (portalInput)
        await tx
          .insert(companionDaemonFollows)
          .values({ deviceId: portalInput.deviceId, daemonSessionId: id });
      this.changed(input.host_id);
      return receipt(operation);
    });
    // Wake only after commit: a pre-commit peek could miss this operation.
    wsPublisher.publish('host.daemon.operation.queued', { host_id: input.host_id });
    return result;
  }
  async session(id: string, owner?: string) {
    if(this.owned)return this.owned.session(id,owner);
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(sessions).where(eq(sessions.id, id));
      if (!row) throw new NotFoundError('Remote session not found');
      if (owner && row.owner !== owner)
        throw new ForbiddenError('Only the creating agent may control this helper');
      const ops = await tx
        .select()
        .from(operations)
        .where(eq(operations.sessionId, id))
        .orderBy(asc(operations.createdAt));
      let capacity: ReturnType<typeof offerCapacity> | null = null;
      if (ops.some(offerPending)) {
        const [config] = await tx.select({ settings: hostDaemons.settings }).from(hostDaemons).where(eq(hostDaemons.hostId, row.hostId));
        capacity = await this.capacity(tx, row.hostId, config?.settings);
      }
      return {
        ...row,
        address: row.addressId ? `agent:${row.addressId}` : null,
        operations: ops.map(({ promptEnc: _prompt, portalContentEnc: _portalContent, resultEnc, ...op }) => ({
          ...op,
          ...offerReceipt(op, capacity),
          result: resultEnc ? (JSON.parse(decrypt(resultEnc, this.ctx.keyring)) as unknown) : null,
        })),
      };
    });
  }
  async turn(id: string, prompt: string, clientId: string, owner?: string, portalInput?: PortalDaemonInput) {
    if(this.owned)return this.owned.turn(id,prompt,clientId,owner,portalInput);
    const row = await this.session(id, owner);
    assertHeadlessPrompt(row.engine, prompt);
    await this.eligible(row.hostId, row.engine as Engine);
    const key = `${owner ?? 'admin'}:${clientId}`;
    const result = await this.db.transaction(async (tx) => {
      await this.assertWorkAccess(tx, row.hostId, row.engine as Engine);
      const [config] = await tx
        .select()
        .from(hostDaemons)
        .where(eq(hostDaemons.hostId, row.hostId))
        .for('update');
      if (!config || !daemonAccepting(config.settings)) throw new ForbiddenError('Host daemon disabled');
      const [locked] = await tx.select().from(sessions).where(eq(sessions.id, id)).for('update');
      const [prior] = await tx.select().from(operations).where(eq(operations.clientKey, key));
      if (prior) {
        if (prior.requestHash !== hash({ id, prompt })) throw new ConflictError('Idempotency key reused');
        return { operation_id: prior.id, session_id: id };
      }
      if (!locked || ['running', 'stopping', 'queued'].includes(locked.status))
        throw new ConflictError('Session is busy');
      if (portalInput) {
        if (!['idle', 'waiting'].includes(locked.status))
          throw new ConflictError('Session cannot be resumed', 'daemon_session_unavailable');
        await this.assertMobileReady(tx, row.hostId, row.engine as Engine, config);
      }
      if (!locked.addressId) throw new ConflictError('No native transcript to resume');
      const [address] = await tx
        .select()
        .from(agentBusAddresses)
        .where(eq(agentBusAddresses.id, locked.addressId));
      if (!address?.lastUpstreamSessionId) throw new ConflictError('Native transcript missing');
      const opId = randomUUID();
      if (portalInput && locked.sessionId) {
        if (portalInput.promptId) {
          const [question] = await tx
            .select()
            .from(agentPrompts)
            .where(
              and(eq(agentPrompts.id, portalInput.promptId), eq(agentPrompts.sessionId, locked.sessionId)),
            )
            .for('update');
          if (!question || question.status !== 'open')
            throw new ConflictError('Prompt was already answered', 'already_answered');
          if (portalInput.version !== undefined && question.version !== portalInput.version)
            throw new ConflictError('Prompt version changed', 'prompt_version_conflict');
          const choices = question.choicesEnc ? JSON.parse(decrypt(question.choicesEnc, this.ctx.keyring)) : (question.optionsEnc ? JSON.parse(decrypt(question.optionsEnc, this.ctx.keyring)).map((value: string) => ({ label: value, value })) : []);
          if (!validAnswer(question.answerMode ?? 'both', choices, portalInput.content, portalInput.metadata?.choice_value)) throw new ValidationError('Invalid question answer');
          await tx
            .update(agentPrompts)
            .set({ status: 'answered', answeredAt: now(), version: question.version + 1 })
            .where(eq(agentPrompts.id, question.id));
        }
        await new ChatAttachments(this.ctx.db, this.ctx.keyring, this.ctx.env.DATA_ROOT ?? 'storage').link(tx, locked.sessionId, portalInput.metadata ?? {}, owner);
        await this.portalInputEvent(tx, locked.sessionId, opId, portalInput);
        await tx
          .insert(companionDaemonFollows)
          .values({ deviceId: portalInput.deviceId, daemonSessionId: id })
          .onDuplicateKeyUpdate({ set: { daemonSessionId: id } });
      }
      await tx.insert(operations).values({
        id: opId,
        sessionId: id,
        hostId: locked.hostId,
        clientKey: key,
        requestHash: hash({ id, prompt }),
        promptEnc: encrypt(prompt, this.ctx.keyring),
        portalContentEnc: portalInput ? encrypt(JSON.stringify(portalInput), this.ctx.keyring) : null,
        status: 'queued',
        createdAt: now(),
        updatedAt: now(),
      });
      await tx.update(sessions).set({ status: 'queued', lastActivityAt: now() }).where(eq(sessions.id, id));
      await tx.insert(adminEvents).values({
        type: 'host.daemon.start_requested',
        hostId: row.hostId,
        payload: { owner: owner ?? 'operator', session_id: id, operation_id: opId, kind: 'resume' },
        createdAt: now(),
      });
      this.changed(row.hostId);
      return { operation_id: opId, session_id: id };
    });
    // Wake only after commit: a pre-commit peek could miss this operation.
    wsPublisher.publish('host.daemon.operation.queued', { host_id: row.hostId });
    return result;
  }
  async stop(
    id: string,
    owner?: string,
    expected?: { status: string; lastActivityAt: string },
    actor = owner ?? 'operator',
  ) {
    if(this.owned)return this.owned.stop(id,owner,expected,actor);
    const row = await this.session(id, owner);
    await this.db.transaction(async (tx) => {
      await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, row.hostId)).for('update');
      const [current] = await tx.select().from(sessions).where(eq(sessions.id, id)).for('update');
      if (!current || current.status === 'closed') return;
      if (
        expected &&
        (current.status !== expected.status || current.lastActivityAt !== expected.lastActivityAt)
      )
        return;
      await tx
        .update(operations)
        .set({ status: 'canceled', updatedAt: now() })
        .where(and(eq(operations.sessionId, id), inArray(operations.status, ['queued', 'offered'])));
      await tx
        .update(sessions)
        .set({ status: ['running', 'stopping'].includes(current.status) ? 'stopping' : 'closed' })
        .where(eq(sessions.id, id));
      await advisorSessionStopped(tx, this.ctx.keyring, current, actor);
      await tx.insert(adminEvents).values({
        type: 'host.daemon.stop_requested',
        hostId: row.hostId,
        payload: { session_id: id, actor },
        createdAt: now(),
      });
    });
    this.changed(row.hostId);
    return this.session(id, owner);
  }
  /**
   * Switch a session's native permission mode for its next turn. The plan
   * approval path stores `default`; a running turn keeps the mode it started with.
   */
  async setPermissionMode(id: string, mode: DaemonPermissionMode, owner?: string, actor = owner ?? 'operator') {
    if(this.owned)return this.owned.setPermissionMode(id,mode,owner,actor);
    const row = await this.session(id, owner);
    const changed = await this.db.transaction(async (tx) => {
      const [config] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, row.hostId)).for('update');
      const [current] = await tx.select().from(sessions).where(eq(sessions.id, id)).for('update');
      if (!current || ['closed', 'failed', 'unknown'].includes(current.status))
        throw new ConflictError('Session has ended', 'daemon_session_unavailable');
      if ((current.permissionMode ?? 'default') === mode) return false;
      assertPermissionMode(current.engine, mode, config?.runtime);
      await tx.update(sessions).set({ permissionMode: storedPermissionMode(mode) }).where(eq(sessions.id, id));
      await tx.insert(adminEvents).values({
        type: 'host.daemon.permission_mode_changed',
        hostId: row.hostId,
        payload: { session_id: id, permission_mode: mode, actor },
        createdAt: now(),
      });
      return true;
    });
    if (changed) this.changed(row.hostId);
    return { session_id: id, permission_mode: mode, changed };
  }
  /** Mark or unmark a standing agent (operator only); see ./standing.ts. */
  async setStanding(id: string, standing: boolean, actor: string) {
    if (this.owned) return this.owned.setStanding(id, standing, actor);
    const result = await this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(sessions).where(eq(sessions.id, id)).for('update');
      if (!current) throw new NotFoundError('Remote session not found');
      const audit = (payload: Record<string, unknown>) =>
        tx.insert(adminEvents).values({ type: 'host.daemon.standing_changed', hostId: current.hostId, payload: { session_id: id, ...payload, actor }, createdAt: now() });
      if (!standing) {
        if (!current.standingName) return { hostId: current.hostId, standing_name: null, changed: false };
        await tx.update(sessions).set({ standingName: null }).where(eq(sessions.id, id));
        await audit({ standing: false, name: current.standingName });
        return { hostId: current.hostId, standing_name: null, changed: true };
      }
      if (current.standingName) return { hostId: current.hostId, standing_name: current.standingName, changed: false };
      const [address] = current.addressId
        ? await tx.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, current.addressId))
        : [];
      if (!address) throw new ConflictError('Session has no agent identity yet; wait for its first turn', 'standing_agent_identity_missing');
      if (!address.lastUpstreamSessionId) throw new ConflictError('Native transcript missing', 'standing_agent_identity_missing');
      const name = address.launchName?.trim();
      if (!name) throw new ConflictError('The agent has no launch name to reserve', 'standing_agent_name_missing');
      const others = await tx.select({ name: sessions.standingName }).from(sessions).where(isNotNull(sessions.standingName));
      if (others.some((row) => row.name && agentNameKey(row.name) === agentNameKey(name)))
        throw new ConflictError('A standing agent holds this name', 'standing_agent_name_taken');
      let holder: Record<string, unknown> | null = null;
      try {
        holder = await translateAgent(tx, name);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
      if (holder && holder.uuid !== address.id)
        throw new ConflictError(`The name ${name} now belongs to another agent`, 'standing_agent_name_taken');
      await tx.update(sessions).set({ standingName: name }).where(eq(sessions.id, id));
      await audit({ standing: true, name, address_id: address.id });
      return { hostId: current.hostId, standing_name: name, changed: true };
    });
    if (result.changed) this.changed(result.hostId);
    return { session_id: id, standing, standing_name: result.standing_name, changed: result.changed };
  }
  /** Empty transport ticks do not mutate state and need no admission locks. */
  async hasPendingOffer(id: number): Promise<boolean> {
    if(this.owned){this.owned.owner.assertOwner();return this.owned.owner.state.snapshot().table('hostDaemonOperations').by('hostId',id).some(o=>['queued','offered'].includes(o.status));}
    const [operation] = await this.db.select({ id: operations.id }).from(operations)
      .where(and(eq(operations.hostId, id), inArray(operations.status, ['offered', 'queued'])))
      .limit(1);
    return Boolean(operation);
  }
  async offer(id: number, generation: string) {
    if(this.owned)return this.owned.offer(id,generation);
    const config = await this.eligible(id);
    if (config.runtime?.generation !== generation) throw new ConflictError('Daemon generation changed');
    return this.db.transaction(async (tx) => {
      const host = await this.assertWorkAccess(tx, id);
      const [current] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, id)).for('update');
      if ((!current || !daemonAccepting(current.settings)) || current.runtime?.generation !== generation)
        throw new ConflictError('Daemon generation changed');
      const work = await tx.select().from(sessions).where(eq(sessions.hostId, id));
      const [op] = await tx
        .select()
        .from(operations)
        .where(and(eq(operations.hostId, id), inArray(operations.status, ['offered', 'queued'])))
        .orderBy(asc(operations.createdAt))
        .limit(1)
        .for('update');
      if (!op) return null;
      const session = work.find((s) => s.id === op.sessionId)!;
      if (Date.now() >= offerDeadline(op.createdAt)) {
        await tx
          .update(operations)
          .set({ status: 'expired', updatedAt: now() })
          .where(eq(operations.id, op.id));
        await tx.update(sessions).set({ status: 'failed' }).where(eq(sessions.id, session.id));
        return null;
      }
      if (
        work.filter((s) => ['running', 'stopping'].includes(s.status)).length >= config.settings.max_parallel
      )
        return null;
      assertHostEngineEnabled(host, session.engine as Engine, await readFleetEngineState(tx));
      if (!config.runtime?.engines.includes(session.engine)) return null;
      // An older wrapper would ignore the mode and run at the host's level.
      if (session.permissionMode === 'plan' && (config.runtime.permission_mode_version ?? 0) < 1) return null;
      const claimId = op.claimId ?? randomUUID();
      await tx
        .update(operations)
        .set({ status: 'offered', claimId, updatedAt: now() })
        .where(eq(operations.id, op.id));
      const [address] = session.addressId
        ? await tx.select().from(agentBusAddresses).where(eq(agentBusAddresses.id, session.addressId))
        : [];
      return {
        operation_id: op.id,
        claim_id: claimId,
        session_id: session.id,
        engine: session.engine,
        cwd: session.cwd,
        title: session.title,
        model: session.model ?? '',
        permission_mode: session.permissionMode ?? '',
        prompt: planModePrompt(decrypt(op.promptEnc, this.ctx.keyring), session.permissionMode),
        address: address ? `agent:${address.id}` : '',
        binding_generation: address?.bindingGeneration ?? 0,
        upstream_session_id: address?.lastUpstreamSessionId ?? '',
      };
    });
  }
  async accept(hostId: number, id: string, claim: string) {
    if(this.owned)return this.owned.accept(hostId,id,claim);
    await this.eligible(hostId, undefined, true);
    return this.db.transaction(async (tx) => {
      await tx.select().from(hosts).where(eq(hosts.id, hostId)).for('update');
      const [config] = await tx
        .select()
        .from(hostDaemons)
        .where(eq(hostDaemons.hostId, hostId))
        .for('update');
      const [op] = await tx.select().from(operations).where(eq(operations.id, id)).for('update');
      if (!op || op.hostId !== hostId || op.claimId !== claim)
        throw new ForbiddenError('Invalid operation claim');
      if (op.status === 'accepted') return { accepted: true };
      if (op.status !== 'offered') throw new ConflictError('Operation is no longer offered');
      const host = await this.assertWorkAccess(tx, hostId);
      const [target] = await tx.select().from(sessions).where(eq(sessions.id, op.sessionId));
      if (!target || target.status !== 'queued') throw new ConflictError('Session is no longer queued');
      assertHostEngineEnabled(host, target.engine as Engine, await readFleetEngineState(tx));
      const running = await tx
        .select()
        .from(sessions)
        .where(and(eq(sessions.hostId, hostId), inArray(sessions.status, ['running', 'stopping'])));
      if ((!config || !daemonAccepting(config.settings)) || running.length >= config.settings.max_parallel)
        throw new ConflictError('No work slot available');
      await tx.update(operations).set({ status: 'accepted', updatedAt: now() }).where(eq(operations.id, id));
      await tx
        .update(sessions)
        .set({ status: 'running', lastActivityAt: now() })
        .where(eq(sessions.id, op.sessionId));
      return { accepted: true };
    });
  }
  async bind(hostId: number, operationId: string, claim: string, sessionId: string, addressId: string) {
    if(this.owned)return this.owned.bind(hostId,operationId,claim,sessionId,addressId);
    const [op] = await this.db.select().from(operations).where(eq(operations.id, operationId));
    if (!op || op.hostId !== hostId || op.claimId !== claim || op.status !== 'accepted')
      throw new ForbiddenError('Invalid daemon launch binding');
    await this.db.transaction(async (tx) => {
      await tx.update(sessions).set({ sessionId, addressId }).where(eq(sessions.id, op.sessionId));
      // An empty launch cwd is resolved by the service user on the remote host.
      // Retain that registered native cwd for every subsequent continuation.
      const [native] = await tx.select().from(agentSessions).where(eq(agentSessions.id, sessionId));
      if (native?.hostId === hostId && native.cwd.startsWith('/') && !native.cwd.includes('\0'))
        await tx.update(sessions).set({ cwd: native.cwd })
          .where(and(eq(sessions.id, op.sessionId), eq(sessions.cwd, '')));
      await this.bindPortal(tx, op.sessionId, sessionId);
      if (
        (await tx.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).limit(1)).length &&
        op.portalContentEnc &&
        !(
          await tx
            .select()
            .from(agentEvents)
            .where(eq(agentEvents.clientEventId, `daemon:${operationId}`))
            .limit(1)
        ).length
      )
        await this.portalInputEvent(
          tx,
          sessionId,
          operationId,
          JSON.parse(decrypt(op.portalContentEnc, this.ctx.keyring)) as PortalDaemonInput,
        );
      if (
        op.portalContentEnc &&
        (await tx.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).limit(1)).length
      )
        await tx
          .insert(agentEvents)
          .values({
            sessionId,
            clientEventId: `daemon:accepted:${operationId}`,
            eventType: 'message_accepted',
            source: 'bridge',
            payloadEnc: encrypt(JSON.stringify({ message_id: operationId }), this.ctx.keyring),
            createdAt: now(),
          })
          .onDuplicateKeyUpdate({ set: { clientEventId: `daemon:accepted:${operationId}` } });
    });
    this.changed(hostId);
  }
  async bindPeer(hostId: number, sessionId: string, addressId: string) {
    if(this.owned)return this.owned.bindPeer(hostId,sessionId,addressId);
    const [remote] = await this.db
      .select()
      .from(sessions)
      .where(
        and(eq(sessions.hostId, hostId), eq(sessions.addressId, addressId), eq(sessions.status, 'running')),
      );
    if (!remote) return false;
    await this.db.transaction(async (tx) => {
      await tx.update(sessions).set({ sessionId }).where(eq(sessions.id, remote.id));
      await this.bindPortal(tx, remote.id, sessionId);
    });
    this.changed(hostId);
    return true;
  }
  async complete(
    hostId: number,
    id: string,
    claim: string,
    result: {
      status: 'completed' | 'failed' | 'unknown' | 'stopped';
      reply: string;
      upstream_session_id?: string;
    },
  ) {
    if(this.owned)return this.owned.complete(hostId,id,claim,result);
    const encoded = encrypt(JSON.stringify(result), this.ctx.keyring);
    await this.db.transaction(async (tx) => {
      const [op] = await tx.select().from(operations).where(eq(operations.id, id)).for('update');
      if (!op || op.hostId !== hostId || op.claimId !== claim)
        throw new ForbiddenError('Invalid operation claim');
      if (op.status === 'reboot_hold') return; // The planned continuation owns completion now.
      if (op.resultEnc) {
        if (decrypt(op.resultEnc, this.ctx.keyring) !== JSON.stringify(result))
          throw new ConflictError('Result already stored');
        return;
      }
      if (['canceled', 'expired'].includes(op.status) && result.status === 'unknown') return;
      if (op.status === 'offered' && result.status !== 'unknown')
        throw new ConflictError('Operation was not accepted');
      if (!['accepted', 'offered'].includes(op.status))
        throw new ConflictError('Operation is no longer active');
      const [session] = await tx.select().from(sessions).where(eq(sessions.id, op.sessionId)).for('update');
      const [config] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, hostId));
      // Headless native output proves the transcript only when the process ends.
      // Its receiver may already have unregistered without ever reporting that ID.
      if (result.status === 'completed' && result.upstream_session_id && session?.addressId) {
        const [address] = await tx
          .select()
          .from(agentBusAddresses)
          .where(eq(agentBusAddresses.id, session.addressId))
          .for('update');
        if (
          !address ||
          address.enabled !== 1 ||
          address.archivedAt ||
          address.hostId !== hostId ||
          address.engine !== session.engine ||
          (address.currentSessionId && address.currentSessionId !== session.sessionId) ||
          (address.lastUpstreamSessionId && address.lastUpstreamSessionId !== result.upstream_session_id)
        )
          throw new ConflictError('Native completion binding changed');
        await tx
          .update(agentBusAddresses)
          .set({
            lastUpstreamSessionId: result.upstream_session_id,
            continuity: 'native',
            readiness: address.currentSessionId ? address.readiness : 'resumable',
            updatedAt: now(),
          })
          .where(eq(agentBusAddresses.id, address.id));
        const [portal] = session.sessionId
          ? await tx.select().from(agentSessions).where(eq(agentSessions.id, session.sessionId)).for('update')
          : [];
        if (portal && !portal.upstreamSessionId) {
          await tx
            .update(agentSessions)
            .set({ upstreamSessionId: result.upstream_session_id })
            .where(eq(agentSessions.id, portal.id));
          const [named] = await tx
            .select()
            .from(agentEvents)
            .where(and(eq(agentEvents.sessionId, portal.id), eq(agentEvents.eventType, 'session_named')))
            .orderBy(desc(agentEvents.id))
            .limit(1);
          const naming = named
            ? (JSON.parse(decrypt(named.payloadEnc, this.ctx.keyring)) as Record<string, unknown>)
            : null;
          if (naming && naming.native_session_id == null)
            await tx
              .insert(agentEvents)
              .values({
                sessionId: portal.id,
                clientEventId: `daemon:native-name:${id}`,
                eventType: 'session_named',
                source: 'bridge',
                payloadEnc: encrypt(
                  JSON.stringify({ ...naming, native_session_id: result.upstream_session_id }),
                  this.ctx.keyring,
                ),
                createdAt: now(),
              });
        }
      }
      await tx
        .update(operations)
        .set({ status: result.status, resultEnc: encoded, updatedAt: now() })
        .where(eq(operations.id, id));
      if (op.portalContentEnc && session?.sessionId) {
        const [binding] = await tx
          .select()
          .from(hostDaemonPortalBindings)
          .where(
            and(
              eq(hostDaemonPortalBindings.portalSessionId, session.sessionId),
              eq(hostDaemonPortalBindings.daemonSessionId, session.id),
            ),
          );
        if (binding) {
          const [reply] = await tx
            .select()
            .from(agentEvents)
            .where(
              and(
                eq(agentEvents.sessionId, session.sessionId),
                eq(agentEvents.eventType, 'assistant_message'),
              ),
            )
            .limit(1);
          if (result.status === 'completed' && !reply && result.reply.trim())
            await tx
              .insert(agentEvents)
              .values({
                sessionId: session.sessionId,
                clientEventId: `daemon:result:${op.id}`,
                eventType: 'assistant_message',
                source: 'bridge',
                payloadEnc: encrypt(
                  JSON.stringify({
                    text: result.reply,
                    message_id: op.id,
                    summary: 'New reply from the agent.',
                  }),
                  this.ctx.keyring,
                ),
                createdAt: now(),
              });
        }
      }
      const prompts = session?.sessionId
        ? await tx
            .select()
            .from(agentPrompts)
            .where(and(eq(agentPrompts.sessionId, session.sessionId), eq(agentPrompts.status, 'open')))
            .limit(1)
        : [];
      const status =
        session?.status === 'stopping' || result.status === 'stopped' || (!config || !daemonExecutionEnabled(config.settings))
          ? 'closed'
          : result.status === 'completed'
            ? prompts.length
              ? 'waiting'
              : 'idle'
            : result.status;
      if (session)
        await advisorTurnCompleted(tx, this.ctx.keyring, session, result, status, config?.settings.idle_minutes ?? 60);
      await tx.update(sessions).set({ status, lastActivityAt: now() }).where(eq(sessions.id, op.sessionId));
    });
    this.changed(hostId);
    return { stored: true };
  }
  async peerFinished(hostId: number, id: string, messageId: string) {
    if(this.owned)return this.owned.peerFinished(hostId,id,messageId);
    await this.db.transaction(async (tx) => {
      await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, hostId)).for('update');
      const [session] = await tx
        .select()
        .from(sessions)
        .where(and(eq(sessions.id, id), eq(sessions.hostId, hostId)))
        .for('update');
      const [message] = await tx.select().from(agentBusMessages).where(eq(agentBusMessages.id, messageId));
      if (!session || !message || message.targetAddressId !== session.addressId)
        throw new ForbiddenError('Remote delivery mismatch');
      if (session.activeMessageId !== messageId) return { stored: true };
      if (['leased', 'accepted'].includes(message.status)) throw new ConflictError('Delivery still active');
      const [config] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, hostId));
      await tx
        .update(sessions)
        .set({
          status:
            session.status === 'stopping' || (!config || !daemonExecutionEnabled(config.settings))
              ? 'closed'
              : message.status === 'ambiguous'
                ? 'unknown'
                : 'idle',
          activeMessageId: null,
          lastActivityAt: now(),
        })
        .where(and(eq(sessions.id, id), eq(sessions.activeMessageId, messageId)));
    });
    this.changed(hostId);
    return { stored: true };
  }
  private async expirePending(hostId: number) {
    if(this.owned)return this.owned.expirePending(hostId);
    await this.db.transaction(async tx => {
      const [locked] = await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, hostId)).for('update');
      if (!locked || !daemonExpired(locked.settings)) return;
      await tx.update(operations).set({ status: 'canceled', updatedAt: now() })
        .where(and(eq(operations.hostId, hostId), inArray(operations.status, ['queued', 'offered'])));
      await tx.update(sessions).set({ status: 'closed', lastActivityAt: now() })
        .where(and(eq(sessions.hostId, hostId), inArray(sessions.status, ['queued', 'idle', 'waiting'])));
    });
  }
  async sweep(hostId: number) {
    if(this.owned)return this.owned.sweep(hostId);
    const config = await this.settings(hostId);
    const work = await this.db.select().from(sessions).where(eq(sessions.hostId, hostId));
    const expiredSessions = work.filter(session =>
      ['closed', 'failed', 'unknown'].includes(session.status) &&
      Date.now() - Date.parse(session.lastActivityAt) > this.ctx.env.AGENT_PORTAL_RETENTION_HOURS * 3_600_000,
    ).map(session => session.id);
    if (expiredSessions.length) {
      const terminal = ['completed', 'failed', 'unknown', 'stopped', 'canceled', 'expired'];
      // Already-retired tombstones must not produce one zero-row UPDATE per
      // historical session on every daemon heartbeat. Keep IDs for retry safety.
      const eligible = await this.db.select({ id: operations.id }).from(operations).where(and(
        eq(operations.hostId, hostId), inArray(operations.sessionId, expiredSessions), inArray(operations.status, terminal),
      )).orderBy(asc(operations.id)).limit(500);
      if (eligible.length) await this.db.update(operations)
        .set({ promptEnc: '', resultEnc: null, claimId: null, status: 'retired' })
        .where(and(eq(operations.hostId, hostId), inArray(operations.id, eligible.map(operation => operation.id)), inArray(operations.status, terminal)));
    }

    for (const session of work) {
      if (session.status === 'queued') {
        await this.db.transaction(async (tx) => {
          await tx.select().from(hostDaemons).where(eq(hostDaemons.hostId, hostId)).for('update');
          const pending = await tx
            .select()
            .from(operations)
            .where(
              and(eq(operations.sessionId, session.id), inArray(operations.status, ['queued', 'offered'])),
            )
            .for('update');
          for (const op of pending) {
            if (Date.now() < offerDeadline(op.createdAt)) continue;
            await tx
              .update(operations)
              .set({ status: 'expired', updatedAt: now() })
              .where(eq(operations.id, op.id));
            await tx
              .update(sessions)
              .set({ status: 'failed', lastActivityAt: now() })
              .where(and(eq(sessions.id, session.id), eq(sessions.status, 'queued')));
          }
        });
      }

      if (['running', 'idle', 'waiting'].includes(session.status) && session.sessionId) {
        const prompts = await this.db
          .select()
          .from(agentPrompts)
          .where(and(eq(agentPrompts.sessionId, session.sessionId), eq(agentPrompts.status, 'open')));
        if (session.status !== 'running') {
          const status = prompts.length ? 'waiting' : 'idle';
          if (session.status !== status) {
            await this.db
              .update(sessions)
              .set({ status })
              .where(and(eq(sessions.id, session.id), eq(sessions.status, session.status)));
            session.status = status;
          }
        }
        if (
          !isStanding(session) &&
          prompts.some(
            (p) => Date.now() - Date.parse(p.createdAt) >= config.settings.question_minutes * 60_000,
          )
        ) {
          await this.stop(session.id, undefined, session, 'timeout');
          continue;
        }
      }
      if (!['idle', 'waiting'].includes(session.status)) continue;
      const pending = session.addressId
        ? await this.db
            .select({ id: agentBusMessages.id })
            .from(agentBusMessages)
            .where(
              and(
                eq(agentBusMessages.targetAddressId, session.addressId),
                inArray(agentBusMessages.status, ['queued', 'leased', 'accepted']),
              ),
            )
            .limit(1)
        : [];
      if (pending.length) continue;
      const minutes =
        session.status === 'waiting' ? config.settings.question_minutes : config.settings.idle_minutes;
      // A standing agent rests idle for as long as it takes; only a disabled daemon closes it.
      if (!daemonAccepting(config.settings) || (!isStanding(session) && Date.now() - Date.parse(session.lastActivityAt) >= minutes * 60_000))
        await this.stop(session.id, undefined, session, 'timeout');
    }
  }
  changed(hostId: number) {
    wsPublisher.publish('host.daemon.changed', { host_id: hostId });
  }
}
