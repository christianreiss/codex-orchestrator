import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerAnthropicCompatRoutes } from '../../../src/routes/anthropic-v1/index.js';
import { ApiError } from '../../../src/http/errors.js';
import type {
  ClaudeMessage,
  ClaudeMessageResponse,
  RunnerClaudeAdapter,
} from '../../../src/services/adapters/runner-claude.js';
import type {
  ClaudeApiKeyContext,
  ClaudeKeyResolver,
} from '../../../src/services/claude-key-resolver.js';
import { extractAnthropicApiKey } from '../../../src/services/claude-key-resolver.js';
import type { KillSwitch } from '../../../src/services/openai-kill-switch.js';
import type { ClaudeModelsService } from '../../../src/services/claude-models.js';
import { CLAUDE_MODEL_LINES, CLAUDE_SUPPORTED_MODELS } from '../../../src/services/claude-models.js';
import { createRunnerClaudeAdapter } from '../../../src/services/adapters/runner-claude.js';
import { runnerWebSearchFixture } from '../../helpers/web-search-fixtures.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

/**
 * Integration tests for /anthropic/v1/*. The Phase 2.8 routes are registered
 * with injected service stubs so the suite stays DB-less.
 */

const VALID_KEY = 'sk-ant-' + 'a'.repeat(64);
const DISABLED_KEY = 'sk-ant-' + 'd'.repeat(64);
const AV = { 'anthropic-version': '2023-06-01' };

function stubKeyResolver(): ClaudeKeyResolver {
  const known: Record<string, ClaudeApiKeyContext | 'disabled'> = {
    [VALID_KEY]: {
      id: 1,
      name: 'test',
      keyPrefix: VALID_KEY.slice(0, 16) + '...',
      adminUserId: null,
    },
    [DISABLED_KEY]: 'disabled',
  };

  async function resolve(req: import('fastify').FastifyRequest): Promise<ClaudeApiKeyContext> {
    const raw = extractAnthropicApiKey(
      req.headers as Record<string, string | string[] | undefined>,
    );
    if (!raw) {
      throw new ApiError(
        'Missing API key. Include it in the Authorization header or x-api-key header.',
        { status: 401, code: 'invalid_api_key', type: 'authentication_error' },
      );
    }
    const found = known[raw];
    if (!found) {
      throw new ApiError('Invalid API key.', {
        status: 401,
        code: 'invalid_api_key',
        type: 'authentication_error',
      });
    }
    if (found === 'disabled') {
      throw new ApiError('API key is disabled.', {
        status: 401,
        code: 'invalid_api_key',
        type: 'authentication_error',
      });
    }
    return found;
  }

  return {
    preHandler: async (req) => {
      req.claudeApiKey = await resolve(req);
    },
  };
}

function stubKillSwitch(disabled = false): KillSwitch {
  return {
    isDisabled: async () => disabled,
    throwIfDisabled: async () => {
      if (disabled) {
        throw new ApiError('Claude API disabled by administrator', {
          status: 503,
          code: 'api_disabled',
          type: 'api_error',
        });
      }
    },
  };
}

function stubModels(): ClaudeModelsService {
  return {
    supportedModels: () => CLAUDE_SUPPORTED_MODELS,
    catalog: async () =>
      CLAUDE_SUPPORTED_MODELS.map((id) => ({ id, enabled: true, ownedBy: 'anthropic' as const })),
    disabledSet: async () => new Set(),
    setEnabled: async () => undefined,
    resolveRequestedModel: async (value: unknown) => {
      const v = typeof value === 'string' && value.trim() !== '' ? value.trim().toLowerCase() : '';
      if (!v) return 'claude-sonnet-4-6';
      if ((CLAUDE_SUPPORTED_MODELS as readonly string[]).includes(v)) {
        return v as (typeof CLAUDE_SUPPORTED_MODELS)[number];
      }
      throw new ApiError(`Unsupported model "${v}".`, {
        status: 404,
        code: 'model_not_found',
        type: 'not_found_error',
        param: 'model',
      });
    },
    modelsResponse: async () => ({
      data: CLAUDE_SUPPORTED_MODELS.map(stubModelObject),
      has_more: false,
      first_id: CLAUDE_SUPPORTED_MODELS[0]!,
      last_id: CLAUDE_SUPPORTED_MODELS[CLAUDE_SUPPORTED_MODELS.length - 1]!,
      object: 'list' as const,
    }),
    modelResponse: async (value: unknown) => {
      const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (!(CLAUDE_SUPPORTED_MODELS as readonly string[]).includes(v)) {
        throw new ApiError('Model not found', {
          status: 404,
          code: 'model_not_found',
          type: 'not_found_error',
          param: 'model_id',
        });
      }
      return stubModelObject(v as (typeof CLAUDE_SUPPORTED_MODELS)[number]);
    },
  };
}

function stubModelObject(id: (typeof CLAUDE_SUPPORTED_MODELS)[number]) {
  return {
    type: 'model' as const,
    id,
    display_name: id,
    created_at: '2023-11-14T22:13:20.000Z',
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    line: CLAUDE_MODEL_LINES[id],
    object: 'model' as const,
    created: 1700000000,
    owned_by: 'anthropic' as const,
  };
}

function stubAdapter(
  override?: Partial<ClaudeMessageResponse>,
): RunnerClaudeAdapter & {
  lastCall?: { messages: ClaudeMessage[]; model: string; params: unknown };
} {
  const spy: RunnerClaudeAdapter & {
    lastCall?: { messages: ClaudeMessage[]; model: string; params: unknown };
  } = {
    async messages(messages, model, params) {
      spy.lastCall = { messages, model, params };
      return {
        id: 'msg_test123',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello back.' }],
        model,
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 2,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
        ...override,
      };
    },
  };
  return spy;
}

