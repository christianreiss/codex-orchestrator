/**
 * Iris Chat: writes the answers. A request only queues one; the owner worker
 * picks it up, so an answer outlives the request, the tab and the login that
 * asked for it. It ends with its user's access or the module.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { RouteContext } from '../../routes/index.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { createOwnerWorker, type OwnerWorkObligation, type OwnerWorkResult } from '../../ops/owner-worker.js';
import { ApiError, ConflictError, ForbiddenError } from '../../http/errors.js';
import { PRODUCT_NAME } from '../../util/product.js';
import { wsPublisher } from '../../ws/publisher.js';
import { AdminEventsService } from '../admin-events.js';
import {
  MAX_RUNS,
  TURN_SECONDS,
  textOf,
  type Action,
  type ChatSelection,
  type FileRef,
  type MessageBody,
  type MessageStatus,
  type TurnError,
} from './contracts.js';
import { ChatAgents, RENEW_MS } from './agents.js';
import type { StoredAction } from './actions.js';
import { ChatEngines } from './engines.js';
import { ChatFileBytes, turnBudget } from './files.js';
import { ChatKnowledge } from './knowledge.js';
import { LiveRuns, type LiveRun } from './live.js';
import { cleanTitle, historyText, newText, systemPrompt, TITLE_SYSTEM, titlePrompt } from './prompt.js';
import { ChatRunner, type TurnRequest } from './runner.js';
import { ChatStore, type ChatRun, type StoredMessage } from './store.js';
import { ChatTools, linkKey, linksIn, type ToolSession } from './tools.js';

const CHECKPOINT_MS = 10_000;
const TITLE_MS = 30_000;
/** Accounts tried before the first word. */
const MAX_ACCOUNTS = 4;
/** What another account may still answer. */
const NEXT_ACCOUNT = new Set(['usage_limit', 'auth_rejected']);
const MESSAGES: Record<string, string> = {
  usage_limit: 'The usage limit of the account is reached.',
  auth_rejected: 'The provider rejected the account sign-in.',
  model_unavailable: 'This model is not available on the account.',
  timeout: 'The answer took too long.',
  output_limit: 'The answer became too long.',
  busy: 'Too many answers are being written right now. Try again in a moment.',
  no_account: 'No provider account is available right now.',
};

interface Turn {
  error: TurnError | null;
  nativeSession: string | null;
}

export class ChatService {
  readonly store: ChatStore;
  readonly runner: ChatRunner;
  readonly engines: ChatEngines;
  readonly bytes: ChatFileBytes;
  readonly agents: ChatAgents;
  readonly knowledge: ChatKnowledge;
  readonly tools: ChatTools;
  readonly live = new LiveRuns();
  private readonly active = new Map<string, { run: ChatRun; controller: AbortController; done: Promise<void> }>();
  /** When each user's address was last renewed. */
  private readonly held = new Map<number, number>();
  /** Decisions this process is carrying out. */
  private readonly performing = new Map<string, Promise<void>>();
  private worker: ReturnType<typeof createOwnerWorker> | undefined;
  private unsubscribe: (() => void) | undefined;
  private closing = false;

  constructor(
    private readonly ctx: RouteContext,
    private readonly log: Pick<FastifyBaseLogger, 'warn' | 'error'>,
    request: typeof fetch = fetch,
  ) {
    this.store = new ChatStore(ctx.db, ctx.keyring);
    this.runner = new ChatRunner(ctx.env, request);
    this.engines = new ChatEngines(ctx, this.runner);
    this.bytes = new ChatFileBytes(ctx.env.DATA_ROOT);
    this.agents = new ChatAgents(ctx, this.store);
    this.knowledge = new ChatKnowledge(ctx);
    this.tools = new ChatTools(this.store, this.runner, this.agents, this.knowledge);
  }

  // --- lifecycle

