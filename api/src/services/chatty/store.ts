import { OwnedChattyStore } from './owner-store.js';
import { and, asc, desc, eq, gt, lt } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chattyConversations, chattyEvents, chattyRuns, chattySessions } from '../../db/schema.js';
import type { Keyring } from '../../security/keyring.js';
import { encrypt, decrypt } from '../../security/secret-box.js';
import { NotFoundError } from '../../http/errors.js';
import {
  CHATTY_HISTORY_LIMIT,
  CHATTY_HISTORY_MS,
  conversationTitle,
  type ChattyActor,
  type ChattySelection,
  type EventKind,
  type RunStatus,
} from './contracts.js';
import type { ChattyPhase } from './presentation.js';

export type Run = typeof chattyRuns.$inferSelect;
export type Session = typeof chattySessions.$inferSelect;
export interface RunState {
  messages: Array<{ role: string; content: unknown }>;
  sources: string[];
  selection?: ChattySelection;
  tools?: string[];
  preferredEngine?: import('../../util/engine.js').Engine;
  toolCalls?: number;
  searchedSkills?: boolean;
  /** An answer with unverifiable elements already received its one correction turn. */
  elementsRetried?: boolean;
  reads?: Record<string, { sha256: string; offset: number; complete: boolean }>;
  /** The operator declined a change: exactly one closing model step follows, and it cannot run a tool. */
  closing?: boolean;
}

/**
 * `active.phase` "tool" is an in-process overlay: the run row only knows
 * `running`, and a migration for a sub-second state would be wasteful. A run
 * executing in another API process shows "thinking" until its next event.
 */
const toolPhases = new Set<string>();
const phaseListeners = new Set<() => void>();
export function setToolPhase(runId: string, on: boolean) {
  if (on === toolPhases.has(runId)) return;
  if (on) toolPhases.add(runId);
  else toolPhases.delete(runId);
  for (const listener of phaseListeners) listener();
}
/** Owner-mode SSE subscribes here: the overlay is not owner state, so the state subscription cannot see it. */
export function onPhaseChange(listener: () => void) {
  phaseListeners.add(listener);
  return () => void phaseListeners.delete(listener);
}
export function activeView(
  r: { id: string; status: string; generation: number; steps: number; createdAt: string },
  pendingActionId: string | null,
) {
  const phase: ChattyPhase =
    r.status === 'queued'
      ? 'queued'
      : r.status === 'waiting_input'
        ? 'waiting_input'
        : r.status === 'waiting_confirmation'
          ? 'waiting_confirmation'
          : toolPhases.has(r.id)
            ? 'tool'
            : 'thinking';
  return {
    id: r.id,
    status: r.status,
    generation: r.generation,
    steps: r.steps,
    phase,
    started_at: r.createdAt,
    pending_action_id: r.status === 'waiting_confirmation' ? pendingActionId : null,
  };
}
export interface ConversationOutline {
  title: string;
  createdAt: string;
  updatedAt: string;
}
export const now = () => new Date().toISOString();
export const later = (ms: number) => new Date(Date.now() + ms).toISOString();

