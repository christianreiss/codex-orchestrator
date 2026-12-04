/** Full-content presentation, never semantic coalescing or work acceptance. */
import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, gt, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { agentBusConversations, agentBusMessages, type AgentBusAddress, type AgentBusMessage } from '../../db/schema.js';
import { decrypt, encrypt } from '../../security/secret-box.js';
import { nowIso } from '../../util/timestamp.js';
import type { AgentMessagingDb } from './types.js';
import type { SmartQueueCore } from './smart-queue.js';
import { newQueuedMessage } from './views.js';

export const PEER_BATCH_MAX_BYTES = 12_000;
export const PEER_BATCH_MAX_ENTRIES = 20;
export const PEER_BATCH_STALE_MS = 60_000;

/** Only an ordinary negotiated drain may present old immediate information in
 * a batch. Fresh/causal immediate delivery keeps its independent active lane. */
export function peerBatchTimingEligible(
  row: Pick<AgentBusMessage, 'kind' | 'deliveryTiming' | 'createdAt' | 'relatedWorkId'>,
  includeStaleImmediate = false,
  now = Date.now(),
): boolean {
  return (row.deliveryTiming ?? 'after_turn') === 'after_turn' ||
    (includeStaleImmediate && row.kind !== 'presence_notice' &&
      row.deliveryTiming === 'immediate' && !row.relatedWorkId &&
      Date.parse(row.createdAt) <= now - PEER_BATCH_STALE_MS);
}

export type NewerQueued = { count: number; highest_sequence: number } | null;

/** Advisory snapshot for one presentation entry: queued, unexpired messages to
 * the same target in its conversation with a higher sequence that the
 * presentation does not own. They keep individual delivery (work, results,
 * attempted or fresh immediate rows), so the reader learns that newer
 * coordination exists before acting on the older entry. */
export function newerQueued(
  entry: { conversationId: string; sequence: number },
  outside: ReadonlyArray<{ conversationId: string; sequence: number }>,
): NewerQueued {
  let count = 0,
    highest = 0;
  for (const row of outside)
    if (row.conversationId === entry.conversationId && row.sequence > entry.sequence) {
      count++;
      highest = Math.max(highest, row.sequence);
    }
  return count ? { count, highest_sequence: highest } : null;
}

/** Retain the first original at the presentation's priority class and FIFO position without rewriting history. */
export function presentationOrder(id: SQL, kind: SQL, order: SQL, deliveryClass: SQL): SQL {
  return sql`CASE WHEN ${kind} = 'digest' THEN COALESCE((SELECT MIN(member.dispatch_order)
    FROM agent_bus_messages member WHERE member.digest_id = ${id}
    AND (${deliveryClass} <> 'coordination' OR member.delivery_class = 'coordination')), ${order}) ELSE ${order} END`;
}

