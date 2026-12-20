/**
 * Backend engines for the inference gateways (`/v1`, `/anthropic/v1`,
 * `/grok/v1`, `/kimi/v1`). A backend is everything engine-specific about answering a
 * request: the credential snapshot handed to the runner (one account leased
 * from the engine's pool per request, `server-account-lease.ts`), the
 * verification bookkeeping after a successful exec, and the model catalog.
 * Wire shape is the surface's business (see `api-surfaces.ts`); nothing here
 * knows about OpenAI or Anthropic JSON beyond the two model renderers.
 *
 * Bundles are built lazily and exactly once per engine. That matters for
 * Grok: its auth owner is the fleet's single refresher of the Grok grant, so
 * two surfaces on the Grok backend must share one owner, never build their own.
 */
import type { FastifyRequest } from 'fastify';
import { ApiError } from '../http/errors.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINE_LABELS, isEngine, type Engine } from '../util/engine.js';
import { createAuthTrafficVerifier, type AuthSnapshotRequest, type AuthTrafficVerifier } from './auth-traffic-verification.js';
import { createRunnerValidationService } from './runner-validation.js';
import { ProviderAccountsService } from './provider-accounts.js';
import { createRunnerClient } from './runner-client.js';
import { createKimiAuthOwner } from './kimi-auth-owner.js';
import { createKimiModelsService, KIMI_DEFAULT_MODEL, KIMI_MODEL_CONTEXT_WINDOWS, type KimiModel } from './kimi-models.js';
import { createGrokAuthOwner } from './grok-auth-owner.js';
import { createGrokModelsService, GROK_MODEL_CONTEXT_TOKENS } from './grok-models.js';
import { createClaudeModelsService, modelObject as claudeModelObject, type ClaudeModel, type ClaudeModelLine } from './claude-models.js';
import { buildModelObject, OPENAI_MODELS, resolveRequestedModel, UnsupportedModelError } from './openai-models.js';
import { assertControlsSupported, capabilitiesFor } from './transport-capabilities.js';
import { API_SURFACES, createSurfaceRouting, identityRouting, type ApiSource, type ApiSurfaceId, type SurfaceRouting } from './api-surfaces.js';
import { gatewayKeyPins, resolveRequestRoute } from './gateway-route.js';
import { createGatewayUpstream, type GatewayUpstream } from './gateway-upstream/index.js';
import { readModelPolicy, applyModelPolicy, buildModelPolicy } from './model-policy.js';
import { GROK_DEFAULT_MODEL } from './grok-models.js';
import { SettingsService } from './settings.js';
import { readFleetEngineState } from './engine-switch.js';

/** One model as every surface can render it. Field names follow the wire. */
export interface GatewayModelInfo {
  id: string;
  display_name: string;
  /** Unix seconds; a fixed catalog date, never `Date.now()`. */
  created: number;
  owned_by: string;
  max_input_tokens?: number;
  max_tokens?: number;
  /** Anthropic Models API model line; absent for models that belong to none. */
  line?: ClaudeModelLine | null;
}

export interface GatewayBackendModels {
  /**
   * Strict resolution against this backend's own catalog: empty means the
   * default, legacy aliases upgrade, unknown ids throw 404 `model_not_found`,
   * admin-disabled ones 403 `model_disabled`.
   */
  resolve(value: unknown): Promise<string>;
  /** Enabled models, in catalog order. */
  catalog(): Promise<GatewayModelInfo[]>;
  /** Static metadata for a resolved id. */
  info(id: string): GatewayModelInfo;
}

export interface GatewayBackend {
  readonly engine: Engine;
  readonly models: GatewayBackendModels;
  /**
   * Credential snapshot for the runner, or null when none exists. With an
   * account pool each call leases one account; give it back with `releaseAuth`.
   * `request.model` (the resolved model) restricts the lease: a Claude Mythos
   * model takes only an account marked CVP-verified.
   */
  authSnapshot(request?: AuthSnapshotRequest): Promise<unknown | null>;
  /** Called with the exact snapshot of each successful exec. */
  onExecSuccess(snapshot: unknown): void;
  /** Called once the exec that used a snapshot is over, on every path. */
  releaseAuth?(snapshot: unknown): Promise<void>;
}

