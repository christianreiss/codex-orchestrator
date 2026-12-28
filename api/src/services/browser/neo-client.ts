/**
 * The wire to one BrowserOS Neo (docs/browser.md): its MCP tool `run` and the
 * host API `/v1` (upstream contract: `neo-sdk-api/openapi.yaml`).
 *
 * Nothing here logs or quotes a request body: a script and a fill may hold what
 * somebody typed. Errors carry Neo's code and a fixed sentence.
 */
import { Agent, request, type Dispatcher } from 'undici';
import WebSocket from 'ws';
import { ApiError, ConflictError, NotFoundError } from '../../http/errors.js';
import { browserUnavailable, type BrowserTarget } from './config.js';

const RUN_META = 'com.browseros.neo/run';
const HOST_TIMEOUT_MS = 15_000;
/** Neo's own screen size (`NEO_SCREEN`), so a takeover changes nothing but the tab in front. */
const SCREEN = { width: 1600, height: 1000 };
/** Neo refuses a larger `/mcp` request (measured 2026-12-28: 413 above 4,194,304 bytes). */
export const MAX_RUN_REQUEST_BYTES = 4 * 1024 * 1024;

export interface NeoError {
  code: string;
  message: string;
  owner?: string;
  delivery?: string;
  retryable?: boolean;
}
export interface NeoReply {
  neoRunId: string | null;
  status: 'ok' | 'error';
  effects: string | null;
  /** Neo's own text of the result, with its hints. */
  text: string[];
  value: unknown;
  error: NeoError | null;
}
export interface NeoRunInput {
  code: string;
  timeoutMs: number;
  requestId: string;
  taskId: string;
  hostData: Record<string, unknown>;
}
export interface NeoTab {
  tabId: number;
  url: string;
  title: string;
  taskId?: string;
  taskIds?: string[];
  owner?: string;
}
export interface NeoRunRecord {
  id: string;
  status: string;
  downloads?: Array<{ index: number; suggestedFilename: string; size?: number; state: string; failure?: string }>;
}
export interface NeoTakeover {
  id: string;
  tabId: number;
  state: string;
  releaseReason?: string;
  expiresAt: number;
}
export interface NeoFillField {
  ref: string;
  value: string;
  keys?: boolean;
  expect: { origin: string };
}
export interface NeoFillResult {
  outcome: string;
  delivery: string;
  at?: number;
  typed?: number[];
  error?: NeoError;
}

/** The connection never opened, so nothing ran. */
export class NeoNotSentError extends Error {}

const NOT_SENT = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']);

function errorCode(error: unknown): string {
  for (let e = error as { code?: unknown; cause?: unknown; errors?: unknown[] } | undefined; e; e = (e.cause ?? e.errors?.[0]) as typeof e)
    if (typeof e.code === 'string') return e.code;
  return '';
}

/** Why the browser could not be reached, in a word the console can translate. */
export function unreachableReason(error: unknown): string {
  const code = errorCode(error);
  if (code === 'ENOENT') return 'not_running';
  if (code.includes('CERT') || code.includes('VERIFY') || code.startsWith('ERR_TLS')) return 'certificate';
  return 'unreachable';
}

/** The JSON-RPC answer of a streamable-HTTP reply: plain JSON, or the last `data:` event of a stream. */
export function parseRpcBody(contentType: string, body: string): Record<string, unknown> | null {
  const candidates = contentType.includes('text/event-stream')
    ? body.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')).filter(Boolean).reverse()
    : [body];
  for (const text of candidates) {
    try {
      const json: unknown = JSON.parse(text);
      if (json && typeof json === 'object' && ('result' in json || 'error' in json)) return json as Record<string, unknown>;
    } catch {
      // A keep-alive or a cut event: try the one before it.
    }
  }
  return null;
}

function neoError(raw: unknown): NeoError | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  return {
    code: typeof e.code === 'string' ? e.code : 'unknown',
    message: typeof e.message === 'string' ? e.message : '',
    ...(typeof e.owner === 'string' ? { owner: e.owner } : {}),
    ...(typeof e.delivery === 'string' ? { delivery: e.delivery } : {}),
    ...(typeof e.retryable === 'boolean' ? { retryable: e.retryable } : {}),
  };
}

