/**
 * Anthropic-compatible HTTP API. Every route this
 * module registers:
 *
 *   OPTIONS /anthropic/v1/*                     (CORS preflight)
 *   POST    /anthropic/v1/messages
 *   POST    /anthropic/v1/messages/count_tokens (estimate — no server tokenizer)
 *   POST    /anthropic/v1/complete              (legacy Text Completions)
 *   POST    /anthropic/v1/completions           (deprecated alias of /complete)
 *   GET     /anthropic/v1/models
 *   GET     /anthropic/v1/models/:model_id      (single-model lookup)
 *   POST    /anthropic/v1/responses             (OpenAI Responses shape)
 *   POST    /anthropic/v1/embeddings            (501 — Anthropic has no embeddings API)
 *   GET     /anthropic/v1/*                     (upstream forward, else 404)
 *   POST    /anthropic/v1/*                     (upstream forward, else 404)
 *   PUT     /anthropic/v1/*                     (upstream forward, else 404)
 *   PATCH   /anthropic/v1/*                     (upstream forward, else 404)
 *   DELETE  /anthropic/v1/*                     (upstream forward, else 404)
 *
 * Auth: `claude-key-resolver` preHandler (Bearer / x-api-key / raw).
 * Kill-switch: `makeOpenAiKillSwitch` preHandler (versions flag `claude_api_disabled`).
 * Source: with source `upstream` (surface default or the key's pin) every
 * route forwards 1:1 to Anthropic with a stored provider key instead of the
 * emulated backend; see `gateway-dispatch.ts` and `gateway-upstream/`. With
 * the fallback `emulated`, every route but embeddings and the catch-alls is
 * answered by the emulated backend when the forward sent nothing to
 * Anthropic (see `fallbackDispatch` below).
 *
 * Streaming: a plain Messages turn on a Claude backend streams its text while
 * the CLI writes it (`canStreamLive`); every other stream is synthesised from
 * the completed runner response. The event sequence is documented in
 * `http/stream/anthropic-sse.ts`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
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
import {
  createClaudeKeyResolver,
  type ClaudeKeyResolver,
} from '../../services/claude-key-resolver.js';
import { OpenAiKeyService } from '../../services/openai-keys.js';
import { makeOpenAiKillSwitch, type KillSwitch } from '../../services/openai-kill-switch.js';
import type { ClaudeModelsService } from '../../services/claude-models.js';
import {
  createRunnerClaudeAdapter,
  type RunnerClaudeAdapter,
} from '../../services/adapters/runner-claude.js';
import {
  ANTHROPIC_API_VERSIONS,
  anthropicWireUsage,
  assertMessagesRequestForApiVersion,
  isAnthropicApiVersion,
  estimateTokenCount,
  extractParams,
  extractSystemMessages,
  mergeConsecutiveSameRole,
  normalizeChatMessages,
  normalizeResponsesInput,
  normalizeSystemPrompt,
  responseFromMessage,
  validateMessageSequence,
} from '../../services/anthropic-compat.js';
import { messageLiveWriter, messageStreamEvents, streamWithKeepalive, writeSseResponse } from '../../http/stream/anthropic-sse.js';
import { streamLive } from '../../http/stream/live.js';
import type { RunnerLive } from '../../services/adapters/runner-stream.js';
import { API_SURFACES } from '../../services/api-surfaces.js';
import { ANTHROPIC_DEFAULT_VERSION } from '../../services/gateway-upstream/providers.js';
import {
  anthropicModelObject,
  assertBackendRequestControls,
  assertRequestBackendEnabled,
  resolveRequestBackend,
  defaultGatewayWiring,
  resolveGenerationModel,
  type GatewayBackend,
  type GatewayWiring,
} from '../../services/gateway-backends.js';
import type { Engine } from '../../util/engine.js';
import { assertImagesSupported, assertNoProviderState, cutMessage, cutText, fallbackControls } from '../../services/gateway-emulated/controls.js';
import { canStreamLive } from '../../services/gateway-emulated/chat-turn.js';
import { turnEffort } from '../../services/gateway-emulated/effort.js';
import { messagesFormat, responsesFormat, runStructured } from '../../services/gateway-emulated/structured-output.js';
import { responsesStreamEvents, streamOpenAiWithKeepalive } from '../../services/stream/openai-sse.js';
import { emulatedTools, rewriteToolHistory, sumUsage } from '../../services/gateway-tools/anthropic.js';
import { answerBlocks, messageText, runToolMessages } from '../../services/gateway-tools/anthropic-turn.js';
import { pagesOf, WebFetcher } from '../../services/gateway-tools/web-fetch.js';
import { ChatRunner } from '../../services/chat/runner.js';
import type { ClaudeMessageResponse } from '../../services/adapters/runner-claude.js';

/** The surface's model operations, in the Anthropic Models API shape. */
interface AnthropicModels {
  /** `lenient` once the request fell back from the provider API key source (see resolveGenerationModel). */
  resolveRequestedModel(value: unknown, options?: { lenient?: boolean }): Promise<string>;
  modelsResponse(): Promise<unknown>;
  modelResponse(value: unknown): Promise<unknown>;
}

