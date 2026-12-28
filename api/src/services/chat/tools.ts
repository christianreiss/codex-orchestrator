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
import { MAX_ASKS, MAX_CARDS, MAX_FACTS, MEMORY_CHARS, type Action } from './contracts.js';
import type { ChatKnowledge } from './knowledge.js';
import type { ChatRunner } from './runner.js';
import type { ChatStore } from './store.js';

export interface ToolSession {
  /** The answer being written: its run, conversation and user. */
  answer: { id: string; conversationId: string; userId: number };
  memory: boolean;
  signal: AbortSignal;
  /** Addresses the user or an agent wrote, a search returned or an opened page linked to (`linkKey`). */
  links: Set<string>;
  /** The turn has read something from the web. */
  sawWeb: boolean;
  /** The conversation holds text of somebody other than the user: a page, a search or an agent. */
  foreign: boolean;
  asked: number;
  cards: number;
  show(action: Action): void;
}
export interface ToolResult {
  text: string;
  isError?: boolean;
}

const LINK = /https?:\/\/[^\s<>"'`\\]+/gi;
const DOMAIN = /(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?![\w@-]|\.\w)/gi;

/** One spelling per address: without scheme, fragment and closing slash. Null for anything not http(s). */
export function linkKey(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return `${url.host}${url.pathname.replace(/\/$/, '')}${url.search}`;
  } catch {
    return null;
  }
}
/** Every address written out in a text. Trailing punctuation belongs to the sentence. */
export function linksIn(text: string, options: { domains?: boolean } = {}): string[] {
  const found = [...text.matchAll(LINK)].flatMap(([match]) => {
    const bare = match.replace(/[.,;:!?*_~\]]+$/, '');
    // Markdown closes an address with ")", some addresses contain one.
    return bare.endsWith(')') && !bare.includes('(') ? [bare.slice(0, -1).replace(/[.,;:!?]+$/, '')] : [bare];
  });
  const sites = options.domains ? [...text.replace(LINK, ' ').matchAll(DOMAIN)].map(([match]) => `https://${match}`) : [];
  return [...found, ...sites].flatMap((link) => linkKey(link) ?? []);
}

/** Room for a tool's answer. */
const RESULT_CHARS = 60_000;
/** Below the bus's 32 KiB, with room for the header the server writes. */
const MESSAGE_CHARS = 20_000;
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
const line = (max: number) => z.string().trim().min(1).max(max);