export async function preparePeerBatch(tx: AgentMessagingDb, target: AgentBusAddress, core: SmartQueueCore, includeStaleImmediate = false) {
  const now = nowIso();
  const staleBefore = new Date(Date.now() - PEER_BATCH_STALE_MS).toISOString();
  // Server timestamps use seconds; tests and newer records may include milliseconds.
  // Compare UTC values as dates rather than ordering the optional fraction as text.
  const oldEnough = sql`CAST(REPLACE(REPLACE(${agentBusMessages.createdAt}, 'T', ' '), 'Z', '') AS DATETIME(3))
    <= CAST(${staleBefore.replace('T', ' ').replace('Z', '')} AS DATETIME(3))`;
  const [active] = await tx
    .select({ id: agentBusMessages.id })
    .from(agentBusMessages)
    .where(
      and(
        eq(agentBusMessages.targetAddressId, target.id),
        eq(agentBusMessages.kind, 'digest'),
        inArray(agentBusMessages.status, ['queued', 'leased', 'accepted']),
      ),
    )
    .limit(1);
  if (active) return;
  const pending = and(
    eq(agentBusMessages.targetAddressId, target.id),
    eq(agentBusMessages.status, 'queued'),
    or(eq(agentBusMessages.deliveryTiming, 'after_turn'), includeStaleImmediate ? and(
      eq(agentBusMessages.deliveryTiming, 'immediate'), oldEnough,
      isNull(agentBusMessages.relatedWorkId), ne(agentBusMessages.kind, 'presence_notice'),
    ) : undefined),
    eq(agentBusMessages.attempts, 0),
    isNull(agentBusMessages.workKind),
    isNull(agentBusMessages.taskResultStatus),
    gt(agentBusMessages.expiresAt, now),
    inArray(agentBusMessages.kind, ['message', 'reply', 'publication', 'presence_notice']),
    sql`NOT EXISTS (SELECT 1 FROM agent_bus_messages parent WHERE parent.id = ${agentBusMessages.replyToMessageId}
          AND (parent.work_kind IS NOT NULL OR parent.kind IN ('request','task','schedule')))`,
  );
  const originals = await tx
    .select()
    .from(agentBusMessages)
    .where(pending)
    .orderBy(asc(agentBusMessages.dispatchOrder))
    .limit(PEER_BATCH_MAX_ENTRIES)
    .for('update');
  if (originals.length < 2 || Date.parse(originals[0]!.createdAt) > Date.parse(staleBefore)) return;
  const [stats] = await tx
    .select({
      total: count(),
      expiresAt: sql<string>`MIN(${agentBusMessages.expiresAt})`,
      coordination: sql<number>`MAX(${agentBusMessages.deliveryClass} = 'coordination')`,
    })
    .from(agentBusMessages)
    .where(pending);
  // Materialize IDs before UPDATE: MySQL rejects a correlated self-read in
  // an UPDATE predicate. Keep update packets bounded even for a large backlog.
  const members = await tx
    .select({ id: agentBusMessages.id })
    .from(agentBusMessages)
    .where(pending)
    .for('update');
  const memberIds = new Set(members.map((m) => m.id));
  const outside = (
    await tx
      .select({
        id: agentBusMessages.id,
        conversationId: agentBusMessages.conversationId,
        sequence: agentBusMessages.sequence,
      })
      .from(agentBusMessages)
      .where(
        and(
          eq(agentBusMessages.targetAddressId, target.id),
          eq(agentBusMessages.status, 'queued'),
          gt(agentBusMessages.expiresAt, now),
          inArray(agentBusMessages.conversationId, [...new Set(originals.map((m) => m.conversationId))]),
        ),
      )
  ).filter((m) => !memberIds.has(m.id));
  const entries: Array<Record<string, unknown>> = [];
  const selected: typeof originals = [];
  const id = randomUUID();
  for (const m of originals) {
    const entry = {
      message_id: m.id,
      conversation_id: m.conversationId,
      sequence: m.sequence,
      reply_to_message_id: m.replyToMessageId,
      kind: m.kind,
      sender: { address: `agent:${m.senderAddressId}`, name: m.senderName, engine: m.sourceEngine },
      created_at: m.createdAt,
      delivery_class: m.deliveryClass,
      delivery_timing: m.deliveryTiming,
      related_work_id: m.relatedWorkId,
      // Size-budgeted: a forward names its original; agent_message_get on this
      // message_id returns the full forwarded block.
      ...(m.forwardedMessageId ? { forwarded_message_id: m.forwardedMessageId } : {}),
      event_count: m.eventCount,
      newer_queued: newerQueued(m, outside),
      content: decrypt(m.contentEnc, core.keyring),
    };
    if (
      Buffer.byteLength(
        JSON.stringify({ presentation: 'peer_batch_v1', digest_id: id, entries: [...entries, entry] }),
      ) >
      PEER_BATCH_MAX_BYTES - 128
    )
      break;
    entries.push(entry);
    selected.push(m);
  }
  const total = Number(stats!.total);
  const body = JSON.stringify({
    presentation: 'peer_batch_v1',
    digest_id: id,
    total,
    next_after: selected.length < total ? (selected.at(-1)?.dispatchOrder ?? 0) : null,
    entries,
  });
  const server = await core.server(tx);
  const conversationId = randomUUID();
  await tx.insert(agentBusConversations).values({
    id: conversationId,
    addressAId: server.id,
    addressBId: target.id,
    createdByAddressId: server.id,
    nextSequence: 2,
    status: 'open',
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  });
  await tx.insert(agentBusMessages).values(
    newQueuedMessage({
      id,
      conversationId,
      sequence: 1,
      sender: server,
      senderSessionId: null,
      target,
      kind: 'digest',
      deliveryClass: Number(stats!.coordination) === 1 ? 'coordination' : 'information',
      content: body,
      contentEnc: encrypt(body, core.keyring),
      clientMessageId: id,
      expiresAt: stats!.expiresAt,
      now,
    }),
  );
  for (let offset = 0; offset < members.length; offset += 500) {
    await tx
      .update(agentBusMessages)
      .set({ status: 'batched', digestId: id, updatedAt: now })
      .where(
        inArray(
          agentBusMessages.id,
          members.slice(offset, offset + 500).map((m) => m.id),
        ),
      );
  }
}