async function buildApp(opts: {
  adapter?: RunnerClaudeAdapter | null;
  apiDisabled?: boolean;
} = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(requestIdPlugin);
  await app.register(envelopePlugin);

  app.decorateRequest('clientIp', '');
  app.addHook('onRequest', async (req) => {
    req.clientIp = '127.0.0.1';
  });
  await registerAnthropicCompatRoutes(
    app,
    {
      db: memoryOwner().db,
      env: {} as never,
      keyring: {} as never,
    },
    {
      adapter: opts.adapter ?? stubAdapter(),
      keyResolver: stubKeyResolver(),
      killSwitch: stubKillSwitch(opts.apiDisabled ?? false),
      models: stubModels(),
    },
  );

  return app;
}

describe('POST /anthropic/v1/messages', () => {
  let app: FastifyInstance;
  let adapter: ReturnType<typeof stubAdapter>;

  beforeAll(async () => {
    adapter = stubAdapter();
    app = await buildApp({ adapter });
  });

  afterAll(async () => {
    await app.close();
  });

  it('401s when no API key is supplied (Anthropic envelope)', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', ...AV },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(401);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'authentication_error', code: 'invalid_api_key' },
    });
  });

  it('401s for a disabled key', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${DISABLED_KEY}`,
        ...AV,
      },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(401);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'authentication_error' },
    });
  });

  it('400s with the Anthropic envelope when messages is missing', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {},
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'missing_messages' },
    });
  });

  it('400s with the Anthropic envelope when max_tokens is missing', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'missing_max_tokens' },
    });
  });

  it('400s when anthropic-version header is missing or unsupported', async () => {
    const app2 = await buildApp();
    for (const headers of [
      { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}` },
      {
        'content-type': 'application/json',
        authorization: `Bearer ${VALID_KEY}`,
        'anthropic-version': 'not-a-real-version',
      },
    ]) {
      const r = await app2.inject({
        method: 'POST',
        url: '/anthropic/v1/messages',
        headers,
        payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.payload)).toMatchObject({
        type: 'error',
        error: { type: 'invalid_request_error', code: 'invalid_anthropic_version' },
      });
    }
    await app2.close();
  });

  it('merges consecutive same-role messages into a single turn (upstream behavior)', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'user', content: 'hi again' },
        ],
      },
    });
    // Upstream combines consecutive user turns rather than 400-ing.
    expect(r.statusCode).toBe(200);
    expect(adapter.lastCall?.messages).toEqual([
      { role: 'user', content: 'hi\n\nhi again' },
    ]);
  });

  it('drops the reasoning of earlier assistant turns, so a conversation can move here from the Anthropic API', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        thinking: { type: 'adaptive' },
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'secret reasoning', signature: 'sig-from-the-api' },
              { type: 'redacted_thinking', data: 'opaque' },
              { type: 'text', text: 'Hello.' },
            ],
          },
          { role: 'user', content: 'and now?' },
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'only reasoning', signature: 'sig' }] },
          { role: 'user', content: 'still there?' },
        ],
      },
    });
    expect(r.statusCode, r.payload).toBe(200);
    expect(adapter.lastCall?.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello.' },
      { role: 'user', content: 'and now?\n\nstill there?' },
    ]);
    // In a user turn it is still not a valid block.
    const user = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: [{ type: 'thinking', thinking: 'x', signature: 's' }] }] },
    });
    expect(JSON.parse(user.payload)).toMatchObject({ error: { code: 'unsupported_content_block' } });
  });

  it('400s on an unsupported content block (document/PDF) instead of dropping it', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'summarize this' },
              {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
              },
            ],
          },
        ],
      },
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'unsupported_content_block' },
    });
  });

  it('400s instead of leaking a runner 502 when role:system empties the conversation', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { max_tokens: 64, messages: [{ role: 'system', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'empty_messages' },
    });
  });

  it('400s on a server tool the emulated path cannot run', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'bash_20250124', name: 'bash' }],
      },
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'tools_not_supported' },
    });
  });

  it('returns a non-stream Claude message response', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
        model: 'claude-sonnet-4-6',
      },
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body).toMatchObject({
      id: 'msg_test123',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello back.' }],
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
    });
  });

  it('sets the Anthropic request-id header', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['request-id']).toMatch(/^req_[0-9a-f]{32}$/);
  });

  it('also accepts the raw x-api-key header form', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', 'x-api-key': VALID_KEY, ...AV },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(200);
  });

  it('hoists role:system messages into the system param before sending to the adapter', async () => {
    await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: 'hi' },
        ],
      },
    });
    expect(adapter.lastCall?.params).toMatchObject({ system: 'be brief' });
    expect(adapter.lastCall?.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('keeps mid-conversation role:system messages in place when a top-level system is set', async () => {
    // Anthropic SDK `SystemMessageParam`: upstream accepts this shape, so the
    // emulated surface must not 400 it (`invalid_message_role` broke Tower).
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        system: [{ type: 'text', text: 'base rules', cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'system', content: 'context update' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'next' },
        ],
      },
    });
    expect(r.statusCode).toBe(200);
    expect(adapter.lastCall?.params).toMatchObject({ system: 'base rules' });
    expect(adapter.lastCall?.messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'context update' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next' },
    ]);
  });

  it('streams Anthropic SSE events when stream:true', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], stream: true },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/event-stream/);
    const body = r.payload;
    expect(body).toContain('event: message_start');
    expect(body).toContain('event: content_block_start');
    expect(body).toContain('event: content_block_delta');
    expect(body).toContain('event: content_block_stop');
    expect(body).toContain('event: message_delta');
    expect(body).toContain('event: message_stop');
    expect(body).toContain('"text":"Hello back."');
  });
});