export interface GatewayBackends {
  get(engine: Engine): GatewayBackend;
}

/** What the four gateway registrations share: one backend set, one routing, one upstream. */
export interface GatewayWiring {
  backends: GatewayBackends;
  routing: SurfaceRouting;
  /** The provider-API-key forward; absent means no surface can use the `upstream` source. */
  upstream?: GatewayUpstream;
}

type Log = { debug?: (obj: unknown, msg: string) => void; warn?: (obj: unknown, msg: string) => void };

/** The slice of the route context a backend needs. */
export interface GatewayContext {
  db: Database;
  env: Env;
  keyring: Keyring;
}

declare module 'fastify' {
  interface FastifyRequest {
    gatewayBackendEngine?: Engine;
    gatewaySource?: ApiSource;
  }
}

/**
 * The request's primary source, resolved once after authentication with its
 * fallback (see `gateway-route.ts`). After a fallback it is `emulated`.
 */
export async function resolveRequestSource(
  req: FastifyRequest, routing: SurfaceRouting, surface: ApiSurfaceId,
): Promise<ApiSource> {
  if (req.gatewaySource) return req.gatewaySource;
  const source = (await resolveRequestRoute(req, routing, surface)).primary;
  req.gatewaySource = source;
  return source;
}

/** Resolve exactly once after authentication, shared by availability and execution. */
export async function resolveRequestBackend(
  req: FastifyRequest, routing: SurfaceRouting, surface: ApiSurfaceId,
): Promise<Engine> {
  if (req.gatewayBackendEngine) return req.gatewayBackendEngine;
  const assigned = gatewayKeyPins(req)?.backendEngine ?? null;
  if (assigned != null && !isEngine(assigned)) {
    throw new ApiError('API key has an invalid backend assignment', {
      status: 503, code: 'backend_unavailable', type: 'api_error',
    });
  }
  const backend = assigned ?? await routing.backendFor(surface);
  req.gatewayBackendEngine = backend;
  return backend;
}

/** Endpoint switches apply to every key; fleet switches follow the effective backend. */
export async function assertRequestBackendEnabled(
  db: Database, req: FastifyRequest, routing: SurfaceRouting, surface: ApiSurfaceId,
): Promise<void> {
  const backend = await resolveRequestBackend(req, routing, surface);
  if ((await readFleetEngineState(db))[backend]) return;
  throw new ApiError(
    `${API_SURFACES[surface].label} API is unavailable: its backend engine ${ENGINE_LABELS[backend]} is disabled fleet-wide by the administrator`,
    { status: 503, code: 'api_disabled', type: 'api_error', extra: { reason: 'backend_engine_disabled', engine: backend } },
  );
}

export function createGatewayWiring(ctx: GatewayContext, log?: Log): GatewayWiring {
  return { backends: createGatewayBackends(ctx, log), routing: createSurfaceRouting(ctx.db), upstream: createGatewayUpstream(ctx, { log }) };
}

/**
 * Wiring for a gateway registered on its own (tests, or a caller that does not
 * share one): DB routing when a real database is present, otherwise identity.
 */
export function defaultGatewayWiring(ctx: GatewayContext, log?: Log): GatewayWiring {
  const hasDb = typeof (ctx.db as { select?: unknown } | undefined)?.select === 'function';
  return {
    backends: createGatewayBackends(ctx, log),
    routing: hasDb ? createSurfaceRouting(ctx.db) : identityRouting,
    ...(hasDb ? { upstream: createGatewayUpstream(ctx, { log }) } : {}),
  };
}

