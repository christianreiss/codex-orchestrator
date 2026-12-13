/**
 * Fleet-wide "destroy engine".
 *
 * Suspending an engine (`engine-switch.ts`) keeps everything. Destroying it
 * asks every host that carries the engine to remove it completely — signed
 * config, binaries, shims, aliases, homes and credentials — and to report back.
 * The server side is a request flag plus one progress row per host:
 *
 *   - `versions` row `<engine>_engine_destroy` holds the request (JSON).
 *   - `engine_destroy_hosts` holds per-host status (`pending|running|done|failed`)
 *     for every host `destroyTargetsHost` names: it carries the engine or once
 *     reported it. A targeted host without a row (it gained the engine later)
 *     still gets the directive, counts as pending, and gets its row on report.
 *   - The signed wrapper config carries `host.destroy_engines` while a request
 *     exists, so a host acts on its next sync; the wrapper is idempotent and
 *     remembers the request id it already completed.
 *   - `purgeEngineServerData` is a separate, later step: it drops the engine's
 *     stored credentials and accounts and unassigns it from hosts.
 *
 * A request needs the engine to be suspended first, and re-enabling is refused
 * until the request is cancelled or the engine's data is gone.
 */
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { ownedDestroyRequests, ownedDestroyProgress, requestOwnedEngineDestroy, cancelOwnedEngineDestroy, recordOwnedDestroyReport, purgeOwnedEngine } from '../control-plane/streams/engine-destroy.js';
import type { Database } from '../db/client.js';
import { wsPublisher } from '../ws/publisher.js';
import { ENGINES, type Engine } from '../util/engine.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import { destroyTargetsHost } from './host-engine-policy.js';

export const ENGINE_DESTROY_FLAGS: Readonly<Record<Engine, string>> = Object.freeze({
  codex: 'codex_engine_destroy',
  claude: 'claude_engine_destroy',
  grok: 'grok_engine_destroy', kimi: 'kimi_engine_destroy',
});
export const DESTROY_STATUSES = ['running', 'done', 'failed'] as const;
export type DestroyStatus = 'pending' | (typeof DESTROY_STATUSES)[number];

export interface DestroyRequest {
  engine: Engine;
  request_id: string;
  requested_at: string;
  requested_by: string | null;
}

function parseRequest(engine: Engine, raw: string | null | undefined): DestroyRequest | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<DestroyRequest>;
    if (typeof v.request_id !== 'string' || !v.request_id) return null;
    return {
      engine,
      request_id: v.request_id,
      requested_at: typeof v.requested_at === 'string' ? v.requested_at : '',
      requested_by: typeof v.requested_by === 'string' ? v.requested_by : null,
    };
  } catch {
    return null;
  }
}

/** Open destroy requests in the given settings, one per engine at most. */
export function destroyRequestsFrom(setting: (name: string) => string | null | undefined): DestroyRequest[] {
  return ENGINES.flatMap((engine) => parseRequest(engine, setting(ENGINE_DESTROY_FLAGS[engine])) ?? []);
}

/** Open destroy requests, one per engine at most. */
export async function readDestroyRequests(db: Pick<Database, 'select'>): Promise<DestroyRequest[]> {
  const owner=ownerRuntimeFor(db);owner.assertOwner();return ownedDestroyRequests(owner.state.snapshot());
}

export async function readDestroyRequest(db: Pick<Database, 'select'>, engine: Engine): Promise<DestroyRequest | null> {
  return (await readDestroyRequests(db)).find((r) => r.engine === engine) ?? null;
}

/** Refuse to re-enable an engine while a destroy request is open. */
export async function assertNoDestroyRequest(db: Pick<Database, 'select'>, engine: Engine): Promise<void> {
  if (await readDestroyRequest(db, engine)) {
    throw new ConflictError(`${engine} has an open destroy request; cancel it before re-enabling`, 'engine_destroy_open', { engine });
  }
}

