import { describe, expect, it } from 'vitest';
import Fastify, { type FastifyReply } from 'fastify';
import { ApiError } from '../../../src/http/errors.js';
import { messageLiveWriter, messageStreamEvents } from '../../../src/http/stream/anthropic-sse.js';
import { streamLive, type LiveWriter } from '../../../src/http/stream/live.js';
import type { ClaudeMessageResponse } from '../../../src/services/adapters/runner-claude.js';
import type { ChatCompletionResult } from '../../../src/services/adapters/runner-openai.js';
import type { RunnerLive } from '../../../src/services/adapters/runner-stream.js';
import { chatCompletionStreamEvents, chatLiveWriter } from '../../../src/services/stream/openai-sse.js';

/** Turns whose text goes out while the backend writes it, on both wires. */
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const refused = () => new ApiError('nope', { status: 429, code: 'quota_reserve', type: 'rate_limit_error' });
const usage = { input_tokens: 7, cache_creation_input_tokens: 1, cache_read_input_tokens: 40 };

const message = (text: string): ClaudeMessageResponse => ({
  id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text }], model: 'claude-x',
  stop_reason: 'end_turn', stop_sequence: null, usage: { ...usage, output_tokens: 3 },
});
const completion = (text: string): ChatCompletionResult => ({
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'claude-x',
  choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 48, completion_tokens: 3, total_tokens: 51 },
});

/** The fields these tests read, whichever wire the frame is from. */
interface FrameData {
  id?: string;
  message: { id: string };
  delta: { text: string };
  choices: Array<{ delta?: unknown; finish_reason: string | null }>;
  usage: unknown;
  error: { type: string; message: string };
}
interface Frame { event?: string; data: FrameData }
async function run<T>(
  open: (reply: FastifyReply) => LiveWriter<T>,
  produce: (live: RunnerLive, stop: AbortSignal) => Promise<T>,
  intervalMs = 1_000,
  graceMs = 1_000,
) {
  const app = Fastify({ logger: false });
  app.get('/s', async (_req, reply) => {
    await streamLive(produce, () => open(reply), intervalMs, graceMs);
    return reply;
  });
  const r = await app.inject({ method: 'GET', url: '/s' });
  await app.close();
  const frames: Frame[] = r.payload.split('\n\n').filter((frame) => frame.includes('data: ')).map((frame) => {
    const data = frame.slice(frame.indexOf('data: ') + 6);
    return { event: /^event: (.*)$/m.exec(frame)?.[1], data: (data === '[DONE]' ? data : JSON.parse(data)) as FrameData };
  });
  return { status: r.statusCode, type: String(r.headers['content-type']), payload: r.payload, frames };
}
const messages = (reply: FastifyReply) => messageLiveWriter(reply, 'claude-x');
const chat = (reply: FastifyReply) => chatLiveWriter(reply, 'claude-x', { includeUsage: true });

describe('messageLiveWriter', () => {
  it('writes the text as it comes, with the usage of the start and of the end', async () => {
    const { status, frames } = await run(messages, async (live) => {
      live.start(usage);
      live.text('Hel');
      await wait(20);
      live.text('lo');
      return message('Hello!');
    });
    expect(status).toBe(200);
    expect(frames.map((frame) => frame.event)).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_delta',
      'content_block_stop', 'message_delta', 'message_stop',
    ]);
    expect(frames[0]!.data.message).toMatchObject({ model: 'claude-x', content: [], usage: { ...usage, output_tokens: 0 } });
    expect(frames[0]!.data.message.id).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(frames.slice(2, 5).map((frame) => frame.data.delta.text)).toEqual(['Hel', 'lo', '!']);
    expect(frames[6]!.data).toMatchObject({ delta: { stop_reason: 'end_turn' }, usage: { ...usage, output_tokens: 3 } });
  });

  it('gives a turn without live text the sequence of a finished answer', async () => {
    for (const text of ['Hello', '']) {
      const { frames, payload } = await run(messages, async () => message(text));
      expect(frames.map((frame) => frame.event)).toEqual(messageStreamEvents(message(text)).map((event) => event.event));
      expect(payload).toContain(`"delta":{"type":"text_delta","text":"${text}"}`);
    }
  });
});

describe('chatLiveWriter', () => {
  it('writes chunks of one id, then the end, the usage and [DONE]', async () => {
    const { frames } = await run(chat, async (live) => {
      live.start(usage);
      live.text('Hel');
      live.text('lo');
      return completion('Hello');
    });
    const chunks = frames.slice(0, -1).map((frame) => frame.data);
    expect(frames.at(-1)!.data).toBe('[DONE]');
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(1);
    expect(chunks.map((chunk) => chunk.choices[0]?.delta)).toEqual([
      { role: 'assistant', content: '' }, { content: 'Hel' }, { content: 'lo' }, {}, undefined,
    ]);
    expect(chunks.at(-2)!.choices[0]!.finish_reason).toBe('stop');
    expect(chunks.at(-1)!.usage).toEqual(completion('').usage);
  });

  it('gives a turn without live text the chunks of a finished answer', async () => {
    const { frames } = await run(chat, async () => completion('Hello'));
    const expected = chatCompletionStreamEvents(completion('Hello') as unknown as Record<string, unknown>, { includeUsage: true });
    expect(frames.slice(0, -1).map((frame) => frame.data.choices)).toEqual(expected.map((event) => (event.data as Frame['data']).choices));
  });
});

describe.each([['messages', messages, message], ['chat', chat, completion]] as const)('streamLive (%s)', (_name, open, answer) => {
  const start = open as (reply: FastifyReply) => LiveWriter<unknown>;

  it('keeps the HTTP status of a turn that fails before its first event', async () => {
    const { status, type } = await run(start, async () => { await wait(5); throw refused(); });
    expect(status).toBe(429);
    expect(type).not.toContain('text/event-stream');
  });

  it('ends with an error event when the turn fails after its first text', async () => {
    const { status, frames } = await run(start, async (live) => { live.text('par'); await wait(5); throw refused(); });
    expect(status).toBe(200);
    expect(JSON.stringify(frames)).toContain('par');
    expect(frames.at(-1)!.data.error).toMatchObject({ type: 'rate_limit_error', message: 'nope' });
  });

  it('keeps a silent turn alive', async () => {
    const { payload } = await run(start, async () => { await wait(120); return answer('Hello'); }, 25, 10);
    expect(payload.match(/event: ping|: keepalive/g)!.length).toBeGreaterThanOrEqual(3);
    expect(payload).toContain('Hello');
  });

  it('stops the run when the response may no longer be served', async () => {
    let checks = 0;
    let reason: unknown;
    const { frames } = await run((reply) => ({ ...start(reply), recheck: () => { if (++checks > 1) throw refused(); } }), (live, stop) => {
      live.text('par');
      return new Promise((_resolve, reject) => {
        stop.addEventListener('abort', () => { reason = stop.reason; reject(stop.reason); });
      });
    }, 10);
    expect(reason).toBeInstanceOf(ApiError);
    expect(frames.at(-1)!.data.error.message).toBe('nope');
  });
});