  start(): void {
    this.worker = createOwnerWorker(this.store.owner, {
      name: 'chat',
      tables: ['chatRuns', 'chatFiles', 'chatArrivals', 'chatThreads', 'chatPeers', 'chatActions', 'agentBusMessages', 'hostDaemonOperations', 'adminUsers', 'versions'],
      select: (snapshot) => {
        const runs = this.store.runs(snapshot);
        const due = runs.some((run) => run.status === 'queued') || runs.some((run) => !this.active.has(run.id));
        const files = this.store.unsentFileDeadline(snapshot);
        return [
          ...(due ? [{ key: 'runs', dueAt: 0, revision: JSON.stringify([this.store.enabled(snapshot), runs.map((run) => [run.id, run.status])]) }] : []),
          ...(files === null ? [] : [{ key: 'files', dueAt: files, revision: String(files) }]),
          ...this.agentWork(snapshot),
        ];
      },
      run: async ({ key }) => {
        const [kind, id = ''] = key.split(':');
        if (kind === 'files') await this.bytes.remove(await this.store.dropUnsent(null));
        else if (kind === 'runs') await this.admit();
        else return this.agentTurn(kind!, id);
        return { observed: true };
      },
      error: (error) => this.log.error({ err: error }, 'chat worker failed'),
    });
    // A revoked user or a switched-off module ends the answer, not only the next request.
    this.unsubscribe = this.store.owner.state.subscribe(() => {
      for (const { run, controller } of this.active.values()) if (!this.store.allowed(run.userId)) controller.abort();
    });
    void this.bytes.sweep(this.store.knownFiles()).catch((error) => this.log.warn({ err: error }, 'chat file sweep failed'));
  }
  /** Ends every answer as interrupted; what was written is stored first. */
  async close(): Promise<void> {
    this.closing = true;
    this.unsubscribe?.();
    await this.worker?.close();
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.all([...this.active.values()].map((entry) => entry.done));
  }
  /** Also before the answer began: a stopped one never starts. */
  async stop(run: ChatRun): Promise<void> {
    const entry = this.active.get(run.id);
    if (entry) entry.controller.abort();
    else await this.settle(run, this.live.open(run.id), 'stopped');
  }
  /** Waits for the answers of a conversation that is about to go. */
  async stopConversation(conversationId: string): Promise<void> {
    const entries = [...this.active.values()].filter((entry) => entry.run.conversationId === conversationId);
    for (const { controller } of entries) controller.abort();
    await Promise.race([Promise.all(entries.map((entry) => entry.done)), sleep(8000, undefined, { ref: false })]);
  }

  // --- the agents

  private agentWork(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
    const now = (key: string, revision = key) => ({ key, dueAt: 0, revision });
    const work = this.store.actions.running().filter((card) => !this.performing.has(card.id)).map((card) => now(`card:${card.id}`));
    if (this.store.enabled(snapshot)) {
      work.push(...this.store.due(snapshot).map((place) => now(`place:${place.conversationId}`, place.revision)));
      work.push(...this.agents.ended(snapshot).map((thread) => now(`ended:${thread}`)));
    }
    for (const { userId, clientId, addressId } of this.store.threads.peers(snapshot)) {
      const at = this.held.get(userId);
      if (!snapshot.table('adminUsers').has(userId)) work.push(now(`retire:${userId}`, clientId));
      else if (!this.store.allowed(userId, snapshot) || !this.agents.enabled(snapshot)) {
        if (at !== undefined) work.push(now(`release:${userId}`, String(at)));
      } else {
        work.push({ key: `hold:${userId}`, dueAt: at === undefined ? 0 : at + RENEW_MS, revision: String(at) });
        const mail = addressId && this.agents.mail(addressId, snapshot);
        if (mail) work.push(now(`mail:${userId}`, mail));
      }
    }
    return work;
  }
  private async agentTurn(kind: string, id: string): Promise<OwnerWorkResult> {
    const { threads, actions } = this.store, userId = Number(id);
    if (kind === 'place') {
      const placed = await this.store.place(id);
      if (placed) this.changed({ conversationId: id, userId: placed.userId });
    } else if (kind === 'ended') await this.agents.finished(id);
    else if (kind === 'card') {
      const card = actions.running().find((row) => row.id === id);
      if (card) await this.perform(await actions.get(card.userId, id), true);
    } else {
      const peer = threads.peer(userId);
      if (!peer) return { observed: true };
      if (kind === 'mail') {
        const open = await this.agents.receive(userId);
        // What could not be fetched yet is tried again; everything else changed its state.
        return this.agents.mail(peer.addressId ?? '') ? { retryAfterMs: open ? 5000 : 60_000 } : { observed: true };
      }
      if (kind === 'hold') {
        await this.agents.hold(userId);
        this.held.set(userId, Date.now());
        return { observed: true };
      }
      if (kind === 'retire') await this.agents.retire(userId, peer.clientId);
      else this.agents.release(peer.clientId);
      this.held.delete(userId);
    }
    return { observed: true };
  }

