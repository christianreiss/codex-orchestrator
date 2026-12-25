/**
 * Web search on the emulated OpenAI-wire sources: the Responses tool
 * `web_search` and the Chat Completions `web_search_options`, run by the
 * backend CLI's own search (Claude `WebSearch`, Codex `web_search`).
 *
 * Like the Messages side (`anthropic-web-search.ts`) every option the CLI
 * cannot honor is a 400, never silently dropped. `search_context_size` is a
 * hint about cost and depth without a contract, so it is accepted without
 * effect. The CLIs name no source per statement: a citation annotation is made
 * from each Markdown link the answer itself contains.
 */
import { ApiError } from '../../http/errors.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_LABELS, type Engine } from '../../util/engine.js';
import type { RunnerWebSearch, WebSearchPolicy } from '../anthropic-web-search.js';
import { WEB_SEARCH_MAX_DOMAINS } from '../anthropic-web-search.js';
import { toolCallId } from '../gateway-tools/protocol.js';

type Obj = Record<string, unknown>;

const TOOL_TYPES = new Set(['web_search', 'web_search_2025_08_26', 'web_search_preview', 'web_search_preview_2025_03_11']);
const LOCATION_KEYS = ['country', 'region', 'city', 'timezone'] as const;

const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

export const isSearchTool = (tool: unknown): boolean => isObj(tool) && TOOL_TYPES.has(String(tool.type));

function refuse(message: string, param: string, code = 'unsupported_tool_option'): ApiError {
  return new ApiError(`${param}: ${message}`, { status: 400, code, type: 'invalid_request_error', param });
}

function assertSearchBackend(engine: Engine, param: string): void {
  if (engine === ENGINE_CLAUDE || engine === ENGINE_CODEX) return;
  throw refuse(`Web search runs on the Codex and Claude backends only; ${ENGINE_LABELS[engine]} answers this request.`, param, 'tools_not_supported');
}

function location(value: unknown, engine: Engine, param: string): WebSearchPolicy['user_location'] {
  if (value === undefined || value === null) return undefined;
  if (!isObj(value)) throw refuse('Input should be an object.', param, 'invalid_tool');
  const out = Object.fromEntries(LOCATION_KEYS.flatMap((key) => (typeof value[key] === 'string' && value[key] ? [[key, value[key]]] : [])));
  if (Object.keys(out).length === 0) return undefined;
  if (engine !== ENGINE_CODEX) throw refuse('The Claude backend cannot localize web search results.', param);
  return out;
}

function assertKnownKeys(value: Obj, known: readonly string[], param: string): void {
  const unknown = Object.keys(value).find((key) => !known.includes(key) && value[key] !== null);
  if (unknown) throw refuse('Not supported on this backend.', `${param}.${unknown}`);
}

/** The search policy of a Responses `web_search` tool. */
export function searchToolPolicy(tool: Obj, engine: Engine, param: string): WebSearchPolicy {
  assertSearchBackend(engine, param);
  assertKnownKeys(tool, ['type', 'search_context_size', 'user_location', 'filters'], param);
  const policy: WebSearchPolicy = {};
  const at = location(tool.user_location, engine, `${param}.user_location`);
  if (at) policy.user_location = at;
  if (isObj(tool.filters)) {
    assertKnownKeys(tool.filters, ['allowed_domains'], `${param}.filters`);
    const domains = tool.filters.allowed_domains;
    if (domains !== undefined && domains !== null) {
      const valid = Array.isArray(domains) && domains.length > 0 && domains.length <= WEB_SEARCH_MAX_DOMAINS &&
        domains.every((entry) => typeof entry === 'string' && entry.trim() !== '' && entry.length <= 253 && !entry.includes('://'));
      if (!valid) throw refuse(`Provide 1 to ${WEB_SEARCH_MAX_DOMAINS} bare domains without a scheme.`, `${param}.filters.allowed_domains`, 'invalid_tool');
      policy.allowed_domains = (domains as string[]).map((entry) => entry.trim());
    }
  }
  return policy;
}

/** The search policy of a Chat Completions body with `web_search_options`, or null. */
export function chatSearchPolicy(payload: Obj, engine: Engine): WebSearchPolicy | null {
  const options = payload.web_search_options;
  if (options === undefined || options === null) return null;
  if (!isObj(options)) throw refuse('Input should be an object.', 'web_search_options', 'invalid_tool');
  assertSearchBackend(engine, 'web_search_options');
  assertKnownKeys(options, ['search_context_size', 'user_location'], 'web_search_options');
  const where = isObj(options.user_location) ? options.user_location.approximate : options.user_location;
  const at = location(where, engine, 'web_search_options.user_location');
  return at ? { user_location: at } : {};
}

/** The text of a search turn: all of it, and the part written after the last search. */
export function searchText(transcript: RunnerWebSearch, output: string): { text: string; tail: string } {
  const texts = (blocks: RunnerWebSearch['content']) =>
    blocks.flatMap((block) => (block.type === 'text' && block.text.trim() !== '' ? [block.text] : [])).join('\n\n');
  const last = transcript.content.findLastIndex((block) => block.type === 'web_search');
  const text = texts(transcript.content) || output;
  return { text, tail: texts(transcript.content.slice(last + 1)) || text };
}

export interface WebSearchCallItem {
  id: string;
  type: 'web_search_call';
  status: 'completed' | 'failed';
  action: { type: 'search'; query: string; queries?: string[]; sources?: Array<{ type: 'url'; url: string }> };
}

/** Responses output items of the searches that ran. */
export function searchCallItems(transcript: RunnerWebSearch): WebSearchCallItem[] {
  return transcript.content.flatMap((block) => {
    if (block.type !== 'web_search') return [];
    const sources = (block.results ?? []).filter((hit) => typeof hit?.url === 'string').map((hit) => ({ type: 'url' as const, url: hit.url }));
    return [{
      id: toolCallId('ws_'),
      type: 'web_search_call' as const,
      status: block.error_code ? ('failed' as const) : ('completed' as const),
      action: { type: 'search' as const, query: typeof block.query === 'string' ? block.query : '', ...(block.queries?.length ? { queries: block.queries } : {}), ...(sources.length > 0 ? { sources } : {}) },
    }];
  });
}

export interface UrlCitation {
  start_index: number;
  end_index: number;
  url: string;
  title: string;
}

const MARKDOWN_LINK = /\[([^\]\n]{1,500})\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;

/** The web links an answer cites, by their position in the text. */
export function urlCitations(text: string): UrlCitation[] {
  return [...text.matchAll(MARKDOWN_LINK)].map((match) => ({
    start_index: match.index,
    end_index: match.index + match[0].length,
    url: match[2]!,
    title: match[1]!,
  }));
}
