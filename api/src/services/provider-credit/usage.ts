/**
 * Reads the token usage out of one upstream answer while it streams to the
 * client, without changing a byte of it.
 *
 * Two shapes: a JSON body (buffered up to `JSON_CAP` and parsed at the end)
 * and a server-sent event stream (parsed line by line; only `data:` lines that
 * carry a `"usage"` key, or a `"model"` key while the model is unknown, are
 * parsed). Usage objects are merged in arrival order, later non-null values
 * winning, which fits every provider shape:
 *  - Anthropic: `message_start.message.usage` then cumulative
 *    `message_delta.usage`; a JSON body's `usage`.
 *  - OpenAI Chat Completions: the last chunk's `usage` (only when the client
 *    asked for `stream_options.include_usage`); a JSON body's `usage`.
 *  - OpenAI Responses: `response.completed|incomplete|failed` events'
 *    `response.usage`; a JSON body's `usage`.
 *
 * Nothing here keeps a body: the JSON buffer and the partial SSE line are
 * dropped once read, and no text ever reaches a log, a row or an error.
 */
import { speedMultiplier, type CreditProvider, type MeteredUsage } from './pricing.js';

/** Largest JSON answer read for usage; a bigger one counts as unmetered. */
export const JSON_CAP = 16 * 1024 * 1024;
/** Longest SSE line kept while waiting for its end. */
export const LINE_CAP = 4 * 1024 * 1024;

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** Later non-null values win; nested objects (cache_creation, *_details) merge one level deeper. */
export function mergeUsage(target: Obj, source: Obj): Obj {
  for (const [key, value] of Object.entries(source)) {
    if (value === null || value === undefined) continue;
    if (isObj(value)) target[key] = mergeUsage(isObj(target[key]) ? (target[key] as Obj) : {}, value);
    else target[key] = value;
  }
  return target;
}

export type UsageKind = 'json' | 'sse';

export function usageKind(contentType: string | undefined): UsageKind | null {
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('text/event-stream')) return 'sse';
  if (type.includes('application/json') || type.includes('+json')) return 'json';
  return null;
}

/**
 * Characters per token when an answer names no usage. On the high side of what
 * text and code really need (about four), so the estimate does not run low.
 */
const CHARS_PER_TOKEN = 3;
/** Generated text in a Chat Completions chunk: the message, a refusal, tool call arguments. */
const DELTA_TEXT = /"(?:content|refusal|arguments)":"((?:[^"\\]|\\.)*)"/g;

/**
 * A stand-in usage for a Chat Completions stream whose client did not ask for
 * `stream_options.include_usage`: OpenAI bills it but never says how much. The
 * hidden reasoning of a model is not in the stream, so this stays a lower bound.
 */
export function usageFromLength(requestBytes: number, answerChars: number): Obj {
  return {
    prompt_tokens: Math.ceil(requestBytes / CHARS_PER_TOKEN),
    completion_tokens: Math.ceil(answerChars / CHARS_PER_TOKEN),
  };
}

export class UsageReader {
  /** Characters of generated text seen in a Chat Completions stream. */
  answerChars = 0;
  private usage: Obj | null = null;
  private model: string | null = null;
  private tier: string | null = null;
  private chunks: Buffer[] = [];
  private size = 0;
  private line = '';
  private overflow = false;
  private readonly decoder = new TextDecoder('utf-8');

  constructor(private readonly kind: UsageKind) {}

  /** Feed decoded (decompressed) body bytes. Never throws. */
  feed(chunk: Uint8Array): void {
    if (this.overflow) return;
    try {
      if (this.kind === 'json') {
        this.size += chunk.byteLength;
        if (this.size > JSON_CAP) {
          this.overflow = true;
          this.chunks = [];
          return;
        }
        this.chunks.push(Buffer.from(chunk));
        return;
      }
      this.lines(this.decoder.decode(chunk, { stream: true }));
    } catch {
      /* a meter never breaks an answer */
    }
  }

  private lines(text: string): void {
    let rest = this.line + text;
    let newline = rest.indexOf('\n');
    while (newline !== -1) {
      this.event(rest.slice(0, newline));
      rest = rest.slice(newline + 1);
      newline = rest.indexOf('\n');
    }
    if (rest.length > LINE_CAP) {
      // A runaway line (a huge delta) cannot carry usage we could still read; skip it.
      this.line = '';
      return;
    }
    this.line = rest;
  }

