/**
 * What the subscription backends learned so that a client written for the
 * provider's API keeps working after a fallback: controls no CLI has, JSON
 * output formats, web search on the OpenAI wire and beside a client's tools.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANT_UPF, chat, cleanupHarness, expectFallback, GROK_UPF, GW_EMU, GW_UPF, harness, messages, type Harness,
} from './harness.js';

afterEach(cleanupHarness);

const ASK = [{ role: 'user', content: 'hi' }];
const WEATHER = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };
const usage = { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/** The runner answers these in order; the last one repeats. A function sees the dispatched body. */
type Answer = Record<string, unknown> | ((body: Record<string, unknown>) => Record<string, unknown>);
function answers(h: Harness, ...list: Answer[]): void {
  h.runner.mockImplementation(async (_url: unknown, init?: RequestInit) => {
    const next = list.length > 1 ? list.shift()! : list[0]!;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ status: 'ok', ...usage, ...(typeof next === 'function' ? next(body) : next) }));
  });
}

const search = (...content: unknown[]) => ({ web_search: { protocol: 1, requests: 1, content } });
const responses = (h: Harness, key: string, payload: Record<string, unknown>) => h.app.inject({
  method: 'POST', url: '/v1/responses', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  payload: JSON.stringify({ input: 'hi', ...payload }),
});
/** A call in the format the tool instructions of this turn define. */
const callIn = (body: Record<string, unknown>, name: string, input: unknown) => {
  const tag = /<(tool_call_[0-9a-zA-Z]+)>/.exec(`${String(body.system)}${String(body.prompt)}`)![1]!;
  return `<${tag}>${JSON.stringify({ name, input })}</${tag}>`;
};

describe('controls after a fallback', () => {
  it('drops what the CLI lacks, names it and applies stop sequences itself', async () => {
    const h = await harness();
    answers(h, { output: 'one END two' });
    const controls = { messages: ASK, temperature: 0, top_p: 0.5, stop: ['END'] };
    const reply = await chat(h, GW_UPF, controls);
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'upstream_unconfigured');
    expect(reply.headers['x-gateway-ignored']).toBe('temperature, top_p');
    expect(reply.json().choices[0]).toMatchObject({ message: { content: 'one ' }, finish_reason: 'stop' });
    expect(Object.keys(h.dispatched())).not.toEqual(expect.arrayContaining(['temperature']));

    const streamed = await chat(h, GW_UPF, { ...controls, stream: true });
    expect(streamed.headers['x-gateway-ignored']).toBe('temperature, top_p');
    expect(streamed.payload).not.toContain('two');

    const claude = await messages(h, ANT_UPF, { temperature: 0, top_k: 3, stop_sequences: ['END'] });
    expect(claude.statusCode, claude.body).toBe(200);
    expect(claude.headers['x-gateway-ignored']).toBe('temperature, top_k');
    expect(claude.json()).toMatchObject({ content: [{ type: 'text', text: 'one ' }], stop_reason: 'stop_sequence', stop_sequence: 'END' });

    const grok = await h.app.inject({
      method: 'POST', url: '/grok/v1/chat/completions', headers: { authorization: `Bearer ${GROK_UPF}` },
      payload: { messages: ASK, max_tokens: 5, top_k: 1 },
    });
    expect(grok.statusCode, grok.body).toBe(200);
    expect(grok.headers['x-gateway-ignored']).toBe('max_tokens, top_k');
  });

  it('stays strict on a direct subscription request', async () => {
    const h = await harness();
    const reply = await chat(h, GW_EMU, { messages: ASK, temperature: 0 });
    expect(reply.statusCode).toBe(400);
    expect(reply.json().error.code).toBe('unsupported_generation_control');
    expect(reply.headers['x-gateway-ignored']).toBeUndefined();
  });
});

describe('JSON output formats', () => {
  it('hands on only JSON that fits, on every wire', async () => {
    const h = await harness();
    const good = '{"city":"Siegen"}';
    const reset = () => answers(h, { output: 'It is Siegen.' }, { output: `\`\`\`json\n${good}\n\`\`\`` });
    reset();
    const viaChat = await chat(h, GW_EMU, { messages: ASK, response_format: { type: 'json_schema', json_schema: { name: 'w', schema: WEATHER } } });
    expect(viaChat.json().choices[0].message.content).toBe(good);
    expect(String(h.dispatched().prompt)).toContain('"required":["city"]');
    reset();
    const viaResponses = await responses(h, GW_EMU, { text: { format: { type: 'json_schema', name: 'w', schema: WEATHER } } });
    expect(viaResponses.json()).toMatchObject({ text: { format: { type: 'json_schema' } }, output: [{ content: [{ text: good }] }] });
    reset();
    const viaMessages = await messages(h, ANT_UPF, { output_config: { format: { type: 'json_schema', schema: WEATHER } } });
    expect(viaMessages.json()).toMatchObject({ content: [{ type: 'text', text: good }], usage: { output_tokens: 8 } });

    answers(h, { output: 'still prose' });
    const failed = await chat(h, GW_EMU, { messages: ASK, response_format: { type: 'json_object' } });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error.code).toBe('structured_output_invalid');
  });

  it('leaves an answer that calls a tool alone', async () => {
    const h = await harness();
    answers(h, (body) => ({ output: callIn(body, 'weather', { city: 'Siegen' }) }));
    const reply = await chat(h, GW_EMU, {
      messages: ASK, response_format: { type: 'json_object' }, tools: [{ type: 'function', function: { name: 'weather', parameters: WEATHER } }],
    });
    expect(reply.json().choices[0]).toMatchObject({ finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'weather' } }] } });
    expect(h.runner).toHaveBeenCalledTimes(1);
  });
});