export function createGatewayBackends(
  ctx: GatewayContext,
  log?: Log,
  overrides: Partial<Record<Engine, Partial<GatewayBackend>>> = {},
): GatewayBackends {
  const built = new Map<Engine, GatewayBackend>();
  let runnerValidation: ReturnType<typeof createRunnerValidationService> | null = null;
  const validation = () => (runnerValidation ??= createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring }));

  function traffic(engine: Engine): AuthTrafficVerifier {
    const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
    if (engine !== ENGINE_GROK && engine !== ENGINE_KIMI) {
      return createAuthTrafficVerifier({ db: ctx.db, runnerValidation: validation(), engine, log, pool: { accounts } });
    }
    const owner = (engine === ENGINE_KIMI ? createKimiAuthOwner : createGrokAuthOwner)({ db: ctx.db, keyring: ctx.keyring, runner: createRunnerClient({ env: ctx.env }) });
    const minValiditySeconds = Math.min(600, ctx.env.AUTH_RUNNER_EXEC_TIMEOUT ?? 600) + 300;
    return createAuthTrafficVerifier({
      db: ctx.db,
      engine,
      log,
      runnerValidation: validation(),
      pool: { accounts, owner, minValiditySeconds, kimiExpiresAt: true },
      // Head mode (no account pool) keeps the owner's canonical head.
      snapshotProvider: async () => {
        const snapshot = await owner.ensureFresh({ minValiditySeconds });
        if (engine !== ENGINE_KIMI) return snapshot;
        // The runner validates remaining lifetime before writing its expiry=0
        // native projection. Supply that bound, never a refresh credential.
        const credential = snapshot.auth.kimi_code as Record<string, unknown>;
        return { ...snapshot, auth: { ...snapshot.auth, kimi_code: {
          ...credential, expires_at: Date.parse(snapshot.expires_at) / 1000,
        } } };
      },
    });
  }

  function build(engine: Engine): GatewayBackend {
    const override = overrides[engine] ?? {};
    let verifier: AuthTrafficVerifier | null = null;
    const ensureVerifier = () => (verifier ??= traffic(engine));
    return {
      engine,
      models: override.models ?? modelsFor(engine, ctx),
      authSnapshot: override.authSnapshot ?? ((request?: AuthSnapshotRequest) => ensureVerifier().getAuthSnapshot(request)),
      onExecSuccess: override.onExecSuccess ?? ((snapshot) => ensureVerifier().recordExecSuccess(snapshot)),
      releaseAuth: override.releaseAuth ?? ((snapshot) => ensureVerifier().releaseSnapshot(snapshot)),
    };
  }

  return {
    get(engine) {
      let backend = built.get(engine);
      if (!backend) {
        backend = build(engine);
        built.set(engine, backend);
      }
      return backend;
    },
  };
}

// ---------------------------------------------------------------------------
// Model catalogs — thin wrappers over the existing per-engine services.

const GROK_CATALOG_CREATED = 1790812800;

