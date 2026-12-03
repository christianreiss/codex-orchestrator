import { inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { agentChatNotices, agentEvents, agentPrompts } from '../../db/schema.js';
import { ownerSnapshotScope, type OwnerStateSnapshot } from '../../control-plane/state/store.js';

type EventBody = Pick<
  typeof agentEvents.$inferSelect,
  'id' | 'sessionId' | 'eventType' | 'createdAt' | 'payloadEnc'
>;
type NoticeBody = Pick<typeof agentChatNotices.$inferSelect, 'id' | 'payloadEnc'>;
type PromptBody = Pick<typeof agentPrompts.$inferSelect, 'id' | 'questionEnc' | 'optionsEnc' | 'choicesEnc'>;

const MAX_ROWS = 1024;
const MAX_BYTES = 4 * 1024 * 1024;

/** Only cold, encrypted fields. A caller supplies the IDs its current projection authorizes.
 * Prompt keys include their version. Event and notice bodies are immutable within an owner. */
class CiphertextRows<K extends string | number, R extends { id: K }> {
  private readonly scopes = new WeakMap<
    object,
    {
      rows: Map<string | number, { row: R; bytes: number }>;
      pending: Map<string | number, Promise<Map<K, R>>>;
      bytes: number;
    }
  >();

  async read(
    scope: object | undefined,
    requested: Iterable<K>,
    load: (ids: K[]) => Promise<R[]>,
    key: (id: K) => string | number = (id) => id,
  ): Promise<R[]> {
    const ids = [...new Set(requested)];
    if (!ids.length) return [];
    if (!scope) return load(ids);
    let state = this.scopes.get(scope);
    if (!state) {
      state = { rows: new Map(), pending: new Map(), bytes: 0 };
      this.scopes.set(scope, state);
    }
    const cache = state;
    const missing = ids.filter((id) => !cache.rows.has(key(id)) && !cache.pending.has(key(id)));
    if (missing.length) {
      const reading = load(missing)
        .then((rows) => {
          for (const row of rows) {
            const bytes = Object.values(row).reduce<number>(
              (sum, value) => sum + (typeof value === 'string' ? Buffer.byteLength(value) : 8),
              0,
            );
            if (bytes > MAX_BYTES) continue;
            cache.rows.set(key(row.id), { row, bytes });
            cache.bytes += bytes;
            while (cache.bytes > MAX_BYTES || cache.rows.size > MAX_ROWS) {
              const oldest = cache.rows.entries().next().value!;
              cache.rows.delete(oldest[0]);
              cache.bytes -= oldest[1].bytes;
            }
          }
          return new Map(rows.map((row) => [row.id, row]));
        })
        .finally(() => {
          for (const id of missing) cache.pending.delete(key(id));
        });
      for (const id of missing) cache.pending.set(key(id), reading);
    }
    // Hold each requested result until the whole batch completes, even if a large batch evicts it.
    const rows = new Map<K, R>();
    const waits = new Set<Promise<Map<K, R>>>();
    for (const id of ids) {
      const hit = cache.rows.get(key(id));
      if (hit) rows.set(id, hit.row);
      else {
        const pending = cache.pending.get(key(id));
        if (pending) waits.add(pending);
      }
    }
    for (const batch of await Promise.all(waits)) for (const [id, row] of batch) rows.set(id, row);
    return ids.flatMap((id) => {
      const row = rows.get(id);
      return row ? [row] : [];
    });
  }
}

const eventBodies = new CiphertextRows<number, EventBody>();
const promptBodies = new CiphertextRows<string, PromptBody>();
const noticeBodies = new CiphertextRows<string, NoticeBody>();

export function readPortalEventBodies(
  db: Database,
  snapshot: OwnerStateSnapshot | undefined,
  ids: Iterable<number>,
) {
  return eventBodies.read(snapshot && ownerSnapshotScope(snapshot), ids, (keys) =>
    db
      .select({
        id: agentEvents.id,
        sessionId: agentEvents.sessionId,
        eventType: agentEvents.eventType,
        createdAt: agentEvents.createdAt,
        payloadEnc: agentEvents.payloadEnc,
      })
      .from(agentEvents)
      .where(inArray(agentEvents.id, keys)),
  );
}

export function readPortalPromptBodies(db: Database, snapshot: OwnerStateSnapshot, ids: Iterable<string>) {
  return promptBodies.read(
    ownerSnapshotScope(snapshot),
    ids,
    (keys) =>
      db
        .select({
          id: agentPrompts.id,
          questionEnc: agentPrompts.questionEnc,
          optionsEnc: agentPrompts.optionsEnc,
          choicesEnc: agentPrompts.choicesEnc,
        })
        .from(agentPrompts)
        .where(inArray(agentPrompts.id, keys)),
    (id) => id + ':' + snapshot.table('agentPrompts').get(id)?.version,
  );
}

export function readPortalNoticeBodies(db: Database, snapshot: OwnerStateSnapshot, ids: Iterable<string>) {
  return noticeBodies.read(ownerSnapshotScope(snapshot), ids, (keys) =>
    db
      .select({
        id: agentChatNotices.id,
        payloadEnc: agentChatNotices.payloadEnc,
      })
      .from(agentChatNotices)
      .where(inArray(agentChatNotices.id, keys)),
  );
}
