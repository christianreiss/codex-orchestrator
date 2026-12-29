import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { RouteContext } from '../index.js';
import { ApiError } from '../../http/errors.js';
import { createGatewayLifecycle } from '../../http/gateway-lifecycle.js';
import { installKeyRefusals } from '../../http/gateway-refusals.js';
import {
  catchAllHandler,
  installGatewayBodyCapture,
  installRawBodyPassthrough,
  makeCatchAllKeyHook,
  makeGatewayDispatch,
  refusalOf,
} from '../../http/gateway-dispatch.js';
import { canStreamLive, runChatTurn, type ChatTurnRequest } from '../../services/gateway-emulated/chat-turn.js';
import { streamLive } from '../../http/stream/live.js';
import type { RunnerLive } from '../../services/adapters/runner-stream.js';
import { assertImagesSupported, assertNoProviderState, cutText, fallbackControls } from '../../services/gateway-emulated/controls.js';
import { turnEffort } from '../../services/gateway-emulated/effort.js';
import { chatSearchPolicy } from '../../services/gateway-emulated/openai-web-search.js';
import { chatFormat, responsesFormat } from '../../services/gateway-emulated/structured-output.js';
import { OpenAiKeyService } from '../../services/openai-keys.js';
import { makeOpenAiKeyResolver } from '../../services/openai-key-resolver.js';
import { makeOpenAiKillSwitch, type KillSwitch } from '../../services/openai-kill-switch.js';
import {
  RunnerOpenAiAdapter,
  makeRunnerConfig,
  normalizeChatMessages,
  normalizeResponsesInput,
  responseFromChatCompletion,
  type ChatCompletionResult,
  type OpenAiGenerationParams,
  type ResponsesResult,
} from '../../services/adapters/runner-openai.js';
import {
  chatCompletionStreamEvents,
  chatLiveWriter,
  pipeOpenAiStream,
  responsesStreamEvents,
  streamOpenAiWithKeepalive,
} from '../../services/stream/openai-sse.js';
import {
  chatToolAnswer,
  chatTools,
  responsesToolAnswer,
  responsesTools,
  rewriteChatToolHistory,
  rewriteResponsesToolInput,
} from '../../services/gateway-tools/openai.js';
import { capabilitiesFor } from '../../services/transport-capabilities.js';
import { API_SURFACES, type ApiSurfaceId } from '../../services/api-surfaces.js';
import {
  assertBackendRequestControls,
  assertRequestBackendEnabled,
  resolveRequestBackend,
  defaultGatewayWiring,
  openAiModelObject,
  resolveGenerationModel,
  type GatewayBackend,
  type GatewayWiring,
} from '../../services/gateway-backends.js';
import type { Engine } from '../../util/engine.js';

/**
 * Optional test seam — supplying any of these overrides skips the default
 * production wiring for that piece. Used by integration tests to inject
 * stubbed services without touching MySQL or a runner.
 */
export interface OpenAiCompatOverrides {
  /** Which OpenAI-wire surface this mounts: `/v1` (default), `/grok/v1` or `/kimi/v1`. */
  surface?: Extract<ApiSurfaceId, 'openai' | 'grok' | 'kimi'>;
  /** Shared backends + routing; built per registration when absent. */
  gateway?: GatewayWiring;
  // The overrides below replace pieces of the surface's identity backend only.
  authSnapshot?: () => Promise<unknown | null>;
  onExecSuccess?: (snapshot: unknown) => void;
  models?: {
    resolveRequestedModel(value: unknown): Promise<string>;
    modelsResponse(): Promise<unknown>;
  };
  keys?: OpenAiKeyService;
  killSwitch?: KillSwitch;
  adapter?: RunnerOpenAiAdapter | null;
}