function modelsFor(engine: Engine, ctx: GatewayContext): GatewayBackendModels {
  // Standalone gateway adapters without a database have no fleet settings.
  const policyNow = () => typeof ctx.db?.select === 'function' ? readModelPolicy(ctx.db, engine) : Promise.resolve(buildModelPolicy(engine));
  let base: GatewayBackendModels;
  switch (engine) {
    case ENGINE_CODEX: base = codexModels(); break;
    case ENGINE_CLAUDE: base = claudeModels(ctx); break;
    case ENGINE_GROK: base = grokModels(ctx); break;
    case ENGINE_KIMI: base = kimiModels(ctx); break;
  }
  return {
    ...base,
    async resolve(value) {
      const policy = await policyNow();
      if (!policy.latest_only) return base.resolve(value);
      // Upgrade known IDs before checking manual disables on the successor.
      let requested = typeof value === 'string' ? value.trim() : '';
      if (engine === ENGINE_CLAUDE) requested = requested.toLowerCase();
      if (!requested) requested = engine === ENGINE_CLAUDE ? await base.resolve(undefined)
        : engine === ENGINE_GROK ? await new SettingsService(ctx.db).getString('grok_default_model', GROK_DEFAULT_MODEL) ?? GROK_DEFAULT_MODEL
        : engine === ENGINE_KIMI ? await new SettingsService(ctx.db).getString('kimi_default_model', KIMI_DEFAULT_MODEL) ?? KIMI_DEFAULT_MODEL
        : resolveRequestedModel(undefined);
      if (Object.hasOwn(policy.replacements, requested)) return base.resolve(applyModelPolicy(policy, requested));
      // Existing native/legacy aliases keep their normal canonicalization.
      return base.resolve(applyModelPolicy(policy, await base.resolve(requested)));
    },
    async catalog() {
      const policy = await policyNow();
      const catalog = await base.catalog();
      return policy.latest_only ? catalog.filter(model => policy.latest_models.includes(model.id)) : catalog;
    },
  };
}

function codexModels(): GatewayBackendModels {
  const info = (id: string): GatewayModelInfo => ({ ...buildModelObject(id), display_name: id });
  return {
    async resolve(value) {
      try {
        return resolveRequestedModel(value);
      } catch (err) {
        if (err instanceof UnsupportedModelError) {
          // OpenAI's own spelling: 404 + model_not_found, type invalid_request_error.
          throw new ApiError(err.message, { status: 404, code: 'model_not_found', type: 'invalid_request_error' });
        }
        throw err;
      }
    },
    async catalog() {
      return [...new Set(OPENAI_MODELS)].map(info);
    },
    info,
  };
}

function claudeModels(ctx: GatewayContext): GatewayBackendModels {
  let service: ReturnType<typeof createClaudeModelsService> | null = null;
  const svc = () => (service ??= createClaudeModelsService(ctx.db));
  const info = (id: string): GatewayModelInfo => {
    const object = claudeModelObject(id as ClaudeModel);
    return {
      id: object.id,
      display_name: object.display_name,
      created: object.created,
      owned_by: object.owned_by,
      max_input_tokens: object.max_input_tokens,
      max_tokens: object.max_tokens,
      line: object.line,
    };
  };
  return {
    resolve: (value) => svc().resolveRequestedModel(value),
    async catalog() {
      return (await svc().catalog()).filter((m) => m.enabled).map((m) => info(m.id));
    },
    info,
  };
}

function grokModels(ctx: GatewayContext): GatewayBackendModels {
  let service: ReturnType<typeof createGrokModelsService> | null = null;
  const svc = () => (service ??= createGrokModelsService(ctx.db));
  const info = (id: string): GatewayModelInfo => ({
    id,
    display_name: id,
    created: GROK_CATALOG_CREATED,
    owned_by: 'xai',
    max_input_tokens: GROK_MODEL_CONTEXT_TOKENS,
  });
  return {
    resolve: (value) => svc().resolveRequestedModel(value),
    async catalog() {
      return (await svc().catalog()).filter((m) => m.enabled).map((m) => info(m.id));
    },
    info,
  };
}

function kimiModels(ctx: GatewayContext): GatewayBackendModels {
  let service: ReturnType<typeof createKimiModelsService> | null = null;
  const svc = () => (service ??= createKimiModelsService(ctx.db));
  const info = (id: string): GatewayModelInfo => ({
    id, display_name: id, created: 1790812800, owned_by: 'moonshotai',
    max_input_tokens: KIMI_MODEL_CONTEXT_WINDOWS[id as KimiModel],
  });
  return {
    resolve: (value) => svc().resolveRequestedModel(value),
    async catalog() { return (await svc().catalog()).filter(model => model.enabled).map(model => info(model.id)); },
    info,
  };
}

// ---------------------------------------------------------------------------
// Cross-surface model ids.

