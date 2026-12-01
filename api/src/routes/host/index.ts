import {persistAuditLog} from '../../services/audit-log.js';
import { ownerRuntimeFor, mutateOwnerState } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { ownedEngineState } from '../../control-plane/state/messaging.js';
import { requestHost } from '../../control-plane/state/admission.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hosts as hostsTable, type Host } from '../../db/schema.js';
import type { RouteContext } from '../index.js';
import { ApiError, ValidationError } from '../../http/errors.js';
import { nowIso } from '../../util/timestamp.js';
import { ENGINE_CODEX, ENGINE_HOST_FIELDS } from '../../util/engine.js';
import { resolveRequestEngine } from '../../util/engine-resolution.js';
import { resolveWrapperPlatform } from '../../util/wrapper-platform.js';
import { wsPublisher } from '../../ws/publisher.js';

import { ClientVersionsService } from '../../services/client-versions.js';
import { createHostAuthService } from '../../services/host-auth.js';
import { createInsecureWindowService } from '../../services/insecure-window.js';
import { createHostSyncService } from '../../services/host-sync.js';
import { SettingsService } from '../../services/settings.js';
import {
  applyHostVersionPolicy,
  createVersionSnapshotService,
} from '../../services/version-snapshot.js';
import { createWrapperBinRegistry } from '../../services/wrapper-bin-registry.js';
import { projectWrapperVersionSnapshot } from '../../services/wrapper-version-projection.js';
import { loadWrapperRollout, readRolloutEnabled, resolveHostWrapperTarget } from '../../services/wrapper-rollout.js';
import { assertHostEngineEnabled, type FleetEngineState } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { registerHostModelDefaultsRoutes } from './model-defaults.js';

/**
 * Registers /host/users, /host/lane (GET+POST), /versions, /cron/check,
 * /cron/report, /agents/retrieve, /config/retrieve.
 *
 * /versions is public — every other route requires a host API key. /cron/*
 * uses a slimmed-down auth that skips the insecure-window enforcement (cron
 * hits happen out-of-session and shouldn't roll the window).
 */
