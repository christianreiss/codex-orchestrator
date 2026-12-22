import { and, eq, inArray } from 'drizzle-orm';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { Database } from '../../db/client.js';
import { agentBusMessages } from '../../db/schema.js';
import { isoOffsetSeconds } from '../../util/timestamp.js';

/** An open conversation idle for longer than this is not offered as the running exchange. */
export const OPEN_CONVERSATION_HINT_SECONDS = 24 * 3600;
/** Newest candidates checked against their opening message. */
const MAX_CANDIDATES = 20;
/** Publications, presence notices, digests and schedules open conversations nobody continues. */
const PEER_OPENINGS = ['message', 'request', 'task'];

/**
 * The conversation a send without `conversation_id` could have continued: the
 * most recently active open one between the same two agents. The server never
 * merges by itself, because only the sender knows whether the topic is the same.
 */
export async function openConversationFields(
  db: Database,
  snapshot: OwnerStateSnapshot,
  sent: { conversationId: string; senderAddressId: string; targetAddressId: string },
): Promise<{ open_conversation?: { conversation_id: string; last_activity_at: string }; conversation_hint?: string }> {
  const { conversationId, senderAddressId: from, targetAddressId: to } = sent,
    table = snapshot.table('agentBusConversations'),
    own = table.get(conversationId),
    since = isoOffsetSeconds(-OPEN_CONVERSATION_HINT_SECONDS);
  if (!own) return {};
  const candidates = [...table.by('addressAId', from), ...table.by('addressAId', to)]
    .filter(
      (row) =>
        row.id !== conversationId &&
        row.status === 'open' &&
        row.addressBId === (row.addressAId === from ? to : from) &&
        // A retry reads its receipt again: name only what was open when it was sent.
        row.createdAt <= own.createdAt &&
        row.lastActivityAt >= since &&
        // A conference member's thread belongs to the conference tools.
        ![...snapshot.table('agentBusConferenceMembers').by('conversationId', row.id)].length,
    )
    .sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : -1))
    .slice(0, MAX_CANDIDATES);
  if (!candidates.length) return {};
  // Finished opening messages are cold, so their kind comes from the database.
  const openings = await db
    .select({ conversationId: agentBusMessages.conversationId, kind: agentBusMessages.kind })
    .from(agentBusMessages)
    .where(
      and(
        inArray(
          agentBusMessages.conversationId,
          candidates.map((row) => row.id),
        ),
        eq(agentBusMessages.sequence, 1),
      ),
    );
  const peer = new Set(openings.filter((row) => PEER_OPENINGS.includes(row.kind)).map((row) => row.conversationId));
  const open = candidates.find((row) => peer.has(row.id));
  if (!open) return {};
  return {
    open_conversation: { conversation_id: open.id, last_activity_at: open.lastActivityAt },
    conversation_hint: `This message opened a new conversation, although ${open.id} with the same recipient is still open. Do not resend it. For further messages on that earlier topic pass its conversation_id; a separate topic keeps its own conversation.`,
  };
}
