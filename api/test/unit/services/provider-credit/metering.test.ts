import { describe, expect, it } from 'vitest';
import { PRICE_TABLES, lookupPrice, normalizeModel, priceUsage, type MeteredUsage, type Rates } from '../../../../src/services/provider-credit/pricing.js';
import { UsageReader, isMeteredPath, meteredUsage } from '../../../../src/services/provider-credit/usage.js';
import { creditRank, creditView, estimateErrorPercent, isCreditExhaustedBody, type CreditRow } from '../../../../src/services/provider-credit/state.js';
import { classifyCreditProbe } from '../../../../src/services/gateway-upstream/credit-probe.js';
import { requestOrder } from '../../../../src/services/gateway-upstream/failover.js';

const usage = (partial: Partial<MeteredUsage>): MeteredUsage => ({
  model: null,
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteShortTokens: 0,
  cacheWriteLongTokens: 0,
  outputTokens: 0,
  webSearches: 0,
  multiplier: 1,
  ...partial,
});

function read(kind: 'json' | 'sse', text: string, chunkSize = 7) {
  const reader = new UsageReader(kind);
  const bytes = Buffer.from(text);
  for (let i = 0; i < bytes.length; i += chunkSize) reader.feed(bytes.subarray(i, i + chunkSize));
  return reader.finish();
}

