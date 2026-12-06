/**
 * The Messages API side of the gateway tool protocol (`protocol.ts`) on the
 * emulated `/anthropic/v1` source, for every backend engine.
 *
 * Request: custom tools (`{name, description?, input_schema}`, `type` absent
 * or `"custom"`) and `tool_choice` (`auto`, `any`, `tool`, `none`, with
 * `disable_parallel_tool_use`) become a protocol; `tool_use` and
 * `tool_result` blocks of the history become transcript text in its format;
 * `thinking` and `redacted_thinking` blocks of earlier assistant turns are
 * dropped (the backend cannot continue the provider's signed reasoning, and
 * the Messages API ignores it outside the last turn anyway).
 *
 * Refused (400 `tools_not_supported`): other server tools (computer use,
 * bash, text editor, code execution, MCP), and the web search server tool
 * combined with custom tools (the CLI's search turn has no room for client
 * tools). A request with only the web search tool keeps its own path
 * (`anthropic-web-search.ts`).
 */
import { ApiError } from '../../http/errors.js';
import type { Engine } from '../../util/engine.js';
import type { ClaudeUsage } from '../adapters/runner-claude.js';
import { emulatedWebSearch, WEB_SEARCH_TOOL_TYPES, type WebSearchPolicy } from '../anthropic-web-search.js';
import {
  conversationNonce,
  createToolProtocol,
  renderToolCall,
  renderToolResult,
  TOOL_NAME_PATTERN,
  toolCallId,
  type GatewayTool,
  type GatewayToolCall,
  type GatewayToolChoice,
  type ToolProtocol,
} from './protocol.js';

export interface AnthropicToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** What an emulated Messages request asks for: nothing, the web search tool, or client tools. */
export interface EmulatedTools {
  webSearch: WebSearchPolicy | null;
  protocol: ToolProtocol | null;
}

const CUSTOM_TOOL_KEYS = new Set(['type', 'name', 'description', 'input_schema', 'cache_control', 'strict', 'input_examples', 'eager_input_streaming']);

function invalid(message: string, param: string, code = 'invalid_request'): ApiError {
  return new ApiError(message, { status: 400, code, type: 'invalid_request_error', param });
}

function isWebSearchTool(tool: unknown): boolean {
  const type = tool && typeof tool === 'object' ? (tool as Record<string, unknown>).type : undefined;
  return typeof type === 'string' && (WEB_SEARCH_TOOL_TYPES as readonly string[]).includes(type);
}

/**
 * The tool rule of the emulated Messages path, shared by the route handler and
 * the fallback readiness check so the two never disagree.
 */
export function emulatedTools(payload: Record<string, unknown>, engine: Engine): EmulatedTools {
  const tools = payload.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    if (payload.tool_choice !== undefined && payload.tool_choice !== null) {
      const type = (payload.tool_choice as Record<string, unknown> | null)?.type;
      if (type !== 'auto' && type !== 'none') throw invalid('tool_choice: A forced tool_choice requires tools.', 'tool_choice');
    }
    return { webSearch: null, protocol: null };
  }
  if (tools.every(isWebSearchTool)) return { webSearch: emulatedWebSearch(payload, engine), protocol: null };
  if (tools.some(isWebSearchTool)) {
    throw invalid(
      'tools: The web_search server tool cannot be combined with custom tools on this backend. Send them in separate requests, or use a key that answers from the Anthropic API.',
      'tools',
      'tools_not_supported',
    );
  }
  const specs: GatewayTool[] = tools.map((raw, i) => customTool(raw, i));
  const names = new Set<string>();
  specs.forEach((tool, i) => {
    if (names.has(tool.name)) throw invalid(`tools.${i}.name: Tool names must be unique.`, `tools.${i}.name`);
    names.add(tool.name);
  });
  const { choice, parallel } = toolChoice(payload.tool_choice, names);
  const first = Array.isArray(payload.messages) ? payload.messages[0] : undefined;
  const nonce = conversationNonce({ system: payload.system, tools, first });
  return { webSearch: null, protocol: createToolProtocol(specs, choice, parallel, nonce) };
}

function customTool(raw: unknown, i: number): GatewayTool {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(`tools.${i}: Input should be an object.`, `tools.${i}`);
  const tool = raw as Record<string, unknown>;
  if (tool.type !== undefined && tool.type !== null && tool.type !== 'custom') {
    throw invalid(
      `tools.${i}: The server tool "${String(tool.type)}" is not supported by this backend. Custom tools and the web_search server tool are; use a key that answers from the Anthropic API for the others.`,
      `tools.${i}.type`,
      'tools_not_supported',
    );
  }
  const unknown = Object.keys(tool).find((key) => !CUSTOM_TOOL_KEYS.has(key));
  if (unknown) throw invalid(`tools.${i}.${unknown}: Extra inputs are not permitted.`, `tools.${i}.${unknown}`);
  if (typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) {
    throw invalid(`tools.${i}.name: String should match pattern '${TOOL_NAME_PATTERN.source}'.`, `tools.${i}.name`);
  }
  const schema = tool.input_schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw invalid(`tools.${i}.input_schema: Field required (a JSON Schema object).`, `tools.${i}.input_schema`);
  }
  if (tool.description !== undefined && tool.description !== null && typeof tool.description !== 'string') {
    throw invalid(`tools.${i}.description: Input should be a valid string.`, `tools.${i}.description`);
  }
  return {
    name: tool.name,
    ...(typeof tool.description === 'string' && tool.description.trim() ? { description: tool.description } : {}),
    schema: schema as Record<string, unknown>,
  };
}

