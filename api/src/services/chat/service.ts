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
import { ApiError, ConflictError, ForbiddenError, ServiceUnavailableError } from '../../http/errors.js';
import { PRODUCT_NAME } from '../../util/product.js';
import { wsPublisher } from '../../ws/publisher.js';
import { AdminEventsService } from '../admin-events.js';
import { createGatewayUpstream } from '../gateway-upstream/index.js';
import {
  MAX_RUNS,
  TURN_SECONDS,
  filesOf,
  textOf,
  type Action,
  type AnswerPayer,
  type ChatSelection,
  type FileRef,
  type HandoverInput,
  type MessageBody,
  type MessageStatus,
  type Part,
  type TaskInput,
  type TurnError,
} from './contracts.js';
import { ChatAgents, RENEW_MS, type FoundAgent, type StartHost } from './agents.js';
import type { StoredAction } from './actions.js';
import { ChatFleetAdmin, INTERRUPTED } from './fleet-admin.js';
import { ChatDocuments } from './documents.js';
import { ChatCredit, Tried } from './credit.js';
import { ChatEngines } from './engines.js';
import { ChatFileBytes, turnBudget } from './files.js';
import { FleetProjects } from './fleet-store.js';
import { ChatKnowledge } from './knowledge.js';
import { LiveRuns, type LiveRun } from './live.js';
import { ProjectConnection } from './project-connection.js';
import { ChatProjects } from './projects.js';
import { cleanTitle, HISTORY_CHARS, historyText, newText, SPOKEN, SUMMARY_SYSTEM, summaryPrompt, moment, systemPrompt, TITLE_SYSTEM, titlePrompt } from './prompt.js';
import { ChatRecaps } from './recaps.js';
import { ChatResearch, RESEARCH_SECONDS, ResearchFailed, type ResearchState } from './research.js';
import { ChatRunner, type TurnRequest } from './runner.js';
import { ChatSandbox } from './sandbox.js';
import { ChatPhones } from './phones.js';
import { ChatPush, type NoticeEvent } from './push.js';
import { SideTurnError, SideTurns } from './side.js';
import { ChatStore, heardOthers, type ChatRun, type StoredMessage } from './store.js';
import { ChatTasks } from './tasks.js';
import { ChatTools, linkKey, linksIn, type ToolSession } from './tools.js';
import { startCard, workCard } from './handover.js';
import { ChatVoice } from './voice.js';
import { ChatWorkspace } from './workspace.js';

/** So long somebody who followed an answer to its end may take to say that they saw it. */
const SEEN_MS = 5_000;
const CHECKPOINT_MS = 10_000;
const TITLE_MS = 30_000;
const MESSAGES: Record<string, string> = {
  usage_limit: 'The usage limit of the account is reached.',
  credit_used_up: 'The API credit ran out. Retry to continue on the subscription.',
  auth_rejected: 'The provider rejected the account sign-in.',
  model_unavailable: 'This model is not available on the account.',
  timeout: 'The answer took too long.',
  output_limit: 'The answer became too long.',
  busy: 'Too many answers are being written right now. Try again in a moment.',
  no_account: 'No provider account is available right now.',
};

const NOTICES: Record<NoticeEvent, string> = { answer: 'Answer ready', research: 'Research finished', failed: 'Could not be finished', agent: 'An agent wrote' };

interface Turn {
  error: TurnError | null;
  nativeSession: string | null;
}

