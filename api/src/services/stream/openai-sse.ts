import type { FastifyReply } from 'fastify';
import { ownerReadResponseGuard, ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { SSE_EARLY_FAILURE_MS, settledWithin } from '../../http/stream/anthropic-sse.js';
import type { LiveWriter } from '../../http/stream/live.js';
import type { ChatCompletionResult } from '../adapters/runner-openai.js';

/**
 * Server-Sent Events writer for OpenAI streaming endpoints. Each chunk is
 * emitted as one `data: <json>\n\n` frame and the stream is terminated with
 * `data: [DONE]\n\n` — the framing OpenAI clients expect.
 *
 * Setting `reply.envelopeRaw = true` opts the response out of the JSON
 * envelope onSend hook, so the framing reaches the wire unmodified.
 */
export function setupSseHeaders(reply: FastifyReply): void {
  reply.envelopeRaw = true;
  reply.header('content-type', 'text/event-stream');
  reply.header('cache-control', 'no-cache');
  reply.header('connection', 'keep-alive');
  reply.header('x-accel-buffering', 'no');
}

export interface SseEvent {
  data: unknown;
  event?: string;
}

export function formatSseFrame(event: SseEvent): string {
  let frame = '';
  if (event.event) frame += `event: ${event.event}\n`;
  frame += `data: ${JSON.stringify(event.data)}\n\n`;
  return frame;
}

export const SSE_DONE = 'data: [DONE]\n\n';

/**
 * Consume an async iterable of OpenAI-shape chunks and serialize them to the
 * raw reply socket. Closes the stream with `[DONE]` and `reply.raw.end()`.
 */
export async function pipeOpenAiStream(
  reply: FastifyReply,
  events: AsyncIterable<SseEvent>,
): Promise<void> {
  setupSseHeaders(reply);
  reply.hijack();
  const res = reply.raw;
  res.statusCode = 200;
  res.setHeader('content-type', 'text/event-stream');
  res.setHeader('cache-control', 'no-cache');
  res.setHeader('connection', 'keep-alive');
  try {
    for await (const ev of events) {
      res.write(formatSseFrame(ev));
    }
    res.write(SSE_DONE);
  } finally {
    res.end();
  }
}

/** An OpenAI-wire SSE response that is already committed: headers are out, frames follow. */
interface OpenAiStream {
  write(frame: string): void;
  /** An SSE comment, ignored by every SSE parser. */
  ping(): void;
  /** The owner response check of `openSseStream`. */
  recheck(): void;
  fail(err: unknown): void;
  end(): void;
}

function openOpenAiStream(reply: FastifyReply, wire: 'chat' | 'responses' = 'chat'): OpenAiStream {
  const runtime = reply.server.db ? ownerRuntimeFor(reply.server.db) : undefined;
  const guard = runtime ? ownerReadResponseGuard(runtime) : () => {};
  guard();
  setupSseHeaders(reply);
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const write = (frame: string) => {
    if (!res.writableEnded && !res.destroyed) res.write(frame);
  };
  const end = () => {
    if (!res.writableEnded) res.end();
  };
  return {
    write,
    ping: () => write(': keepalive\n\n'),
    recheck: guard,
    fail(err) {
      reply.request.gatewayFailure = err;
      const e = err && typeof err === 'object' ? (err as { message?: unknown; type?: unknown; code?: unknown }) : {};
      const message = typeof e.message === 'string' && e.message ? e.message : 'Internal server error';
      const code = typeof e.code === 'string' ? e.code : null;
      write(formatSseFrame(wire === 'responses'
        ? { event: 'error', data: { type: 'error', code, message, param: null, sequence_number: 0 } }
        : { data: { error: { message, type: typeof e.type === 'string' ? e.type : 'api_error', code, param: null } } }));
      end();
    },
    end,
  };
}

/** Milliseconds between keepalive comments while a turn runs (clients drop a silent stream). */
export const OPENAI_SSE_KEEPALIVE_MS = 15_000;

/**
 * Stream a turn that runs for a while. A turn that fails within
 * `SSE_EARLY_FAILURE_MS` (validation, auth, quota) throws before anything is
 * written, so the client gets the real HTTP status. Otherwise the headers
 * are committed, an SSE comment (`: keepalive`, ignored by every SSE parser)
 * goes out every `OPENAI_SSE_KEEPALIVE_MS` while `produce` runs, then its
 * chunks and `[DONE]`. A later failure is sent as an `error` data frame, as
 * the OpenAI API does mid-stream. A Responses stream (`responses`) ends without
 * `[DONE]` and fails with an `error` event.
 */
export async function streamOpenAiWithKeepalive(
  reply: FastifyReply,
  produce: () => Promise<SseEvent[]>,
  intervalMs = OPENAI_SSE_KEEPALIVE_MS,
  graceMs = SSE_EARLY_FAILURE_MS,
  wire: 'chat' | 'responses' = 'chat',
): Promise<void> {
  const pending = produce();
  const early = await settledWithin(pending, graceMs);
  if (early && !early.ok) throw early.error;
  const stream = openOpenAiStream(reply, wire);
  if (!early) stream.ping();
  const timer = early ? undefined : setInterval(stream.ping, intervalMs);
  try {
    const events = await pending;
    if (!early) stream.recheck();
    for (const ev of events) stream.write(formatSseFrame(ev));
    if (wire === 'chat') stream.write(SSE_DONE);
    stream.end();
  } catch (err) {
    stream.fail(err);
  } finally {
    clearInterval(timer);
  }
}

/** A Chat Completions stream whose text arrives while the turn runs (`streamLive`). Commits the headers. */
export function chatLiveWriter(reply: FastifyReply, model: string, opts: { includeUsage?: boolean } = {}): LiveWriter<ChatCompletionResult> {
  const stream = openOpenAiStream(reply);
  const id = `chatcmpl-${randomHex(12)}`;
  const created = Math.floor(Date.now() / 1000);
  let started = false;
  let streamed = '';
  /** The chunks of an answer with this text: the role, the text if any, then the end. */
  const chunks = (content: string, completion?: ChatCompletionResult): SseEvent[] => chatCompletionStreamEvents({
    ...completion, id, created, model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: completion?.choices[0]?.finish_reason ?? null }],
  }, opts);
  const send = (events: SseEvent[]) => events.forEach((event) => stream.write(formatSseFrame(event)));
  const start = () => {
    if (!started) send(chunks('').slice(0, 1));
    started = true;
  };
  return {
    ping: stream.ping,
    recheck: stream.recheck,
    start,
    text(delta) {
      start();
      if (delta === '') return;
      streamed += delta;
      send(chunks(delta).slice(1, 2));
    },
    finish(completion) {
      start();
      send(chunks((completion.choices[0]?.message.content ?? '').slice(streamed.length), completion).slice(1));
      stream.write(SSE_DONE);
      stream.end();
    },
    fail: stream.fail,
  };
}