  /** The user's click. Only the first decision counts, and an approval runs once. */
  async decide(userId: number, id: string, approve: boolean): Promise<Action> {
    const { actions } = this.store, { kind } = (await actions.get(userId, id)).action;
    if (approve && !this.tools.permitted(userId, kind)) throw new ForbiddenError('You may not do this');
    // A second click waits for the first and sees what became of it.
    let deciding = this.performing.get(id);
    if (!deciding) {
      deciding = this.decideOnce(userId, id, approve).finally(() => this.performing.delete(id));
      this.performing.set(id, deciding);
    }
    await deciding;
    return (await actions.get(userId, id)).action;
  }
  private async decideOnce(userId: number, id: string, approve: boolean): Promise<void> {
    const { actions } = this.store, { mine, decided, ...card } = await actions.decide(userId, id, approve);
    if (!decided) return;
    this.showCard(card);
    await new AdminEventsService(this.ctx.db).record({ type: 'chat.action', payload: { user_id: userId, action_id: id, kind: card.action.kind, approved: mine } });
    if (mine) {
      await this.perform(card);
      this.showCard(await actions.get(userId, id));
    }
    this.changed(card);
  }
  private showCard({ messageId, action }: StoredAction): void {
    this.live.get(messageId)?.put({ type: 'action', action });
  }
  /** Carries out an approved card. `again`: the process that began it is gone. */
  private async perform(card: StoredAction, again = false): Promise<void> {
    const { action: { id, kind, text }, userId, conversationId } = card;
    const args = card.args as { to: string; hostId: number; engine: string; directory: string | null; title: string; slug: string; facts: string[] };
    let state: 'done' | 'failed' = 'done', result: string;
    try {
      switch (kind) {
        case 'request_work': {
          const agent = this.agents.find(args.to);
          await this.agents.request(userId, conversationId, agent, text, id);
          result = `Sent to ${agent.name}. The result appears here by itself.`;
          break;
        }
        case 'start_agent':
          await this.agents.start(userId, conversationId, { hostId: args.hostId, engine: args.engine, directory: args.directory, title: args.title, task: text }, id);
          result = 'Started. The result appears here by itself.';
          break;
        case 'save_knowledge':
          // The one effect that is not safe to repeat.
          if (again) throw new ConflictError(`${PRODUCT_NAME} restarted while saving. Look at the document before you try again.`);
          await this.knowledge.append(args.slug, args.title, text);
          result = `Saved in ${args.slug}.`;
          break;
        case 'remember':
          await this.store.remember(userId, args.facts, 'chat');
          result = 'Saved to your memory.';
      }
    } catch (error) {
      state = 'failed';
      result = error instanceof ApiError ? error.message : 'It could not be done.';
      this.log.warn({ err: error, action: id }, 'chat card failed');
    }
    await this.store.actions.settle(id, state, result);
    if (again) this.changed({ conversationId, userId });
  }

  private async admit(): Promise<void> {
    for (const run of this.store.runs()) {
      if (this.active.has(run.id)) continue;
      if (run.status !== 'queued') {
        // Written by an API process that is gone; its last checkpoint is the answer.
        await this.settle(run, this.live.open(run.id), 'interrupted');
      } else if (!this.store.allowed(run.userId)) {
        await this.settle(run, this.live.open(run.id), 'stopped');
      } else if (this.active.size < MAX_RUNS && (await this.store.claim(run.id))) {
        const controller = new AbortController();
        const done = this.write(run, controller.signal)
          .catch((error) => this.log.error({ err: error, run: run.id }, 'chat answer could not be stored'))
          .finally(() => {
            this.active.delete(run.id);
            this.worker?.wake();
          });
        this.active.set(run.id, { run, controller, done });
      }
    }
  }

