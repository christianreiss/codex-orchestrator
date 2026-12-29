import {ownerRuntimeFor,ownerReadResponseGuard} from '../../control-plane/state/runtime.js';
/**
 * Anthropic Server-Sent-Events emitter.
 *
 * Emits the canonical event sequence clients of the Anthropic API expect:
 *
 *   event: message_start         data: { type:'message_start', message:{…} }
 *   event: content_block_start   data: { type:'content_block_start', index:0, … }
 *   event: content_block_delta   data: { type:'content_block_delta', delta:{ … } }
 *   event: content_block_stop    data: { type:'content_block_stop', index:0 }
 *   event: message_delta         data: { type:'message_delta', delta:{…}, usage:{…} }
 *   event: message_stop          data: { type:'message_stop' }
 *
 * `messageStreamEvents` builds them from a *completed* response object, in one
 * shot at flush time; `messageLiveWriter` writes a turn whose text arrives while
 * the backend writes it (`live.ts`).
 *
 * Callers set `reply.envelopeRaw = true` and the correct content-type before
 * invoking this module; we only touch `reply.raw` (the Node `ServerResponse`).
 */
import { anthropicWireUsage } from '../../services/anthropic-compat.js';
import type { FastifyReply } from 'fastify';
import type { ClaudeMessageResponse } from '../../services/adapters/runner-claude.js';
import { CLAUDE_DEFAULT_MODEL } from '../../services/claude-models.js';
import type { LiveUsage } from '../../services/adapters/runner-stream.js';
import type { LiveWriter } from './live.js';

export interface AnthropicSseEvent {
  event: string;
  data: Record<string, unknown>;
}

/**
 * Build the canonical sequence of SSE events for a completed Anthropic message.
 */
export function messageStreamEvents(message: ClaudeMessageResponse): AnthropicSseEvent[] {
  const id = message.id || `msg_${randomHex(12)}`;
  const model = message.model || CLAUDE_DEFAULT_MODEL;
  const usage = anthropicWireUsage(message.usage);
  const content = message.content ?? [];
  if (content.some((block) => block.type !== 'text')) return serverToolStreamEvents(id, model, message, usage);
  let text = '';
  for (const block of content) {
    if (block.type === 'text') {
      text = block.text;
      break;
    }
  }

  return [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: usage.input_tokens,
            cache_creation_input_tokens: usage.cache_creation_input_tokens,
            cache_read_input_tokens: usage.cache_read_input_tokens,
            output_tokens: 0,
          },
        },
      },
    },
    {
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    },
    {
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      },
    },
    {
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: 0 },
    },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: {
          stop_reason: message.stop_reason ?? null,
          stop_sequence: message.stop_sequence ?? null,
        },
        usage: {
          output_tokens: usage.output_tokens,
          ...(usage.output_tokens_details ? { output_tokens_details: usage.output_tokens_details } : {}),
        },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ];
}

/**
 * The event sequence of a web search turn: every block in order, as the
 * Messages API streams it. A `server_tool_use` block starts with an empty
 * input and receives it as one `input_json_delta`; a server tool's result
 * arrives whole in its `content_block_start`;
 * `message_delta.usage` carries `server_tool_use`.
 */
function serverToolStreamEvents(
  id: string,
  model: string,
  message: ClaudeMessageResponse,
  usage: ReturnType<typeof anthropicWireUsage>,
): AnthropicSseEvent[] {
  const events: AnthropicSseEvent[] = [{
    event: 'message_start',
    data: {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens,
          output_tokens: 0,
        },
      },
    },
  }];
  message.content.forEach((block, index) => {
    if (block.type === 'text') {
      events.push(
        { event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } } },
      );
    } else if (block.type === 'server_tool_use' || block.type === 'tool_use') {
      events.push(
        { event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { ...block, input: {} } } },
        {
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } },
        },
      );
    } else {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: block } });
    }
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
  });
  events.push(
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: message.stop_reason ?? null, stop_sequence: message.stop_sequence ?? null },
        usage: {
          output_tokens: usage.output_tokens,
          ...(usage.output_tokens_details ? { output_tokens_details: usage.output_tokens_details } : {}),
          ...(usage.server_tool_use ? { server_tool_use: usage.server_tool_use } : {}),
        },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  );
  return events;
}

/** An SSE response that is already committed: headers are out, events follow. */
export interface SseStream {
  send(events: AnthropicSseEvent[]): void;
  /** A keepalive `ping` event, as the Messages API sends while a turn runs. */
  ping(): void;
  /** The Messages API's in-stream error event; ends the stream. */
  fail(err: unknown): void;
  end(): void;
  /**
   * Re-run the owner response check (the key or its route may have changed
   * while the turn ran); throws like it does before the headers.
   */
  recheck(): void;
}

/** How long a streamed turn may fail before the headers go out, so early refusals keep their HTTP status. */
export const SSE_EARLY_FAILURE_MS = 1_500;

/**
 * Wait up to `ms` for `pending`: its outcome if it settled by then, else
 * null. The promise keeps running (and is awaited later) either way.
 */