interface AnthropicRouteDeps {
  keyResolver: ClaudeKeyResolver;
  killSwitch: KillSwitch;
  /** The backend this request runs on right now, with its adapter and models. */
  backend(req: FastifyRequest): Promise<{ backend: GatewayBackend; adapter: RunnerClaudeAdapter | null; models: AnthropicModels }>;
  /** Throws 503 when that backend engine is switched off fleet-wide. */
  backendEnabled(req: FastifyRequest): Promise<void>;
}

export interface RegisterAnthropicCompatOptions {
  /** Test/integration override for the runner adapter. */
  adapter?: RunnerClaudeAdapter | null;
  /** Test/integration override for the auth-snapshot provider. */
  getAuthSnapshot?: () => Promise<unknown | null>;
  /** Test override for the key resolver. */
  keyResolver?: ClaudeKeyResolver;
  /** Test override for the kill switch. */
  killSwitch?: KillSwitch;
  /** Test override for the models service. */
  models?: ClaudeModelsService;
  /** Shared backends + routing; built per registration when absent. */
  gateway?: GatewayWiring;
}

const SURFACE = API_SURFACES.anthropic;

/** The routes live in their own encapsulated scope so the gateway body capture
 * (`installGatewayBodyCapture`) never reaches the admin API's parsers. */
export async function registerAnthropicCompatRoutes(
  parent: FastifyInstance,
  ctx: RouteContext,
  options: RegisterAnthropicCompatOptions = {},
): Promise<void> {
  await parent.register(async (app) => {
    installGatewayBodyCapture(app);
    installKeyRefusals(app, ctx.db);
    await mountAnthropicCompatRoutes(app, ctx, options);
  });
}

