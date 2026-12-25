/**
 * The OpenAI wire side of the gateway tool protocol (`protocol.ts`) on the
 * emulated `/v1` source, for every backend engine.
 *
 * Chat Completions: function tools (`tools[].function`, or the legacy
 * `functions`), `tool_choice` (`auto`, `none`, `required`, a named function,
 * `allowed_tools`), legacy `function_call` and `parallel_tool_calls`. Assistant
 * `tool_calls` / `function_call` and `tool` / `function` messages of the
 * history become transcript text in the protocol's format; the answer carries
 * `tool_calls` with `finish_reason: "tool_calls"` (legacy: `function_call`).
 *
 * Responses: function tools, the same choices, `function_call` and
 * `function_call_output` input items (`reasoning` items are dropped); the
 * answer carries `function_call` output items.
 *
 * The Responses `web_search` tool runs on the backend CLI's own search, alone
 * or beside function tools (`gateway-emulated/openai-web-search.ts`).
 *
 * Refused (400 `tools_not_supported`): every other tool (custom free-form
 * tools, file search, code interpreter, MCP, computer use). Those need the
 * provider; a key that answers from the OpenAI API has them.
 */
import { ApiError } from '../../http/errors.js';
import type { Engine } from '../../util/engine.js';
import type { ChatCompletionResult, OpenAiMessage, ResponsesResult } from '../adapters/runner-openai.js';
import type { WebSearchPolicy } from '../anthropic-web-search.js';
import { isSearchTool, searchToolPolicy, type WebSearchCallItem } from '../gateway-emulated/openai-web-search.js';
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

/** A Chat Completions tool request: the protocol, and whether the client used the legacy `functions` API. */
export interface ChatToolRequest {
  protocol: ToolProtocol;
  legacy: boolean;
}

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ResponsesFunctionCall {
  id: string;
  type: 'function_call';
  call_id: string;
  name: string;
  arguments: string;
  status: 'completed';
}

function invalid(message: string, param: string, code = 'invalid_request'): ApiError {
  return new ApiError(message, { status: 400, code, type: 'invalid_request_error', param });
}