  // --- one answer

  private async write(run: ChatRun, stopped: AbortSignal): Promise<void> {
    const live = this.live.open(run.id);
    const signal = AbortSignal.any([stopped, AbortSignal.timeout((TURN_SECONDS + 30) * 1000)]);
    let session: ToolSession | undefined;
    const body = (error: TurnError | null = null): MessageBody => ({
      parts: live.parts, files: [], usage: live.usage, error, ...(session?.sawWeb ? { links: [...session.links].slice(0, 2000) } : {}),
    });
    let saved = 0;
    const checkpoint = setInterval(() => {
      const size = live.parts.length + textOf(live.parts).length;
      if (size === saved) return;
      saved = size;
      void this.store.checkpoint(run, body()).catch((error) => this.log.warn({ err: error, run: run.id }, 'chat checkpoint failed'));
    }, CHECKPOINT_MS);
    checkpoint.unref();
    let turn: Turn, accountId: number | null = null, messages: StoredMessage[] = [];
    try {
      const loaded = await this.store.turn(run);
      messages = loaded.messages;
      session = this.toolSession(run, messages, live, signal);
      ({ turn, accountId } = await this.answer(run, messages, loaded.accountId, session, live, signal));
    } catch (error) {
      if (!signal.aborted) this.log.warn({ err: error, run: run.id }, 'chat turn failed');
      turn = { error: turnError(error), nativeSession: null };
    } finally {
      clearInterval(checkpoint);
    }
    for (const part of live.parts) if (part.type === 'tool' && part.state === 'running') live.put({ ...part, state: 'failed' });
    if (stopped.aborted) await this.settle(run, live, this.closing ? 'interrupted' : 'stopped', { body: body(), accountId });
    else if (turn.error) await this.settle(run, live, 'failed', { body: body(turn.error), accountId });
    else {
      await this.settle(run, live, 'complete', { body: body(), accountId, nativeSession: turn.nativeSession });
      const selection = selectionOf(messages.at(-1)), question = messages.findLast((message) => message.role === 'user');
      const first = messages.filter((message) => message.role === 'assistant').length === 1;
      if (first && selection && question) void this.name(run, selection, textOf(question.body.parts), textOf(live.parts), accountId);
    }
  }
  private async settle(
    run: ChatRun,
    live: LiveRun,
    status: MessageStatus,
    result: { body?: MessageBody; accountId?: number | null; nativeSession?: string | null } = {},
  ): Promise<void> {
    if (await this.store.finish(run, { status, ...result })) live.finish(await this.store.message(run.userId, run.id));
    this.live.retire(run.id);
    this.changed(run);
  }
  private changed(run: Pick<ChatRun, 'conversationId' | 'userId'>): void {
    wsPublisher.publish('chat.changed', { conversation_id: run.conversationId, user_id: run.userId });
  }

  private toolSession(run: ChatRun, messages: readonly StoredMessage[], live: LiveRun, signal: AbortSignal): ToolSession {
    const links = new Set<string>();
    let foreign = false;
    for (const { role, body } of messages) {
      if (role !== 'assistant') for (const link of linksIn(textOf(body.parts), { domains: role === 'user' })) links.add(link);
      for (const link of body.links ?? []) links.add(link);
      for (const part of body.parts)
        if (part.type === 'search') for (const hit of part.results) links.add(linkKey(hit.url) ?? '');
      if (role === 'agent' || body.links || body.parts.some((part) => part.type === 'search')) foreign = true;
    }
    links.delete('');
    return {
      answer: { id: run.id, conversationId: run.conversationId, userId: run.userId }, memory: true, signal, links, sawWeb: false, foreign, asked: 0, cards: 0,
      show: (action) => live.put({ type: 'action', action }),
    };
  }

