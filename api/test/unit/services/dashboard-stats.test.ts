/**
 * DashboardStatsService over a recording fake: the 1..500 clamp `recentLogs`
 * puts on its limit and the descending `created_at` order it relies on. The fake
 * applies the recorded order/limit to seeded rows, so none of this needs a
 * database. `latestLogAt()` reads the owner's memory, so it runs over one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../src/db/client.js';
import { logs } from '../../../src/db/schema.js';
import { appendAuditLog } from '../../../src/services/audit-log.js';
import { DashboardStatsService } from '../../../src/services/dashboard-stats.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

type Row = Record<string, unknown>;

interface Query {
  table: unknown;
  order: string;
  limit: number | null;
}

const NOW = '2026-07-20T10:14:37.512Z';

const LOG_ROWS: Row[] = [
  { id: 1, action: 'agents.retrieve', createdAt: '2026-07-20T08:00:00Z' },
  { id: 2, action: 'host.sync', createdAt: '2026-07-20T10:00:00Z' },
  { id: 3, action: 'bootstrap', createdAt: '2026-07-19T23:00:00Z' },
  { id: 4, action: 'agents.retrieve', createdAt: '2026-07-20T09:00:00Z' },
];

function createDb(tables: Map<unknown, Row[]>): { db: Database; queries: Query[] } {
  const queries: Query[] = [];
  const db = {
    select() {
      return {
        from(table: unknown) {
          const query: Query = { table, order: '', limit: null };
          queries.push(query);
          let rows = (tables.get(table) ?? []).slice();
          const chain = {
            orderBy(...args: unknown[]) {
              query.order = args.map(renderSql).join(', ');
              rows = sortRows(rows, query.order);
              return chain;
            },
            limit(n: number) {
              query.limit = n;
              rows = rows.slice(0, n);
              return chain;
            },
            then(resolve: (rows: Row[]) => unknown, reject: (err: unknown) => unknown) {
              return Promise.resolve(rows).then(resolve, reject);
            },
          };
          return chain;
        },
      };
    },
  };
  return { db: db as unknown as Database, queries };
}

/** `created_at desc` -> rows sorted by that column. */
function sortRows(rows: Row[], order: string): Row[] {
  const [name, direction] = order.split(' ');
  if (!name) return rows;
  const key = column(name);
  const sign = direction === 'desc' ? -1 : 1;
  return rows.slice().sort((a, b) => sign * String(a[key] ?? '').localeCompare(String(b[key] ?? '')));
}

/** The predicate/order SQL names db columns; the seeded rows use TS keys. */
function column(sqlText: string): string {
  const name = sqlText.match(/[a-z_]+/)?.[0] ?? '';
  return name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function renderSql(node: unknown): string {
  return tokens(node)
    .map((token) => (typeof token === 'string' ? token : 'name' in token ? token.name : '?'))
    .join('')
    .trim();
}

type Token = string | { name: string } | { value: unknown };

/** Flatten a Drizzle SQL tree into literal text, column names and bound values. */
function tokens(node: unknown, out: Token[] = []): Token[] {
  if (node === null || node === undefined) return out;
  if (typeof node !== 'object') {
    out.push({ value: node });
    return out;
  }
  const ctor = (node as { constructor?: { name?: string } }).constructor?.name;
  if (ctor === 'StringChunk') {
    const raw = (node as { value?: unknown }).value;
    out.push(Array.isArray(raw) ? raw.join('') : String(raw));
    return out;
  }
  if (ctor === 'Param') {
    out.push({ value: (node as { value: unknown }).value });
    return out;
  }
  const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(chunks)) {
    for (const chunk of chunks) tokens(chunk, out);
    return out;
  }
  const name = (node as { name?: unknown }).name;
  if (typeof name === 'string' && 'table' in node) out.push({ name });
  return out;
}

describe('DashboardStatsService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('recentLogs', () => {
    it.each([
      { limit: 0, expected: 1 },
      { limit: 1, expected: 1 },
      { limit: 50, expected: 50 },
      { limit: 501, expected: 500 },
    ])('clamps a limit of $limit to $expected', async ({ limit, expected }) => {
      const { db, queries } = createDb(new Map([[logs, LOG_ROWS]]));
      await new DashboardStatsService(db).recentLogs(limit);
      expect(queries[0]?.limit).toBe(expected);
    });

    it('defaults to 50 rows', async () => {
      const { db, queries } = createDb(new Map([[logs, LOG_ROWS]]));
      await new DashboardStatsService(db).recentLogs();
      expect(queries[0]?.limit).toBe(50);
      expect(queries[0]?.table).toBe(logs);
    });

    it('returns the newest rows first', async () => {
      const { db, queries } = createDb(new Map([[logs, LOG_ROWS]]));
      const rows = await new DashboardStatsService(db).recentLogs(3);

      expect(queries[0]?.order).toBe('created_at desc');
      expect(rows.map((row) => row.createdAt)).toEqual([
        '2026-07-20T10:00:00Z',
        '2026-07-20T09:00:00Z',
        '2026-07-20T08:00:00Z',
      ]);
    });
  });

  describe('latestLogAt', () => {
    it('is null before the first audit entry', async () => {
      const owner = memoryOwner();
      try {
        expect(await new DashboardStatsService(owner.db).latestLogAt()).toBeNull();
      } finally {
        owner.close();
      }
    });

    it('is the newest entry, whatever order they were written in', async () => {
      const owner = memoryOwner();
      try {
        for (const id of [1, 2, 3, 4]) {
          const row = LOG_ROWS.find((entry) => entry['id'] === id)!;
          await appendAuditLog(owner.db, { action: String(row['action']), createdAt: String(row['createdAt']) });
        }
        expect(await new DashboardStatsService(owner.db).latestLogAt()).toBe('2026-07-20T10:00:00Z');
      } finally {
        owner.close();
      }
    });
  });
});
