/**
 * Fallback `credit_drain`: the monthly credit of every key first, then the
 * subscription. A key without a credit, or with a used-up one, is never asked,
 * whatever the route, the pin or the provider's preferred key says.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chat, cleanupHarness, expectFallback, expectNoGatewayHeaders, fakeProvider, harness, messages, status,
  ANT_KEY, ANT_UPF, GW, GW_UPF, KEY_A, KEY_B, type Harness,
} from './harness.js';

const KEY_PAID = 'sk-proj-PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP';
const DRAIN: Array<[string, string]> = [
  ['api_surface_source_openai', 'upstream'], ['api_surface_fallback_openai', 'credit_drain'],
  ['api_surface_source_anthropic', 'upstream'], ['api_surface_fallback_anthropic', 'credit_drain'],
];
const DRAIN_KEYS = { 2: 'credit_drain', 5: 'credit_drain' } as const;
const ANSWER = '{"id":"c","object":"chat.completion","model":"gpt-6-luna","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":10}}';
const REFUSED = '{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","param":null,"code":"insufficient_quota"}}';

afterEach(cleanupHarness);

const creditKey = async (h: Harness, key: string, base: string, extra: { provider?: 'openai' | 'anthropic'; day?: number } = {}) =>
  (await h.upstream.keys.create({
    provider: extra.provider ?? 'openai', label: key.slice(-4), key, base_url: base, credit_cents: 1000, credit_reset_day: extra.day ?? 15,
  })).id;
const useUp = (h: Harness, id: number) => h.upstream.keys.setCreditSpent(id, { remaining_cents: 0 });
const exhausted = async (h: Harness, id: number) => (await h.upstream.keys.get(id))!.credit!.exhausted;
const keyOf = (seen: { headers: Record<string, unknown> }) => String(seen.headers.authorization ?? seen.headers['x-api-key']).replace('Bearer ', '');

describe('fallback credit_drain', () => {
  it('spends the credit of every key, then answers from the subscription, never from a key without credit', async () => {
    const provider = await fakeProvider(status(200, ANSWER));
    const h = await harness({ settings: DRAIN });
    const paid = await h.addKey('openai', KEY_PAID, provider.base);
    const a = await creditKey(h, KEY_A, provider.base);
    const b = await creditKey(h, KEY_B, provider.base);
    await h.upstream.keys.setPreferred('openai', paid);

    const first = await chat(h, GW);
    expect(first.statusCode).toBe(200);
    expectNoGatewayHeaders(first);
    await useUp(h, a);
    expect((await chat(h, GW)).statusCode).toBe(200);
    await useUp(h, b);
    const drained = await chat(h, GW);
    expect(drained.statusCode).toBe(200);
    expectFallback(drained, 'credit_used_up');
    expect(drained.json().choices[0].message.content).toBe('from codex');
    expect(provider.seen.map(keyOf)).toEqual([KEY_A, KEY_B]);

    // The credit is there again: back to the provider key.
    await h.upstream.keys.setCreditSpent(b, { spent_cents: 0 });
    expectNoGatewayHeaders(await chat(h, GW));
    expect(provider.seen.map(keyOf)).toEqual([KEY_A, KEY_B, KEY_B]);
  });

  it('takes a refusal for a used-up credit as empty: OpenAI insufficient_quota and Anthropic, per gateway key', async () => {
    const openai = await fakeProvider(status(429, REFUSED));
    const anthropic = await fakeProvider(status(400, '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}'));
    const h = await harness({ keyFallbacks: DRAIN_KEYS });
    await h.addKey('openai', KEY_PAID, openai.base);
    const a = await creditKey(h, KEY_A, openai.base);
    const b = await creditKey(h, KEY_B, openai.base);
    await creditKey(h, ANT_KEY, anthropic.base, { provider: 'anthropic' });

    expectFallback(await chat(h, GW_UPF), 'credit_used_up');
    expect(openai.seen.map(keyOf).sort()).toEqual([KEY_A, KEY_B]);
    expect([await exhausted(h, a), await exhausted(h, b)]).toEqual([true, true]);
    expectFallback(await chat(h, GW_UPF), 'credit_used_up');
    expect(openai.seen).toHaveLength(2);

    const claude = await messages(h, ANT_UPF);
    expectFallback(claude, 'credit_used_up');
    expect(claude.json().content[0].text).toBe('from claude');
    expect(anthropic.seen).toHaveLength(1);
  });

  it('keeps a rate limit apart from a used-up credit, and still never asks a paid key', async () => {
    const provider = await fakeProvider(status(429, '{"error":{"message":"Rate limit reached","type":"requests","code":"rate_limit_exceeded"}}'));
    const h = await harness({ settings: DRAIN });
    await h.addKey('openai', KEY_PAID, provider.base);
    const a = await creditKey(h, KEY_A, provider.base);
    expectFallback(await chat(h, GW), 'upstream_refused');
    expectFallback(await chat(h, GW), 'upstream_cooling');
    expect(await exhausted(h, a)).toBe(false);
    expect(provider.seen.map(keyOf)).toEqual([KEY_A]);
  });

  it('ignores a pin on a key without credit', async () => {
    const provider = await fakeProvider(status(200, ANSWER));
    const h = await harness({ settings: [...DRAIN, ['api_surface_provider_key_openai', '1']] });
    expect(await h.addKey('openai', KEY_PAID, provider.base)).toBe(1);
    await creditKey(h, KEY_A, provider.base);
    expect((await chat(h, GW)).statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([KEY_A]);
  });

  it('answers 402 with the renewal date, without a provider call, where no subscription can answer', async () => {
    const provider = await fakeProvider(status(200, '{"object":"list","data":[],"model":"text-embedding-3-small","usage":{"prompt_tokens":1}}'));
    const h = await harness({ settings: DRAIN });
    await h.addKey('openai', KEY_PAID, provider.base);
    const a = await creditKey(h, KEY_A, provider.base);
    const send = (method: 'POST' | 'GET', url: string, payload?: unknown) => h.app.inject({
      method, url, headers: { authorization: `Bearer ${GW}`, ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(payload ? { payload: JSON.stringify(payload) } : {}),
    });
    const embeddings = { model: 'text-embedding-3-small', input: 'x' };
    expect((await send('POST', '/v1/embeddings', embeddings)).statusCode).toBe(200);
    expect((await send('GET', '/v1/files')).statusCode).toBe(200);
    expect(provider.seen.map(keyOf)).toEqual([KEY_A, KEY_A]);
    await useUp(h, a);
    const interpreter = { model: 'gpt-6-luna', input: 'x', tools: [{ type: 'code_interpreter' }] };
    for (const reply of [
      await send('POST', '/v1/embeddings', embeddings), await send('GET', '/v1/files'), await send('POST', '/v1/responses', interpreter),
    ]) {
      expect(reply.statusCode).toBe(402);
      const { error } = reply.json();
      expect(error).toMatchObject({ code: 'credit_used_up', type: 'insufficient_quota' });
      expect(Date.parse(/renews at (\S+Z)\./.exec(error.message)![1]!)).toBeGreaterThan(Date.now());
    }
    expect((await send('POST', '/v1/responses', interpreter)).json().error.message).toContain('code_interpreter');
    expect(provider.seen).toHaveLength(2);
    expect(h.runner).not.toHaveBeenCalled();
  });

  it('counts a chat stream that names no usage from its length', async () => {
    const chunk = (delta: unknown) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-6-astra', choices: [{ index: 0, delta }] })}\n\n`;
    const provider = await fakeProvider((_seen, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${chunk({ role: 'assistant', content: '' })}${chunk({ content: 'x'.repeat(3000) })}data: [DONE]\n\n`);
    });
    const h = await harness({ settings: DRAIN });
    const a = await creditKey(h, KEY_A, provider.base);
    await chat(h, GW, { model: 'gpt-6-astra', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    await vi.waitFor(async () => {
      const credit = (await h.upstream.keys.get(a))!.credit!;
      expect(credit.unmetered).toBe(1);
      // 1,000 output tokens at $50 per million, plus a few input tokens.
      expect(credit.spentMicros).toBeGreaterThanOrEqual(50_000);
      expect(credit.spentMicros).toBeLessThan(52_000);
    });
  });
});
