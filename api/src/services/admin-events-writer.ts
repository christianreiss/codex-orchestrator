/**
 * Minimal audit-log writer for the admin events table.
 *
 * Every admin-side mutation should:
 *   1. Persist an `admin_events` row (audit-first).
 *   2. Publish the matching WS event so connected admin sockets refresh.
 *
 * In that order, so a crash between the two leaves the audit trail intact.
 */
import type { Database } from '../db/client.js';
import { nowIso } from '../util/timestamp.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { adminAudit } from '../control-plane/state/admin.js';

export interface AdminEventRecord {
  id: number;
  type: string;
  hostId: number | null;
  payload: Record<string, unknown> | null;
  createdAt: string;
}

export interface AdminEventsWriter {
  append(
    type: string,
    payload: Record<string, unknown>,
    hostId?: number | null,
  ): Promise<AdminEventRecord>;
}

export function makeAdminEventsWriter(db: Database): AdminEventsWriter {
  async function append(
    type: string,
    payload: Record<string, unknown>,
    hostId: number | null = null,
  ): Promise<AdminEventRecord> {
    const cleanedType = type.trim() || 'event';
    const createdAt = nowIso();
    const json = Object.keys(payload).length > 0 ? payload : null;
    const owner=ownerRuntimeFor(db);
    return await mutateOwnerState(owner,{kind:'admin.audit.append',payload:{type:cleanedType,hostId},prepare(ctx){
      const id=adminAudit(ctx,cleanedType,json as Record<string, unknown>,createdAt,hostId);
      return ()=>JSON.parse(JSON.stringify({id:id(),type:cleanedType,hostId,payload:json,createdAt})) as import('../control-plane/commands.js').Json;
    }}) as unknown as AdminEventRecord;
  }

  return { append, };
}
