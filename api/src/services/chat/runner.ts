/** The `chat-runner` sidecar (docs/chat.md, "Runner protocol"). */
import { z } from 'zod';
import type { Env } from '../../env.js';
import { ServiceUnavailableError } from '../../http/errors.js';
import type { Engine } from '../../util/engine.js';
import { RUNNER_PROTOCOL, TURN_SECONDS, type TurnError } from './contracts.js';

const count = z.number().nonnegative().nullable().catch(null);
const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), resumed: z.boolean() }),
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('thinking'), text: z.string() }),
  z.object({ type: z.literal('tool_start'), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ type: z.literal('tool_end'), id: z.string(), ok: z.boolean() }),
  z.object({
    type: z.literal('search'),
    id: z.string(),
    query: z.string(),
    results: z.array(z.object({ url: z.string(), title: z.string() })),
  }),
  z.object({ type: z.literal('usage'), input_tokens: count, output_tokens: count, cache_read_tokens: count, cache_write_tokens: count }),
  z.object({ type: z.literal('limit'), window: z.string(), used_percent: z.number(), resets_at: z.string().nullable() }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('done'), session: z.string().nullable(), finish_reason: z.string() }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
]);
export type RunnerEvent = z.output<typeof eventSchema>;

export interface EngineCapabilities {
  available: boolean;
  images: boolean;
  documents: string;
  web_search: boolean;
  thinking: boolean;
  efforts: boolean;
  /** Can answer through this API instead of the provider (`credit.ts`); absent on an older runner. */
  provider_url?: boolean;
}
export interface TurnAttachment {
  kind: 'image' | 'document';
  name: string;
  media_type: string;
  data: string;
}
export interface TurnRequest {
  engine: Engine;
  model: string;
  effort: string | null;
  auth_json: unknown;
  /** What the CLI calls instead of the provider. */
  provider_url?: string;
  system: string;
  conversation: string;
  resume: string | null;
  history: string;
  history_attachments: TurnAttachment[];
  prompt: string;
  attachments: TurnAttachment[];
  web_search: boolean;
  mcp: { url: string; token: string; tools: string[] } | null;
  /** The next turn follows soon: its process may start before its prompt is known. */
  keep_warm?: boolean;
}
export interface FetchedPage {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
}

/** A refusal before the stream began, as the error the stream would have carried. */
const REFUSED: Record<string, TurnError> = {
  session_missing: { code: 'session_missing', message: '' },
  credential_expiring: { code: 'auth_rejected', message: 'The account sign-in is about to expire.' },
  invalid_file: { code: 'invalid_input', message: 'A file could not be read.' },
  unsupported_file: { code: 'invalid_input', message: 'A file has a type this chat cannot read.' },
  too_many_files: { code: 'invalid_input', message: 'There are too many files in this conversation for one answer.' },
  files_too_large: { code: 'invalid_input', message: 'The files are too large for one answer.' },
  body_too_large: { code: 'invalid_input', message: 'The files are too large for one answer.' },
  chat_runner_busy: { code: 'busy', message: 'Too many answers are being written right now.' },
};

export class ChatRunner {
  private capabilitiesCache: { until: number; engines: Partial<Record<Engine, EngineCapabilities>> } | undefined;
  constructor(
    private readonly env: Pick<Env, 'CHAT_RUNNER_URL' | 'AUTH_RUNNER_SHARED_SECRET'>,
    private readonly request: typeof fetch = fetch,
  ) {}

  private call(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.env.CHAT_RUNNER_URL) throw new ServiceUnavailableError('The chat runner is not configured', 'runner_unreachable');
    return this.request(new URL(path, this.env.CHAT_RUNNER_URL), {
      ...init,
      headers: { 'content-type': 'application/json', 'x-runner-auth': this.env.AUTH_RUNNER_SHARED_SECRET ?? '' },
    });
  }

  /** Null when the sidecar does not answer or speaks another protocol. */
  async capabilities(): Promise<Partial<Record<Engine, EngineCapabilities>> | null> {
    if (this.capabilitiesCache && this.capabilitiesCache.until > Date.now()) return this.capabilitiesCache.engines;
    try {
      const response = await this.call('/capabilities', { signal: AbortSignal.timeout(4000) });
      const body = (await response.json()) as { protocol?: number; engines?: Partial<Record<Engine, EngineCapabilities>> };
      if (!response.ok || body.protocol !== RUNNER_PROTOCOL || !body.engines) return null;
      this.capabilitiesCache = { until: Date.now() + 30_000, engines: body.engines };
      return body.engines;
    } catch {
      return null;
    }
  }

  /** Yields the turn's events; the last one is always `done` or `error`. */
  async *turn(input: TurnRequest, signal: AbortSignal): AsyncGenerator<RunnerEvent> {
    const response = await this.call('/turn', {
      method: 'POST',
      body: JSON.stringify({ protocol: RUNNER_PROTOCOL, ...input, timeout_seconds: TURN_SECONDS }),
      signal,
    });
    if (!response.ok || !response.body) {
      const detail = await response.json().then((body) => (body as { detail?: unknown }).detail, () => null);
      const known = typeof detail === 'string' ? REFUSED[detail] : undefined;
      yield { type: 'error', ...(known ?? { code: 'provider_error', message: 'The chat runner refused the request.' }) };
      return;
    }
    let ended = false;
    for await (const line of lines(response.body)) {
      const event = eventSchema.safeParse(JSON.parse(line));
      // An event of a newer runner is skipped, a broken one is not worth an answer.
      if (!event.success) continue;
      yield event.data;
      if (event.data.type === 'done' || event.data.type === 'error') {
        ended = true;
        break;
      }
    }
    if (!ended) yield { type: 'error', code: 'provider_error', message: 'The answer broke off.' };
  }

  async fetchPage(url: string, signal: AbortSignal): Promise<FetchedPage | { error: string; refused: boolean }> {
    const response = await this.call('/fetch', { method: 'POST', body: JSON.stringify({ url }), signal });
    const body = (await response.json().catch(() => ({}))) as FetchedPage & { detail?: unknown };
    if (response.ok) return body;
    const refused = body.detail === 'url_refused';
    return { error: refused ? 'This address may not be opened.' : 'The page could not be loaded.', refused };
  }

  async forget(conversation: string): Promise<void> {
    await this.call(`/sessions/${conversation}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
  }
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let rest = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream() as never) as unknown as AsyncIterable<string>) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop()!;
    for (const line of parts) if (line.trim()) yield line;
  }
  if (rest.trim()) yield rest;
}
