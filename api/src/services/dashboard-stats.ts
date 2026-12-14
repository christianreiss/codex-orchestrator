import {ownerRuntimeFor} from '../control-plane/state/runtime.js';
import {LATEST_LOG_HEAD} from './audit-log.js';
/**
 * Dashboard rollups for the /admin/overview tile data. Reads the recent/latest
 * `logs` rows.
 */

import { and, desc, eq, gte, isNull, like, or, sql, type SQL } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { hosts, logs } from '../db/schema.js';

/** Time windows the Activity page offers; anything else means unbounded. */
export const LOG_WINDOW_MS: Record<string, number> = {
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

export interface LogSearch {
  /** Case-insensitive substring of the action, the details or the host name. */
  q?: string;
  /** `all`, `system` (no host) or a numeric host id. */
  host?: string;
  window?: string;
  /** Action group, i.e. everything before the first `.`, `:` or `/`. */
  prefix?: string;
  limit: number;
  offset: number;
  now?: number;
}

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

export class DashboardStatsService {
  constructor(private readonly db: Database) {}

  async recentLogs(limit = 50) {
    const safe = Math.max(1, Math.min(500, limit));
    return this.db.select().from(logs).orderBy(desc(logs.createdAt)).limit(safe);
  }

  /**
   * One page of the audit trail, filtered in SQL, so a window or a search covers
   * the whole table and not just its newest rows. `total` counts the rows that
   * match; `action_groups` counts the actions per group under every filter except
   * the group itself, so the dropdown shows what choosing a group would give.
   */
  async searchLogs(search: LogSearch) {
    const conditions: SQL[] = [];
    const host = (search.host ?? 'all').trim();
    if (host === 'system') conditions.push(isNull(logs.hostId));
    else if (/^\d+$/.test(host)) conditions.push(eq(logs.hostId, Number(host)));
    const ms = LOG_WINDOW_MS[search.window ?? ''];
    if (ms) conditions.push(gte(logs.createdAt, new Date((search.now ?? Date.now()) - ms).toISOString()));
    const needle = (search.q ?? '').trim();
    if (needle !== '') {
      const pattern = `%${escapeLike(needle)}%`;
      const named = this.db
        .select({ id: hosts.id })
        .from(hosts)
        .where(like(hosts.fqdn, pattern));
      const match = or(like(logs.action, pattern), like(logs.details, pattern), sql`${logs.hostId} in ${named}`);
      if (match) conditions.push(match);
    }
    const prefix = (search.prefix ?? '').trim();
    const group = sql<string>`substring_index(substring_index(substring_index(${logs.action}, '.', 1), ':', 1), '/', 1)`;
    const prefixCondition = prefix === '' ? undefined : like(logs.action, `${escapeLike(prefix)}%`);
    const where = and(...conditions, prefixCondition);
    const limit = Math.max(1, Math.min(500, search.limit));
    const [rows, counted, groups, oldest] = await Promise.all([
      this.db.select().from(logs).where(where).orderBy(desc(logs.createdAt), desc(logs.id)).limit(limit).offset(Math.max(0, search.offset)),
      this.db.select({ n: sql<number>`count(*)` }).from(logs).where(where),
      this.db
        .select({ value: group, n: sql<number>`count(*)` })
        .from(logs)
        .where(and(...conditions))
        .groupBy(group),
      this.db.select({ at: sql<string | null>`min(${logs.createdAt})` }).from(logs),
    ]);
    return {
      rows,
      total: Number(counted[0]?.n ?? 0),
      actionGroups: groups
        .map((g) => ({ value: g.value, count: Number(g.n) }))
        .filter((g) => g.value)
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
      oldestAt: oldest[0]?.at ?? null,
    };
  }

  async latestLogAt():Promise<string|null>{const owner=ownerRuntimeFor(this.db);owner.assertOwner();return owner.state.snapshot().setting(LATEST_LOG_HEAD) || null;}
}
