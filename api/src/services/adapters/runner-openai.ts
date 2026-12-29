import { assertRunnerPrompt, promptParts } from './runner-prompt.js';
import { RUNNER_FETCH, runnerFetchFailure, withRunnerCancellation } from './runner-cancellation.js';
import { readRunnerAnswer, type RunnerLive } from './runner-stream.js';
import { randomBytes } from 'node:crypto';
import { ApiError } from '../../http/errors.js';
import { requireWebSearch, type WebSearchPolicy } from '../anthropic-web-search.js';
import { searchCallItems, searchText, type UrlCitation, type WebSearchCallItem } from '../gateway-emulated/openai-web-search.js';
import {
  assertControlsSupported,
  capabilitiesFor,
  stopReasonFor,
} from '../transport-capabilities.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINE_LABELS, type Engine } from '../../util/engine.js';
import type { Env } from '../../env.js';

/**
 * Talks to the codex runner over HTTP using the shared-secret header the runner
 * expects (`X-Runner-Auth`). The runner exposes
 * a `/exec` endpoint that takes a flat prompt + optional images and returns a
 * `{ status: 'ok', output, input_tokens, output_tokens }` payload. We translate
 * OpenAI-shape requests into the runner's contract here and serialize the
 * result back into the OpenAI-shape response body so the route doesn't have to
 * know about the runner's wire format.
 *
 * When the env vars are unset the constructor throws — callers must check
 * `isConfigured(env)` first and surface a `backend_unavailable` 503 to clients.
 */

export interface OpenAiMessageImage {
  url: string;
  detail?: string;
}

export interface OpenAiMessage {
  role: string;
  content: string | Array<Record<string, unknown>>;
}

export interface OpenAiGenerationParams {
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  /** OpenAI `stop` — accepted as string or array; mapped to runner `stop_sequences`. */
  stop?: string | string[];
  system?: string;
  /** A level the model has (`gateway-emulated/effort.ts`); absent: the model's default. */
  effort?: string;
}

export interface ChatCompletionResult {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      /** Null only on a tool-call answer without text, as the OpenAI API sends it. */
      content: string | null;
      /** The web links of a search turn's answer. */
      annotations?: Array<{ type: 'url_citation'; url_citation: UrlCitation }>;
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
      function_call?: { name: string; arguments: string };
    };
    /** Null when the CLI reported no stop reason. */
    finish_reason: string | null;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens: number };
    completion_tokens_details?: { reasoning_tokens: number };
  } | null;
}

export interface CompletionResult {
  id: string;
  object: 'text_completion';
  created: number;
  model: string;
  choices: Array<{
    text: string;
    index: number;
    logprobs: null;
    /** Null when the CLI reported no stop reason. */
    finish_reason: string | null;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  } | null;
}

export interface ResponsesMessageItem {
  id: string;
  type: 'message';
  status: 'completed' | 'incomplete';
  role: 'assistant';
  content: Array<{
    type: 'output_text';
    text: string;
    annotations: Array<{ type: 'url_citation' } & UrlCitation>;
    logprobs: never[];
  }>;
}

export interface ResponsesResult {
  id: string;
  object: 'response';
  created_at: number;
  status: 'completed' | 'incomplete';
  model: string;
  // Nullable-default fields the upstream `response` object always carries.
  // Required-without-default fields (`tools`, `tool_choice`, `text`) below
  // otherwise AttributeError under openai-python's typed Response object.
  error: null;
  incomplete_details: { reason: 'max_output_tokens' | 'content_filter' } | null;
  instructions: string | null;
  metadata: Record<string, never>;
  /** The request's tools, echoed (empty without tools). */
  tools: unknown[];
  tool_choice: unknown;
  /** The request's output format, echoed. */
  text: { format: unknown };
  output: Array<ResponsesMessageItem | WebSearchCallItem | {
    id: string;
    type: 'function_call';
    call_id: string;
    name: string;
    arguments: string;
    status: 'completed';
  }>;
  parallel_tool_calls: boolean;
  usage: {
    input_tokens: number;
    input_tokens_details: { cached_tokens: number } | null;
    output_tokens: number;
    output_tokens_details: { reasoning_tokens: number } | null;
    total_tokens: number;
  } | null;
}