/**
 * Build the chat.completion.chunk SSE event sequence from a fully-materialized
 * OpenAI chat-completion body. Mirrors `OpenAiCompat::chatCompletionStreamEvents`.
 *
 * When `includeUsage` is set (the caller passed `stream_options.include_usage`),
 * every content chunk carries `usage: null` and a final chunk with an empty
 * `choices` array and the materialized `usage` (nullable) is appended before `[DONE]`,
 * exactly as upstream OpenAI streams it. When unset, no usage is emitted (also
 * matching upstream).
 */
export function chatCompletionStreamEvents(
  completion: Record<string, unknown>,
  opts: { includeUsage?: boolean } = {},
): SseEvent[] {
  const id =
    typeof completion.id === 'string' && completion.id
      ? completion.id
      : `chatcmpl-${randomHex(12)}`;
  const created = typeof completion.created === 'number' ? completion.created : Math.floor(Date.now() / 1000);
  const model = typeof completion.model === 'string' ? completion.model : '';
  const content = extractChatCompletionContent(completion);
  const includeUsage = opts.includeUsage === true;

  const base = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
  };
  // Upstream sets usage:null on the streamed content chunks and carries the
  // real usage only on the trailing empty-choices chunk.
  const usageField = includeUsage ? { usage: null } : {};

  const events: SseEvent[] = [
    {
      data: {
        ...base,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '' },
            finish_reason: null,
          },
        ],
        ...usageField,
      },
    },
  ];

  if (content !== '') {
    events.push({
      data: {
        ...base,
        choices: [
          { index: 0, delta: { content }, finish_reason: null },
        ],
        ...usageField,
      },
    });
  }

  // Tool calls arrive whole: each call's arguments in its first delta, which
  // SDKs accumulate exactly like a run of fragments.
  const message = chatCompletionMessage(completion);
  const toolCalls = Array.isArray(message?.tool_calls) ? (message.tool_calls as Array<Record<string, unknown>>) : [];
  toolCalls.forEach((call, index) => {
    events.push({
      data: { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index, ...call }] }, finish_reason: null }], ...usageField },
    });
  });
  if (message?.function_call && typeof message.function_call === 'object') {
    events.push({
      data: { ...base, choices: [{ index: 0, delta: { function_call: message.function_call }, finish_reason: null }], ...usageField },
    });
  }

  if (Array.isArray(message?.annotations)) {
    events.push({
      data: { ...base, choices: [{ index: 0, delta: { annotations: message.annotations }, finish_reason: null }], ...usageField },
    });
  }

  events.push({
    data: {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: extractChatCompletionFinishReason(completion) }],
      ...usageField,
    },
  });

  if (includeUsage) {
    events.push({
      data: {
        ...base,
        choices: [],
        usage: extractUsage(completion),
      },
    });
  }

  return events;
}

