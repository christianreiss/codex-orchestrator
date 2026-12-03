import type { OwnedTableName } from './catalog.js';
import type { OwnerStateChanges } from './store.js';

export const PRIMARY_KEY = '$key';
export const ALL_ROWS = '*';
type Listener = () => void;
type Collect = (table: OwnedTableName, field: string, value: string) => void;
/** Only synchronous reads participate. Nested projections restore the outer capture at return. */
let collect: Collect | undefined;
export function observeRowRead(table: OwnedTableName, field: string, key: string): void {
  collect?.(table, field, key);
}

interface Bucket {
  listeners: Set<Listener>;
  remove(): void;
}

/** Index projection readers by the primary keys and secondary-index buckets they actually read.
 * Reads of absent keys or empty buckets are dependencies too (an insert may make them visible). */
export class OwnerReadSubscriptions {
  private readonly tables = new Map<OwnedTableName, Map<string, Map<string, Bucket>>>();

  private bucket(table: OwnedTableName, field: string, value: string): Bucket {
    let fields = this.tables.get(table);
    if (!fields) this.tables.set(table, (fields = new Map()));
    let values = fields.get(field);
    if (!values) fields.set(field, (values = new Map()));
    let bucket = values.get(value);
    if (!bucket) {
      bucket = {
        listeners: new Set(),
        remove: () => {
          values.delete(value);
          if (!values.size) fields.delete(field);
          if (!fields.size) this.tables.delete(table);
        },
      };
      values.set(value, bucket);
    }
    return bucket;
  }

  subscribe(listener: Listener) {
    let current = new Set<Bucket>();
    let closed = false;
    const notify = () => {
      if (!closed) listener();
    };
    const forget = (bucket: Bucket) => {
      bucket.listeners.delete(notify);
      if (!bucket.listeners.size) bucket.remove();
    };
    return {
      read: <T>(read: () => T): T => {
        if (closed) throw new Error('Owner read subscription closed');
        const next = new Set<Bucket>();
        const outer = collect;
        collect = (table, field, value) => {
          const bucket = this.bucket(table, field, value);
          bucket.listeners.add(notify);
          next.add(bucket);
        };
        try {
          const value = read();
          for (const bucket of current) if (!next.has(bucket)) forget(bucket);
          current = next;
          return value;
        } catch (error) {
          // A temporarily revoked scope may need both the former and partial new proof.
          for (const bucket of next) current.add(bucket);
          throw error;
        } finally {
          collect = outer;
        }
      },
      close: () => {
        closed = true;
        for (const bucket of current) forget(bucket);
        current.clear();
      },
    };
  }

  affected(changes: OwnerStateChanges, encode: (value: unknown) => string): Set<Listener> {
    const listeners = new Set<Listener>();
    const add = (bucket?: Bucket) => {
      if (bucket) for (const listener of bucket.listeners) listeners.add(listener);
    };
    for (const table of changes.tables()) {
      const fields = this.tables.get(table);
      if (!fields) continue;
      add(fields.get(ALL_ROWS)?.get(''));
      changes.forEach(table, (before, after, key) => {
        for (const [field, values] of fields) {
          if (field === ALL_ROWS) continue;
          if (field === PRIMARY_KEY) {
            add(values.get(key));
            continue;
          }
          if (before) add(values.get(encode((before as Record<string, unknown>)[field])));
          if (after) add(values.get(encode((after as Record<string, unknown>)[field])));
        }
      });
    }
    return listeners;
  }
}