describe('POST /anthropic/v1/messages/count_tokens', () => {
  it('returns a best-effort input_tokens estimate', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages/count_tokens',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi there' }] },
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(typeof body.input_tokens).toBe('number');
    expect(body.input_tokens).toBeGreaterThan(0);
    await app.close();
  });

  it('does not require max_tokens', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages/count_tokens',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(200);
    await app.close();
  });

  it('400s when messages is missing', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages/count_tokens',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {},
    });
    expect(r.statusCode).toBe(400);
    await app.close();
  });
});

describe('GET /anthropic/v1/models', () => {
  it('returns the model catalog in the Anthropic Models API shape', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'GET',
      url: '/anthropic/v1/models',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.has_more).toBe(false);
    expect(body.first_id).toBe(body.data[0].id);
    expect(body.last_id).toBe(body.data[body.data.length - 1].id);
    for (const m of body.data) {
      expect(m.type).toBe('model');
      expect(typeof m.id).toBe('string');
      expect(typeof m.display_name).toBe('string');
      expect(Number.isNaN(Date.parse(m.created_at))).toBe(false);
      // Legacy OpenAI-compat aliases are still served.
      expect(m.owned_by).toBe('anthropic');
      expect(m.object).toBe('model');
    }
    expect(body.object).toBe('list');
    await app.close();
  });

  it('retrieves a single model by id', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'GET',
      url: '/anthropic/v1/models/claude-opus-5',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({ type: 'model', id: 'claude-opus-5' });
    await app.close();
  });

  it('404s with not_found_error for an unknown model id', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'GET',
      url: '/anthropic/v1/models/gpt-4o',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
    });
    expect(r.statusCode).toBe(404);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'not_found_error', code: 'model_not_found' },
    });
    await app.close();
  });
});

describe('POST /anthropic/v1/messages parameter conformance', () => {
  it('accepts `system` as an array of text blocks and flattens it', async () => {
    const adapter = stubAdapter();
    const app = await buildApp({ adapter });
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
        system: [
          { type: 'text', text: 'You are terse.', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'Answer in English.' },
        ],
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(r.statusCode).toBe(200);
    expect((adapter.lastCall?.params as { system?: string }).system).toBe(
      'You are terse.\n\nAnswer in English.',
    );
    await app.close();
  });

  it('still accepts `system` as a plain string', async () => {
    const adapter = stubAdapter();
    const app = await buildApp({ adapter });
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {
        max_tokens: 64,
        system: '  You are terse.  ',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(r.statusCode).toBe(200);
    expect((adapter.lastCall?.params as { system?: string }).system).toBe('You are terse.');
    await app.close();
  });

  it('400s on a present-but-invalid max_tokens', async () => {
    const app = await buildApp();
    for (const bad of [0, -1, 1.5, '100']) {
      const r = await app.inject({
        method: 'POST',
        url: '/anthropic/v1/messages',
        headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
        payload: { max_tokens: bad, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.payload)).toMatchObject({
        type: 'error',
        error: { type: 'invalid_request_error', code: 'invalid_max_tokens' },
      });
    }
    await app.close();
  });

  it('404s with not_found_error for an unsupported model', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { max_tokens: 64, model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(404);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'not_found_error', code: 'model_not_found' },
    });
    await app.close();
  });
});

describe('POST /anthropic/v1/embeddings', () => {
  it('returns 501 with the documented Anthropic envelope', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/embeddings',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { input: 'hi', model: 'claude-sonnet-4-6' },
    });
    expect(r.statusCode).toBe(501);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'embeddings_unsupported' },
    });
    await app.close();
  });
});

describe('OPTIONS /anthropic/v1/*', () => {
  it('returns 204 with no body', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'OPTIONS',
      url: '/anthropic/v1/messages',
    });
    expect(r.statusCode).toBe(204);
    await app.close();
  });
});

describe('POST /anthropic/v1/complete (+ /completions alias)', () => {
  it('builds a single-user-message call and shapes a Text-Completions body', async () => {
    const adapter = stubAdapter();
    const app = await buildApp({ adapter });
    const r = await app.inject({
      method: 'POST',
      // The official SDKs post to the singular /complete.
      url: '/anthropic/v1/complete',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { prompt: 'tell me a joke', model: 'claude-sonnet-4-6' },
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body).toMatchObject({
      type: 'completion',
      completion: 'Hello back.',
      model: 'claude-sonnet-4-6',
      // Text Completions uses its own stop_reason enum, not the Messages
      // value `end_turn`; ids carry the `compl_` prefix.
      stop_reason: 'stop_sequence',
    });
    expect(body.id).toMatch(/^compl_/);
    expect(adapter.lastCall?.messages).toEqual([{ role: 'user', content: 'tell me a joke' }]);
    await app.close();
  });

  it('serves the same handler at the legacy /completions alias', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/completions',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { prompt: 'tell me a joke', model: 'claude-sonnet-4-6' },
    });
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.payload)).toMatchObject({ type: 'completion' });
    await app.close();
  });

  it('400s with missing_prompt envelope when no prompt', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/completions',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: {},
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'missing_prompt' },
    });
    await app.close();
  });
});

