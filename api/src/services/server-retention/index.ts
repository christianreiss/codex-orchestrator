import { type ServerRetentionPolicy } from './policy.js';
import { projectRoomEventDeletion } from '../../control-plane/state/room-heads.js';
import { sql, type SQL } from 'drizzle-orm';
import type { RetentionProjection } from './projection.js';
import type { ConnectionPresence } from '../../control-plane/presence.js';
import type { RetentionFamily } from './deadlines.js';
import type { Database } from '../../db/client.js';
import { RETENTION_BATCH_SIZE } from './guards.js';
import { retentionFacts, eligibleHistoryScopes, ownerHistoryCandidates } from './ram.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type Row = { id: string };

async function rows<R extends Row = Row>(tx: Tx, query: SQL): Promise<R[]> {
  const [result] = await tx.execute(query);
  return result as unknown as R[];
}

async function remove(tx: Tx, query: SQL): Promise<number> {
  const [result] = await tx.execute(query);
  return Number((result as unknown as { affectedRows: number }).affectedRows);
}

/** Bounded, periodic cleanup; independent of feature switches and host traffic. */
export class ServerRetentionService {
  constructor(
    private readonly projection: RetentionProjection,
    private readonly tx: Tx,
    private readonly presence: ConnectionPresence,
    private readonly policy: ServerRetentionPolicy,
    private readonly prunedScope?: (scopeId: string) => void,
  ) {}
  private transaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
    return run(this.tx);
  }
  /** Called inside one serialized owner transaction; publication is caller-owned. */
  async purgeFamily(family: RetentionFamily, now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.policy.history_hours * 3600000).toISOString();
    switch (family) {
      case 'credentials':
        return this.credentials(now.toISOString());
      case 'relays':
        return this.relays(cutoff, now.toISOString());
      case 'conversations': {
        const result = await this.bus(cutoff);
        return result.conversations + result.messages;
      }
      case 'daemons':
        return this.daemons(cutoff);
      case 'chatty':
        return this.chatty(cutoff, now);
      case 'rooms':
        return this.rooms(cutoff);
      case 'addresses':
        return this.addresses(cutoff);
      default:
        throw new Error(`Portal retention family ${family} requires its portal handler`);
    }
  }

  private async credentials(now: string) {
    return this.transaction(async (tx) => {
      let count = 0;
      const state = this.projection.draft.view();
      for (const table of ['mcp_session_tokens', 'admin_sessions', 'provider_account_sessions'] as const) {
        if (count >= 100) break;
        const name = (
          {
            mcp_session_tokens: 'mcpSessionTokens',
            admin_sessions: 'adminSessions',
            provider_account_sessions: 'providerAccountSessions',
          } as const
        )[table];
        const ids = state
              .table(name)
              .all()
              .filter((r) => r.expiresAt <= now && (!('ownershipMode' in r) || r.ownershipMode === 'timed'))
              .slice(0, 100 - count);
        if (ids.length)
          await tx.execute(
            sql`DELETE FROM ${sql.identifier(table)} WHERE id IN (${sql.join(
              ids.map((r) => sql`${r.id}`),
              sql`,`,
            )})`,
          );
        const names = {
          mcp_session_tokens: 'mcpSessionTokens',
          admin_sessions: 'adminSessions',
          provider_account_sessions: 'providerAccountSessions',
        } as const;
        const removed = new Set(ids.map((row) => String(row.id)));
        this.projection.removeWhere(names[table], (row) => removed.has(String(row.id)));
        count += ids.length;
      }
      return count;
    });
  }

  private async relays(cutoff: string, now: string) {
    return this.transaction(async (tx) => {
      const state = this.projection.draft.view();
      const expired = ownerHistoryCandidates(state, cutoff, now, this.presence).relays();
      const deletable = expired.filter((row) => !this.presence.hasRelay(row.id));
      if (deletable.length)
        await tx.execute(
          sql`DELETE FROM agent_bus_relays WHERE id IN (${sql.join(
            deletable.map((r) => sql`${r.id}`),
            sql`,`,
          )})`,
        );
      const removed = new Set(deletable.map((row) => row.id));
      this.projection.removeWhere('agentBusRelays', (row) => removed.has(row.id));
      return deletable.length;
    });
  }

  private async bus(cutoff: string) {
    return this.transaction(async (tx) => {
      const state = this.projection.draft.view();
      const candidates = ownerHistoryCandidates(state, cutoff, new Date().toISOString(), this.presence).conversations();
      let conversations = 0,
        deletedMessages = 0;
      for (const { id } of candidates) {
        // Large threads drain a bounded message batch before their parent goes.
        const messages = await rows<{
          id: string;
          source_engine: string;
          target_engine: string;
          status: string;
        }>(
          tx,
          sql`SELECT id,source_engine,target_engine,status FROM agent_bus_messages WHERE conversation_id = ${id} LIMIT 100 FOR UPDATE`,
        );
        if (messages.length) {
          const ids = sql.join(
            messages.map((r) => sql`${r.id}`),
            sql`,`,
          );
          await tx.execute(sql`DELETE FROM agent_task_results WHERE message_id IN (${ids})`);
          await tx.execute(sql`DELETE FROM agent_fresh_start_grants WHERE message_id IN (${ids})`);
          await tx.execute(sql`DELETE FROM agent_schedule_runs WHERE message_id IN (${ids})`);
          await tx.execute(sql`DELETE FROM agent_room_deliveries WHERE message_id IN (${ids})`);
          await tx.execute(
            sql`UPDATE agent_bus_conference_members SET dispatch_message_id = NULL WHERE dispatch_message_id IN (${ids})`,
          );
          const removedIds = new Set(messages.map((row) => row.id));
          this.projection.removeWhere('agentTaskResults', (row) => removedIds.has(row.messageId));
          this.projection.removeWhere('agentFreshStartGrants', (row) => removedIds.has(row.messageId));
          this.projection.removeWhere(
            'agentScheduleRuns',
            (row) => !!row.messageId && removedIds.has(row.messageId),
          );
          this.projection.removeWhere(
            'agentRoomDeliveries',
            (row) => !!row.messageId && removedIds.has(row.messageId),
          );
          this.projection.patchWhere(
            'agentBusConferenceMembers',
            (row) => !!row.dispatchMessageId && removedIds.has(row.dispatchMessageId),
            { dispatchMessageId: null },
          );
          this.projection.draft.adjustMessagingTotals({
            bus: messages.map((row) => ({
              sourceEngine: row.source_engine,
              targetEngine: row.target_engine,
              status: row.status,
              count: -1,
            })),
          });
          this.projection.removeWhere('agentBusMessages', (row) => removedIds.has(row.id));
          deletedMessages += await remove(tx, sql`DELETE FROM agent_bus_messages WHERE id IN (${ids})`);
        }
        if (messages.length >= 100) continue;
        await tx.execute(sql`UPDATE agent_bus_conference_members SET conversation_id = NULL WHERE conversation_id = ${id}
          AND NOT EXISTS (SELECT 1 FROM agent_bus_messages WHERE conversation_id = ${id})`);
        await tx.execute(sql`UPDATE advisor_sessions SET conversation_id = NULL WHERE conversation_id = ${id}
          AND NOT EXISTS (SELECT 1 FROM agent_bus_messages WHERE conversation_id = ${id})`);
        const removedConversation = await remove(
          tx,
          sql`DELETE FROM agent_bus_conversations WHERE id = ${id}
          AND NOT EXISTS (SELECT 1 FROM agent_bus_messages WHERE conversation_id = ${id})`,
        );
        conversations += removedConversation;
        if (removedConversation) {
          this.projection.patchWhere('agentBusConferenceMembers', (row) => row.conversationId === id, {
            conversationId: null,
          });
          this.projection.patchWhere('advisorSessions', (row) => row.conversationId === id, {
            conversationId: null,
          });
          this.projection.removeWhere('agentBusConversations', (row) => row.id === id);
        }
      }
      return { conversations, messages: deletedMessages };
    });
  }

  private async daemons(cutoff: string) {
    return this.transaction(async (tx) => {
      const state = this.projection.draft.view();
      const candidates = ownerHistoryCandidates(state, cutoff, new Date().toISOString(), this.presence).daemons();
      let purged = 0;
      for (const { id } of candidates) {
        await tx.execute(sql`UPDATE agent_chat_attachments SET status = 'retired' WHERE session_id = ${id}`);
        // By id, not by subquery: advisor_turns and advisor_sessions may differ in collation.
        const advisors = new Set(
          this.projection.draft.table('advisorSessions').by('daemonSessionId', id).map((row) => row.id),
        );
        if (advisors.size)
          await tx.execute(sql`DELETE FROM advisor_turns WHERE advisor_session_id IN (${sql.join([...advisors].map((a) => sql`${a}`), sql`, `)})`);
        await tx.execute(sql`DELETE FROM advisor_sessions WHERE daemon_session_id = ${id}`);
        await tx.execute(sql`DELETE FROM companion_daemon_follows WHERE daemon_session_id = ${id}`);
        await tx.execute(sql`DELETE FROM host_daemon_portal_bindings WHERE daemon_session_id = ${id}`);
        await tx.execute(sql`DELETE FROM host_daemon_operations WHERE session_id = ${id}`);
        purged += await remove(tx, sql`DELETE FROM host_daemon_sessions WHERE id = ${id}`);
        this.projection.patchWhere('agentChatAttachments', (row) => row.sessionId === id, {
          status: 'retired',
        });
        this.projection.removeWhere('advisorTurns', (row) => advisors.has(row.advisorSessionId));
        this.projection.removeWhere('advisorSessions', (row) => row.daemonSessionId === id);
        this.projection.removeWhere('companionDaemonFollows', (row) => row.daemonSessionId === id);
        this.projection.removeWhere('hostDaemonPortalBindings', (row) => row.daemonSessionId === id);
        this.projection.removeWhere('hostDaemonOperations', (row) => row.sessionId === id);
        this.projection.removeWhere('hostDaemonSessions', (row) => row.id === id);
      }
      return purged;
    });
  }

  private async chatty(cutoff: string, at = new Date()) {
    // Content follows Chatty's own 90-day history window; not `cutoff` (history_hours).
    return this.transaction(async (tx) => {
      const state = this.projection.draft.view();
      // Archived conversations past the window go one by one; an action with an open outcome keeps its receipt.
      const expired = ownerHistoryCandidates(state, cutoff, at.toISOString(), this.presence)
            .chattyHistory()
            .map((c) => ({ id: String(c.userId), generation: String(c.generation) }));
      for (const { id, generation } of expired) {
        await tx.execute(sql`DELETE FROM chatty_events WHERE user_id = ${id} AND generation = ${generation}`);
        await tx.execute(
          sql`DELETE FROM chatty_actions WHERE user_id = ${id} AND generation = ${generation} AND status NOT IN ('executing','unknown')`,
        );
        await tx.execute(sql`DELETE FROM chatty_conversations WHERE user_id = ${id} AND generation = ${generation}`);
        const same = (row: { userId: number; generation: number }) =>
          String(row.userId) === id && String(row.generation) === generation;
        this.projection.removeWhere('chattyActions', (row) => same(row) && !['executing', 'unknown'].includes(row.status));
        this.projection.removeWhere('chattyConversations', same);
      }
      const sessions = ownerHistoryCandidates(state, cutoff, at.toISOString(), this.presence)
            .chatty()
            .map((s) => ({ id: String(s.userId) }));
      for (const { id } of sessions) {
        // Keep the user's selection and advance generation to invalidate old forms.
        await tx.execute(sql`DELETE FROM chatty_actions WHERE user_id = ${id}`);
        await tx.execute(sql`DELETE FROM chatty_events WHERE user_id = ${id}`);
        await tx.execute(sql`DELETE FROM chatty_runs WHERE user_id = ${id}`);
        await tx.execute(sql`DELETE FROM chatty_conversations WHERE user_id = ${id}`);
        await tx.execute(
          sql`UPDATE chatty_sessions SET generation = generation + 1 WHERE user_id = ${id}`,
        );
        this.projection.removeWhere('chattyActions', (row) => String(row.userId) === String(id));
        this.projection.removeWhere('chattyRuns', (row) => String(row.userId) === String(id));
        this.projection.removeWhere('chattyConversations', (row) => String(row.userId) === String(id));
        this.projection.patchWhere(
          'chattySessions',
          (row) => String(row.userId) === String(id),
          (row) => ({ generation: row.generation + 1, eventCursor: 0 }),
        );
      }
      return sessions.length + expired.length;
    });
  }

  private async rooms(cutoff: string) {
    return this.transaction(async (tx) => {
      const state = this.projection.draft.view(),
        facts = retentionFacts(state, cutoff, this.presence);
      const candidates =
        state
              .table('agentRoomEvents')
              .all()
              .filter((e) => e.createdAt <= cutoff && !facts.protectedRooms.has(e.roomId))
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
              .slice(0, 100);
      const events = candidates;
      if (events.length) {
        const ids = sql.join(
          events.map((r) => sql`${r.id}`),
          sql`,`,
        );
        await tx.execute(sql`DELETE FROM agent_room_deliveries WHERE event_id IN (${ids})`);
        await tx.execute(sql`DELETE FROM agent_room_reactions WHERE event_id IN (${ids})`);
        await tx.execute(sql`DELETE FROM agent_room_pins WHERE event_id IN (${ids})`);
        await tx.execute(sql`DELETE FROM agent_room_events WHERE id IN (${ids})`);
        const removed = new Set(events.map((row) => String(row.id)));
        this.projection.removeWhere('agentRoomDeliveries', (row) => removed.has(String(row.eventId)));
        const remaining = [...new Set(events.map((e) => e.roomId))].map((roomId) => ({
              roomId,
              lastAt: state
                .table('agentRoomEvents')
                .by('roomId', roomId)
                .filter((e) => !removed.has(e.id))
                .reduce<string | null>(
                  (last, e) => (last === null || e.createdAt > last ? e.createdAt : last),
                  null,
                ),
            }));
        const last = new Map(remaining.map((row) => [row.roomId, row.lastAt]));
        for (const event of events)
          projectRoomEventDeletion(this.projection.draft, event, last.get(event.roomId) ?? null);
      }
      // The room change log is metadata only and follows room history retention. A cursor
      // older than the oldest retained row reads `resync: true`. Not counted: it is not history.
      await tx.execute(
        sql`DELETE FROM agent_room_changes WHERE created_at <= ${cutoff} ORDER BY seq LIMIT ${RETENTION_BATCH_SIZE * 10}`,
      );
      const conferences =
        state
              .table('agentBusConferences')
              .all()
              .filter(
                (f) =>
                  f.status === 'adjourned' &&
                  (f.adjournedAt ?? f.createdAt) <= cutoff &&
                  !facts.blockedAddress(f.ownerAddressId) &&
                  !facts.protectedRooms.has(f.id) &&
                  !this.projection.draft.table('agentRoomEvents').by('roomId', f.id).length,
              )
              .slice(0, Math.max(0, 100 - events.length));
      let purgedConferences = 0;
      for (const { id } of conferences) {
        await tx.execute(sql`UPDATE agent_chat_attachments SET status = 'retired' WHERE session_id = ${id}`);
        await tx.execute(sql`DELETE FROM agent_room_reads WHERE room_id = ${id}`);
        await tx.execute(sql`DELETE FROM agent_room_agent_reads WHERE room_id = ${id}`);
        await tx.execute(sql`DELETE FROM agent_room_reactions WHERE room_id = ${id}`);
        await tx.execute(sql`DELETE FROM agent_room_pins WHERE room_id = ${id}`);
        await tx.execute(sql`DELETE FROM agent_room_changes WHERE room_id = ${id}`);
        await tx.execute(sql`DELETE FROM agent_bus_conference_members WHERE conference_id = ${id}`);
        purgedConferences += await remove(tx, sql`DELETE FROM agent_bus_conferences WHERE id = ${id}`);
        this.projection.patchWhere('agentChatAttachments', (row) => row.sessionId === id, {
          status: 'retired',
        });
        this.projection.removeWhere('agentRoomReads', (row) => row.roomId === id);
        this.projection.removeWhere('agentBusConferenceMembers', (row) => row.conferenceId === id);
        this.projection.removeWhere('agentBusConferences', (row) => row.id === id);
      }
      // Persistent room definitions remain; only their empty history loses files/read markers.
      const attachments = state
            .table('agentChatAttachments')
            .all()
            .filter(
              (a) =>
                a.status !== 'retired' &&
                a.updatedAt <= cutoff &&
                (state.table('agentBusGroups').has(a.sessionId) ||
                  state.table('agentScopes').has(a.sessionId)) &&
                !this.projection.draft.table('agentRoomEvents').by('roomId', a.sessionId).length,
            )
            .slice(0, Math.max(0, 100 - events.length - purgedConferences));
      if (attachments.length) {
        await tx.execute(
          sql`UPDATE agent_chat_attachments SET status = 'retired' WHERE id IN (${sql.join(
            attachments.map((row) => sql`${row.id}`),
            sql`,`,
          )})`,
        );
        const ids = new Set(attachments.map((row) => row.id));
        this.projection.patchWhere('agentChatAttachments', (row) => ids.has(row.id), { status: 'retired' });
      }
      const scopeBudget = RETENTION_BATCH_SIZE - events.length - purgedConferences - attachments.length;
      let scopeEvents = 0;
      if (scopeBudget > 0 && state && facts) {
        const ids: string[] = [];
        for (const scope of eligibleHistoryScopes(state, cutoff, facts.protectedScopes)) {
          const remaining = scopeBudget - ids.length;
          // One indexed range per eligible scope. The extra row is its next
          // retention deadline, even when thousands of events share a timestamp.
          const page = await rows<Row & { at: string }>(tx, sql`SELECT id, created_at AS at
            FROM agent_scope_events WHERE scope_id=${scope.id} AND dispatched=1
            ORDER BY created_at,id LIMIT ${remaining + 1} FOR UPDATE`);
          const aged = page.slice(0, remaining).filter(event => event.at <= cutoff);
          ids.push(...aged.map(event => event.id));
          if (aged.length) this.prunedScope?.(scope.id);
          this.projection.draft.upsert('agentScopes', { ...this.projection.draft.table('agentScopes').get(scope.id)!,
            oldestDispatchedAt: page[aged.length]?.at ?? null });
          if (ids.length === scopeBudget) break;
        }
        if (ids.length) scopeEvents = await remove(tx, sql`DELETE FROM agent_scope_events
          WHERE id IN (${sql.join(ids.map(id => sql`${id}`), sql`,`)}) AND dispatched=1 AND created_at<=${cutoff}`);
      }
      const reads = state
            .table('agentRoomReads')
            .all()
            .filter(
              (r) =>
                r.readAt <= cutoff &&
                !this.projection.draft.table('agentRoomEvents').by('roomId', r.roomId).length,
            )
            .slice(0, Math.max(0, 100 - events.length - purgedConferences - attachments.length - scopeEvents))
            .map((r) => ({ id: r.roomId, admin_id: r.adminId }));
      for (const row of reads as Array<Row & { admin_id: number }>) {
        await tx.execute(
          sql`DELETE FROM agent_room_reads WHERE room_id = ${row.id} AND admin_id = ${row.admin_id}`,
        );
        this.projection.removeWhere(
          'agentRoomReads',
          (item) => item.roomId === row.id && item.adminId === row.admin_id,
        );
      }
      const operations = state
            .table('agentRoomOperations')
            .all()
            .filter((r) => r.createdAt <= cutoff)
            .slice(
              0,
              Math.max(
                0,
                100 - events.length - purgedConferences - attachments.length - scopeEvents - reads.length,
              ),
            );
      if (operations.length) {
        await tx.execute(
          sql`DELETE FROM agent_room_operations WHERE id IN (${sql.join(
            operations.map((row) => sql`${row.id}`),
            sql`,`,
          )})`,
        );
        const ids = new Set(operations.map((row) => row.id));
        this.projection.removeWhere('agentRoomOperations', (row) => ids.has(row.id));
      }
      return (
        events.length +
        purgedConferences +
        attachments.length +
        scopeEvents +
        reads.length +
        operations.length
      );
    });
  }

  private async addresses(cutoff: string) {
    return this.transaction(async (tx) => {
      const state = this.projection.draft.view();
      const candidates = ownerHistoryCandidates(state, cutoff, new Date().toISOString(), this.presence).addresses();
      for (const { id } of candidates) {
        await tx.execute(
          sql`DELETE FROM agent_bus_subscriptions WHERE subscriber_address_id = ${id} OR topic = CONCAT('agent:', ${id})`,
        );
        await tx.execute(sql`DELETE FROM agent_bus_publications WHERE sender_address_id = ${id}`);
        // A pool slot keeps pointing at its last session; deleting the lease without
        // releasing the slot would leave it taken forever and drain the name pool.
        const heldSlots = (
          await rows<{ id: string }>(
            tx,
            sql`SELECT p.name_key AS id FROM agent_name_pool p JOIN agent_name_leases l ON l.name_key = p.name_key AND l.session_id = p.current_session_id WHERE l.address_id = ${id}`,
          )
        ).map((slot) => slot.id);
        for (const nameKey of heldSlots)
          await tx.execute(sql`UPDATE agent_name_pool SET current_session_id = NULL WHERE name_key = ${nameKey}`);
        this.projection.patchWhere('agentNamePool', (row) => heldSlots.includes(row.nameKey), {
          currentSessionId: null,
        });
        await tx.execute(sql`DELETE FROM agent_name_leases WHERE address_id = ${id}`);
        await tx.execute(
          sql`UPDATE git_worktrees SET agent_bus_address_id = NULL WHERE agent_bus_address_id = ${id}`,
        );
        await tx.execute(sql`DELETE FROM agent_bus_addresses WHERE id = ${id}`);
        this.projection.removeWhere(
          'agentBusSubscriptions',
          (row) => row.subscriberAddressId === id || row.topic === `agent:${id}`,
        );
        this.projection.removeWhere('agentBusPublications', (row) => row.senderAddressId === id);
        this.projection.removeWhere('agentNameLeases', (row) => row.addressId === id);
        this.projection.patchWhere('gitWorktrees', (row) => row.agentBusAddressId === id, {
          agentBusAddressId: null,
        });
        this.projection.removeWhere('agentBusAddresses', (row) => row.id === id);
      }
      const publications = this.projection.draft.table('agentBusPublications')
            .all()
            .filter((r) => r.createdAt <= cutoff)
            .slice(0, Math.max(0, 100 - candidates.length));
      if (publications.length) {
        await tx.execute(
          sql`DELETE FROM agent_bus_publications WHERE id IN (${sql.join(
            publications.map((row) => sql`${row.id}`),
            sql`,`,
          )})`,
        );
        const ids = new Set(publications.map((row) => row.id));
        this.projection.removeWhere('agentBusPublications', (row) => ids.has(row.id));
      }
      return candidates.length + publications.length;
    });
  }
}