function notSupported(message: string, param: string): ApiError {
  return invalid(
    `${message} This backend runs function tools and web search only; use a key that answers from the OpenAI API for the others.`,
    param,
    'tools_not_supported',
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function functionTool(fn: unknown, param: string): GatewayTool {
  if (!isObject(fn)) throw invalid(`${param}: Input should be an object.`, param);
  if (typeof fn.name !== 'string' || !TOOL_NAME_PATTERN.test(fn.name)) {
    throw invalid(`${param}.name: String should match pattern '${TOOL_NAME_PATTERN.source}'.`, `${param}.name`);
  }
  if (fn.parameters !== undefined && fn.parameters !== null && !isObject(fn.parameters)) {
    throw invalid(`${param}.parameters: Input should be a JSON Schema object.`, `${param}.parameters`);
  }
  if (fn.description !== undefined && fn.description !== null && typeof fn.description !== 'string') {
    throw invalid(`${param}.description: Input should be a valid string.`, `${param}.description`);
  }
  return {
    name: fn.name,
    ...(typeof fn.description === 'string' && fn.description.trim() ? { description: fn.description } : {}),
    // OpenAI allows a function without parameters: it takes an empty object.
    schema: isObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
  };
}

function uniqueNames(tools: GatewayTool[], param: string): Set<string> {
  const names = new Set<string>();
  tools.forEach((tool, i) => {
    if (names.has(tool.name)) throw invalid(`${param}.${i}: Tool names must be unique.`, `${param}.${i}`);
    names.add(tool.name);
  });
  return names;
}

function namedChoice(name: unknown, names: Set<string>, param: string): GatewayToolChoice {
  if (typeof name !== 'string' || !names.has(name)) {
    throw invalid(`${param}: Name a function from tools.`, param);
  }
  return { mode: 'tool', name };
}

/** `allowed_tools` narrows the catalog; its mode says whether a call is required. */
function allowedTools(
  raw: Record<string, unknown>,
  tools: GatewayTool[],
  nameOf: (entry: Record<string, unknown>) => unknown,
): { tools: GatewayTool[]; choice: GatewayToolChoice } {
  const spec = isObject(raw.allowed_tools) ? raw.allowed_tools : raw;
  const mode = spec.mode;
  if (mode !== 'auto' && mode !== 'required') throw invalid("tool_choice.mode: Input should be 'auto' or 'required'.", 'tool_choice.mode');
  if (!Array.isArray(spec.tools) || spec.tools.length === 0) throw invalid('tool_choice.tools: Name at least one tool.', 'tool_choice.tools');
  const allowed = new Set<string>();
  for (const entry of spec.tools) {
    if (!isObject(entry) || entry.type !== 'function') throw notSupported('tool_choice.tools: Only function tools can be allowed.', 'tool_choice.tools');
    const name = nameOf(entry);
    if (typeof name !== 'string' || !tools.some((tool) => tool.name === name)) {
      throw invalid('tool_choice.tools: Every allowed tool must be one of tools.', 'tool_choice.tools');
    }
    allowed.add(name);
  }
  return { tools: tools.filter((tool) => allowed.has(tool.name)), choice: { mode: mode === 'required' ? 'any' : 'auto' } };
}

function refuseChoiceWithoutTools(choice: unknown, legacyChoice: unknown): void {
  const forced = (value: unknown) => value !== undefined && value !== null && value !== 'auto' && value !== 'none';
  if (forced(choice)) throw invalid('tool_choice: A forced tool choice requires tools.', 'tool_choice');
  if (forced(legacyChoice)) throw invalid('function_call: A forced function call requires functions.', 'function_call');
}

/** The tool request of a Chat Completions body, or null when it has none. */
export function chatTools(payload: Record<string, unknown>): ChatToolRequest | null {
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const functions = Array.isArray(payload.functions) ? payload.functions : [];
  if (tools.length === 0 && functions.length === 0) {
    refuseChoiceWithoutTools(payload.tool_choice, payload.function_call);
    return null;
  }
  if (tools.length > 0 && functions.length > 0) throw invalid('Send either tools or the legacy functions, not both.', 'functions');
  const legacy = functions.length > 0;
  const specs = legacy
    ? functions.map((fn, i) => functionTool(fn, `functions.${i}`))
    : tools.map((raw, i) => {
      if (!isObject(raw)) throw invalid(`tools.${i}: Input should be an object.`, `tools.${i}`);
      if (raw.type !== 'function') throw notSupported(`tools.${i}.type: The tool type "${String(raw.type)}" is not supported.`, `tools.${i}.type`);
      return functionTool(raw.function, `tools.${i}.function`);
    });
  const names = uniqueNames(specs, legacy ? 'functions' : 'tools');
  let active = specs;
  let choice: GatewayToolChoice = { mode: 'auto' };
  if (legacy) {
    const fc = payload.function_call;
    if (fc === 'none') choice = { mode: 'none' };
    else if (isObject(fc)) choice = namedChoice(fc.name, names, 'function_call.name');
    else if (fc !== undefined && fc !== null && fc !== 'auto') throw invalid("function_call: Input should be 'auto', 'none' or {name}.", 'function_call');
  } else {
    const tc = payload.tool_choice;
    if (tc === 'none') choice = { mode: 'none' };
    else if (tc === 'required') choice = { mode: 'any' };
    else if (isObject(tc) && tc.type === 'function') choice = namedChoice(isObject(tc.function) ? tc.function.name : undefined, names, 'tool_choice.function.name');
    else if (isObject(tc) && tc.type === 'allowed_tools') {
      ({ tools: active, choice } = allowedTools(tc, specs, (entry) => (isObject(entry.function) ? entry.function.name : entry.name)));
    } else if (isObject(tc) && tc.type === 'custom') throw notSupported('tool_choice: Custom tools are not supported.', 'tool_choice');
    else if (tc !== undefined && tc !== null && tc !== 'auto') throw invalid("tool_choice: Input should be 'auto', 'none', 'required' or a named function.", 'tool_choice');
  }
  // The legacy API returns one function_call per turn.
  const parallel = !legacy && payload.parallel_tool_calls !== false;
  return { protocol: createToolProtocol(active, choice, parallel, conversationNonce({ tools: specs, opening: openingMessages(payload.messages) })), legacy };
}

/** What a Responses body asks for: function tools, the backend's web search, both or neither. */
export interface ResponsesToolRequest {
  protocol: ToolProtocol | null;
  webSearch: WebSearchPolicy | null;
}

/** The tool request of a Responses body. */
export function responsesTools(payload: Record<string, unknown>, engine: Engine): ResponsesToolRequest {
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const at = tools.findIndex(isSearchTool);
  if (at === -1) return { protocol: functionProtocol(payload, tools), webSearch: null };
  if (tools.filter(isSearchTool).length > 1) throw invalid('tools: Send one web_search tool.', 'tools');
  const policy = searchToolPolicy(tools[at] as Record<string, unknown>, engine, `tools.${at}`);
  const functions = tools.filter((tool) => !isSearchTool(tool));
  const choice = payload.tool_choice;
  const cannotForce = () => invalid('tool_choice: This backend cannot force a web search; use "auto".', 'tool_choice', 'unsupported_tool_option');
  if (choice === 'required' || isSearchTool(choice)) throw cannotForce();
  // A named function leaves no room for a search in this turn, and `none` for neither.
  if (choice === 'none' || (isObject(choice) && choice.type === 'function')) return { protocol: functionProtocol(payload, functions), webSearch: null };
  if (isObject(choice) && choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
    const allowed = choice.tools.filter((entry) => !isSearchTool(entry));
    const searchAllowed = allowed.length < choice.tools.length;
    if (searchAllowed && choice.mode === 'required') throw cannotForce();
    return {
      protocol: allowed.length > 0 ? functionProtocol({ ...payload, tool_choice: { ...choice, tools: allowed } }, functions) : null,
      webSearch: searchAllowed ? policy : null,
    };
  }
  return { protocol: functions.length > 0 ? functionProtocol(payload, functions) : null, webSearch: policy };
}

function functionProtocol(payload: Record<string, unknown>, tools: unknown[]): ToolProtocol | null {
  if (tools.length === 0) {
    refuseChoiceWithoutTools(payload.tool_choice, undefined);
    return null;
  }
  const specs = tools.map((raw, i) => {
    if (!isObject(raw)) throw invalid(`tools.${i}: Input should be an object.`, `tools.${i}`);
    if (raw.type !== 'function') throw notSupported(`tools.${i}.type: The tool type "${String(raw.type)}" is not supported.`, `tools.${i}.type`);
    return functionTool(raw, `tools.${i}`);
  });
  const names = uniqueNames(specs, 'tools');
  let active = specs;
  let choice: GatewayToolChoice = { mode: 'auto' };
  const tc = payload.tool_choice;
  if (tc === 'none') choice = { mode: 'none' };
  else if (tc === 'required') choice = { mode: 'any' };
  else if (isObject(tc) && tc.type === 'function') choice = namedChoice(tc.name, names, 'tool_choice.name');
  else if (isObject(tc) && tc.type === 'allowed_tools') ({ tools: active, choice } = allowedTools(tc, specs, (entry) => entry.name));
  else if (isObject(tc)) throw notSupported(`tool_choice: The tool choice "${String(tc.type)}" is not supported.`, 'tool_choice');
  else if (tc !== undefined && tc !== null && tc !== 'auto') throw invalid("tool_choice: Input should be 'auto', 'none', 'required' or a named function.", 'tool_choice');
  const input = Array.isArray(payload.input) ? payload.input[0] : payload.input;
  return createToolProtocol(active, choice, payload.parallel_tool_calls !== false, conversationNonce({ instructions: payload.instructions, tools: specs, input }));
}

/** The leading system/developer messages and the first other message: what every turn repeats. */
function openingMessages(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return [];
  const end = messages.findIndex((m) => !isObject(m) || !['system', 'developer'].includes(String(m.role)));
  return messages.slice(0, end === -1 ? messages.length : end + 1);
}

/** Function arguments as the client sent them (a JSON string), as an input object for the transcript. */
function argumentsInput(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/** Text of a tool message / function_call_output: a string or a list of text parts. */
function outputText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? '' : JSON.stringify(content);
  return content
    .map((part) => (isObject(part) && typeof part.text === 'string' ? part.text : typeof part === 'string' ? part : ''))
    .filter(Boolean)
    .join('\n');
}

function textOf(content: unknown): string {
  return outputText(content).trim();
}

/**
 * Rewrite the Chat Completions history's tool turns into transcript text,
 * before the messages are normalized (which would drop them). Returns a new
 * array; other messages pass through unchanged.
 */
export function rewriteChatToolHistory(messages: unknown, p: ToolProtocol): unknown {
  if (!Array.isArray(messages)) return messages;
  const names = new Map<string, string>();
  return messages.map((entry) => {
    if (!isObject(entry)) return entry;
    const role = typeof entry.role === 'string' ? entry.role.toLowerCase().trim() : '';
    if (role === 'assistant' && (Array.isArray(entry.tool_calls) || isObject(entry.function_call))) {
      const calls: string[] = [];
      const list = Array.isArray(entry.tool_calls) ? entry.tool_calls : [entry.function_call];
      for (const raw of list) {
        if (!isObject(raw)) continue;
        const fn = isObject(raw.function) ? raw.function : raw;
        const name = typeof fn.name === 'string' ? fn.name : '';
        if (!name) continue;
        const id = typeof raw.id === 'string' ? raw.id : undefined;
        if (id) names.set(id, name);
        calls.push(renderToolCall(p, { id, name, input: argumentsInput(fn.arguments) }));
      }
      const text = textOf(entry.content);
      return { role: 'assistant', content: [text, ...calls].filter(Boolean).join('\n') };
    }
    if (role === 'tool' || role === 'function') {
      const id = typeof entry.tool_call_id === 'string' ? entry.tool_call_id : undefined;
      const name = typeof entry.name === 'string' ? entry.name : id ? names.get(id) : undefined;
      return { role: 'user', content: renderToolResult(p, { id, name, text: outputText(entry.content) }) };
    }
    return entry;
  });
}

/**
 * Rewrite the Responses input's function items into transcript messages,
 * before the input is normalized (which would drop them).
 */
export function rewriteResponsesToolInput(input: unknown, p: ToolProtocol): unknown {
  if (!Array.isArray(input)) return input;
  const names = new Map<string, string>();
  const out: unknown[] = [];
  for (const entry of input) {
    if (!isObject(entry)) {
      out.push(entry);
      continue;
    }
    if (entry.type === 'reasoning') continue;
    if (entry.type === 'function_call') {
      const name = typeof entry.name === 'string' ? entry.name : '';
      const id = typeof entry.call_id === 'string' ? entry.call_id : undefined;
      if (id && name) names.set(id, name);
      out.push({ role: 'assistant', content: renderToolCall(p, { id, name, input: argumentsInput(entry.arguments) }) });
      continue;
    }
    if (entry.type === 'function_call_output') {
      const id = typeof entry.call_id === 'string' ? entry.call_id : undefined;
      out.push({ role: 'user', content: renderToolResult(p, { id, name: id ? names.get(id) : undefined, text: outputText(entry.output) }) });
      continue;
    }
    out.push(entry);
  }
  return out;
}

/** The tool instructions as a system message, after the client's own leading system messages. */
export function withToolInstructions(messages: OpenAiMessage[], instructions: string): OpenAiMessage[] {
  let at = 0;
  while (at < messages.length && ['system', 'developer'].includes(messages[at]!.role)) at++;
  return [...messages.slice(0, at), { role: 'system', content: instructions }, ...messages.slice(at)];
}

/** Usage of a turn that took a corrected retry: both attempts; unknown on either side stays unknown. */
export function sumChatUsage(usages: ChatCompletionResult['usage'][]): ChatCompletionResult['usage'] {
  if (usages.length === 1) return usages[0] ?? null;
  if (usages.some((u) => u === null)) return null;
  const all = usages as NonNullable<ChatCompletionResult['usage']>[];
  const sum = (pick: (u: NonNullable<ChatCompletionResult['usage']>) => number | undefined) => {
    const values = all.map(pick);
    return values.every((v) => typeof v === 'number') ? (values as number[]).reduce((a, b) => a + b, 0) : undefined;
  };
  const cached = sum((u) => u.prompt_tokens_details?.cached_tokens);
  const reasoning = sum((u) => u.completion_tokens_details?.reasoning_tokens);
  return {
    prompt_tokens: sum((u) => u.prompt_tokens)!,
    completion_tokens: sum((u) => u.completion_tokens)!,
    total_tokens: sum((u) => u.total_tokens)!,
    ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
    ...(reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

/** The Chat Completions answer of a parsed tool turn. */
export function chatToolAnswer(
  last: ChatCompletionResult,
  turn: { text: string; calls: GatewayToolCall[] },
  legacy: boolean,
  usage: ChatCompletionResult['usage'],
): ChatCompletionResult {
  const choice = last.choices[0]!;
  const content = turn.text === '' && turn.calls.length > 0 ? null : turn.text;
  if (turn.calls.length === 0) {
    return { ...last, choices: [{ ...choice, message: { ...choice.message, role: 'assistant', content: turn.text } }], usage };
  }
  if (legacy) {
    const call = turn.calls[0]!;
    return {
      ...last,
      choices: [{
        ...choice,
        message: { role: 'assistant', content, function_call: { name: call.name, arguments: JSON.stringify(call.input) } },
        finish_reason: 'function_call',
      }],
      usage,
    };
  }
  const toolCalls: OpenAiToolCall[] = turn.calls.map((call) => ({
    id: toolCallId('call_'),
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.input) },
  }));
  return {
    ...last,
    choices: [{ ...choice, message: { role: 'assistant', content, tool_calls: toolCalls }, finish_reason: 'tool_calls' }],
    usage,
  };
}

/** Responses output items for the calls, after the message (if it has text). */
export function responsesFunctionCalls(calls: GatewayToolCall[]): ResponsesFunctionCall[] {
  return calls.map((call) => ({
    id: toolCallId('fc_'),
    type: 'function_call',
    call_id: toolCallId('call_'),
    name: call.name,
    arguments: JSON.stringify(call.input),
    status: 'completed',
  }));
}

/** A Responses answer with the tool request echoed: the searches, the message, then the calls as output items. */
export function responsesToolAnswer(
  base: ResponsesResult,
  payload: Record<string, unknown>,
  p: ToolProtocol | null,
  calls: GatewayToolCall[],
  searches: WebSearchCallItem[] = [],
): ResponsesResult {
  const message = p ? base.output.filter((item) => item.type !== 'message' || item.content.some((c) => c.text !== '')) : base.output;
  return {
    ...base,
    tools: (payload.tools as ResponsesResult['tools']) ?? [],
    tool_choice: (payload.tool_choice as ResponsesResult['tool_choice']) ?? 'auto',
    parallel_tool_calls: p?.parallel ?? false,
    output: [...searches, ...message, ...responsesFunctionCalls(calls)],
  };
}
