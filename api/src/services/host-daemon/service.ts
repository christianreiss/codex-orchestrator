import { assertHeadlessPrompt } from '../headless-prompt.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { DaemonOperations } from '../../control-plane/streams/daemon-operations.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { ownerSettled } from '../../control-plane/state/owner-liveness.js';
import { hostPresenceViews } from '../host-presence.js';
import { type ChatMetadata } from '../agent-chat/contracts.js';
import type { RouteContext } from '../../routes/index.js';
import { activeHostEngines } from '../host-engine-policy.js';
import { readFleetEngineState } from '../engine-switch.js';
import { daemonHealth, daemonExpired, type DaemonRuntime, type DaemonSettings } from './policy.js';
import { ENGINE_HOST_FIELDS, type Engine } from '../../util/engine.js';

import { daemonAccess } from './access.js';
import { planApprovedPrompt, type DaemonPermissionMode } from './permission-mode.js';
import { plansEnabled } from '../plans/module.js';
export interface PortalDaemonInput {
  /** The companion device that follows the conversation; absent when the console sends it. */
  deviceId?: string;
  content: string;
  author: string;
  metadata?: ChatMetadata;
  promptId?: string;
  version?: number;
}

export class HostDaemonService {
  constructor(private ctx: RouteContext) {}
  private get db() {
    return this.ctx.db;
  }
  private get owned() { const owner=ownerRuntimeFor(this.db);return new DaemonOperations(this.ctx,owner); }
  async host(id: number) {
    return this.owned.host(id);
  }
  async settings(id: number) {
    await this.owned.expirePending(id);return this.owned.settings(id);
  }
  async view(id: number) {
    const [host, row, work] = await Promise.all([
      this.host(id),
      this.settings(id),
      Promise.resolve(this.owned.owner.state.snapshot().table('hostDaemonSessions').by('hostId',id)),
    ]);
    const engines = activeHostEngines(host.engines, await readFleetEngineState(this.db));
    const runtime = row.runtime
      ? {
          ...row.runtime,
          connected: ownerPresence(this.owned.owner).hasDaemon(id,row.runtime.instance_id),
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
      true,
      ownerSettled(this.owned.owner),
    );
    const access = daemonAccess(host);
    if (row.settings.enabled && !access.allowed) {
      if (access.reason === 'host_access_blocked') health.state = 'red';
      else if (health.state === 'green') health.state = 'yellow';
      health.reasons.unshift(access.reason!);
    }
    const flags = this.owned.owner.state.snapshot().table('versions').all().filter(v=>['api_disabled','agent_messaging_enabled'].includes(v.name));
    if (
      row.settings.enabled &&
      (flags.some((f) => f.name === 'api_disabled' && f.version === '1') ||
        !flags.some((f) => f.name === 'agent_messaging_enabled' && f.version === '1'))
    ) {
      health.state = 'red';
      health.reasons.unshift('messaging_or_api_disabled');
    }
    const [spawn] = this.owned.owner.state.snapshot().table('hostSpawns').by('targetHostId',id).slice(0,1).map(r=>({sourceHostId:r.sourceHostId,operationId:r.id}));
    return {
      spawn: spawn ?? null,
      daemon_mode: !row.settings.lifetime_minutes ? 'permanent' : 'timed',
      deadline_expired: daemonExpired(row.settings),
      host_id: id,
      fqdn: host.fqdn,
      /** The host itself has a connection, whatever its daemon does. */
      host_online: (await hostPresenceViews(this.db, [host])).get(id)?.presence === 'online',
      ...row.settings,
      health,
      access,
      engines: runtime?.engines ?? [],
      permission_mode_version: row.runtime?.permission_mode_version ?? 0,
      effort_version: row.runtime?.effort_version ?? 0,
      sessions: work,
    };
  }
  async configure(id: number, settings: DaemonSettings) {
    return this.configureSettings(id, () => settings);
  }
  async configureEnabled(id: number, enabled: boolean) {
    return this.configureSettings(id, (settings) => ({ ...settings, enabled }));
  }
  private async configureSettings(id: number, resolve: (settings: DaemonSettings) => DaemonSettings) {
    await this.owned.configure(id,resolve);return this.view(id);
  }
  async connect(id: number, input: Omit<DaemonRuntime, 'generation' | 'heartbeat_at' | 'connected'>) {
    return this.owned.connect(id,input);
  }
  async heartbeat(id: number, generation: string, engines: string[], error: string | null) {
    return this.owned.heartbeat(id,generation,engines,error);
  }
  async disconnect(id: number, generation: string) {
    return this.owned.disconnect(id,generation);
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
    options: { internal?: boolean; model?: string; connected?: boolean } = {},
  ) {
    assertHeadlessPrompt(input.engine, input.prompt);
    // `default` and absence are one request: both pass no native flag.
    if (input.permission_mode !== 'plan') {
      const { permission_mode: _default, ...rest } = input;
      input = rest;
    }
    return this.owned.start(input,owner,portalInput,options);
  }
  async session(id: string, owner?: string) {
    return this.owned.session(id,owner);
  }
  async turn(id: string, prompt: string, clientId: string, owner?: string, portalInput?: PortalDaemonInput) {
    return this.owned.turn(id,prompt,clientId,owner,portalInput);
  }
  async stop(
    id: string,
    owner?: string,
    expected?: { status: string; lastActivityAt: string },
    actor = owner ?? 'operator',
  ) {
    return this.owned.stop(id,owner,expected,actor);
  }
  /**
   * Switch a session's native permission mode for its next turn. The plan
   * approval path stores `default`; a running turn keeps the mode it started with.
   */
  async setPermissionMode(id: string, mode: DaemonPermissionMode, owner?: string, actor = owner ?? 'operator') {
    return this.owned.setPermissionMode(id,mode,owner,actor);
  }
  /** The turn that resumes a session after the operator approved its plan. */
  approvedPlanPrompt(): string {
    return planApprovedPrompt(plansEnabled(this.owned.owner.state.snapshot()));
  }
  /** Mark or unmark a standing agent (operator only); see ./standing.ts. */
  async setStanding(id: string, standing: boolean, actor: string) {
    return this.owned.setStanding(id, standing, actor);
  }
  /** Empty transport ticks do not mutate state and need no admission locks. */
  async hasPendingOffer(id: number): Promise<boolean> {
    this.owned.owner.assertOwner();return this.owned.owner.state.snapshot().table('hostDaemonOperations').by('hostId',id).some(o=>['queued','offered'].includes(o.status));
  }
  async offer(id: number, generation: string) {
    return this.owned.offer(id,generation);
  }
  async accept(hostId: number, id: string, claim: string) {
    return this.owned.accept(hostId,id,claim);
  }
  async bind(hostId: number, operationId: string, claim: string, sessionId: string, addressId: string) {
    return this.owned.bind(hostId,operationId,claim,sessionId,addressId);
  }
  async bindPeer(hostId: number, sessionId: string, addressId: string) {
    return this.owned.bindPeer(hostId,sessionId,addressId);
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
    return this.owned.complete(hostId,id,claim,result);
  }
  async peerFinished(hostId: number, id: string, messageId: string) {
    return this.owned.peerFinished(hostId,id,messageId);
  }
  async sweep(hostId: number) {
    return this.owned.sweep(hostId);
  }
}