describe('POST /anthropic/v1/responses', () => {
  it('returns an OpenAI-style responses body', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/responses',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { input: 'hi', model: 'claude-sonnet-4-6' },
    });
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body.object).toBe('response');
    expect(body.status).toBe('completed');
    expect(body.model).toBe('claude-sonnet-4-6');
    expect(typeof body.id).toBe('string');
    await app.close();
  });

  it('streams the finished response as events', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/responses',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { input: 'hi', stream: true },
    });
    expect(r.statusCode, r.payload).toBe(200);
    expect(r.payload).toMatch(/^event: response\.created\n/);
    expect(r.payload).toContain('event: response.output_text.delta\n');
    expect(r.payload).toContain('event: response.completed\n');
    expect(r.payload).not.toContain('[DONE]');
    await app.close();
  });
});

describe('anthropic-version 2026-10-21', () => {
  // https://platform.claude.com/docs/en/api/versioning (fetched 2026-10-28):
  // 2026-10-21 removes temperature/top_p/top_k and rejects an assistant
  // `document` block and user `text` blocks with non-empty `citations`, on the
  // Messages API and token counting. @anthropic-ai/sdk >= 1.0.0 sends it.
  const AV2 = { 'anthropic-version': '2026-10-21' };
  const auth = { authorization: `Bearer ${VALID_KEY}` };

  function expectRemoved(r: { statusCode: number; payload: string }, messageIncludes: string) {
    expect(r.statusCode).toBe(400);
    const body = JSON.parse(r.payload);
    expect(body).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'unsupported_in_api_version' },
    });
    expect(body.error.message).toContain(messageIncludes);
    expect(body.error.message).toContain('2026-10-21');
  }

  it('accepts the header on /messages, /messages/count_tokens, /models and /models/{id}', async () => {
    const adapter = stubAdapter();
    const app = await buildApp({ adapter });
    const msg = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: { ...auth, ...AV2 },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(msg.statusCode, msg.payload).toBe(200);
    expect(JSON.parse(msg.payload)).toMatchObject({ type: 'message' });
    const count = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages/count_tokens', headers: { ...auth, ...AV2 },
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(count.statusCode, count.payload).toBe(200);
    const list = await app.inject({ method: 'GET', url: '/anthropic/v1/models', headers: { ...auth, ...AV2 } });
    expect(list.statusCode, list.payload).toBe(200);
    const one = await app.inject({ method: 'GET', url: '/anthropic/v1/models/claude-opus-5', headers: { ...auth, ...AV2 } });
    expect(one.statusCode, one.payload).toBe(200);
    await app.close();
  });

  it('lists 2026-10-21 among the supported versions when the header is unknown', async () => {
    const app = await buildApp();
    const r = await app.inject({
      method: 'GET', url: '/anthropic/v1/models', headers: { ...auth, 'anthropic-version': '2099-01-01' },
    });
    expect(r.statusCode).toBe(400);
    const body = JSON.parse(r.payload);
    expect(body).toMatchObject({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_anthropic_version' } });
    expect(body.error.message).toContain('2026-10-21');
    await app.close();
  });

  for (const param of ['temperature', 'top_p', 'top_k'] as const) {
    it(`rejects ${param} on /messages and /messages/count_tokens, even at its default value`, async () => {
      const adapter = stubAdapter();
      adapter.lastCall = undefined;
      const app = await buildApp({ adapter });
      for (const value of [1, 0.5, null]) {
        for (const url of ['/anthropic/v1/messages', '/anthropic/v1/messages/count_tokens']) {
          const r = await app.inject({
            method: 'POST', url, headers: { ...auth, ...AV2 },
            payload: { max_tokens: 64, [param]: value, messages: [{ role: 'user', content: 'hi' }] },
          });
          expectRemoved(r, param);
        }
      }
      expect(adapter.lastCall).toBeUndefined();
      await app.close();
    });
  }

  it('rejects a document block placed directly in an assistant message', async () => {
    const app = await buildApp();
    for (const url of ['/anthropic/v1/messages', '/anthropic/v1/messages/count_tokens']) {
      const r = await app.inject({
        method: 'POST', url, headers: { ...auth, ...AV2 },
        payload: {
          max_tokens: 64,
          messages: [
            { role: 'user', content: 'hi' },
            {
              role: 'assistant',
              content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x' } }],
            },
            { role: 'user', content: 'and?' },
          ],
        },
      });
      expectRemoved(r, 'messages.1.content.0');
      expect(JSON.parse(r.payload).error.message).toContain('document');
    }
    await app.close();
  });

  it('rejects user text blocks with non-empty citations, directly or inside a search_result', async () => {
    const app = await buildApp();
    const citation = { type: 'char_location', cited_text: 'x', document_index: 0, start_char_index: 0, end_char_index: 1 };
    const cases = [
      { content: [{ type: 'text', text: 'quoted', citations: [citation] }], path: 'messages.0.content.0' },
      {
        content: [{
          type: 'search_result', source: 'https://example.test', title: 't',
          content: [{ type: 'text', text: 'quoted', citations: [citation] }],
        }],
        path: 'messages.0.content.0.content.0',
      },
    ];
    for (const { content, path } of cases) {
      for (const url of ['/anthropic/v1/messages', '/anthropic/v1/messages/count_tokens']) {
        const r = await app.inject({
          method: 'POST', url, headers: { ...auth, ...AV2 },
          payload: { max_tokens: 64, messages: [{ role: 'user', content }] },
        });
        expectRemoved(r, path);
        expect(JSON.parse(r.payload).error.message).toContain('citations');
      }
    }
    await app.close();
  });

  it('still accepts assistant citations and an empty user citations array', async () => {
    const adapter = stubAdapter();
    const app = await buildApp({ adapter });
    const citation = { type: 'char_location', cited_text: 'x', document_index: 0, start_char_index: 0, end_char_index: 1 };
    const r = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: { ...auth, ...AV2 },
      payload: {
        max_tokens: 64,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'question', citations: [] }] },
          { role: 'assistant', content: [{ type: 'text', text: 'answer', citations: [citation] }] },
          { role: 'user', content: 'follow-up' },
        ],
      },
    });
    expect(r.statusCode, r.payload).toBe(200);
    expect(adapter.lastCall?.messages).toHaveLength(3);
    await app.close();
  });

  it('leaves 2023-06-01 unchanged: sampling parameters still reach the backend', async () => {
    const adapter = stubAdapter();
    const app = await buildApp({ adapter });
    const r = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: { ...auth, ...AV },
      payload: {
        max_tokens: 64, temperature: 0.2, top_p: 0.9, top_k: 5,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', citations: [{ type: 'char_location' }] }] }],
      },
    });
    expect(r.statusCode, r.payload).toBe(200);
    expect(adapter.lastCall?.params).toMatchObject({ temperature: 0.2, top_p: 0.9, top_k: 5 });
    const doc = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: { ...auth, ...AV },
      payload: {
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'x' } }] },
        ],
      },
    });
    // The pre-existing backend limitation, not the version rule.
    expect(JSON.parse(doc.payload)).toMatchObject({ error: { code: 'unsupported_content_block' } });
    await app.close();
  });

  it('does not apply the Messages-API removals to the legacy /complete and /responses shims', async () => {
    const adapter = stubAdapter();
    const app = await buildApp({ adapter });
    const complete = await app.inject({
      method: 'POST', url: '/anthropic/v1/complete', headers: { ...auth, ...AV2 },
      payload: { prompt: 'hi', temperature: 0.2 },
    });
    expect(complete.statusCode, complete.payload).toBe(200);
    const responses = await app.inject({
      method: 'POST', url: '/anthropic/v1/responses', headers: { ...auth, ...AV2 },
      payload: { input: 'hi', temperature: 0.2 },
    });
    expect(responses.statusCode, responses.payload).toBe(200);
    await app.close();
  });
});