/** Model-id families a client of each identity backend's wire sends. */
const NATIVE_MODEL_FAMILY: Record<Engine, RegExp> = {
  [ENGINE_CODEX]: /^(gpt-|chatgpt-|codex-|o[1-9])/i,
  [ENGINE_CLAUDE]: /^claude-/i,
  [ENGINE_GROK]: /^grok-/i,
  [ENGINE_KIMI]: /^(?:kimi-(?:code\/)?|k3(?:[.-]|$))/i,
};

function isModelNotFound(err: unknown): boolean {
  return err instanceof UnsupportedModelError || (err instanceof ApiError && err.status === 404);
}

/**
 * Generation-time model resolution for a surface whose identity backend is
 * `native`. SDK clients hard-code their wire's model ids, so when the surface
 * is served by another backend, an id of the surface's native family that this
 * backend does not serve answers with the backend's default model (the
 * response's `model` field says which). Everything else — unknown ids of any
 * other shape, disabled models, identity routing — keeps strict resolution.
 *
 * `lenient` applies the same substitution on the identity backend. A request
 * that fell back from the provider API key source sends the provider's real
 * model ids (`gpt-4o`, `claude-3-7-sonnet-20250219`): an id the backend's
 * catalog knows, or upgrades as a legacy alias, runs as that model; another id
 * of the native family runs on the backend default. Admin-disabled models and
 * ids of any other family stay strict.
 */
export async function resolveGenerationModel(
  backend: GatewayBackend,
  native: Engine,
  value: unknown,
  options: { lenient?: boolean } = {},
): Promise<string> {
  try {
    return await backend.models.resolve(value);
  } catch (err) {
    const id = typeof value === 'string' ? value.trim() : '';
    if ((backend.engine !== native || options.lenient === true) && isModelNotFound(err) && NATIVE_MODEL_FAMILY[native].test(id)) {
      return backend.models.resolve(undefined);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Rendering.

export function openAiModelObject(info: GatewayModelInfo): { id: string; object: 'model'; created: number; owned_by: string } {
  return { id: info.id, object: 'model', created: info.created, owned_by: info.owned_by };
}

export function anthropicModelObject(info: GatewayModelInfo): { id: string } & Record<string, unknown> {
  return {
    type: 'model',
    id: info.id,
    display_name: info.display_name,
    created_at: new Date(info.created * 1000).toISOString(),
    ...(info.max_input_tokens !== undefined ? { max_input_tokens: info.max_input_tokens } : {}),
    ...(info.max_tokens !== undefined ? { max_tokens: info.max_tokens } : {}),
    // `ModelLine or null` upstream: always present, null when the backend's
    // model belongs to no Anthropic line (Codex, Grok), never inferred.
    line: info.line ?? null,
    object: 'model',
    created: info.created,
    owned_by: info.owned_by,
  };
}

// ---------------------------------------------------------------------------
// Controls.

/**
 * Request-level controls the surface itself would otherwise synthesize
 * (`stream`) or reject later (`tools`, `top_k`). The Grok gateway contract
 * refuses them outright before any credential is touched; the other backends
 * keep their existing behaviour (SSE synthesized from the completed answer).
 */
export function assertBackendRequestControls(
  engine: Engine,
  controls: { stream?: unknown; tools?: unknown; top_k?: unknown },
): void {
  // Null and omission both mean no stream; reject other malformed flags before
  // selecting any backend-specific behavior.
  if (controls.stream !== undefined && controls.stream !== null && typeof controls.stream !== 'boolean') {
    throw new ApiError('stream must be a boolean.', {
      status: 400,
      code: 'invalid_stream',
      type: 'invalid_request_error',
      param: 'stream',
    });
  }
  if (engine !== ENGINE_GROK && engine !== ENGINE_KIMI) return;
  assertControlsSupported(
    { stream: controls.stream === true ? true : undefined, tools: controls.tools, top_k: controls.top_k },
    capabilitiesFor('runner-cli', engine),
  );
}