  private event(raw: string): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.startsWith('data:')) return;
    if (line.includes('"chat.completion.chunk"')) {
      for (const match of line.matchAll(DELTA_TEXT)) this.answerChars += match[1]!.length;
    }
    const wantModel = this.model === null && line.includes('"model"');
    if (!line.includes('"usage"') && !wantModel && !(this.tier === null && line.includes('"service_tier"'))) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    try {
      this.take(JSON.parse(data));
    } catch {
      /* not JSON: ignore the line */
    }
  }

  private take(value: unknown): void {
    if (!isObj(value)) return;
    // Anthropic message_start nests the message; OpenAI Responses nests the response.
    const nested = isObj(value.message) ? value.message : isObj(value.response) ? value.response : null;
    for (const source of nested ? [nested, value] : [value]) {
      if (this.model === null && typeof source.model === 'string' && source.model) this.model = source.model.slice(0, 128);
      if (typeof source.service_tier === 'string') this.tier = source.service_tier;
      if (isObj(source.usage)) this.usage = mergeUsage(this.usage ?? {}, source.usage);
    }
  }

  /** The model and tier of a Chat Completions stream that named no usage; null for any other answer. */
  streamedWithoutUsage(): { model: string | null; serviceTier: string | null } | null {
    return this.usage === null && this.answerChars > 0 ? { model: this.model, serviceTier: this.tier } : null;
  }

  /** The answer's usage, or null when none could be read. */
  finish(): { usage: Obj; model: string | null; serviceTier: string | null } | null {
    try {
      if (this.kind === 'json' && !this.overflow && this.chunks.length) {
        this.take(JSON.parse(Buffer.concat(this.chunks).toString('utf8')));
      } else if (this.kind === 'sse') {
        this.lines(this.decoder.decode());
        if (this.line) this.event(this.line);
      }
    } catch {
      /* unreadable: no usage */
    } finally {
      this.chunks = [];
      this.line = '';
    }
    return this.usage ? { usage: this.usage, model: this.model, serviceTier: this.tier } : null;
  }
}

/** Provider usage → token counts that never overlap, plus the answer's price multiplier. */
export function meteredUsage(
  provider: CreditProvider,
  read: { usage: Obj; model: string | null; serviceTier: string | null },
): MeteredUsage {
  const u = read.usage;
  if (provider === 'anthropic') {
    const creation = isObj(u.cache_creation) ? u.cache_creation : null;
    const write5m = num(creation?.ephemeral_5m_input_tokens);
    const write1h = num(creation?.ephemeral_1h_input_tokens);
    const writes = num(u.cache_creation_input_tokens);
    // Without the TTL breakdown every write is a 5-minute write (the default TTL).
    const split = creation && write5m + write1h > 0;
    const tools = isObj(u.server_tool_use) ? u.server_tool_use : null;
    let multiplier = speedMultiplier(provider, read.model, typeof u.speed === 'string' ? u.speed : null);
    // US-only inference; a geography nobody knows is not assumed to be cheaper.
    const geo = typeof u.inference_geo === 'string' ? u.inference_geo : '';
    if (!['', 'global', 'not_available'].includes(geo)) multiplier *= 1.1;
    return {
      model: read.model,
      inputTokens: num(u.input_tokens),
      cacheReadTokens: num(u.cache_read_input_tokens),
      cacheWriteShortTokens: split ? write5m : writes,
      cacheWriteLongTokens: split ? write1h : 0,
      outputTokens: num(u.output_tokens),
      webSearches: num(tools?.web_search_requests),
      multiplier,
    };
  }
  // OpenAI: Chat Completions (`prompt_tokens`) or Responses (`input_tokens`); both totals include cache reads and writes.
  const total = num(u.prompt_tokens) || num(u.input_tokens);
  const details = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : isObj(u.input_tokens_details) ? u.input_tokens_details : null;
  const cached = num(details?.cached_tokens);
  const writes = num(details?.cache_write_tokens);
  const writeDetails = isObj(details?.cache_write_tokens_details) ? (details!.cache_write_tokens_details as Obj) : null;
  const write12h = num(writeDetails?.ttl_12h_tokens);
  const write30m = writeDetails ? num(writeDetails.ttl_30m_tokens) : writes;
  return {
    model: read.model,
    inputTokens: Math.max(0, total - cached - write30m - write12h),
    cacheReadTokens: cached,
    cacheWriteShortTokens: write30m,
    cacheWriteLongTokens: write12h,
    outputTokens: num(u.completion_tokens) || num(u.output_tokens),
    webSearches: 0,
    multiplier: speedMultiplier(provider, read.model, read.serviceTier),
  };
}

/** Request paths (below the surface prefix) whose answers are billed by tokens. */
export function isMeteredPath(provider: CreditProvider, method: string, path: string): boolean {
  if (method !== 'POST') return false;
  const bare = path.split('?')[0]!.replace(/\/+$/, '');
  if (provider === 'anthropic') return bare === '/messages';
  return bare === '/chat/completions' || bare === '/responses' || bare === '/completions' || bare === '/embeddings';
}