describe('price table', () => {
  it('normalises dated and prefixed model ids', () => {
    expect(normalizeModel('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5');
    expect(normalizeModel('gpt-4o-2024-08-06')).toBe('gpt-4o');
    expect(normalizeModel('Claude-Opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeModel('claude-3-7-sonnet-latest')).toBe('claude-3-7-sonnet');
    expect(normalizeModel('openai/chat-latest')).toBe('chat-latest');
    expect(lookupPrice('anthropic', 'claude-opus-4-0').known).toBe(true);
    expect(lookupPrice('openai', 'gpt-4o-2024-08-06').known).toBe(true);
  });

  it('prices an unknown or missing model at the provider maximum, never 0', () => {
    const unknown = priceUsage('anthropic', usage({ model: 'claude-next-9', outputTokens: 1_000_000 }));
    expect(unknown).toEqual({ micros: 75_000_000, model: 'claude-next-9', known: false });
    expect(priceUsage('openai', usage({ outputTokens: 1 })).known).toBe(false);
    expect(priceUsage('openai', usage({ outputTokens: 1 })).micros).toBeGreaterThan(0);
  });

  it('knows the trusted-access, Codex and ChatGPT models of the pricing page', () => {
    // [input, output, cached, 30m write, 12h write]; a missing rate is billed as input.
    const listed: Record<string, [number[], number[]?]> = {
      'gpt-6.2-cyber': [[40, 200, 2, 50, 100], [80, 300, 4, 100, 200]],
      'gpt-6-cyber': [[20, 100, 2, 25, 50], [40, 150, 4, 50, 100]],
      'gpt-5.6-cyber': [[12.5, 75, 1.25, 15.625, 31.25]],
      'gpt-5.5-cyber-preview': [[12.5, 75, 1.25]],
      'gpt-6-rosalind': [[10, 50, 1, 12.5, 25], [20, 75, 2, 25, 50]],
      'gpt-rosalind-research': [[5, 25, 0.5]],
      'gpt-5.3-codex': [[1.75, 14, 0.175]],
      'chat-latest': [[5, 30, 0.5]],
    };
    const rates = ([input, output, cacheRead, cacheWriteShort, cacheWriteLong]: number[]) =>
      JSON.parse(JSON.stringify({ input, output, cacheRead, cacheWriteShort, cacheWriteLong })) as Rates;
    for (const [model, [short, long]] of Object.entries(listed)) {
      const { price, known } = lookupPrice('openai', model);
      expect(known, model).toBe(true);
      expect(price.rates, model).toEqual(rates(short));
      expect(price.long, model).toEqual(long && { above: 272_000, rates: rates(long) });
    }
  });

  it('prices an unknown model no lower than any listed rate, in short and long context', () => {
    const effective = (r: Rates) => ({
      input: r.input,
      output: r.output,
      cacheRead: r.cacheRead ?? r.input,
      cacheWriteShort: r.cacheWriteShort ?? r.input,
      cacheWriteLong: r.cacheWriteLong ?? r.cacheWriteShort ?? r.input,
    });
    for (const provider of ['openai', 'anthropic'] as const) {
      const fallback = lookupPrice(provider, 'next-9').price;
      for (const [model, price] of Object.entries(PRICE_TABLES[provider])) {
        for (const prompt of [1, 100_001, 272_001]) {
          const at = (p: typeof price) => effective(p.long && prompt > p.long.above ? p.long.rates : p.rates);
          for (const [field, rate] of Object.entries(at(price))) {
            expect(at(fallback)[field as keyof Rates], `${provider} ${model} ${field} at ${prompt}`).toBeGreaterThanOrEqual(rate);
          }
        }
      }
    }
    expect(priceUsage('openai', usage({ model: 'next-9', outputTokens: 1000 })).micros).toBe(200_000);
    expect(priceUsage('openai', usage({ model: 'next-9', inputTokens: 300_000, outputTokens: 1000 })).micros).toBe(24_300_000);
  });

  it('applies cache rates, the long-context tier, fast mode and web searches', () => {
    // Opus 5.5: 1h write $8, cache read $0.20, output $20, fast ×2.
    expect(
      priceUsage('anthropic', usage({ model: 'claude-opus-5-5', cacheWriteLongTokens: 1000, cacheReadTokens: 1000, outputTokens: 100, multiplier: 2 })).micros,
    ).toBe((8_000 + 200 + 2_000) * 2);
    // Haiku 5.5 above 100K prompt tokens (cache included) uses its higher row.
    expect(priceUsage('anthropic', usage({ model: 'claude-haiku-5-5', inputTokens: 50_000, cacheReadTokens: 60_000 })).micros).toBe(
      Math.ceil(50_000 * 0.5 + 60_000 * 0.05),
    );
    expect(priceUsage('anthropic', usage({ model: 'claude-haiku-4-5', webSearches: 3 })).micros).toBe(30_000);
    // gpt-5.4 above 272K input: $5 instead of $2.50.
    expect(priceUsage('openai', usage({ model: 'gpt-5.4', inputTokens: 300_000 })).micros).toBe(1_500_000);
    // gpt-5.5-pro has no cached rate: cached tokens pay the input rate.
    expect(priceUsage('openai', usage({ model: 'gpt-5.5-pro', cacheReadTokens: 1000 })).micros).toBe(30_000);
  });
});

describe('speed tiers', () => {
  const openai = (model: string, serviceTier: string | null) =>
    meteredUsage('openai', { model, serviceTier, usage: { input_tokens: 1, output_tokens: 1 } }).multiplier;
  const anthropic = (model: string, extra: Record<string, unknown>) =>
    meteredUsage('anthropic', { model, serviceTier: null, usage: { input_tokens: 1, output_tokens: 1, ...extra } }).multiplier;

  it('keeps standard answers at x1 and flex at x0.5', () => {
    for (const tier of [null, '', 'default', 'standard', 'auto', 'scale']) expect(openai('gpt-6-astra', tier), String(tier)).toBe(1);
    expect(openai('gpt-6-astra', 'flex')).toBe(0.5);
  });

  it("charges each model's listed Fast factor for priority and fast", () => {
    const factors: Record<string, number> = { 'gpt-6-astra': 2, 'gpt-5.5': 2.5, 'gpt-5.3-codex': 2, 'gpt-4.1': 1.75, 'gpt-4o': 1.7, 'gpt-4o-mini': 5 / 3 };
    for (const [model, factor] of Object.entries(factors)) {
      expect(openai(model, 'priority'), model).toBe(factor);
      expect(openai(model, 'Fast'), model).toBe(factor);
    }
    expect(openai('gpt-5.5-2026-04-23', 'priority')).toBe(2.5);
  });

  it("charges each model's listed Ultrafast factor", () => {
    expect(openai('gpt-6.2-astra', 'ultrafast')).toBe(3);
    expect(openai('gpt-6.2-sol', 'ultrafast')).toBe(3);
    expect(openai('gpt-6-astra', 'ultrafast')).toBe(6);
    expect(openai('gpt-6.1-sol', 'ultrafast')).toBe(6);
  });

  it('charges the highest listed factor when the model or the tier has none', () => {
    for (const model of ['gpt-5', 'gpt-5.5-pro', 'gpt-99']) {
      expect(openai(model, 'priority'), model).toBe(2.5);
      expect(openai(model, 'ultrafast'), model).toBe(6);
    }
    expect(openai('gpt-5.5', 'ultrafast')).toBe(6);
    expect(openai('gpt-6-astra', 'warp')).toBe(6);
  });

  it("applies Anthropic's fast mode and US-only inference factors, never x1 for an unknown value", () => {
    expect(anthropic('claude-opus-5-5', {})).toBe(1);
    expect(anthropic('claude-opus-5-5', { speed: 'standard', inference_geo: 'global' })).toBe(1);
    expect(anthropic('claude-haiku-4-5', { inference_geo: 'not_available' })).toBe(1);
    expect(anthropic('claude-opus-5-5', { speed: 'fast' })).toBe(2);
    expect(anthropic('claude-sonnet-5-6', { speed: 'fast' })).toBe(2);
    expect(anthropic('claude-opus-5-5', { speed: 'warp' })).toBe(2);
    expect(anthropic('claude-opus-5-5', { inference_geo: 'us' })).toBe(1.1);
    expect(anthropic('claude-opus-5-5', { inference_geo: 'eu' })).toBe(1.1);
    expect(anthropic('claude-opus-5-5', { speed: 'fast', inference_geo: 'us' })).toBeCloseTo(2.2);
  });
});

describe('usage reader', () => {
  it('merges Anthropic message_start and cumulative message_delta usage', () => {
    const stream = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m","model":"claude-sonnet-4-5-20250929","usage":{"input_tokens":10,"cache_creation_input_tokens":300,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":100,"ephemeral_1h_input_tokens":200},"output_tokens":1}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"the model said \\"usage\\""}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42,"server_tool_use":{"web_search_requests":1}}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\r\n');
    const result = read('sse', stream)!;
    expect(result.model).toBe('claude-sonnet-4-5-20250929');
    expect(meteredUsage('anthropic', result)).toEqual({
      model: 'claude-sonnet-4-5-20250929',
      inputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteShortTokens: 100,
      cacheWriteLongTokens: 200,
      outputTokens: 42,
      webSearches: 1,
      multiplier: 1,
    });
  });

  it('reads OpenAI Responses usage from response.completed and Chat Completions from a JSON body', () => {
    const responses = [
      'event: response.created',
      'data: {"type":"response.created","response":{"model":"gpt-5.4","service_tier":"auto","usage":null}}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"model":"gpt-5.4","service_tier":"flex","usage":{"input_tokens":1200,"input_tokens_details":{"cached_tokens":200,"cache_write_tokens":300,"cache_write_tokens_details":{"ttl_30m_tokens":100,"ttl_12h_tokens":200}},"output_tokens":50}}}',
      '',
    ].join('\n');
    expect(meteredUsage('openai', read('sse', responses)!)).toEqual({
      model: 'gpt-5.4',
      inputTokens: 700,
      cacheReadTokens: 200,
      cacheWriteShortTokens: 100,
      cacheWriteLongTokens: 200,
      outputTokens: 50,
      webSearches: 0,
      multiplier: 0.5,
    });
    const chat = '{"model":"gpt-4o-mini","usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4}}}';
    expect(meteredUsage('openai', read('json', chat)!)).toMatchObject({ inputTokens: 6, cacheReadTokens: 4, outputTokens: 5 });
  });

  it('returns null without usage and survives garbage', () => {
    expect(read('json', '{"ok":true}')).toBeNull();
    expect(read('json', 'not json')).toBeNull();
    expect(read('sse', 'data: {broken "usage"\n\ndata: [DONE]\n')).toBeNull();
  });

  it('meters only POSTs to generation paths', () => {
    expect(isMeteredPath('anthropic', 'POST', '/messages')).toBe(true);
    expect(isMeteredPath('anthropic', 'POST', '/messages/count_tokens')).toBe(false);
    expect(isMeteredPath('anthropic', 'POST', '/messages/batches')).toBe(false);
    expect(isMeteredPath('openai', 'POST', '/chat/completions')).toBe(true);
    expect(isMeteredPath('openai', 'GET', '/responses')).toBe(false);
    expect(isMeteredPath('openai', 'POST', '/files')).toBe(false);
  });

  it("recognises Anthropic's used-up credit refusal", () => {
    expect(isCreditExhaustedBody('anthropic', '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}')).toBe(true);
    expect(isCreditExhaustedBody('anthropic', '{"error":{"message":"rate limited"}}')).toBe(false);
    expect(isCreditExhaustedBody('openai', '{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}')).toBe(true);
    expect(isCreditExhaustedBody('openai', '{"error":{"message":"Rate limit reached","type":"requests","code":"rate_limit_exceeded"}}')).toBe(false);
    expect(isCreditExhaustedBody('openai', 'insufficient_quota, but not JSON')).toBe(false);
    expect(isCreditExhaustedBody('xai', '{"error":{"code":"insufficient_quota"}}')).toBe(false);
  });
});