export class ChatService {
  readonly store: ChatStore;
  readonly runner: ChatRunner;
  readonly credit: ChatCredit;
  readonly engines: ChatEngines;
  readonly bytes: ChatFileBytes;
  readonly agents: ChatAgents;
  readonly knowledge: ChatKnowledge;
  readonly workspace: ChatWorkspace;
  readonly documents: ChatDocuments;
  readonly projects: ChatProjects;
  readonly connection: ProjectConnection;
  readonly tasks: ChatTasks;
  readonly push: ChatPush;
  private readonly phones: ChatPhones;
  readonly voice: ChatVoice;
  readonly tools: ChatTools;
  readonly admin: ChatFleetAdmin;
  private readonly side: SideTurns;
  private readonly researcher: ChatResearch;
  private readonly recaps: ChatRecaps;
  readonly live = new LiveRuns();
  private readonly active = new Map<string, { run: ChatRun; controller: AbortController; done: Promise<void> }>();
  /** When each user's address was last renewed. */
  private readonly held = new Map<number, number>();
  /** Answers that ended before somebody's eyes, as far as the server can tell: conversation → the wait for their word that it is so. */
  private readonly unconfirmed = new Map<string, ReturnType<typeof setTimeout>>();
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
    // Cooldowns of its own: what a key refused an app says little about the next answer here.
    this.credit = new ChatCredit(ctx.env, createGatewayUpstream(ctx, { log }), this.runner, () => this.store.owner.state.snapshot(), (snapshot) => this.store.enabled(snapshot));
    this.engines = new ChatEngines(ctx, this.runner, this.credit);
    const fleet = new FleetProjects(ctx.db, this.store.owner);
    this.bytes = new ChatFileBytes(ctx.env.DATA_ROOT, fleet);
    this.agents = new ChatAgents(ctx, this.store);
    this.knowledge = new ChatKnowledge(ctx);
    const sandbox = new ChatSandbox(ctx.env);
    this.voice = new ChatVoice(ctx.env, () => this.store.voiceEnabled());
    this.projects = new ChatProjects(ctx.db, ctx.keyring, this.store.owner, this.store, this.bytes, fleet);
    this.connection = new ProjectConnection(ctx.keyring, this.store.owner, this.bytes, this.projects);
    this.workspace = new ChatWorkspace(this.store, this.bytes, sandbox, this.voice, this.projects);
    this.documents = new ChatDocuments(ctx.db, ctx.keyring, this.store.owner, sandbox);
    this.tasks = new ChatTasks(ctx.db, ctx.keyring, this.store.owner, this.store, async (userId, wanted) => {
      const selection = wanted ?? (await this.engines.preferred(await this.engines.status(), (await this.store.settings(userId)).selection));
      if (!selection) throw new ServiceUnavailableError('No model is available right now', 'chat_unavailable');
      return this.engines.resolve(selection);
    });
    this.push = new ChatPush(ctx.db, ctx.keyring, this.store.owner, log, request);
    this.phones = new ChatPhones(ctx, log);
    this.admin = new ChatFleetAdmin(ctx, this.store);
    this.tools = new ChatTools(this.store, this.runner, this.agents, this.knowledge, this.workspace, this.documents, this.tasks, this.projects, this.admin);
    this.side = new SideTurns(ctx.env, this.engines, this.runner, this.tools);
    this.researcher = new ChatResearch(this.side);
    this.recaps = new ChatRecaps(this.store, this.engines, this.side, log, (place) => this.changed(place));
  }

  // --- lifecycle

  start(): void {
    this.worker = createOwnerWorker(this.store.owner, {
      name: 'chat',
      tables: ['chatRuns', 'chatConversations', 'chatTasks', 'chatFiles', 'chatArrivals', 'chatThreads', 'chatPeers', 'chatActions', 'agentBusMessages', 'hostDaemonOperations', 'adminUsers', 'versions'],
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
        const [kind, id = '', user] = key.split(':');
        if (kind === 'temporary') await this.remove(Number(user), id);
        else if (kind === 'task') return this.runTask(id);
        else if (kind === 'files') await this.bytes.remove(await this.store.dropUnsent(null));
        else if (kind === 'runs') await this.admit();
        else return this.agentTurn(kind!, id);
        return { observed: true };
      },
      error: (error) => this.log.error({ err: error }, 'chat worker failed'),
    });
    this.recaps.start();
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
    await Promise.all([this.worker?.close(), this.recaps.close()]);
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.all([...this.active.values()].map((entry) => entry.done));
    await this.credit.close();
    for (const timer of this.unconfirmed.values()) clearTimeout(timer);
    this.unconfirmed.clear();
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
    // Also one that has not begun yet, so that the next message finds the conversation free.
    for (const run of this.store.runs()) if (run.conversationId === conversationId) await this.stop(run);
    await Promise.race([Promise.all(entries.map((entry) => entry.done)), sleep(8000, undefined, { ref: false })]);
  }

  // --- the agents

  private agentWork(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
    const now = (key: string, revision = key) => ({ key, dueAt: 0, revision });
    const temporary = this.store.temporary(snapshot).map(({ id, userId, until }) => ({ key: `temporary:${id}:${userId}`, dueAt: until, revision: String(until) }));
    const work = this.store.actions.running().filter((card) => !this.performing.has(card.id)).map((card) => now(`card:${card.id}`));
    work.push(...temporary);
    if (this.store.enabled(snapshot)) {
      work.push(...this.tasks.due(snapshot).map(({ id, at }) => ({ key: `task:${id}`, dueAt: Date.parse(at), revision: at })));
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
  /** What stands in the way (an answer being written, no account) is waited for. */
  private async runTask(id: string): Promise<OwnerWorkResult> {
    try {
      const ran = await this.tasks.run(id);
      if (ran) this.changed(ran);
      return { observed: true };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      this.log.warn({ err: error, task: id }, 'chat task waits');
      return { retryAfterMs: error instanceof ConflictError ? 60_000 : 300_000 };
    }
  }
  private async agentTurn(kind: string, id: string): Promise<OwnerWorkResult> {
    const { threads, actions } = this.store, userId = Number(id);
    if (kind === 'place') {
      const placed = await this.store.place(id);
      if (placed) {
        this.changed({ conversationId: id, userId: placed.userId });
        // The answer to it tells the user; without one this does.
        if (!this.store.runs().some((run) => run.conversationId === id)) void this.tell(placed.userId, id, 'agent');
      }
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

  /** Who can take work: agents that are there, and hosts that can start one. */
  async takers(userId: number): Promise<{ agents: FoundAgent[]; hosts: StartHost[] }> {
    if (!this.tools.permitted(userId, 'request_work')) throw new ForbiddenError('You may not do this');
    const [agents, hosts] = await Promise.all([this.agents.list(userId, { offline: false }), this.agents.hosts()]);
    return { agents, hosts };
  }
  /** A document goes to an agent by the user's own click, so the card it leaves behind is already approved. */
  async handOver(userId: number, documentId: string, { id, version, task, to, start }: HandoverInput): Promise<Action> {
    if (!this.tools.permitted(userId, 'request_work')) throw new ForbiddenError('You may not do this');
    const document = await this.documents.get(userId, documentId, version), { conversationId } = this.store.owner.state.snapshot().table('chatDocuments').get(documentId)!;
    let card;
    if (to) card = workCard(this.agents.find(to), task, document);
    else {
      const host = (await this.agents.hosts()).find((entry) => entry.id === start!.host_id);
      if (!host) throw new ConflictError('No agent can be started on this host right now', 'chat_host_unavailable');
      card = startCard(host, { ...start!, task }, document);
    }
    await this.store.cardUnder(userId, conversationId, card, id);
    return this.decide(userId, id, true);
  }

  /** A document becomes a file of the conversation's project. The user's own click: only a name that is taken is asked about. */
  async keep(userId: number, documentId: string, { version, replaces }: { version?: number; replaces?: string }): Promise<{ name: string; project_id: string; project: string }> {
    const { name, bytes } = await this.documents.download(userId, documentId, version, 'source'), { conversationId } = this.store.owner.state.snapshot().table('chatDocuments').get(documentId)!;
    const project = this.store.projectOf(conversationId);
    if (!project) throw new ConflictError('This conversation belongs to no project', 'chat_no_project');
    await this.projects.store(userId, project).save(name, bytes, replaces);
    return { name, project_id: project, project: (await this.projects.get(userId, project)).name };
  }
  /** One of the user's files, or one of a fleet project that a project of theirs is connected to. */
  async file(userId: number, id: string): Promise<FileRef> {
    return this.projects.fleet.file(userId, id) ?? (await this.store.files(userId, [id]))[0]!;
  }

  /** The user's click, in the app with the device it came from. Only the first decision counts, and an approval runs once. */
  async decide(userId: number, id: string, approve: boolean, confirmText?: string, deviceId?: string): Promise<Action> {
    const { actions } = this.store, asked = await actions.get(userId, id), { kind } = asked.action;
    if (approve && !this.tools.permitted(userId, kind)) throw new ForbiddenError('You may not do this');
    if (approve && kind === 'admin_change') this.admin.assertDecidable(asked, confirmText);
    // A second click waits for the first and sees what became of it.
    let deciding = this.performing.get(id);
    if (!deciding) {
      deciding = this.decideOnce(userId, id, approve, deviceId).finally(() => this.performing.delete(id));
      this.performing.set(id, deciding);
    }
    await deciding;
    return (await actions.get(userId, id)).action;
  }
  private async decideOnce(userId: number, id: string, approve: boolean, deviceId?: string): Promise<void> {
    const { actions } = this.store, { mine, decided, ...card } = await actions.decide(userId, id, approve);
    if (!decided) return;
    this.showCard(card);
    await new AdminEventsService(this.ctx.db).record({ type: 'chat.action', payload: { user_id: userId, action_id: id, kind: card.action.kind, approved: mine, ...(deviceId ? { device_id: deviceId } : {}), ...(card.action.kind === 'admin_change' ? { tool: card.args.tool } : {}) } });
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
    const args = card.args as { to: string; hostId: number; engine: string; directory: string | null; title: string; slug: string; facts: string[]; id: string; existing: boolean; task: TaskInput; project: string; name: string; replaces: string };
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
          result = await this.agents.start(userId, conversationId, { hostId: args.hostId, engine: args.engine, directory: args.directory, title: args.title, task: text }, id);
          break;
        case 'save_knowledge':
          // The one effect that is not safe to repeat.
          if (again) throw new ConflictError(`${PRODUCT_NAME} restarted while saving. Look at the document before you try again.`);
          await this.knowledge.append(args.slug, args.title, text);
          result = `Saved in ${args.slug}.`;
          break;
        case 'remember':
          await this.store.remember(userId, args.facts, 'chat', this.store.projectOf(conversationId));
          result = 'Saved to your memory.';
          break;
        case 'schedule_task': {
          // The card's id is the task's, so approving it again after a restart creates nothing twice.
          const task = await this.tasks.save(userId, args.id || id, args.task, args.existing);
          result = task.next_at ? `Scheduled. Next: ${moment(task.next_at, task.timing.time_zone)}.` : 'Paused.';
          break;
        }
        case 'save_to_project':
          await this.projects.store(userId, args.project).save(args.name, Buffer.from(text), args.replaces);
          result = `Saved in "${(await this.projects.get(userId, args.project)).name}".`;
          break;
        case 'admin_change':
          if (again) throw new ConflictError(INTERRUPTED);
          result = await this.admin.perform(card);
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
        if (!(await this.store.resume(run))) await this.settle(run, this.live.open(run.id), 'interrupted');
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
    const loaded = await this.store.turn(run), saved = loaded.messages.at(-1)?.body.research ?? null;
    const live = this.live.open(run.id, (saved?.restarts ?? 0) * 1_000_000), research = run.mode === 'research';
    const signal = AbortSignal.any([stopped, AbortSignal.timeout((research ? RESEARCH_SECONDS : TURN_SECONDS + 30) * 1000)]);
    let session: ToolSession | undefined, progress: ResearchState | null = saved;
    const body = (error: TurnError | null = null): MessageBody => ({
      parts: live.parts, files: [], usage: live.usage, error, ...(source ? { source } : {}), ...(session?.foreign ? { links: [...session.links].slice(0, 2000) } : {}),
      ...(progress ? { research: progress } : {}),
    });
    let written = 0;
    const checkpoint = setInterval(() => {
      const size = live.parts.length + textOf(live.parts).length;
      if (size === written) return;
      written = size;
      void this.store.checkpoint(run, body()).catch((error) => this.log.warn({ err: error, run: run.id }, 'chat checkpoint failed'));
    }, CHECKPOINT_MS);
    checkpoint.unref();
    let turn: Turn, accountId: number | null = null, source: AnswerPayer | undefined;
    const { messages } = loaded;
    try {
      session = this.toolSession(run, messages, live, signal);
      if (research) {
        await this.research(run, messages, session, live, saved, signal, async (state) => {
          progress = state;
          await this.store.checkpoint(run, body());
        });
        turn = { error: null, nativeSession: null };
        progress = null;
      } else ({ turn, accountId, source } = await this.answer(run, messages, loaded.accountId, session, live, signal));
    } catch (error) {
      if (!signal.aborted) this.log.warn({ err: error, run: run.id }, 'chat turn failed');
      turn = { error: turnError(error), nativeSession: null };
      // The server goes down: the next process takes it from here.
      if (this.closing && progress) return this.store.checkpoint(run, body());
      progress = null;
    } finally {
      clearInterval(checkpoint);
    }
    for (const part of live.parts) {
      if ((part.type === 'tool' || part.type === 'code') && part.state === 'running') live.put({ ...part, state: 'failed' });
      if (part.type === 'research' && part.state !== 'done') live.put({ ...part, state: 'failed' });
    }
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
    const watched = live.watched;
    if (await this.store.finish(run, { status, ...result })) {
      const message = await this.store.message(run.userId, run.id);
      live.finish(message);
      if (status === 'complete' || status === 'failed') {
        const event = status === 'failed' ? 'failed' : run.mode === 'research' ? 'research' : 'answer';
        if (watched) this.unlessSeen(run, event);
        else void this.tell(run.userId, run.conversationId, event);
      }
    }
    this.live.retire(run.id);
    this.changed(run);
  }
  /** An open stream proves nothing: a phone without network and a hidden tab hold one too. Only who says so has seen the end (`saw`). */
  private unlessSeen({ userId, conversationId }: ChatRun, event: NoticeEvent): void {
    this.saw(conversationId);
    const timer = setTimeout(() => {
      this.unconfirmed.delete(conversationId);
      void this.tell(userId, conversationId, event);
    }, SEEN_MS);
    timer.unref();
    this.unconfirmed.set(conversationId, timer);
  }
  /** The user has the conversation before them, so nobody needs to be told. The caller checked that it is theirs. */
  saw(conversationId: string): void {
    clearTimeout(this.unconfirmed.get(conversationId));
    this.unconfirmed.delete(conversationId);
  }
  /** To the user's own browsers and phones, when nobody was looking. Only the title: it shows on a locked screen. */
  private async tell(userId: number, conversationId: string, event: NoticeEvent): Promise<void> {
    try {
      if (this.store.isTemporary(conversationId) || !this.store.allowed(userId)) return;
      const notice = { title: (await this.store.head(userId, conversationId)).title, body: NOTICES[event], event, conversation_id: conversationId };
      await Promise.all([this.push.notify(userId, notice), this.phones.notify(userId, notice)]);
    } catch (error) {
      this.log.warn({ err: error }, 'chat notification failed'); // The conversation is gone.
    }
  }
  private changed(run: Pick<ChatRun, 'conversationId' | 'userId'>): void {
    wsPublisher.publish('chat.changed', { conversation_id: run.conversationId, user_id: run.userId });
  }

  private toolSession(run: ChatRun, messages: readonly StoredMessage[], live: LiveRun, signal: AbortSignal): ToolSession {
    const links = new Set<string>();
    for (const { role, body } of messages) {
      if (role !== 'assistant') for (const link of linksIn(textOf(body.parts), { domains: role === 'user' })) links.add(link);
      for (const link of body.links ?? []) links.add(link);
      for (const part of body.parts)
        if (part.type === 'search') for (const hit of part.results) links.add(linkKey(hit.url) ?? '');
    }
    links.delete('');
    return {
      answer: { id: run.id, conversationId: run.conversationId, userId: run.userId }, memory: true, code: false, signal, links, sawWeb: false, foreign: heardOthers(messages), asked: 0, cards: 0, programs: 0, outputs: new Map(),
      show: (part) => live.put(part),
    };
  }

  private async answer(run: ChatRun, messages: readonly StoredMessage[], lastAccount: number | null, session: ToolSession, live: LiveRun, signal: AbortSignal) {
    const answer = messages.at(-1), before = messages.slice(0, -1), voice = run.mode === 'voice';
    let selection = selectionOf(answer);
    // Everything since the last answer is new: a question, what agents wrote, or both.
    const from = before.findLastIndex((message) => message.role === 'assistant') + 1, fresh = before.slice(from), earlier = before.slice(0, from);
    if (!answer || !fresh.length || !selection) throw new Error('The question of this answer is gone');
    if (voice) selection = this.engines.quick(selection);
    const [settings, user] = [await this.store.settings(run.userId), this.store.owner.state.snapshot().table('adminUsers').get(run.userId)];
    const temporary = this.store.isTemporary(run.conversationId), projectId = this.store.projectOf(run.conversationId);
    const memoryOff = this.store.memoryOff(run.conversationId);
    session.memory = settings.memory_enabled && !temporary && !memoryOff;
    session.projectId = projectId;
    const project = projectId ? await this.projects.get(run.userId, projectId) : null;
    // Agents write there too.
    if (project?.fleet) session.foreign = true;
    session.temporary = temporary;
    const zone = settings.time_zone ?? 'UTC';
    session.timeZone = zone;
    session.code = await this.workspace.sandbox.available();
    const tools = this.tools.names(session), previous = earlier.at(-1);
    const cards = await this.store.actions.of(run.conversationId);
    const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: zone }), dayOf = (iso: string) => calendar.format(new Date(iso));
    const system = systemPrompt({
      day: calendar.format(new Date()), timeZone: zone, userName: user?.name || user?.username || 'the user', instructions: settings.instructions,
      memories: session.memory ? await this.store.memories(run.userId) : null,
      recaps: session.memory && settings.recaps_enabled ? await this.store.recapsFor(run.userId, run.conversationId, dayOf) : [], memoryOff,
      project: project && { ...project, ...(await this.workspace.projectText(run.userId, project.id)), memories: session.memory ? await this.store.memories(run.userId, project.id) : [] }, webSearch: run.webSearch === 1, tools, fleetAdminOffered: this.admin.offered(run.userId),
    });
    const own = await this.bytes.forTurn(fresh.flatMap((message) => message.body.files), turnBudget());
    const decided = previous ? [...cards.values()].filter((card) => card.decidedAt && card.decidedAt > previous.createdAt && before.some((message) => message.id === card.messageId)) : [];
    const changed = previous ? await this.documents.changedByUser(session.answer, previous.createdAt) : [];
    const request: Omit<TurnRequest, 'auth_json' | 'mcp' | 'resume' | 'history' | 'history_attachments'> = {
      ...selection, system, conversation: run.conversationId, attachments: own.attachments, web_search: run.webSearch === 1, keep_warm: voice,
      prompt: [`(It is ${moment(new Date().toISOString(), zone)}.)`, ...(voice ? [SPOKEN] : []), ...own.texts, ...own.omitted.map((name) => `(The file ${name} is too large to attach.)`), newText(fresh, decided.map((card) => card.action), changed)].filter(Boolean).join('\n\n'),
    };
    let resume = previous?.engine === selection.engine && previous.status === 'complete' ? previous.nativeSession : null;
    let history: Pick<TurnRequest, 'history' | 'history_attachments'> | undefined;
    const tried = new Tried();
    for (;;) {
      signal.throwIfAborted();
      const source = await this.engines.source(selection, lastAccount, tried, voice ? run.conversationId : undefined);
      const access = this.tools.open(session);
      let turn: Turn;
      try {
        if (!resume) history ??= await this.history(run, selection, earlier, own.attachments, cards, signal);
        turn = await this.follow(
          { ...request, auth_json: source.auth, ...(source.providerUrl ? { provider_url: source.providerUrl } : {}), resume, ...(resume ? { history: '', history_attachments: [] } : history!), mcp: { url: this.ctx.env.CHAT_TOOLS_URL, token: access.token, tools: access.names } },
          session, live, signal,
        );
      } finally {
        access.close();
        await source.release();
      }
      const answered = { accountId: source.accountId, source: source.providerUrl ? ('credit' as const) : ('subscription' as const) };
      const usedUp = turn.error && source.refused() === 'credit_used_up' ? { ...turn, error: { code: 'credit_used_up', message: MESSAGES.credit_used_up! } } : turn;
      // A second attempt would ask the agents, prepare the cards and make the files again.
      if (!turn.error || live.wroteText || session.asked || session.cards || session.programs) return { turn: usedUp, ...answered };
      if (resume && !source.refused() && ['session_missing', 'invalid_input', 'provider_error'].includes(turn.error.code)) {
        // The transcript is a shortcut. Without it the turn starts from the history in Iris.
        resume = null;
        continue;
      }
      if (tried.next(source, turn.error)) continue;
      return { turn, ...answered };
    }
  }

  /** Runs one turn and mirrors it into the live answer. */
  private async follow(request: TurnRequest, session: ToolSession, live: LiveRun, signal: AbortSignal): Promise<Turn> {
    const tools = new Map<string, { name: string; label: string }>(), programs = new Map<string, Omit<Extract<Part, { type: 'code' }>, 'state'>>();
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
          if (event.name === 'run_code') {
            const { language, code } = (event.input ?? {}) as { language?: unknown; code?: unknown };
            const program = { type: 'code' as const, id: event.id, language: String(language ?? ''), code: String(code ?? '').slice(0, 40_000), output: null };
            programs.set(event.id, program);
            live.put({ ...program, state: 'running' });
            break;
          }
          const tool = { name: event.name, label: this.tools.label(event.name, event.input) };
          tools.set(event.id, tool);
          live.put({ type: 'tool', id: event.id, ...tool, state: 'running' });
          break;
        }
        case 'tool_end': {
          const program = programs.get(event.id);
          if (program) live.put({ ...program, output: session.outputs.get(program.code) ?? '', state: event.ok ? 'ok' : 'failed' });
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

  /** The report is a document of the conversation; the answer itself says what came out. */
  private async research(
    run: ChatRun, messages: readonly StoredMessage[], session: ToolSession, live: LiveRun, saved: ResearchState | null, signal: AbortSignal, keep: (state: ResearchState) => Promise<void>,
  ): Promise<void> {
    const selection = selectionOf(messages.at(-1)), before = messages.slice(0, -1), from = before.findLastIndex((message) => message.role === 'assistant') + 1;
    if (!selection || !before.length) throw new Error('The question of this research is gone');
    const settings = await this.store.settings(run.userId), earlier = before.slice(0, from);
    const own = await this.bytes.forTurn(before.slice(from).flatMap((message) => message.body.files), { bytes: 0, files: 0 });
    const context = [
      settings.instructions && `<wishes>\nHow the user wants to be answered: ${settings.instructions}\n</wishes>\n\n`, earlier.length ? `${historyText(earlier.slice(-8), new Map()).slice(-30_000)}\n\n` : '',
      own.texts.length ? `${own.texts.join('\n\n').slice(0, 100_000)}\n\n` : '',
    ].join('');
    session.sawWeb = session.foreign = true;
    const result = await this.researcher.run(
      {
        task: newText(before.slice(from), []), context, selection, searcher: await this.engines.worker(selection), day: new Date().toISOString().slice(0, 10), keep,
        session: () => ({ ...session, only: ['open_page'], links: new Set(session.links), signal }),
        progress: (part) => live.put({ type: 'research', id: run.id, ...part }),
      },
      saved, signal,
    );
    if ('clarify' in result) return live.append('text', result.clarify);
    const document = await this.documents.create(session.answer, { title: result.title, kind: 'markdown', language: null, content: result.report, trusted: false });
    live.put({ type: 'document', document });
    live.append('text', result.summary);
  }

  /** The earlier turns as text with their files, newest files first in the budget. */
  private async history(
    run: ChatRun, selection: ChatSelection, all: readonly StoredMessage[], own: TurnRequest['attachments'], cards: ReadonlyMap<string, StoredAction>, signal: AbortSignal,
  ) {
    const { summary, earlier } = await this.shortened(run, selection, all, cards, signal);
    const budget = turnBudget();
    budget.files -= own.length;
    budget.bytes -= own.reduce((sum, file) => sum + (file.data.length * 3) / 4, 0);
    const texts = new Map<string, string>(), attachments: TurnRequest['attachments'] = [], seen = new Set<string>();
    for (const file of earlier.flatMap((message) => filesOf(message.body)).reverse() as FileRef[]) {
      if (seen.has(file.id)) continue;
      seen.add(file.id);
      const loaded = await this.bytes.forTurn([file], budget);
      attachments.unshift(...loaded.attachments);
      if (loaded.texts[0]) texts.set(file.id, loaded.texts[0]);
      if (loaded.omitted.length) texts.set(file.id, `(The file ${file.name} is no longer attached.)`);
    }
    return { history: historyText(earlier, texts, cards, summary), history_attachments: attachments };
  }
  /** A conversation too long to repeat keeps its newest part; what was before is told by a summary that grows with it. */
  private async shortened(run: ChatRun, selection: ChatSelection, all: readonly StoredMessage[], cards: ReadonlyMap<string, StoredAction>, signal: AbortSignal) {
    const known = await this.store.summary(run.conversationId), at = known ? all.findIndex((message) => message.id === known.until) : -1;
    const summary = at >= 0 ? known!.text : '', rest = all.slice(at + 1), size = (message: StoredMessage) => historyText([message], new Map(), cards).length;
    let total = rest.reduce((sum, message) => sum + size(message), 0);
    if (total <= HISTORY_CHARS * 0.75) return { summary, earlier: rest };
    let cut = 0;
    while (cut < rest.length - 2 && total > HISTORY_CHARS * 0.4) total -= size(rest[cut++]!);
    let text = summary;
    try {
      for (let from = 0; from < cut; ) {
        let to = from, chars = 0;
        while (to < cut && (to === from || chars + size(rest[to]!) < 300_000)) chars += size(rest[to++]!);
        text = (await this.side.run({ selection: await this.engines.worker(selection), system: SUMMARY_SYSTEM, prompt: summaryPrompt(text, historyText(rest.slice(from, to), new Map(), cards)) }, signal)).text;
        from = to;
      }
      await this.store.saveSummary(run.conversationId, text, rest[cut - 1]!.id);
      return { summary: text, earlier: rest.slice(cut) };
    } catch (error) {
      signal.throwIfAborted();
      this.log.warn({ err: error, run: run.id }, 'chat summary failed'); // The history is cut instead.
      return { summary, earlier: rest };
    }
  }

  /** A short name from the smallest model. The first question stays the name when this fails. */
  private async name(run: ChatRun, selection: ChatSelection, question: string, answer: string, prefer: number | null): Promise<void> {
    try {
      const model = await this.engines.smallest(selection.engine);
      if (!model || !question.trim()) return;
      const { text } = await this.side.run({ selection: { engine: selection.engine, model, effort: null }, system: TITLE_SYSTEM, prompt: titlePrompt(question, answer), prefer }, AbortSignal.timeout(TITLE_MS));
      const title = cleanTitle(text);
      if (title) {
        await this.store.rename(run.userId, run.conversationId, title);
        this.changed(run);
      }
    } catch (error) {
      this.log.warn({ err: error, run: run.id }, 'chat title failed');
    }
  }

  /** The branch on show as Markdown. */
  async export(userId: number, id: string): Promise<{ title: string; markdown: string }> {
    const { conversation, messages } = await this.store.detail(userId, id), user = this.store.owner.state.snapshot().table('adminUsers').get(userId);
    const who = { user: user?.name || user?.username || 'You', assistant: PRODUCT_NAME, agent: 'Agent' };
    const told = await Promise.all(messages.map(async (message) => {
      const parts = await Promise.all(message.parts.map(async (part) => {
        if (part.type === 'text') return part.text;
        if (part.type === 'file') return `*File: ${part.file.name}*`;
        if (part.type === 'code') return `\`\`\`${part.language}\n${part.code}\n\`\`\``;
        if (part.type !== 'document') return '';
        const { title, kind, language, content } = await this.documents.get(userId, part.document.id, part.document.version);
        return kind === 'markdown' ? `> **${title}**\n\n${content}` : `**${title}**\n\n\`\`\`\`${language ?? kind}\n${content}\n\`\`\`\``;
      }));
      const files = message.files.map((file) => `*Attached: ${file.name}*`);
      return `## ${message.from?.name ?? who[message.role]} · ${message.created_at.slice(0, 16).replace('T', ' ')} UTC\n\n${[...files, ...parts].filter(Boolean).join('\n\n')}`;
    }));
    return { title: conversation.title, markdown: `# ${conversation.title}\n\n${told.join('\n\n')}\n` };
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
  if (error instanceof ResearchFailed || error instanceof SideTurnError)
    return { code: error.turn.code, message: MESSAGES[error.turn.code] ?? (error.turn.message || 'The provider could not answer.') };
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === 'quota_exhausted' || code === 'quota_reserve') return { code: 'usage_limit', message: MESSAGES.usage_limit! };
  if (code === 'account_unavailable' || code === 'credential_expired' || code === 'grok_login_required' || code === 'kimi_login_required')
    return { code: 'no_account', message: MESSAGES.no_account! };
  if (code === 'runner_unreachable' || error instanceof TypeError) return { code: 'provider_error', message: 'The chat runner does not answer.' };
  return { code: 'provider_error', message: 'The answer could not be written.' };
}