export function readReply(rpc: Record<string, unknown>): NeoReply {
  const failure = rpc['error'] as { message?: unknown } | undefined;
  if (failure) return { neoRunId: null, status: 'error', effects: null, text: [], value: null, error: { code: 'refused', message: String(failure.message ?? 'The browser refused the script') } };
  const result = (rpc['result'] ?? {}) as Record<string, unknown>;
  const meta = ((result['_meta'] ?? {}) as Record<string, unknown>)[RUN_META] as Record<string, unknown> | undefined;
  const structured = (result['structuredContent'] ?? {}) as Record<string, unknown>;
  const content = Array.isArray(result['content']) ? (result['content'] as Array<Record<string, unknown>>) : [];
  const error = neoError(structured['error'] ?? meta?.['error']);
  return {
    neoRunId: typeof meta?.['id'] === 'string' ? (meta['id'] as string) : null,
    status: result['isError'] === true || error ? 'error' : 'ok',
    effects: typeof meta?.['effects'] === 'string' ? (meta['effects'] as string) : null,
    text: content.filter((c) => c['type'] === 'text').map((c) => String(c['text'] ?? '')),
    value: structured['value'],
    error,
  };
}

export class NeoClient {
  private readonly host: Agent;
  private readonly mcp: Agent;

  constructor(readonly target: BrowserTarget) {
    const tls = target.ca ? { ca: target.ca } : {};
    this.host = new Agent({ connect: target.socketPath ? { socketPath: target.socketPath } : { timeout: 5_000, ...tls } });
    this.mcp = new Agent({ connect: { timeout: 5_000, ...tls } });
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.host.destroy(), this.mcp.destroy()]);
  }

  /** Run a script to its end. Throws `NeoNotSentError` only when nothing can have run. */
  async run(input: NeoRunInput): Promise<NeoReply> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'run',
        arguments: { code: input.code, timeout: input.timeoutMs },
        _meta: { [RUN_META]: { requestId: input.requestId, taskId: input.taskId, hostData: input.hostData } },
      },
    });
    if (Buffer.byteLength(body) > MAX_RUN_REQUEST_BYTES)
      throw new ApiError('The script and its files are too large for the browser (4 MiB in one call)', { status: 413, code: 'browser_script_too_large', type: 'invalid_request_error' });
    // Neo keeps the stream alive while the script runs; the slack covers its own shutdown of a run.
    const limit = input.timeoutMs + 30_000;
    let response: Dispatcher.ResponseData;
    try {
      response = await request(`${this.target.mcpBase}/mcp`, {
        method: 'POST',
        dispatcher: this.mcp,
        headersTimeout: limit,
        bodyTimeout: limit,
        signal: AbortSignal.timeout(limit),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...this.target.mcpHeaders },
        body,
      });
    } catch (error) {
      if (NOT_SENT.has(errorCode(error))) throw new NeoNotSentError(unreachableReason(error));
      throw error;
    }
    const text = await response.body.text();
    if (response.statusCode === 401 || response.statusCode === 403) throw new NeoNotSentError('token');
    if (response.statusCode === 413)
      throw new ApiError('The script and its files are too large for the browser (4 MiB in one call)', { status: 413, code: 'browser_script_too_large', type: 'invalid_request_error' });
    // Only a 404 proves that nothing ran: a proxy may answer 502 or 503 after it passed the script on.
    if (response.statusCode === 404) throw new NeoNotSentError('unreachable');
    const rpc = parseRpcBody(String(response.headers['content-type'] ?? ''), text);
    if (!rpc) throw new Error(`The browser answered ${response.statusCode} without a result`);
    return readReply(rpc);
  }

  private async hostRequest(method: Dispatcher.HttpMethod, path: string, body?: unknown, timeoutMs = HOST_TIMEOUT_MS): Promise<Dispatcher.ResponseData> {
    let response: Dispatcher.ResponseData;
    try {
      response = await request(`${this.target.hostBase}${path}`, {
        method,
        dispatcher: this.host,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${this.target.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw browserUnavailable('The browser cannot be reached', unreachableReason(error));
    }
    if (response.statusCode < 400) return response;
    const raw = await response.body.text().catch(() => '');
    if (response.statusCode === 401) throw browserUnavailable('The browser refused the token', 'token');
    let detail: { code?: unknown; message?: unknown } = {};
    try {
      const json = JSON.parse(raw) as { error?: typeof detail } & typeof detail;
      detail = json.error ?? json;
    } catch {
      // Not Neo's error shape: a proxy in between answered.
    }
    const code = typeof detail.code === 'string' ? detail.code : 'browser_error';
    const message = typeof detail.message === 'string' ? detail.message : `The browser answered ${response.statusCode}`;
    // A 404 without Neo's own code means the address serves no host API.
    if (response.statusCode === 404) throw typeof detail.code === 'string' ? new NotFoundError(message, code) : browserUnavailable('This address does not serve the browser host API (/v1)', 'host_api_missing');
    if (response.statusCode === 409) throw new ConflictError(message, code);
    if (response.statusCode >= 500) throw browserUnavailable(message, code);
    throw new ApiError(message, { status: 422, code, type: 'invalid_request_error' });
  }

  private async json<T>(method: Dispatcher.HttpMethod, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const response = await this.hostRequest(method, path, body, timeoutMs);
    return (await response.body.json()) as T;
  }

  /**
   * Proves address, certificate and token in one read, and that this Neo keeps
   * no record of what agents type and see. The bundled one starts that way
   * (`browser/settings.json`); one an operator runs elsewhere records both for
   * a week by default, so Iris turns that off before the first script.
   */
  async settings(): Promise<void> {
    const { settings } = await this.json<{ settings?: { tabs?: { scope?: string }; trace?: { values?: string; screenshots?: string } } }>('GET', '/v1/settings', undefined, 5_000);
    if (settings?.trace?.values === 'off' && settings.trace.screenshots === 'off' && settings.tabs?.scope === 'task') return;
    await this.json('PATCH', '/v1/settings', { tabs: { scope: 'task' }, trace: { values: 'off', screenshots: 'off' } }, 5_000);
  }
  async tabs(): Promise<NeoTab[]> {
    return (await this.json<{ items?: NeoTab[] }>('GET', '/v1/tabs')).items ?? [];
  }
  async runByRequest(requestId: string): Promise<NeoRunRecord | null> {
    const page = await this.json<{ items?: NeoRunRecord[] }>('GET', `/v1/runs?requestId=${encodeURIComponent(requestId)}`);
    return page.items?.[0] ?? null;
  }
  async runRecord(neoRunId: string): Promise<NeoRunRecord> {
    return this.json('GET', `/v1/runs/${encodeURIComponent(neoRunId)}`);
  }
  async download(neoRunId: string, index: number): Promise<Dispatcher.ResponseData> {
    return this.hostRequest('GET', `/v1/runs/${encodeURIComponent(neoRunId)}/downloads/${index}`, undefined, 10 * 60_000);
  }
  async blob(neoRunId: string, blobId: string): Promise<Buffer> {
    const response = await this.hostRequest('GET', `/v1/runs/${encodeURIComponent(neoRunId)}/blobs/${encodeURIComponent(blobId)}`, undefined, 60_000);
    return Buffer.from(await response.body.arrayBuffer());
  }
  async fill(tabId: number, body: { requestId: string; taskId: string; fields: NeoFillField[] }): Promise<NeoFillResult> {
    return this.json('POST', `/v1/tabs/${tabId}/fill`, body, 25_000);
  }
  /** With a viewer size Neo brings the tab to the front; without one the operator may look at another tab than the locked one. */
  async startTakeover(tabId: number): Promise<NeoTakeover> {
    return this.json('POST', '/v1/takeovers', { tabId, viewer: SCREEN });
  }
  async releaseTakeover(id: string): Promise<NeoTakeover> {
    return this.json('POST', `/v1/takeovers/${encodeURIComponent(id)}/release`, { reason: 'done' });
  }

  /** Neo's screen as RFB over WebSocket. The token travels in the header only. */
  openDisplay(query: { mode: 'view' | 'control'; followTask?: string; release?: string }): WebSocket {
    const params = new URLSearchParams({ mode: query.mode });
    if (query.followTask) params.set('followTask', query.followTask);
    if (query.release) params.set('release', query.release);
    const path = `/v1/display?${params}`;
    const address = this.target.socketPath ? `ws+unix:${this.target.socketPath}:${path}` : `${this.target.hostBase.replace(/^http/, 'ws')}${path}`;
    return new WebSocket(address, 'binary', {
      headers: { authorization: `Bearer ${this.target.token}` },
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      maxPayload: 64 * 1024 * 1024,
      ...(this.target.ca ? { ca: this.target.ca } : {}),
    });
  }
}