export interface RunnerTurnOptions {
  /** A gateway tool protocol turn (`gateway-tools/`); the runner only logs it as one. */
  toolTurn?: boolean;
  /** Stop texts of a tool turn (`toolStopTexts`); see `RunnerClaudeAdapter`. */
  stopTexts?: string[];
  /** Call tags of a tool turn (`toolCallTags`); see `RunnerClaudeAdapter`. */
  callTags?: [string, string][];
  /** End texts of a tool turn (`toolEndTexts`); see `RunnerClaudeAdapter`. */
  endTexts?: string[];
  /** Quoted call tags of a tool turn (`toolQuotedTags`); see `RunnerClaudeAdapter`. */
  quotedTags?: [string, string][];
  /** Gets the answer's text while the CLI writes it; see `RunnerClaudeAdapter`. */
  live?: RunnerLive;
}

export interface RunnerOpenAiConfig {
  engine?: Engine;
  execUrl: string;
  sharedSecret: string;
  timeoutSeconds: number;
  /**
   * Optional auth-snapshot provider. When set, the adapter attaches the latest
   * canonical auth.json to every request. The host-auth code owns the snapshot service; the adapter
   * consumes it through this hook to avoid a hard import cycle.
   */
  authSnapshot?: (request?: { model?: string | null }) => Promise<unknown | null>;
  /**
   * Invoked once per successful runner exec — a real completion with the
   * canonical credential — with the exact snapshot used for that execution,
   * so overlapping requests can count as verification of their own generation.
   */
  onExecSuccess?: (authSnapshot: unknown) => void;
  /**
   * Called once the exec that used a `authSnapshot` snapshot is over, on
   * every path (success, runner failure, timeout, client abort), so a
   * per-request account lease is given back. Errors are ignored.
   */
  releaseAuthSnapshot?: (authSnapshot: unknown) => Promise<void> | void;
}

export function makeRunnerConfig(env: Env, engine: Engine = ENGINE_CODEX): RunnerOpenAiConfig | null {
  const url = env.AUTH_RUNNER_URL;
  if (!url || !env.AUTH_RUNNER_SHARED_SECRET) return null;
  const execUrl = runnerExecUrl(url);
  return {
    execUrl,
    engine,
    sharedSecret: env.AUTH_RUNNER_SHARED_SECRET,
    timeoutSeconds: env.AUTH_RUNNER_EXEC_TIMEOUT ?? 600,
  };
}

export function runnerExecUrl(url: string): string {
  const trimmed = url.replace(/\/$/, '');
  if (trimmed.endsWith('/exec')) return trimmed;
  if (/\/verify(?:-grok|-claude|-kimi)?$/.test(trimmed)) return trimmed.replace(/\/verify(?:-grok|-claude|-kimi)?$/, '/exec');
  return `${trimmed}/exec`;
}

export class RunnerOpenAiAdapter {
  private readonly capabilities;
  constructor(private readonly config: RunnerOpenAiConfig) {
    this.capabilities = capabilitiesFor('runner-cli', config.engine ?? ENGINE_CODEX);
  }

  async chatCompletions(
    messages: OpenAiMessage[],
    model: string,
    params: OpenAiGenerationParams = {},
    signal?: AbortSignal,
    options: RunnerTurnOptions = {},
  ): Promise<ChatCompletionResult> {
    return (await this.chatTurn(messages, model, params, signal, options)).completion;
  }