export async function settledWithin<T>(
  pending: Promise<T>,
  ms: number,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown } | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try {
    return await Promise.race([
      pending.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Commit the SSE headers of a Fastify reply and return the stream. After this
 * call the handler owns the response (`reply.hijack()`); it must end it.
 */
export function openSseStream(reply: FastifyReply): SseStream {
  reply.envelopeRaw = true;
  reply.header('content-type', 'text/event-stream; charset=utf-8');
  reply.header('cache-control', 'no-cache, no-transform');
  reply.header('connection', 'keep-alive');
  reply.header('x-accel-buffering', 'no'); // tell nginx-style proxies not to buffer
  reply.status(200);

  // Force Fastify to commit headers + own the body.
  const runtime=reply.server.db?ownerRuntimeFor(reply.server.db):undefined;
  const guard = runtime ? ownerReadResponseGuard(runtime) : () => {};
  guard();
  reply.hijack();
  const raw = reply.raw;
  // Headers are written lazily by hijack(); ensure they go out now.
  if (!raw.headersSent) {
    // Coerce header values to the Node http types (Fastify allows numbers).
    const headerEntries: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(reply.getHeaders())) {
      if (v === undefined) continue;
      headerEntries[k] = Array.isArray(v) ? v : String(v);
    }
    raw.writeHead(reply.statusCode, headerEntries);
  }
  const write = (evt: AnthropicSseEvent) => {
    if (raw.writableEnded || raw.destroyed) return;
    raw.write(`event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`);
  };
  return {
    send: (events) => events.forEach(write),
    ping: () => write({ event: 'ping', data: { type: 'ping' } }),
    fail: (err) => {
      reply.request.gatewayFailure = err;
      write({ event: 'error', data: streamErrorBody(err) });
      if (!raw.writableEnded) raw.end();
    },
    end: () => {
      if (!raw.writableEnded) raw.end();
    },
    recheck: guard,
  };
}

function streamErrorBody(err: unknown): Record<string, unknown> {
  const e = err && typeof err === 'object' ? (err as { message?: unknown; type?: unknown; status?: unknown }) : {};
  const message = typeof e.message === 'string' && e.message ? e.message : 'Internal server error';
  const type = typeof e.type === 'string' && e.type ? e.type : typeof e.status === 'number' && e.status < 500 ? 'invalid_request_error' : 'api_error';
  return { type: 'error', error: { type, message } };
}

/** A Messages stream whose text arrives while the turn runs (`streamLive`). Commits the headers. */
export function messageLiveWriter(reply: FastifyReply, model: string): LiveWriter<ClaudeMessageResponse> {
  const stream = openSseStream(reply);
  let started = false;
  let streamed: string | null = null;
  const start = (usage: LiveUsage): void => {
    if (started) return;
    started = true;
    stream.send([{ event: 'message_start', data: { type: 'message_start', message: {
      id: `msg_${randomHex(16)}`, type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null,
      usage: { ...inputUsage(usage), output_tokens: 0 },
    } } }]);
  };
  const text = (delta: string): void => {
    start({ input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null });
    if (streamed === null) {
      stream.send([{ event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }]);
    }
    streamed = (streamed ?? '') + delta;
    stream.send([{ event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } } }]);
  };
  return {
    ping: stream.ping,
    recheck: stream.recheck,
    start,
    text,
    finish(message) {
      start(message.usage);
      const whole = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
      const sent = streamed ?? '';
      if (streamed === null || whole.length > sent.length) text(whole.slice(sent.length));
      const [blockStop, delta, stop] = messageStreamEvents(message).slice(-3);
      // The counts are cumulative: the input's again, known by now if it was not at the start.
      const usage = { ...inputUsage(message.usage), ...(delta!.data.usage as Record<string, unknown>) };
      stream.send([blockStop!, { ...delta!, data: { ...delta!.data, usage } }, stop!]);
      stream.end();
    },
    fail: stream.fail,
  };
}

const inputUsage = (usage: LiveUsage) => ({
  input_tokens: usage.input_tokens ?? 0,
  cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
  cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
});

/** Seconds between keepalive pings while a turn runs (clients drop a stream silent for 120 s). */
export const SSE_KEEPALIVE_MS = 15_000;

/**
 * Stream a turn that runs for a while. A turn that fails within
 * `SSE_EARLY_FAILURE_MS` (validation, auth, quota) throws before anything is
 * written, so the client gets the real HTTP status; one that finishes that
 * fast is written in one go. Otherwise the headers are committed, a `ping`
 * goes out every `SSE_KEEPALIVE_MS` while `produce` runs, then its events;
 * a later failure is the stream's `error` event.
 */
export async function streamWithKeepalive(
  reply: FastifyReply,
  produce: () => Promise<AnthropicSseEvent[]>,
  intervalMs = SSE_KEEPALIVE_MS,
  graceMs = SSE_EARLY_FAILURE_MS,
): Promise<void> {
  const pending = produce();
  const early = await settledWithin(pending, graceMs);
  if (early && !early.ok) throw early.error;
  const stream = openSseStream(reply);
  if (early) {
    stream.send(early.value);
    stream.end();
    return;
  }
  stream.ping();
  const timer = setInterval(() => stream.ping(), intervalMs);
  try {
    const events = await pending;
    stream.recheck();
    stream.send(events);
    stream.end();
  } catch (err) {
    stream.fail(err);
  } finally {
    clearInterval(timer);
  }
}

/**
 * Set the headers + body for a Fastify SSE reply. After this call, the response
 * is complete (Node `res.end()` was invoked); the handler should `return reply`
 * (or `return undefined`).
 */
export async function writeSseResponse(
  reply: FastifyReply,
  events: AnthropicSseEvent[],
): Promise<void> {
  const stream = openSseStream(reply);
  stream.send(events);
  stream.end();
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}
