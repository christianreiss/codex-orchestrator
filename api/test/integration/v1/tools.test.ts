import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerOpenAiCompatRoutes } from '../../../src/routes/v1/index.js';
import type { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import type { OpenaiApiKey } from '../../../src/db/schema.js';
import { RunnerOpenAiAdapter } from '../../../src/services/adapters/runner-openai.js';
import type { Engine } from '../../../src/util/engine.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { sha256Hex } from '../../../src/security/hash.js';

/**
 * Function tools on the emulated `/v1` source (gateway tool protocol), through
 * the real runner adapter with the runner's HTTP answer stubbed: what the
 * backend is sent, and what the client gets back.
 */

const KEY = 'sk-cdx-' + 't'.repeat(64);
const WEATHER = { type: 'function', function: { name: 'get_weather', description: 'Weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };
const TIME = { type: 'function', function: { name: 'get_time', parameters: { type: 'object', properties: {} } } };

async function harness(answers: string[], engine: Engine = 'claude') {
  const dispatched: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    dispatched.push(body);
    const nonce = /tool_call_([0-9a-f]{8})/.exec(`${body.system ?? ''}${body.prompt ?? ''}`)?.[1] ?? 'none';
    const output = (answers[Math.min(dispatched.length, answers.length) - 1] ?? '').replaceAll('{tag}', `tool_call_${nonce}`);
    return new Response(JSON.stringify({
      status: 'ok', output, usage_known: true, input_tokens: 10, output_tokens: 5,
      cache_read_input_tokens: 0, cache_creation_input_tokens: 0, finish_reason: 'stop',
    }));
  }) as typeof fetch);
  const adapter = new RunnerOpenAiAdapter({ engine, execUrl: 'http://runner/exec', sharedSecret: 's', timeoutSeconds: 60, authSnapshot: async () => ({ tokens: {} }) });
  const app = Fastify({ logger: false });
  const keyRecord = {
    id: 1, name: 'tools', keyPrefix: KEY.slice(0, 16), keyHash: sha256Hex(KEY), adminUserId: null,
    isActive: 1, useCount: 0, lastUsedAt: null, expiresAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    engine: 'codex', backendEngine: null, source: null, fallback: null, providerKeyId: null,
  } as OpenaiApiKey;
  app.decorateRequest('clientIp', '127.0.0.1');
  await app.register(cookie);
  await app.register(requestIdPlugin);
  await app.register(envelopePlugin);
  await registerOpenAiCompatRoutes(app, { db: memoryOwner().db, env: {} as never, keyring: {} as never }, {
    keys: { findActiveByBearer: async (t: string) => (t === KEY ? keyRecord : null), touch: async () => {} } as unknown as OpenAiKeyService,
    killSwitch: { isDisabled: async () => false, throwIfDisabled: async () => {} },
    adapter,
  });
  await app.ready();
  return { app, dispatched };
}

const post = (app: FastifyInstance, url: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, payload });

afterEach(() => vi.unstubAllGlobals());