describe('kill switch', () => {
  it('returns 503 with api_error envelope when claude_api_disabled is set', async () => {
    const app = await buildApp({ apiDisabled: true });
    const r = await app.inject({
      method: 'POST',
      url: '/anthropic/v1/messages',
      headers: { authorization: `Bearer ${VALID_KEY}`, ...AV },
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.payload)).toMatchObject({
      type: 'error',
      error: { type: 'api_error', code: 'api_disabled' },
    });
    await app.close();
  });
});

describe('web_search server tool on the emulated path', () => {
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${VALID_KEY}`, ...AV };
  const env = { AUTH_RUNNER_URL: 'http://runner/verify', AUTH_RUNNER_SHARED_SECRET: 's', AUTH_RUNNER_EXEC_TIMEOUT: 60 } as never;
  const question = [{ role: 'user', content: 'What is the latest stable Python release?' }];

  async function runnerApp(answer: Record<string, unknown> = runnerWebSearchFixture('max-uses')) {
    const dispatched: Array<Record<string, unknown>> = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      dispatched.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(answer));
    }) as typeof fetch;
    const adapter = createRunnerClaudeAdapter({ env, fetcher, getAuthSnapshot: async () => ({ claudeAiOauth: { accessToken: 't' } }) });
    return { app: await buildApp({ adapter }), dispatched };
  }

  it('answers with server_tool_use and web_search_tool_result blocks from the recorded CLI run', async () => {
    const { app, dispatched } = await runnerApp();
    const r = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: auth,
      payload: {
        model: 'claude-opus-5-5', max_tokens: 1024, messages: question,
        tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 1, allowed_domains: ['python.org', 'nodejs.org'] }],
      },
    });
    expect(r.statusCode, r.payload).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body).toMatchObject({ type: 'message', role: 'assistant', stop_reason: 'end_turn', usage: { server_tool_use: { web_search_requests: 1 } } });
    expect(body.content.map((b: { type: string }) => b.type)).toEqual(['server_tool_use', 'web_search_tool_result', 'server_tool_use', 'web_search_tool_result', 'text']);
    expect(body.content[1].tool_use_id).toBe(body.content[0].id);
    expect(body.content[3].content).toEqual({ type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' });
    expect(dispatched[0]).toMatchObject({ engine: 'claude', model: 'claude-opus-5-5', web_search: { max_uses: 1, allowed_domains: ['python.org', 'nodejs.org'] } });
    await app.close();
  });

  it('streams the same blocks as server-sent events', async () => {
    const { app } = await runnerApp(runnerWebSearchFixture('blocked-domains'));
    const r = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: auth,
      payload: { max_tokens: 1024, messages: question, stream: true, tools: [{ type: 'web_search_20250305', name: 'web_search', blocked_domains: ['python.org'] }] },
    });
    expect(r.statusCode, r.payload).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/event-stream/);
    const events = r.payload.trim().split('\n\n').map((chunk) => JSON.parse(chunk.split('\n')[1]!.slice('data: '.length)));
    const starts = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type);
    expect(starts).toEqual(['server_tool_use', 'web_search_tool_result', 'text', 'server_tool_use', 'web_search_tool_result', 'text']);
    expect(events.find((e) => e.type === 'content_block_delta' && e.delta.type === 'input_json_delta').delta.partial_json).toMatch(/^\{"query":/);
    expect(events.find((e) => e.type === 'message_delta').usage.server_tool_use).toEqual({ web_search_requests: 2 });
    await app.close();
  });

  it('continues a conversation that carries earlier search blocks', async () => {
    const { app, dispatched } = await runnerApp();
    const r = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: auth,
      payload: {
        max_tokens: 1024,
        tools: [{ type: 'web_search_20260209', name: 'web_search' }],
        messages: [
          ...question,
          { role: 'assistant', content: [
            { type: 'server_tool_use', id: 'srvtoolu_01x', name: 'web_search', input: { query: 'python release' } },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_01x', content: [{ type: 'web_search_result', url: 'https://www.python.org/downloads/', title: 'Downloads', encrypted_content: 'Eq', page_age: null }] },
            { type: 'text', text: 'Python 3.15.2.' },
          ] },
          { role: 'user', content: 'And Node.js?' },
        ],
      },
    });
    expect(r.statusCode, r.payload).toBe(200);
    expect(dispatched[0]!.prompt).toContain('[web_search query: "python release"]');
    expect(dispatched[0]!.prompt).toContain('- Downloads <https://www.python.org/downloads/>');
    await app.close();
  });

  it('refuses what it cannot honor before the runner is asked', async () => {
    const { app, dispatched } = await runnerApp();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ tools: [{ type: 'web_search_20260209', name: 'web_search' }, { type: 'bash_20250124', name: 'bash' }] }, 'tools_not_supported'],
      [{ tools: [{ type: 'web_search_20260209', name: 'web_search' }, { name: 'get_weather', input_schema: { type: 'object' } }], tool_choice: { type: 'any' } }, 'unsupported_tool_option'],
      [{ tools: [{ type: 'web_search_20260209', name: 'web_search', user_location: { type: 'approximate', city: 'Berlin' } }] }, 'unsupported_tool_option'],
      [{ tools: [{ type: 'web_search_20260209', name: 'web_search', allowed_callers: ['code_execution_20260120'] }] }, 'unsupported_tool_option'],
      [{ tools: [{ type: 'web_search_20260209', name: 'web_search' }], tool_choice: { type: 'any' } }, 'unsupported_tool_option'],
    ];
    for (const [extra, code] of cases) {
      const r = await app.inject({ method: 'POST', url: '/anthropic/v1/messages', headers: auth, payload: { max_tokens: 64, messages: question, ...extra } });
      expect(r.statusCode, r.payload).toBe(400);
      expect(JSON.parse(r.payload)).toMatchObject({ type: 'error', error: { type: 'invalid_request_error', code } });
    }
    expect(dispatched).toHaveLength(0);
    await app.close();
  });

  it('runs a plain turn for tool_choice none and 502s on a runner without the protocol', async () => {
    const plain = await runnerApp({ status: 'ok', output: 'no search', input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    const tools = [{ type: 'web_search_20260209', name: 'web_search' }];
    const none = await plain.app.inject({ method: 'POST', url: '/anthropic/v1/messages', headers: auth, payload: { max_tokens: 64, messages: question, tools, tool_choice: { type: 'none' } } });
    expect(none.statusCode, none.payload).toBe(200);
    expect(JSON.parse(none.payload).content).toEqual([{ type: 'text', text: 'no search' }]);
    expect(plain.dispatched[0]).not.toHaveProperty('web_search');

    const old = await plain.app.inject({ method: 'POST', url: '/anthropic/v1/messages', headers: auth, payload: { max_tokens: 64, messages: question, tools } });
    expect(old.statusCode).toBe(502);
    expect(JSON.parse(old.payload)).toMatchObject({ error: { code: 'runner_bad_response' } });
    await plain.app.close();
  });
});

describe('custom tools on the emulated path (gateway tool protocol)', () => {
  const env = { AUTH_RUNNER_URL: 'http://runner/verify', AUTH_RUNNER_SHARED_SECRET: 's', AUTH_RUNNER_EXEC_TIMEOUT: 60 } as never;
  const headers = {
    'content-type': 'application/json', 'x-api-key': VALID_KEY, ...AV,
    'anthropic-beta': 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
  };
  const TOOLS = [
    { name: 'read_file', description: 'Read a file.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    // A custom tool that shares the server tool's name: only `type` makes a server tool.
    { name: 'web_search', description: 'Search the web.', input_schema: { type: 'object', properties: { query: { type: 'string' } } } },
  ];
  /** A Hermes turn: cache breakpoints everywhere, adaptive thinking, a tool round trip in the history. */
  const hermesTurn = (extra: Record<string, unknown> = {}) => ({
    model: 'claude-opus-5-5',
    max_tokens: 128000,
    system: [
      { type: 'text', text: 'You are Hermes.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Be precise.' },
    ],
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: { effort: 'medium' },
    tools: TOOLS,
    tool_choice: { type: 'auto' },
    messages: [
      { role: 'user', content: 'Read /etc/hostname and tell me what it says.' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I should read the file.', signature: 'sig' },
          { type: 'tool_use', id: 'toolu_01A', name: 'read_file', input: { path: '/etc/hostname' }, cache_control: { type: 'ephemeral' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01A', content: '{"content":"cnt"}', cache_control: { type: 'ephemeral' } }] },
    ],
    ...extra,
  });

  /** A runner that answers dispatch i with `answers[i]` (then the last one again), `{tag}` replaced by this request's call tag. */
  async function toolApp(answers: string[], engine?: 'claude' | 'codex') {
    const dispatched: Array<Record<string, unknown>> = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      dispatched.push(body);
      const nonce = /tool_call_([0-9a-f]{8})/.exec(`${body.system ?? ''}${body.prompt ?? ''}`)?.[1] ?? 'none';
      const output = (answers[Math.min(dispatched.length, answers.length) - 1] ?? '').replaceAll('{tag}', `tool_call_${nonce}`);
      return new Response(JSON.stringify({ status: 'ok', output, input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, stop_reason: 'end_turn' }));
    }) as typeof fetch;
    const adapter = createRunnerClaudeAdapter({ env, fetcher, engine, getAuthSnapshot: async () => ({ claudeAiOauth: { accessToken: 't' } }) });
    return { app: await buildApp({ adapter }), dispatched };
  }
  const post = (app: FastifyInstance, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/anthropic/v1/messages', headers, payload });

  it('answers a Hermes turn with a tool_use block and renders the round trip for the backend', async () => {
    const { app, dispatched } = await toolApp(['Let me look.\n<{tag}>{"name": "web_search", "input": {"query": "cnt hostname"}}</{tag}>']);
    const r = await post(app, hermesTurn());
    expect(r.statusCode, r.payload).toBe(200);
    const body = JSON.parse(r.payload);
    expect(body).toMatchObject({ type: 'message', role: 'assistant', stop_reason: 'tool_use' });
    expect(body.content).toEqual([
      { type: 'text', text: 'Let me look.' },
      { type: 'tool_use', id: expect.stringMatching(/^toolu_[A-Za-z0-9]{24}$/), name: 'web_search', input: { query: 'cnt hostname' } },
    ]);
    const sent = dispatched[0]!;
    expect(sent).toMatchObject({ builtin_tools: false, engine: 'claude' });
    expect(sent).not.toHaveProperty('web_search');
    const nonce = /tool_call_([0-9a-f]{8})/.exec(String(sent.system))![1];
    // The runner stops the CLI where a result the model made up would begin.
    expect((sent.stop_texts as string[])[0]).toBe(`<tool_result_${nonce}`);
    expect((sent.call_tags as string[][])[0]).toEqual([`<tool_call_${nonce}>`, `</tool_call_${nonce}>`]);
    expect(sent.quoted_tags).toEqual([[`<tool_call_${nonce}>`, `</tool_call_${nonce}>`]]);
    expect(sent.end_texts as string[]).toContain('</invoke>');
    expect(String(sent.system)).toContain('You are Hermes.');
    expect(String(sent.system)).toContain('"name": "read_file"');
    expect(String(sent.prompt)).toContain(`<tool_call_${nonce}>{"id":"toolu_01A","name":"read_file","input":{"path":"/etc/hostname"}}</tool_call_${nonce}>`);
    expect(String(sent.prompt)).toContain(`<tool_result_${nonce} id="toolu_01A" name="read_file">{"content":"cnt"}</tool_result_${nonce}>`);
    expect(String(sent.prompt)).not.toContain('I should read the file.');
    await app.close();
  });

  it('streams tool_use with its input as one input_json_delta', async () => {
    const { app } = await toolApp(['<{tag}>{"name": "read_file", "input": {"path": "/etc/hosts"}}</{tag}>']);
    const r = await post(app, hermesTurn({ stream: true }));
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/event-stream');
    const events = r.payload.trim().split('\n\n').map((chunk) => JSON.parse(chunk.split('\n')[1]!.slice('data: '.length)));
    const types = events.map((e) => e.type);
    expect(types).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    const start = events.find((e) => e.type === 'content_block_start');
    expect(start.content_block).toMatchObject({ type: 'tool_use', name: 'read_file', input: {} });
    expect(events.find((e) => e.type === 'content_block_delta').delta).toEqual({ type: 'input_json_delta', partial_json: '{"path":"/etc/hosts"}' });
    expect(events.find((e) => e.type === 'message_delta').delta.stop_reason).toBe('tool_use');
    await app.close();
  });

  it('answers in text when the model calls nothing, and keeps parallel calls in order', async () => {
    const plain = await toolApp(['The hostname is cnt.']);
    const text = await post(plain.app, hermesTurn());
    expect(JSON.parse(text.payload)).toMatchObject({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'The hostname is cnt.' }] });
    await plain.app.close();

    const two = await toolApp(['<{tag}>{"name":"read_file","input":{"path":"/a"}}</{tag}>\n<{tag}>{"name":"read_file","input":{"path":"/b"}}</{tag}>']);
    const both = JSON.parse((await post(two.app, hermesTurn())).payload);
    expect(both.content.map((b: { input: unknown }) => b.input)).toEqual([{ path: '/a' }, { path: '/b' }]);
    const one = JSON.parse((await post(two.app, hermesTurn({ tool_choice: { type: 'auto', disable_parallel_tool_use: true } }))).payload);
    expect(one.content.map((b: { input: unknown }) => b.input)).toEqual([{ path: '/a' }]);
    await two.app.close();
  });

  it('retries once with a correction, and 502s instead of sending a broken call', async () => {
    const fixed = await toolApp(['<{tag}>{"name": "read_file", "input": {"path": </{tag}>', '<{tag}>{"name": "read_file", "input": {"path": "/x"}}</{tag}>']);
    const r = await post(fixed.app, hermesTurn());
    expect(r.statusCode, r.payload).toBe(200);
    expect(JSON.parse(r.payload).content[0]).toMatchObject({ type: 'tool_use', input: { path: '/x' } });
    expect(fixed.dispatched).toHaveLength(2);
    // The correction goes into the instructions; the rejected answer is not shown again,
    // so the model does not read its own unanswered calls as tools that returned nothing.
    expect(String(fixed.dispatched[1]!.system)).toContain('A first attempt at this reply was discarded because a tool call was not valid JSON (Unexpected end of JSON input). None of its tool calls were run');
    expect(String(fixed.dispatched[1]!.system)).toContain('inside a string write a newline as \\n');
    expect(String(fixed.dispatched[1]!.system)).toContain('by their exact names: read_file');
    expect(fixed.dispatched[1]!.prompt).toBe(fixed.dispatched[0]!.prompt);
    expect(JSON.parse(r.payload).usage).toMatchObject({ input_tokens: 20, output_tokens: 10 });
    await fixed.app.close();

    const never = await toolApp(['I will not.', 'Still not.']);
    const forced = await post(never.app, hermesTurn({ tool_choice: { type: 'tool', name: 'read_file' } }));
    expect(forced.statusCode).toBe(502);
    expect(JSON.parse(forced.payload)).toMatchObject({ error: { type: 'api_error', code: 'tool_call_invalid' } });
    expect(never.dispatched).toHaveLength(2);
    await never.app.close();

    const made_up = await toolApp(['<tool_call>{"name":"read_file","input":{}}</tool_call>', '<{tag}>{"name":"nope","input":{}}</{tag}>']);
    const wrong = await post(made_up.app, hermesTurn());
    expect(wrong.statusCode).toBe(502);
    expect(JSON.parse(wrong.payload).error.message).toContain('"nope" is not one of the provided tools');
    expect(String(made_up.dispatched[1]!.system)).toContain('must use exactly the tag');
    await made_up.app.close();
  });

  it('keeps the HTTP status of a streamed request that fails before the stream starts', async () => {
    const never = await toolApp(['no', 'no']);
    const r = await post(never.app, hermesTurn({ stream: true, tool_choice: { type: 'any' } }));
    expect(r.statusCode).toBe(502);
    expect(JSON.parse(r.payload)).toMatchObject({ error: { code: 'tool_call_invalid', message: expect.stringContaining('must call at least one tool') } });
    const sampling = await post(never.app, hermesTurn({ stream: true, temperature: 0.2 }));
    expect(sampling.statusCode).toBe(400);
    await never.app.close();
  });

  it('runs on the Codex backend with the instructions folded into the transcript', async () => {
    const { app, dispatched } = await toolApp(['<{tag}>{"name":"read_file","input":{"path":"/etc/hostname"}}</{tag}>'], 'codex');
    const r = await post(app, hermesTurn());
    expect(r.statusCode, r.payload).toBe(200);
    expect(JSON.parse(r.payload).stop_reason).toBe('tool_use');
    expect(dispatched[0]).toMatchObject({ engine: 'codex' });
    expect(String(dispatched[0]!.prompt)).toContain('# Tools');
    await app.close();
  });

  it('sends a byte-identical system prompt on every turn of a conversation, so the backend cache hits', async () => {
    const { app, dispatched } = await toolApp(['Done.']);
    const first = hermesTurn().messages[0] as Record<string, unknown>;
    // Turn 1: only the opening message, carrying the rolling cache breakpoint.
    await post(app, hermesTurn({ messages: [{ role: 'user', content: [{ type: 'text', text: first.content, cache_control: { type: 'ephemeral' } }] }] }));
    // Turn 2: the breakpoint moved on, and the opening message is a plain string again (what Hermes sends).
    await post(app, hermesTurn({ messages: [{ role: 'user', content: first.content }, ...hermesTurn().messages.slice(1)] }));
    // Another conversation.
    await post(app, hermesTurn({ messages: [{ role: 'user', content: 'Something else entirely.' }] }));
    expect(dispatched).toHaveLength(3);
    expect(dispatched[1]!.system).toBe(dispatched[0]!.system);
    expect(dispatched[2]!.system).not.toBe(dispatched[0]!.system);
    await app.close();
  });

  it('refuses tool requests it cannot honor before the runner is asked', async () => {
    const { app, dispatched } = await toolApp([]);
    const cases: Array<[Record<string, unknown>, string]> = [
      // The client's own `web_search` tool and the server tool of that name.
      [{ tools: [...TOOLS, { type: 'web_search_20260209', name: 'web_search' }] }, 'invalid_request'],
      [{ tools: [{ type: 'computer_20250124', name: 'computer', display_width_px: 1, display_height_px: 1 }] }, 'tools_not_supported'],
      [{ tools: [TOOLS[0], TOOLS[0]] }, 'invalid_request'],
      [{ tools: [{ name: 'bad name', input_schema: { type: 'object' } }] }, 'invalid_request'],
      [{ tools: TOOLS, tool_choice: { type: 'tool', name: 'missing' } }, 'invalid_request'],
    ];
    for (const [extra, code] of cases) {
      const r = await post(app, hermesTurn(extra));
      expect(r.statusCode, JSON.stringify(extra)).toBe(400);
      expect(JSON.parse(r.payload).error.code, JSON.stringify(extra)).toBe(code);
    }
    expect(dispatched).toHaveLength(0);
    await app.close();
  });
});
