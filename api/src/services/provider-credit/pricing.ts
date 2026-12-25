/**
 * Dated price table for the monthly API credit of a provider key: what one
 * upstream answer costs, from the token counts the provider reported.
 *
 * Sources, retrieved 2026-12-25 (USD per million tokens, standard tier; both
 * pages also serve Markdown at the same address with `.md` appended):
 *  - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 *    (model table with 5-minute / 1-hour cache writes and cache hits; fast
 *    mode is twice the standard rate on every model that has it; US-only
 *    `inference_geo` is ×1.1; Claude Haiku 5.5 prompts over 100,000 tokens
 *    use its higher row; web search $10 per 1,000 searches).
 *  - OpenAI: https://developers.openai.com/api/docs/pricing (Standard text
 *    tokens: input, output, cached input, 30-minute and 12-hour cache writes,
 *    short context ≤272K input tokens and long context above; the specialized
 *    models table for Cyber, Rosalind, Codex and ChatGPT; the Fast
 *    (formerly Priority) and Ultrafast tables give the per-model factors, Flex
 *    ×0.5. The Ultrafast ×3 of GPT-6.2 Astra and Sol is promotional until
 *    2027-02-28 and ×6 from then).
 *  - Tier values: https://developers.openai.com/api/docs/guides/fast-mode and
 *    …/ultrafast-mode, and the OpenAPI spec (openai/openai-openapi,
 *    `ServiceTierResponses`).
 *
 * A model that is not in the table is priced with the provider's most
 * expensive listed rate, taken per token kind and per context tier, and flagged
 * by the caller, never priced at 0. When the provider changes its prices,
 * update the table and its date above.
 *
 * Rates are USD per million tokens, which is also micro-USD per token: the
 * cost of one answer in micros is the plain sum of tokens × rate.
 */
import type { ProviderId } from '../gateway-upstream/providers.js';

export interface Rates {
  input: number;
  output: number;
  /** A cache hit / cached input token; the input rate when the provider lists none. */
  cacheRead?: number;
  /** A short cache write: Anthropic 5 minutes, OpenAI 30 minutes. The input rate when none is listed. */
  cacheWriteShort?: number;
  /** A long cache write: Anthropic 1 hour, OpenAI 12 hours. */
  cacheWriteLong?: number;
}

export interface ModelPrice {
  rates: Rates;
  /** Prompts above `above` input tokens pay `rates` from here instead. */
  long?: { above: number; rates: Rates };
  /** What a faster tier multiplies every token rate by; only the tiers the pricing page lists. */
  speed?: Partial<Record<SpeedTier, number>>;
}

/** Fast is what OpenAI calls `priority` in an answer, and Anthropic's fast mode. */
export type SpeedTier = 'fast' | 'ultrafast';

/** Credit metering is offered for the providers this table covers. */
export const CREDIT_PROVIDERS = ['openai', 'anthropic'] as const satisfies readonly ProviderId[];
export type CreditProvider = (typeof CREDIT_PROVIDERS)[number];

export function isCreditProvider(value: unknown): value is CreditProvider {
  return typeof value === 'string' && (CREDIT_PROVIDERS as readonly string[]).includes(value);
}

const anthropic = (input: number, write5m: number, write1h: number, read: number, output: number): ModelPrice => ({
  rates: { input, output, cacheRead: read, cacheWriteShort: write5m, cacheWriteLong: write1h },
});

const faster = (price: ModelPrice, fast: number, ultrafast?: number): ModelPrice => ({
  ...price,
  speed: { fast, ...(ultrafast !== undefined ? { ultrafast } : {}) },
});