describe('web search', () => {
  const FOUND = { type: 'web_search', id: null, query: 'python', results: [{ url: 'https://python.org/', title: 'Python' }] };
  const ANSWER = { type: 'text', text: 'It is 3.15 ([Python](https://python.org/)).' };

  it('answers the Responses tool with the searches and citations, also as a stream', async () => {
    const h = await harness();
    answers(h, { output: ANSWER.text, ...search(FOUND, ANSWER) });
    const request = { tools: [{ type: 'web_search', filters: { allowed_domains: ['python.org'] }, user_location: { type: 'approximate', country: 'DE' } }] };
    const reply = await responses(h, GW_EMU, request);
    expect(reply.statusCode, reply.body).toBe(200);
    expect(h.dispatched()).toMatchObject({ engine: 'codex', web_search: { allowed_domains: ['python.org'], user_location: { country: 'DE' } } });
    const [call, message] = reply.json().output;
    expect(call).toMatchObject({ type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'python', sources: [{ url: 'https://python.org/' }] } });
    const [annotation] = message.content[0].annotations;
    expect(annotation).toMatchObject({ type: 'url_citation', url: 'https://python.org/', title: 'Python' });
    expect(message.content[0].text.slice(annotation.start_index, annotation.end_index)).toBe('[Python](https://python.org/)');

    const streamed = await responses(h, GW_EMU, { ...request, stream: true });
    for (const event of ['response.web_search_call.completed', 'response.output_text.annotation.added', 'response.completed']) expect(streamed.payload).toContain(`event: ${event}\n`);
  });

  it('answers chat web_search_options with url citations', async () => {
    const h = await harness();
    answers(h, { output: ANSWER.text, ...search(FOUND, ANSWER) });
    const reply = await chat(h, GW_EMU, { messages: ASK, web_search_options: { search_context_size: 'low', user_location: { type: 'approximate', approximate: { city: 'Siegen' } } } });
    expect(reply.json().choices[0].message).toMatchObject({ content: ANSWER.text, annotations: [{ type: 'url_citation', url_citation: { url: 'https://python.org/' } }] });
    expect(h.dispatched()).toMatchObject({ web_search: { user_location: { city: 'Siegen' } } });
  });

  it('runs beside the client\'s own tools on both wires', async () => {
    const h = await harness();
    answers(h, (body) => {
      const text = `Let me check.${callIn(body, 'weather', { city: 'Siegen' })}`;
      return { output: text, ...search(FOUND, { type: 'text', text }) };
    });
    const openai = await responses(h, GW_EMU, { tools: [{ type: 'web_search' }, { type: 'function', name: 'weather', parameters: WEATHER }] });
    expect(openai.statusCode, openai.body).toBe(200);
    expect(openai.json().output.map((item: { type: string }) => item.type)).toEqual(['web_search_call', 'message', 'function_call']);
    expect(h.dispatched()).toMatchObject({ web_search: {}, builtin_tools: false });

    const claude = await messages(h, ANT_UPF, { tools: [{ type: 'web_search_20260209', name: 'web_search' }, { name: 'weather', input_schema: WEATHER }] });
    expect(claude.statusCode, claude.body).toBe(200);
    expect(claude.json().content.map((block: { type: string }) => block.type)).toEqual(['server_tool_use', 'web_search_tool_result', 'text', 'tool_use']);
    expect(claude.json()).toMatchObject({ stop_reason: 'tool_use', usage: { server_tool_use: { web_search_requests: 1 } } });
    expect(h.dispatched()).toMatchObject({ engine: 'claude', web_search: {}, call_tags: expect.any(Array), stop_texts: expect.any(Array) });
  });

  it('refuses a backend without a search', async () => {
    const h = await harness({ settings: [['api_surface_backend_openai', 'grok']] });
    const reply = await responses(h, GW_EMU, { tools: [{ type: 'web_search' }] });
    expect(reply.statusCode).toBe(400);
    expect(reply.json().error).toMatchObject({ code: 'tools_not_supported', message: expect.stringContaining('Codex and Claude') });
    expect(h.runner).not.toHaveBeenCalled();
  });
});
