/**
 * Conversations of Iris Chat. Their heads live in owner state; messages are
 * cold and read by SQL, because a history never expires. Every method takes the
 * user it acts for, and a row of somebody else does not exist for it.
 */
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatConversations, chatDocumentVersions, chatFiles, chatMemories, chatMessages, chatRuns, chatUserSettings } from '../../db/schema.js';
import { mutateOwnerState, requireOwnerRuntime, type OwnerMutationContext } from '../../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import { roleHasCapability } from '../../security/capabilities.js';
import { sha256Hex } from '../../security/hash.js';
import type { Keyring } from '../../security/keyring.js';
import { isEngine } from '../../util/engine.js';
import { isTruthyFlagValue } from '../settings.js';
import { ChatActions, type ActionDraft, type StoredAction } from './actions.js';
import { kindOf } from './files.js';
import { seal, unseal } from './sealed.js';
import { searchMessages } from './search.js';
import { ChatThreads } from './threads.js';
import {
  CHAT_ENABLED_FLAG,
  VOICE_ENABLED_FLAG,
  firstTitle,
  MAX_AUTO_TURNS,
  MAX_CONVERSATIONS,
  TEMPORARY_MS,
  MAX_MEMORIES,
  MAX_RECAPS,
  MAX_RUNS_PER_USER,
  PAGE,
  RECAP_KEEP_MS,
  RECAP_REST_MS,
  settingsSchema,
  UNSENT_FILE_MS,
  type ChatSelection,
  type ChatSettings,
  type ConversationView,
  type FileRef,
  type ImportInput,
  type MessageBody,
  type MessageRole,
  type MessageStatus,
  type MessageView,
  type ProjectFile,
  type Recap,
  type RecapView,
  type RetryInput,
  type RunView,
  type SendInput,
} from './contracts.js';

export type ChatRun = typeof chatRuns.$inferSelect;
type MessageRow = typeof chatMessages.$inferSelect;
/** Enough of a message to know where it hangs. */
type Node = Pick<MessageRow, 'id' | 'parentId' | 'role' | 'createdAt'>;
/** A message with its content opened. */
export type StoredMessage = Omit<MessageRow, 'bodyEnc'> & { body: MessageBody };

/** Milliseconds: the order of alternatives and the newest branch hang on it. */
const nowIso = () => new Date().toISOString();
const EMPTY: MessageBody = { parts: [], files: [], usage: null, error: null };
const byAge = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Whether somebody other than the user had a say: an agent wrote, or an answer read a page, a search or another chat. */
export const heardOthers = (messages: readonly Pick<StoredMessage, 'role' | 'body'>[]) =>
  messages.some(({ role, body }) => role === 'agent' || !!body.links || body.parts.some((part) => part.type === 'search'));

/** The messages from the root to `head`, oldest first. */
export function branchOf<T extends Node>(nodes: ReadonlyMap<string, T>, head: string | null): T[] {
  const path: T[] = [];
  for (let at = head ? nodes.get(head) : undefined; at && path.length <= nodes.size; at = at.parentId ? nodes.get(at.parentId) : undefined)
    path.unshift(at);
  return path;
}

/** The newest leaf below a message: what "show this alternative" leads to. */
export function leafBelow<T extends Node>(nodes: ReadonlyMap<string, T>, from: string): string {
  let at = from;
  for (let step = 0; step <= nodes.size; step++) {
    const newest = [...nodes.values()].filter((node) => node.parentId === at).sort(byAge).at(-1);
    if (!newest) return at;
    at = newest.id;
  }
  return at;
}

