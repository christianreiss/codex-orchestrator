/**
 * The Messages API web search server tool on the emulated `/anthropic/v1`
 * surface (operator decision 2026-11-29).
 *
 * Without a provider API key there is no server tool to forward to, but the
 * Claude subscription backend's CLI has a native WebSearch tool that runs the
 * provider's own web search on the subscription credential. The runner runs
 * the turn with only that tool, bounded by the request's tool definition
 * (`runner/websearch.py`), and this module maps its transcript back onto the
 * Messages API blocks: `server_tool_use` + `web_search_tool_result`, text in
 * between, `usage.server_tool_use.web_search_requests`.
 *
 * One request rule for the route handler and the fallback readiness check
 * (`emulatedWebSearch`), so the two can never disagree about which requests
 * the emulated path takes. Everything it cannot honor is a 400, never a
 * silently dropped option:
 *  - any other server tool (`tools_not_supported`); custom tools beside the
 *    search run through the gateway tool protocol (`gateway-tools/anthropic.ts`);
 *  - a backend other than Claude (the CLIs of Codex, Grok and Kimi have no
 *    such tool on this transport);
 *  - `user_location` (the CLI's WebSearch has no location input);
 *  - `allowed_callers` without `"direct"` (dynamic filtering runs search from
 *    code execution, which the CLI does not offer; the default of the
 *    `_20260209`+ versions is answered as a direct call);
 *  - a forcing `tool_choice` (`any` / `tool`) and `disable_parallel_tool_use`.
 *
 * Synthesized, documented in `docs/interface-api.md`: `encrypted_content` is
 * empty and `page_age` null (the CLI exposes title and URL only), text blocks
 * carry no `citations` (sources stay markdown links in the text), and a
 * search the CLI did not report an id for gets a fresh `srvtoolu_` id.
 */
import { randomBytes } from 'node:crypto';
import { ApiError } from '../http/errors.js';
import { ENGINE_CLAUDE, ENGINE_LABELS, type Engine } from '../util/engine.js';

export const WEB_SEARCH_TOOL_NAME = 'web_search';
export const WEB_SEARCH_TOOL_TYPES = ['web_search_20250305', 'web_search_20260209', 'web_search_20260318'] as const;
/** The runner protocol this API understands (`runner/websearch.py` `PROTOCOL`). */
export const RUNNER_WEB_SEARCH_PROTOCOL = 1;
/** The runner's own bounds (`runner/websearch.py`). */
export const WEB_SEARCH_MAX_USES_LIMIT = 50;
export const WEB_SEARCH_MAX_DOMAINS = 64;

/** What the runner enforces for one request. */
export interface WebSearchPolicy {
  max_uses?: number;
  allowed_domains?: string[];
  blocked_domains?: string[];
  /** Codex backend only. */
  user_location?: { country?: string; region?: string; city?: string; timezone?: string };
}

export interface WebSearchResultBlock {
  type: 'web_search_result';
  url: string;
  title: string;
  encrypted_content: string;
  page_age: string | null;
}

export type ServerToolUseBlock = { type: 'server_tool_use'; id: string } & (
  | { name: typeof WEB_SEARCH_TOOL_NAME; input: { query: string } }
  | { name: 'web_fetch'; input: { url: string } }
);

export interface WebSearchToolResultBlock {
  type: 'web_search_tool_result';
  tool_use_id: string;
  content: WebSearchResultBlock[] | { type: 'web_search_tool_result_error'; error_code: string };
}

const TOOL_KEYS: Record<(typeof WEB_SEARCH_TOOL_TYPES)[number], ReadonlySet<string>> = {
  web_search_20250305: new Set(['type', 'name', 'max_uses', 'allowed_domains', 'blocked_domains', 'user_location', 'allowed_callers', 'cache_control']),
  web_search_20260209: new Set(['type', 'name', 'max_uses', 'allowed_domains', 'blocked_domains', 'user_location', 'allowed_callers', 'cache_control']),
  web_search_20260318: new Set(['type', 'name', 'max_uses', 'allowed_domains', 'blocked_domains', 'user_location', 'allowed_callers', 'cache_control', 'response_inclusion']),
};

