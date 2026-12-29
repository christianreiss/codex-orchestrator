/** A plain turn on a Claude backend streams its text while the CLI writes it; every other stream waits for the finished answer. */
import { afterEach, describe, expect, it } from 'vitest';
import { ANT_UPF, chat, cleanupHarness, GW_EMU, harness, messages, type Harness } from './harness.js';

afterEach(cleanupHarness);

const ASK = [{ role: 'user', content: 'hi' }];
const RESULT = { status: 'ok', output: 'one two', finish_reason: 'stop', native_stop_reason: 'end_turn',
  input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/** Answers like the runner: NDJSON for `stream`, else one object. `last` replaces the final line. */
function runner(h: Harness, last: unknown = { type: 'result', result: RESULT }): void {
  h.runner.mockImplementation(async (_url: unknown, init?: RequestInit) => {
    if ((JSON.parse(String(init?.body)) as { stream?: boolean }).stream !== true) return Response.json(RESULT);
    const lines = [{ type: 'start', input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      { type: 'text', text: 'one ' }, { type: 'text', text: 'two' }, last];
    return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), { headers: { 'content-type': 'application/x-ndjson' } });
  });
}
const deltas = (payload: string) => [...payload.matchAll(/"(?:text_delta","text|delta":\{"content)":"([^"]*)"/g)].map((match) => match[1]);
const onClaude = () => harness({ settings: [['api_surface_backend_openai', 'claude']] });

describe('live streaming', () => {
  it('Messages', async () => {
    const h = await harness();
    runner(h);
    const reply = await messages(h, ANT_UPF, { stream: true });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(h.dispatched()).toMatchObject({ engine: 'claude', stream: true });
    expect(deltas(reply.payload)).toEqual(['one ', 'two']);
    expect(reply.payload).toContain('"stop_reason":"end_turn"');
  });

  it('Chat Completions with a Claude backend', async () => {
    const h = await onClaude();
    runner(h);
    const reply = await chat(h, GW_EMU, { messages: ASK, stream: true });
    expect(h.dispatched()).toMatchObject({ engine: 'claude', stream: true });
    expect(deltas(reply.payload)).toEqual(['one ', 'two']);
    expect(reply.payload.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('sends a failure after the first text as the error of the stream', async () => {
    const h = await onClaude();
    runner(h, { type: 'error', status: 504, detail: 'exec timeout' });
    for (const reply of [await messages(h, ANT_UPF, { stream: true }), await chat(h, GW_EMU, { messages: ASK, stream: true })]) {
      expect(reply.statusCode).toBe(200);
      expect(deltas(reply.payload)).toEqual(['one ', 'two']);
      expect(reply.payload).toContain('exec timeout');
      expect(reply.payload).not.toMatch(/message_stop|\[DONE\]/);
    }
  });

  it('waits for the finished answer where the gateway may still change or repeat it', async () => {
    const h = await onClaude();
    runner(h);
    const tool = { name: 'weather', input_schema: { type: 'object' } };
    const format = { type: 'json_schema', schema: {} };
    const replies = [
      await messages(h, ANT_UPF, { stream: true, tools: [tool] }),
      await messages(h, ANT_UPF, { stream: true, stop_sequences: ['END'] }),
      await messages(h, ANT_UPF, {}),
      await chat(h, GW_EMU, { messages: ASK, stream: true, tools: [{ type: 'function', function: { name: 'weather' } }] }),
    ];
    for (const reply of replies) expect(reply.payload, reply.payload).toContain('one two');
    await messages(h, ANT_UPF, { stream: true, output_config: { format } });
    await messages(h, ANT_UPF, { stream: true, tools: [{ type: 'web_search_20250305', name: 'web_search' }] });
    expect(h.runner.mock.calls.length).toBeGreaterThanOrEqual(6);
    for (const call of h.runner.mock.calls) expect(JSON.parse(String(call[1]?.body))).not.toHaveProperty('stream');
  });

  it('keeps the synthesized stream of the other engines', async () => {
    const h = await harness();
    runner(h);
    const reply = await chat(h, GW_EMU, { messages: ASK, stream: true });
    expect(h.dispatched()).toMatchObject({ engine: 'codex' });
    expect(h.dispatched()).not.toHaveProperty('stream');
    expect(deltas(reply.payload)).toEqual(['one two']);
  });
});
