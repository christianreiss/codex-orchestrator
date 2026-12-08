/**
 * Client-defined tools on the emulated gateway sources (operator decision
 * 2026-12-06: any wire on any backend).
 *
 * The subscription backends are CLIs that take a text transcript and answer
 * text, so a client's tools cannot be handed to them natively. This module is
 * the wire-neutral protocol in between: the tool catalog and a call format go
 * into the system instruction, earlier calls and results are rendered into the
 * transcript in the same format, and the model's answer is parsed back into
 * calls the wire adapters turn into `tool_use` blocks (Anthropic) or
 * `tool_calls` (OpenAI). The client runs the tools, exactly as with the
 * provider's API; the gateway never executes one.
 *
 * The call tag carries a nonce the client cannot predict, so text the client
 * or a tool result happens to contain can never be mistaken for a call: only
 * the model's own answer is parsed, and only for this conversation's tag. The
 * nonce is stable across the turns of one conversation (`conversationNonce`):
 * it sits in the system prompt, and a prompt that changed on every turn would
 * defeat the backend's prompt cache for the whole tool catalog. A call that
 * cannot be used (bad JSON, unknown tool, input that is not an object, a
 * forced tool missing) gets one corrected retry; if that fails too the request
 * fails instead of handing the client a broken call (`runToolTurn`).
 */
import { createHmac, randomBytes } from 'node:crypto';
import { ApiError } from '../../http/errors.js';

export interface GatewayTool {
  name: string;
  description?: string;
  /** JSON Schema of the input object, as the client sent it. */
  schema: Record<string, unknown>;
}

export type GatewayToolChoice =
  | { mode: 'auto' }
  | { mode: 'any' }
  | { mode: 'none' }
  | { mode: 'tool'; name: string };

export interface GatewayToolCall {
  name: string;
  input: Record<string, unknown>;
}

export interface ToolProtocol {
  nonce: string;
  tools: GatewayTool[];
  choice: GatewayToolChoice;
  /** False when the client allows at most one call per turn. */
  parallel: boolean;
}

export type ParsedToolTurn =
  | { ok: true; text: string; calls: GatewayToolCall[] }
  | { ok: false; problem: string };

/** Tool names as the provider APIs accept them. */
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export function createToolProtocol(
  tools: GatewayTool[],
  choice: GatewayToolChoice,
  parallel = true,
  nonce: string = randomBytes(4).toString('hex'),
): ToolProtocol {
  return { nonce, tools, choice, parallel };
}

/** Per process: a restart changes every conversation's tag once (one cache miss), nothing else. */
const NONCE_SECRET = randomBytes(32);

/**
 * The tag nonce of a conversation: a keyed hash of what every turn of it
 * repeats unchanged (system, tool catalog, opening message). Clients re-shape
 * the same content from turn to turn, so the hash sees it in one canonical
 * form: `cache_control` markers are left out (a rolling breakpoint moves), and
 * a list of only text blocks counts as its text (Hermes sends the opening
 * message as `[{type: "text", text, cache_control}]` while it is the last
 * message, and as a plain string after that).
 */
export function conversationNonce(anchor: unknown): string {
  const text = JSON.stringify(anchor, (key, value: unknown) => {
    if (key === 'cache_control') return undefined;
    return isTextBlockList(value) ? value.map((block) => block.text).join('\n') : value;
  }) ?? '';
  return createHmac('sha256', NONCE_SECRET).update(text).digest('hex').slice(0, 8);
}

function isTextBlockList(value: unknown): value is Array<{ text: string }> {
  return Array.isArray(value) && value.length > 0 && value.every((block) =>
    !!block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text'
    && typeof (block as Record<string, unknown>).text === 'string');
}

const callTag = (p: ToolProtocol) => `tool_call_${p.nonce}`;
const resultTag = (p: ToolProtocol) => `tool_result_${p.nonce}`;