export class ChatStore {
  readonly owner;
  readonly threads: ChatThreads;
  readonly actions: ChatActions;
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
  ) {
    this.owner = requireOwnerRuntime(db);
    this.threads = new ChatThreads(db, keyring, this.owner);
    this.actions = new ChatActions(db, keyring, this.owner);
  }

  private get snapshot(): OwnerStateSnapshot {
    this.owner.assertOwner();
    return this.owner.state.snapshot();
  }
  private seal(value: unknown): string {
    return seal(value, this.keyring);
  }
  private open<T>(sealed: string): T {
    return unseal<T>(sealed, this.keyring);
  }

  // --- the module and its users

  voiceEnabled(): boolean {
    return this.enabled() && isTruthyFlagValue(this.snapshot.setting(VOICE_ENABLED_FLAG), true);
  }
  enabled(snapshot = this.snapshot): boolean {
    return snapshot.setting('api_disabled') !== '1' && isTruthyFlagValue(snapshot.setting(CHAT_ENABLED_FLAG), true);
  }
  /** Whether this user may have answers written right now. */
  allowed(userId: number, snapshot = this.snapshot): boolean {
    const user = snapshot.table('adminUsers').get(userId);
    return this.enabled(snapshot) && !!user?.active && roleHasCapability(user.accessLevel, 'chat.use');
  }

  // --- conversations

  private conversation(userId: number, id: string, snapshot: Pick<OwnerStateSnapshot, 'table'> = this.snapshot) {
    const row = snapshot.table('chatConversations').get(id);
    if (!row || row.userId !== userId) throw new NotFoundError('Conversation not found');
    return row;
  }
  private async titles(ids: readonly string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await this.db
      .select({ id: chatConversations.id, titleEnc: chatConversations.titleEnc })
      .from(chatConversations)
      .where(inArray(chatConversations.id, [...ids]));
    return new Map(rows.map((row) => [row.id, this.open<string>(row.titleEnc)]));
  }
  private view(row: ReturnType<ChatStore['conversation']>, title: string): ConversationView {
    return {
      id: row.id,
      title,
      selection: row.selection,
      pinned: row.pinned === 1,
      archived: row.archivedAt !== null,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
      running: this.snapshot.table('chatRuns').by('conversationId', row.id).length > 0,
      unread: row.unread === 1,
      waiting_for: this.threads.waitingFor(row.id),
      project_id: row.projectId,
      temporary_until: row.temporaryUntil,
      fleet_admin: row.fleetAdmin === 1,
      memory_off: row.memoryOff === 1,
    };
  }
  async list(userId: number, filter: { archived: boolean; query: string; cursor: number; project?: string }) {
    let rows = this.snapshot
      .table('chatConversations')
      .by('userId', userId)
      .filter((row) => (row.archivedAt !== null) === filter.archived && row.headMessageId !== null && !row.temporaryUntil && (!filter.project || row.projectId === filter.project))
      .sort((a, b) => b.pinned - a.pinned || b.updatedAt.localeCompare(a.updatedAt));
    const wanted = filter.query.toLocaleLowerCase();
    // Titles are sealed, so a search opens all of them; a page opens only its own.
    let titles = wanted ? await this.titles(rows.map((row) => row.id)) : undefined;
    if (wanted) rows = rows.filter((row) => titles!.get(row.id)?.toLocaleLowerCase().includes(wanted));
    const page = rows.slice(filter.cursor, filter.cursor + PAGE);
    titles ??= await this.titles(page.map((row) => row.id));
    return {
      conversations: page.map((row) => this.view(row, titles.get(row.id) ?? '')),
      next_cursor: filter.cursor + PAGE < rows.length ? filter.cursor + PAGE : null,
    };
  }
  isTemporary(conversationId: string): boolean {
    return !!this.snapshot.table('chatConversations').get(conversationId)?.temporaryUntil;
  }
  fleetAdmin(conversationId: string, snapshot: Pick<OwnerStateSnapshot, 'table'> = this.snapshot): boolean {
    return snapshot.table('chatConversations').get(conversationId)?.fleetAdmin === 1;
  }
  memoryOff(conversationId: string): boolean {
    return this.snapshot.table('chatConversations').get(conversationId)?.memoryOff === 1;
  }
  headOf(conversationId: string): string | null {
    return this.snapshot.table('chatConversations').get(conversationId)?.headMessageId ?? null;
  }
  /** What a conversation belongs to, while both exist. */
  projectOf(conversationId: string): string | null {
    return this.snapshot.table('chatConversations').get(conversationId)?.projectId ?? null;
  }
  private assertProject(userId: number, id: string | null | undefined, snapshot: Pick<OwnerStateSnapshot, 'table'> = this.snapshot): void {
    if (id && snapshot.table('chatProjects').get(id)?.userId !== userId) throw new NotFoundError('Project not found');
  }
  async create(userId: number, id: string, selection: ChatSelection | null, options: { projectId?: string | null; temporary?: boolean; fleetAdmin?: boolean; memoryOff?: boolean } = {}): Promise<ConversationView> {
    if (!this.snapshot.table('chatConversations').get(id)) {
      const now = nowIso();
      const row: typeof chatConversations.$inferSelect = {
        id, userId, titleEnc: this.seal('New chat'), titleSource: 'auto', selection, pinned: 0, archivedAt: null,
        headMessageId: null, lastAccountId: null, createdAt: now, updatedAt: now, webSearch: 1, unread: 0, autoTurns: 0,
        projectId: options.projectId ?? null, temporaryUntil: options.temporary ? new Date(Date.now() + TEMPORARY_MS).toISOString() : null, summaryEnc: null, summaryUntil: null, importKey: null, fleetAdmin: options.fleetAdmin ? 1 : 0,
        memoryOff: options.memoryOff ? 1 : 0, recapEnc: null, recapUntil: null,
      };
      await mutateOwnerState(this.owner, {
        kind: 'chat.create',
        payload: { userId, id },
        prepare: (c) => {
          if (c.draft.table('chatConversations').has(id)) return null;
          this.assertProject(userId, options.projectId, c.draft);
          if (c.draft.table('chatConversations').by('userId', userId).length >= MAX_CONVERSATIONS) throw new ConflictError(`There can be at most ${MAX_CONVERSATIONS} conversations`, 'chat_conversations_full');
          c.draft.upsert('chatConversations', row);
          c.write((tx) => tx.insert(chatConversations).values(row));
          return null;
        },
      });
    }
    return this.head(userId, id);
  }
  async head(userId: number, id: string): Promise<ConversationView> {
    const row = this.conversation(userId, id);
    return this.view(row, (await this.titles([id])).get(id) ?? '');
  }
  async patch(userId: number, id: string, change: { title?: string; pinned?: boolean; archived?: boolean; selection?: ChatSelection; project_id?: string | null; temporary?: false; fleet_admin?: boolean; memory_off?: boolean }) {
    this.conversation(userId, id);
    await mutateOwnerState(this.owner, {
      kind: 'chat.patch',
      payload: { userId, id },
      prepare: (c) => {
        const row = this.conversation(userId, id, c.draft);
        this.assertProject(userId, change.project_id, c.draft);
        stageUpdate(c, 'chatConversations', id, {
          ...(change.title === undefined ? {} : { titleEnc: this.seal(change.title), titleSource: 'user' }),
          ...(change.pinned === undefined ? {} : { pinned: change.pinned ? 1 : 0 }),
          ...(change.archived === undefined ? {} : { archivedAt: change.archived ? (row.archivedAt ?? nowIso()) : null }),
          ...(change.selection === undefined ? {} : { selection: change.selection }),
          ...(change.project_id === undefined ? {} : { projectId: change.project_id }),
          ...(change.temporary === undefined ? {} : { temporaryUntil: null }),
          ...(change.fleet_admin === undefined ? {} : { fleetAdmin: change.fleet_admin ? 1 : 0 }),
          // The note goes with the memory. Switched on again, the conversation is looked at from its beginning.
          ...(change.memory_off === undefined ? {} : { memoryOff: change.memory_off ? 1 : 0, ...(change.memory_off ? { recapEnc: null, recapUntil: null } : {}) }),
        });
        return null;
      },
    });
    return this.head(userId, id);
  }
  /** Only while nobody named the conversation. */
  async rename(userId: number, id: string, title: string): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.title',
      payload: { userId, id },
      prepare: (c) => {
        const row = c.draft.table('chatConversations').get(id);
        if (row?.userId === userId && row.titleSource === 'auto') stageUpdate(c, 'chatConversations', id, { titleEnc: this.seal(title) });
        return null;
      },
    });
  }
  /** Returns the files whose bytes can go. */
  async delete(userId: number, id: string): Promise<string[]> {
    this.conversation(userId, id);
    const files: string[] = [];
    await mutateOwnerState(this.owner, {
      kind: 'chat.delete',
      payload: { userId, id },
      prepare: (c) => {
        this.conversation(userId, id, c.draft);
        const documents = c.draft.table('chatDocuments').by('conversationId', id).map((row) => row.id);
        for (const table of ['chatRuns', 'chatThreads', 'chatArrivals', 'chatActions', 'chatDocuments'] as const)
          for (const row of [...c.draft.table(table).by('conversationId', id)]) stageDelete(c, table, row.id);
        for (const file of [...c.draft.table('chatFiles').by('conversationId', id)]) {
          files.push(file.id);
          stageDelete(c, 'chatFiles', file.id);
        }
        c.write((tx) => tx.delete(chatMessages).where(eq(chatMessages.conversationId, id)));
        if (documents.length) c.write((tx) => tx.delete(chatDocumentVersions).where(inArray(chatDocumentVersions.documentId, documents)));
        stageDelete(c, 'chatConversations', id);
        return null;
      },
    });
    return files;
  }

  // --- messages

  private async nodes(conversationId: string): Promise<Map<string, Node>> {
    const rows = await this.db
      .select({ id: chatMessages.id, parentId: chatMessages.parentId, role: chatMessages.role, createdAt: chatMessages.createdAt })
      .from(chatMessages)
      .where(eq(chatMessages.conversationId, conversationId))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));
    return new Map(rows.map((row) => [row.id, row]));
  }
  private async load(ids: readonly string[]): Promise<Map<string, StoredMessage>> {
    if (!ids.length) return new Map();
    const rows = await this.db.select().from(chatMessages).where(inArray(chatMessages.id, [...ids]));
    return new Map(rows.map(({ bodyEnc, ...row }) => [row.id, { ...row, body: this.open<MessageBody>(bodyEnc) }]));
  }
  /** A card is stored as it was prepared; its state is the row's. */
  private async cards(rows: Iterable<StoredMessage>): Promise<ReadonlyMap<string, StoredAction>> {
    for (const row of rows) if (row.body.parts.some((part) => part.type === 'action')) return this.actions.of(row.conversationId);
    return new Map();
  }
  private messageView(row: StoredMessage, nodes: ReadonlyMap<string, Node>, cards: ReadonlyMap<string, StoredAction>): MessageView {
    return {
      id: row.id,
      parent_id: row.parentId,
      role: row.role as MessageRole,
      created_at: row.createdAt,
      status: row.status as MessageStatus,
      parts: row.body.parts.map((part) => (part.type === 'action' ? { type: 'action', action: cards.get(part.action.id)?.action ?? part.action } : part)),
      files: row.body.files.map((file) => ({ ...file, kind: file.kind ?? kindOf(file.name, file.media_type) })),
      selection: isEngine(row.engine) && row.model ? { engine: row.engine, model: row.model, effort: row.effort } : null,
      usage: row.body.usage,
      error: row.body.error,
      source: row.body.source ?? null,
      siblings: [...nodes.values()].filter((node) => node.parentId === row.parentId).sort(byAge).map((node) => node.id),
      from: row.body.from ?? null,
    };
  }
  /** The messages from the root to `head`, opened. */
  async branch(conversationId: string, head: string | null): Promise<StoredMessage[]> {
    const path = branchOf(await this.nodes(conversationId), head);
    const rows = await this.load(path.map((node) => node.id));
    return path.flatMap((node) => rows.get(node.id) ?? []);
  }
  async detail(userId: number, id: string): Promise<{ conversation: ConversationView; messages: MessageView[]; run: RunView | null }> {
    const row = this.conversation(userId, id);
    const nodes = await this.nodes(id);
    const path = branchOf(nodes, row.headMessageId);
    const rows = await this.load(path.map((node) => node.id));
    const cards = await this.cards(rows.values());
    const run = this.snapshot.table('chatRuns').by('conversationId', id)[0];
    return {
      conversation: await this.head(userId, id),
      messages: path.flatMap((node) => {
        const message = rows.get(node.id);
        return message ? [this.messageView(message, nodes, cards)] : [];
      }),
      run: run ? runView(run) : null,
    };
  }
  async message(userId: number, id: string): Promise<MessageView> {
    const row = (await this.load([id])).get(id);
    if (!row || row.userId !== userId) throw new NotFoundError('Message not found');
    return this.messageView(row, await this.nodes(row.conversationId), await this.cards([row]));
  }
  async show(userId: number, id: string, messageId: string) {
    this.conversation(userId, id);
    const nodes = await this.nodes(id);
    if (!nodes.has(messageId)) throw new NotFoundError('Message not found');
    const head = leafBelow(nodes, messageId);
    await mutateOwnerState(this.owner, {
      kind: 'chat.branch',
      payload: { userId, id, head },
      prepare: (c) => {
        this.conversation(userId, id, c.draft);
        if (c.draft.table('chatRuns').by('conversationId', id).length) throw runActive();
        stageUpdate(c, 'chatConversations', id, { headMessageId: head });
        return null;
      },
    });
    return this.detail(userId, id);
  }

  /** A retry of a request that already arrived, or undefined. */
  private async delivered(userId: number, clientMessageId: string): Promise<{ question: MessageRow; answer: MessageRow } | undefined> {
    const [row] = await this.db
      .select()
      .from(chatMessages)
      .where(and(eq(chatMessages.userId, userId), eq(chatMessages.clientMessageId, clientMessageId)))
      .limit(1);
    if (!row) return undefined;
    if (row.role === 'assistant') return { question: row, answer: row };
    const [answer] = await this.db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.parentId, row.id))
      .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
      .limit(1);
    return answer ? { question: row, answer } : undefined;
  }

  /** `task`: sent for the user at a set time, so nobody has seen it yet. */
  async send(userId: number, id: string, input: SendInput, task = false) {
    this.conversation(userId, id);
    const before = await this.delivered(userId, input.client_message_id);
    if (before) return this.receipt(userId, before.answer.id, before.question.id);
    const nodes = await this.nodes(id);
    if (input.parent_id !== null && !['assistant', 'agent'].includes(nodes.get(input.parent_id)?.role ?? ''))
      throw new ValidationError('A message follows an answer', { param: 'parent_id' });
    const parentId = this.afterAgents(nodes, input.parent_id, this.conversation(userId, id).headMessageId);
    const files = await this.files(userId, input.files);
    const questionId = randomUUID(), answerId = randomUUID();
    const first = nodes.size === 0;
    await mutateOwnerState(this.owner, {
      kind: 'chat.send',
      payload: { userId, id, clientMessageId: input.client_message_id },
      prepare: (c) => {
        for (const file of files) {
          const row = c.draft.table('chatFiles').get(file.id);
          // An edited question may carry its files along; another conversation's may not.
          if (!row || row.userId !== userId || (row.conversationId !== null && row.conversationId !== id) || row.projectId !== null)
            throw new NotFoundError('File not found');
          if (row.conversationId === null) stageUpdate(c, 'chatFiles', file.id, { conversationId: id });
        }
        const { headMessageId, recapUntil } = this.conversation(userId, id, c.draft);
        const now = this.stageRun(c, userId, id, answerId, input);
        // The words of a task tell nothing new about the user; what they wrote before it still waits for its note.
        if (task) stageUpdate(c, 'chatConversations', id, { unread: 1, ...(recapUntil === headMessageId ? { recapUntil: answerId } : {}) });
        this.stageMessage(c, {
          id: questionId, conversationId: id, userId, parentId, role: 'user', status: 'complete',
          clientMessageId: input.client_message_id, createdAt: now,
          body: { ...EMPTY, parts: input.text ? [{ type: 'text', text: input.text }] : [], files },
        });
        this.stageMessage(c, {
          id: answerId, conversationId: id, userId, parentId: questionId, role: 'assistant', status: 'running',
          clientMessageId: null, createdAt: now, body: EMPTY, selection: input.selection,
        });
        if (first) stageUpdate(c, 'chatConversations', id, { titleEnc: this.seal(firstTitle(input.text, files)) });
        return null;
      },
    });
    return this.receipt(userId, answerId, questionId);
  }
  /** An agent message may have come in while the user was writing: the question follows it. */
  private afterAgents(nodes: ReadonlyMap<string, Node>, parentId: string | null, head: string | null): string | null {
    const shown = branchOf(nodes, head), later = shown.slice(shown.findIndex((node) => node.id === parentId) + 1);
    return later.length && (parentId === null || later.length < shown.length) && later.every((node) => node.role === 'agent') ? head : parentId;
  }
  /** Another answer to the question that `messageId` answered (or is). */
  async retry(userId: number, id: string, messageId: string, input: RetryInput) {
    this.conversation(userId, id);
    const before = await this.delivered(userId, input.client_message_id);
    if (before) return this.receipt(userId, before.answer.id);
    const nodes = await this.nodes(id);
    const target = nodes.get(messageId);
    const question = target?.role === 'assistant' && target.parentId ? nodes.get(target.parentId) : target;
    if (!question || question.role === 'assistant') throw new NotFoundError('Message not found');
    const answerId = randomUUID();
    await mutateOwnerState(this.owner, {
      kind: 'chat.retry',
      payload: { userId, id, clientMessageId: input.client_message_id },
      prepare: (c) => {
        const now = this.stageRun(c, userId, id, answerId, input);
        this.stageMessage(c, {
          id: answerId, conversationId: id, userId, parentId: question.id, role: 'assistant', status: 'running',
          clientMessageId: input.client_message_id, createdAt: now, body: EMPTY, selection: input.selection,
        });
        return null;
      },
    });
    return this.receipt(userId, answerId);
  }
  private stageRun(
    c: OwnerMutationContext, userId: number, id: string, answerId: string,
    input: Pick<SendInput, 'client_message_id' | 'selection' | 'web_search'> & { mode?: SendInput['mode'] }, automatic = false,
  ): string {
    const conversation = this.conversation(userId, id, c.draft);
    const runs = c.draft.table('chatRuns');
    if (runs.by('conversationId', id).length) throw runActive();
    if (runs.by('userId', userId).length >= MAX_RUNS_PER_USER)
      throw new ConflictError('Wait until one of your other answers is finished', 'chat_too_many_runs');
    const now = nowIso();
    const run: ChatRun = {
      id: answerId, conversationId: id, userId, clientMessageId: input.client_message_id, status: 'queued',
      webSearch: input.web_search ? 1 : 0, createdAt: now, mode: input.mode ?? 'chat',
    };
    c.draft.upsert('chatRuns', run);
    c.write((tx) => tx.insert(chatRuns).values(run));
    stageUpdate(c, 'chatConversations', id, {
      headMessageId: answerId, selection: input.selection, updatedAt: now, webSearch: run.webSearch,
      ...(automatic ? { unread: 1, autoTurns: conversation.autoTurns + 1 } : { unread: 0, autoTurns: 0 }),
    });
    return now;
  }
  private stageMessage(
    c: OwnerMutationContext,
    message: Pick<MessageRow, 'id' | 'conversationId' | 'userId' | 'parentId' | 'role' | 'status' | 'clientMessageId' | 'createdAt'> & { body: MessageBody; selection?: ChatSelection },
  ): void {
    const { body, selection, ...row } = message;
    c.write((tx) => tx.insert(chatMessages).values({
      ...row, engine: selection?.engine ?? null, model: selection?.model ?? null, effort: selection?.effort ?? null,
      nativeSession: null, bodyEnc: this.seal(body), updatedAt: row.createdAt,
    }));
  }
  private async receipt(userId: number, answerId: string, questionId?: string) {
    const run = this.snapshot.table('chatRuns').get(answerId);
    const answer = await this.message(userId, answerId);
    return {
      ...(questionId ? { message: await this.message(userId, questionId) } : {}),
      answer,
      run: run ? runView(run) : { id: answerId, message_id: answerId, status: 'running' as const, started_at: answer.created_at },
    };
  }

  /** Files answers made, of the whole conversation or of one answer. */
  async madeFiles(userId: number, id: string, messageId?: string): Promise<FileRef[]> {
    const { headMessageId } = this.conversation(userId, id);
    const messages = messageId ? [...(await this.load([messageId])).values()].filter((row) => row.conversationId === id) : await this.branch(id, headMessageId);
    return messages.flatMap(({ body }) => body.parts.flatMap((part) => (part.type === 'file' ? [part.file] : [])));
  }

  // --- search, summary, import

  /** Conversations a search may look into, newest first. `known`: only what other conversations may know of. */
  private searchable(userId: number, projectId: string | null, except?: string, known = false) {
    return this.snapshot.table('chatConversations').by('userId', userId)
      .filter((row) => !row.temporaryUntil && row.headMessageId !== null && row.id !== except && (!projectId || row.projectId === projectId) && !(known && row.memoryOff))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((row) => row.id);
  }
  async search(userId: number, query: string, options: { limit: number; projectId?: string | null; except?: string; around?: number; known?: boolean }) {
    const found = await searchMessages(this.db, this.keyring, this.searchable(userId, options.projectId ?? null, options.except, options.known), query, options.limit, options.around);
    const titles = await this.titles(found.hits.map((hit) => hit.conversation_id));
    return { ...found, hits: found.hits.map((hit) => ({ ...hit, title: titles.get(hit.conversation_id) ?? '' })) };
  }
  /** Temporary chats, and when the first of them goes. */
  temporary(snapshot = this.snapshot): Array<{ id: string; userId: number; until: number }> {
    return snapshot.table('chatConversations').all().flatMap((row) => (row.temporaryUntil ? [{ id: row.id, userId: row.userId, until: Date.parse(row.temporaryUntil) }] : []));
  }
  async summary(conversationId: string): Promise<{ text: string; until: string } | null> {
    const [row] = await this.db.select({ text: chatConversations.summaryEnc, until: chatConversations.summaryUntil }).from(chatConversations).where(eq(chatConversations.id, conversationId)).limit(1);
    return row?.text && row.until ? { text: this.open<string>(row.text), until: row.until } : null;
  }
  async saveSummary(conversationId: string, text: string, until: string): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.summary',
      payload: { id: conversationId },
      prepare: (c) => {
        if (c.draft.table('chatConversations').has(conversationId)) stageUpdate(c, 'chatConversations', conversationId, { summaryEnc: this.seal(text), summaryUntil: until });
        return null;
      },
    });
  }
  /** Adds conversations of another assistant; those that came in before are left alone. `files` are written already. */
  async import(userId: number, source: string, conversations: ReadonlyArray<Omit<ImportInput['conversations'][number], 'messages'> & { messages: Array<{ role: 'user' | 'assistant'; text: string; created_at: string | null; files: FileRef[] }> }>) {
    const known = new Set(this.snapshot.table('chatConversations').by('userId', userId).flatMap((row) => row.importKey ?? []));
    const fresh = conversations.map((conversation) => ({ ...conversation, importKey: importKey(source, conversation.key) })).filter((conversation) => !known.has(conversation.importKey) && known.add(conversation.importKey));
    await mutateOwnerState(this.owner, {
      kind: 'chat.import',
      payload: { userId, count: fresh.length },
      prepare: (c) => {
        const held = c.draft.table('chatConversations').by('userId', userId);
        if (held.length + fresh.length > MAX_CONVERSATIONS) throw new ConflictError(`There can be at most ${MAX_CONVERSATIONS} conversations`, 'chat_conversations_full');
        for (const conversation of fresh) {
          this.assertProject(userId, conversation.project_id, c.draft);
          const id = randomUUID(), start = Date.parse(conversation.created_at);
          let parentId: string | null = null, last = start;
          for (const message of conversation.messages) {
            // The order in the file counts; a time that runs backwards does not.
            last = Math.max(last + 1, message.created_at ? Date.parse(message.created_at) : 0);
            const messageId = randomUUID();
            for (const file of message.files) {
              const row: typeof chatFiles.$inferSelect = { id: file.id, userId, conversationId: id, projectId: null, nameEnc: this.seal(file.name), mediaType: file.media_type, sizeBytes: file.size_bytes, createdAt: new Date(last).toISOString() };
              c.draft.upsert('chatFiles', row);
              c.write((tx) => tx.insert(chatFiles).values(row));
            }
            this.stageMessage(c, {
              id: messageId, conversationId: id, userId, parentId, role: message.role, status: 'complete', clientMessageId: null, createdAt: new Date(last).toISOString(),
              body: { ...EMPTY, parts: message.text ? [{ type: 'text', text: message.text }] : [], files: message.files },
            });
            parentId = messageId;
          }
          const row: typeof chatConversations.$inferSelect = {
            id, userId, titleEnc: this.seal(conversation.title.trim() || firstTitle(conversation.messages[0]!.text, [])), titleSource: 'user', selection: null, pinned: 0, archivedAt: conversation.archived ? conversation.updated_at : null,
            headMessageId: parentId, lastAccountId: null, createdAt: conversation.created_at, updatedAt: conversation.updated_at, webSearch: 1, unread: 0, autoTurns: 0,
            projectId: conversation.project_id, temporaryUntil: null, summaryEnc: null, summaryUntil: null, importKey: conversation.importKey, fleetAdmin: 0,
            memoryOff: 0, recapEnc: null, recapUntil: null,
          };
          c.draft.upsert('chatConversations', row);
          c.write((tx) => tx.insert(chatConversations).values(row));
        }
        return null;
      },
    });
    return { imported: fresh.length, skipped: conversations.length - fresh.length };
  }
  /** Of these original ids, those that were imported before. */
  imported(userId: number, source: string, keys: readonly string[]): string[] {
    const known = new Set(this.snapshot.table('chatConversations').by('userId', userId).flatMap((row) => row.importKey ?? []));
    return keys.filter((key) => known.has(importKey(source, key)));
  }

  // --- agent messages

  /** Conversations where an agent message waits and no answer is being written. */
  due(snapshot = this.snapshot): Array<{ conversationId: string; revision: string }> {
    const waiting = Map.groupBy(snapshot.table('chatArrivals').all(), (row) => row.conversationId);
    const runs = snapshot.table('chatRuns');
    return [...waiting].flatMap(([conversationId, rows]) => {
      if (runs.by('conversationId', conversationId).length) return [];
      // At the user's limit of answers it waits, so that its own answer is not lost.
      if (rows.some((row) => row.wantsAnswer === 1) && runs.by('userId', rows[0]!.userId).length >= MAX_RUNS_PER_USER) return [];
      return [{ conversationId, revision: rows.map((row) => row.id).join() }];
    });
  }
  /** Puts what waits at the end of the branch on show and, when one of them asks for it, starts the answer. */
  async place(conversationId: string): Promise<{ userId: number } | null> {
    const waiting = await this.threads.waiting(conversationId);
    let placed: { userId: number } | null = null;
    await mutateOwnerState(this.owner, {
      kind: 'chat.place',
      payload: { id: conversationId },
      prepare: (c) => {
        placed = null;
        const arrivals = waiting.filter((row) => c.draft.table('chatArrivals').has(row.id));
        const conversation = c.draft.table('chatConversations').get(conversationId);
        const runs = c.draft.table('chatRuns');
        if (!arrivals.length || !conversation || runs.by('conversationId', conversationId).length) return null;
        const { userId, selection } = conversation, now = nowIso();
        let parentId = conversation.headMessageId;
        for (const { id, from, text } of arrivals) {
          this.stageMessage(c, {
            id, conversationId, userId, parentId, role: 'agent', status: 'complete', clientMessageId: null, createdAt: now,
            body: { ...EMPTY, parts: [{ type: 'text', text }], from },
          });
          stageDelete(c, 'chatArrivals', id);
          parentId = id;
        }
        stageUpdate(c, 'chatConversations', conversationId, { headMessageId: parentId, unread: 1, updatedAt: now });
        placed = { userId };
        const answers = arrivals.some((row) => row.wantsAnswer) && selection && conversation.autoTurns < MAX_AUTO_TURNS && runs.by('userId', userId).length < MAX_RUNS_PER_USER;
        if (!answers) return null;
        const answerId = randomUUID(), clientMessageId = randomUUID();
        this.stageRun(c, userId, conversationId, answerId, { client_message_id: clientMessageId, selection, web_search: conversation.webSearch === 1 }, true);
        this.stageMessage(c, {
          id: answerId, conversationId, userId, parentId, role: 'assistant', status: 'running', clientMessageId: null, createdAt: now, body: EMPTY, selection,
        });
        return null;
      },
    });
    return placed;
  }
  async seen(userId: number, id: string): Promise<void> {
    if (this.conversation(userId, id).unread === 0) return;
    await mutateOwnerState(this.owner, {
      kind: 'chat.seen',
      payload: { userId, id },
      prepare: (c) => {
        this.conversation(userId, id, c.draft);
        stageUpdate(c, 'chatConversations', id, { unread: 0 });
        return null;
      },
    });
  }

  // --- runs

  runs(snapshot = this.snapshot): readonly ChatRun[] {
    return snapshot.table('chatRuns').all();
  }
  ownRun(userId: number, id: string): ChatRun | undefined {
    const run = this.snapshot.table('chatRuns').get(id);
    return run?.userId === userId ? run : undefined;
  }
  async claim(id: string): Promise<boolean> {
    let claimed = false;
    await mutateOwnerState(this.owner, {
      kind: 'chat.claim',
      payload: { id },
      prepare: (c) => {
        claimed = c.draft.table('chatRuns').get(id)?.status === 'queued';
        if (claimed) stageUpdate(c, 'chatRuns', id, { status: 'running' });
        return null;
      },
    });
    return claimed;
  }
  /** A research whose process is gone goes on from its last checkpoint, up to three times. */
  async resume(run: ChatRun): Promise<boolean> {
    const message = (await this.load([run.id])).get(run.id), research = message?.body.research;
    if (run.mode !== 'research' || !research || research.restarts >= 3) return false;
    research.restarts++;
    let resumed = false;
    await mutateOwnerState(this.owner, {
      kind: 'chat.resume',
      payload: { id: run.id },
      prepare: (c) => {
        if (!c.draft.table('chatRuns').has(run.id)) return null;
        stageUpdate(c, 'chatRuns', run.id, { status: 'queued' });
        c.write((tx) => tx.update(chatMessages).set({ bodyEnc: this.seal(message!.body) }).where(eq(chatMessages.id, run.id)));
        resumed = true;
        return null;
      },
    });
    return resumed;
  }
  /** A card the user set off themselves stands under the newest finished answer. */
  async cardUnder(userId: number, conversationId: string, draft: ActionDraft, id: string): Promise<void> {
    this.conversation(userId, conversationId);
    const [run] = this.snapshot.table('chatRuns').by('conversationId', conversationId);
    const answer = branchOf(await this.nodes(conversationId), this.headOf(conversationId)).findLast((node) => node.role === 'assistant' && node.id !== run?.id);
    if (!answer) throw new ConflictError('Wait until the answer is complete', 'chat_run_active');
    await this.actions.add({ id: answer.id, conversationId, userId }, draft, id, async (tx, action) => {
      const [row] = await tx.select({ bodyEnc: chatMessages.bodyEnc }).from(chatMessages).where(eq(chatMessages.id, answer.id));
      const body = this.open<MessageBody>(row!.bodyEnc);
      await tx.update(chatMessages).set({ bodyEnc: this.seal({ ...body, parts: [...body.parts, { type: 'action', action }] }) }).where(eq(chatMessages.id, answer.id));
    });
  }
  /** What is written so far, so a crash loses seconds and not the answer. */
  async checkpoint(run: ChatRun, body: MessageBody): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.checkpoint',
      payload: { id: run.id },
      prepare: (c) => {
        if (!c.draft.table('chatRuns').has(run.id)) return null;
        c.write((tx) => tx.update(chatMessages).set({ bodyEnc: this.seal(body), updatedAt: nowIso() }).where(eq(chatMessages.id, run.id)));
        return null;
      },
    });
  }
  /** False when the conversation went away while the answer was written. */
  async finish(run: ChatRun, result: { status: MessageStatus; body?: MessageBody; nativeSession?: string | null; accountId?: number | null }): Promise<boolean> {
    let stored = false;
    await mutateOwnerState(this.owner, {
      kind: 'chat.finish',
      payload: { id: run.id, status: result.status },
      prepare: (c) => {
        stored = stageDelete(c, 'chatRuns', run.id);
        if (!stored) return null;
        const now = nowIso();
        c.write((tx) => tx.update(chatMessages).set({
          status: result.status, nativeSession: result.nativeSession ?? null, updatedAt: now,
          ...(result.body ? { bodyEnc: this.seal(result.body) } : {}),
        }).where(eq(chatMessages.id, run.id)));
        if (c.draft.table('chatConversations').has(run.conversationId))
          stageUpdate(c, 'chatConversations', run.conversationId, {
            updatedAt: now, ...(result.accountId ? { lastAccountId: result.accountId } : {}),
          });
        return null;
      },
    });
    return stored;
  }
  /** The branch an answer belongs to, the answer itself last, and the account that answered before. */
  async turn(run: ChatRun) {
    const conversation = this.snapshot.table('chatConversations').get(run.conversationId);
    return { messages: await this.branch(run.conversationId, run.id), accountId: conversation?.lastAccountId ?? null };
  }

  // --- files (bytes: files.ts)

  /** Without a conversation it waits to be sent; one that an answer made belongs to its conversation at once. */
  async addFile(userId: number, file: FileRef, conversationId: string | null = null, limit = Infinity, projectId: string | null = null): Promise<void> {
    const row: typeof chatFiles.$inferSelect = {
      id: file.id, userId, conversationId, projectId, nameEnc: this.seal(file.name), mediaType: file.media_type,
      sizeBytes: file.size_bytes, createdAt: nowIso(),
    };
    await mutateOwnerState(this.owner, {
      kind: 'chat.file',
      payload: { userId, id: file.id },
      prepare: (c) => {
        if (conversationId) {
          this.conversation(userId, conversationId, c.draft);
          const held = c.draft.table('chatFiles').by('conversationId', conversationId).reduce((sum, other) => sum + other.sizeBytes, 0);
          if (held + file.size_bytes > limit) throw new ConflictError('The files of this conversation are too large together', 'chat_files_full');
        }
        if (projectId) {
          this.assertProject(userId, projectId, c.draft);
          const held = c.draft.table('chatFiles').by('userId', userId).reduce((sum, other) => sum + (other.projectId === projectId ? other.sizeBytes : 0), 0);
          if (held + file.size_bytes > limit) throw new ConflictError('The files of this project are too large together', 'chat_files_full');
        }
        c.draft.upsert('chatFiles', row);
        c.write((tx) => tx.insert(chatFiles).values(row));
        return null;
      },
    });
  }
  async files(userId: number, ids: readonly string[]): Promise<FileRef[]> {
    const wanted = [...new Set(ids)];
    if (!wanted.length) return [];
    const rows = await this.db.select().from(chatFiles).where(and(eq(chatFiles.userId, userId), inArray(chatFiles.id, wanted)));
    if (rows.length !== wanted.length) throw new NotFoundError('File not found');
    const found = new Map(rows.map((row) => [row.id, row]));
    return wanted.map((id) => {
      return this.fileRef(found.get(id)!);
    });
  }
  private fileRef(row: typeof chatFiles.$inferSelect): FileRef {
    const name = this.open<string>(row.nameEnc);
    return { id: row.id, name, media_type: row.mediaType, size_bytes: row.sizeBytes, kind: kindOf(name, row.mediaType) };
  }
  async projectFiles(userId: number, projectId: string): Promise<ProjectFile[]> {
    this.assertProject(userId, projectId);
    const rows = await this.db.select().from(chatFiles).where(and(eq(chatFiles.userId, userId), eq(chatFiles.projectId, projectId)));
    return rows.sort(byAge).map((row) => ({ ...this.fileRef(row), updated_at: row.createdAt, host: null }));
  }
  async dropProjectFile(userId: number, projectId: string, id: string): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.project.file.drop',
      payload: { userId, id },
      prepare: (c) => {
        const row = c.draft.table('chatFiles').get(id);
        if (row?.userId !== userId || row.projectId !== projectId) throw new NotFoundError('File not found');
        stageDelete(c, 'chatFiles', id);
        return null;
      },
    });
  }
  /** Every file of a conversation, oldest first. */
  async conversationFiles(userId: number, id: string): Promise<FileRef[]> {
    this.conversation(userId, id);
    const rows = await this.db.select().from(chatFiles).where(eq(chatFiles.conversationId, id));
    return rows.sort(byAge).map((row) => this.fileRef(row));
  }
  /** Removes files nobody sent. Without a user: those left behind for a day. */
  async dropUnsent(userId: number | null, id?: string): Promise<string[]> {
    const before = new Date(Date.now() - UNSENT_FILE_MS).toISOString();
    const gone: string[] = [];
    await mutateOwnerState(this.owner, {
      kind: 'chat.file.drop',
      payload: { userId, id: id ?? null },
      prepare: (c) => {
        for (const row of [...c.draft.table('chatFiles').all()]) {
          if (row.conversationId !== null || row.projectId !== null || (userId === null ? row.createdAt > before : row.userId !== userId || row.id !== id)) continue;
          gone.push(row.id);
          stageDelete(c, 'chatFiles', row.id);
        }
        return null;
      },
    });
    return gone;
  }
  knownFiles(): Set<string> {
    return new Set(this.snapshot.table('chatFiles').all().map((row) => row.id));
  }
  unsentFileDeadline(snapshot = this.snapshot): number | null {
    const waiting = snapshot.table('chatFiles').all().filter((row) => row.conversationId === null && row.projectId === null).map((row) => Date.parse(row.createdAt));
    return waiting.length ? Math.min(...waiting) + UNSENT_FILE_MS : null;
  }

  // --- notes for later conversations (written by recaps.ts)

  /** Whether a conversation leaves a note at all: the user's switches, its own, and that it stays. */
  private noted(row: Pick<typeof chatConversations.$inferSelect, 'userId' | 'temporaryUntil' | 'memoryOff'>, snapshot: Pick<OwnerStateSnapshot, 'table'>): boolean {
    const settings = snapshot.table('chatUserSettings').get(row.userId);
    return !row.temporaryUntil && !row.memoryOff && settings?.memoryEnabled !== 0 && settings?.recapsEnabled !== 0;
  }
  /** Conversations with something new since their last note, and when each has rested long enough. */
  toRecap(snapshot = this.snapshot, now = Date.now()): Array<{ id: string; head: string; at: number }> {
    const runs = snapshot.table('chatRuns');
    return snapshot.table('chatConversations').all().flatMap((row) => {
      if (!row.headMessageId || row.headMessageId === row.recapUntil || !this.noted(row, snapshot)) return [];
      const at = Date.parse(row.updatedAt);
      if (at < now - RECAP_KEEP_MS || runs.by('conversationId', row.id).length || !this.allowed(row.userId, snapshot)) return [];
      return [{ id: row.id, head: row.headMessageId, at: at + RECAP_REST_MS }];
    });
  }
  async recap(conversationId: string): Promise<Recap | null> {
    const [row] = await this.db.select({ recap: chatConversations.recapEnc }).from(chatConversations).where(eq(chatConversations.id, conversationId)).limit(1);
    return row?.recap ? this.open<Recap>(row.recap) : null;
  }
  /** Notes what was said up to `head`. Nothing happens when the conversation moved on or the note is not wanted any more. */
  async saveRecap(conversationId: string, head: string, before: string | null, recap: Recap | null): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.recap',
      payload: { id: conversationId },
      prepare: (c) => {
        const row = c.draft.table('chatConversations').get(conversationId);
        if (row && row.headMessageId === head && row.recapUntil === before && this.noted(row, c.draft))
          stageUpdate(c, 'chatConversations', conversationId, { recapEnc: recap && this.seal(recap), recapUntil: head });
        return null;
      },
    });
  }
  /** Conversations with a note, the one used last first. */
  private recapped(userId: number, wanted: (row: ReturnType<ChatStore['conversation']>) => boolean) {
    return this.snapshot.table('chatConversations').by('userId', userId).filter((row) => row.recapUntil !== null && !row.memoryOff && !row.temporaryUntil && wanted(row)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  private async openRecaps(ids: readonly string[]): Promise<Map<string, Recap>> {
    if (!ids.length) return new Map();
    const rows = await this.db.select({ id: chatConversations.id, recap: chatConversations.recapEnc }).from(chatConversations).where(and(inArray(chatConversations.id, [...ids]), isNotNull(chatConversations.recapEnc)));
    return new Map(rows.map((row) => [row.id, this.open<Recap>(row.recap!)]));
  }
  /**
   * What this conversation may know of the others, the newest note first. What was said in a project stays there. A
   * note first written after this conversation began waits for the next day: the instructions change with the day
   * anyway, and in between the provider's prompt cache holds.
   */
  async recapsFor(userId: number, conversationId: string, dayOf: (iso: string) => string): Promise<Recap[]> {
    const { projectId, createdAt } = this.conversation(userId, conversationId), today = dayOf(nowIso());
    const rows = this.recapped(userId, (row) => row.id !== conversationId && (row.projectId === null || row.projectId === projectId)).slice(0, MAX_RECAPS);
    return [...(await this.openRecaps(rows.map((row) => row.id))).values()]
      .filter((recap) => recap.since <= createdAt || dayOf(recap.since) < today)
      .sort((a, b) => b.at.localeCompare(a.at) || b.since.localeCompare(a.since));
  }
  /** For the user to look through. */
  async listRecaps(userId: number, cursor: number): Promise<{ recaps: RecapView[]; next_cursor: number | null }> {
    const rows = this.recapped(userId, () => true), recaps: RecapView[] = [];
    // A conversation without anything worth a note was looked at too, so a page is filled from as many as it takes.
    let at = cursor;
    while (at < rows.length && recaps.length < PAGE) {
      const part = rows.slice(at, at + PAGE - recaps.length), ids = part.map((row) => row.id), [notes, titles] = [await this.openRecaps(ids), await this.titles(ids)];
      for (const row of part) {
        const note = notes.get(row.id);
        if (note) recaps.push({ conversation_id: row.id, title: titles.get(row.id) ?? '', project_id: row.projectId, gist: note.gist, points: note.points, updated_at: note.at });
      }
      at += part.length;
    }
    return { recaps, next_cursor: at < rows.length ? at : null };
  }
  /** Removes the note. What is written in the conversation from now on may be noted again. */
  async dropRecap(userId: number, id: string): Promise<void> {
    this.conversation(userId, id);
    await mutateOwnerState(this.owner, {
      kind: 'chat.recap.drop',
      payload: { userId, id },
      prepare: (c) => {
        const { headMessageId } = this.conversation(userId, id, c.draft);
        stageUpdate(c, 'chatConversations', id, { recapEnc: null, recapUntil: headMessageId });
        return null;
      },
    });
  }

  // --- memory and settings

  /** Those that hold everywhere, or those of one project. */
  async memories(userId: number, projectId: string | null = null): Promise<Array<{ id: string; text: string; source: string; created_at: string }>> {
    const rows = await this.db.select().from(chatMemories).where(eq(chatMemories.userId, userId)).orderBy(asc(chatMemories.createdAt), asc(chatMemories.id));
    return rows.filter((row) => row.projectId === projectId).map((row) => ({ id: row.id, text: this.open<string>(row.textEnc), source: row.source, created_at: row.createdAt }));
  }
  /** Saves what is not known yet, all of it or nothing. Returns how many were new. */
  async remember(userId: number, facts: readonly string[], source: 'chat' | 'user', projectId: string | null = null): Promise<number> {
    const known = new Set((await this.memories(userId, projectId)).map((memory) => memory.text));
    const fresh = [...new Set(facts)].filter((text) => !known.has(text)), start = Date.now();
    if (!fresh.length) return 0;
    const rows = fresh.map((text, index): typeof chatMemories.$inferSelect => {
      const now = new Date(start + index).toISOString(); // The order they were given in.
      return { id: randomUUID(), userId, textEnc: this.seal(text), source, createdAt: now, updatedAt: now, projectId };
    });
    await mutateOwnerState(this.owner, {
      kind: 'chat.memory.add',
      payload: { userId, ids: rows.map((row) => row.id) },
      prepare: (c) => {
        const free = MAX_MEMORIES - c.draft.table('chatMemories').by('userId', userId).filter((row) => row.projectId === projectId).length;
        if (rows.length > free) throw new ConflictError(`The memory holds ${MAX_MEMORIES} entries and has room for ${Math.max(0, free)} more`, 'chat_memory_full');
        for (const row of rows) c.draft.upsert('chatMemories', row);
        c.write((tx) => tx.insert(chatMemories).values(rows));
        return null;
      },
    });
    return rows.length;
  }
  async rewriteMemory(userId: number, id: string, text: string): Promise<void> {
    await this.memoryChange(userId, id, (c) => stageUpdate(c, 'chatMemories', id, { textEnc: this.seal(text), updatedAt: nowIso() }));
  }
  async forget(userId: number, id: string): Promise<void> {
    await this.memoryChange(userId, id, (c) => stageDelete(c, 'chatMemories', id));
  }
  private async memoryChange(userId: number, id: string, stage: (c: OwnerMutationContext) => unknown): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.memory.change',
      payload: { userId, id },
      prepare: (c) => {
        if (c.draft.table('chatMemories').get(id)?.userId !== userId) throw new NotFoundError('Memory not found');
        stage(c);
        return null;
      },
    });
  }
  async settings(userId: number): Promise<ChatSettings> {
    const [row] = await this.db.select().from(chatUserSettings).where(eq(chatUserSettings.userId, userId)).limit(1);
    if (!row) return settingsSchema.parse({});
    return { instructions: this.open<string>(row.instructionsEnc), memory_enabled: row.memoryEnabled === 1, recaps_enabled: row.recapsEnabled === 1, selection: row.selection, time_zone: row.timeZone };
  }
  async saveSettings(userId: number, settings: ChatSettings): Promise<void> {
    const row: typeof chatUserSettings.$inferSelect = {
      userId, instructionsEnc: this.seal(settings.instructions), memoryEnabled: settings.memory_enabled ? 1 : 0,
      selection: settings.selection, timeZone: settings.time_zone, recapsEnabled: settings.recaps_enabled ? 1 : 0, updatedAt: nowIso(),
    };
    await mutateOwnerState(this.owner, {
      kind: 'chat.settings',
      payload: { userId },
      prepare: (c) => {
        c.draft.upsert('chatUserSettings', row);
        c.write((tx) => tx.insert(chatUserSettings).values(row).onDuplicateKeyUpdate({ set: row }));
        return null;
      },
    });
  }
}

const importKey = (source: string, key: string) => sha256Hex(`${source}:${key}`);
const runActive = () => new ConflictError('An answer is still being written', 'chat_run_active');
const runView = (run: Pick<ChatRun, 'id' | 'createdAt'>): RunView => ({ id: run.id, message_id: run.id, status: 'running', started_at: run.createdAt });
