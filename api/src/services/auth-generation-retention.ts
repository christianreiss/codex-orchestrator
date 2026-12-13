import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { authRetentionObligations } from '../ops/maintenance-obligations.js';
import { inArray } from 'drizzle-orm';
import { authEntries, authPayloads, hostAuthStates } from '../db/schema.js';
import type { Database } from '../db/client.js';
import { nowIso } from '../util/timestamp.js';
import { AUTH_HISTORY_RETENTION_DAYS } from './auth-retention-rule.js';
/** Rows deleted per prune call; a full batch means more history is waiting. */
export const AUTH_PRUNE_BATCH_LIMIT = 500;

export async function pruneSupersededAuth(
  db: Database,
  now = nowIso(),
  limit = AUTH_PRUNE_BATCH_LIMIT,
): Promise<number> {
  const owner = ownerRuntimeFor(db);
  const due = (snapshot: Parameters<typeof authRetentionObligations>[0]) =>
    authRetentionObligations(snapshot).filter(row => row.dueAt <= Date.parse(now)).slice(0, limit).map(row => Number(row.key));
  if (!due(owner.state.snapshot()).length) return 0;
  let removed = 0;
  await mutateOwnerState(owner, { kind: 'retention.auth-generations', payload: { now, limit }, prepare(context) {
    const ids = due(context.snapshot);
    if (!ids.length) return 0;
    const keys = new Set(ids);
    for (const row of context.draft.table('hostAuthStates').all()) if (keys.has(row.payloadId)) context.draft.removeRow('hostAuthStates', row);
    for (const id of ids) context.draft.remove('authPayloads', id);
    context.write(async tx => {
      await tx.delete(hostAuthStates).where(inArray(hostAuthStates.payloadId, ids));
      await tx.delete(authEntries).where(inArray(authEntries.payloadId, ids));
      await tx.delete(authPayloads).where(inArray(authPayloads.id, ids));
    });
    removed = ids.length; return removed;
  } });
  return removed;
}

export function retentionDeadline(supersededAt: string): string {
  const instant = Date.parse(supersededAt);
  if (!Number.isFinite(instant)) throw new Error('invalid auth superseded_at');
  return new Date(instant + AUTH_HISTORY_RETENTION_DAYS * 86_400_000).toISOString();
}
