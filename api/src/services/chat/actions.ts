/**
 * Cards: what a model prepared and only the user may set off. The row keeps the
 * arguments of the effect, so what runs is what was shown, whatever the model or
 * the page say later. The first decision counts.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatActions } from '../../db/schema.js';
import type { PersistenceTransaction } from '../../control-plane/persistence.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { NotFoundError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { ACTION_MS, type Action, type ActionKind, type ActionState } from './contracts.js';
import { seal, unseal } from './sealed.js';

type Row = typeof chatActions.$inferSelect;
export interface ActionDraft extends Pick<Action, 'kind' | 'title' | 'detail' | 'text' | 'confirm' | 'change'> {
  args: Record<string, unknown>;
}
/** A card with what its effect needs. */
export interface StoredAction {
  action: Action;
  args: Record<string, unknown>;
  userId: number;
  conversationId: string;
  messageId: string;
  decidedAt: string | null;
}

export class ChatActions {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
  ) {}

  private open(row: Row): StoredAction {
    const { args, ...shown } = unseal<ActionDraft>(row.bodyEnc, this.keyring);
    const expired = row.state === 'pending' && row.expiresAt <= new Date().toISOString();
    return {
      action: { id: row.id, ...shown, state: expired ? 'expired' : (row.state as ActionState), result: row.resultEnc ? unseal<string>(row.resultEnc, this.keyring) : null },
      args, userId: row.userId, conversationId: row.conversationId, messageId: row.messageId, decidedAt: row.decidedAt,
    };
  }
  /** `also` writes in the same transaction; an `id` that is there already changes nothing. */
  async add(answer: { id: string; conversationId: string; userId: number }, draft: ActionDraft, id: string = randomUUID(), also?: (tx: PersistenceTransaction, card: Action) => Promise<void>): Promise<Action> {
    const now = Date.now();
    const row: Row = {
      id, conversationId: answer.conversationId, messageId: answer.id, userId: answer.userId, kind: draft.kind, state: 'pending',
      bodyEnc: seal(draft, this.keyring), resultEnc: null, decidedAt: null, expiresAt: new Date(now + ACTION_MS).toISOString(), createdAt: new Date(now).toISOString(),
    };
    await mutateOwnerState(this.owner, {
      kind: 'chat.action.add',
      payload: { id: row.id },
      prepare: (c) => {
        if (!c.draft.table('chatConversations').has(row.conversationId)) throw new NotFoundError('Conversation not found');
        if (c.draft.table('chatActions').has(id)) return null;
        c.draft.upsert('chatActions', row);
        c.write(async (tx) => {
          await tx.insert(chatActions).values(row);
          await also?.(tx, this.open(row).action);
        });
        return null;
      },
    });
    return this.open(row).action;
  }
  async of(conversationId: string): Promise<Map<string, StoredAction>> {
    const rows = await this.db.select().from(chatActions).where(eq(chatActions.conversationId, conversationId));
    return new Map(rows.map((row) => [row.id, this.open(row)]));
  }
  async get(userId: number, id: string): Promise<StoredAction> {
    const [row] = await this.db.select().from(chatActions).where(eq(chatActions.id, id)).limit(1);
    if (!row || row.userId !== userId) throw new NotFoundError('Card not found');
    return this.open(row);
  }
  /** `decided` is true for the one call that counted, `mine` when it sets the effect off. */
  async decide(userId: number, id: string, approve: boolean): Promise<StoredAction & { decided: boolean; mine: boolean }> {
    await this.get(userId, id);
    let decided = false;
    await mutateOwnerState(this.owner, {
      kind: 'chat.action.decide',
      payload: { id, approve },
      prepare: (c) => {
        const row = c.draft.table('chatActions').get(id), now = new Date().toISOString();
        if (row?.state !== 'pending' || row.expiresAt <= now) return null;
        stageUpdate(c, 'chatActions', id, { state: approve ? 'running' : 'declined', decidedAt: now });
        decided = true;
        return null;
      },
    });
    return { ...(await this.get(userId, id)), decided, mine: decided && approve };
  }
  async settle(id: string, state: 'done' | 'failed', result: string): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.action.settle',
      payload: { id, state },
      prepare: (c) => {
        if (c.draft.table('chatActions').get(id)?.state === 'running') stageUpdate(c, 'chatActions', id, { state, resultEnc: seal(result, this.keyring) });
        return null;
      },
    });
  }
  /** Approved cards whose effect was under way when an earlier API process ended. */
  running(): Array<{ id: string; userId: number; kind: ActionKind }> {
    return this.owner.state.snapshot().table('chatActions').all()
      .filter((row) => row.state === 'running')
      .map((row) => ({ id: row.id, userId: row.userId, kind: row.kind as ActionKind }));
  }
}
