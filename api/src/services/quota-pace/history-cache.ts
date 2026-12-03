import type { Database } from '../../db/client.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';

interface Point {
  id: number;
  fetchedAt: string;
}
interface Entry<T extends Point> {
  since: string;
  maxId: number;
  rows: T[];
  pending?: Promise<void>;
}
const caches = new WeakMap<object, Map<string, Entry<Point>>>();

/** Historical quotas may be deleted by retention without changing the owner working set. */
export function invalidatePaceHistory(db: Database): void {
  const owner = ownerRuntimeFor(db);
  if (owner) caches.delete(owner);
}

/** Keep the reading in force at the moving boundary and every later change. */
function trim<T extends Point>(rows: T[], since: string, anchor: (row: T) => boolean): T[] {
  let before: T | undefined;
  const inside = [];
  for (const row of rows) {
    if (row.fetchedAt > since) inside.push(row);
    else if (anchor(row)) before = row;
  }
  return before ? [before, ...inside] : inside;
}

/** One rolling cold window per engine/account. The owner pins the newest ARRIVAL id even for
 * late observations and errors. Its RAM-only freshness updates reuse that id and need no SQL. */
export async function paceHistory<T extends Point>(
  db: Database,
  key: string,
  since: string,
  maxId: number,
  isAnchor: (row: T) => boolean,
  load: (afterId?: number) => Promise<T[]>,
): Promise<T[]> {
  const owner = ownerRuntimeFor(db);
  if (!owner) return load();
  let cache = caches.get(owner);
  if (!cache) caches.set(owner, (cache = new Map()));
  let entry = cache.get(key) as Entry<T> | undefined;
  if (!entry) {
    // Removed accounts no longer request this cache. Release their retained history.
    const accounts = owner.state.snapshot().accounts;
    if (cache.size >= accounts.size) {
      for (const k of cache.keys()) {
        const account = accounts.get(Number(k.split(':')[1]));
        if (!account || account.state === 'removed') cache.delete(k);
      }
    }
    entry = { since, maxId: -1, rows: [] };
    cache.set(key, entry);
  }
  while (entry.pending) await entry.pending;
  const full = entry.maxId < 0 || since < entry.since || maxId < entry.maxId;
  if (full || maxId !== entry.maxId) {
    const target = entry;
    target.pending = (async () => {
      const loaded = await load(full ? undefined : target.maxId);
      const points = full ? loaded : [...target.rows, ...loaded];
      points.sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt) || a.id - b.id);
      target.rows = trim(points, since, isAnchor);
      target.maxId = maxId;
      target.since = since;
    })().finally(() => {
      delete target.pending;
    });
    await target.pending;
  } else if (since !== entry.since) {
    entry.rows = trim(entry.rows, since, isAnchor);
    entry.since = since;
  }
  return entry.rows;
}