function isWebSearchType(value: unknown): value is (typeof WEB_SEARCH_TOOL_TYPES)[number] {
  return typeof value === 'string' && (WEB_SEARCH_TOOL_TYPES as readonly string[]).includes(value);
}

function toolsNotSupported(message: string, param = 'tools'): ApiError {
  return new ApiError(message, { status: 400, code: 'tools_not_supported', type: 'invalid_request_error', param });
}

function unsupportedOption(message: string, param: string): ApiError {
  return new ApiError(message, { status: 400, code: 'unsupported_tool_option', type: 'invalid_request_error', param });
}

function invalidTool(message: string, param: string): ApiError {
  return new ApiError(message, { status: 400, code: 'invalid_tool', type: 'invalid_request_error', param });
}

function domains(value: unknown, param: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > WEB_SEARCH_MAX_DOMAINS) {
    throw invalidTool(`${param}: Provide 1 to ${WEB_SEARCH_MAX_DOMAINS} domains.`, param);
  }
  return value.map((entry, i) => {
    if (typeof entry !== 'string' || entry.trim() === '' || entry.length > 253 || entry.includes('://')) {
      throw invalidTool(`${param}.${i}: Use a bare domain with an optional path, without a scheme (for example "example.com").`, `${param}.${i}`);
    }
    return entry.trim();
  });
}

/**
 * The web search policy of an emulated Messages request, or null when the
 * request asks for no search (no tools, or `tool_choice: none`). Throws the
 * 400 the emulated path answers with for every tool request it cannot honor.
 */
export function emulatedWebSearch(payload: Record<string, unknown>, engine: Engine): WebSearchPolicy | null {
  const tools = payload.tools;
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const unsupported = tools.findIndex((tool) => !tool || typeof tool !== 'object' || !isWebSearchType((tool as Record<string, unknown>).type));
  if (unsupported !== -1) {
    throw toolsNotSupported(
      'Only the web_search server tool is supported by this backend. Remove the other tools from the request, or use a key that answers from the Anthropic API.',
      `tools.${unsupported}`,
    );
  }
  if (tools.length > 1) throw invalidTool('tools: Tool names must be unique; send one web_search tool.', 'tools.1');
  if (engine !== ENGINE_CLAUDE) {
    throw toolsNotSupported(
      `The web_search server tool runs only on the Claude backend; this surface is served by ${ENGINE_LABELS[engine]}.`,
      'tools.0',
    );
  }
  const tool = tools[0] as Record<string, unknown>;
  const type = tool.type as (typeof WEB_SEARCH_TOOL_TYPES)[number];
  const unknown = Object.keys(tool).find((key) => !TOOL_KEYS[type].has(key));
  if (unknown) throw unsupportedOption(`tools.0.${unknown}: Not supported for ${type} on this backend.`, `tools.0.${unknown}`);
  if (tool.name !== WEB_SEARCH_TOOL_NAME) throw invalidTool('tools.0.name: The web search tool must be named "web_search".', 'tools.0.name');
  if (tool.user_location != null) {
    throw unsupportedOption('tools.0.user_location: This backend cannot localize web search results. Remove user_location.', 'tools.0.user_location');
  }
  if (tool.allowed_callers != null) {
    if (!Array.isArray(tool.allowed_callers) || !tool.allowed_callers.includes('direct')) {
      throw unsupportedOption(
        'tools.0.allowed_callers: This backend runs web search only as a direct call (no dynamic filtering). Send ["direct"] or omit allowed_callers.',
        'tools.0.allowed_callers',
      );
    }
  }
  if (tool.response_inclusion != null && tool.response_inclusion !== 'full' && tool.response_inclusion !== 'excluded') {
    throw invalidTool('tools.0.response_inclusion: Use "full" or "excluded".', 'tools.0.response_inclusion');
  }

  const policy: WebSearchPolicy = {};
  if (tool.max_uses != null) {
    const n = tool.max_uses;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
      throw invalidTool('tools.0.max_uses: Input should be an integer greater than 0.', 'tools.0.max_uses');
    }
    if (n > WEB_SEARCH_MAX_USES_LIMIT) {
      throw unsupportedOption(`tools.0.max_uses: This backend allows at most ${WEB_SEARCH_MAX_USES_LIMIT} searches per request.`, 'tools.0.max_uses');
    }
    policy.max_uses = n;
  }
  if (tool.allowed_domains != null) policy.allowed_domains = domains(tool.allowed_domains, 'tools.0.allowed_domains');
  if (tool.blocked_domains != null) policy.blocked_domains = domains(tool.blocked_domains, 'tools.0.blocked_domains');
  if (policy.allowed_domains && policy.blocked_domains) {
    throw invalidTool('tools.0: Use allowed_domains or blocked_domains, not both.', 'tools.0');
  }

  const choice = payload.tool_choice;
  if (choice == null) return policy;
  if (typeof choice !== 'object' || Array.isArray(choice)) throw invalidTool('tool_choice: Must be an object.', 'tool_choice');
  const { type: choiceType, disable_parallel_tool_use: noParallel } = choice as Record<string, unknown>;
  if (noParallel === true) {
    throw unsupportedOption('tool_choice.disable_parallel_tool_use: This backend cannot prevent parallel web searches.', 'tool_choice.disable_parallel_tool_use');
  }
  if (choiceType === 'none') return null;
  if (choiceType === 'auto') return policy;
  if (choiceType === 'any' || choiceType === 'tool') {
    throw unsupportedOption('tool_choice: This backend cannot force a web search; use {"type": "auto"}.', 'tool_choice.type');
  }
  throw invalidTool('tool_choice.type: Use "auto", "any", "tool" or "none".', 'tool_choice.type');
}