/**
 * Register an OpenAI-wire route group (`/v1/*`, or `/grok/v1/*` when mounted
 * under the `/grok` prefix). The envelope plugin already shapes errors via the
 * URL prefix; this module mounts handlers, applies the surface's auth +
 * kill-switch preHandlers, and hands each request to whichever backend engine
 * the surface is routed to right now (see `api-surfaces.ts`).
 *
 * The routes live in their own encapsulated scope so the gateway body capture
 * (`installGatewayBodyCapture`) never reaches the admin API's parsers.
 */
export async function registerOpenAiCompatRoutes(
  parent: FastifyInstance,
  ctx: RouteContext,
  overrides: OpenAiCompatOverrides = {},
): Promise<void> {
  await parent.register(async (app) => {
    installGatewayBodyCapture(app);
    installKeyRefusals(app, ctx.db);
    await mountOpenAiCompatRoutes(app, ctx, overrides);
  });
}

async function mountOpenAiCompatRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
  overrides: OpenAiCompatOverrides,
): Promise<void> {
  const runGeneration = createGatewayLifecycle(app);
  const surface = API_SURFACES[overrides.surface ?? 'openai'];
  const gateway = overrides.gateway ?? defaultGatewayWiring(ctx, app.log);
  const keys = overrides.keys ?? new OpenAiKeyService({ db: ctx.db });
  const killSwitch = overrides.killSwitch ?? makeOpenAiKillSwitch(ctx.db, surface.disabledFlag, surface.id === 'grok' ? 'Grok' : surface.id === 'kimi' ? 'Kimi Code' : 'OpenAI', surface.id === 'kimi');
  const keyResolver = makeOpenAiKeyResolver({ keys, engine: surface.keyEngine });
  const killSwitchHook = makeKillSwitchPreHandler(killSwitch);
  // Source switch: `upstream` forwards to the provider here and the handler
  // never runs; `emulated` checks the backend engine and runs the handler.
  // Embeddings and the catch-alls never fall back (`backendHook`); the
  // generation and model routes may (their hooks are built below).
  const dispatch = {
    surface: surface.id,
    gateway,
    run: runGeneration,
    backendEnabled: (req: FastifyRequest) => assertRequestBackendEnabled(ctx.db, req, gateway.routing, surface.id),
  };
  const backendHook = makeGatewayDispatch(dispatch);

  const identity = surface.identityBackend;
  const adapters = new Map<Engine, RunnerOpenAiAdapter | null>();
  const adapterFor = (backend: GatewayBackend): RunnerOpenAiAdapter | null => {
    if (backend.engine === identity && overrides.adapter !== undefined) return overrides.adapter;
    if (!adapters.has(backend.engine)) {
      const runnerConfig = makeRunnerConfig(ctx.env, backend.engine);
      if (runnerConfig) {
        // Successful gateway execs prove the canonical credential live; the
        // backend's traffic verifier touches its verification stamp so
        // background probes stay idle while real traffic flows.
        const own = backend.engine === identity;
        runnerConfig.authSnapshot = (own ? overrides.authSnapshot : undefined) ?? backend.authSnapshot;
        runnerConfig.onExecSuccess = (own ? overrides.onExecSuccess : undefined) ?? backend.onExecSuccess;
        // Gives back the per-request account lease; a no-op for snapshots the backend did not serve.
        if (backend.releaseAuth) runnerConfig.releaseAuthSnapshot = (snapshot) => backend.releaseAuth!(snapshot);
      }
      adapters.set(backend.engine, runnerConfig ? new RunnerOpenAiAdapter(runnerConfig) : null);
    }
    return adapters.get(backend.engine) ?? null;
  };
  const backendNow = async (req: FastifyRequest): Promise<GatewayBackend> =>
    gateway.backends.get(await resolveRequestBackend(req, gateway.routing, surface.id));
  // A request that fell back from the provider API key source carries the
  // provider's model ids: resolve them leniently (see resolveGenerationModel).
  const resolveRequested = (backend: GatewayBackend, value: unknown, req: FastifyRequest): Promise<string> =>
    backend.engine === identity && overrides.models
      ? overrides.models.resolveRequestedModel(value)
      : resolveGenerationModel(backend, identity, value, { lenient: req.gatewayFallback != null });
  // Tools are not a CLI control: the gateway tool protocol runs them on every
  // backend. A fallen-back request drops `top_k` like the other sampling
  // controls (`fallbackControls`) instead of failing on it.
  const validateBackendControls = (backend: GatewayBackend, payload: Record<string, unknown>, fallback: boolean) =>
    assertBackendRequestControls(backend.engine, { stream: payload.stream, top_k: fallback ? undefined : payload.top_k });
  const lookupModel = (backend: GatewayBackend, id: string): Promise<string> =>
    backend.engine === identity && overrides.models ? overrides.models.resolveRequestedModel(id) : backend.models.resolve(id);

  /**
   * Emulated readiness of a fallback-capable route: the checks its handler
   * would fail deterministically, run before the provider is asked, so a
   * request the emulated backend would refuse keeps the provider's answer.
   */
  const emulatedRefusal = (
    check: (req: FastifyRequest, backend: GatewayBackend) => Promise<unknown> | unknown,
    options: { adapter: boolean },
  ) => (req: FastifyRequest): Promise<string | null> =>
    refusalOf(async () => {
      await assertRequestBackendEnabled(ctx.db, req, gateway.routing, surface.id);
      const backend = await backendNow(req);
      if (options.adapter) ensureAdapter(adapterFor(backend));
      await check(req, backend);
    });
  const generationDispatch = (kind: 'chat' | 'responses' | 'completions') =>
    makeGatewayDispatch(dispatch, {
      fallbackRefusal: emulatedRefusal(async (req, backend) => {
        const payload = parseBody(req.body);
        validateBackendControls(backend, payload, true);
        if (kind === 'chat') {
          chatRequest(payload, backend.engine);
          assertImagesSupported(backend.engine, payload.messages);
        }
        if (kind === 'responses') {
          responsesRequest(payload, backend.engine);
          assertImagesSupported(backend.engine, payload.input);
        }
        // The handler resolves with `lenient` once the request has fallen back.
        await (backend.engine === identity && overrides.models
          ? overrides.models.resolveRequestedModel(payload.model)
          : resolveGenerationModel(backend, identity, payload.model, { lenient: true }));
      }, { adapter: true }),
    });
  const chatHook = generationDispatch('chat');
  const responsesHook = generationDispatch('responses');
  const completionsHook = generationDispatch('completions');
  const modelsHook = makeGatewayDispatch(dispatch, { fallbackRefusal: emulatedRefusal(() => undefined, { adapter: false }) });
  const modelHook = makeGatewayDispatch(dispatch, {
    fallbackRefusal: emulatedRefusal((req, backend) => {
      const { model } = req.params as { model?: string };
      const id = typeof model === 'string' ? model.trim() : '';
      if (id === '') throw new Error('no model id');
      return lookupModel(backend, id);
    }, { adapter: false }),
  });

  // OPTIONS: short-circuit at preHandler; CORS plugin sets the headers.
  app.options('/v1/*', async (_req, reply) => {
    reply.envelopeRaw = true;
    return reply.code(204).send();
  });

  app.post('/v1/chat/completions', {
    preHandler: [killSwitchHook, keyResolver, chatHook],
    handler: async (req, reply) => runGeneration(reply, async (signal) => {
      const backend = await backendNow(req);
      const adapter = adapterFor(backend);
      ensureAdapter(adapter);
      const payload = parseBody(req.body);
      validateBackendControls(backend, payload, req.gatewayFallback != null);
      const { tools, webSearch, format } = chatRequest(payload, backend.engine);
      const messages = normalizeChatMessages(tools ? rewriteChatToolHistory(payload.messages, tools.protocol) : payload.messages);
      if (messages === null) {
        throw new ApiError('Missing required parameter: messages', {
          status: 400,
          code: 'invalid_request_error',
          type: 'invalid_request_error',
          param: 'messages',
        });
      }
      const model = await resolveRequested(backend, payload.model, req);
      const { params, stops } = turnControls(req, reply, backend.engine, payload, ['max_completion_tokens', 'max_tokens']);
      Object.assign(params, turnEffort(reply, backend.engine, model, payload, 'chat'));
      const turn = async (live?: RunnerLive, stop?: AbortSignal): Promise<ChatCompletionResult> => {
        const { completion, calls } = await runChatTurn(adapter, {
          messages, model, params, stops, protocol: tools?.protocol ?? null, webSearch, format, onRetry: retryLog(req.log),
          signal: stop ? AbortSignal.any([signal, stop]) : signal, ...(live ? { live } : {}),
        });
        if (!tools) return completion;
        return chatToolAnswer(completion, { text: completion.choices[0]?.message.content ?? '', calls }, tools.legacy, completion.usage);
      };

      if (payload.stream === true && canStreamLive(backend.engine, { tools, webSearch, format, stops })) {
        await streamLive(turn, () => chatLiveWriter(reply, model, { includeUsage: wantsUsageChunk(payload) }));
        return reply;
      }
      if (payload.stream === true) {
        // Headers and keepalives go out while the backend works: a CLI turn
        // can outlast a client's idle timeout.
        await streamOpenAiWithKeepalive(reply, async () =>
          chatCompletionStreamEvents((await turn()) as unknown as Record<string, unknown>, {
            includeUsage: wantsUsageChunk(payload),
          }));
        return reply;
      }
      return turn();
    }),
  });

  app.post('/v1/responses', {
    preHandler: [killSwitchHook, keyResolver, responsesHook],
    handler: async (req, reply) => runGeneration(reply, async (signal) => {
      const backend = await backendNow(req);
      const adapter = adapterFor(backend);
      ensureAdapter(adapter);
      const payload = parseBody(req.body);
      validateBackendControls(backend, payload, req.gatewayFallback != null);
      const { protocol, webSearch, format } = responsesRequest(payload, backend.engine);
      const messages = normalizeResponsesInput(protocol ? rewriteResponsesToolInput(payload.input, protocol) : payload.input, payload.instructions);
      if (messages === null) {
        throw new ApiError('Missing required parameter: input', {
          status: 400,
          code: 'invalid_request_error',
          type: 'invalid_request_error',
          param: 'input',
        });
      }
      const model = await resolveRequested(backend, payload.model, req);
      const { params, stops } = turnControls(req, reply, backend.engine, payload, ['max_output_tokens']);
      Object.assign(params, turnEffort(reply, backend.engine, model, payload, 'responses'));
      const turn = async (): Promise<ResponsesResult> => {
        const { completion, calls, searches } = await runChatTurn(adapter, {
          messages, model, params, stops, protocol, webSearch, format, signal, onRetry: retryLog(req.log),
        });
        const response: ResponsesResult = responseFromChatCompletion(completion, capabilitiesFor('runner-cli', backend.engine).reportsStopReason);
        const base = format ? { ...response, text: { format: (payload.text as { format: unknown }).format } } : response;
        return protocol || webSearch ? responsesToolAnswer(base, payload, protocol, calls, searches) : base;
      };
      if (payload.stream === true) {
        await streamOpenAiWithKeepalive(
          reply, async () => responsesStreamEvents((await turn()) as unknown as Record<string, unknown>), undefined, undefined, 'responses',
        );
        return reply;
      }
      return turn();
    }),
  });

  app.post('/v1/completions', {
    preHandler: [killSwitchHook, keyResolver, completionsHook],
    handler: async (req, reply) => runGeneration(reply, async (signal) => {
      const backend = await backendNow(req);
      const adapter = adapterFor(backend);
      ensureAdapter(adapter);
      const payload = parseBody(req.body);
      validateBackendControls(backend, payload, req.gatewayFallback != null);
      const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
      if (!prompt.trim()) {
        throw new ApiError('Missing required parameter: prompt', {
          status: 400,
          code: 'invalid_request_error',
          type: 'invalid_request_error',
          param: 'prompt',
        });
      }
      const model = await resolveRequested(backend, payload.model, req);
      const { params, stops } = turnControls(req, reply, backend.engine, payload, ['max_tokens']);
      const answer = await adapter.completions(prompt, model, params, signal);
      const result = stops.length === 0
        ? answer
        : { ...answer, choices: answer.choices.map((choice) => ({ ...choice, text: cutText(choice.text, stops) })) };

      if (payload.stream === true) {
        await pipeOpenAiStream(reply, asyncIter([{ data: result as unknown }]));
        return reply;
      }
      return result;
    }),
  });

  app.post('/v1/embeddings', {
    preHandler: [killSwitchHook, keyResolver, backendHook],
    handler: async () => {
      // Runner backend has no embeddings support. Return a non-retriable 4xx
      // with an OpenAI-shaped type: a 501 (`not_implemented`) leaked an
      // Anthropic/internal type and, being >=500, triggered the OpenAI SDK's
      // exponential-backoff retry loop against a permanently-unsupported call.
      throw new ApiError('Embeddings are not supported by this backend', {
        status: 400,
        code: 'unsupported_endpoint',
        type: 'invalid_request_error',
      });
    },
  });

  app.get('/v1/models', {
    preHandler: [killSwitchHook, keyResolver, modelsHook],
    handler: async (req) => {
      const backend = await backendNow(req);
      if (backend.engine === identity && overrides.models) return overrides.models.modelsResponse();
      return { object: 'list', data: (await backend.models.catalog()).map(openAiModelObject) };
    },
  });

  // GET /v1/models/{model} — single-model retrieve (OpenAI `models.retrieve()`).
  // Without this route the request fell through to the SPA/404 handler, so every
  // client.models.retrieve(...) 404'd. Unknown ids get the same 404 +
  // model_not_found shape as the chat/completions path.
  app.get('/v1/models/:model', {
    preHandler: [killSwitchHook, keyResolver, modelHook],
    handler: async (req) => {
      const { model } = req.params as { model?: string };
      const id = typeof model === 'string' ? model.trim() : '';
      if (id === '') {
        throw new ApiError('The model does not exist', {
          status: 404,
          code: 'model_not_found',
          type: 'invalid_request_error',
        });
      }
      // Strict lookup in the backend's catalog: legacy aliases upgrade, unknown
      // ids throw the 404 model_not_found shape, and — unlike a generation
      // request — another wire's model id never falls back to the default.
      const backend = await backendNow(req);
      const selected = await lookupModel(backend, id);
      return openAiModelObject(backend.models.info(selected));
    },
  });

  // Every other path: forwarded 1:1 when the request's source is `upstream`
  // (files, audio, images, batches, ...), 404 otherwise. Own scope without body
  // parsers, so multipart and binary uploads stream through untouched.
  const catchAll = [
    killSwitchHook,
    makeCatchAllKeyHook(keyResolver, gateway.routing, surface.id),
    makeGatewayDispatch(dispatch, { catchAll: true }),
  ];
  await app.register(async (app) => {
    installRawBodyPassthrough(app);
    app.route({ method: 'GET', url: '/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'POST', url: '/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'PUT', url: '/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'PATCH', url: '/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'DELETE', url: '/v1/*', preHandler: catchAll, handler: catchAllHandler });
  });
}

