import type { Database } from '../../src/db/client.js';
import { agentTransfers, agentTransferEvents } from '../../src/db/schema.js';
import { bindFakeOwner } from './test-owner.js';

function paramsOf(node: unknown, out: unknown[] = []): unknown[] {
  if (node == null) return out;
  if (Array.isArray(node)) {
    for (const child of node) paramsOf(child, out);
    return out;
  }
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if ('queryChunks' in obj) paramsOf(obj['queryChunks'], out);
    else if ('value' in obj) out.push(obj['value']);
  }
  return out;
}

type Row = Record<string, unknown>;

export type TransferDb = Database & {
  rows: Map<unknown, Row[]>;
  /** Lets the bound owner read the tables again after a test changed them. */
  syncOwner(): void;
};

/**
 * Tables that really change, with an owner bound to them like every database
 * handle in production: the returned handle refuses writes outside the owner.
 */
export function createTransferDb(): TransferDb {
  const rows = new Map<unknown, Row[]>([
    [agentTransfers, []],
    [agentTransferEvents, []],
  ]);
  const get = (table: unknown): Row[] => {
    if (!rows.has(table)) rows.set(table, []);
    return rows.get(table)!;
  };

  const db = {
    rows,
    tables: rows,
    syncOwner: () => {},
    select() {
      return {
        from(table: unknown) {
          const result: Row[] = get(table).map((row) => ({ ...row }));
          const chain = {
            where: (predicate: unknown) => {
              const ids = new Set(paramsOf(predicate));
              const filtered = result.filter(
                (row) => ids.has(row['id']) || ids.has(row['transferId']) || ids.has(row['name']) || ids.has(row['engine']),
              );
              return Object.assign(Promise.resolve(filtered), {
                limit: () => Promise.resolve(filtered),
                orderBy: () =>
                  Object.assign(Promise.resolve(filtered), { limit: () => Promise.resolve(filtered) }),
              });
            },
            orderBy: () => Object.assign(Promise.resolve(result), { limit: () => Promise.resolve(result) }),
            limit: () => Promise.resolve(result),
            then: (resolve: (value: Row[]) => unknown) => Promise.resolve(result).then(resolve),
          };
          return chain;
        },
      };
    },
    insert(table: unknown) {
      return {
        values: (value: Row | Row[]) => {
          const list = get(table);
          const added = Array.isArray(value) ? value : [value];
          list.push(...added);
          return Object.assign(Promise.resolve([{ affectedRows: 1 }]), {
            // Only `versions` is written this way, and its key is the name.
            onDuplicateKeyUpdate: ({ set }: { set: Row }) => {
              for (const row of added) {
                const stored = list.find((other) => other !== row && other['name'] === row['name']);
                if (!stored) continue;
                list.splice(list.indexOf(row), 1);
                Object.assign(stored, set);
              }
              return Promise.resolve([{ affectedRows: 1 }]);
            },
          });
        },
      };
    },
    update(table: unknown) {
      return {
        set: (patch: Row) => ({
          where: (predicate: unknown) => {
            const ids = new Set(paramsOf(predicate));
            for (const row of get(table)) {
              if (ids.has(row['id']) || ids.has(row['transferId']) || ids.has(row['name']) || ids.has(row['engine']))
                Object.assign(row, patch);
            }
            return Promise.resolve([{ affectedRows: 1 }]);
          },
        }),
      };
    },
    delete(table: unknown) {
      return {
        where: (predicate: unknown) => {
          const ids = new Set(paramsOf(predicate));
          rows.set(
            table,
            get(table).filter(
              (row) => !(ids.has(row['id']) || ids.has(row['transferId']) || ids.has(row['name']) || ids.has(row['engine'])),
            ),
          );
          return Promise.resolve([{ affectedRows: 1 }]);
        },
      };
    },
  };
  const { handle, owner } = bindFakeOwner(db);
  db.syncOwner = owner.reset;
  return handle as unknown as TransferDb;
}
