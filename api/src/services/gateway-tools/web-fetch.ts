/**
 * The Messages API web fetch server tool on the emulated `/anthropic/v1`
 * source, for every backend engine.
 *
 * No CLI fetches a page the way the API's tool does, so the gateway runs it:
 * the model asks for a page in the gateway tool protocol (`protocol.ts`), the
 * chat runner loads it (`runner/chat_fetch.py`: public addresses only, every
 * redirect and every DNS answer checked again), and the model goes on with the
 * text (`anthropic-turn.ts`). The client gets the API's own blocks:
 * `server_tool_use` and `web_fetch_tool_result`.
 *
 * Like the API's tool it opens only addresses that already stand in the
 * conversation (user text, tool results, search hits, opened pages), so a page
 * or a prompt cannot make the model send data out in an address it made up.
 *
 * A failure is an `error_code` in the result and never fails the request; a
 * server without a chat runner answers `unavailable`. Not honored, documented
 * in `docs/interface-api.md`: `citations` (answers carry none), `use_cache`
 * (nothing is cached) and dynamic filtering (every fetch is a direct call).
 * A PDF arrives as its text.
 */
import { ApiError } from '../../http/errors.js';
import { linkKey, linksIn } from '../../util/links.js';
import type { ChatRunner, FetchedPage } from '../chat/runner.js';
import type { GatewayTool } from './protocol.js';

export const WEB_FETCH_TOOL_NAME = 'web_fetch';
export const WEB_FETCH_TOOL_TYPES = ['web_fetch_20250910', 'web_fetch_20260209', 'web_fetch_20260309', 'web_fetch_20260318'] as const;
const TOOL_KEYS = new Set([
  'type', 'name', 'max_uses', 'allowed_domains', 'blocked_domains', 'url_sources', 'citations', 'max_content_tokens',
  'allowed_callers', 'cache_control', 'use_cache', 'response_inclusion',
]);
const MAX_URL_CHARS = 2_000;
/** The estimate `count_tokens` uses. */
const CHARS_PER_TOKEN = 4;
const FETCH_TIMEOUT_MS = 45_000;

export type WebFetchError =
  | 'invalid_tool_input' | 'url_too_long' | 'url_not_allowed' | 'url_not_in_prior_context'
  | 'url_not_accessible' | 'max_uses_exceeded' | 'unavailable';

export interface WebFetchToolResultBlock {
  type: 'web_fetch_tool_result';
  tool_use_id: string;
  content:
    | {
      type: 'web_fetch_result';
      url: string;
      content: { type: 'document'; source: { type: 'text'; media_type: 'text/plain'; data: string }; title: string | null; citations: null };
      retrieved_at: string;
    }
    | { type: 'web_fetch_tool_result_error'; error_code: WebFetchError };
}

type SourceFilter = (tool: string) => boolean;

export interface WebFetchPolicy {
  maxUses: number;
  maxChars: number;
  allowed: string[] | null;
  blocked: string[];
  sources: { user: boolean; client: SourceFilter; server: SourceFilter };
}

export const WEB_FETCH_TOOL: GatewayTool = {
  name: WEB_FETCH_TOOL_NAME,
  description:
    'Opens one web page or PDF and returns its text. It opens only addresses that already appear in this conversation: from the user, a tool result, a web search or an opened page. Use the exact address.',
  schema: { type: 'object', properties: { url: { type: 'string', description: 'The full address, with https://' } }, required: ['url'] },
};

export function isWebFetchTool(tool: unknown): boolean {
  const type = tool && typeof tool === 'object' ? (tool as Record<string, unknown>).type : undefined;
  return typeof type === 'string' && (WEB_FETCH_TOOL_TYPES as readonly string[]).includes(type);
}

function invalid(message: string, param: string): ApiError {
  return new ApiError(`${param}: ${message}`, { status: 400, code: 'invalid_tool', type: 'invalid_request_error', param });
}

