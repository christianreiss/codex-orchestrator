import { asc, eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { agentScopeEvents } from '../../db/schema.js';
import type { OwnerStateDraft } from './store.js';

export const SCOPE_DISPATCH_PAGE = 500;

/** The pending page can always be refilled from its durable, indexed queue. */
export async function pendingScopeEvents(db: Pick<Database, 'select'>, limit = SCOPE_DISPATCH_PAGE) {
  const e = agentScopeEvents;
  return db
    .select({
      id: e.id,
      scopeId: e.scopeId,
      sequence: e.sequence,
      kind: e.kind,
      actor: e.actor,
      requestId: e.requestId,
      dispatched: e.dispatched,
      createdAt: e.createdAt,
    })
    .from(e)
    .where(eq(agentScopeEvents.dispatched, 0))
    .orderBy(asc(agentScopeEvents.createdAt), asc(agentScopeEvents.id))
    .limit(Math.min(limit, SCOPE_DISPATCH_PAGE));
}

/** One reconstructible timestamp per scope, updated in the same published draft. */
export function includeDispatchedScopeEvent(draft: OwnerStateDraft, scopeId: string, createdAt: string) {
  const scope = draft.table('agentScopes').get(scopeId);
  if (scope && (!scope.oldestDispatchedAt || createdAt < scope.oldestDispatchedAt))
    draft.upsert('agentScopes', { ...scope, oldestDispatchedAt: createdAt });
}