/**
 * The request without the search options this backend cannot honor, for one
 * that was written for the provider's API and fell back from it: the search
 * runs without them, and `ignored` names them. Everything else is left to
 * `emulatedWebSearch`.
 */
export function relaxWebSearch(payload: Record<string, unknown>): { payload: Record<string, unknown>; ignored: string[] } {
  const tools = payload.tools as unknown[];
  const isSearch = (tool: unknown) => !!tool && typeof tool === 'object' && isWebSearchType((tool as Record<string, unknown>).type);
  if (!tools.some(isSearch)) return { payload, ignored: [] };
  const ignored: string[] = [];
  const { type: choice, name: named, disable_parallel_tool_use: noParallel } = (payload.tool_choice ?? {}) as Record<string, unknown>;
  const alone = tools.every(isSearch);
  // A call of the client's tools is asked for: that is the point of the turn, the search is not.
  if (choice === 'any' && !alone) return { payload: { ...payload, tools: tools.filter((tool) => !isSearch(tool)) }, ignored: [WEB_SEARCH_TOOL_NAME] };
  const next: Record<string, unknown> = {
    ...payload,
    tools: tools.map((raw) => {
      if (!isSearch(raw)) return raw;
      const tool = { ...(raw as Record<string, unknown>) };
      const callers = tool.allowed_callers;
      const drop = Object.keys(tool).filter((key) =>
        !TOOL_KEYS[tool.type as keyof typeof TOOL_KEYS].has(key) || (key === 'user_location' && tool[key] != null)
        || (key === 'allowed_callers' && Array.isArray(callers) && !callers.includes('direct')));
      for (const key of drop) {
        delete tool[key];
        ignored.push(`${WEB_SEARCH_TOOL_NAME}.${key}`);
      }
      if (typeof tool.max_uses === 'number' && tool.max_uses > WEB_SEARCH_MAX_USES_LIMIT) {
        tool.max_uses = WEB_SEARCH_MAX_USES_LIMIT;
        ignored.push(`${WEB_SEARCH_TOOL_NAME}.max_uses`);
      }
      return tool;
    }),
  };
  const forced = choice === 'any' || (choice === 'tool' && named === WEB_SEARCH_TOOL_NAME);
  if (forced || (alone && noParallel === true)) {
    next.tool_choice = { type: choice === 'none' ? 'none' : 'auto' };
    ignored.push(forced ? 'tool_choice' : 'tool_choice.disable_parallel_tool_use');
  }
  return { payload: next, ignored };
}