function toolChoice(raw: unknown, names: Set<string>): { choice: GatewayToolChoice; parallel: boolean } {
  if (raw === undefined || raw === null) return { choice: { mode: 'auto' }, parallel: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('tool_choice: Input should be an object.', 'tool_choice');
  const value = raw as Record<string, unknown>;
  const parallel = value.disable_parallel_tool_use !== true;
  switch (value.type) {
    case 'auto': return { choice: { mode: 'auto' }, parallel };
    case 'any': return { choice: { mode: 'any' }, parallel };
    case 'none': return { choice: { mode: 'none' }, parallel };
    case 'tool': {
      if (typeof value.name !== 'string' || !names.has(value.name)) {
        throw invalid('tool_choice.name: Name the tool to call; it must be one of the provided tools.', 'tool_choice.name');
      }
      return { choice: { mode: 'tool', name: value.name }, parallel };
    }
    default:
      throw invalid("tool_choice.type: Input should be 'auto', 'any', 'tool' or 'none'.", 'tool_choice.type');
  }
}

/**
 * Rewrite the history's tool blocks into transcript text of this protocol,
 * before the messages are normalized. Returns a new array; other blocks pass
 * through unchanged. Tool names are remembered from the `tool_use` blocks so
 * a result names the tool it answers.
 */
export function rewriteToolHistory(messages: unknown, p: ToolProtocol): unknown {
  if (!Array.isArray(messages)) return messages;
  const names = new Map<string, string>();
  return messages.map((entry, i) => {
    if (!entry || typeof entry !== 'object') return entry;
    const message = entry as Record<string, unknown>;
    if (!Array.isArray(message.content)) return entry;
    const content: unknown[] = [];
    message.content.forEach((raw, j) => {
      const block = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      const type = typeof block?.type === 'string' ? block.type.toLowerCase().trim() : '';
      if (type === 'thinking' || type === 'redacted_thinking') return;
      if (type === 'tool_use') {
        const name = typeof block!.name === 'string' ? block!.name : '';
        const id = typeof block!.id === 'string' ? block!.id : undefined;
        if (!name) throw invalid(`messages.${i}.content.${j}.name: Field required.`, `messages.${i}.content.${j}.name`);
        if (id) names.set(id, name);
        content.push({ type: 'text', text: renderToolCall(p, { id, name, input: block!.input ?? {} }) });
        return;
      }
      if (type === 'tool_result') {
        const id = typeof block!.tool_use_id === 'string' ? block!.tool_use_id : undefined;
        const { text, images } = toolResultContent(block!.content, `messages.${i}.content.${j}.content`);
        content.push({
          type: 'text',
          text: renderToolResult(p, { id, name: id ? names.get(id) : undefined, isError: block!.is_error === true, text }),
        });
        content.push(...images);
        return;
      }
      content.push(raw);
    });
    return { ...message, content };
  });
}

function toolResultContent(content: unknown, param: string): { text: string; images: unknown[] } {
  if (content === undefined || content === null) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) throw invalid(`${param}: Input should be a string or a list of content blocks.`, param);
  const parts: string[] = [];
  const images: unknown[] = [];
  content.forEach((raw, k) => {
    const block = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const type = typeof block?.type === 'string' ? block.type : '';
    if (type === 'text') {
      if (typeof block!.text === 'string') parts.push(block!.text);
      return;
    }
    if (type === 'image') {
      images.push(block);
      parts.push('[image attached below]');
      return;
    }
    if (type === 'search_result') {
      const title = typeof block!.title === 'string' ? block!.title : '';
      const source = typeof block!.source === 'string' ? block!.source : '';
      const inner = Array.isArray(block!.content)
        ? (block!.content as Array<Record<string, unknown>>).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
        : '';
      parts.push([title && `# ${title}`, source && `Source: ${source}`, inner].filter(Boolean).join('\n'));
      return;
    }
    throw invalid(`${param}.${k}: A tool result block of type "${type}" is not supported by this backend.`, `${param}.${k}`, 'unsupported_content_block');
  });
  return { text: parts.join('\n'), images };
}

/** The response blocks of a parsed turn: its text (if any), then one `tool_use` per call. */
export function toolUseBlocks(calls: GatewayToolCall[]): AnthropicToolUseBlock[] {
  return calls.map((call) => ({ type: 'tool_use', id: toolCallId('toolu_'), name: call.name, input: call.input }));
}

/** Usage of a turn that took a corrected retry: both attempts, a count unknown on either side stays unknown. */
export function sumUsage(usages: ClaudeUsage[]): ClaudeUsage {
  if (usages.length === 1) return usages[0]!;
  const add = (key: 'input_tokens' | 'output_tokens' | 'cache_creation_input_tokens' | 'cache_read_input_tokens') =>
    usages.reduce<number | null>((sum, u) => (sum === null || u[key] === null ? null : sum + u[key]!), 0);
  const last = usages[usages.length - 1]!;
  return {
    ...last,
    input_tokens: add('input_tokens'),
    output_tokens: add('output_tokens'),
    cache_creation_input_tokens: add('cache_creation_input_tokens'),
    cache_read_input_tokens: add('cache_read_input_tokens'),
  };
}
