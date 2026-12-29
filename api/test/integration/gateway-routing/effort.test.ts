/** The effort of a request reaches the CLI on every wire; one the model lacks is named, not dropped in silence. */
import { afterEach, describe, expect, it } from 'vitest';
import { ANT_UPF, chat, cleanupHarness, GW_EMU, harness, messages, type Harness } from './harness.js';

afterEach(cleanupHarness);

const IGNORED = 'x-gateway-ignored';
const responses = (h: Harness, payload: Record<string, unknown>) => h.app.inject({
  method: 'POST', url: '/v1/responses', headers: { authorization: `Bearer ${GW_EMU}`, 'content-type': 'application/json' },
  payload: JSON.stringify({ input: 'hi', ...payload }),
});
const ask = (h: Harness, extra: Record<string, unknown>) => chat(h, GW_EMU, { messages: [{ role: 'user', content: 'hi' }], ...extra });

describe('effort on the emulated sources', () => {
  it.each(['low', 'medium', 'high', 'xhigh', 'max'])('Messages output_config.effort %s', async (effort) => {
    const h = await harness();
    const reply = await messages(h, ANT_UPF, { model: 'claude-opus-5-6', output_config: { effort } });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(h.dispatched()).toMatchObject({ engine: 'claude', model: 'claude-opus-5-6', effort });
    expect(reply.headers[IGNORED]).toBeUndefined();
  });

  it('goes along with a JSON format, tools and streaming', async () => {
    const h = await harness();
    const tools = [{ name: 'weather', input_schema: { type: 'object' } }];
    for (const extra of [{ stream: true }, { tools }, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }]) {
      await messages(h, ANT_UPF, { model: 'claude-opus-5-6', output_config: { effort: 'max' }, ...extra });
      expect(h.dispatched(), JSON.stringify(extra)).toMatchObject({ effort: 'max' });
    }
    h.runner.mockImplementation(async () => new Response(JSON.stringify({ status: 'ok', output: '{}' })));
    const format = { type: 'json_schema', schema: { type: 'object' } };
    const reply = await messages(h, ANT_UPF, { model: 'claude-opus-5-6', output_config: { effort: 'max', format } });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(h.dispatched()).toMatchObject({ effort: 'max' });
  });

  it('Chat Completions reasoning_effort and Responses reasoning.effort', async () => {
    const h = await harness();
    expect((await ask(h, { model: 'gpt-6-astra', reasoning_effort: 'xhigh' })).statusCode).toBe(200);
    expect(h.dispatched()).toMatchObject({ engine: 'codex', effort: 'xhigh' });
    expect((await responses(h, { model: 'gpt-6-astra', reasoning: { effort: 'high', summary: 'auto' } })).statusCode).toBe(200);
    expect(h.dispatched()).toMatchObject({ engine: 'codex', effort: 'high' });
  });

  it('keeps the default without the field', async () => {
    const h = await harness();
    for (const extra of [{}, { reasoning_effort: null }]) {
      const reply = await ask(h, extra);
      expect(reply.headers[IGNORED]).toBeUndefined();
      expect(h.dispatched()).not.toHaveProperty('effort');
    }
  });

  it('answers without a level the model lacks and names it', async () => {
    const h = await harness();
    const cases = [
      [await ask(h, { reasoning_effort: 'minimal' }), 'reasoning_effort'],
      [await ask(h, { reasoning_effort: 'minimal', stream: true }), 'reasoning_effort'],
      [await responses(h, { reasoning: { effort: 7 } }), 'reasoning.effort'],
      [await messages(h, ANT_UPF, { model: 'claude-haiku-4-5', output_config: { effort: 'low' } }), 'output_config.effort'],
      [await messages(h, ANT_UPF, { temperature: 0, output_config: { effort: 'ultra' } }), 'temperature, output_config.effort'],
    ] as const;
    for (const [reply, name] of cases) {
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.headers[IGNORED]).toBe(name);
    }
    for (const call of h.runner.mock.calls) expect(JSON.parse(String(call[1]?.body))).not.toHaveProperty('effort');
  });

  it('follows the backend that answers, not the wire', async () => {
    const grok = await harness({ settings: [['api_surface_backend_openai', 'grok']] });
    await ask(grok, { reasoning_effort: 'high' });
    expect(grok.dispatched()).toMatchObject({ engine: 'grok', effort: 'high' });
    const kimi = await harness({ settings: [['api_surface_backend_openai', 'kimi']] });
    const reply = await ask(kimi, { reasoning_effort: 'high' });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.headers[IGNORED]).toBe('reasoning_effort');
    expect(kimi.dispatched()).not.toHaveProperty('effort');
  });
});