/** The policy of a `web_fetch` tool definition; throws the 400 of a definition the API refuses too. */
export function webFetchPolicy(raw: unknown, at: string): WebFetchPolicy {
  const tool = raw as Record<string, unknown>;
  const unknown = Object.keys(tool).find((key) => !TOOL_KEYS.has(key));
  if (unknown) throw invalid('Extra inputs are not permitted.', `${at}.${unknown}`);
  if (tool.name !== WEB_FETCH_TOOL_NAME) throw invalid(`The web fetch tool must be named "${WEB_FETCH_TOOL_NAME}".`, `${at}.name`);
  const allowed = domains(tool.allowed_domains, `${at}.allowed_domains`);
  const blocked = domains(tool.blocked_domains, `${at}.blocked_domains`);
  if (allowed && blocked) throw invalid('Use allowed_domains or blocked_domains, not both.', at);
  const sources = (tool.url_sources ?? {}) as Record<string, unknown>;
  if (typeof sources !== 'object' || Array.isArray(sources)) throw invalid('Input should be an object.', `${at}.url_sources`);
  return {
    maxUses: count(tool.max_uses, `${at}.max_uses`) ?? Number.POSITIVE_INFINITY,
    maxChars: (count(tool.max_content_tokens, `${at}.max_content_tokens`) ?? Number.POSITIVE_INFINITY) * CHARS_PER_TOKEN,
    allowed,
    blocked: blocked ?? [],
    sources: {
      user: sourceFilter(sources.user_input, `${at}.url_sources.user_input`)(''),
      client: sourceFilter(sources.client_tool_results, `${at}.url_sources.client_tool_results`),
      server: sourceFilter(sources.server_tool_results, `${at}.url_sources.server_tool_results`),
    },
  };
}

function count(value: unknown, param: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw invalid('Input should be an integer greater than 0.', param);
  return value;
}

function domains(value: unknown, param: string): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0) throw invalid('Provide at least one domain.', param);
  return value.map((entry, i) => {
    if (typeof entry !== 'string' || entry.trim() === '' || entry.includes('://')) throw invalid('Use a bare domain with an optional path, without a scheme.', `${param}.${i}`);
    return entry.trim().toLowerCase().replace(/\/$/, '');
  });
}

function sourceFilter(value: unknown, param: string): SourceFilter {
  if (value === undefined || value === null) return () => true;
  const { type, tools } = value as { type?: unknown; tools?: unknown };
  if (type === 'all') return () => true;
  if (type === 'none') return () => false;
  if ((type !== 'only' && type !== 'except') || !Array.isArray(tools)) throw invalid('Use the type "all", "none", "only" or "except", the last two with tools.', param);
  const names = new Set(tools.map((tool) => (tool as { name?: unknown } | null)?.name));
  return (tool) => names.has(tool) === (type === 'only');
}

/** `example.com/docs` covers that path on the domain and its subdomains. */
function covers(entry: string, url: URL): boolean {
  const slash = entry.indexOf('/');
  const host = slash === -1 ? entry : entry.slice(0, slash), path = slash === -1 ? '' : entry.slice(slash);
  return (url.hostname === host || url.hostname.endsWith(`.${host}`)) && (path === '' || url.pathname === path || url.pathname.startsWith(`${path}/`));
}

type Block = Record<string, unknown>;
const blocksOf = (content: unknown): Block[] =>
  Array.isArray(content) ? content.filter((block): block is Block => !!block && typeof block === 'object') : [];

/** Loads a page, or says which of the API's error codes it ended with. */
export type LoadPage = (url: string, signal: AbortSignal) => Promise<FetchedPage | { code: WebFetchError }>;

/** Pages through the chat runner; without one configured every fetch is `unavailable`. */
export const pagesOf = (runner: Pick<ChatRunner, 'fetchPage'>): LoadPage => async (url, signal) => {
  const page = await runner.fetchPage(url, signal);
  return 'error' in page ? { code: page.refused ? 'url_not_allowed' : 'url_not_accessible' } : page;
};

/** The fetches of one request: which addresses it may open, and how many are left. */
export class WebFetcher {
  /** Pages opened, for `usage.server_tool_use`. */
  requests = 0;
  private asked = 0;
  private readonly known = new Set<string>();