const row = (partial: Partial<CreditRow>): CreditRow => ({
  creditCents: 20_000,
  creditResetDay: 12,
  creditPeriodStart: null,
  creditSpentMicros: 0,
  creditUnmetered: 0,
  creditUnpricedModel: null,
  creditExhaustedAt: null,
  creditAdjustedAt: null,
  ...partial,
});

describe('credit cycle', () => {
  const now = new Date('2026-12-04T12:00:00Z');

  it('counts the stored cycle plus pending spend of the same cycle and correction', () => {
    const view = creditView(
      row({ creditPeriodStart: '2026-11-12T00:00:00.000Z', creditSpentMicros: 50_000_000, creditAdjustedAt: 'a1' }),
      { periodStart: '2026-11-12T00:00:00.000Z', adjustedAt: 'a1', micros: 7_000_000, unmetered: 1, unpricedModel: null, exhaustedAt: null },
      now,
    )!;
    expect(view).toMatchObject({ spentMicros: 57_000_000, remainingMicros: 143_000_000, unmetered: 1, exhausted: false, periodEnd: '2026-12-12T00:00:00.000Z' });
    // Spend buffered before a correction does not count.
    expect(
      creditView(
        row({ creditPeriodStart: '2026-11-12T00:00:00.000Z', creditSpentMicros: 0, creditAdjustedAt: 'a2' }),
        { periodStart: '2026-11-12T00:00:00.000Z', adjustedAt: 'a1', micros: 7_000_000, unmetered: 0, unpricedModel: null, exhaustedAt: null },
        now,
      )!.spentMicros,
    ).toBe(0);
  });

  it('rolls over at the reset day: an older stored cycle reads as a fresh one', () => {
    const stored = row({ creditPeriodStart: '2026-11-12T00:00:00.000Z', creditSpentMicros: 200_000_000, creditExhaustedAt: '2026-12-01T00:00:00Z' });
    expect(creditView(stored, null, now)!.exhausted).toBe(true);
    const after = creditView(stored, null, new Date('2026-12-12T00:00:00Z'))!;
    expect(after).toMatchObject({ spentMicros: 0, exhausted: false, exhaustedAt: null, periodStart: '2026-12-12T00:00:00.000Z' });
  });

  it('clamps a reset day past the end of the month', () => {
    const view = creditView(row({ creditResetDay: 31 }), null, new Date('2027-02-15T00:00:00Z'))!;
    expect(view.periodStart).toBe('2027-01-31T00:00:00.000Z');
    expect(view.periodEnd).toBe('2027-02-28T00:00:00.000Z');
  });

  it('measures the estimate at a refusal only for a cycle metered from its start', () => {
    const refused = row({
      creditPeriodStart: '2026-11-12T00:00:00.000Z',
      creditSpentMicros: 190_000_000,
      creditExhaustedAt: '2026-12-01T10:00:00.000Z',
      creditRefusedSpentMicros: 186_000_000,
      creditMeteredFrom: '2026-11-01T08:00:00.000Z',
      creditRenewedAt: '2026-10-12T09:00:00.000Z',
    });
    const view = creditView(refused, null, now)!;
    expect(view).toMatchObject({ fullyMetered: true, refusedSpentMicros: 186_000_000 });
    // $186 estimated when the provider said $200 were spent: 7 % too low.
    expect(estimateErrorPercent(view)).toBe(-7);
    // Configured mid-cycle: the gap says nothing about the estimate.
    const partial = creditView({ ...refused, creditMeteredFrom: '2026-11-20T08:00:00.000Z' }, null, now)!;
    expect(partial.fullyMetered).toBe(false);
    expect(estimateErrorPercent(partial)).toBeNull();
    // A typed reset day without a renewal seen: the boundary may be wrong, so nothing is measured.
    const guessed = creditView({ ...refused, creditRenewedAt: null }, null, now)!;
    expect(guessed.fullyMetered).toBe(false);
    expect(estimateErrorPercent(guessed)).toBeNull();
    // An unflushed refusal reads the stored spend plus what was pending at the refusal.
    const pending = creditView(
      row({ creditPeriodStart: '2026-11-12T00:00:00.000Z', creditSpentMicros: 100_000_000, creditAdjustedAt: 'a1' }),
      { periodStart: '2026-11-12T00:00:00.000Z', adjustedAt: 'a1', micros: 5_000_000, unmetered: 0, unpricedModel: null, exhaustedAt: '2026-12-04T11:00:00.000Z', refusedAtMicros: 4_000_000 },
      now,
    )!;
    expect(pending.refusedSpentMicros).toBe(104_000_000);
    expect(creditRank(pending)).toMatchObject({ exhausted: true, refusedAt: Date.parse('2026-12-04T11:00:00.000Z') });
    // The refusal belongs to its cycle: after the reset it is gone.
    expect(creditView(refused, null, new Date('2026-12-12T00:00:00Z'))!.refusedSpentMicros).toBeNull();
  });

  it('classifies a renewal probe answer', () => {
    expect(classifyCreditProbe('anthropic', 200, '').outcome).toBe('renewed');
    expect(classifyCreditProbe('anthropic', 400, '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}')).toEqual({
      outcome: 'refused',
      reason: 'credit_exhausted (HTTP 400)',
      status: 400,
    });
    expect(classifyCreditProbe('anthropic', 404, '{"error":{"type":"not_found_error"}}').outcome).toBe('inconclusive');
    expect(classifyCreditProbe('anthropic', 429, '').outcome).toBe('inconclusive');
    expect(classifyCreditProbe('anthropic', 529, 'credit balance is too low').outcome).toBe('inconclusive');
  });

  it('has no view without a credit', () => {
    expect(creditView(row({ creditCents: null }), null, now)).toBeNull();
  });
});