/** The system instruction that defines the tools and the call format. */
export function toolInstructions(p: ToolProtocol): string {
  const catalog = p.tools.map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: tool.schema,
  }));
  const tag = callTag(p);
  const lines = [
    '# Tools',
    '',
    'The caller provides the tools below. The caller runs them, not you: to use one, write a tool call and end your reply; the result arrives in the next message. You have no other tools, and none of your own built-in tools may be used.',
    '',
    '<tools>',
    JSON.stringify(catalog, null, 1),
    '</tools>',
    '',
    `To call a tool, write exactly this, with the JSON on one line and nothing after the last call:`,
    `<${tag}>{"name": "<tool name>", "input": {<arguments matching the tool's input_schema>}}</${tag}>`,
    '',
    `You may write a short message before the calls. ${p.parallel ? 'Several independent calls may follow each other.' : 'Call at most one tool per reply.'} Never invent a result: wait for it.`,
    'Use only this tag for tool calls: no <invoke>, <function_calls> or any other format.',
    `Results arrive as <${resultTag(p)} id="…" name="…">…</${resultTag(p)}>; earlier calls in this conversation are shown in the same format you use.`,
  ];
  if (p.choice.mode === 'any') lines.push('', 'In this reply you must call at least one tool.');
  else if (p.choice.mode === 'tool') lines.push('', `In this reply you must call the tool "${p.choice.name}".`);
  else if (p.choice.mode === 'none') lines.push('', 'In this reply do not call any tool; answer in text.');
  else lines.push('', 'Call a tool when it helps; otherwise answer normally.');
  return lines.join('\n');
}

/**
 * Where a tool turn's answer must end: the opening of a result, which only the
 * caller writes (the same markers `parseToolTurn` cuts at). The runner stops
 * the CLI there instead of letting the model invent results for minutes.
 */
export function toolStopTexts(p: ToolProtocol): string[] {
  return [`<${resultTag(p)}`, '<function_results>', `<${'antml:'}function_results>`];
}

/**
 * Where a tool turn's answer ends right after: the close of a call in Claude's
 * own format. Every observed runaway (call after call for minutes, until the
 * request limit) was in that format, where the model acts as in its own
 * harness and expects each call answered before the next; `parseInvokeTurn`
 * is a recovery path, so one call per such answer is enough.
 */
export function toolEndTexts(): string[] {
  return ['</invoke>', `</${'antml:'}invoke>`];
}

/**
 * The call tags of a tool turn as [opening, closing] pairs (ours and Claude's
 * own `function_calls`). The runner ends the answer after the last call of a
 * batch: the model sometimes runs on, writing call after call as if each had
 * been answered (~190 calls in 88 s, or until the request limit).
 */
export function toolCallTags(p: ToolProtocol): [string, string][] {
  const native = (prefix: string): [string, string] => [`<${prefix}function_calls>`, `</${prefix}function_calls>`];
  return [[`<${callTag(p)}>`, `</${callTag(p)}>`], native(''), native('antml:')];
}

/**
 * The call tags whose content is the call's arguments: the gateway's own tag,
 * whose JSON may hold any text. A tool argument (a file the model writes) can
 * contain `</invoke>` or a result tag; the runner must not end the answer
 * there, and the parser must not cut there (Hermes 2026-12-08: a plugin that
 * filters tool markup lost three turns to a cut mid-JSON).
 */
export function toolQuotedTags(p: ToolProtocol): [string, string][] {
  return [[`<${callTag(p)}>`, `</${callTag(p)}>`]];
}

/** An earlier call, rendered into the transcript as the model would write it. */
export function renderToolCall(p: ToolProtocol, call: { id?: string; name: string; input: unknown }): string {
  const body = { ...(call.id ? { id: call.id } : {}), name: call.name, input: call.input ?? {} };
  return `<${callTag(p)}>${JSON.stringify(body)}</${callTag(p)}>`;
}