  constructor(private readonly policy: WebFetchPolicy, messages: unknown, private readonly load: LoadPage) {
    const names = new Map<unknown, string>();
    for (const message of blocksOf(messages)) {
      const user = message.role === 'user';
      // `max_uses` counts for a whole turn, which client tool results continue.
      if (user && !blocksOf(message.content).some((block) => block.type === 'tool_result')) this.asked = 0;
      if (user && typeof message.content === 'string') this.learnUser(message.content);
      for (const block of blocksOf(message.content)) {
        if (block.type === 'tool_use') names.set(block.id, String(block.name));
        else if (block.type === 'server_tool_use' && block.name === WEB_FETCH_TOOL_NAME) this.asked++;
        else if (block.type === 'text' && user) this.learnUser(String(block.text ?? ''));
        else if (block.type === 'tool_result' && policy.sources.client(names.get(block.tool_use_id) ?? ''))
          this.learn(typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? ''));
      }
      if (!user) this.learnResults(blocksOf(message.content));
    }
  }

  private learnUser(text: string): void {
    if (this.policy.sources.user) for (const link of linksIn(text, { domains: true })) this.known.add(link);
  }
  private learn(text: string): void {
    for (const link of linksIn(text)) this.known.add(link);
  }
  /** Addresses of search hits and opened pages, from the history or from this turn. */
  learnResults(blocks: readonly object[]): void {
    for (const block of blocks as readonly Block[]) {
      if (block.type === 'web_search_tool_result' && this.policy.sources.server('web_search'))
        for (const hit of blocksOf(block.content)) this.learn(String(hit.url ?? ''));
      const page = block.type === 'web_fetch_tool_result' && this.policy.sources.server(WEB_FETCH_TOOL_NAME) ? (block.content as Block | null) : null;
      if (page?.type === 'web_fetch_result') this.learn(`${String(page.url ?? '')} ${fetchedText(page)}`);
    }
  }

  private permitted(address: string): boolean {
    const url = new URL(address);
    return this.policy.allowed ? this.policy.allowed.some((entry) => covers(entry, url)) : !this.policy.blocked.some((entry) => covers(entry, url));
  }

  async open(input: Record<string, unknown>, signal: AbortSignal): Promise<WebFetchToolResultBlock['content']> {
    const failed = (error_code: WebFetchError) => ({ type: 'web_fetch_tool_result_error' as const, error_code });
    if (++this.asked > this.policy.maxUses) return failed('max_uses_exceeded');
    const address = typeof input.url === 'string' ? input.url.trim() : '', key = linkKey(address);
    if (!key) return failed('invalid_tool_input');
    if (address.length > MAX_URL_CHARS) return failed('url_too_long');
    if (!this.known.has(key)) return failed('url_not_in_prior_context');
    if (!this.permitted(address)) return failed('url_not_allowed');
    let page: Awaited<ReturnType<LoadPage>>;
    try {
      page = await this.load(address, AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]));
    } catch {
      signal.throwIfAborted();
      return failed('unavailable');
    }
    if ('code' in page) return failed(page.code);
    // A redirect can leave the allowed domains; its text is dropped then.
    if (!this.permitted(page.url)) return failed('url_not_allowed');
    this.requests++;
    const content = {
      type: 'web_fetch_result' as const,
      url: page.url,
      content: { type: 'document' as const, source: { type: 'text' as const, media_type: 'text/plain' as const, data: page.text.slice(0, this.policy.maxChars) }, title: page.title || null, citations: null },
      retrieved_at: new Date().toISOString(),
    };
    this.learnResults([{ type: 'web_fetch_tool_result', content }]);
    return content;
  }
}

function fetchedText(result: Block): string {
  const source = (result.content as Block | null | undefined)?.source as Block | null | undefined;
  return source?.type === 'text' && typeof source.data === 'string' ? source.data : '';
}

const ERROR_TEXT: Record<string, string> = {
  invalid_tool_input: 'This is not a web address.',
  url_too_long: 'This address is too long.',
  url_not_allowed: 'This address may not be opened.',
  url_not_in_prior_context: 'This address does not appear in the conversation. Open only addresses from the user, a tool result, a search or an opened page.',
  url_not_accessible: 'The page could not be loaded.',
  max_uses_exceeded: 'No more pages can be opened for this request. Answer with what you have.',
};

/** A fetch result as the model reads it, from this turn or from an earlier one of the history. */
export function webFetchResultText(content: unknown): { text: string; isError: boolean } {
  const result = (content ?? {}) as Block;
  if (result.type !== 'web_fetch_result') return { text: ERROR_TEXT[String(result.error_code)] ?? 'The page could not be opened.', isError: true };
  const title = (result.content as Block | null | undefined)?.title;
  const text = fetchedText(result) || '(No text: the page was read as a file.)';
  return { text: `Address: ${String(result.url ?? '')}\n${typeof title === 'string' && title ? `Title: ${title}\n` : ''}\n${text}`, isError: false };
}

/** Prompt text for an opened page of an earlier assistant turn, for a request that offers no tools. Null for any other block. */
export function webFetchHistoryText(part: Record<string, unknown>): string | null {
  if (part.type === 'server_tool_use' && part.name === WEB_FETCH_TOOL_NAME)
    return `[web_fetch: ${JSON.stringify((part.input as Record<string, unknown> | null | undefined)?.url ?? '')}]`;
  return part.type === 'web_fetch_tool_result' ? `[web_fetch result:\n${webFetchResultText(part.content).text}]` : null;
}