describe('request order', () => {
  const key = (id: number, sortOrder: number, credit?: { exhausted: boolean; resetAt: string }) => ({
    id,
    sortOrder,
    credit: credit ? { exhausted: credit.exhausted, resetAt: Date.parse(credit.resetAt) } : null,
  });

  it('puts credit left by soonest reset first, then plain keys from the pointer, then used-up credits', () => {
    const keys = [
      key(1, 0),
      key(2, 1, { exhausted: false, resetAt: '2026-12-20T00:00:00Z' }),
      key(3, 2),
      key(4, 3, { exhausted: true, resetAt: '2026-12-05T00:00:00Z' }),
      key(5, 4, { exhausted: false, resetAt: '2026-12-12T00:00:00Z' }),
      key(6, 5, { exhausted: false, resetAt: '2026-12-12T00:00:00Z' }),
    ];
    expect(requestOrder(keys, null).map((k) => k.id)).toEqual([5, 6, 2, 1, 3, 4]);
    expect(requestOrder(keys, 3).map((k) => k.id)).toEqual([5, 6, 2, 3, 1, 4]);
    // A pointer on a credit key does not rotate the plain tier.
    expect(requestOrder(keys, 2).map((k) => k.id)).toEqual([5, 6, 2, 1, 3, 4]);
  });

  it('keeps the plain sticky round robin when no key has a credit', () => {
    const keys = [key(1, 0), key(2, 1), key(3, 2)];
    expect(requestOrder(keys, 2).map((k) => k.id)).toEqual([2, 3, 1]);
    expect(creditRank(null)).toBeNull();
  });
});
