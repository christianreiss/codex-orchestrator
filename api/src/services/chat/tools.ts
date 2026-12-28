/**
 * The tools a chat turn has, served to its CLI over MCP (`/internal/chat/mcp`).
 * A turn gets a random token that is valid only while it runs and names the
 * user, so nothing else on the API is reachable with it.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { sha256Hex } from '../../security/hash.js';
import { MEMORY_CHARS } from './contracts.js';
import type { ChatRunner } from './runner.js';
import type { ChatStore } from './store.js';

export interface ToolSession {
  userId: number;
  memory: boolean;
  signal: AbortSignal;
  /** Addresses the user wrote, a search returned or an opened page linked to (`linkKey`). */
  links: Set<string>;
  /** The turn has read something from the web. */
  sawWeb: boolean;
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

const TOOLS = {
  open_page: {
    description: 'Read a web page (HTML, text or PDF) as text. Only addresses from the user, from a search in this conversation, or linked on a page opened here.',
    input: z.object({ url: z.string().max(4000) }),
    schema: { type: 'object', properties: { url: { type: 'string', description: 'The full address' } }, required: ['url'], additionalProperties: false },
  },
  remember: {
    description: 'Save one lasting fact or preference of the user for later conversations.',
    input: z.object({ text: z.string().trim().min(1).max(MEMORY_CHARS) }),
    schema: { type: 'object', properties: { text: { type: 'string', maxLength: MEMORY_CHARS, description: 'One short sentence' } }, required: ['text'], additionalProperties: false },
  },
  forget: {
    description: 'Remove a saved fact that is no longer true, by the id in brackets.',
    input: z.object({ id: z.string().min(8).max(36) }),
    schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
} as const;
type ToolName = keyof typeof TOOLS;

export class ChatTools {
  private readonly sessions = new Map<string, ToolSession>();
  constructor(
    private readonly store: ChatStore,
    private readonly runner: ChatRunner,
  ) {}

  open(session: ToolSession): { token: string; names: string[]; close(): void } {
    const token = randomBytes(32).toString('base64url'), key = sha256Hex(token);
    this.sessions.set(key, session);
    return { token, names: this.names(session), close: () => void this.sessions.delete(key) };
  }
  session(token: string): ToolSession | undefined {
    return token ? this.sessions.get(sha256Hex(token)) : undefined;
  }
  private names(session: ToolSession): ToolName[] {
    return session.memory ? ['open_page', 'remember', 'forget'] : ['open_page'];
  }
  list(session: ToolSession) {
    return this.names(session).map((name) => ({ name, description: TOOLS[name].description, inputSchema: TOOLS[name].schema }));
  }
  async call(session: ToolSession, name: string, args: unknown): Promise<ToolResult> {
    if (session.signal.aborted || !this.store.allowed(session.userId)) return refuse('This chat has ended.');
    const known = this.names(session).find((tool) => tool === name);
    if (!known) return refuse('There is no such tool.');
    const input = TOOLS[known].input.safeParse(args);
    if (!input.success) return refuse(`Invalid input: ${input.error.issues[0]?.message ?? 'unknown'}`);
    if (known === 'open_page') return this.openPage(session, (input.data as { url: string }).url);
    if (known === 'remember') return this.remember(session, (input.data as { text: string }).text);
    return this.forget(session, (input.data as { id: string }).id);
  }

  private async openPage(session: ToolSession, url: string): Promise<ToolResult> {
    const key = linkKey(url);
    if (!key || !session.links.has(key))
      return refuse('This address was not given by the user, found by a search or linked on an opened page. Search for the page, or ask the user for the address.');
    session.sawWeb = true;
    const page = await this.runner.fetchPage(url, session.signal);
    if ('error' in page) return refuse(page.error);
    const final = linkKey(page.url);
    for (const link of [...(final ? [final] : []), ...linksIn(page.text)]) session.links.add(link);
    return { text: `Address: ${page.url}\nTitle: ${page.title}\n\n${page.text}${page.truncated ? '\n\n(The page goes on; only its beginning is shown.)' : ''}` };
  }
  private async remember(session: ToolSession, text: string): Promise<ToolResult> {
    // A page must not be able to write into every later conversation.
    if (session.sawWeb) return refuse('Nothing can be saved in an answer that read from the web. Offer to save it when the user writes again.');
    const known = await this.store.memories(session.userId);
    if (known.some((memory) => memory.text === text)) return { text: 'Already saved.' };
    await this.store.remember(session.userId, text, 'chat');
    return { text: 'Saved.' };
  }
  private async forget(session: ToolSession, id: string): Promise<ToolResult> {
    if (session.sawWeb) return refuse('Nothing can be removed in an answer that read from the web.');
    const matches = (await this.store.memories(session.userId)).filter((memory) => memory.id.startsWith(id.toLowerCase()));
    if (matches.length !== 1) return refuse('There is no saved fact with this id.');
    await this.store.forget(session.userId, matches[0]!.id);
    return { text: 'Removed.' };
  }
}
const refuse = (text: string): ToolResult => ({ text, isError: true });

/** The activity line of a tool call. */
export function toolLabel(name: string, input: unknown): string {
  const value = (input ?? {}) as { url?: unknown; text?: unknown };
  if (name === 'open_page') {
    const host = typeof value.url === 'string' ? linkKey(value.url)?.split('/')[0] : undefined;
    return host ? `Read ${host.replace(/^www\./, '')}` : 'Read a page';
  }
  if (name === 'remember') return typeof value.text === 'string' ? `Saved to memory: ${value.text.slice(0, 200)}` : 'Saved to memory';
  if (name === 'forget') return 'Removed from memory';
  return name;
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
