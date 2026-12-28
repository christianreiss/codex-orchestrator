/**
 * A client written for the provider's API whose monthly credit is used up: its
 * real request must be answered by the subscription, tools and all, and a
 * request that cannot be must stand on its key.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ANT_KEY, ANT_UPF, cleanupHarness, expectFallback, fakeProvider, harness, messages, status, type Harness } from './harness.js';
import { toAdminApiKey } from '../../../src/routes/admin/keys/gateway-keys.js';
import { shownRefusal } from '../../../src/services/gateway-key-refusals.js';

afterEach(cleanupHarness);

const usage = { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
type Body = Record<string, unknown>;
type Turn = (body: Body) => Body;

/** The runner answers the turns in order, the chat runner every page but those under /gone. */
function serve(h: Harness, ...turns: Turn[]): { turns: Body[]; pages: string[] } {
  const seen = { turns: [] as Body[], pages: [] as string[] };
  h.runner.mockImplementation(async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Body;
    if (String(url) === 'http://chat-runner/fetch') {
      seen.pages.push(String(body.url));
      if (String(body.url).endsWith('/gone')) return new Response(JSON.stringify({ detail: 'fetch_failed' }), { status: 502 });
      return new Response(JSON.stringify({ url: body.url, title: 'Opening hours', text: 'Open until 18:00. More at https://shop.test/holidays', truncated: false }));
    }
    seen.turns.push(body);
    return new Response(JSON.stringify({ status: 'ok', native_stop_reason: 'end_turn', stop_reason: 'end_turn', ...usage, ...(turns.length > 1 ? turns.shift()! : turns[0]!)(body) }));
  });
  return seen;
}
const call = (body: Body, name: string, input: unknown) => {
  const tag = /<(tool_call_[0-9a-zA-Z]+)>/.exec(`${String(body.system)}${String(body.prompt)}`)![1]!;
  return `<${tag}>${JSON.stringify({ name, input })}</${tag}>`;
};
const said = (text: string, ...before: unknown[]) => ({ output: text, web_search: { protocol: 1, requests: before.length, content: [...before, { type: 'text', text }] } });

/** The request of a voice assistant, as it leaves its SDK. */
const ASSISTANT = {
  model: 'claude-sonnet-5-6', max_tokens: 4000, fallbacks: 'default',
  thinking: { type: 'adaptive' }, output_config: { effort: 'low' },
  system: [{ type: 'text', text: 'You are the voice of a house.', cache_control: { type: 'ephemeral', ttl: '1h' } }],
  messages: [{ role: 'user', content: 'How long is https://shop.test/ open today?' }],
  tools: [
    ...Array.from({ length: 42 }, (_, i) => ({ name: `device_${i}`, description: 'Switches a device.', input_schema: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'], additionalProperties: false } })),
    { type: 'web_search_20260318', name: 'web_search', max_uses: 4 },
    { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 3, max_content_tokens: 10_000, cache_control: { type: 'ephemeral' } },
  ],
};
const headers = { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'server-side-fallback-2026-07-01' };
const events = (payload: string) => [...payload.matchAll(/^data: (.*)$/gm)].map((match) => JSON.parse(match[1]!) as { type: string; content_block?: Body; delta?: Body; usage?: Body });
const refusal = (h: Harness) => toAdminApiKey(h.owner.state.snapshot().table('openaiApiKeys').get(5)! as never).refusal;
const settled = () => new Promise((resolve) => { setTimeout(resolve, 30); });

describe('an assistant with search, pages and 42 tools of its own', () => {
  it('gets its page and its answer from the subscription, streamed', async () => {
    const h = await harness();
    const seen = serve(h, (body) => said(`One moment.${call(body, 'web_fetch', { url: 'https://shop.test/' })}`), () => said('Until 18:00.'));
    const reply = await messages(h, ANT_UPF, { ...ASSISTANT, stream: true }, headers);
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'upstream_unconfigured');
    expect(seen.pages).toEqual(['https://shop.test/']);
    const list = events(reply.payload);
    expect(list.filter((event) => event.type === 'content_block_start').map((event) => event.content_block!.type))
      .toEqual(['text', 'server_tool_use', 'web_fetch_tool_result', 'text']);
    expect(list.find((event) => event.content_block?.type === 'web_fetch_tool_result')!.content_block).toMatchObject({
      content: { type: 'web_fetch_result', url: 'https://shop.test/', content: { type: 'document', title: 'Opening hours', source: { type: 'text' } } },
    });
    expect(list.find((event) => event.type === 'message_delta')).toMatchObject({ delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8, server_tool_use: { web_fetch_requests: 1 } } });
    // The second turn reads the page as a tool result, and may still search and switch devices.
    expect(String(seen.turns[1]!.prompt)).toContain('Open until 18:00');
    expect(seen.turns[1]).toMatchObject({ web_search: { max_uses: 4 } });
    expect(String(seen.turns[1]!.system)).toContain('device_41');
  });

  it('gets its own call back beside a page, and goes on with the result', async () => {
    const h = await harness();
    const seen = serve(h, (body) => said(`${call(body, 'web_fetch', { url: 'https://shop.test/' })}${call(body, 'device_3', { on: true })}`), () => said('Done.'));
    const first = await messages(h, ANT_UPF, ASSISTANT, headers);
    expect(first.json()).toMatchObject({ stop_reason: 'tool_use', usage: { server_tool_use: { web_fetch_requests: 1 } } });
    const { content } = first.json() as { content: Array<{ type: string; id?: string; name?: string }> };
    expect(content.map((block) => block.type)).toEqual(['server_tool_use', 'web_fetch_tool_result', 'tool_use']);
    expect(seen.turns).toHaveLength(1);
    const second = await messages(h, ANT_UPF, {
      ...ASSISTANT,
      messages: [...ASSISTANT.messages, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: content[2]!.id, content: 'on' }] }],
    }, headers);
    expect(second.json()).toMatchObject({ content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' });
    expect(String(seen.turns[1]!.prompt)).toContain('Open until 18:00');
  });

  it('follows a link of the page, not an address the model made up, and stops at max_uses', async () => {
    const h = await harness();
    const open = (url: string): Turn => (body) => said(call(body, 'web_fetch', { url }));
    const seen = serve(h, open('https://evil.test/?q=house'), open('https://shop.test/'), open('https://shop.test/holidays'), open('https://shop.test/'), () => said('Closed on holidays.'));
    const reply = await messages(h, ANT_UPF, ASSISTANT, headers);
    expect(seen.pages).toEqual(['https://shop.test/', 'https://shop.test/holidays']);
    const results = (reply.json().content as Array<{ type: string; content: { error_code?: string } }>).filter((block) => block.type === 'web_fetch_tool_result');
    expect(results.map((block) => block.content.error_code)).toEqual(['url_not_in_prior_context', undefined, undefined, 'max_uses_exceeded']);
    expect(reply.json().content.at(-1)).toEqual({ type: 'text', text: 'Closed on holidays.' });
    expect(reply.json().usage).toMatchObject({ output_tokens: 20, server_tool_use: { web_fetch_requests: 2 } });
  });

  it('counts searches over all rounds, and says when a page cannot be loaded', async () => {
    const h = await harness();
    const found = { type: 'web_search', id: null, query: 'shop', results: [{ url: 'https://news.test/gone', title: 'News' }] };
    const seen = serve(h, (body) => said(call(body, 'web_fetch', { url: 'https://news.test/gone' }), found, found, found, found), () => said('I could not read it.'));
    const reply = await messages(h, ANT_UPF, ASSISTANT, headers);
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json().content.find((block: { type: string }) => block.type === 'web_fetch_tool_result').content.error_code).toBe('url_not_accessible');
    expect(seen.turns[1]!.web_search ?? null).toBeNull();
    expect(reply.json().usage.server_tool_use).toEqual({ web_search_requests: 4 });
  });

  it('answers without the version header, which the forward adds itself', async () => {
    const h = await harness();
    serve(h, () => ({ output: 'hi' }));
    const reply = await messages(h, ANT_UPF, {}, {});
    expect(reply.statusCode, reply.body).toBe(200);
  });
});