const ANTHROPIC: Record<string, ModelPrice> = {
  'claude-fable-5-2': faster(anthropic(8, 10, 16, 0.2, 40), 2),
  'claude-mythos-5-2': faster(anthropic(8, 10, 16, 0.2, 40), 2),
  'claude-fable-5-1': anthropic(10, 12.5, 20, 0.25, 50),
  'claude-mythos-5-1': anthropic(10, 12.5, 20, 0.25, 50),
  'claude-fable-5': anthropic(10, 12.5, 20, 1, 50),
  'claude-mythos-5': anthropic(10, 12.5, 20, 1, 50),
  'claude-opus-5-6': faster(anthropic(4, 5, 8, 0.2, 20), 2),
  'claude-opus-5-5': faster(anthropic(4, 5, 8, 0.2, 20), 2),
  'claude-opus-5': faster(anthropic(5, 6.25, 10, 0.5, 25), 2),
  'claude-opus-4-8': anthropic(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-7': anthropic(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-6': anthropic(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-5': anthropic(5, 6.25, 10, 0.5, 25),
  'claude-opus-4-1': anthropic(15, 18.75, 30, 1.5, 75),
  'claude-opus-4': anthropic(15, 18.75, 30, 1.5, 75),
  'claude-sonnet-5-6': anthropic(2, 2.5, 4, 0.1, 10),
  'claude-sonnet-5-5': anthropic(2, 2.5, 4, 0.1, 10),
  'claude-sonnet-5': anthropic(2, 2.5, 4, 0.2, 10),
  'claude-sonnet-4-6': anthropic(3, 3.75, 6, 0.3, 15),
  'claude-sonnet-4-5': anthropic(3, 3.75, 6, 0.3, 15),
  'claude-sonnet-4': anthropic(3, 3.75, 6, 0.3, 15),
  'claude-haiku-5-5': {
    ...anthropic(0.1, 0.125, 0.2, 0.01, 0.5),
    long: { above: 100_000, rates: anthropic(0.5, 0.625, 1, 0.05, 2.5).rates },
  },
  'claude-haiku-4-5': anthropic(1, 1.25, 2, 0.1, 5),
};

/** Aliases the API also answers with. */
const ANTHROPIC_ALIASES: Record<string, string> = {
  'claude-opus-4-0': 'claude-opus-4',
  'claude-sonnet-4-0': 'claude-sonnet-4',
};

const OPENAI_LONG_ABOVE = 272_000;

/** Input, output, cached input, 30-minute write, 12-hour write; then the same for long context. */
const openaiLong = (short: number[], long: number[]): ModelPrice => {
  const rates = ([input, output, cached, write30, write12]: number[]): Rates => ({
    input: input!,
    output: output!,
    ...(cached !== undefined && cached >= 0 ? { cacheRead: cached } : {}),
    ...(write30 !== undefined && write30 >= 0 ? { cacheWriteShort: write30 } : {}),
    ...(write12 !== undefined && write12 >= 0 ? { cacheWriteLong: write12 } : {}),
  });
  return { rates: rates(short), long: { above: OPENAI_LONG_ABOVE, rates: rates(long) } };
};
const openai = (input: number, output: number, cached?: number, write30?: number, write12?: number): ModelPrice => ({
  rates: {
    input,
    output,
    ...(cached !== undefined ? { cacheRead: cached } : {}),
    ...(write30 !== undefined ? { cacheWriteShort: write30 } : {}),
    ...(write12 !== undefined ? { cacheWriteLong: write12 } : {}),
  },
});
/** "-" on the pricing page: not offered, so cached tokens are billed as input. */
const NONE = -1;

const OPENAI: Record<string, ModelPrice> = {
  'gpt-6.3-astra': faster(openaiLong([8, 40, 0.4, 10, 20], [16, 60, 0.8, 20, 40]), 2),
  'gpt-6.2-astra': faster(openaiLong([8, 40, 0.4, 10, 20], [16, 60, 0.8, 20, 40]), 2, 3),
  'gpt-6.2-sol': faster(openaiLong([2, 10, 0.1, 2.5, 5], [4, 15, 0.2, 5, 10]), 2, 3),
  'gpt-6-astra': faster(openaiLong([10, 50, 1, 12.5, 25], [20, 75, 2, 25, 50]), 2, 6),
  'gpt-6.1-sol': faster(openaiLong([2, 10, 0.1, 2.5, 5], [4, 15, 0.2, 5, 10]), 2, 6),
  'gpt-6.1-terra': faster(openaiLong([1, 5, 0.05, 1.25, 2.5], [2, 7.5, 0.1, 2.5, 5]), 2),
  'gpt-6-luna': faster(openaiLong([0.1, 0.5, 0.01, 0.125, 0.25], [0.2, 0.75, 0.02, 0.25, 0.5]), 2),
  'gpt-6-sol': faster(openaiLong([2, 10, 0.2, 2.5, 5], [4, 15, 0.4, 5, 10]), 2),
  'gpt-5.6-sol': faster(openaiLong([5, 30, 0.5, 6.25, 12.5], [10, 45, 1, 12.5, 25]), 2),
  'gpt-5.6-terra': faster(openaiLong([2, 12, 0.2, 2.5, 5], [4, 18, 0.4, 5, 10]), 2),
  'gpt-5.6-luna': faster(openaiLong([0.2, 1.2, 0.02, 0.25, 0.5], [0.4, 1.8, 0.04, 0.5, 1]), 2),
  'gpt-5.5': faster(openaiLong([5, 30, 0.5], [10, 45, 1]), 2.5),
  'gpt-5.5-pro': openaiLong([30, 180, NONE], [60, 270, NONE]),
  'gpt-5.4': faster(openaiLong([2.5, 15, 0.25], [5, 22.5, 0.5]), 2),
  'gpt-5.4-pro': openaiLong([30, 180, NONE], [60, 270, NONE]),
  'gpt-5.4-mini': faster(openai(0.75, 4.5, 0.075), 2),
  'gpt-5.4-nano': openai(0.2, 1.25, 0.02),
  'gpt-5.2': faster(openai(1.75, 14, 0.175), 2),
  'gpt-5.2-pro': openai(21, 168),
  'gpt-5.1': faster(openai(1.25, 10, 0.125), 2),
  'gpt-5': openai(1.25, 10, 0.125),
  'gpt-5-mini': openai(0.25, 2, 0.025),
  'gpt-5-nano': openai(0.05, 0.4, 0.005),
  'gpt-5-pro': openai(15, 120),
  'gpt-4.1': faster(openai(2, 8, 0.5), 1.75),
  'gpt-4.1-mini': faster(openai(0.4, 1.6, 0.1), 1.75),
  'gpt-4o': faster(openai(2.5, 10, 1.25), 1.7),
  'gpt-4o-mini': faster(openai(0.15, 0.6, 0.075), 5 / 3),
  'o3-pro': openai(20, 80),
  o3: openai(2, 8, 0.5),
  'gpt-6.2-cyber': openaiLong([40, 200, 2, 50, 100], [80, 300, 4, 100, 200]),
  'gpt-6-cyber': openaiLong([20, 100, 2, 25, 50], [40, 150, 4, 50, 100]),
  'gpt-5.6-cyber': openai(12.5, 75, 1.25, 15.625, 31.25),
  'gpt-5.5-cyber-preview': openai(12.5, 75, 1.25),
  'gpt-6-rosalind': openaiLong([10, 50, 1, 12.5, 25], [20, 75, 2, 25, 50]),
  'gpt-rosalind-research': openai(5, 25, 0.5),
  'gpt-5.3-codex': faster(openai(1.75, 14, 0.175), 2),
  'chat-latest': openai(5, 30, 0.5),
  'text-embedding-3-small': openai(0.02, 0),
  'text-embedding-3-large': openai(0.13, 0),
  'text-embedding-ada-002': openai(0.1, 0),
};

export const PRICE_TABLES: Record<CreditProvider, Record<string, ModelPrice>> = { openai: OPENAI, anthropic: ANTHROPIC };

/** The dearest of each token kind; a rate a row does not list is what that row bills instead. */
function dearest(all: Rates[]): Rates {
  const max = (rate: (r: Rates) => number): number => Math.max(...all.map(rate));
  return {
    input: max((r) => r.input),
    output: max((r) => r.output),
    cacheRead: max((r) => r.cacheRead ?? r.input),
    cacheWriteShort: max((r) => r.cacheWriteShort ?? r.input),
    cacheWriteLong: max((r) => r.cacheWriteLong ?? r.cacheWriteShort ?? r.input),
  };
}

/**
 * The price of an unknown model: the provider's dearest listed rates, which no
 * single row need hold. Its long tier starts at the lowest listed threshold.
 */
function fallbackPrice(provider: CreditProvider): ModelPrice {
  const prices = Object.values(PRICE_TABLES[provider]);
  const short = prices.map((p) => p.rates);
  const long = prices.flatMap((p) => (p.long ? [p.long] : []));
  return {
    rates: dearest(short),
    long: { above: Math.min(...long.map((l) => l.above)), rates: dearest([...short, ...long.map((l) => l.rates)]) },
  };
}

/** Tier values an answer carries at the standard rate; anything else not named here costs extra. */
const STANDARD_TIERS: Record<CreditProvider, readonly string[]> = {
  openai: ['', 'default', 'standard', 'auto', 'scale'],
  anthropic: ['', 'standard'],
};

/**
 * What an answer's tier multiplies its token rates by: OpenAI's `service_tier`,
 * Anthropic's `usage.speed`. A faster tier the model lists no factor for costs
 * the provider's highest factor of that tier, an unknown value the highest of
 * any tier, never x1.
 */
export function speedMultiplier(provider: CreditProvider, model: string | null, tier: string | null): number {
  const value = (tier ?? '').toLowerCase();
  if (STANDARD_TIERS[provider].includes(value)) return 1;
  if (provider === 'openai' && value === 'flex') return 0.5;
  const speed: SpeedTier | null = value === 'ultrafast' ? 'ultrafast' : value === 'fast' || value === 'priority' ? 'fast' : null;
  const listed = speed && lookupPrice(provider, model).price.speed?.[speed];
  if (listed) return listed;
  const all = Object.values(PRICE_TABLES[provider]).flatMap((p) => Object.entries(p.speed ?? {}));
  const same = all.filter(([name]) => name === speed);
  return Math.max(...(same.length ? same : all).map(([, factor]) => factor));
}

/** `gpt-4o-2024-08-06` → `gpt-4o`, `claude-sonnet-4-5-20250929` → `claude-sonnet-4-5`, `…-latest` → `…` (`chat-latest` is a model's own name). */
export function normalizeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/^(?:models\/|anthropic\/|openai\/)/, '')
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|(?<!^chat-)latest)$/, '');
}