function makeKillSwitchPreHandler(kill: KillSwitch): preHandlerHookHandler {
  return async function killSwitchPreHandler(req): Promise<void> {
    if (req.method === 'OPTIONS') return;
    await kill.throwIfDisabled();
  };
}

function ensureAdapter(
  adapter: RunnerOpenAiAdapter | null,
): asserts adapter is RunnerOpenAiAdapter {
  if (!adapter) {
    throw new ApiError(
      'OpenAI API backend is not configured. Ensure the runner is available.',
      { status: 503, code: 'backend_unavailable', type: 'api_error' },
    );
  }
}

function parseBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

/**
 * Extract generation params, reading the correct output-cap parameter for the
 * endpoint. `capKeys` is a priority-ordered list of the request fields that
 * carry the output token cap: chat completions use `max_completion_tokens`
 * (with the deprecated `max_tokens` as fallback), the Responses API uses
 * `max_output_tokens`, and legacy completions use `max_tokens`. The first
 * present numeric key wins and is mapped onto the runner cap. Previously only
 * `max_tokens` was read, so a modern SDK client's cap was silently dropped.
 *
 * `temperature`/`top_p` are range-validated against the upstream bounds
 * ([0,2] and [0,1]); an out-of-range value 400s the way upstream does. Valid
 * values (including 0 and fractions) are untouched.
 */