/** A tool result from the client, rendered into the transcript. */
export function renderToolResult(p: ToolProtocol, result: { id?: string; name?: string; isError?: boolean; text: string }): string {
  const attrs = [
    result.id ? ` id="${escapeAttr(result.id)}"` : '',
    result.name ? ` name="${escapeAttr(result.name)}"` : '',
    result.isError ? ' error="true"' : '',
  ].join('');
  return `<${resultTag(p)}${attrs}>${result.text}</${resultTag(p)}>`;
}

function escapeAttr(value: string): string {
  return value.replace(/["<>&]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Parse the model's answer into text and calls, or say why it cannot be used. */
export function parseToolTurn(p: ToolProtocol, full: string): ParsedToolTurn {
  const tag = callTag(p);
  // A result in the model's own answer is one it made up (only the caller
  // sends results): keep what came before it, drop what was built on it.
  const invented = searchOutsideCalls(full, tag, new RegExp(`<${resultTag(p)}\\b|<(?:antml:)?function_results>`, 'g'));
  const output = invented === -1 ? full : full.slice(0, invented);
  if (invented !== -1 && !output.includes(`<${tag}>`) && output.search(INVOKE_START) === -1) {
    return { ok: false, problem: 'you wrote a tool result yourself; results come only from the caller, so call the tool and end your reply' };
  }
  if (!output.includes(`<${tag}>`)) {
    const native = parseInvokeTurn(p, output);
    if (native) return native;
  }
  const pattern = new RegExp(`<${tag}>([\\s\\S]*?)(?:</${tag}>|$)`, 'g');
  const calls: GatewayToolCall[] = [];
  const text: string[] = [];
  let last = 0;
  for (const match of output.matchAll(pattern)) {
    text.push(output.slice(last, match.index));
    last = match.index! + match[0].length;
    const parsed = parseCall(p, match[1]!);
    if (typeof parsed === 'string') return { ok: false, problem: parsed };
    calls.push(parsed);
  }
  text.push(output.slice(last));
  const prose = text.join('').trim();
  // A call in a tag the model made up (no nonce, a typo) or native markup the
  // parser does not read would otherwise reach the client as text that looks
  // like a call (Hermes delivered such text to Matrix, 2026-12-07/08).
  if (/<\/?tool_call\b/i.test(prose) || LEFTOVER_CALL.test(maskCode(prose))) {
    return { ok: false, problem: `a tool call must use exactly the tag <${tag}>…</${tag}>` };
  }
  return withChoice(p, prose, calls);
}

function withChoice(p: ToolProtocol, text: string, calls: GatewayToolCall[]): ParsedToolTurn {
  if (p.choice.mode === 'none' && calls.length > 0) return { ok: false, problem: 'no tool may be called in this reply' };
  if (p.choice.mode === 'any' && calls.length === 0) return { ok: false, problem: 'this reply must call at least one tool' };
  if (p.choice.mode === 'tool') {
    const forced = p.choice.name;
    if (!calls.some((call) => call.name === forced)) return { ok: false, problem: `this reply must call the tool "${forced}"` };
  }
  return { ok: true, text, calls: p.parallel ? calls : calls.slice(0, 1) };
}

/**
 * The head of a native call: `<invoke name="X">`, and two variants the model
 * also writes (Hermes 2026-12-07/08): `<invoke X>` and
 * `<invoke_name>X</invoke_name>`, the latter closed by `</invoke_name>`.
 */
const INVOKE_HEAD = String.raw`<(?:antml:)?invoke(?:\s+name="([^"]*)"|\s+([A-Za-z0-9_-]+))\s*>|<(?:antml:)?invoke_name>\s*([^<]*?)\s*<\/(?:antml:)?invoke_name>`;
const INVOKE_START = new RegExp(INVOKE_HEAD);
const INVOKE_AT = new RegExp(INVOKE_HEAD, 'y');
const INVOKE_CLOSE = /<\/(?:antml:)?invoke(?:_name)?>/g;
/**
 * A native call left in an answer's text that no rule here reads (an invoke
 * head followed by a parameter): never handed to the client as prose. Markup
 * the answer merely shows (in a code span or fence, or XML that is no call)
 * stays text.
 */
const LEFTOVER_CALL = /<(?:antml:)?invoke(?:_name)?\b[^>]*>[\s\S]*?<(?:antml:)?parameter\s+name=/;

/** The text with code fences and spans blanked out (same length, so positions hold). */
function maskCode(text: string): string {
  const blank = (code: string) => code.replace(/[^\n]/g, ' ');
  return text.replace(/```[\s\S]*?(?:```|$)/g, blank).replace(/`[^`\n]*`/g, blank);
}

/** The first match of a global `pattern` that lies outside the content of a call tag, or -1. */
function searchOutsideCalls(text: string, tag: string, pattern: RegExp): number {
  for (const match of text.matchAll(pattern)) {
    const open = text.lastIndexOf(`<${tag}>`, match.index);
    const close = open === -1 ? -1 : text.indexOf(`</${tag}>`, open);
    if (open === -1 || (close !== -1 && close < match.index!)) return match.index!;
  }
  return -1;
}
const BETWEEN_INVOKES = /(?:\s|<\/?(?:antml:)?function_calls>)*/y;
const PARAMETER = /<(?:antml:)?parameter\s+name="([^"]*)"\s*>([\s\S]*?)<\/(?:antml:)?parameter>/g;

/**
 * Claude's own tool call format, which a long context sometimes pulls the
 * model back to (`<invoke name="…"><parameter name="…">…</parameter></invoke>`,
 * optionally inside `<function_calls>`; heads per `INVOKE_HEAD`). Read as calls when it names the
 * caller's tools; text after the first run of calls is dropped, because it can
 * only be results the model made up. Markup inside code spans and fences is
 * text the answer shows, not a call. Null when the answer has no such call.
 */
function parseInvokeTurn(p: ToolProtocol, output: string): ParsedToolTurn | null {
  // A call the answer only shows (in a code span or fence) is text.
  const start = maskCode(output).search(INVOKE_START);
  if (start === -1) return null;
  const prose = output.slice(0, start).replace(/<(?:antml:)?function_calls>\s*$/, '').trim();
  const calls: GatewayToolCall[] = [];
  let at = start;
  for (;;) {
    BETWEEN_INVOKES.lastIndex = at;
    BETWEEN_INVOKES.exec(output);
    at = BETWEEN_INVOKES.lastIndex;
    INVOKE_AT.lastIndex = at;
    const head = INVOKE_AT.exec(output);
    if (!head) break;
    INVOKE_CLOSE.lastIndex = INVOKE_AT.lastIndex;
    const close = INVOKE_CLOSE.exec(output);
    if (!close) return { ok: false, problem: 'a tool call was not closed' };
    const body = output.slice(INVOKE_AT.lastIndex, close.index);
    at = INVOKE_CLOSE.lastIndex;
    const name = head[1] ?? head[2] ?? head[3]!;
    const tool = p.tools.find((t) => t.name === name);
    if (!tool) return { ok: false, problem: `"${name}" is not one of the provided tools` };
    const input: Record<string, unknown> = {};
    for (const param of body.matchAll(PARAMETER)) input[param[1]!] = parameterValue(tool, param[1]!, param[2]!);
    calls.push({ name, input });
  }
  return withChoice(p, prose, calls);
}

/** A native parameter is text; schema types other than string arrive as JSON. */
function parameterValue(tool: GatewayTool, name: string, raw: string): unknown {
  const properties = tool.schema.properties;
  const spec = properties && typeof properties === 'object' ? (properties as Record<string, unknown>)[name] : undefined;
  const type = spec && typeof spec === 'object' ? (spec as Record<string, unknown>).type : undefined;
  const types = Array.isArray(type) ? type : [type];
  if (types.includes('string')) return raw;
  try {
    return JSON.parse(raw.trim());
  } catch {
    return raw;
  }
}

function parseCall(p: ToolProtocol, raw: string): GatewayToolCall | string {
  let body = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body);
  if (fenced) body = fenced[1]!;
  const parsed = parseCallJson(body);
  if ('error' in parsed) return `${JSON_PROBLEM} (${parsed.error})`;
  const value = parsed.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'a tool call must be a JSON object with "name" and "input"';
  const { name, input } = value as Record<string, unknown>;
  if (typeof name !== 'string' || !p.tools.some((tool) => tool.name === name)) {
    return `"${typeof name === 'string' ? name : String(name)}" is not one of the provided tools`;
  }
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
    return `the input of "${name}" must be a JSON object`;
  }
  return { name, input: (input as Record<string, unknown> | undefined) ?? {} };
}

const JSON_PROBLEM = 'a tool call was not valid JSON';

/**
 * A call's JSON, strict first. Large arguments (a file's code) may carry a raw
 * newline or tab inside a string, which has one reading, so it is escaped and
 * the call parsed again. The error names the parser's reason and position,
 * never the content.
 */
function parseCallJson(body: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(body) };
  } catch (err) {
    const repaired = repairJsonStrings(body);
    if (repaired !== body) {
      try {
        return { value: JSON.parse(repaired) };
      } catch {
        // Report the original error: it points at what the model wrote.
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    return { error: message.replace(/,\s*"[\s\S]*" is not valid JSON$/, '') };
  }
}

/**
 * Escape control characters inside JSON strings (a raw newline is a newline).
 * Nothing else is touched: a backslash that starts no escape (`\d`) or an
 * unescaped quote has no single reading next to the string's other escapes,
 * and a guessed one could hand the client a silently wrong argument, which is
 * worse than the corrected retry.
 */
export function repairJsonStrings(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString && c === '\\') {
      out += c + (text[i + 1] ?? '');
      i++;
    } else if (c === '"') {
      out += c;
      inString = !inString;
    } else if (inString && c.charCodeAt(0) < 0x20) {
      out += c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * The note added to the instructions of a corrected retry. The rejected answer
 * itself is not shown again: a transcript ending in calls without results made
 * the model report that its tools had returned nothing (Hermes, 2026-12-06).
 */
export function correctionNote(p: ToolProtocol, problem: string): string {
  return [
    `# Correction`,
    '',
    `A first attempt at this reply was discarded because ${problem}. None of its tool calls were run, so nothing is missing and no result is pending: write this reply anew.`,
    `Call only these tools, by their exact names: ${p.tools.map((tool) => tool.name).join(', ')}. Use exactly the <${callTag(p)}>…</${callTag(p)}> format from the instructions.`,
    ...(problem.startsWith(JSON_PROBLEM)
      ? ['Keep each call\'s JSON on one line: inside a string write a newline as \\n, a tab as \\t, a double quote as \\" and a backslash as \\\\.']
      : []),
  ].join('\n');
}

/**
 * Run one turn with the tool protocol: the attempt, and one corrected retry
 * when the answer cannot be used. `attempt` receives null first, then the note
 * to add to the instructions (the transcript stays as it was).
 */
export async function runToolTurn<R>(
  p: ToolProtocol,
  attempt: (correction: string | null) => Promise<R>,
  outputOf: (result: R) => string,
  onRetry?: (problem: string) => void,
): Promise<{ results: R[]; turn: { text: string; calls: GatewayToolCall[] } }> {
  const first = await attempt(null);
  const parsed = parseToolTurn(p, outputOf(first));
  if (parsed.ok) return { results: [first], turn: parsed };
  onRetry?.(parsed.problem);
  const second = await attempt(correctionNote(p, parsed.problem));
  const again = parseToolTurn(p, outputOf(second));
  if (again.ok) return { results: [first, second], turn: again };
  throw new ApiError(`The backend did not produce a usable tool call: ${again.problem}.`, {
    status: 502, code: 'tool_call_invalid', type: 'api_error',
  });
}

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A random id in the provider's style (`toolu_…`, `call_…`). */
export function toolCallId(prefix: string): string {
  const bytes = randomBytes(24);
  let out = '';
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return `${prefix}${out}`;
}