  private async answer(run: ChatRun, messages: readonly StoredMessage[], lastAccount: number | null, session: ToolSession, live: LiveRun, signal: AbortSignal) {
    const answer = messages.at(-1), selection = selectionOf(answer), before = messages.slice(0, -1);
    // Everything since the last answer is new: a question, what agents wrote, or both.
    const from = before.findLastIndex((message) => message.role === 'assistant') + 1, fresh = before.slice(from), earlier = before.slice(0, from);
    if (!answer || !fresh.length || !selection) throw new Error('The question of this answer is gone');
    const [settings, user] = [await this.store.settings(run.userId), this.store.owner.state.snapshot().table('adminUsers').get(run.userId)];
    session.memory = settings.memory_enabled;
    const tools = this.tools.names(session), previous = earlier.at(-1);
    const cards = await this.store.actions.of(run.conversationId);
    const system = systemPrompt({
      day: new Date().toISOString().slice(0, 10), userName: user?.name || user?.username || 'the user', instructions: settings.instructions,
      memories: settings.memory_enabled ? await this.store.memories(run.userId) : null, webSearch: run.webSearch === 1, tools,
    });
    const own = await this.bytes.forTurn(fresh.flatMap((message) => message.body.files), turnBudget());
    const decided = previous ? [...cards.values()].filter((card) => card.decidedAt && card.decidedAt > previous.createdAt && before.some((message) => message.id === card.messageId)) : [];
    const request: Omit<TurnRequest, 'auth_json' | 'mcp' | 'resume' | 'history' | 'history_attachments'> = {
      ...selection, system, conversation: run.conversationId, attachments: own.attachments, web_search: run.webSearch === 1,
      prompt: [...own.texts, ...own.omitted.map((name) => `(The file ${name} is too large to attach.)`), newText(fresh, decided.map((card) => card.action))].filter(Boolean).join('\n\n'),
    };
    let resume = previous?.engine === selection.engine && previous.status === 'complete' ? previous.nativeSession : null;
    let history: Pick<TurnRequest, 'history' | 'history_attachments'> | undefined;
    const refused: number[] = [];
    for (;;) {
      signal.throwIfAborted();
      const lease = await this.engines.lease(selection, lastAccount, refused);
      const access = this.tools.open(session);
      let turn: Turn;
      try {
        if (!resume) history ??= await this.history(earlier, own.attachments, cards);
        turn = await this.follow(
          { ...request, auth_json: lease.auth, resume, ...(resume ? { history: '', history_attachments: [] } : history!), mcp: { url: this.ctx.env.CHAT_TOOLS_URL, token: access.token, tools: access.names } },
          session, live, signal,
        );
      } finally {
        access.close();
        await lease.release();
      }
      const accountId = lease.accountId;
      // A second attempt would ask the agents and prepare the cards again.
      if (!turn.error || live.wroteText || session.asked || session.cards) return { turn, accountId };
      if (resume && ['session_missing', 'invalid_input', 'provider_error'].includes(turn.error.code)) {
        // The transcript is a shortcut. Without it the turn starts from the history in Iris.
        resume = null;
        continue;
      }
      if (NEXT_ACCOUNT.has(turn.error.code) && accountId !== null && refused.length + 1 < MAX_ACCOUNTS) {
        refused.push(accountId);
        live.account(turn.error.code);
        continue;
      }
      return { turn, accountId };
    }
  }

  /** Runs one turn and mirrors it into the live answer. */
  private async follow(request: TurnRequest, session: ToolSession, live: LiveRun, signal: AbortSignal): Promise<Turn> {
    const tools = new Map<string, { name: string; label: string }>();
    for await (const event of this.runner.turn(request, signal)) {
      switch (event.type) {
        case 'text':
        case 'thinking':
          live.append(event.type, event.text);
          break;
        case 'search':
          session.sawWeb = session.foreign = true;
          for (const hit of event.results) {
            const key = linkKey(hit.url);
            if (key) session.links.add(key);
          }
          live.put({ type: 'search', id: event.id, query: event.query, results: event.results.slice(0, 20) });
          break;
        case 'tool_start': {
          const tool = { name: event.name, label: this.tools.label(event.name, event.input) };
          tools.set(event.id, tool);
          live.put({ type: 'tool', id: event.id, ...tool, state: 'running' });
          break;
        }
        case 'tool_end': {
          const tool = tools.get(event.id);
          if (tool) live.put({ type: 'tool', id: event.id, ...tool, state: event.ok ? 'ok' : 'failed' });
          break;
        }
        case 'usage': {
          const { type: _type, ...usage } = event;
          live.usage = usage;
          break;
        }
        case 'done':
          return { error: null, nativeSession: event.session };
        case 'error':
          return { error: { code: event.code, message: MESSAGES[event.code] ?? (event.message || 'The provider could not answer.') }, nativeSession: null };
      }
    }
    return { error: { code: 'provider_error', message: 'The answer broke off.' }, nativeSession: null };
  }