/** The runner's neutral transcript (`runner/websearch.py` `parse_stream_result`). */
export interface RunnerWebSearch {
  requests: number;
  content: Array<
    | { type: 'text'; text: string }
    /** `queries`: every query of a call that batched several (Codex); `query` is the first. */
    | { type: 'web_search'; id: string | null; query: string; queries?: string[]; results?: Array<{ url: string; title: string }>; error_code?: string }
  >;
}

/** The transcript of a search turn; an older runner ignores the field, and its plain answer must not pass as one. */
export function requireWebSearch(value: unknown): RunnerWebSearch {
  const transcript = runnerWebSearch(value);
  if (transcript) return transcript;
  throw new ApiError('The runner does not support web search; update the auth runner.', {
    status: 502, code: 'runner_bad_response', type: 'api_error',
  });
}

/** Null when the runner did not answer in the web search protocol. */
export function runnerWebSearch(value: unknown): RunnerWebSearch | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (obj.protocol !== RUNNER_WEB_SEARCH_PROTOCOL || !Array.isArray(obj.content)) return null;
  const requests = typeof obj.requests === 'number' && Number.isInteger(obj.requests) && obj.requests >= 0 ? obj.requests : 0;
  return { requests, content: obj.content as RunnerWebSearch['content'] };
}

function serverToolUseId(id: unknown): string {
  return typeof id === 'string' && /^srvtoolu_[A-Za-z0-9]+$/.test(id) ? id : `srvtoolu_${randomBytes(12).toString('hex')}`;
}

/** Messages API content blocks of a runner web search transcript. */
export function webSearchContent(
  transcript: RunnerWebSearch,
  fallbackText: string,
): Array<{ type: 'text'; text: string } | ServerToolUseBlock | WebSearchToolResultBlock> {
  const out: Array<{ type: 'text'; text: string } | ServerToolUseBlock | WebSearchToolResultBlock> = [];
  for (const block of transcript.content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text !== '') out.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type !== 'web_search') continue;
    const id = serverToolUseId(block.id);
    out.push({ type: 'server_tool_use', id, name: WEB_SEARCH_TOOL_NAME, input: { query: typeof block.query === 'string' ? block.query : '' } });
    const content: WebSearchToolResultBlock['content'] = Array.isArray(block.results)
      ? block.results
        .filter((hit) => hit && typeof hit.url === 'string')
        .map((hit) => ({
          type: 'web_search_result' as const,
          url: hit.url,
          title: typeof hit.title === 'string' ? hit.title : hit.url,
          encrypted_content: '',
          page_age: null,
        }))
      : { type: 'web_search_tool_result_error', error_code: typeof block.error_code === 'string' ? block.error_code : 'unavailable' };
    out.push({ type: 'web_search_tool_result', tool_use_id: id, content });
  }
  if (!out.some((block) => block.type === 'text') && fallbackText !== '') out.push({ type: 'text', text: fallbackText });
  return out;
}

/**
 * Prompt text for a web search block of an earlier assistant turn, so a
 * conversation continues on the emulated path (the CLI sees the earlier
 * queries and sources as text). Null for any other server tool.
 */
export function webSearchHistoryText(part: Record<string, unknown>): string | null {
  if (part.type === 'server_tool_use') {
    if (part.name !== WEB_SEARCH_TOOL_NAME) return null;
    const input = part.input && typeof part.input === 'object' ? (part.input as Record<string, unknown>) : {};
    return `[web_search query: ${JSON.stringify(typeof input.query === 'string' ? input.query : '')}]`;
  }
  if (part.type === 'web_search_tool_result') {
    const content = part.content;
    if (Array.isArray(content)) {
      const hits = content
        .filter((hit): hit is Record<string, unknown> => !!hit && typeof hit === 'object' && typeof (hit as Record<string, unknown>).url === 'string')
        .map((hit) => `- ${typeof hit.title === 'string' && hit.title ? hit.title : hit.url} <${hit.url}>`);
      return hits.length > 0 ? `[web_search results:\n${hits.join('\n')}]` : '[web_search results: none]';
    }
    const code = content && typeof content === 'object' ? (content as Record<string, unknown>).error_code : undefined;
    return `[web_search error: ${typeof code === 'string' ? code : 'unavailable'}]`;
  }
  return null;
}