export async function registerHostRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  await registerHostModelDefaultsRoutes(app, ctx);
  const insecure = createInsecureWindowService({ db: ctx.db, env: ctx.env });
  const hostAuth = createHostAuthService({ db: ctx.db, env: ctx.env, insecure });
  const clientVersions = new ClientVersionsService(new SettingsService(ctx.db), app.log);
  const versions = createVersionSnapshotService({
    db: ctx.db,
    installationId: ctx.env.INSTALLATION_ID ?? null,
    refreshLatestClientVersion: async (engine) => {
      await clientVersions.availableClientVersion(false, engine);
    },
  });
  const sync = createHostSyncService({ db: ctx.db, versions });

  const binRoot = ctx.env.DATA_ROOT
    ? join(ctx.env.DATA_ROOT, 'wrapper', 'v2', 'bin')
    : resolve(import.meta.dirname, '..', '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');
  const binaries = createWrapperBinRegistry({ binRoot });

  app.get('/versions', async (req) => {
    if (await versions.flag('api_disabled', false)) {
      throw new ApiError('API disabled by administrator', { status: 503, code: 'api_disabled' });
    }
    return versions.summary(resolveRequestEngine(req, undefined, { fallback: ENGINE_CODEX }));
  });

  // POST /host/users — record username/hostname combos for uninstall cleanup.
  app.post('/host/users', async (req) => {
    const host = await hostAuth.authenticate(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const username = typeof body.username === 'string' ? body.username : null;
    const hostname = typeof body.hostname === 'string' ? body.hostname : null;
    const users = await sync.recordHostUser(host.id, username, hostname);
    return { users };
  });

  // GET /host/lane — current lane preference + effective lane.
  app.get('/host/lane', async (req) => {
    const host0 = await hostAuth.authenticate(req);
    assertCodexLaneRequest(req, host0, await readFleetEngineState(ctx.db));
    const host = host0.secure === 1 ? host0 : await insecure.enforce(host0, 'host_lane_get', req.clientIp);
    const lanePreference = normalizeLane(host.lanePreference);
    return {
      lane_preference: lanePreference,
      effective_lane: lanePreference ?? 'normal',
      host_id: host.id,
      fqdn: host.fqdn,
    };
  });

  // POST /host/lane — set lane preference.
  app.post('/host/lane', async (req) => {
    const host0 = await hostAuth.authenticate(req);
    assertCodexLaneRequest(req, host0, await readFleetEngineState(ctx.db));
    const host = host0.secure === 1 ? host0 : await insecure.enforce(host0, 'host_lane_set', req.clientIp);
    const body = (req.body && typeof req.body === 'object' ? req.body : null) as Record<string, unknown> | null;
    if (!body || !('lane' in body)) throw new ValidationError('lane is required (set null to clear)', { param: 'lane' });
    const lane = body.lane;
    if (lane !== null && typeof lane !== 'string') throw new ValidationError('lane must be one of: normal or null', { param: 'lane' });
    // `spark` is retired (codex-cli 0.158.0 removed the model, the usage endpoint
    // dropped its bucket). wrapper <= 0.9.5 still POSTs it for `cdx lane spark`,
    // so accept it and store null (inherit) — `normal` would pin gpt-6-astra over
    // a per-host model override the operator may have chosen.
    const retired = typeof lane === 'string' && lane.toLowerCase().trim() === 'spark';
    const normalized = normalizeLane(lane);
    if (!retired && lane !== null && typeof lane === 'string' && lane.trim() !== '' && normalized === null) {
      throw new ValidationError('lane must be one of: normal or null', { param: 'lane' });
    }
    const owner=ownerRuntimeFor(ctx.db);
    if(owner){
      await mutateOwnerState(owner,{kind:'host.lane.set',payload:{hostId:host.id,lane:normalized},prepare(command){
        const current=command.snapshot.hosts.get(host.id);if(!current)throw new Error('Host unavailable');
        assertHostEngineEnabled(requestHost(current,host.apiKey),ENGINE_CODEX,ownedEngineState(command.snapshot));
        const at=nowIso();
        if(current.lanePreference!==normalized)stageUpdate(command,'hosts',host.id,{lanePreference:normalized,updatedAt:at});
        command.write(tx=>persistAuditLog(tx, {hostId:host.id,action:'host.lane.set',details:JSON.stringify({fqdn:current.fqdn,lane_preference:normalized,effective_lane:normalized??'normal'}),createdAt:at}));return null;
      }});
      wsPublisher.publish('host.updated',{id:host.id,fqdn:host.fqdn});
      return {lane_preference:normalized,effective_lane:normalized??'normal',host_id:host.id,fqdn:host.fqdn};
    }
    await ctx.db
      .update(hostsTable)
      .set({ lanePreference: normalized, updatedAt: nowIso() })
      .where(eq(hostsTable.id, host.id));
    const updated = await ctx.db.select().from(hostsTable).where(eq(hostsTable.id, host.id)).limit(1);
    const eff = normalizeLane(updated[0]?.lanePreference ?? null) ?? 'normal';
    await persistAuditLog(ctx.db, {
      hostId: host.id,
      action: 'host.lane.set',
      details: JSON.stringify({ fqdn: host.fqdn, lane_preference: normalized, effective_lane: eff }),
      createdAt: nowIso(),
    });
    wsPublisher.publish('host.updated', { id: host.id, fqdn: host.fqdn });
    return {
      lane_preference: normalized,
      effective_lane: eff,
      host_id: host.id,
      fqdn: host.fqdn,
    };
  });

  // POST /cron/check — slimmed auto-update probe.
  app.post('/cron/check', async (req) => {
    const host = await hostAuth.authenticate(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const engine = resolveRequestEngine(req, body, { legacyUserAgentInference: true, fallback: ENGINE_CODEX });
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    const submittedClient = typeof body.client_version === 'string' ? body.client_version : null;
    const submittedWrapper = typeof body.wrapper_version === 'string' ? body.wrapper_version : null;
    // A wrapper re-resolving its engine target on the way out of an interactive
    // session (see maybeEnsureClaude) asks the same question cron does, but it
    // is not cron: letting it stamp last_cron_check would keep the field fresh
    // on a host whose cron has been dead for weeks.
    const probe = body.probe === true;
    const requestedPlatform = resolveWrapperPlatform(req.headers);
    const baseUrl = resolvePublicBaseUrl(req, ctx.env.PUBLIC_BASE_URL);
    const fleetSnapshot = await versions.summary(engine);
    // Staged rollout: a host not yet admitted keeps its current cxx target.
    // The signed config's wrapper block applies the same gate (wrapper-config.ts).
    const gatedSnapshot = fleetSnapshot.wrapper_version
      ? {
          ...fleetSnapshot,
          wrapper_version: resolveHostWrapperTarget(
            (await readRolloutEnabled(ctx.db, ctx.env)).enabled ? await loadWrapperRollout(ctx.db) : null,
            host.id,
            fleetSnapshot.wrapper_version,
            submittedWrapper,
          ),
        }
      : fleetSnapshot;
    const summary = applyHostVersionPolicy(
      await projectWrapperVersionSnapshot({
        snapshot: gatedSnapshot,
        engine,
        platform: requestedPlatform,
        publicBaseUrl: baseUrl,
        binaries,
      }),
      host,
      engine,
    );
    const targetWrapper = summary.wrapper_version;

    if (!probe && ownerRuntimeFor(ctx.db)) {
      await mutateOwnerState(ownerRuntimeFor(ctx.db)!,{kind:'host.cron.checked',payload:{hostId:host.id,engine},prepare(command){
        const at=nowIso();stageUpdate(command,'hosts',host.id,{lastCronCheck:at,updatedAt:at});return null;
      }});
    } else if (!probe) {
      await ctx.db
        .update(hostsTable)
        .set({ lastCronCheck: nowIso(), updatedAt: nowIso() })
        .where(eq(hostsTable.id, host.id));
    }

    if (!summary.auto_update_enabled) {
      return {
        action: 'disable',
        wrapper: { action: 'no_update', target_version: null, sha256: null, url: null },
      };
    }

    // OpenAI's release channel and the independently packaged pfSense port
    // advance separately. Explicit per-host pins still take precedence.
    let targetClient = summary.client_version_override ?? summary.client_version;
    if (engine === ENGINE_CODEX && requestedPlatform.os === 'freebsd' && requestedPlatform.arch === 'amd64') {
      const current = submittedClient && /^\d+\.\d+\.\d+$/.test(normalizeVersionForCompare(submittedClient)) ? submittedClient : null;
      const marker = join(binRoot, '..', 'ports', 'pfsense', 'accepted-version');
      const accepted = await readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      if (accepted.trim() !== '0.171.0') {
        if (!current) throw new ApiError('Enable or seed the pfSense package bakery; see docs/pfsense-codex-pilot.md', { status: 503, code: 'pfsense_packages_unavailable' });
        targetClient = current;
      } else if (submittedWrapper && compareSemver(normalizeVersionForCompare(submittedWrapper), '0.9.224') <= 0) {
        // A pre-bakery binary knows only the retired rolling package set.
        // Let it upgrade the wrapper first and ask again with the new installer.
        targetClient = current;
      } else {
        targetClient = summary.client_version_override ?? '0.171.0';
      }
    }
    const wrapperUpdate = {
      action: 'no_update' as 'no_update' | 'update',
      target_version: targetWrapper,
      sha256: summary.wrapper_sha256,
      url: summary.wrapper_url,
    };

    let needClient = false;
    if (targetClient && submittedClient) {
      const submittedComparable = normalizeVersionForCompare(submittedClient);
      const targetComparable = normalizeVersionForCompare(targetClient);
      // If submittedClient can't be parsed as semver (e.g. "unknown"), treat
      // as not-installed so the server always pushes the update.
      const submittedIsSemver = /^\d/.test(submittedComparable);
      needClient = !submittedIsSemver || (summary.client_version_enforce_exact
        ? submittedComparable !== targetComparable
        : compareSemver(submittedComparable, targetComparable) < 0);
    } else if (targetClient && !submittedClient) {
      needClient = true;
    }

    let needWrapper = false;
    if (targetWrapper && summary.wrapper_sha256 !== null && summary.wrapper_url !== null) {
      if (!submittedWrapper) {
        needWrapper = true;
      } else {
        const submittedWrapperComparable = normalizeVersionForCompare(submittedWrapper);
        const targetWrapperComparable = normalizeVersionForCompare(targetWrapper);
        const submittedWrapperIsSemver = /^\d/.test(submittedWrapperComparable);
        needWrapper = !submittedWrapperIsSemver || compareSemver(submittedWrapperComparable, targetWrapperComparable) < 0;
      }
      if (needWrapper) wrapperUpdate.action = 'update';
    }

    if (!needClient && !needWrapper) {
      return { action: 'no_update', wrapper: wrapperUpdate };
    }
    return {
      action: needClient ? 'update' : 'no_update',
      target_version: needClient ? targetClient : null,
      tag: targetClient,
      enforce_exact: summary.client_version_enforce_exact,
      wrapper: wrapperUpdate,
    };
  });

  // POST /cron/report — host reports its current versions.
  app.post('/cron/report', async (req) => {
    const host = await hostAuth.authenticate(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const clientVersion = typeof body.client_version === 'string' ? body.client_version : null;
    const wrapperVersion = typeof body.wrapper_version === 'string' ? body.wrapper_version : null;
    if (!clientVersion && !wrapperVersion) {
      throw new ValidationError('client_version or wrapper_version is required');
    }
    const engine = resolveRequestEngine(req, body, { legacyUserAgentInference: true, fallback: ENGINE_CODEX });
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    const fields = ENGINE_HOST_FIELDS[engine];
    const previousClient = (host as unknown as Record<string, unknown>)[fields.clientVersion];
    const previousWrapper = (host as unknown as Record<string, unknown>)[fields.wrapperVersion];
    const patch = {
      ...(clientVersion ? { [fields.clientVersion]: clientVersion } : {}),
      ...(wrapperVersion ? { [fields.wrapperVersion]: wrapperVersion } : {}),
      updatedAt: nowIso(),
    };
    const owner=ownerRuntimeFor(ctx.db);
    if(owner){
      const changed=!!((clientVersion&&previousClient!==clientVersion)||(wrapperVersion&&previousWrapper!==wrapperVersion));
      if(!changed)return {recorded:true};
      await mutateOwnerState(owner,{kind:'host.versions.report',payload:{hostId:host.id,engine,clientVersion,wrapperVersion},prepare(command){
        const current=command.snapshot.hosts.get(host.id);if(!current)throw new Error('Host unavailable');
        assertHostEngineEnabled(requestHost(current,host.apiKey),engine,ownedEngineState(command.snapshot));
        if((!clientVersion||current[fields.clientVersion]===clientVersion)&&(!wrapperVersion||current[fields.wrapperVersion]===wrapperVersion))return null;
        stageUpdate(command,'hosts',host.id,patch);
        command.write(tx=>persistAuditLog(tx, {hostId:host.id,action:'cron.update_reported',details:JSON.stringify({engine,client:{reported:clientVersion},wrapper:{reported:wrapperVersion}}),createdAt:nowIso()}));return null;
      }});
      wsPublisher.publish('host.updated',{id:host.id,fqdn:host.fqdn,source:'cron_report'});
      if(clientVersion&&previousClient!==clientVersion)wsPublisher.publish('host.updated',{id:host.id,fqdn:host.fqdn,field:fields.clientVersion});
      return {recorded:true};
    }
    await ctx.db.update(hostsTable).set(patch).where(eq(hostsTable.id, host.id));
    if ((clientVersion && previousClient !== clientVersion) || (wrapperVersion && previousWrapper !== wrapperVersion)) await persistAuditLog(ctx.db, {
      hostId: host.id,
      action: 'cron.update_reported',
      details: JSON.stringify({ engine, client: { reported: clientVersion }, wrapper: { reported: wrapperVersion } }),
      createdAt: nowIso(),
    });
    wsPublisher.publish('host.updated', { id: host.id, fqdn: host.fqdn, source: 'cron_report' });
    // The stored CLI version selects rendered native config (Codex profile files,
    // native-settings support). A real change is a content change for this host;
    // the routine report above stays excluded so reports cannot loop.
    if (clientVersion && previousClient !== clientVersion) {
      wsPublisher.publish('host.updated', { id: host.id, fqdn: host.fqdn, field: fields.clientVersion });
    }
    return { recorded: true };
  });

  // /agents/retrieve and /config/retrieve are owned by the projects-client
  // worktree (Phase 2.6) via its host-agents service. Registration moved
  // there to avoid Fastify duplicate-route errors at boot.
}

function assertCodexLaneRequest(req: FastifyRequest, host: Host, fleet: FleetEngineState): void {
  const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : undefined;
  const engine = resolveRequestEngine(req, body, { legacyUserAgentInference: true, fallback: ENGINE_CODEX });
  if (engine !== ENGINE_CODEX) {
    throw new ValidationError('Quota lanes are supported only for engine "codex"', { param: 'engine' });
  }
  assertHostEngineEnabled(host, engine, fleet);
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

function resolvePublicBaseUrl(req: FastifyRequest, envBase: string | undefined): string {
  if (envBase) return envBase.replace(/\/+$/, '');
  const proto = headerString(req.headers['x-forwarded-proto']) ?? req.protocol ?? 'http';
  const host =
    headerString(req.headers['x-forwarded-host']) ?? headerString(req.headers.host) ?? 'localhost';
  return `${proto}://${host}`;
}

function normalizeLane(value: unknown): 'normal' | null {
  if (typeof value !== 'string') return null;
  return value.toLowerCase().trim() === 'normal' ? 'normal' : null;
}

function normalizeVersionForCompare(value: string): string {
  return value.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? value;
}

function compareSemver(a: string, b: string): number {
  const partsA = a.split(/[.+-]/).map((p) => Number(p));
  const partsB = b.split(/[.+-]/).map((p) => Number(p));
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const pa = partsA[i] ?? 0;
    const pb = partsB[i] ?? 0;
    if (Number.isFinite(pa) && Number.isFinite(pb)) {
      if (pa !== pb) return pa - pb;
    } else {
      const sa = a.split(/[.+-]/)[i] ?? '';
      const sb = b.split(/[.+-]/)[i] ?? '';
      if (sa !== sb) return sa < sb ? -1 : 1;
    }
  }
  return 0;
}
