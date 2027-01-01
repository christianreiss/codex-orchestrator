/**
 * Which conversation an agent belongs to. A bus conversation that a chat opened,
 * or the first run of an agent it started, is a thread of that chat. What arrives
 * waits in `chat_arrivals` until no answer is being written there
 * (`ChatStore.place`), under the id of the bus message, so a repeated delivery
 * is one message.
 */
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatArrivals, chatConversations, chatMessages, chatPeers, chatThreads } from '../../db/schema.js';
import { mutateOwnerState, type OwnerMutationContext, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { Keyring } from '../../security/keyring.js';
import { firstTitle, type AgentRef } from './contracts.js';
import { seal, unseal } from './sealed.js';

export type ChatThread = typeof chatThreads.$inferSelect;
export type ChatPeer = typeof chatPeers.$inferSelect;
export interface ArrivalBody {
  from: AgentRef;
  text: string;
}
export interface Arrival extends ArrivalBody {
  id: string;
  userId: number;
  conversationId: string;
  wantsAnswer: boolean;
}
const nowIso = () => new Date().toISOString();

export class ChatThreads {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
  ) {}
  private get snapshot(): OwnerStateSnapshot {
    return this.owner.state.snapshot();
  }

  // --- the address a user's chat speaks as

  peer(userId: number): ChatPeer | undefined {
    return this.snapshot.table('chatPeers').get(userId);
  }
  peers(snapshot = this.snapshot): readonly ChatPeer[] {
    return snapshot.table('chatPeers').all();
  }
  async savePeer(peer: Omit<ChatPeer, 'createdAt'>): Promise<void> {
    const known = this.peer(peer.userId);
    if (known?.clientId === peer.clientId && known.addressId === peer.addressId) return;
    const row: ChatPeer = { ...peer, createdAt: known?.createdAt ?? nowIso() };
    await mutateOwnerState(this.owner, {
      kind: 'chat.peer',
      payload: { userId: peer.userId },
      prepare: (c) => {
        c.draft.upsert('chatPeers', row);
        c.write((tx) => tx.insert(chatPeers).values(row).onDuplicateKeyUpdate({ set: row }));
        return null;
      },
    });
  }
  async dropPeer(userId: number): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.peer.drop',
      payload: { userId },
      prepare: (c) => {
        if (c.draft.table('chatPeers').has(userId)) stageDelete(c, 'chatPeers', userId);
        return null;
      },
    });
  }

  // --- threads

  get(id: string): ChatThread | undefined {
    return this.snapshot.table('chatThreads').get(id);
  }
  /** The bus conversation this chat already has with an agent. */
  withAgent(conversationId: string, addressId: string): ChatThread | undefined {
    return this.newest(this.snapshot.table('chatThreads').by('conversationId', conversationId).filter((row) => row.source === 'bus' && row.addressId === addressId));
  }
  /** The chat that started this agent. */
  startedBy(addressId: string): ChatThread | undefined {
    const helper = this.snapshot.table('hostDaemonSessions').all().find((row) => row.addressId === addressId);
    return helper && this.newest(this.snapshot.table('chatThreads').all().filter((row) => row.daemonSessionId === helper.id));
  }
  private newest(rows: readonly ChatThread[]): ChatThread | undefined {
    return [...rows].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).at(-1);
  }
  waitingFor(conversationId: string, now = nowIso()): string[] {
    const rows = this.snapshot.table('chatThreads').by('conversationId', conversationId).filter((row) => row.waitingUntil !== null && row.waitingUntil > now);
    return [...new Set(rows.map((row) => row.name))];
  }
  async save(thread: Omit<ChatThread, 'createdAt' | 'updatedAt'>): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.thread',
      payload: { id: thread.id },
      prepare: (c) => {
        // Deleted while the message went out: its answer has nowhere to go.
        if (!c.draft.table('chatConversations').has(thread.conversationId)) return null;
        this.stage(c, thread);
        return null;
      },
    });
  }
  private stage(c: OwnerMutationContext, thread: Omit<ChatThread, 'createdAt' | 'updatedAt'>): void {
    const now = nowIso();
    if (c.draft.table('chatThreads').has(thread.id)) {
      stageUpdate(c, 'chatThreads', thread.id, { ...thread, updatedAt: now });
      return;
    }
    const row: ChatThread = { ...thread, createdAt: now, updatedAt: now };
    c.draft.upsert('chatThreads', row);
    c.write((tx) => tx.insert(chatThreads).values(row));
  }

  // --- arrivals

  /** Stores a message once. `thread` is the state of its thread after it; `opens` starts a conversation for it. */
  async arrive(arrival: Arrival, thread: Omit<ChatThread, 'createdAt' | 'updatedAt'> | null, opens = false): Promise<void> {
    const [placed] = await this.db.select({ id: chatMessages.id }).from(chatMessages).where(eq(chatMessages.id, arrival.id)).limit(1);
    if (placed) return;
    const now = nowIso();
    await mutateOwnerState(this.owner, {
      kind: 'chat.arrive',
      payload: { id: arrival.id, conversationId: arrival.conversationId },
      prepare: (c) => {
        if (c.draft.table('chatArrivals').has(arrival.id)) return null;
        if (!c.draft.table('chatConversations').has(arrival.conversationId)) {
          if (!opens) return null;
          const row: typeof chatConversations.$inferSelect = {
            id: arrival.conversationId, userId: arrival.userId, titleEnc: seal(firstTitle(`${arrival.from.name}: ${arrival.text}`, []), this.keyring), titleSource: 'auto',
            selection: null, pinned: 0, archivedAt: null, headMessageId: null, lastAccountId: null, createdAt: now, updatedAt: now, webSearch: 1, unread: 1, autoTurns: 0,
            projectId: null, temporaryUntil: null, summaryEnc: null, summaryUntil: null, importKey: null, fleetAdmin: 0,
            memoryOff: 0, recapEnc: null, recapUntil: null,
          };
          c.draft.upsert('chatConversations', row);
          c.write((tx) => tx.insert(chatConversations).values(row));
        }
        if (thread) this.stage(c, thread);
        const row: typeof chatArrivals.$inferSelect = {
          id: arrival.id, conversationId: arrival.conversationId, userId: arrival.userId, wantsAnswer: arrival.wantsAnswer ? 1 : 0,
          bodyEnc: seal({ from: arrival.from, text: arrival.text } satisfies ArrivalBody, this.keyring), createdAt: now,
        };
        c.draft.upsert('chatArrivals', row);
        c.write((tx) => tx.insert(chatArrivals).values(row));
        return null;
      },
    });
  }
  /** What waits for a conversation, oldest first. */
  async waiting(conversationId: string): Promise<Array<ArrivalBody & { id: string; wantsAnswer: boolean }>> {
    const rows = await this.db.select().from(chatArrivals).where(eq(chatArrivals.conversationId, conversationId));
    return rows
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((row) => ({ id: row.id, wantsAnswer: row.wantsAnswer === 1, ...unseal<ArrivalBody>(row.bodyEnc, this.keyring) }));
  }
}