  /** A turn with the CLI's native web search; the route checked that this backend has one. */
  async searchCompletions(
    messages: OpenAiMessage[],
    model: string,
    policy: WebSearchPolicy,
    params: OpenAiGenerationParams = {},
    signal?: AbortSignal,
    options: RunnerTurnOptions = {},
  ): Promise<{ completion: ChatCompletionResult; searches: WebSearchCallItem[]; tail: string }> {
    const { completion, result } = await this.chatTurn(messages, model, params, signal, { ...options, webSearch: policy });
    const transcript = requireWebSearch(result.web_search);
    const choice = completion.choices[0]!;
    const { text, tail } = searchText(transcript, choice.message.content ?? '');
    return {
      completion: { ...completion, choices: [{ ...choice, message: { ...choice.message, content: text } }] },
      searches: searchCallItems(transcript),
      tail,
    };
  }

  private async chatTurn(
    messages: OpenAiMessage[],
    model: string,
    params: OpenAiGenerationParams,
    signal: AbortSignal | undefined,
    options: RunnerTurnOptions & { webSearch?: WebSearchPolicy },
  ): Promise<{ completion: ChatCompletionResult; result: RunnerResponse }> {
    // A backend that enforces `system` (Grok, Claude) gets system/developer
    // turns as its system instruction; Codex has nowhere to put one, so they
    // stay inline as `system:` transcript lines.
    const hoist = this.capabilities.controls.system === 'enforced';
    const systemMessages = hoist ? messages.filter(message => ['system', 'developer'].includes(message.role)) : [];
    const systemImages: OpenAiMessageImage[] = [];
    const system = systemMessages.map(message => renderMessageContent(message.content, systemImages, () => systemImages.length + 1)).filter(Boolean).join('\n');
    const { prompt, images, lines } = buildPromptPayload(hoist ? messages.filter(message => !systemMessages.includes(message)) : messages);
    images.push(...systemImages);
    if (system) params = { ...params, system: [params.system, system].filter(Boolean).join('\n') };
    const result = await this.runPrompt(prompt, model, images, params, signal, options, lines);
    const usage = runnerOpenAiUsage(result, this.config.engine ?? ENGINE_CODEX);
    return { result, completion: {
      id: `chatcmpl-${randomBytes(12).toString('hex')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: stringOrEmpty(result.output) },
          finish_reason: stopReasonFor(this.capabilities, this.config.engine === ENGINE_KIMI ? null : result.finish_reason),
        },
      ],
      usage,
    } };
  }

  async responses(
    messages: OpenAiMessage[],
    model: string,
    params: OpenAiGenerationParams = {},
    signal?: AbortSignal,
  ): Promise<ResponsesResult & { output: ResponsesMessageItem[] }> {
    const completion = await this.chatCompletions(messages, model, params, signal);
    return responseFromChatCompletion(completion, this.capabilities.reportsStopReason);
  }

  async completions(
    prompt: string,
    model: string,
    params: OpenAiGenerationParams = {},
    signal?: AbortSignal,
  ): Promise<CompletionResult> {
    const result = await this.runPrompt(prompt, model, [], params, signal);
    const usage = runnerOpenAiUsage(result, this.config.engine ?? ENGINE_CODEX);
    return {
      id: `cmpl-${randomBytes(12).toString('hex')}`,
      object: 'text_completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          text: stringOrEmpty(result.output),
          index: 0,
          logprobs: null,
          finish_reason: stopReasonFor(this.capabilities, this.config.engine === ENGINE_KIMI ? null : result.finish_reason),
        },
      ],
      usage,
    };
  }

  private async runPrompt(
    prompt: string,
    model: string,
    images: OpenAiMessageImage[],
    params: OpenAiGenerationParams,
    signal?: AbortSignal,
    options: RunnerTurnOptions & { webSearch?: WebSearchPolicy } = {},
    lines: readonly string[] = [],
  ): Promise<RunnerResponse> {
    signal?.throwIfAborted();
    assertRunnerPrompt(this.config.engine ?? ENGINE_CODEX, prompt, params.system);
    if ((this.config.engine === ENGINE_GROK || this.config.engine === ENGINE_KIMI) && images.length > 0) {
      throw new ApiError(`Image inputs are not supported by the ${ENGINE_LABELS[this.config.engine]} CLI transport`, {
        status: 400, code: 'unsupported_generation_control', type: 'invalid_request_error', param: 'images',
      });
    }
    if (prompt.trim() === '') {
      return { status: 'ok', output: '', input_tokens: 0, output_tokens: 0 };
    }

    // Refuse before dispatch. `codex exec` has no flags for the sampling
    // controls, so forwarding them produced a request whose instructions were
    // silently dropped — a caller asking for `temperature: 0` got a sampled
    // answer and no way to know.
    assertControlsSupported(
      {
        max_tokens: params.max_tokens,
        temperature: params.temperature,
        top_p: params.top_p,
        system: params.system,
        stop_sequences: params.stop,
      },
      this.capabilities,
    );

    // The resolved model restricts the lease: Claude Mythos takes only a CVP-verified account (model-entitlements.ts).
    const authPayload = this.config.authSnapshot ? await this.config.authSnapshot({ model }) : null;
    try {
      signal?.throwIfAborted();
      if (this.config.authSnapshot && authPayload === null) {
        throw new ApiError(
          'No auth credentials available. Upload auth.json first.',
          { status: 502, code: 'no_auth_snapshot', type: 'api_error' },
        );
      }

      const body: Record<string, unknown> = {
        auth_json: authPayload,
        prompt,
        ...promptParts(this.config.engine ?? ENGINE_CODEX, lines),
        images,
        model,
        engine: this.config.engine ?? ENGINE_CODEX,
        timeout_seconds: this.config.timeoutSeconds,
      };
      // `max_tokens` is `accepted-unenforceable`: it is forwarded because callers
      // and the protocol expect to be able to send it, and nothing downstream
      // reports a `max_tokens` finish reason on this transport as a result.
      if (params.max_tokens !== undefined) body.max_tokens = params.max_tokens;
      if (params.system !== undefined) body.system = params.system;
      if (params.effort !== undefined) body.effort = params.effort;
      // A gateway tool turn: the client's tools are in the instructions, the CLI's own stay off.
      if (options.webSearch) body.web_search = options.webSearch;
      if (options.live && this.capabilities.controls.stream === 'enforced') body.stream = true;
      if (options.toolTurn) body.builtin_tools = false;
      if (options.stopTexts?.length) body.stop_texts = options.stopTexts;
      if (options.callTags?.length) body.call_tags = options.callTags;
      if (options.endTexts?.length) body.end_texts = options.endTexts;
      if (options.quotedTags?.length) body.quoted_tags = options.quotedTags;

      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.config.sharedSecret.trim()) {
        headers['x-runner-auth'] = this.config.sharedSecret.trim();
      }

      return await withRunnerCancellation((this.config.timeoutSeconds + 5) * 1000, signal, async (activeSignal) => {
        let res: Response;
        const startedAt = performance.now();
        try {
          res = await fetch(this.config.execUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: activeSignal,
            ...RUNNER_FETCH,
          });
        } catch (err) {
          activeSignal.throwIfAborted();
          throw new ApiError(`Runner request failed: ${runnerFetchFailure(err, startedAt)}`, { status: 502, code: 'runner_unreachable', type: 'api_error' });
        }
        activeSignal.throwIfAborted();

        let decoded: unknown;
        try {
          decoded = await readRunnerAnswer(res, options.live);
        } catch {
          activeSignal.throwIfAborted();
          throw new ApiError('Invalid runner response', {
            status: 502,
            code: 'runner_bad_response',
            type: 'api_error',
          });
        }
        if (!decoded || typeof decoded !== 'object') {
          throw new ApiError('Invalid runner response', {
            status: 502,
            code: 'runner_bad_response',
            type: 'api_error',
          });
        }
        const obj = decoded as RunnerResponse & { error?: unknown; reason?: unknown; detail?: unknown };
        if (obj.status === 'ok') {
          activeSignal.throwIfAborted();
          this.config.onExecSuccess?.(authPayload);
          return obj;
        }
        const errorMsg =
          typeof obj.error === 'string'
            ? obj.error
            : typeof obj.reason === 'string'
              ? obj.reason
              : typeof obj.detail === 'string'
                ? obj.detail
                : 'Runner execution failed';
        throw new ApiError(errorMsg, { status: 502, code: 'runner_failed', type: 'api_error' });
      });
    } finally {
      if (authPayload !== null && authPayload !== undefined)
        await Promise.resolve(this.config.releaseAuthSnapshot?.(authPayload)).catch(() => {});
    }
  }
}

interface RunnerResponse {
  web_search?: unknown;
  status?: string;
  usage_known?: boolean;
  output?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  reasoning_tokens?: unknown;
  finish_reason?: string | null;
}

/** Grok and Codex runner input counts include cached input; Claude reports its buckets separately. */
export function runnerOpenAiUsage(result: RunnerResponse, engine: Engine): ChatCompletionResult['usage'] {
  if (engine === ENGINE_KIMI || result.usage_known === false) return null;
  if (engine === ENGINE_CLAUDE) return claudeOpenAiUsage(result);
  const prompt = nativeTokenCount(result.input_tokens);
  const completion = nativeTokenCount(result.output_tokens);
  const cacheRead = nativeTokenCount(result.cache_read_input_tokens);
  const cacheWrite = nativeTokenCount(result.cache_creation_input_tokens);
  const reasoning = nativeTokenCount(result.reasoning_tokens);
  if (prompt === null || completion === null || !Number.isSafeInteger(prompt + completion)) return null;
  if (engine === ENGINE_GROK) {
    // Older runners can attest the aggregate totals without supplying both
    // optional cache breakdowns. Only emit a breakdown actually present.
    if (result.usage_known !== true ||
        (result.cache_read_input_tokens != null && cacheRead === null) ||
        (result.cache_creation_input_tokens != null && cacheWrite === null) ||
        (cacheRead ?? 0) + (cacheWrite ?? 0) > prompt) return null;
  }
  return {
    prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
    ...(cacheRead === null ? {} : { prompt_tokens_details: { cached_tokens: cacheRead } }),
    ...(reasoning === null ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

export function nativeTokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Anthropic excludes cache reads/writes from the base input count. */
export function claudeOpenAiUsage(result: RunnerResponse): ChatCompletionResult['usage'] {
  const input = nativeTokenCount(result.input_tokens);
  const output = nativeTokenCount(result.output_tokens);
  const cacheRead = nativeTokenCount(result.cache_read_input_tokens);
  const cacheWrite = nativeTokenCount(result.cache_creation_input_tokens);
  if (result.usage_known === false || input === null || output === null || cacheRead === null || cacheWrite === null) return null;
  const prompt = input + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(prompt + output)) return null;
  const reasoning = nativeTokenCount(result.reasoning_tokens);
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    prompt_tokens_details: { cached_tokens: cacheRead },
    ...(reasoning === null ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

function stringOrEmpty(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function buildPromptPayload(messages: OpenAiMessage[]): {
  prompt: string;
  images: OpenAiMessageImage[];
  /** The transcript turn by turn; `prompt` is these lines joined. */
  lines: string[];
} {
  const lines: string[] = [];
  const images: OpenAiMessageImage[] = [];
  let imageNumber = 1;
  for (const message of messages) {
    const role = typeof message.role === 'string' && message.role.trim() !== ''
      ? message.role.trim()
      : 'user';
    const content = renderMessageContent(message.content, images, () => imageNumber++);
    if (content === '') continue;
    lines.push(`${role}: ${content}`);
  }
  return { prompt: lines.join('\n'), images, lines };
}

function renderMessageContent(
  content: unknown,
  images: OpenAiMessageImage[],
  nextImageNumber: () => number,
): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';

  const parts: string[] = [];
  for (const rawPart of content) {
    if (typeof rawPart === 'string') {
      const value = rawPart.trim();
      if (value !== '') parts.push(value);
      continue;
    }
    if (!rawPart || typeof rawPart !== 'object') continue;
    const part = rawPart as Record<string, unknown>;
    const type = typeof part.type === 'string' ? part.type.toLowerCase() : '';
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      const text = part.text;
      if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim());
      continue;
    }
    if (type === 'image_url' || type === 'input_image') {
      const imageUrl = part.image_url;
      let url: unknown = null;
      let detail: unknown = part.detail;
      if (imageUrl && typeof imageUrl === 'object') {
        const obj = imageUrl as Record<string, unknown>;
        url = obj.url;
        detail = obj.detail ?? detail;
      } else {
        url = imageUrl;
      }
      if (typeof url !== 'string' || url.trim() === '') continue;
      const image: OpenAiMessageImage = { url: url.trim() };
      if (typeof detail === 'string' && detail.trim() !== '') image.detail = detail.trim();
      images.push(image);
      parts.push(`[Image ${nextImageNumber()} attached]`);
    }
  }
  return parts.join('\n');
}

export function responseFromChatCompletion(
  completion: ChatCompletionResult,
  nativeTelemetry = false,
): ResponsesResult & { output: ResponsesMessageItem[] } {
  const responseId = deriveId(completion.id, 'resp_');
  const messageId = deriveId(completion.id, 'msg_');
  const content = completion.choices[0]?.message.content ?? '';
  const usage = completion.usage;
  const reason = completion.choices[0]?.finish_reason;
  const incomplete = nativeTelemetry && (reason === 'length' || reason === 'content_filter');
  return {
    id: responseId,
    object: 'response',
    created_at: completion.created,
    status: incomplete ? 'incomplete' : 'completed',
    model: completion.model,
    error: null,
    incomplete_details: incomplete ? { reason: reason === 'length' ? 'max_output_tokens' : 'content_filter' } : null,
    instructions: null,
    metadata: {},
    tools: [],
    tool_choice: 'auto',
    text: { format: { type: 'text' } },
    output: [
      {
        id: messageId,
        type: 'message',
        status: incomplete ? 'incomplete' : 'completed',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: content,
            annotations: (completion.choices[0]?.message.annotations ?? []).map(({ type, url_citation }) => ({ type, ...url_citation })),
            logprobs: [],
          },
        ],
      },
    ],
    parallel_tool_calls: false,
    usage: responseUsage(usage),
  };
}

export function responseUsage(usage: ChatCompletionResult['usage']): ResponsesResult['usage'] {
  return usage && {
    input_tokens: usage.prompt_tokens,
    input_tokens_details: usage.prompt_tokens_details ?? null,
    output_tokens: usage.completion_tokens,
    output_tokens_details: usage.completion_tokens_details ?? null,
    total_tokens: usage.total_tokens,
  };
}

function deriveId(sourceId: string, prefix: string): string {
  if (sourceId) {
    const suffix = sourceId.replace(/^[^-_]+[-_]/, '');
    if (suffix) return `${prefix}${suffix}`;
  }
  return `${prefix}${randomBytes(12).toString('hex')}`;
}

/**
 * Normalize OpenAI chat-style messages into the canonical
 * `{ role, content }[]` shape. Returns null if no usable message survives.
 */
export function normalizeChatMessages(raw: unknown): OpenAiMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: OpenAiMessage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const role = normalizeRole(obj.role);
    const content = normalizeMessageContent(obj.content);
    if (content === null) continue;
    out.push({ role, content });
  }
  return out.length > 0 ? out : null;
}

/**
 * Normalize the `/v1/responses` `input` shape (string | object | array) and
 * the optional `instructions` system prompt into a chat-style message list.
 */
export function normalizeResponsesInput(
  rawInput: unknown,
  rawInstructions: unknown,
): OpenAiMessage[] | null {
  const messages: OpenAiMessage[] = [];
  if (typeof rawInstructions === 'string' && rawInstructions.trim() !== '') {
    messages.push({ role: 'system', content: rawInstructions.trim() });
  }
  if (typeof rawInput === 'string') {
    const content = rawInput.trim();
    if (content === '') return null;
    messages.push({ role: 'user', content });
    return messages;
  }
  if (!Array.isArray(rawInput)) return null;

  const inputMessages: OpenAiMessage[] = [];
  for (const entry of rawInput) {
    if (typeof entry === 'string') {
      const content = entry.trim();
      if (content === '') continue;
      inputMessages.push({ role: 'user', content });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const role = normalizeRole(obj.role);
    const content = normalizeMessageContent(obj.content);
    if (obj.type === 'message' && content !== null) {
      inputMessages.push({ role, content });
      continue;
    }
    if (content !== null && obj.role !== undefined) {
      inputMessages.push({ role, content });
    }
  }

  if (inputMessages.length === 0) {
    const content = normalizeMessageContent(rawInput);
    if (content !== null) inputMessages.push({ role: 'user', content });
  }

  const combined = [...messages, ...inputMessages];
  return combined.length > 0 ? combined : null;
}

function normalizeRole(role: unknown): string {
  const candidate = typeof role === 'string' ? role.toLowerCase().trim() : 'user';
  return ['system', 'developer', 'assistant'].includes(candidate) ? candidate : 'user';
}

function normalizeMessageContent(
  content: unknown,
): string | Array<Record<string, unknown>> | null {
  if (typeof content === 'string') {
    const value = content.trim();
    return value !== '' ? value : null;
  }
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object' && looksLikeSinglePart(content as Record<string, unknown>)) {
      return normalizeMessageContent([content]);
    }
    return null;
  }
  const parts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (typeof part === 'string') {
      const value = part.trim();
      if (value !== '') parts.push({ type: 'text', text: value });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const normalized = normalizeContentPart(part as Record<string, unknown>);
    if (normalized !== null) parts.push(normalized);
  }
  if (parts.length === 0) return null;
  const only = parts[0];
  if (parts.length === 1 && only && only.type === 'text' && typeof only.text === 'string') {
    return only.text;
  }
  return parts;
}

function looksLikeSinglePart(content: Record<string, unknown>): boolean {
  return 'type' in content || 'text' in content || 'image_url' in content;
}

function normalizeContentPart(part: Record<string, unknown>): Record<string, unknown> | null {
  const type = typeof part.type === 'string' ? part.type.toLowerCase() : '';
  if (type === 'text' || type === 'input_text' || type === 'output_text') {
    const text = part.text;
    if (typeof text !== 'string') return null;
    const value = text.trim();
    if (value === '') return null;
    return { type: 'text', text: value };
  }
  if (type === 'image_url' || type === 'input_image') {
    const imageUrl = part.image_url;
    let url: unknown = null;
    let detail: unknown = part.detail;
    if (imageUrl && typeof imageUrl === 'object') {
      const obj = imageUrl as Record<string, unknown>;
      url = obj.url;
      detail = obj.detail ?? detail;
    } else {
      url = imageUrl;
    }
    if (typeof url !== 'string' || url.trim() === '') return null;
    const normalized: Record<string, unknown> = {
      type: 'image_url',
      image_url: { url: url.trim() } as Record<string, unknown>,
    };
    if (typeof detail === 'string' && detail.trim() !== '') {
      (normalized.image_url as Record<string, unknown>).detail = detail.trim();
    }
    return normalized;
  }
  return null;
}
