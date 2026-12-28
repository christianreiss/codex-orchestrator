/**
 * "Provider API key, then subscription": a route with source `upstream` and
 * fallback `emulated`. Real routes, key resolvers, owner state and owner
 * response boundary, real undici forward against a local fake provider; the
 * emulated leg runs the real adapters against a stubbed runner (`fetch`).
 *
 * The fallback answers only when the forward provably sent nothing a provider
 * acted on, and only when the emulated route would take the request; every
 * other outcome is the provider's (or the forward's) answer, unchanged.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPENAI_DEFAULT_MODEL } from '../../../src/services/openai-models.js';
import { CLAUDE_DEFAULT_MODEL } from '../../../src/services/claude-models.js';

import { ANT_KEY, ANT_UPF, GROK_UPF, GW, GW_EMU, GW_UP, GW_UPF, KEY_A, KEY_B, SNAPSHOTS, XAI_KEY, chat, cleanupHarness, closedPort, expectFallback, expectNoGatewayHeaders, fakeProvider, harness, messages, status } from './harness.js';

afterEach(cleanupHarness);

describe('upstream source with the emulated fallback', () => {
  it('falls back when no provider key is configured, on /v1 and /anthropic/v1', async () => {
    const h = await harness();
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'upstream_unconfigured');
    expect(reply.json().choices[0].message.content).toBe('from codex');
    expect(h.dispatched()).toMatchObject({ engine: 'codex', auth_json: SNAPSHOTS.codex });

    const anthropic = await messages(h, ANT_UPF);
    expect(anthropic.statusCode, anthropic.body).toBe(200);
    expectFallback(anthropic, 'upstream_unconfigured');
    expect(anthropic.json()).toMatchObject({ type: 'message', model: CLAUDE_DEFAULT_MODEL });
    expect(h.dispatched()).toMatchObject({ engine: 'claude' });
  });

  it('falls back after every key refused (429), then without asking cooling keys', async () => {
    const provider = await fakeProvider(status(429, '{"error":{"type":"rate_limit"}}', { 'retry-after': '30' }));
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('openai', KEY_B, provider.base);

    const refused = await chat(h, GW_UPF);
    expect(refused.statusCode, refused.body).toBe(200);
    expectFallback(refused, 'upstream_refused');
    expect(provider.seen).toHaveLength(2);
    // The refusal is recorded on the keys as without a fallback.
    await vi.waitFor(async () => expect((await h.upstream.keys.list()).map((key) => key.lastErrorStatus)).toEqual([429, 429]));

    const cooling = await chat(h, GW_UPF);
    expect(cooling.statusCode).toBe(200);
    expectFallback(cooling, 'upstream_cooling');
    expect(provider.seen).toHaveLength(2);

    // Without a fallback the cooling keys are still tried and the 429 passes through.
    const pinned = await chat(h, GW_UP);
    expect(pinned.statusCode).toBe(429);
    expect(provider.seen).toHaveLength(4);
  });

  it('falls back on 401 and 403 refusals of the last key', async () => {
    for (const code of [401, 403]) {
      const provider = await fakeProvider(status(code, '{"error":{"type":"auth"}}'));
      const h = await harness();
      await h.addKey('openai', KEY_A, provider.base);
      const reply = await chat(h, GW_UPF);
      expect(reply.statusCode, reply.body).toBe(200);
      expectFallback(reply, 'upstream_refused');
    }
  });

  it('falls back when no key can connect', async () => {
    const h = await harness();
    await h.addKey('openai', KEY_A, `http://127.0.0.1:${await closedPort()}/v1`);
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'upstream_unreachable');
  });

  it('falls back from a switched-off provider engine to a foreign backend, for unpinned keys on the surface default', async () => {
    const provider = await fakeProvider(status(200, '{"upstream":true}'));
    const h = await harness({
      settings: [
        ['api_surface_source_openai', 'upstream'],
        ['api_surface_fallback_openai', 'emulated'],
        ['api_surface_backend_openai', 'claude'],
        ['codex_engine_disabled', '1'],
      ],
    });
    await h.addKey('openai', KEY_A, provider.base);
    // An OpenAI model id on a Claude backend: the backend default runs and is named.
    const reply = await chat(h, GW, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(reply.statusCode, reply.body).toBe(200);
    expectFallback(reply, 'provider_engine_disabled');
    expect(reply.json()).toMatchObject({ model: CLAUDE_DEFAULT_MODEL });
    expect(h.dispatched()).toMatchObject({ engine: 'claude' });
    expect(provider.seen).toHaveLength(0);
  });

  it('resolves provider model ids leniently only after a fallback, naming the model that ran', async () => {
    const h = await harness();
    const substituted = await chat(h, GW_UPF, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(substituted.statusCode, substituted.body).toBe(200);
    expect(substituted.json().model).toBe(OPENAI_DEFAULT_MODEL);
    expect(h.dispatched()).toMatchObject({ model: OPENAI_DEFAULT_MODEL });

    const known = await chat(h, GW_UPF, { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'hi' }] });
    expect(known.json().model).toBe('gpt-6.1-sol');

    const anthropic = await messages(h, ANT_UPF, { model: 'claude-3-7-sonnet-20250219' });
    expect(anthropic.statusCode, anthropic.body).toBe(200);
    expect(anthropic.json().model).toBe('claude-sonnet-5-5'); // a legacy alias the catalog upgrades
    const unknown = await messages(h, ANT_UPF, { model: 'claude-nonexistent-9' });
    expect(unknown.json().model).toBe(CLAUDE_DEFAULT_MODEL);

    // The same id stays strict on the emulated source without a fallback.
    const strict = await chat(h, GW_EMU, { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] });
    expect(strict.statusCode).toBe(404);
    expectNoGatewayHeaders(strict);
  });

  it('keeps the fallback headers on a streamed answer, on both wires', async () => {
    const h = await harness();
    const address = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const openai = await fetchRaw(`${address}/v1/chat/completions`, { authorization: `Bearer ${GW_UPF}` }, {
      model: OPENAI_DEFAULT_MODEL, stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    expect(openai.status).toBe(200);
    expect(openai.headers['content-type']).toContain('text/event-stream');
    expect(openai.headers['x-gateway-source']).toBe('emulated');
    expect(openai.headers['x-gateway-fallback']).toBe('upstream_unconfigured');
    expect(openai.body).toContain('from codex');

    const anthropic = await fetchRaw(`${address}/anthropic/v1/messages`, { 'x-api-key': ANT_UPF, 'anthropic-version': '2023-06-01' }, {
      model: CLAUDE_DEFAULT_MODEL, max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    expect(anthropic.status).toBe(200);
    expect(anthropic.headers['x-gateway-fallback']).toBe('upstream_unconfigured');
    expect(anthropic.body).toContain('message_start');
  });

  it('falls back on the model routes and count_tokens, not on embeddings', async () => {
    const h = await harness();
    const models = await h.app.inject({ url: '/v1/models', headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(models.statusCode).toBe(200);
    expectFallback(models, 'upstream_unconfigured');
    expect(models.json().data.map((m: { id: string }) => m.id)).toContain(OPENAI_DEFAULT_MODEL);

    const model = await h.app.inject({ url: `/v1/models/${OPENAI_DEFAULT_MODEL}`, headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(model.statusCode).toBe(200);
    expectFallback(model, 'upstream_unconfigured');
    // A lookup the backend cannot answer keeps the provider path's answer.
    const unknown = await h.app.inject({ url: '/v1/models/gpt-4o', headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(unknown.statusCode).toBe(503);
    expect(unknown.json().error.code).toBe('upstream_unconfigured');
    expectNoGatewayHeaders(unknown);

    const counted = await h.app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages/count_tokens',
      headers: { 'x-api-key': ANT_UPF, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      payload: JSON.stringify({ model: CLAUDE_DEFAULT_MODEL, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(counted.statusCode, counted.body).toBe(200);
    expectFallback(counted, 'upstream_unconfigured');

    const embeddings = await h.app.inject({
      method: 'POST',
      url: '/v1/embeddings',
      headers: { authorization: `Bearer ${GW_UPF}`, 'content-type': 'application/json' },
      payload: '{"input":"x"}',
    });
    expect(embeddings.statusCode).toBe(503);
    expect(embeddings.json().error.code).toBe('upstream_unconfigured');
    expectNoGatewayHeaders(embeddings);
  });

  it('never falls back on a committed 5xx, Anthropic 529 or a header timeout', async () => {
    const failing = await fakeProvider(status(500, '{"error":"boom"}'));
    const h = await harness();
    await h.addKey('openai', KEY_A, failing.base);
    const fiveHundred = await chat(h, GW_UPF);
    expect(fiveHundred.statusCode).toBe(500);
    expect(fiveHundred.payload).toBe('{"error":"boom"}');
    expectNoGatewayHeaders(fiveHundred);

    const overloaded = await fakeProvider(status(529, '{"type":"error","error":{"type":"overloaded_error"}}'));
    await h.addKey('anthropic', ANT_KEY, overloaded.base);
    const busy = await messages(h, ANT_UPF);
    expect(busy.statusCode).toBe(529);
    expect(busy.payload).toBe('{"type":"error","error":{"type":"overloaded_error"}}');
    expectNoGatewayHeaders(busy);

    const silent = await fakeProvider(() => new Promise<void>(() => undefined));
    const slow = await harness({ config: { headersTimeoutMs: 200 } });
    await slow.addKey('openai', KEY_A, silent.base);
    const timeout = await chat(slow, GW_UPF);
    expect(timeout.statusCode).toBe(504);
    expect(timeout.json().error.code).toBe('upstream_timeout');
    expectNoGatewayHeaders(timeout);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('never falls back once the connection dropped after sending', async () => {
    const provider = await fakeProvider((_seen, res) => {
      res.socket?.destroy();
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    const lost = await chat(h, GW_UPF);
    expect(lost.statusCode).toBe(502);
    expect(lost.json().error.code).toBe('upstream_connection_lost');
    expectNoGatewayHeaders(lost);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('passes the last 429 through byte for byte while the emulated route would refuse the request', async () => {
    const answer = '{"error":{"type":"rate_limit","weird":  "spacing"}}';
    const provider = await fakeProvider(status(429, answer, { 'retry-after': '7' }));
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    await h.addKey('anthropic', ANT_KEY, provider.base);
    const cases = [
      // The conversation is kept by the provider.
      () => h.app.inject({
        method: 'POST', url: '/v1/responses',
        headers: { authorization: `Bearer ${GW_UPF}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ model: OPENAI_DEFAULT_MODEL, input: 'hi', previous_response_id: 'resp_1' }),
      }),
      // A model of another family is not resolvable even leniently.
      () => chat(h, GW_UPF, { model: 'davinci-002', messages: [{ role: 'user', content: 'hi' }] }),
      // A forced tool call is refused by the emulated handler.
      () => chat(h, GW_UPF, { model: OPENAI_DEFAULT_MODEL, tool_choice: 'required', messages: [{ role: 'user', content: 'hi' }] }),
      // A server tool the emulated handler cannot run (custom tools it can).
      () => messages(h, ANT_UPF, { tools: [{ type: 'bash_20250124', name: 'bash' }] }),
      // A version the emulated route does not know (a missing one gets the forward's default).
      () => messages(h, ANT_UPF, {}, { 'anthropic-version': '2020-01-01' }),
    ];
    // One key per provider: without exhaustible mode a cooling key is still tried.
    for (const send of cases) {
      const reply = await send();
      expect(reply.statusCode, reply.body).toBe(429);
      expect(reply.payload).toBe(answer);
      expect(reply.headers['retry-after']).toBe('7');
      expectNoGatewayHeaders(reply);
    }
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('falls back with the web_search server tool only when the forward sent nothing, names an option it cannot honor, and never drops a tool of the client', async () => {
    const webSearch = { tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 1 }] };
    const unconfigured = await harness();
    const searched = await messages(unconfigured, ANT_UPF, webSearch);
    expect(searched.statusCode, searched.body).toBe(200);
    expectFallback(searched, 'upstream_unconfigured');
    expect(searched.json().content.map((b: { type: string }) => b.type)).toContain('web_search_tool_result');
    expect(searched.json().usage.server_tool_use).toEqual({ web_search_requests: 1 });
    expect(unconfigured.dispatched()).toMatchObject({ engine: 'claude', web_search: { max_uses: 1 } });

    const answer = '{"type":"error","error":{"type":"rate_limit_error"}}';
    const limited = await fakeProvider(status(429, answer));
    const h = await harness();
    await h.addKey('anthropic', ANT_KEY, limited.base);
    const refused = await messages(h, ANT_UPF, webSearch);
    expect(refused.statusCode, refused.body).toBe(200);
    expectFallback(refused, 'upstream_refused');
    for (const [extra, ignored] of [
      [{ tools: [{ ...webSearch.tools[0], user_location: { type: 'approximate', country: 'DE' } }] }, 'web_search.user_location'],
      [{ tools: webSearch.tools, tool_choice: { type: 'tool', name: 'web_search' } }, 'tool_choice'],
    ] as const) {
      const reply = await messages(h, ANT_UPF, extra);
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.headers['x-gateway-ignored']).toBe(ignored);
    }
    const calls = h.runner.mock.calls.length;
    const bash = await messages(h, ANT_UPF, { tools: [...webSearch.tools, { type: 'bash_20250124', name: 'bash' }] });
    expect(bash.statusCode, bash.body).toBe(429);
    expect(bash.payload).toBe(answer);
    expectNoGatewayHeaders(bash);
    expect(h.runner.mock.calls.length).toBe(calls);

    // A committed provider error stays the answer.
    const failing = await fakeProvider(status(500, '{"type":"error","error":{"type":"api_error"}}'));
    const committed = await harness();
    await committed.addKey('anthropic', ANT_KEY, failing.base);
    const fiveHundred = await messages(committed, ANT_UPF, webSearch);
    expect(fiveHundred.statusCode).toBe(500);
    expectNoGatewayHeaders(fiveHundred);
    expect(committed.runner).not.toHaveBeenCalled();

    // The Anthropic surface routed to a non-Claude backend has no web search to fall back to.
    const foreign = await harness({ settings: [['api_surface_backend_anthropic', 'codex']] });
    await foreign.addKey('anthropic', ANT_KEY, limited.base);
    const codex = await messages(foreign, ANT_UPF, webSearch);
    expect(codex.statusCode).toBe(429);
    expectNoGatewayHeaders(codex);
    expect(foreign.runner).not.toHaveBeenCalled();
  });

  it('passes the last 429 through while the backend engine is switched off', async () => {
    const answer = '{"error":{"type":"rate_limit"}}';
    const provider = await fakeProvider(status(429, answer));
    const h = await harness({ settings: [['api_surface_backend_openai', 'claude'], ['claude_engine_disabled', '1']] });
    await h.addKey('openai', KEY_A, provider.base);
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode).toBe(429);
    expect(reply.payload).toBe(answer);
    expectNoGatewayHeaders(reply);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('keeps a key pinned upstream without fallback on the provider answer, even when the surface default falls back', async () => {
    const answer = '{"error":{"type":"rate_limit","n":1}}';
    const provider = await fakeProvider(status(429, answer, { 'retry-after': '3', 'x-ratelimit-remaining-requests': '0' }));
    const h = await harness({ settings: [['api_surface_source_openai', 'upstream'], ['api_surface_fallback_openai', 'emulated']] });
    await h.addKey('openai', KEY_A, provider.base);
    const reply = await chat(h, GW_UP);
    expect(reply.statusCode).toBe(429);
    expect(reply.payload).toBe(answer);
    expect(reply.headers['retry-after']).toBe('3');
    expect(reply.headers['x-ratelimit-remaining-requests']).toBe('0');
    expectNoGatewayHeaders(reply);
    expect(h.runner).not.toHaveBeenCalled();

    // The unpinned key on the same surface follows the surface fallback.
    const unpinned = await chat(h, GW);
    expect(unpinned.statusCode).toBe(200);
    expectFallback(unpinned, 'upstream_cooling');
  });

  it('never falls back past the kill switch or on a catch-all path', async () => {
    const killed = await harness({ settings: [['openai_api_disabled', '1']] });
    const off = await chat(killed, GW_UPF);
    expect(off.statusCode).toBe(503);
    expect(off.json().error.code).toBe('api_disabled');
    expectNoGatewayHeaders(off);

    const h = await harness();
    const files = await h.app.inject({ url: '/v1/files', headers: { authorization: `Bearer ${GW_UPF}` } });
    expect(files.statusCode).toBe(503);
    expect(files.json().error.code).toBe('upstream_unconfigured');
    expectNoGatewayHeaders(files);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('adds no gateway headers to answers that did not fall back', async () => {
    const provider = await fakeProvider(status(200, '{"upstream":true}'));
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    const forwarded = await chat(h, GW_UPF);
    expect(forwarded.statusCode).toBe(200);
    expect(forwarded.payload).toBe('{"upstream":true}');
    expectNoGatewayHeaders(forwarded);
    const emulated = await chat(h, GW_EMU);
    expect(emulated.statusCode).toBe(200);
    expectNoGatewayHeaders(emulated);
  });

  it('answers with the emulated route\'s own error once a request has fallen back', async () => {
    const provider = await fakeProvider(status(429, '{"error":{"type":"rate_limit"}}', { 'retry-after': '9' }));
    const h = await harness({ snapshots: { codex: null } });
    await h.addKey('openai', KEY_A, provider.base);
    const reply = await chat(h, GW_UPF);
    expect(reply.statusCode).toBeGreaterThanOrEqual(500);
    expect(reply.payload).not.toContain('rate_limit');
    expect(reply.headers['retry-after']).toBeUndefined();
    expectFallback(reply, 'upstream_refused');
    expect(provider.seen).toHaveLength(1);
  });

  it('falls back on /grok/v1, also for a stream, and passes the 429 of an image request through (Grok reads none)', async () => {
    const answer = '{"error":"rate limited"}';
    const provider = await fakeProvider(status(429, answer));
    const h = await harness();
    const send = (payload: Record<string, unknown>) =>
      h.app.inject({
        method: 'POST',
        url: '/grok/v1/chat/completions',
        headers: { authorization: `Bearer ${GROK_UPF}`, 'content-type': 'application/json' },
        payload: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...payload }),
      });
    const none = await send({});
    expect(none.statusCode, none.body).toBe(200);
    expectFallback(none, 'upstream_unconfigured');
    expect(h.dispatched()).toMatchObject({ engine: 'grok' });

    await h.addKey('xai', XAI_KEY, provider.base);
    const image = await send({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://a.test/x.png' } }] }] });
    expect(image.statusCode).toBe(429);
    expect(image.payload).toBe(answer);
    expectNoGatewayHeaders(image);
    const streaming = await send({ stream: true });
    expect(streaming.statusCode).toBe(200);
    // The image request's 429 already cooled the only key.
    expectFallback(streaming, 'upstream_cooling');
    expect(streaming.payload).toContain('from grok');
  });

  it('cuts an open upstream stream when the key route is edited', async () => {
    let release!: () => void;
    const provider = await fakeProvider(async (_seen, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
      await new Promise<void>((resolve) => (release = resolve));
      res.write('data: 2\n\n');
      res.end('data: [DONE]\n\n');
    });
    const h = await harness();
    await h.addKey('openai', KEY_A, provider.base);
    const address = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const { request } = await import('undici');
    const open = await request(`${address}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${GW_UP}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    });
    const cut = open.body[Symbol.asyncIterator]();
    expect(Buffer.from((await cut.next()).value).toString()).toBe('data: 1\n\n');
    const edited = await h.gatewayKeys.update(3, 'codex', { fallback: 'emulated' });
    expect(edited?.changes).toEqual({ fallback: { from: null, to: 'emulated' } });
    expect(edited?.record).toMatchObject({ source: 'upstream', fallback: 'emulated' });
    release();
    let after = '';
    await expect(
      (async () => {
        for (let next = await cut.next(); !next.done; next = await cut.next()) after += Buffer.from(next.value).toString();
      })(),
    ).rejects.toThrow();
    expect(after).not.toContain('data: 2');
  });
});

async function fetchRaw(url: string, headers: Record<string, string>, body: unknown) {
  const { request } = await import('undici');
  const response = await request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.statusCode, headers: response.headers, body: await response.body.text() };
}
