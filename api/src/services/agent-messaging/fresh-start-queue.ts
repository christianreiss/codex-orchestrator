import { and, count, eq, inArray, isNotNull, ne, sql, type SQL } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { agentBusMessages } from '../../db/schema.js';

/**
 * Work only an operator can release: settled dead or ambiguous because its
 * native transcript is gone, and not yet given its one replacement grant.
 * One predicate for the count, the `needs=fresh_start` filter and the per-row
 * flag, so the three can never disagree.
 */
export function needsFreshStartPredicate(): SQL {
  const m = agentBusMessages;
  return and(
    inArray(m.status, ['dead', 'ambiguous']),
    eq(m.lastErrorCode, 'native_transcript_missing'),
    isNotNull(m.workKind),
    ne(m.kind, 'schedule'),
    // A grant, consumed or not, ends eligibility: the server refuses a second one.
    sql`NOT EXISTS (SELECT 1 FROM agent_fresh_start_grants g WHERE g.message_id = ${m.id})`,
  ) as SQL;
}

export async function countNeedsFreshStart(db: Database): Promise<number> {
  const [row] = await db.select({ n: count() }).from(agentBusMessages).where(needsFreshStartPredicate());
  return Number(row?.n ?? 0);
}