/**
 * The `{engine, request_id}` pairs a host must act on: open requests for which
 * the host has a progress row, or that target it (`destroyTargetsHost`) without
 * one yet, so a host never misses a request because its row is absent.
 */
export async function destroyDirectivesForHost(
  db: Pick<Database, 'select'>,
  hostId: number,
): Promise<Array<{ engine: Engine; request_id: string }>> {
  const owner=ownerRuntimeFor(db);owner.assertOwner();const snapshot=owner.state.snapshot(),host=snapshot.hosts.get(hostId),mine=new Set(snapshot.table('engineDestroyHosts').by('hostId',hostId).map(row=>row.requestId));return ownedDestroyRequests(snapshot).filter(r=>mine.has(r.request_id)||(host!==undefined&&destroyTargetsHost(host,r.engine))).map(r=>({engine:r.engine,request_id:r.request_id}));
}

export interface DestroyRequestResult {
  request: DestroyRequest;
  hosts_targeted: number;
  already_open: boolean;
}

/**
 * Open a destroy request. The engine must be suspended and `confirm` must
 * equal the engine name. Idempotent: an open request is returned unchanged;
 * hosts that gained the engine since are added to it.
 */
export async function requestEngineDestroy(
  db: Database,
  engine: Engine,
  confirm: unknown,
  actor: string | null,
): Promise<DestroyRequestResult> {
  if (confirm !== engine) throw new ValidationError(`confirm must equal "${engine}"`, { param: 'confirm' });
  const owner=ownerRuntimeFor(db);const result=await requestOwnedEngineDestroy(owner,engine,actor);wsPublisher.publish('engine.state.changed',{engine});return result as unknown as DestroyRequestResult;
}

/** Withdraw a request. Hosts that already completed it stay destroyed. */
export async function cancelEngineDestroy(db: Database, engine: Engine, actor: string | null): Promise<{ cancelled: boolean }> {
  const owner=ownerRuntimeFor(db);const result=await cancelOwnedEngineDestroy(owner,engine,actor);wsPublisher.publish('engine.state.changed',{engine});return result as {cancelled:boolean};
}

/** Host report. Unknown request ids (cancelled meanwhile) are ignored. */
export async function recordHostReport(
  db: Database,
  hostId: number,
  input: { engine: Engine; request_id: string; status: string; residue?: unknown },
): Promise<{ recorded: boolean }> {
  if (!(DESTROY_STATUSES as readonly string[]).includes(input.status)) {
    throw new ValidationError('status must be running, done or failed', { param: 'status' });
  }
  const residue = Array.isArray(input.residue)
    ? input.residue.filter((x): x is string => typeof x === 'string').slice(0, 50).map((x) => x.slice(0, 300))
    : [];
  const owner=ownerRuntimeFor(db);const result=await recordOwnedDestroyReport(owner,hostId,input,residue);wsPublisher.publish('engine.state.changed',{engine:input.engine});return result as {recorded:boolean};
}

export interface DestroyProgress {
  engine: Engine;
  request: DestroyRequest | null;
  counts: Record<DestroyStatus, number>;
  hosts: Array<{ host_id: number; fqdn: string; status: string; residue: string[]; reported_at: string | null }>;
}

export async function listDestroyProgress(db: Database, engine: Engine): Promise<DestroyProgress> {
  const owner=ownerRuntimeFor(db);owner.assertOwner();return ownedDestroyProgress(owner.state.snapshot(),engine);
}

/**
 * Drop the engine's server-side data and unassign it from every host. Refused
 * while hosts are still pending/running/failed unless `force`.
 */
export async function purgeEngineServerData(
  db: Database,
  engine: Engine,
  options: { force: boolean; actor: string | null },
): Promise<{ purged: true; payloads: number; accounts: number; hosts_unassigned: number }> {
  const owner=ownerRuntimeFor(db);const result=await purgeOwnedEngine(owner,engine,options);wsPublisher.publish('engine.state.changed',{engine});return result as {purged:true;payloads:number;accounts:number;hosts_unassigned:number};
}
