/**
 * Notes for later conversations (docs/chat.md, "Memory"). Once a conversation
 * has rested for an hour, a model writes down what the user told in it, and
 * every later conversation gets that with its instructions.
 *
 * Nobody but the user may write into other conversations this way. So as soon
 * as a page, a search, an agent or a tool had a say, the model that takes the
 * note sees only what the user wrote, and no answer.
 */
import type { FastifyBaseLogger } from 'fastify';
import { createOwnerWorker, type OwnerWorkResult } from '../../ops/owner-worker.js';
import { ApiError } from '../../http/errors.js';
import type { Recap } from './contracts.js';
import type { ChatEngines } from './engines.js';
import { parseRecap, RECAP_SYSTEM, recapPrompt, saidText } from './prompt.js';
import { SideTurnError, type SideTurns } from './side.js';
import { heardOthers, type ChatStore, type StoredMessage } from './store.js';

const TURN_MS = 180_000, WAIT_MS = 30 * 60_000;
/** A conversation no model can take a note of is left alone after this. */
const ATTEMPTS = 5;
/** Refusals that the next conversation would meet as well. */
const ACCOUNT = new Set(['usage_limit', 'credit_used_up', 'auth_rejected', 'busy']);
/** Tools that bring in nothing from outside the conversation. */
const OWN_TOOLS = new Set(['remember', 'forget', 'write_document', 'edit_document', 'read_document']);

/** Whether an answer may hold words that are neither the user's nor the model's own. */
export const onlyTheirs = (messages: readonly StoredMessage[]) =>
  !heardOthers(messages) && messages.every((message) => message.body.parts.every((part) => part.type !== 'code' && part.type !== 'research' && (part.type !== 'tool' || OWN_TOOLS.has(part.name))));

export class ChatRecaps {
  private worker: ReturnType<typeof createOwnerWorker> | undefined;
  private readonly closing = new AbortController();
  /** Until when no account can answer. */
  private paused = 0;
  private readonly failed = new Map<string, number>();

  constructor(
    private readonly store: ChatStore,
    private readonly engines: ChatEngines,
    private readonly side: SideTurns,
    private readonly log: Pick<FastifyBaseLogger, 'warn' | 'error'>,
    private readonly changed: (place: { conversationId: string; userId: number }) => void,
  ) {}

  /** A worker of its own, one conversation at a time: the chat's worker starts answers and must not wait for this. */
  start(): void {
    this.worker = createOwnerWorker(this.store.owner, {
      name: 'chat-recaps',
      tables: ['chatConversations', 'chatRuns', 'chatUserSettings', 'adminUsers', 'versions'],
      select: (snapshot, now) => this.store.toRecap(snapshot, now).map(({ id, head, at }) => ({ key: id, dueAt: Math.max(at, this.paused), revision: head })),
      run: ({ key, revision }) => this.take(key, revision),
      error: (error) => this.log.error({ err: error }, 'chat recap worker failed'),
    });
  }
  async close(): Promise<void> {
    this.closing.abort();
    await this.worker?.close();
  }

  private async take(id: string, head: string): Promise<OwnerWorkResult> {
    try {
      await this.write(id, head);
      this.failed.delete(id);
      return { observed: true };
    } catch (error) {
      if (this.closing.signal.aborted) return { observed: true };
      const code = error instanceof SideTurnError ? error.turn.code : null;
      if (error instanceof ApiError || (code && ACCOUNT.has(code))) {
        this.paused = Date.now() + WAIT_MS;
        return { retryAt: this.paused };
      }
      const times = (this.failed.get(id) ?? 0) + 1;
      this.log.warn({ err: error, conversation: id, times }, 'chat recap failed');
      if (times < ATTEMPTS) {
        this.failed.set(id, times);
        return { retryAfterMs: WAIT_MS };
      }
      this.failed.delete(id);
      return { observed: true };
    }
  }

  private async write(id: string, head: string): Promise<void> {
    const snapshot = this.store.owner.state.snapshot(), row = snapshot.table('chatConversations').get(id);
    if (!row || row.headMessageId !== head) return;
    const messages = await this.store.branch(id, head), at = messages.findIndex((message) => message.id === row.recapUntil);
    // On another branch than last time the note starts over, without what the user took back.
    const known = at >= 0 ? await this.store.recap(id) : null, fresh = messages.slice(at + 1);
    if (!fresh.some((message) => message.role === 'user')) return this.store.saveRecap(id, head, row.recapUntil, known);
    const project = row.projectId ? snapshot.table('chatProjects').get(row.projectId) : undefined;
    const both = onlyTheirs(messages) && !row.importKey && (project?.fleetProjectId ?? null) === null;
    const settings = await this.store.settings(row.userId);
    const selection = await this.engines.preferred(await this.engines.status(), row.selection ?? settings.selection);
    if (!selection) {
      this.paused = Date.now() + WAIT_MS;
      throw new SideTurnError({ code: 'busy', message: 'No model is available right now' });
    }
    const { text } = await this.side.run(
      { selection: await this.engines.worker(selection), system: RECAP_SYSTEM, prompt: recapPrompt(known, saidText(fresh, both)) },
      AbortSignal.any([this.closing.signal, AbortSignal.timeout(TURN_MS)]),
    );
    if (!text.trim()) throw new Error('The note is empty');
    const note = parseRecap(text), now = new Date().toISOString();
    const recap: Recap | null = note ? { ...note, since: known?.since ?? now, at: now } : known;
    await this.store.saveRecap(id, head, row.recapUntil, recap);
    if (note) this.changed({ conversationId: id, userId: row.userId });
  }
}
