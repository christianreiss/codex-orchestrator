/**
 * The tools a chat turn has, served to its CLI over MCP (`/internal/chat/mcp`).
 * A turn gets a random token that is valid only while it runs and names the
 * user, so nothing else on the API is reachable with it. Every tool also needs
 * the user's own capability, checked at each call. A tool that acts outside the
 * conversation only prepares a card (`actions.ts`).
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../../http/errors.js';
import { roleHasCapability, type Capability } from '../../security/capabilities.js';
import { sha256Hex } from '../../security/hash.js';
import { ENGINE_EXTERNAL } from '../../util/engine.js';
import type { ActionDraft } from './actions.js';
import type { ChatAgents } from './agents.js';
import type { ChatFleetAdmin } from './fleet-admin.js';
import type { ReadState } from '../chatty/read-guard.js';
import { directorySchema, DOCUMENT_CHARS, DOCUMENT_KINDS, INSTRUCTIONS_CHARS, MAX_ASKS, MAX_CARDS, MAX_FACTS, MAX_PROGRAMS, MEMORY_CHARS, MESSAGE_CHARS, taskSchema, textOf, type DocumentRef, type DocumentView, type Part } from './contracts.js';
import { moment } from './prompt.js';
import { applyEdits, type ChatDocuments } from './documents.js';
import { startCard, workCard } from './handover.js';
import type { ChatKnowledge } from './knowledge.js';
import { isInstructions, projectName } from './project-store.js';
import type { ChatProjects } from './projects.js';
import type { ChatRunner } from './runner.js';
import type { ChatStore } from './store.js';
import { upcoming, type ChatTasks } from './tasks.js';
import type { ChatWorkspace } from './workspace.js';
import { linkKey, linksIn } from '../../util/links.js';
export { linkKey, linksIn };

export interface ToolSession {
  /** The answer being written: its run, conversation and user. */
  answer: { id: string; conversationId: string; userId: number };
  memory: boolean;
  /** The project of the conversation; its memories and files are at hand. */
  projectId?: string | null;
  /** Outside the history: it neither remembers nor looks into other chats. */
  temporary?: boolean;
  timeZone?: string;
  /** The sandbox answers. */
  code: boolean;
  signal: AbortSignal;
  /** Addresses the user or an agent wrote, a search returned or an opened page linked to (`linkKey`). */
  links: Set<string>;
  /** The turn has read something from the web. */
  sawWeb: boolean;
  /** The conversation holds text of somebody other than the user: a page, a search or an agent. */
  foreign: boolean;
  asked: number;
  cards: number;
  programs: number;
  /** Only these tools, for a turn beside the conversation. */
  only?: readonly string[];
  /** Pages this turn opened with their text, by `linkKey`; kept for a research, which checks quotes against them. */
  opened?: Map<string, { url: string; title: string; text: string }>;
  onOpen?(): void;
  /** What `admin_read` read in full, for changes that replace a whole text. */
  reads?: ReadState;
  /** What each program printed, by its code; the live answer shows it. */
  outputs: Map<string, string>;
  show(part: Extract<Part, { type: 'action' | 'file' | 'document' }>): void;
}
export interface ToolResult {
  text: string;
  images?: Array<{ data: Buffer; type: string }>;
  isError?: boolean;
}

/** Room for a tool's answer. */
const RESULT_CHARS = 60_000;
const refuse = (text: string): ToolResult => ({ text, isError: true });
const data = (value: unknown): ToolResult => {
  const text = JSON.stringify(value);
  return { text: text.length <= RESULT_CHARS ? text : `${text.slice(0, RESULT_CHARS)}\n(Cut off here. Ask for less, or for a single item.)` };
};
const short = (value: unknown, limit = 80) => {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
};

interface Tool<S extends z.ZodObject = z.ZodObject> {
  description: string;
  input: S;
  /** The capability of the console that covers the same thing. */
  needs?: Capability;
  on?(session: ToolSession): boolean;
  label(input: Partial<z.output<S>>): string;
  run(input: z.output<S>, session: ToolSession): Promise<ToolResult>;
}
const tool = <S extends z.ZodObject>(definition: Tool<S>): Tool => definition as unknown as Tool;
const carried = z.string().max(36).optional().describe('Id of a document of this conversation that goes along word for word, for example the plan');
const line = (max: number) => z.string().trim().min(1).max(max);