export class ChatTools {
  private readonly sessions = new Map<string, ToolSession>();
  private readonly tools: Record<string, Tool>;
  constructor(
    private readonly store: ChatStore,
    private readonly runner: ChatRunner,
    private readonly agents: ChatAgents,
    knowledge: ChatKnowledge,
  ) {
    const memory = (session: ToolSession) => session.memory, bus = () => agents.enabled();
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
        description: 'The agents of the fleet: name, engine, host, presence and what they work on. Also the hosts where start_agent can start one.',
        input: z.object({ name: z.string().max(96).optional().describe('Part of a name'), offline: z.boolean().optional().describe('Also those that are not there right now') }).strict(),
        needs: 'agent_messaging.read',
        on: bus,
        label: () => 'Looked up the agents',
        run: async ({ name, offline }, { answer }) =>
          data({ agents: (await agents.list(answer.userId, { name, offline: offline ?? false })).map(({ id: _id, ...agent }) => agent), start_hosts: (await agents.hosts()).map(({ id: _id, ...host }) => host) }),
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
        input: z.object({ to: line(96).describe('The name of the agent'), task: line(MESSAGE_CHARS).describe('Complete in itself: goal, limits, how to tell it is done') }).strict(),
        needs: 'agent_messaging.manage',
        on: bus,
        label: ({ to }) => `Prepared a task for ${this.agentName(to)}`,
        run: async ({ to, task }, session) => {
          const agent = agents.find(to);
          return this.card(session, {
            kind: 'request_work', title: `Give ${agent.name} a task`, text: task, confirm: 'Send task', args: { to: agent.id },
            detail: [{ label: 'Agent', value: `${agent.name} (${agent.engine})` }, { label: 'Host', value: agent.host }, ...(agent.task ? [{ label: 'Working on', value: agent.task }] : []), { label: 'Presence', value: agent.presence }],
          });
        },
      }),
      start_agent: tool({
        description: 'Prepare a new agent on a host, with a task. The user sees a card and decides. Prefer an agent that already works on the matter.',
        input: z.object({
          host: line(255).describe('A host from agents_list, start_hosts'), engine: z.enum(['claude', 'codex', 'grok', 'kimi']),
          title: line(120).describe('A few words'), task: line(MESSAGE_CHARS).describe('Complete in itself: goal, limits, how to tell it is done'),
          directory: z.string().trim().max(1024).startsWith('/').optional().describe('Absolute working directory; the host has a default'),
        }).strict(),
        needs: 'agent_messaging.manage',
        on: bus,
        label: ({ host }) => `Prepared a new agent on ${short(host)}`,
        run: async (input, session) => {
          const hosts = await agents.hosts(), wanted = input.host.toLowerCase();
          const matches = hosts.filter((host) => host.name.toLowerCase() === wanted || host.name.toLowerCase().split('.')[0] === wanted);
          if (matches.length !== 1) return refuse(`No agent can be started on "${input.host}". Possible hosts: ${hosts.map((host) => host.name).join(', ') || 'none'}.`);
          const [host] = matches as [(typeof hosts)[number]], directory = input.directory ?? host.directory;
          if (!host.engines.includes(input.engine)) return refuse(`${host.name} can start: ${host.engines.join(', ')}.`);
          return this.card(session, {
            kind: 'start_agent', title: `Start an agent on ${host.name}`, text: input.task, confirm: 'Start agent',
            args: { hostId: host.id, engine: input.engine, directory: input.directory ?? null, title: input.title },
            detail: [{ label: 'Host', value: host.name }, { label: 'Engine', value: input.engine }, { label: 'Title', value: input.title }, ...(directory ? [{ label: 'Directory', value: directory }] : [])],
          });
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
  names(session: Pick<ToolSession, 'memory'> & { answer: { userId: number } }): string[] {
    const role = this.store.owner.state.snapshot().table('adminUsers').get(session.answer.userId)?.accessLevel ?? '';
    return Object.keys(this.tools).filter((name) => {
      const { needs, on } = this.tools[name]!;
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
    return { text: `Address: ${page.url}\nTitle: ${page.title}\n\n${page.text}${page.truncated ? '\n\n(The page goes on; only its beginning is shown.)' : ''}` };
  }
  private async remember(session: ToolSession, facts: string[]): Promise<ToolResult> {
    // A page or an agent must not be able to write into every later conversation.
    if (session.foreign)
      return this.card(session, { kind: 'remember', title: facts.length === 1 ? 'Save this to your memory' : `Save ${facts.length} facts to your memory`, detail: [], text: facts.join('\n'), confirm: 'Save', args: { facts } });
    const added = await this.store.remember(session.answer.userId, facts, 'chat');
    return { text: added === facts.length ? 'Saved.' : `Saved ${added}; the others were known already.` };
  }
  private async forget(session: ToolSession, id: string): Promise<ToolResult> {
    if (session.foreign) return refuse('Nothing can be removed in a conversation that read from the web or from agents. The user can remove it under Memory.');
    const matches = (await this.store.memories(session.answer.userId)).filter((memory) => memory.id.startsWith(id.toLowerCase()));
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
  private async card(session: ToolSession, draft: ActionDraft): Promise<ToolResult> {
    if (session.cards >= MAX_CARDS) return refuse(`One answer can prepare at most ${MAX_CARDS} cards.`);
    session.cards++;
    session.show(await this.store.actions.add(session.answer, draft));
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
      return reply({ content: [{ type: 'text', text: result.text }], isError: result.isError === true });
    }
    default:
      return { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Method not found' } };
  }
}
