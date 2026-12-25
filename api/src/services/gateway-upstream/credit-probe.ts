/**
 * Credit renewal probe: does a provider key whose monthly credit the provider
 * refused work again?
 *
 * `GET /models` (key verification) answers 200 whatever the balance, so the
 * probe sends the smallest billable request instead, with a one-character
 * prompt on a cheap model: Anthropic `POST /messages` with `max_tokens: 1`,
 * OpenAI `POST /responses` with `max_output_tokens: 16` (its minimum). That
 * costs a few millionths of a dollar. It goes through the same guarded agent
 * as the forward, so it reaches only addresses a forward could reach.
 *
 * - 2xx → `renewed`.
 * - The provider's refusal of a used-up credit (`isCreditExhaustedBody`) → `refused`.
 * - Anything else (401, 404 for a retired model, 429, 5xx, a timeout) →
 *   `inconclusive`; the probe tries again later.
 *
 * OpenAI and Anthropic: the providers whose refusal of a used-up credit is
 * recognised.
 * Only an error answer's first bytes are read, to classify it; no body is
 * stored, logged or returned.
 */
import { request, type Dispatcher } from 'undici';
import { isCreditProvider, type CreditProvider } from '../provider-credit/pricing.js';
import { isCreditExhaustedBody } from '../provider-credit/state.js';
import { ANTHROPIC_DEFAULT_VERSION, providerAuthHeaders, type ProviderId } from './providers.js';
import { describeReason, reasonForStatus } from './telemetry.js';
import { reasonForError } from './verify.js';

/** A cheap current model per provider; a retired id makes every probe inconclusive (404). */
export const CREDIT_PROBE_MODELS: Record<CreditProvider, string> = { anthropic: 'claude-haiku-5-5', openai: 'gpt-6-luna' };
export const CREDIT_PROBE_TIMEOUT_MS = 20_000;
/** How much of an error answer is read to recognise the refusal. */
const CLASSIFY_BYTES = 16 * 1024;

export type CreditProbeOutcome = 'renewed' | 'refused' | 'inconclusive';

export interface CreditProbeResult {
  outcome: CreditProbeOutcome;
  /** Fixed vocabulary plus HTTP status, e.g. `rate_limited (HTTP 429)`. */
  reason: string;
  status: number | null;
}

/** Providers whose refused credit can be probed. */
export const isProbeProvider = isCreditProvider;

function probeRequest(provider: CreditProvider): { path: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const model = CREDIT_PROBE_MODELS[provider];
  return provider === 'openai'
    ? { path: '/responses', headers: {}, body: { model, input: '.', max_output_tokens: 16, store: false } }
    : {
        path: '/messages',
        headers: { 'anthropic-version': ANTHROPIC_DEFAULT_VERSION },
        body: { model, max_tokens: 1, messages: [{ role: 'user', content: '.' }] },
      };
}

/** Classify a probe answer from its status and (for an error) the first bytes of its body. */
export function classifyCreditProbe(provider: string, status: number, text: string): CreditProbeResult {
  if (status >= 200 && status < 300) return { outcome: 'renewed', reason: describeReason('ok', status), status };
  if (status >= 400 && status < 500 && isCreditExhaustedBody(provider, text))
    return { outcome: 'refused', reason: describeReason('credit_exhausted', status), status };
  return { outcome: 'inconclusive', reason: describeReason(reasonForStatus(status), status), status };
}

async function head(body: Dispatcher.ResponseData['body']): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      const bytes = Buffer.from(chunk as Uint8Array);
      chunks.push(bytes);
      size += bytes.length;
      if (size >= CLASSIFY_BYTES) break;
    }
  } catch {
    /* a truncated body classifies as what it shows */
  } finally {
    body.destroy();
  }
  return Buffer.concat(chunks).subarray(0, CLASSIFY_BYTES).toString('utf8');
}

export async function probeCreditRenewal(
  dispatcher: Dispatcher,
  provider: ProviderId,
  baseUrl: string,
  key: string,
  timeoutMs = CREDIT_PROBE_TIMEOUT_MS,
): Promise<CreditProbeResult> {
  if (!isProbeProvider(provider)) return { outcome: 'inconclusive', reason: 'unexpected_status', status: null };
  const probe = probeRequest(provider);
  try {
    const response = await request(`${baseUrl}${probe.path}`, {
      method: 'POST',
      dispatcher,
      headers: {
        accept: 'application/json',
        'accept-encoding': 'identity',
        'content-type': 'application/json',
        ...probe.headers,
        ...providerAuthHeaders(provider, key),
      },
      body: JSON.stringify(probe.body),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const status = response.statusCode;
    if (status >= 200 && status < 300) {
      await response.body.dump().catch(() => undefined);
      return classifyCreditProbe(provider, status, '');
    }
    return classifyCreditProbe(provider, status, await head(response.body));
  } catch (err) {
    return { outcome: 'inconclusive', reason: describeReason(reasonForError(err)), status: null };
  }
}