/**
 * The event sequence of a Responses stream, built from the finished response:
 * every output item is added, filled in one delta and completed, in order, and
 * `response.completed` (or `response.incomplete`) carries the whole object.
 */
export function responsesStreamEvents(response: Record<string, unknown>): SseEvent[] {
  const events: SseEvent[] = [];
  const emit = (type: string, fields: Record<string, unknown>) => {
    events.push({ event: type, data: { type, sequence_number: events.length, ...fields } });
  };
  const items = Array.isArray(response.output) ? (response.output as Array<Record<string, unknown>>) : [];
  const started = { ...response, status: 'in_progress', incomplete_details: null, output: [], usage: null };
  emit('response.created', { response: started });
  emit('response.in_progress', { response: started });
  items.forEach((item, output_index) => {
    const at = { item_id: item.id, output_index };
    const added = (fields: Record<string, unknown>) =>
      emit('response.output_item.added', { output_index, item: { ...item, status: 'in_progress', ...fields } });
    if (item.type === 'message') {
      added({ content: [] });
      const parts = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
      parts.forEach((part, content_index) => {
        const here = { ...at, content_index };
        emit('response.content_part.added', { ...here, part: { ...part, text: '', annotations: [] } });
        if (part.text !== '') emit('response.output_text.delta', { ...here, delta: part.text, logprobs: [] });
        const annotations = Array.isArray(part.annotations) ? part.annotations : [];
        annotations.forEach((annotation, annotation_index) =>
          emit('response.output_text.annotation.added', { ...here, annotation_index, annotation }));
        emit('response.output_text.done', { ...here, text: part.text, logprobs: [] });
        emit('response.content_part.done', { ...here, part });
      });
    } else if (item.type === 'function_call') {
      added({ arguments: '' });
      emit('response.function_call_arguments.delta', { ...at, delta: item.arguments });
      emit('response.function_call_arguments.done', { ...at, name: item.name, arguments: item.arguments });
    } else {
      added({});
      if (item.type === 'web_search_call') {
        for (const step of ['in_progress', 'searching', 'completed']) emit(`response.web_search_call.${step}`, at);
      }
    }
    emit('response.output_item.done', { output_index, item });
  });
  emit(response.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response });
  return events;
}

/** Preserve the materialized result's counters and optional native detail buckets. */
function extractUsage(completion: Record<string, unknown>): Record<string, unknown> | null {
  const value = completion.usage;
  if (!value || typeof value !== 'object') return null;
  const usage = value as Record<string, unknown>;
  if (![usage.prompt_tokens, usage.completion_tokens, usage.total_tokens]
    .every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) return null;
  return usage;
}

function extractChatCompletionFinishReason(completion: Record<string, unknown>): string | null {
  const choices = completion.choices;
  if (!Array.isArray(choices)) return null;
  const first = choices[0] as Record<string, unknown> | undefined;
  return typeof first?.finish_reason === 'string' ? first.finish_reason : null;
}

function chatCompletionMessage(completion: Record<string, unknown>): Record<string, unknown> | undefined {
  const choices = completion.choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = (choices[0] as Record<string, unknown> | undefined)?.message;
  return message && typeof message === 'object' ? (message as Record<string, unknown>) : undefined;
}

function extractChatCompletionContent(completion: Record<string, unknown>): string {
  const choices = completion.choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0] as Record<string, unknown> | undefined;
  if (!first || typeof first !== 'object') return '';
  const message = first.message as Record<string, unknown> | undefined;
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  return typeof content === 'string' ? content : '';
}

function randomHex(bytes: number): string {
  let out = '';
  for (let i = 0; i < bytes; i++) {
    out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
  }
  return out;
}