function extractParams(
  payload: Record<string, unknown>,
  opts: { capKeys: readonly string[] },
): OpenAiGenerationParams {
  const out: OpenAiGenerationParams = {};

  for (const key of opts.capKeys) {
    const v = payload[key];
    if (typeof v === 'number') {
      if (!Number.isInteger(v) || v < 1) {
        throw new ApiError(`${key} must be a positive integer`, {
          status: 400,
          code: 'invalid_request_error',
          type: 'invalid_request_error',
          param: key,
        });
      }
      out.max_tokens = v;
      break;
    }
  }

  if (typeof payload.temperature === 'number') {
    if (payload.temperature < 0 || payload.temperature > 2) {
      throw new ApiError('temperature must be between 0 and 2', {
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        param: 'temperature',
      });
    }
    out.temperature = payload.temperature;
  }
  if (typeof payload.top_p === 'number') {
    if (payload.top_p < 0 || payload.top_p > 1) {
      throw new ApiError('top_p must be between 0 and 1', {
        status: 400,
        code: 'invalid_request_error',
        type: 'invalid_request_error',
        param: 'top_p',
      });
    }
    out.top_p = payload.top_p;
  }
  if (typeof payload.stop === 'string') out.stop = payload.stop;
  else if (Array.isArray(payload.stop)) out.stop = payload.stop.filter((s) => typeof s === 'string') as string[];
  if (typeof payload.system === 'string') out.system = payload.system;
  return out;
}