export class ChatTools {
  private readonly sessions = new Map<string, ToolSession>();
  private readonly tools: Record<string, Tool>;
  constructor(
    private readonly store: ChatStore,
    private readonly runner: ChatRunner,
    private readonly agents: ChatAgents,
    knowledge: ChatKnowledge,
    private readonly workspace: ChatWorkspace,
    private readonly documents: ChatDocuments,
    private readonly tasks: ChatTasks,
    private readonly projects: ChatProjects,
    admin: ChatFleetAdmin,
  ) {
    const administers = ({ answer }: ToolSession) => admin.on(answer.conversationId);
    const args = z.record(z.string(), z.unknown()).default({}).describe('The arguments of that tool, as admin_find shows them');
    // The switch of the conversation counts at every call, also in the middle of an answer.
    const apart = ({ answer }: ToolSession) => store.memoryOff(answer.conversationId), memory = (session: ToolSession) => session.memory && !apart(session), bus = () => agents.enabled(), code = (session: ToolSession) => session.code, past = (session: ToolSession) => !session.temporary, others = (session: ToolSession) => !session.temporary && !apart(session);
    this.tools = {
      open_page: tool({
        description: 'Read a web page (HTML, text or PDF) as text. Only addresses from the user, from a search in this conversation, or linked on a page opened here.',
        input: z.object({ url: z.string().max(4000).describe('The full address') }).strict(),
        label: ({ url }) => {
          const host = url ? linkKey(url)?.split('/')[0] : undefined;
          return host ? `Read ${host.replace(/^www\./, '')}` : 'Read a page';
        },
        run: ({ url }, session) => this.openPage(session, url),
      }),
      run_code: tool({
        description: 'Run a program in a closed sandbox. The working directory holds the files of this conversation; files the program writes there go to the user.',
        input: z.object({ language: z.enum(['python', 'javascript', 'bash']), code: z.string().min(1).max(200_000) }).strict(),
        on: code,
        label: () => 'Ran a program',
        run: ({ language, code }, session) => this.runCode(session, language, code),
      }),
      view_file: tool({
        description: 'Look at a file of this conversation as an image: a picture, or pages of a PDF, document, spreadsheet or presentation.',
        input: z.object({ name: line(200), page: z.number().int().min(1).optional().describe('First page to show; up to 4 are shown') }).strict(),
        on: code,
        label: ({ name }) => `Looked at ${short(name)}`,
        run: ({ name, page }, session) => this.viewFile(session, name, page ?? 1),
      }),
      read_file: tool({
        description: 'Read the text of a file of this conversation, for what did not fit into the message.',
        input: z.object({ name: line(200), offset: z.number().int().min(0).optional() }).strict(),
        on: code,
        label: ({ name }) => `Read ${short(name)}`,
        run: ({ name, offset }, session) => this.readFile(session, name, offset ?? 0),
      }),
      schedule_task: tool({
        description: 'Prepare a task that the chat does by itself at set times, or change one from tasks_list. The user sees a card with the text and the times and decides.',
        input: z.object({
          name: line(200).describe('A few words'), prompt: line(8000).describe('What to do each time, complete in itself'),
          kind: z.enum(['once', 'cron', 'interval']), at: z.string().max(40).optional().describe('For once: ISO time with offset, 2026-12-29T07:00:00+01:00'),
          cron: z.string().max(120).optional().describe("Five fields in the user's time zone: 0 7 * * 1-5"), interval_minutes: z.number().int().min(15).max(525_600).optional(),
          research: z.boolean().optional().describe('A thorough research with a report each time'), same_chat: z.boolean().optional().describe('Every result in one chat instead of a new one each time'),
          task: line(36).optional().describe('The id of the task to change'), paused: z.boolean().optional(),
        }).strict(),
        on: past,
        label: ({ name }) => `Prepared the task ${short(name)}`,
        run: (input, session) => this.schedule(session, input),
      }),
      tasks_list: tool({
        description: "The user's scheduled tasks with their times.",
        input: z.object({}).strict(),
        on: past,
        label: () => 'Looked at the tasks',
        run: async (_input, { answer }) => data((await tasks.list(answer.userId)).map(({ id, name, prompt, timing, enabled, next_at, last_at, same_chat, mode }) => ({ id, name, prompt, timing, enabled, next_at, last_at, same_chat, mode }))),
      }),
      search_files: tool({
        description: 'Search the text of all files of this conversation and its project. All words must stand in one paragraph.',
        input: z.object({ query: line(300) }).strict(),
        label: ({ query }) => `Searched the files: ${short(query)}`,
        run: async ({ query }, { answer }) => data(await workspace.grep(answer, query)),
      }),
      search_chats: tool({
        on: others,
        description: "Search the user's earlier conversations. All words must stand in one message, so search for one or two telling words.",
        input: z.object({ query: line(300), project_only: z.boolean().optional().describe('Only conversations of the same project') }).strict(),
        label: ({ query }) => `Searched earlier chats: ${short(query)}`,
        run: async ({ query, project_only }, session) => {
          const { userId, conversationId } = session.answer;
          const found = await store.search(userId, query, { limit: 12, projectId: project_only ? session.projectId : null, except: conversationId, around: 400, known: true });
          // Those conversations may have read pages and heard agents.
          if (found.hits.length) session.foreign = true;
          return data(found.hits.map((hit) => ({ chat: hit.conversation_id, title: hit.title, when: hit.created_at.slice(0, 10), by: hit.role, excerpt: hit.excerpt })));
        },
      }),
      read_chat: tool({
        on: others,
        description: 'Read an earlier conversation found with search_chats.',
        input: z.object({ chat: z.guid(), offset: z.number().int().min(0).optional() }).strict(),
        label: () => 'Read an earlier chat',
        run: async ({ chat, offset = 0 }, session) => {
          const { conversation, messages } = await store.detail(session.answer.userId, chat.toLowerCase());
          if (conversation.temporary_until || conversation.memory_off) return refuse('There is no such chat.');
          session.foreign = true;
          const text = messages.map((message) => `[${message.role}, ${message.created_at.slice(0, 10)}]\n${textOf(message.parts)}`).join('\n\n'), end = Math.min(text.length, offset + RESULT_CHARS);
          return { text: `${conversation.title}\n\n${text.slice(offset, end)}${end < text.length ? `\n\n(Goes on at offset ${end} of ${text.length}.)` : ''}` };
        },
      }),
      write_document: tool({
        description: 'Write a new document beside the conversation. Returns its id.',
        input: z.object({
          title: line(200), kind: z.enum(DOCUMENT_KINDS), language: z.string().trim().max(32).optional().describe('For kind code: the language'),
          content: z.string().min(1).max(DOCUMENT_CHARS),
        }).strict(),
        label: ({ title }) => `Wrote ${short(title) || 'a document'}`,
        run: async ({ title, kind, language, content }, session) => {
          const document = await documents.create(session.answer, { title, kind, language: language || null, content, trusted: !session.foreign });
          return this.shown(session, document);
        },
      }),
      edit_document: tool({
        description: 'Change a document: replace exact pieces of its text, or all of it with content.',
        input: z.object({
          id: line(36), edits: z.array(z.object({ old_text: z.string().min(1), new_text: z.string() }).strict()).max(50).optional(),
          content: z.string().min(1).max(DOCUMENT_CHARS).optional(), title: line(200).optional(),
        }).strict().refine((value) => !!value.edits?.length !== !!value.content, { message: 'Give either edits or content' }),
        label: () => 'Changed a document',
        run: async ({ id, edits, content, title }, session) => {
          const { id: documentId } = await documents.find(session.answer, id), before = await documents.get(session.answer.userId, documentId);
          const next = content ?? applyEdits(before.content, edits ?? []);
          return this.shown(session, await documents.change(session.answer.userId, documentId, before.version, 'assistant', { content: next, title, trusted: !session.foreign }));
        },
      }),
      read_document: tool({
        description: 'Read a document of this conversation as it is now.',
        input: z.object({ id: line(36), offset: z.number().int().min(0).optional() }).strict(),
        label: () => 'Read a document',
        run: async ({ id, offset = 0 }, session) => {
          const { id: documentId } = await documents.find(session.answer, id), { title, version, content } = await documents.get(session.answer.userId, documentId);
          const end = Math.min(content.length, offset + RESULT_CHARS);
          return { text: `${title}, version ${version}\n\n${content.slice(offset, end)}${end < content.length ? `\n\n(Goes on at offset ${end} of ${content.length}.)` : ''}` };
        },
      }),
      save_to_project: tool({
        description: 'Keep a text as a file of the project of this conversation, for all its chats: written out in content, or a document of this conversation by its id. A file of that name is replaced. The name INSTRUCTIONS.md changes the instructions of the project.',
        input: z.object({ name: line(200).describe('With its ending, like plan.md'), content: z.string().min(1).max(DOCUMENT_CHARS).optional(), document: line(36).optional() }).strict()
          .refine((value) => !value.content !== !value.document, { message: 'Give either content or document' }),
        on: ({ projectId, answer }) => !!projectId && projects.store(answer.userId, projectId).writable,
        label: ({ name }) => `Wrote ${short(name)} for the project`,
        run: (input, session) => this.keep(session, input),
      }),
      remember: tool({
        description: 'Save lasting facts or preferences of the user for later conversations. Several at once in one call.',
        input: z.object({ facts: z.array(line(MEMORY_CHARS)).min(1).max(MAX_FACTS).describe('One short sentence each') }).strict(),
        on: memory,
        label: ({ facts }) => (facts?.length === 1 ? `Saved to memory: ${short(facts[0], 200)}` : `Saved ${facts?.length ?? 'some'} facts to memory`),
        run: ({ facts }, session) => this.remember(session, facts),
      }),
      forget: tool({
        description: 'Remove a saved fact that is no longer true, by the id in brackets.',
        input: z.object({ id: z.string().min(8).max(36) }).strict(),
        on: memory,
        label: () => 'Removed from memory',
        run: ({ id }, session) => this.forget(session, id),
      }),
      agents_list: tool({
        description: 'The agents of the fleet: name, engine, host, presence and what they work on. Also the hosts where start_agent can start one now, and those that are offline for it.',
        input: z.object({ name: z.string().max(96).optional().describe('Part of a name'), offline: z.boolean().optional().describe('Also those that are not there right now') }).strict(),
        needs: 'agent_messaging.read',
        on: bus,
        label: () => 'Looked up the agents',
        run: async ({ name, offline }, { answer }) => {
          const start = await agents.startable();
          return data({ agents: (await agents.list(answer.userId, { name, offline: offline ?? false })).map(({ id: _id, ...agent }) => agent), start_hosts: start.hosts.map(({ id: _id, ...host }) => host), offline_hosts: start.offline });
        },
      }),
      ask_agent: tool({
        description: 'Send an agent a question, at once. Its reply comes into this conversation later, by itself, and starts your next answer. For work it should do, use request_work.',
        input: z.object({ to: line(96).describe('The name of the agent'), question: line(MESSAGE_CHARS).describe('Complete in itself: the agent does not see this conversation') }).strict(),
        needs: 'agent_messaging.manage',
        on: bus,
        label: ({ to }) => `Asked ${this.agentName(to)}`,
        run: ({ to, question }, session) => this.ask(session, to, question),
      }),
      request_work: tool({
        description: 'Prepare a task for an agent that already runs. The user sees a card with your exact text and decides; the result comes back by itself.',
        input: z.object({ to: line(96).describe('The name of the agent'), task: line(MESSAGE_CHARS).describe('Complete in itself: goal, limits, how to tell it is done'), document: carried }).strict(),
        needs: 'agent_messaging.manage',
        on: bus,
        label: ({ to }) => `Prepared a task for ${this.agentName(to)}`,
        run: async ({ to, task, document }, session) => {
          const agent = agents.find(to);
          return this.card(session, workCard(agent, task, await this.carried(session, document)));
        },
      }),
      start_agent: tool({
        description: 'Prepare a new agent on a host, with a task. The user sees a card and decides. Prefer an agent that already works on the matter.',
        input: z.object({
          host: line(255).describe('A host from agents_list, start_hosts'), engine: z.enum(['claude', 'codex', 'grok', 'kimi']),
          title: line(120).describe('A few words'), task: line(MESSAGE_CHARS).describe('Complete in itself: goal, limits, how to tell it is done'),
          directory: directorySchema.optional().describe('Absolute working directory, for a project the one its agents work in (agents_list, recent); the host has a default'),
          document: carried,
        }).strict(),
        needs: 'agent_messaging.manage',
        on: bus,
        label: ({ host }) => `Prepared a new agent on ${short(host)}`,
        run: async (input, session) => {
          const { hosts, offline } = await agents.startable(), wanted = input.host.toLowerCase();
          const named = (name: string) => name.toLowerCase() === wanted || name.toLowerCase().split('.')[0] === wanted;
          const matches = hosts.filter((host) => named(host.name)), gone = matches.length ? undefined : offline.find(named);
          if (gone) return refuse(`${gone} is offline for starts: its service cxx-daemon is not connected. Tell the user; nothing can start there until it runs again.`);
          if (matches.length !== 1) return refuse(`No agent can be started on "${input.host}". Possible hosts: ${hosts.map((host) => host.name).join(', ') || 'none'}.`);
          return this.card(session, startCard(matches[0]!, input, await this.carried(session, input.document)));
        },
      }),
      fleet_search: tool({
        description: 'Search the shared memory of the fleet: runbooks, facts about hosts and services, conventions, decisions.',
        input: z.object({ query: line(500) }).strict(),
        needs: 'memory.read',
        label: ({ query }) => `Searched the fleet knowledge: ${short(query)}`,
        run: async ({ query }) => data(await knowledge.search(query)),
      }),
      fleet_read: tool({
        description: 'Read one document of the shared memory. A long one continues at next_offset.',
        input: z.object({ slug: line(191), offset: z.number().int().min(0).optional() }).strict(),
        needs: 'memory.read',
        label: ({ slug }) => `Read ${short(slug)}`,
        run: async ({ slug, offset }) => data(await knowledge.read(slug, offset ?? 0)),
      }),
      save_knowledge: tool({
        description: 'Prepare an addition to the shared memory that all agents read: a new document, or more text at the end of an existing one. The user sees a card and decides. Never for facts about the user, never with a password or key.',
        input: z.object({ slug: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{1,120}$/).describe('area.topic, like deploy.crane'), title: line(200), content: line(MESSAGE_CHARS).describe('Markdown, complete in itself, with absolute dates') }).strict(),
        needs: 'memory.write',
        label: () => 'Prepared a change to the fleet knowledge',
        run: async ({ slug, title, content }, session) => {
          const known = await knowledge.exists(slug);
          return this.card(session, {
            kind: 'save_knowledge', title: known ? 'Add to the fleet knowledge' : 'Save to the fleet knowledge', text: content, confirm: 'Save', args: { slug, title },
            detail: [{ label: 'Document', value: slug }, { label: 'Title', value: known?.title ?? title }, { label: 'Change', value: known ? 'Added at the end' : 'New document' }],
          });
        },
      }),
      projects_list: tool({
        description: 'The projects of the fleet.',
        input: z.object({}).strict(),
        needs: 'projects.read',
        label: () => 'Looked up the projects',
        run: async () => data(await knowledge.listProjects()),
      }),
      project_read: tool({
        description: 'A project: what it is, its notes, memories, files and latest changes in short. With memory, note or file: that one item in full.',
        input: z.object({ project: line(191), memory: z.string().max(191).optional(), note: z.number().int().positive().optional(), file: z.string().max(255).optional(), offset: z.number().int().min(0).optional() }).strict(),
        needs: 'projects.read',
        label: ({ project }) => `Read the project ${short(project)}`,
        run: async ({ project, offset, ...item }) => data(await knowledge.project(project, { ...item, offset: offset ?? 0 })),
      }),
      project_search: tool({
        description: 'Search the memories and the changelog of a project: decisions, facts, what changed and why.',
        input: z.object({ project: line(191), query: line(500) }).strict(),
        needs: 'projects.read',
        label: ({ project, query }) => `Searched ${short(project)}: ${short(query)}`,
        run: async ({ project, query }) => data(await knowledge.searchProject(project, query)),
      }),
      skills_list: tool({
        description: 'The Skills of the fleet: written procedures the agents follow.',
        input: z.object({}).strict(),
        needs: 'content.read',
        label: () => 'Looked up the Skills',
        run: async () => data(await knowledge.listSkills()),
      }),
      skill_read: tool({
        description: 'Read one Skill.',
        input: z.object({ slug: line(191) }).strict(),
        needs: 'content.read',
        label: ({ slug }) => `Read the Skill ${short(slug)}`,
        run: async ({ slug }) => data(await knowledge.skill(slug)),
      }),
      admin_find: tool({
        description: 'Find tools that read or change the installation: hosts, engines, accounts, quotas, agent sessions, schedules, workflows, projects, Skills, users, settings, logs. Search with a few English words. An empty query names all.',
        input: z.object({ query: z.string().max(200).default('') }).strict(),
        needs: 'chatty.use',
        on: administers,
        label: () => 'Looked for the right tool',
        run: async ({ query }, { answer }) => data(admin.find(answer.userId, query)),
      }),
      admin_read: tool({
        description: 'Run one reading tool from admin_find. The answer is the state right now.',
        input: z.object({ tool: line(80), arguments: args }).strict(),
        needs: 'chatty.use',
        on: administers,
        label: ({ tool }) => `Fleet admin: ${admin.title(tool)}`,
        run: async ({ tool, arguments: input }, session) => data(await admin.read(session.answer.userId, (session.reads ??= {}), tool, input)),
      }),
      admin_change: tool({
        description: 'Prepare one change with a changing tool from admin_find. The user sees a card with before and after and decides. Read the target first; its ids come from there.',
        input: z.object({ tool: line(80), arguments: args }).strict(),
        needs: 'chatty.use',
        on: administers,
        label: ({ tool }) => `Prepared a change: ${admin.title(tool)}`,
        run: async ({ tool, arguments: input }, session) => this.card(session, await admin.prepare(session.answer.userId, (session.reads ??= {}), tool, input)),
      }),
      admin_docs: tool({
        description: 'Search the product documentation of this installation: how something works and where it is set.',
        input: z.object({ query: line(300) }).strict(),
        needs: 'chatty.use',
        on: administers,
        label: ({ query }) => `Searched the documentation: ${short(query)}`,
        run: async ({ query }) => data(admin.docs(query)),
      }),
    };
  }

  open(session: ToolSession): { token: string; names: string[]; close(): void } {
    const token = randomBytes(32).toString('base64url'), key = sha256Hex(token);
    this.sessions.set(key, session);
    return { token, names: this.names(session), close: () => void this.sessions.delete(key) };
  }
  session(token: string): ToolSession | undefined {
    return token ? this.sessions.get(sha256Hex(token)) : undefined;
  }
  names(session: Pick<ToolSession, 'memory' | 'code' | 'only'> & { answer: { userId: number } }): string[] {
    const role = this.store.owner.state.snapshot().table('adminUsers').get(session.answer.userId)?.accessLevel ?? '';
    return Object.keys(this.tools).filter((name) => {
      const { needs, on } = this.tools[name]!;
      if (session.only && !session.only.includes(name)) return false;
      return (!needs || roleHasCapability(role, needs)) && (on?.(session as ToolSession) ?? true);
    });
  }
  /** Whether this user may set off what a card of this kind does. */
  permitted(userId: number, name: string): boolean {
    const needs = this.tools[name]?.needs, role = this.store.owner.state.snapshot().table('adminUsers').get(userId)?.accessLevel ?? '';
    return !needs || roleHasCapability(role, needs);
  }
  list(session: ToolSession) {
    return this.names(session).map((name) => {
      const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(this.tools[name]!.input, { io: 'input' });
      return { name, description: this.tools[name]!.description, inputSchema };
    });
  }
  /** The activity line of a tool call. */
  label(name: string, input: unknown): string {
    return this.tools[name]?.label((input ?? {}) as never) ?? name;
  }
  async call(session: ToolSession, name: string, args: unknown): Promise<ToolResult> {
    if (session.signal.aborted || !this.store.allowed(session.answer.userId)) return refuse('This chat has ended.');
    if (!this.names(session).includes(name)) return refuse('There is no such tool.');
    const { input, run } = this.tools[name]!, parsed = input.safeParse(args);
    if (!parsed.success) return refuse(`Invalid input: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message ?? ''}`.trim());
    try {
      return await run(parsed.data, session);
    } catch (error) {
      if (error instanceof ApiError) return refuse(error.message);
      throw error;
    }
  }

  private async openPage(session: ToolSession, url: string): Promise<ToolResult> {
    const key = linkKey(url);
    if (!key || !session.links.has(key))
      return refuse('This address was not given by the user, found by a search or linked on an opened page. Search for the page, or ask the user for the address.');
    session.sawWeb = session.foreign = true;
    const page = await this.runner.fetchPage(url, session.signal);
    if ('error' in page) return refuse(page.error);
    const final = linkKey(page.url);
    for (const link of [...(final ? [final] : []), ...linksIn(page.text)]) session.links.add(link);
    if (session.opened) {
      // Asked for under one address, answered from another: both name it.
      for (const name of [key, final]) if (name) session.opened.set(name, page);
      session.onOpen?.();
    }
    return { text: `Address: ${page.url}\nTitle: ${page.title}\n\n${page.text}${page.truncated ? '\n\n(The page goes on; only its beginning is shown.)' : ''}` };
  }
  private shown(session: ToolSession, document: DocumentRef): ToolResult {
    session.show({ type: 'document', document });
    return { text: `The user sees "${document.title}" now, id ${document.id.slice(0, 8)}, version ${document.version}.` };
  }
  private async runCode(session: ToolSession, language: string, code: string): Promise<ToolResult> {
    if (session.programs >= MAX_PROGRAMS) return refuse(`One answer can run at most ${MAX_PROGRAMS} programs.`);
    session.programs++;
    const result = await this.workspace.run(session.answer, language, code, session.signal);
    if (result.error) return refuse('The sandbox could not run this program.');
    for (const file of result.made) session.show({ type: 'file', file });
    const printed = [result.stdout, result.stderr && `[stderr]\n${result.stderr}`].filter(Boolean).join('\n').trim();
    session.outputs.set(code.slice(0, 40_000), printed.slice(0, 20_000));
    const notes = [
      result.timed_out ? 'Stopped after 120 seconds.' : result.exit_code !== 0 ? `Ended with exit code ${result.exit_code}.` : '',
      result.made.length ? `Files given to the user: ${result.made.map((file) => file.name).join(', ')}` : '',
      result.skipped.length ? `Left out, too many or too large: ${result.skipped.join(', ')}` : '',
    ].filter(Boolean);
    return { text: [printed.slice(0, RESULT_CHARS) || (notes.length ? '' : 'The program printed nothing.'), ...notes].filter(Boolean).join('\n\n'), isError: result.timed_out || result.exit_code !== 0 };
  }
  private async viewFile(session: ToolSession, name: string, first: number): Promise<ToolResult> {
    const file = await this.workspace.find(session.answer, name);
    if (file.kind === 'image') return { text: file.name, images: [{ data: await this.workspace.read(file), type: file.media_type }] };
    const images: Array<{ data: Buffer; type: string }> = [];
    let count = 0;
    for (let page = first; page < first + 4; page++) {
      const drawn = await this.workspace.page(file, page);
      if (!drawn) break;
      count = drawn.count;
      images.push({ data: drawn.bytes, type: 'image/png' });
      if (page >= count) break;
    }
    if (!images.length) return refuse(count ? 'There is no such page.' : 'This file cannot be shown as an image.');
    return { text: `${file.name}: page ${first}${images.length > 1 ? ` to ${first + images.length - 1}` : ''} of ${count}`, images };
  }
  private async readFile(session: ToolSession, name: string, offset: number): Promise<ToolResult> {
    const file = await this.workspace.find(session.answer, name), text = await this.workspace.text(file);
    if (text === null) return refuse('This file has no text. A program can work with it.');
    const end = Math.min(text.length, offset + RESULT_CHARS);
    return { text: `${text.slice(offset, end)}${end < text.length ? `\n\n(Goes on at offset ${end} of ${text.length}.)` : ''}` };
  }
  /** Agents read a shared project, and the instructions speak in every later chat: both only with the user's click. */
  private async keep(session: ToolSession, input: { name: string; content?: string; document?: string }): Promise<ToolResult> {
    const { userId } = session.answer, project = await this.projects.get(userId, session.projectId!), store = this.projects.store(userId, project.id), name = projectName(input.name);
    const text = input.content ?? (await this.carried(session, input.document))!.content, replaces = await store.at(name), rules = isInstructions(name);
    if (rules && text.length > INSTRUCTIONS_CHARS) return refuse(`Instructions hold at most ${INSTRUCTIONS_CHARS} characters. Keep the rest in a file of its own.`);
    if (!project.fleet && !rules && !session.foreign) {
      await store.save(name, Buffer.from(text), replaces);
      return { text: replaces ? `Saved; it replaces the ${name} that was there.` : 'Saved.' };
    }
    return this.card(session, {
      kind: 'save_to_project', title: rules ? 'Change the instructions of the project' : `Save ${name} to the project`, text, confirm: 'Save', args: { project: project.id, name, replaces },
      detail: [
        { label: 'Project', value: project.name }, ...(project.fleet ? [{ label: 'Shared with agents', value: project.fleet.title ?? project.fleet.slug ?? '' }] : []), { label: 'File', value: name },
        { label: 'Change', value: replaces ? 'Replaces what is there' : 'New file' },
      ],
    });
  }
  private async remember(session: ToolSession, facts: string[]): Promise<ToolResult> {
    // A page or an agent must not be able to write into every later conversation.
    if (session.foreign)
      return this.card(session, { kind: 'remember', title: facts.length === 1 ? 'Save this to your memory' : `Save ${facts.length} facts to your memory`, detail: [], text: facts.join('\n'), confirm: 'Save', args: { facts } });
    const added = await this.store.remember(session.answer.userId, facts, 'chat', session.projectId ?? null);
    return { text: added === facts.length ? 'Saved.' : `Saved ${added}; the others were known already.` };
  }
  private async forget(session: ToolSession, id: string): Promise<ToolResult> {
    if (session.foreign) return refuse('Nothing can be removed in a conversation that read from the web or from agents. The user can remove it under Memory.');
    const { userId } = session.answer, known = [...(await this.store.memories(userId)), ...(session.projectId ? await this.store.memories(userId, session.projectId) : [])];
    const matches = known.filter((memory) => memory.id.startsWith(id.toLowerCase()));
    if (matches.length !== 1) return refuse('There is no saved fact with this id.');
    await this.store.forget(session.answer.userId, matches[0]!.id);
    return { text: 'Removed.' };
  }

  private agentName(to: string | undefined): string {
    try {
      return this.agents.find(to ?? '').name;
    } catch {
      return short(to) || 'an agent';
    }
  }
  private async ask(session: ToolSession, to: string, question: string): Promise<ToolResult> {
    if (session.asked >= MAX_ASKS) return refuse(`One answer can ask at most ${MAX_ASKS} questions. Wait for the replies.`);
    const agent = this.agents.find(to);
    // An external client carries what it gets out of the fleet, so the user sees the text first.
    if (agent.engine === ENGINE_EXTERNAL) return refuse(`${agent.name} is an external client. Use request_work, so that the user sees what goes out.`);
    session.asked++;
    await this.agents.ask(session.answer.userId, session.answer.conversationId, agent, question);
    const there = agent.presence === 'listening' || agent.presence === 'online';
    return { text: `Sent to ${agent.name}. ${there ? '' : 'The agent is not there right now and gets it when it is back within 24 hours. '}The reply comes into this conversation by itself. Say whom you asked and end your answer; do not wait.` };
  }
  private async schedule(session: ToolSession, input: { name: string; prompt: string; kind: 'once' | 'cron' | 'interval'; at?: string; cron?: string; interval_minutes?: number; research?: boolean; same_chat?: boolean; task?: string; paused?: boolean }): Promise<ToolResult> {
    const { userId } = session.answer, zone = session.timeZone ?? 'UTC';
    const held = input.task ? (await this.tasks.list(userId)).find((task) => task.id.startsWith(input.task!.toLowerCase())) : undefined;
    if (input.task && !held) return refuse('There is no such task. tasks_list shows them.');
    const parsed = taskSchema.safeParse({
      name: input.name, prompt: input.prompt, timing: { kind: input.kind, at: input.at ?? null, cron: input.cron ?? null, interval_minutes: input.interval_minutes ?? null, time_zone: held?.timing.time_zone ?? zone },
      selection: held?.selection ?? null, web_search: held?.web_search ?? true, mode: (input.research ?? held?.mode === 'research') ? 'research' : 'chat', project_id: held ? held.project_id : (session.projectId ?? null),
      same_chat: input.same_chat ?? held?.same_chat ?? false, enabled: !input.paused,
    });
    if (!parsed.success) return refuse(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    const times = upcoming(parsed.data.timing, input.kind === 'once' ? 1 : 3);
    return this.card(session, {
      kind: 'schedule_task', title: `${held ? 'Change' : 'Schedule'} "${input.name}"`, text: input.prompt, confirm: held ? 'Change' : 'Schedule', args: { id: held?.id ?? '', existing: !!held, task: parsed.data },
      detail: [
        input.paused ? { label: 'Paused', value: 'It does not run' } : { label: 'Next', value: times.map((time) => moment(time, parsed.data.timing.time_zone).replace(/ \(.*\)$/, '')).join(' · ') },
        { label: 'Time zone', value: parsed.data.timing.time_zone },
        ...(parsed.data.mode === 'research' ? [{ label: 'Kind', value: 'Research with a report' }] : []),
        { label: 'Result', value: parsed.data.same_chat ? 'Always in one chat' : 'A new chat each time' },
      ],
    });
  }
  private async carried({ answer }: ToolSession, id?: string): Promise<DocumentView | undefined> {
    return id === undefined ? undefined : this.documents.get(answer.userId, (await this.documents.find(answer, id)).id);
  }
  private async card(session: ToolSession, draft: ActionDraft): Promise<ToolResult> {
    if (session.cards >= MAX_CARDS) return refuse(`One answer can prepare at most ${MAX_CARDS} cards.`);
    session.cards++;
    session.show({ type: 'action', action: await this.store.actions.add(session.answer, draft) });
    return { text: 'The user sees the card now. Nothing has happened yet: they decide, also after your answer, and you learn it with the next message. Do not repeat the text of the card.' };
  }
}

/** One JSON-RPC message of MCP's streamable HTTP; null for a notification. */
export async function answerMcp(tools: ChatTools, session: ToolSession, message: unknown): Promise<unknown> {
  const call = message as { id?: string | number; method?: string; params?: Record<string, unknown> };
  if (call?.id === undefined || call.id === null) return null;
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: call.id, result });
  switch (call.method) {
    case 'initialize':
      return reply({ protocolVersion: call.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'iris', version: '1' } });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: tools.list(session) });
    case 'tools/call': {
      const result = await tools.call(session, String(call.params?.name ?? ''), call.params?.arguments ?? {}).catch(() => refuse('The tool failed.'));
      const images = (result.images ?? []).map(({ data, type }) => ({ type: 'image', data: data.toString('base64'), mimeType: type }));
      return reply({ content: [{ type: 'text', text: result.text }, ...images], isError: result.isError === true });
    }
    default:
      return { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Method not found' } };
  }
}