async function mountAnthropicCompatRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
  options: RegisterAnthropicCompatOptions,
): Promise<void> {
  const runGeneration = createGatewayLifecycle(app);
  const keyResolver = options.keyResolver ?? createClaudeKeyResolver(new OpenAiKeyService({ db: ctx.db }));
  const killSwitch = options.killSwitch ?? makeOpenAiKillSwitch(ctx.db, 'claude_api_disabled', 'Claude');
  const gateway = options.gateway ?? defaultGatewayWiring(ctx, app.log);
  const identity = SURFACE.identityBackend;
  const adapters = new Map<Engine, RunnerClaudeAdapter | null>();

  const adapterFor = (backend: GatewayBackend): RunnerClaudeAdapter | null => {
    if (backend.engine === identity && options.adapter !== undefined) return options.adapter;
    if (!adapters.has(backend.engine)) {
      // Successful gateway execs prove the canonical credential live; the
      // backend's traffic verifier touches its verification stamp so
      // background probes stay idle while real traffic flows. Test overrides
      // of getAuthSnapshot leave the touch a no-op (their snapshots have no
      // recorded canonical row).
      adapters.set(backend.engine, createRunnerClaudeAdapter({
        env: ctx.env,
        engine: backend.engine,
        getAuthSnapshot: (backend.engine === identity ? options.getAuthSnapshot : undefined) ?? backend.authSnapshot,
        onExecSuccess: backend.onExecSuccess,
        // Gives back the per-request account lease; a no-op for snapshots the backend did not serve.
        ...(backend.releaseAuth ? { releaseAuthSnapshot: (snapshot: unknown) => backend.releaseAuth!(snapshot) } : {}),
      }));
    }
    return adapters.get(backend.engine) ?? null;
  };

  const modelsFor = (backend: GatewayBackend): AnthropicModels => {
    if (backend.engine === identity && options.models) return options.models;
    return {
      resolveRequestedModel: (value, resolveOptions) =>
        resolveGenerationModel(backend, identity, value, resolveOptions).catch(asAnthropicNotFound),
      async modelsResponse() {
        const data = (await backend.models.catalog()).map(anthropicModelObject);
        return {
          data,
          has_more: false,
          first_id: data[0]?.id ?? null,
          last_id: data[data.length - 1]?.id ?? null,
          object: 'list',
        };
      },
      async modelResponse(value) {
        // A lookup has no default and no cross-wire fallback: strict 404.
        if (typeof value !== 'string' || value.trim() === '') {
          throw new ApiError('Model not found', {
            status: 404,
            code: 'model_not_found',
            type: 'not_found_error',
            param: 'model_id',
          });
        }
        return anthropicModelObject(backend.models.info(await backend.models.resolve(value).catch(asAnthropicNotFound)));
      },
    };
  };

  const deps: AnthropicRouteDeps = {
    keyResolver,
    killSwitch,
    async backend(req) {
      const backend = gateway.backends.get(await resolveRequestBackend(req, gateway.routing, SURFACE.id));
      return { backend, adapter: adapterFor(backend), models: modelsFor(backend) };
    },
    backendEnabled: (req) => assertRequestBackendEnabled(ctx.db, req, gateway.routing, SURFACE.id),
  };
  // Source switch after the key check: `upstream` forwards to Anthropic here
  // (the provider validates `anthropic-version` and the body itself) and the
  // handler never runs; `emulated` checks the backend engine and continues.
  const dispatch = { surface: SURFACE.id, gateway, run: runGeneration, backendEnabled: deps.backendEnabled };
  const dispatchHook = makeGatewayDispatch(dispatch);
  const lenient = (req: FastifyRequest) => ({ lenient: req.gatewayFallback != null });
  const loadPage = pagesOf(new ChatRunner(ctx.env));

  /**
   * Fallback-capable routes (everything but embeddings and the catch-alls):
   * the dispatch arms the emulated fallback only when this readiness check
   * passes, i.e. when the route's emulated handler and the hooks after the
   * dispatch (`anthropic-version`, its body rules) would take this request.
   * Otherwise the provider's answer stays the answer.
   */
  const fallbackDispatch = (
    check: (req: FastifyRequest, route: Awaited<ReturnType<AnthropicRouteDeps['backend']>>) => Promise<unknown> | unknown,
    options: { adapter: boolean; messagesRules?: boolean },
  ) =>
    makeGatewayDispatch(dispatch, {
      fallbackRefusal: (req) => refusalOf(async () => {
        // The forward adds a missing version header; so does the fallback.
        const version = headerVersion(req) ?? ANTHROPIC_DEFAULT_VERSION;
        if (!isAnthropicApiVersion(version)) {
          throw new ApiError('The anthropic-version header is not supported.', { status: 400, code: 'invalid_request', type: 'invalid_request_error' });
        }
        const payload = (req.body ?? {}) as Record<string, unknown>;
        if (options.messagesRules) assertMessagesRequestForApiVersion(version, payload);
        await deps.backendEnabled(req);
        const route = await deps.backend(req);
        if (options.adapter) ensureAdapter(route.adapter);
        await check(req, route);
      }),
    });
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const messagesHook = fallbackDispatch(async (req, { backend, models }) => {
    const payload = body(req);
    // The handler's own rule (custom tools and web_fetch on every backend, the
    // web_search server tool on Claude); anything else keeps the provider's answer.
    emulatedTools(payload, backend.engine, { lenient: true });
    messagesFormat(payload);
    assertImagesSupported(backend.engine, payload.messages);
    assertBackendRequestControls(backend.engine, { stream: payload.stream });
    await models.resolveRequestedModel(payload.model, { lenient: true });
  }, { adapter: true, messagesRules: true });
  const countTokensHook = fallbackDispatch(
    (req, { models }) => models.resolveRequestedModel(body(req).model, { lenient: true }),
    { adapter: false, messagesRules: true },
  );
  const completeHook = fallbackDispatch(async (req, { backend, models }) => {
    const payload = body(req);
    assertBackendRequestControls(backend.engine, { stream: payload.stream });
    await models.resolveRequestedModel(payload.model, { lenient: true });
  }, { adapter: true });
  const responsesHook = fallbackDispatch(async (req, { backend, models }) => {
    const payload = body(req);
    assertNoProviderState(payload);
    responsesFormat(payload);
    assertBackendRequestControls(backend.engine, { stream: payload.stream });
    await models.resolveRequestedModel(payload.model, { lenient: true });
  }, { adapter: true });
  const modelsHook = fallbackDispatch(() => undefined, { adapter: false });
  const modelHook = fallbackDispatch((req, { models }) => {
    const { model_id: modelId } = req.params as { model_id?: string };
    return models.modelResponse(modelId ?? '');
  }, { adapter: false });

  // OPTIONS preflight — CORS plugin handles headers; we just need a 204.
  app.route({
    method: 'OPTIONS',
    url: '/anthropic/v1/*',
    handler: async (_req, reply) => {
      reply.envelopeRaw = true;
      return reply.status(204).send();
    },
  });

  // POST /anthropic/v1/messages — primary Anthropic surface.
  app.route({
    method: 'POST',
    url: '/anthropic/v1/messages',
    preHandler: [
      requestIdHook(),
      killSwitchHook(deps),
      keyResolver.preHandler,
      messagesHook,
      versionHeaderHook(),
      messagesVersionRulesHook(),
    ],
    handler: async (req, reply) => runGeneration(reply, async (signal) => {
      const { backend, adapter, models } = await deps.backend(req);
      const payload = (req.body ?? {}) as Record<string, unknown>;
      // Custom tools run through the gateway tool protocol on every backend;
      // the web_search server tool runs natively on Claude (`anthropic-web-search.ts`),
      // and the gateway opens the pages of web_fetch (`gateway-tools/web-fetch.ts`).
      const { webSearch, webFetch, protocol, ignored } = emulatedTools(payload, backend.engine, lenient(req));
      let messages = normalizeChatMessages(protocol ? rewriteToolHistory(payload.messages, protocol) : payload.messages);
      if (!messages) {
        throw new ApiError('Missing required parameter: messages', {
          status: 400,
          code: 'missing_messages',
          type: 'invalid_request_error',
          param: 'messages',
        });
      }
      assertBackendRequestControls(backend.engine, { stream: payload.stream });
      const model = await models.resolveRequestedModel(payload.model, lenient(req));
      const format = messagesFormat(payload);
      const { params, stops } = fallbackControls(req, reply, backend.engine, extractParams(payload, { requireMaxTokens: true }), ignored);
      Object.assign(params, turnEffort(reply, backend.engine, model, payload, 'messages'));

      // Prefer top-level `system` over inline system messages. `extractParams`
      // already normalized the string-or-block-array form onto params.system.
      if (params.system === undefined) {
        const extracted = extractSystemMessages(messages);
        if (extracted.system) {
          params.system = extracted.system;
          messages = extracted.messages;
        }
      }
      validateMessageSequence(messages);
      // Upstream combines consecutive same-role turns into a single turn.
      messages = mergeConsecutiveSameRole(messages);

      ensureAdapter(adapter);
      const attempt = async (rules: string | null, live?: RunnerLive, stop?: AbortSignal): Promise<ClaudeMessageResponse> => {
        const system = [params.system, rules].filter(Boolean).join('\n\n') || undefined;
        if (protocol) {
          return runToolMessages({
            protocol, webSearch, messages, signal,
            fetcher: webFetch ? new WebFetcher(webFetch, payload.messages, loadPage) : null,
            ask: (conversation, instructions, turnOptions) => adapter.messages(
              conversation, model, { ...params, system: [system, ...instructions].filter(Boolean).join('\n\n') }, signal, turnOptions,
            ),
            onRetry: (problem) => req.log.warn({ problem, tools: protocol.tools.length }, 'gateway tool turn: corrected retry'),
          });
        }
        return adapter.messages(messages, model, { ...params, ...(system === undefined ? {} : { system }) },
          stop ? AbortSignal.any([signal, stop]) : signal, webSearch ? { webSearch } : live ? { live } : undefined);
      };
      if (payload.stream === true && canStreamLive(backend.engine, { tools: protocol, webSearch, format, stops })) {
        await streamLive((live, stop) => attempt(null, live, stop), () => messageLiveWriter(reply, model));
        return reply;
      }
      const turn = (): Promise<ClaudeMessageResponse> => runStructured(format, async (rules) => cutMessage(await attempt(rules), stops), {
        textOf: (message) =>
          ['tool_use', 'max_tokens', 'refusal'].includes(message.stop_reason ?? '') ? null : messageText(answerBlocks(message.content)),
        withText: (message, json) => ({
          ...message,
          content: [...message.content.slice(0, message.content.length - answerBlocks(message.content).length), { type: 'text', text: json }],
        }),
        merge: (first, second) => ({ ...second, usage: sumUsage([first.usage, second.usage]) }),
      }, (problem) => req.log.warn({ problem }, 'gateway structured output: corrected retry'));

      if (payload.stream === true) {
        // Headers and pings go out while the backend works: clients drop a
        // stream that stays silent (Hermes after 120 s), and a CLI turn can
        // take longer. A failure from here on is the stream's error event.
        await streamWithKeepalive(reply, async () => messageStreamEvents(await turn()));
        return reply;
      }
      const result = await turn();
      return { ...result, usage: anthropicWireUsage(result.usage) };
    }),
  });

  // POST /anthropic/v1/messages/count_tokens — best-effort token estimate.
  // No real tokenizer is available server-side (see estimateTokenCount); this
  // exists so SDK clients get a plausible answer instead of a 404.
  app.route({
    method: 'POST',
    url: '/anthropic/v1/messages/count_tokens',
    preHandler: [
      requestIdHook(),
      killSwitchHook(deps),
      keyResolver.preHandler,
      countTokensHook,
      versionHeaderHook(),
      messagesVersionRulesHook(),
    ],
    handler: async (req) => {
      const { models } = await deps.backend(req);
      const payload = (req.body ?? {}) as Record<string, unknown>;
      const messages = normalizeChatMessages(payload.messages);
      if (!messages) {
        throw new ApiError('Missing required parameter: messages', {
          status: 400,
          code: 'missing_messages',
          type: 'invalid_request_error',
          param: 'messages',
        });
      }
      await models.resolveRequestedModel(payload.model, lenient(req));
      const system = normalizeSystemPrompt(payload.system);
      const tools = Array.isArray(payload.tools) ? payload.tools : [];
      return { input_tokens: estimateTokenCount(messages, system, tools) };
    },
  });

  // Legacy Text Completions. The official anthropic SDKs post to the singular
  // `/complete`; the plural `/completions` is kept as a harmless extra alias.
  const completionsPreHandler = [
    requestIdHook(),
    killSwitchHook(deps),
    keyResolver.preHandler,
    completeHook,
    versionHeaderHook(),
  ];
  const completionsHandler = async (req: FastifyRequest, reply: FastifyReply) => runGeneration(reply, async (signal) => {
    const { backend, adapter, models } = await deps.backend(req);
    const payload = (req.body ?? {}) as Record<string, unknown>;
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
    if (!prompt.trim()) {
      throw new ApiError('Missing required parameter: prompt', {
        status: 400,
        code: 'missing_prompt',
        type: 'invalid_request_error',
        param: 'prompt',
      });
    }
    assertBackendRequestControls(backend.engine, { stream: payload.stream });
    const model = await models.resolveRequestedModel(payload.model, lenient(req));
    const { params, stops } = fallbackControls(req, reply, backend.engine, extractParams(payload));
    ensureAdapter(adapter);
    const result = await adapter.messages(
      [{ role: 'user', content: prompt }],
      model,
      params,
      signal,
    );

    const text = cutText(messageText(result.content ?? []), stops);

    if (payload.stream === true) {
      // Re-shape as a Message before streaming so the event sequence matches.
      await writeSseResponse(
        reply,
        messageStreamEvents({
          ...result,
          content: [{ type: 'text', text }],
        }),
      );
      return reply;
    }

    // Text Completions uses `compl_` ids and its own stop_reason enum
    // (stop_sequence | max_tokens) — not the Messages value `end_turn`.
    const suffix = (result.id || '').replace(/^[^_]+_/, '');
    const id = `compl_${suffix || randomBytes(16).toString('hex')}`;
    const stopReason = result.stop_reason === 'max_tokens' ? 'max_tokens'
      : result.stop_reason === 'end_turn' || result.stop_reason === 'stop_sequence' ? 'stop_sequence' : null;
    return {
      id,
      type: 'completion',
      completion: text,
      model: result.model || model,
      stop_reason: stopReason,
      usage: anthropicWireUsage(result.usage),
    };
  });
  app.route({
    method: 'POST',
    url: '/anthropic/v1/complete',
    preHandler: completionsPreHandler,
    handler: completionsHandler,
  });
  app.route({
    method: 'POST',
    url: '/anthropic/v1/completions',
    preHandler: completionsPreHandler,
    handler: completionsHandler,
  });

  // GET /anthropic/v1/models — static catalog (filtered to enabled models).
  app.route({
    method: 'GET',
    url: '/anthropic/v1/models',
    preHandler: [
      requestIdHook(),
      killSwitchHook(deps),
      keyResolver.preHandler,
      modelsHook,
      versionHeaderHook(),
    ],
    handler: async (req) => {
      const { models } = await deps.backend(req);
      return models.modelsResponse();
    },
  });

  // GET /anthropic/v1/models/:model_id — single-model lookup (Models API).
  app.route({
    method: 'GET',
    url: '/anthropic/v1/models/:model_id',
    preHandler: [
      requestIdHook(),
      killSwitchHook(deps),
      keyResolver.preHandler,
      modelHook,
      versionHeaderHook(),
    ],
    handler: async (req) => {
      const { models } = await deps.backend(req);
      const { model_id: modelId } = req.params as { model_id?: string };
      return models.modelResponse(modelId ?? '');
    },
  });

  // POST /anthropic/v1/responses — OpenAI-style responses wrapping a Claude call.
  app.route({
    method: 'POST',
    url: '/anthropic/v1/responses',
    preHandler: [
      requestIdHook(),
      killSwitchHook(deps),
      keyResolver.preHandler,
      responsesHook,
      versionHeaderHook(),
    ],
    handler: async (req, reply) => runGeneration(reply, async (signal) => {
      const { backend, adapter, models } = await deps.backend(req);
      const payload = (req.body ?? {}) as Record<string, unknown>;
      assertNoProviderState(payload);
      const format = responsesFormat(payload);
      assertBackendRequestControls(backend.engine, { stream: payload.stream });
      const messages = normalizeResponsesInput(payload.input, payload.instructions);
      if (!messages) {
        throw new ApiError('Missing required parameter: input', {
          status: 400,
          code: 'missing_input',
          type: 'invalid_request_error',
          param: 'input',
        });
      }
      const model = await models.resolveRequestedModel(payload.model, lenient(req));
      const { params, stops } = fallbackControls(req, reply, backend.engine, extractParams(payload));
      Object.assign(params, turnEffort(reply, backend.engine, model, payload, 'responses'));
      ensureAdapter(adapter);
      const turn = async () => {
        const result = await runStructured<ClaudeMessageResponse>(format, async (rules) => cutMessage(await adapter.messages(
          messages, model, rules ? { ...params, system: [params.system, rules].filter(Boolean).join('\n\n') } : params, signal,
        ), stops), {
          textOf: (message) => (['max_tokens', 'refusal'].includes(message.stop_reason ?? '') ? null : messageText(message.content)),
          withText: (message, json) => ({ ...message, content: [{ type: 'text' as const, text: json }] }),
          merge: (first, second) => ({ ...second, usage: sumUsage([first.usage, second.usage]) }),
        }, (problem) => req.log.warn({ problem }, 'gateway structured output: corrected retry'));
        return responseFromMessage(result, backend.engine);
      };
      if (payload.stream === true) {
        await streamOpenAiWithKeepalive(reply, async () => responsesStreamEvents(await turn()), undefined, undefined, 'responses');
        return reply;
      }
      return turn();
    }),
  });

  // POST /anthropic/v1/embeddings — 501; Anthropic has no embeddings endpoint.
  app.route({
    method: 'POST',
    url: '/anthropic/v1/embeddings',
    preHandler: [
      requestIdHook(),
      killSwitchHook(deps),
      keyResolver.preHandler,
      dispatchHook,
      versionHeaderHook(),
    ],
    handler: async () => {
      throw new ApiError('Anthropic API does not support embeddings', {
        status: 501,
        code: 'embeddings_unsupported',
        type: 'invalid_request_error',
      });
    },
  });

  // Every other path: forwarded 1:1 when the request's source is `upstream`
  // (files, batches, ...), 404 otherwise. Own scope without body parsers, so
  // multipart and binary uploads stream through untouched.
  const catchAll = [
    requestIdHook(),
    killSwitchHook(deps),
    makeCatchAllKeyHook(keyResolver.preHandler, gateway.routing, SURFACE.id),
    makeGatewayDispatch(dispatch, { catchAll: true }),
  ];
  await app.register(async (app) => {
    installRawBodyPassthrough(app);
    app.route({ method: 'GET', url: '/anthropic/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'POST', url: '/anthropic/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'PUT', url: '/anthropic/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'PATCH', url: '/anthropic/v1/*', preHandler: catchAll, handler: catchAllHandler });
    app.route({ method: 'DELETE', url: '/anthropic/v1/*', preHandler: catchAll, handler: catchAllHandler });
  });
}

function killSwitchHook(deps: AnthropicRouteDeps) {
  return async function checkKillSwitch(_req: FastifyRequest) {
    await deps.killSwitch.throwIfDisabled();
  };
}

/** Anthropic SDKs read this specific header for diagnostics/support requests —
 * distinct from this gateway's own general-purpose `x-request-id`. */
function requestIdHook() {
  return async function anthropicRequestId(_req: FastifyRequest, reply: FastifyReply) {
    reply.header('request-id', `req_${randomBytes(16).toString('hex')}`);
  };
}

function headerVersion(req: FastifyRequest): string | undefined {
  const raw = req.headers['anthropic-version'];
  return Array.isArray(raw) ? raw[0] : raw;
}

function versionHeaderHook() {
  return async function checkAnthropicVersion(req: FastifyRequest) {
    const version = headerVersion(req);
    if (version === undefined && req.gatewayFallback) return;
    if (!isAnthropicApiVersion(version)) {
      throw new ApiError(
        `anthropic-version: "${version ?? ''}" is not a supported version. Use one of: ${ANTHROPIC_API_VERSIONS.join(', ')}`,
        { status: 400, code: 'invalid_anthropic_version', type: 'invalid_request_error' },
      );
    }
  };
}

/**
 * Per-version body rules of the Messages API and token counting. Runs after
 * `versionHeaderHook` and before any backend work, so the rules hold for
 * every backend engine serving the surface. The legacy `/complete`,
 * `/completions` and `/responses` shims are not Messages API endpoints and
 * keep their behaviour under every accepted version.
 */
function messagesVersionRulesHook() {
  return async function checkMessagesVersionRules(req: FastifyRequest) {
    const version = headerVersion(req);
    if (!isAnthropicApiVersion(version)) return;
    const payload = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    assertMessagesRequestForApiVersion(version, payload);
  };
}

/** Another backend's unknown-model 404 in Anthropic's spelling (`not_found_error`). */
function asAnthropicNotFound(err: unknown): never {
  if (err instanceof ApiError && err.status === 404) {
    throw new ApiError(err.message, { status: 404, code: err.code, type: 'not_found_error', param: err.param ?? 'model' });
  }
  throw err;
}

function ensureAdapter(adapter: RunnerClaudeAdapter | null): asserts adapter is RunnerClaudeAdapter {
  if (!adapter) {
    throw new ApiError(
      'Anthropic API backend is not configured. Ensure the runner is available.',
      { status: 503, code: 'backend_unavailable', type: 'api_error' },
    );
  }
}
