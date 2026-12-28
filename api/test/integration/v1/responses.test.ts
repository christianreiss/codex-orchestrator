import { describe, it, expect, beforeAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerOpenAiCompatRoutes } from '../../../src/routes/v1/index.js';
import type { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import type { OpenaiApiKey } from '../../../src/db/schema.js';
import type {
  RunnerOpenAiAdapter,
  ChatCompletionResult,
  ResponsesResult,
} from '../../../src/services/adapters/runner-openai.js';
import { responseFromChatCompletion } from '../../../src/services/adapters/runner-openai.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { sha256Hex } from '../../../src/security/hash.js';

async function buildApp(): Promise<{ app: FastifyInstance; key: string }> {
  const app = Fastify({ logger: false });
  const key = 'sk-cdx-' + 'c'.repeat(64);
  const record: OpenaiApiKey = {
    id: 3,
    name: 'responses-test',
    keyPrefix: key.slice(0, 16) + '...',
    keyHash: sha256Hex(key),
    adminUserId: null,
    isActive: 1,
    useCount: 0,
    lastUsedAt: null,
    expiresAt: null,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
    engine: 'codex',
    backendEngine: null,
    source: null,
    fallback: null,
    providerKeyId: null,
    lastRefusal: null,
  };

  const adapter = {
    chatCompletions: async (
      _msgs: unknown,
      model: string,
    ): Promise<ChatCompletionResult> => ({
      id: 'chatcmpl-resp',
      object: 'chat.completion',
      created: 1700000000,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'answer' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    responses: async (msgs: unknown, model: string): Promise<ResponsesResult> => {
      const completion = await (adapter as RunnerOpenAiAdapter).chatCompletions(
        msgs as never,
        model,
      );
      return responseFromChatCompletion(completion);
    },
  } as unknown as RunnerOpenAiAdapter;

  app.decorateRequest('clientIp', '127.0.0.1');
  app.addHook('onRequest', async (req) => {
    (req as { clientIp: string }).clientIp = '127.0.0.1';
  });

  await app.register(cookie);
  await app.register(requestIdPlugin);
  await app.register(envelopePlugin);

  await registerOpenAiCompatRoutes(
    app,
    { db: memoryOwner().db, env: {} as never, keyring: {} as never },
    {
      keys: {
        findActiveByBearer: async (token: string) => (token === key ? record : null),
        touch: async () => {},
      } as unknown as OpenAiKeyService,
      killSwitch: {
        isDisabled: async () => false,
        throwIfDisabled: async () => {},
      },
      adapter,
    },
  );
  await app.ready();
  return { app, key };
}

describe('/v1/responses', () => {
  let app: FastifyInstance;
  let key: string;

  beforeAll(async () => {
    const h = await buildApp();
    app = h.app;
    key = h.key;
  });

  it('returns a response object on string input', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: `Bearer ${key}` },
      payload: { input: 'what is 2+2?' },
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.object).toBe('response');
    expect(body.status).toBe('completed');
    expect(body.output[0].content[0].text).toBe('answer');
  });

  it('carries the response fields openai-python reads without AttributeError', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: `Bearer ${key}` },
      payload: { input: 'what is 2+2?' },
    });
    const body = JSON.parse(r.payload);
    // Required-without-default fields on the typed Response object.
    expect(body.tools).toEqual([]);
    expect(body.tool_choice).toBe('auto');
    expect(body.text).toEqual({ format: { type: 'text' } });
    expect(body.usage.input_tokens_details).toBeNull();
    // Nullable-default fields.
    expect(body.error).toBeNull();
    expect(body.incomplete_details).toBeNull();
    expect(body.metadata).toEqual({});
  });

  it('rejects an empty input', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: `Bearer ${key}` },
      payload: {},
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toMatchObject({
      error: { param: 'input', type: 'invalid_request_error' },
    });
  });

  it('refuses tools without an equivalent, provider state and a forced call without tools', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ tools: [{ type: 'web_search', filters: { blocked_domains: ['a.test'] } }] }, 'unsupported_tool_option'],
      [{ tools: [{ type: 'web_search' }], tool_choice: { type: 'web_search' } }, 'unsupported_tool_option'],
      [{ previous_response_id: 'resp_1' }, 'unsupported_parameter'],
      [{ conversation: 'conv_1' }, 'unsupported_parameter'],
      [{ prompt: { id: 'pmpt_1' } }, 'unsupported_parameter'],
      [{ input: [{ type: 'item_reference', id: 'msg_1' }, { role: 'user', content: 'x' }] }, 'unsupported_parameter'],
      [{ text: { format: { type: 'json_schema' } } }, 'invalid_request'],
      [{ tools: [{ type: 'file_search', vector_store_ids: ['vs'] }] }, 'tools_not_supported'],
      [{ tool_choice: 'required' }, 'invalid_request'],
    ];
    for (const [extra, code] of cases) {
      const r = await app.inject({
        method: 'POST',
        url: '/v1/responses',
        headers: { authorization: `Bearer ${key}` },
        payload: { input: 'Look it up.', ...extra },
      });
      expect(r.statusCode, JSON.stringify(extra)).toBe(400);
      expect(JSON.parse(r.payload).error.code, JSON.stringify(extra)).toBe(code);
    }
  });

  it('streams the finished response as events without [DONE]', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { authorization: `Bearer ${key}` },
      payload: { input: 'hi', stream: true },
    });
    expect(r.statusCode, r.payload).toBe(200);
    expect(r.headers['content-type']).toContain('text/event-stream');
    const events = r.payload.trim().split('\n\n').map((frame) => {
      const [event, data] = frame.split('\n') as [string, string];
      const parsed = JSON.parse(data.slice('data: '.length)) as { type: string; sequence_number: number; response?: { status: string; output: unknown[] } };
      expect(event).toBe(`event: ${parsed.type}`);
      return parsed;
    });
    expect(events.map((event) => event.sequence_number)).toEqual(events.map((_, i) => i));
    expect(events.map((event) => event.type)).toEqual([
      'response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added', 'response.output_text.delta',
      'response.output_text.done', 'response.content_part.done', 'response.output_item.done', 'response.completed',
    ]);
    expect(events[0]!.response).toMatchObject({ status: 'in_progress', output: [] });
    expect(events[4]).toMatchObject({ delta: 'answer', output_index: 0, content_index: 0 });
    expect(events.at(-1)!.response).toMatchObject({ status: 'completed', output: [{ content: [{ text: 'answer' }] }] });
  });
});