describe('/v1/chat/completions with function tools', () => {
  const history = [
    { role: 'system', content: 'You are terse.' },
    { role: 'user', content: 'Weather in Berlin and the time?' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_A', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Berlin"}' } }] },
    { role: 'tool', tool_call_id: 'call_A', content: '{"temp":4}' },
  ];

  it('answers tool_calls and sends the round trip and the catalog to the backend', async () => {
    const { app, dispatched } = await harness(['<{tag}>{"name":"get_time","input":{}}</{tag}>']);
    const r = await post(app, '/v1/chat/completions', { model: 'gpt-6.1-terra', messages: history, tools: [WEATHER, TIME] });
    expect(r.statusCode, r.payload).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.choices[0]).toMatchObject({
      finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: [{ id: expect.stringMatching(/^call_/), type: 'function', function: { name: 'get_time', arguments: '{}' } }] },
    });
    const sent = dispatched[0]!;
    expect(sent).toMatchObject({ builtin_tools: false, engine: 'claude' });
    const nonce = /tool_call_([0-9a-f]{8})/.exec(String(sent.system))![1];
    // The runner stops the CLI where a result the model made up would begin.
    expect((sent.stop_texts as string[])[0]).toBe(`<tool_result_${nonce}`);
    expect((sent.call_tags as string[][])[0]).toEqual([`<tool_call_${nonce}>`, `</tool_call_${nonce}>`]);
    expect(sent.quoted_tags).toEqual([[`<tool_call_${nonce}>`, `</tool_call_${nonce}>`]]);
    expect(sent.end_texts as string[]).toContain('</invoke>');
    expect(String(sent.system)).toMatch(/^You are terse\.\n# Tools/);
    expect(String(sent.system)).toContain('"name": "get_weather"');
    expect(String(sent.prompt)).toContain(`<tool_call_${nonce}>{"id":"call_A","name":"get_weather","input":{"city":"Berlin"}}</tool_call_${nonce}>`);
    expect(String(sent.prompt)).toContain(`<tool_result_${nonce} id="call_A" name="get_weather">{"temp":4}</tool_result_${nonce}>`);
    await app.close();
  });

  it('streams the call as one tool_calls delta and finish_reason tool_calls', async () => {
    const { app } = await harness(['Checking.<{tag}>{"name":"get_weather","input":{"city":"Paris"}}</{tag}>']);
    const r = await post(app, '/v1/chat/completions', { model: 'gpt-6.1-terra', messages: history.slice(0, 2), tools: [WEATHER], stream: true });
    expect(r.statusCode).toBe(200);
    const frames = r.payload.split('\n\n').filter((f) => f.startsWith('data: ') && f !== 'data: [DONE]').map((f) => JSON.parse(f.slice(6)));
    const deltas = frames.map((f) => f.choices[0]?.delta);
    expect(deltas).toContainEqual({ content: 'Checking.' });
    expect(deltas).toContainEqual({ tool_calls: [{ index: 0, id: expect.stringMatching(/^call_/), type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] });
    expect(frames.at(-1).choices[0].finish_reason).toBe('tool_calls');
    expect(r.payload.trimEnd().endsWith('data: [DONE]')).toBe(true);
    await app.close();
  });

  it('honors the legacy functions API, parallel_tool_calls and a named choice', async () => {
    const two = '<{tag}>{"name":"get_weather","input":{"city":"A"}}</{tag}><{tag}>{"name":"get_time","input":{}}</{tag}>';
    const { app, dispatched } = await harness([two]);
    const legacy = JSON.parse((await post(app, '/v1/chat/completions', {
      model: 'gpt-6.1-terra',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: null, function_call: { name: 'get_time', arguments: '{}' } }, { role: 'function', name: 'get_time', content: '12:00' }],
      functions: [WEATHER.function, TIME.function],
      function_call: { name: 'get_weather' },
    })).payload);
    expect(legacy.choices[0]).toMatchObject({ finish_reason: 'function_call', message: { function_call: { name: 'get_weather', arguments: '{"city":"A"}' } } });
    expect(legacy.choices[0].message).not.toHaveProperty('tool_calls');
    expect(String(dispatched[0]!.system)).toContain('In this reply you must call the tool "get_weather".');
    expect(String(dispatched[0]!.prompt)).toContain('name="get_time">12:00</tool_result_');

    const single = JSON.parse((await post(app, '/v1/chat/completions', { model: 'gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }], tools: [WEATHER, TIME], parallel_tool_calls: false })).payload);
    expect(single.choices[0].message.tool_calls).toHaveLength(1);
    await app.close();
  });

  it('retries once and answers 502 tool_call_invalid instead of a broken call, streaming too', async () => {
    const { app, dispatched } = await harness(['<{tag}>{"name":"get_weather","input":"Berlin"}</{tag}>', 'no call']);
    const r = await post(app, '/v1/chat/completions', { model: 'gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }], tools: [WEATHER], tool_choice: 'required' });
    expect(r.statusCode).toBe(502);
    expect(JSON.parse(r.payload)).toMatchObject({ error: { code: 'tool_call_invalid' } });
    expect(dispatched).toHaveLength(2);
    expect(JSON.stringify(dispatched[1])).toContain('discarded because the input of \\"get_weather\\" must be a JSON object');
    expect(JSON.stringify(dispatched[1])).not.toContain('Berlin');

    const s = await post(app, '/v1/chat/completions', { model: 'gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }], tools: [WEATHER], tool_choice: 'required', stream: true });
    expect(s.statusCode).toBe(502);
    expect(JSON.parse(s.payload)).toMatchObject({ error: { code: 'tool_call_invalid' } });
    const sampling = await post(app, '/v1/chat/completions', { model: 'gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }], stream: true, temperature: 0 });
    expect(sampling.statusCode).toBe(400);
    expect(JSON.parse(sampling.payload)).toMatchObject({ error: { code: 'unsupported_generation_control' } });
    await app.close();
  });

  it('runs on Codex with the instructions inline in the transcript', async () => {
    const { app, dispatched } = await harness(['<{tag}>{"name":"get_time","input":{}}</{tag}>'], 'codex');
    const r = await post(app, '/v1/chat/completions', { model: 'gpt-6.1-terra', messages: [{ role: 'user', content: 'time?' }], tools: [TIME] });
    expect(r.statusCode, r.payload).toBe(200);
    expect(JSON.parse(r.payload).choices[0].finish_reason).toBe('tool_calls');
    expect(dispatched[0]).not.toHaveProperty('system');
    expect(String(dispatched[0]!.prompt)).toMatch(/^system: # Tools/);
    await app.close();
  });
});

describe('/v1/responses with function tools', () => {
  const tools = [{ type: 'function', name: 'lookup', description: 'Look a term up.', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];

  it('answers function_call items and reads function_call / function_call_output input items', async () => {
    const { app, dispatched } = await harness(['Looking.\n<{tag}>{"name":"lookup","input":{"q":"gateway"}}</{tag}>']);
    const r = await post(app, '/v1/responses', {
      model: 'gpt-6.1-terra',
      instructions: 'Be helpful.',
      tools,
      input: [
        { role: 'user', content: 'What is a gateway?' },
        { type: 'reasoning', id: 'rs_1', summary: [] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"proxy"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'A proxy forwards requests.' },
      ],
    });
    expect(r.statusCode, r.payload).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.output.map((item: { type: string }) => item.type)).toEqual(['message', 'function_call']);
    expect(body.output[0].content[0].text).toBe('Looking.');
    expect(body.output[1]).toMatchObject({ type: 'function_call', call_id: expect.stringMatching(/^call_/), id: expect.stringMatching(/^fc_/), name: 'lookup', arguments: '{"q":"gateway"}', status: 'completed' });
    expect(body).toMatchObject({ tools, parallel_tool_calls: true, tool_choice: 'auto' });
    const sent = String(dispatched[0]!.prompt);
    expect(sent).toContain('{"id":"call_1","name":"lookup","input":{"q":"proxy"}}');
    expect(sent).toContain('id="call_1" name="lookup">A proxy forwards requests.</tool_result_');
    expect(String(dispatched[0]!.system)).toMatch(/^Be helpful\.\n# Tools/);
    await app.close();
  });

  it('answers only the call when the model wrote no text, and text when it called nothing', async () => {
    const { app } = await harness(['<{tag}>{"name":"lookup","input":{"q":"x"}}</{tag}>', 'Just text.']);
    const call = JSON.parse((await post(app, '/v1/responses', { model: 'gpt-6.1-terra', tools, input: 'x?' })).payload);
    expect(call.output.map((item: { type: string }) => item.type)).toEqual(['function_call']);
    const text = JSON.parse((await post(app, '/v1/responses', { model: 'gpt-6.1-terra', tools, input: 'y?' })).payload);
    expect(text.output).toMatchObject([{ type: 'message', content: [{ text: 'Just text.' }] }]);
    await app.close();
  });
});