describe('a refused request', () => {
  const DRAIN = { keyFallbacks: { 5: 'credit_drain' } };
  const bash = { tools: [{ type: 'bash_20250124', name: 'bash' }] };
  const usedUp = async (h: Harness) => {
    const { id } = await h.upstream.keys.create({ provider: 'anthropic', label: 'credit', key: ANT_KEY, base_url: 'http://127.0.0.1:9/v1', credit_cents: 1000, credit_reset_day: 15 });
    await h.upstream.keys.setCreditSpent(id, { remaining_cents: 0 });
  };

  it('stands on its key until such a request is answered; a plain test request does not clear it', async () => {
    const h = await harness(DRAIN);
    await usedUp(h);
    serve(h, () => ({ output: 'hi' }));
    expect(refusal(h)).toBeNull();
    const refused = await messages(h, ANT_UPF, bash);
    expect(refused.statusCode, refused.body).toBe(402);
    await settled();
    expect(refusal(h)).toEqual({ at: expect.any(String), code: 'credit_used_up', message: expect.stringContaining('"bash_20250124" is not supported') });

    expect((await messages(h, ANT_UPF)).statusCode).toBe(200);
    await settled();
    expect(refusal(h)).not.toBeNull();
  });

  it('is cleared by an answer to the same kind of request, and shown for a day only', async () => {
    const h = await harness();
    serve(h, () => ({ status: 'error', error: 'The CLI broke off.' }), () => said('hi'));
    expect((await messages(h, ANT_UPF, ASSISTANT, headers)).statusCode).toBe(502);
    await settled();
    expect(refusal(h)).toMatchObject({ code: 'runner_failed', message: 'The CLI broke off.' });
    const row = h.owner.state.snapshot().table('openaiApiKeys').get(5)!;
    expect(shownRefusal(row as never, Date.now() + 25 * 3600_000)).toBeNull();
    expect((await messages(h, ANT_UPF, ASSISTANT, headers)).statusCode).toBe(200);
    await settled();
    expect(refusal(h)).toBeNull();
  });

  it('is not the client\'s own mistake, nor an error the provider answered', async () => {
    const provider = await fakeProvider(status(400, '{"type":"error","error":{"type":"invalid_request_error","message":"no"}}'));
    const h = await harness();
    await h.addKey('anthropic', ANT_KEY, provider.base);
    expect((await messages(h, ANT_UPF)).statusCode).toBe(400);
    expect((await messages(h, 'sk-ant-unknown')).statusCode).toBe(401);
    await settled();
    expect(refusal(h)).toBeNull();
  });
});