export function lookupPrice(provider: CreditProvider, model: string | null | undefined): { price: ModelPrice; known: boolean } {
  if (model) {
    const id = normalizeModel(model);
    const table = PRICE_TABLES[provider];
    const hit = table[id] ?? (provider === 'anthropic' ? table[ANTHROPIC_ALIASES[id] ?? ''] : undefined);
    if (hit) return { price: hit, known: true };
  }
  return { price: fallbackPrice(provider), known: false };
}

/** Token counts of one answer, already split so that no token is counted twice. */
export interface MeteredUsage {
  model: string | null;
  /** Input tokens billed at the base input rate (no cache read or write). */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteShortTokens: number;
  cacheWriteLongTokens: number;
  outputTokens: number;
  /** Anthropic server-side web searches. */
  webSearches: number;
  /** Whole-answer multiplier: a faster tier, Flex, US-only inference. */
  multiplier: number;
}

/** USD micros per Anthropic web search ($10 per 1,000). */
export const WEB_SEARCH_MICROS = 10_000;

export interface PricedAnswer {
  micros: number;
  /** The model the answer named, or null; `known: false` means it was priced with the fallback. */
  model: string | null;
  known: boolean;
}

export function priceUsage(provider: CreditProvider, usage: MeteredUsage): PricedAnswer {
  const { price, known } = lookupPrice(provider, usage.model);
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteShortTokens + usage.cacheWriteLongTokens;
  const rates = price.long && prompt > price.long.above ? price.long.rates : price.rates;
  const tokens =
    usage.inputTokens * rates.input +
    usage.cacheReadTokens * (rates.cacheRead ?? rates.input) +
    usage.cacheWriteShortTokens * (rates.cacheWriteShort ?? rates.input) +
    usage.cacheWriteLongTokens * (rates.cacheWriteLong ?? rates.cacheWriteShort ?? rates.input) +
    usage.outputTokens * rates.output;
  const micros = Math.ceil(tokens * usage.multiplier + usage.webSearches * WEB_SEARCH_MICROS);
  return { micros: Number.isFinite(micros) && micros > 0 ? micros : 0, model: usage.model, known };
}
