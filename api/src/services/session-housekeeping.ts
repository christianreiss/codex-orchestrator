import {persistAuditLog} from './audit-log.js';
import { wsPublisher } from '../ws/publisher.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { versions} from '../db/schema.js';
import { and, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { sessionHousekeepingReservations } from '../db/schema.js';
import { ENGINES, type Engine } from '../util/engine.js';
import { activeHostEngines } from './host-engine-policy.js';
import { readFleetEngineState } from './engine-switch.js';
import { SettingsService } from './settings.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { ownerPresence, type ConnectionPresence } from '../control-plane/presence.js';
import { retentionFacts } from './server-retention/ram.js';
import { daemonSessionDeliverable } from './host-daemon/standing.js';

/**
 * Native sessions the host must keep. A running session, a live watchdog's and
 * an open quota stop's session always stay. An address's last native session
 * stays only while work can still resume it (a retention live hold: wake,
 * watchdog, open work or dependency, reboot, unsettled message; a message
 * settled `ambiguous` or with an `unknown` task result, which a redrive or a
 * fresh-start grant resumes there; or a daemon session the relay may still
 * deliver to, which every standing agent is) or
 * while the address was seen within the host's own housekeeping
 * `retention_days`; after that it is an idle session like any other. A message
 * sent later to such an address is settled dead `native_transcript_missing`
 * by the host's relay (agentbus checkNativeTranscript), never a fresh session.
 */
function ownedProtection(snapshot: OwnerStateSnapshot, hostId: number, engine: Engine, presence: ConnectionPresence, now = Date.now()): string[] {
  const seenSince = new Date(now - ownedPolicy(snapshot, engine, hostId).retention_days * 86_400_000).toISOString();
  // protectedAddresses: the live holds plus both addresses of a settled-uncertain message.
  const held = new Set(retentionFacts(snapshot, new Date(now).toISOString(), presence).protectedAddresses);
  const addresses = snapshot.addresses.by('hostId', hostId).filter(row => row.engine === engine);
  const ids = new Set(addresses.map(row => row.id));
  for (const daemon of snapshot.table('hostDaemonSessions').by('hostId', hostId))
    if (daemon.addressId && daemonSessionDeliverable(daemon)) held.add(daemon.addressId);
  const kept = addresses.filter(row => held.has(row.id) || (!row.archivedAt && row.lastSeenAt > seenSince));
  const sessions = snapshot.sessions.by('hostId', hostId).filter(row => row.engine === engine && !row.endedAt);
  const watchdogs = snapshot.table('agentWatchdogs').all().filter(row => ids.has(row.targetAddressId) && ['watching','recovering','capacity_wait'].includes(row.status));
  const stops = snapshot.table('agentQuotaStops').all().filter(row => row.hostId === hostId && row.engine === engine && ['open', 'recovering'].includes(row.state));
  return [...new Set([...kept.map(row => row.lastUpstreamSessionId), ...sessions.map(row => row.upstreamSessionId), ...watchdogs.map(row => row.nativeSessionId), ...stops.map(row => row.nativeSessionId)].filter((id): id is string => !!id))];
}
function ownedPolicy(snapshot: OwnerStateSnapshot, engine: Engine, hostId: number) {
  const raw = snapshot.setting(key(engine, hostId)), fleetRaw = snapshot.setting(key(engine));
  const fleet = fleetRaw ? validateHousekeeping(JSON.parse(fleetRaw)) : { ...DEFAULT_HOUSEKEEPING };
  const override = raw ? validateHousekeeping(JSON.parse(raw)) : null;
  return { ...(override ?? fleet), source: override ? 'host' : 'fleet', override, fleet };
}

export interface HousekeepingPolicy { enabled: boolean; retention_days: number; max_bytes: number; min_age_days: number }
export const DEFAULT_HOUSEKEEPING: HousekeepingPolicy = { enabled: true, retention_days: 30, max_bytes: 5 * 1024 ** 3, min_age_days: 7 };
export function validateHousekeeping(value: unknown): HousekeepingPolicy {
  const p = value as HousekeepingPolicy;
  if (!p || typeof p.enabled !== 'boolean' || !Number.isInteger(p.retention_days) || p.retention_days < 1 || p.retention_days > 3650 ||
      !Number.isSafeInteger(p.max_bytes) || p.max_bytes < 1024 ** 2 || p.max_bytes > 1024 ** 4 ||
      !Number.isInteger(p.min_age_days) || p.min_age_days < 1 || p.min_age_days > p.retention_days)
    throw new ValidationError('Housekeeping needs enabled, retention_days (1–3650), max_bytes (1 MiB–1 TiB), and min_age_days (1–retention_days)');
  return { enabled: p.enabled, retention_days: p.retention_days, max_bytes: p.max_bytes, min_age_days: p.min_age_days };
}
const key = (engine: Engine, hostId?: number) => `session_housekeeping_${engine}${hostId == null ? '' : `_host_${hostId}`}`;
export async function housekeepingPolicy(db: Database, engine: Engine, hostId?: number) {
  const settings = new SettingsService(db);
  const raw = hostId == null ? null : await settings.getRaw(key(engine, hostId));
  const fleetRaw = await settings.getRaw(key(engine));
  const fleet = fleetRaw ? validateHousekeeping(JSON.parse(fleetRaw)) : { ...DEFAULT_HOUSEKEEPING };
  return { ...(raw ? validateHousekeeping(JSON.parse(raw)) : fleet), source: raw ? 'host' : 'fleet', override: raw ? validateHousekeeping(JSON.parse(raw)) : null, fleet };
}
export async function storeHousekeeping(db: Database, engine: Engine, value: unknown, hostId?: number) {
  const owner=ownerRuntimeFor(db);
  const normalized=value===null&&hostId!=null?null:validateHousekeeping(value);
  await mutateOwnerState(owner,{kind:'housekeeping.policy',payload:{engine,hostId:hostId??null,policy:normalized as unknown as import('../control-plane/commands.js').Json},prepare(ctx){
    if(hostId&&!ctx.snapshot.hosts.has(hostId))throw new Error('Host not found');
    const at=new Date().toISOString(),row={name:key(engine,hostId),version:normalized===null?'':JSON.stringify(normalized),updatedAt:at};
    ctx.draft.upsert('versions',row);ctx.write(tx=>tx.insert(versions).values(row).onDuplicateKeyUpdate({set:{version:row.version,updatedAt:at}}));
    const details={engine,policy:normalized};ctx.write(tx=>persistAuditLog(tx, {hostId:hostId??null,action:'admin.session_housekeeping',details:JSON.stringify(details),createdAt:at}));adminAudit(ctx,'settings.changed',details,at,hostId??null);return null;
  }});
  wsPublisher.publish('settings.changed',{key:key(engine,hostId)});
  return housekeepingPolicy(db,engine,hostId);
}

/** What a host last reported for one engine. A skip carries why, and since when no run has completed. */
export interface HousekeepingReport { engine: Engine; observed_at: string; outcome?: string; reason?: string; skipped_since?: string; [count: string]: string | number | undefined }
const reportKey = (engine: Engine, hostId: number) => `session_housekeeping_report_${engine}_host_${hostId}`;
/** Counts, codes and one date: transcripts, paths and process names never leave the host's own output. */
export async function storeHousekeepingReport(db: Database, hostId: number, engine: Engine, value: unknown) {
  const report = (value ?? {}) as Record<string, unknown>;
  const safe: HousekeepingReport = { engine, observed_at: nowIso() };
  for (const name of ['bytes_before', 'bytes_after', 'freed_bytes', 'deleted', 'protected', 'candidates']) {
    const count = report[name];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) safe[name] = count;
  }
  for (const name of ['outcome', 'reason'] as const) {
    const code = report[name];
    if (typeof code === 'string' && /^[a-z_]{1,80}$/.test(code)) safe[name] = code;
  }
  const since = typeof report.skipped_since === 'string' ? Date.parse(report.skipped_since) : NaN;
  if (since <= Date.now()) safe.skipped_since = new Date(since).toISOString();
  await new SettingsService(db).set(reportKey(engine, hostId), JSON.stringify(safe), { publish: false });
}
export async function housekeepingReports(db: Database, hostId: number): Promise<Record<Engine, HousekeepingReport | null>> {
  const settings = new SettingsService(db);
  return Object.fromEntries(await Promise.all(ENGINES.map(async engine => {
    const raw = await settings.getRaw(reportKey(engine, hostId));
    return [engine, raw ? JSON.parse(raw) as HousekeepingReport : null];
  }))) as Record<Engine, HousekeepingReport | null>;
}
const STALLED_AFTER_MS = 7 * 86_400_000;
/** Hosts whose cleanup is switched on and has not completed for a week, longest first. */
export async function stalledHousekeeping(db: Database, now = Date.now()) {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const rows = owner.state.snapshot().hosts.all();
  const fleet = await readFleetEngineState(db);
  const found = await Promise.all(rows.map(async host => {
    const [reports, active] = [await housekeepingReports(db, host.id), activeHostEngines(host.engines, fleet)];
    const stalled = [];
    for (const engine of ENGINES) {
      const since = reports[engine]?.skipped_since;
      if (!since || !active.includes(engine) || now - Date.parse(since) < STALLED_AFTER_MS) continue;
      if ((await housekeepingPolicy(db, engine, host.id)).enabled) stalled.push({ host_id: host.id, fqdn: host.fqdn, engine, reason: reports[engine]!.reason ?? null, skipped_since: since, observed_at: reports[engine]!.observed_at });
    }
    return stalled;
  }));
  return found.flat().sort((a, b) => a.skipped_since.localeCompare(b.skipped_since) || a.fqdn.localeCompare(b.fqdn));
}
export async function housekeepingProtection(db: Database, hostId: number, engine: Engine) {
  const owner = ownerRuntimeFor(db); owner.assertOwner(); return ownedProtection(owner.state.snapshot(), hostId, engine, ownerPresence(owner));
}
export async function reserveHousekeeping(db: Database, hostId: number, engine: Engine, token: string) {
  const owner = ownerRuntimeFor(db);
  return mutateOwnerState(owner, { kind:'housekeeping.reserve', principal:`host:${hostId}`, payload:{hostId,engine,token}, prepare(ctx) {
    if (!ctx.snapshot.hosts.has(hostId)) throw new ConflictError('Host no longer exists','host_not_found');
    const prior = ctx.snapshot.table('sessionHousekeepingReservations').by('hostId',hostId).find(row => row.engine === engine);
    if (prior && prior.token !== token) throw new ConflictError('Another housekeeping journal owns this engine','session_housekeeping_busy');
    if (!prior) { const row={hostId,engine,token,createdAt:nowIso()}; ctx.draft.upsert('sessionHousekeepingReservations',row); ctx.write(tx=>tx.insert(sessionHousekeepingReservations).values(row)); }
    return JSON.parse(JSON.stringify({protected_ids:ownedProtection(ctx.snapshot,hostId,engine,ownerPresence(owner)),policy:ownedPolicy(ctx.snapshot,engine,hostId)})) as import('../control-plane/commands.js').Json;
  } }) as unknown as Promise<{protected_ids:string[];policy:ReturnType<typeof ownedPolicy>}>;
}
export async function releaseHousekeeping(db: Database, hostId: number, engine: Engine, token: string) {
  const owner = ownerRuntimeFor(db);
  if (!owner.state.snapshot().table('sessionHousekeepingReservations').by('hostId',hostId).some(row=>row.engine===engine&&row.token===token)) return;
     await mutateOwnerState(owner,{kind:'housekeeping.release',principal:`host:${hostId}`,payload:{hostId,engine,token},prepare(ctx){for(const row of ctx.draft.table('sessionHousekeepingReservations').by('hostId',hostId))if(row.engine===engine&&row.token===token){ctx.draft.removeRow('sessionHousekeepingReservations',row);ctx.write(tx=>tx.delete(sessionHousekeepingReservations).where(and(eq(sessionHousekeepingReservations.hostId,hostId),eq(sessionHousekeepingReservations.engine,engine),eq(sessionHousekeepingReservations.token,token))));}return null;}}); return;
}