export class ChattyStore {
  constructor(
    readonly db: Database,
    readonly keyring: Keyring,
  ) {}
  get owned(): OwnedChattyStore { return new OwnedChattyStore(this); }
  seal(value: unknown) {
    return encrypt(JSON.stringify(value), this.keyring);
  }
  open<T>(value: string): T {
    return JSON.parse(decrypt(value, this.keyring)) as T;
  }
  async settings() {
    return this.owned.settings();
  }
  async session(userId: number): Promise<Session> {
    return this.owned.session(userId);
  }
  async authorize(actor: ChattyActor) {
    return this.owned.authorize(actor);
  }
  async events(userId: number, generation: number, after = 0, before?: number) {
    const rows = await this.db
      .select()
      .from(chattyEvents)
      .where(
        and(
          eq(chattyEvents.userId, userId),
          eq(chattyEvents.generation, generation),
          gt(chattyEvents.id, after),
          before === undefined ? undefined : lt(chattyEvents.id, before),
        ),
      )
      .orderBy(before === undefined && after > 0 ? asc(chattyEvents.id) : desc(chattyEvents.id))
      .limit(100);
    return rows
      .sort((a, b) => a.id - b.id)
      .map(({ bodyEnc, ...row }) => ({ ...row, body: this.open<Record<string, unknown>>(bodyEnc) }));
  }
  async active(userId: number) {
    return this.owned.active(userId);
  }
  async hasReceipt(userId: number, clientMessageId: string) {
    return (
      (
        await this.db
          .select({ id: chattyRuns.id })
          .from(chattyRuns)
          .where(and(eq(chattyRuns.userId, userId), eq(chattyRuns.clientMessageId, clientMessageId)))
          .limit(1)
      ).length > 0
    );
  }
  async submit(
    actor: ChattyActor,
    input: { client_message_id: string; generation: number; text: string; context?: unknown; mentions?: unknown[] },
  ) {
    const result = await this.owned.submit(actor, input);
    return result;
  }
  async claim(): Promise<Run | null> {
    return this.owned.claim();
  }
  async current(run: Run) {
    return this.owned.current(run);
  }
  async update(
    run: Run,
    state: RunState,
    status: RunStatus,
    elapsed: number,
    body?: { kind: EventKind; data: unknown },
  ) {
    return this.owned.update(run, state, status, elapsed, body);
  }
  async cancel(userId: number, id: string) {
    return this.owned.cancel(userId, id);
  }
  async clear(userId: number) {
    return this.owned.clear(userId);
  }
  /** First question and activity bounds of one generation; null when it has no events. */
  async outline(userId: number, generation: number, db = this.db): Promise<ConversationOutline | null> {
    const where = and(eq(chattyEvents.userId, userId), eq(chattyEvents.generation, generation));
    const [last] = await db.select({ createdAt: chattyEvents.createdAt }).from(chattyEvents).where(where).orderBy(desc(chattyEvents.id)).limit(1);
    if (!last) return null;
    const [first] = await db
      .select({ bodyEnc: chattyEvents.bodyEnc, createdAt: chattyEvents.createdAt })
      .from(chattyEvents)
      .where(and(where, eq(chattyEvents.kind, 'user')))
      .orderBy(asc(chattyEvents.id))
      .limit(1);
    const [start] = first ? [first] : await db.select({ createdAt: chattyEvents.createdAt }).from(chattyEvents).where(where).orderBy(asc(chattyEvents.id)).limit(1);
    return {
      title: conversationTitle(first ? this.open<{ text?: unknown }>(first.bodyEnc)?.text : ''),
      createdAt: start!.createdAt,
      updatedAt: last.createdAt,
    };
  }
  /**
   * "New chat": the current generation becomes a read-only archived conversation. Its
   * events stay; the active request is cancelled (its status lands in the old
   * conversation), run content becomes a retry tombstone and undecided actions go.
   * An empty conversation is not archived and burns no generation.
   */
  async archive(userId: number) {
    return this.owned.archive(userId);
  }
  /** The history list: the current conversation (when it has messages) and the newest archived ones. */
  async conversations(userId: number) {
    const session = await this.session(userId);
    const rows = await this.db
      .select()
      .from(chattyConversations)
      .where(and(eq(chattyConversations.userId, userId), lt(chattyConversations.generation, session.generation)))
      .orderBy(desc(chattyConversations.generation))
      .limit(CHATTY_HISTORY_LIMIT);
    return this.listView(session.generation, await this.outline(userId, session.generation), rows);
  }
  listView(current: number, outline: ConversationOutline | null, rows: Array<typeof chattyConversations.$inferSelect>) {
    const cutoff = new Date(Date.now() - CHATTY_HISTORY_MS).toISOString();
    return {
      generation: current,
      limit: CHATTY_HISTORY_LIMIT,
      conversations: [
        ...(outline ? [{ generation: current, title: outline.title, created_at: outline.createdAt, updated_at: outline.updatedAt, current: true }] : []),
        ...rows
          .filter((row) => row.updatedAt > cutoff)
          .map((row) => ({ generation: row.generation, title: this.open<string>(row.titleEnc), created_at: row.createdAt, updated_at: row.updatedAt, current: false })),
      ],
    };
  }
  /** One conversation's events. Archived ones are read-only; the current one is the live session. */
  async conversation(userId: number, generation: number, before?: number) {
    const session = await this.session(userId);
    const outline = generation === session.generation ? await this.outline(userId, generation) : null;
    const row =
      generation === session.generation
        ? null
        : (
            await this.db
              .select()
              .from(chattyConversations)
              .where(and(eq(chattyConversations.userId, userId), eq(chattyConversations.generation, generation), gt(chattyConversations.updatedAt, new Date(Date.now() - CHATTY_HISTORY_MS).toISOString())))
          )[0];
    if (generation !== session.generation && !row) throw new NotFoundError('Conversation not found');
    const events = await this.events(userId, generation, 0, before);
    return {
      generation,
      current: generation === session.generation,
      read_only: generation !== session.generation,
      title: row ? this.open<string>(row.titleEnc) : (outline?.title ?? 'New conversation'),
      created_at: row?.createdAt ?? outline?.createdAt ?? null,
      updated_at: row?.updatedAt ?? outline?.updatedAt ?? null,
      events,
      has_older: events.length === 100,
    };
  }
  /**
   * Deletes one conversation. Deleting the current one also starts a new
   * conversation (its run is cancelled and the generation advances).
   */
  async deleteConversation(userId: number, generation: number) {
    return this.owned.deleteConversation(userId, generation);
  }
  async answer(actor: ChattyActor, id: string, text: string, generation: number) {
    return this.owned.answer(actor, id, text, generation);
  }
}