/** True when the client asked for a usage chunk via `stream_options.include_usage`. */
function wantsUsageChunk(payload: Record<string, unknown>): boolean {
  const so = payload.stream_options;
  return !!so && typeof so === 'object' && (so as Record<string, unknown>).include_usage === true;
}

/** What a Chat Completions body asks the backend for beside the conversation; throws what it cannot give. */
function chatRequest(payload: Record<string, unknown>, engine: Engine) {
  return { tools: chatTools(payload), webSearch: chatSearchPolicy(payload, engine), format: chatFormat(payload) };
}

/** The same for a Responses body. */
function responsesRequest(payload: Record<string, unknown>, engine: Engine) {
  assertNoProviderState(payload);
  return { ...responsesTools(payload, engine), format: responsesFormat(payload) };
}

/** The generation controls of a turn; after a fallback without the ones the backend lacks. */
function turnControls(req: FastifyRequest, reply: FastifyReply, engine: Engine, payload: Record<string, unknown>, capKeys: readonly string[]) {
  const params = extractParams(payload, { capKeys });
  return fallbackControls(req, reply, engine, typeof payload.top_k === 'number' && req.gatewayFallback ? { ...params, top_k: payload.top_k } : params);
}

const retryLog = (log: FastifyBaseLogger): ChatTurnRequest['onRetry'] => (problem, kind) => log.warn({ problem }, `gateway ${kind}: corrected retry`);

async function* asyncIter<T>(items: Iterable<T>): AsyncIterable<T> {
  for (const item of items) yield item;
}