  /** The earlier turns as text with their files, newest files first in the budget. */
  private async history(earlier: readonly StoredMessage[], own: TurnRequest['attachments'], cards: ReadonlyMap<string, StoredAction>) {
    const budget = turnBudget();
    budget.files -= own.length;
    budget.bytes -= own.reduce((sum, file) => sum + (file.data.length * 3) / 4, 0);
    const texts = new Map<string, string>(), attachments: TurnRequest['attachments'] = [], seen = new Set<string>();
    for (const file of earlier.flatMap((message) => message.body.files).reverse() as FileRef[]) {
      if (seen.has(file.id)) continue;
      seen.add(file.id);
      const loaded = await this.bytes.forTurn([file], budget);
      attachments.unshift(...loaded.attachments);
      if (loaded.texts[0]) texts.set(file.id, loaded.texts[0]);
      if (loaded.omitted.length) texts.set(file.id, `(The file ${file.name} is no longer attached.)`);
    }
    return { history: historyText(earlier, texts, cards), history_attachments: attachments };
  }

  /** A short name from the smallest model. The first question stays the name when this fails. */
  private async name(run: ChatRun, selection: ChatSelection, question: string, answer: string, account: number | null): Promise<void> {
    // Its own throwaway conversation: the native session must not mix with the real one.
    const conversation = crypto.randomUUID();
    try {
      const model = await this.engines.smallest(selection.engine);
      if (!model || !question.trim()) return;
      const lease = await this.engines.lease({ engine: selection.engine, model, effort: null }, account, []);
      let text = '';
      try {
        for await (const event of this.runner.turn(
          {
            engine: selection.engine, model, effort: null, auth_json: lease.auth, system: TITLE_SYSTEM, conversation, resume: null, history: '',
            history_attachments: [], prompt: titlePrompt(question, answer), attachments: [], web_search: false, mcp: null,
          },
          AbortSignal.timeout(TITLE_MS),
        )) {
          if (event.type === 'text') text += event.text;
          if (event.type === 'error') return;
        }
      } finally {
        await lease.release();
      }
      const title = cleanTitle(text);
      if (title) {
        await this.store.rename(run.userId, run.conversationId, title);
        this.changed(run);
      }
    } catch (error) {
      this.log.warn({ err: error, run: run.id }, 'chat title failed');
    } finally {
      await this.runner.forget(conversation).catch(() => {});
    }
  }

  async remove(userId: number, id: string): Promise<void> {
    await this.store.head(userId, id);
    await this.stopConversation(id);
    await this.bytes.remove(await this.store.delete(userId, id));
    await this.runner.forget(id).catch(() => {}); // The runner drops unused sessions by itself.
    this.changed({ conversationId: id, userId });
  }
}

function selectionOf(message: StoredMessage | undefined): ChatSelection | null {
  return message?.engine && message.model ? { engine: message.engine as ChatSelection['engine'], model: message.model, effort: message.effort } : null;
}
/** Leasing refuses with an ApiError; everything else is a fault of ours and stays in the log. */
function turnError(error: unknown): TurnError {
  if (error instanceof DOMException && error.name === 'TimeoutError') return { code: 'timeout', message: MESSAGES.timeout! };
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === 'quota_exhausted' || code === 'quota_reserve') return { code: 'usage_limit', message: MESSAGES.usage_limit! };
  if (code === 'account_unavailable' || code === 'credential_expired' || code === 'grok_login_required' || code === 'kimi_login_required')
    return { code: 'no_account', message: MESSAGES.no_account! };
  if (code === 'runner_unreachable' || error instanceof TypeError) return { code: 'provider_error', message: 'The chat runner does not answer.' };
  return { code: 'provider_error', message: 'The answer could not be written.' };
}
