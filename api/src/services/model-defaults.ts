import { clientConfigDocuments } from '../db/schema.js';
import { ownerRuntimeFor, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import { versionCompare } from './wrapper-bin-registry.js';
import { CODEX_MODEL_MIN_CLI_VERSIONS } from './codex-model-capabilities.js';
import { DEFAULT_TIER_RESOLVER, type TierResolver } from './model-tiers.js';
import { liveCatalogRequired, registryEntitlement, offeredModelIds } from './model-registry/index.js';
import { NO_ENTITLEMENTS, gateClosedMessage, gatedModelFallback, modelEntitlement, readModelEntitlements, type ModelEntitlement } from './model-entitlements.js';
import { readModelPolicy, applyModelPolicy, type ModelPolicy } from './model-policy.js';
import type { Database } from '../db/client.js';
import { ApiError, ValidationError } from '../http/errors.js';
import {
  CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS,
  CLAUDE_MODEL_REASONING_EFFORTS,
  CODEX_MODEL_DEFAULT_REASONING_EFFORTS,
  DEFAULT_CODEX_MODEL,
  MODEL_REASONING_EFFORTS,
  SUPPORTED_MODELS,
} from './config-normalizer.js';
import { claudeSessionEfforts } from './claude-effort.js';
import { CLAUDE_DEFAULT_MODEL, CLAUDE_MODEL_MIN_CLI_VERSIONS } from './claude-models.js';
import { ClientConfigService } from './client-config.js';
import { ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../util/engine.js';
import { GROK_CONTEXT_WINDOWS, GROK_DEFAULT_CONTEXT_WINDOW, GROK_DEFAULT_MODEL, GROK_MODEL_DEFAULT_REASONING_EFFORTS, GROK_MODEL_REASONING_EFFORTS, GROK_SUPPORTED_MODELS, normalizeGrokContextWindow } from './grok-models.js';
import { KIMI_CONTEXT_WINDOWS, KIMI_DEFAULT_CONTEXT_WINDOW, KIMI_DEFAULT_MODEL, KIMI_MODEL_DEFAULT_REASONING_EFFORTS, KIMI_MODEL_CONTEXT_WINDOWS, KIMI_MODEL_REASONING_EFFORTS, KIMI_SUPPORTED_MODELS, normalizeKimiContextWindow } from './kimi-models.js';

export interface ModelDefaultsCatalogEntry {
  model: string;
  persistent_efforts: string[];
  default_effort: string | null;
  min_cli_version?: string;
  context_windows?: number[];
  default_context_window?: number;
  /** Unverified provider id: launch menus offer it only where the host's native catalog lists it. */
  live_catalog_required?: true;
  /** Account-gated model (Claude Mythos): present only while that gate is open. */
  entitlement?: ModelEntitlement;
}

export interface ModelDefaultsResponse {
  engine: Engine;
  model: string;
  reasoning_effort: string | null;
  context_window?: number;
  catalog: ModelDefaultsCatalogEntry[];
  stored_model?: string;
  /**
   * Claude: the open model entitlements (`mythos` while an enabled Claude
   * account is CVP-verified). The console offers a catalog entry carrying
   * `entitlement` only while it is listed here.
   */
  entitlements?: ModelEntitlement[];
  /**
   * Claude: the stored selection is account-gated and its gate is closed, so
   * `model` is the open fallback it renders as. The stored value is kept:
   * reopening the gate restores it.
   */
  gated_fallback?: { stored: string; rendered: string };
}

const CODEX_CATALOG: readonly ModelDefaultsCatalogEntry[] = SUPPORTED_MODELS.map(
  (model) => {
    const efforts = MODEL_REASONING_EFFORTS[model];
    const defaultEffort = CODEX_MODEL_DEFAULT_REASONING_EFFORTS[model];
    if (!efforts || !defaultEffort || !efforts.includes(defaultEffort)) {
      throw new Error(`Codex model catalog is incomplete for ${model}`);
    }
    return {
      model,
      persistent_efforts: [...efforts],
      default_effort: defaultEffort,
      ...(CODEX_MODEL_MIN_CLI_VERSIONS[model] ? { min_cli_version: CODEX_MODEL_MIN_CLI_VERSIONS[model] } : {}),
      ...(liveCatalogRequired('codex', model) ? { live_catalog_required: true as const } : {}),
    };
  },
);

/** Every Claude entry, gated ones included in registry order; `modelDefaultsCatalog` filters by open entitlement. */
const CLAUDE_CATALOG: readonly ModelDefaultsCatalogEntry[] = offeredModelIds('claude', new Set<ModelEntitlement>(['mythos'])).map((model) => {
  const efforts = CLAUDE_MODEL_REASONING_EFFORTS[model];
  const hasDefault = Object.hasOwn(CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS, model);
  const defaultEffort = CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS[model] ?? null;
  if (!efforts || !hasDefault || (defaultEffort !== null && !efforts.includes(defaultEffort))) {
    throw new Error(`Claude model catalog is incomplete for ${model}`);
  }
  return {
    model,
    persistent_efforts: [...efforts],
    default_effort: defaultEffort,
    ...(CLAUDE_MODEL_MIN_CLI_VERSIONS[model] ? { min_cli_version: CLAUDE_MODEL_MIN_CLI_VERSIONS[model] } : {}),
    ...(liveCatalogRequired('claude', model) ? { live_catalog_required: true as const } : {}),
    ...(registryEntitlement('claude', model) ? { entitlement: registryEntitlement('claude', model)! } : {}),
  };
});

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function copyCatalog(entries: readonly ModelDefaultsCatalogEntry[]): ModelDefaultsCatalogEntry[] {
  return entries.map((entry) => ({ ...entry, persistent_efforts: [...entry.persistent_efforts] }));
}

/** The model defaults catalog; a gated model joins only while its entitlement is open. */
export function modelDefaultsCatalog(engine: Engine, entitlements: ReadonlySet<ModelEntitlement> = NO_ENTITLEMENTS): ModelDefaultsCatalogEntry[] {
  if (engine === ENGINE_GROK) return GROK_SUPPORTED_MODELS.map(model => ({
    model,
    persistent_efforts: [...GROK_MODEL_REASONING_EFFORTS[model]],
    default_effort: GROK_MODEL_DEFAULT_REASONING_EFFORTS[model],
    context_windows: [...GROK_CONTEXT_WINDOWS],
    default_context_window: GROK_DEFAULT_CONTEXT_WINDOW,
    ...(liveCatalogRequired('grok', model) ? { live_catalog_required: true as const } : {}),
  }));
  if (engine === ENGINE_KIMI) return KIMI_SUPPORTED_MODELS.map(model => ({
    model,
    persistent_efforts: [...KIMI_MODEL_REASONING_EFFORTS[model]],
    default_effort: KIMI_MODEL_DEFAULT_REASONING_EFFORTS[model] ?? null,
    context_windows: KIMI_CONTEXT_WINDOWS.filter(window => window <= KIMI_MODEL_CONTEXT_WINDOWS[model]),
    default_context_window: KIMI_MODEL_CONTEXT_WINDOWS[model],
    ...(liveCatalogRequired('kimi', model) ? { live_catalog_required: true as const } : {}),
  }));
  return copyCatalog(engine === ENGINE_CLAUDE
    ? CLAUDE_CATALOG.filter(entry => !entry.entitlement || entitlements.has(entry.entitlement))
    : CODEX_CATALOG);
}

function defaultModel(engine: Engine): string {
  if (engine === ENGINE_GROK) return GROK_DEFAULT_MODEL;
  if (engine === ENGINE_KIMI) return KIMI_DEFAULT_MODEL;
  return engine === ENGINE_CLAUDE ? CLAUDE_DEFAULT_MODEL : DEFAULT_CODEX_MODEL;
}

export interface LaunchCatalogModel {
  model: string;
  efforts: string[];
  /** Efforts valid for one session that the fleet never persists (Claude `max`). */
  session_efforts: string[];
  default_effort: string | null;
  min_cli_version?: string;
  /**
   * The model's fleet tier (1-5, the operator's placements over the registry),
   * which the launchpad's single-engine model cross places by. Additive;
   * absent only for a model the resolver cannot rank.
   */
  tier?: number;
}

export interface LaunchCatalog {
  default_model: string;
  models: LaunchCatalogModel[];
  /**
   * Every known native CLI floor, including models omitted from `models` for an
   * old observed CLI, so the wrapper can explain an unavailable selection
   * without carrying model names. Additive; absent when no model has a floor.
   * Caveat: an absent map makes cxx fall back to its frozen legacy floors (Codex
   * Terra, four Claude models), so dropping an engine's last floor would revive them.
   */
  min_cli_versions?: Record<string, string>;
  /**
   * Unverified models (`liveCatalogRequired`). Additive: older wrappers ignore
   * it and never offer them; newer launchpads offer an entry only when the
   * host's native model catalog lists its id. Absent when empty.
   */
  live_catalog_models?: LaunchCatalogModel[];
}

/**
 * The model/effort menu the bare-`cxx` launchpad offers, baked into the signed
 * host config so the picker needs no network call. It mirrors the model
 * defaults catalog; session-only choices are separate capabilities, including
 * Claude Opus 4.6 / Sonnet 4.6 `max` despite their persistent ceiling of `high`.
 */
export function modelLaunchCatalog(engine: Engine, policy?: ModelPolicy, observedVersion?: string | null, tiers: TierResolver = DEFAULT_TIER_RESOLVER): LaunchCatalog {
  const catalog = modelDefaultsCatalog(engine, new Set(policy?.entitlements));
  const offered = launchEntries(engine, catalog.filter(entry => !entry.live_catalog_required), policy, observedVersion, tiers);
  const gated = launchEntries(engine, catalog.filter(entry => entry.live_catalog_required), policy, observedVersion, tiers, true);
  const floors = Object.fromEntries(catalog.flatMap(entry => entry.min_cli_version ? [[entry.model, entry.min_cli_version]] : []));
  return {
    default_model: policy?.latest_only ? policy.replacements[defaultModel(engine)]! : defaultModel(engine),
    models: offered,
    ...(Object.keys(floors).length > 0 ? { min_cli_versions: floors } : {}),
    ...(gated.length > 0 ? { live_catalog_models: gated } : {}),
  };
}

function launchEntries(
  engine: Engine,
  entries: ModelDefaultsCatalogEntry[],
  policy: ModelPolicy | undefined,
  observedVersion: string | null | undefined,
  tiers: TierResolver,
  gated = false,
): LaunchCatalogModel[] {
  return entries
      // Gated models are never family-latest targets; only an admin disable hides them.
      .filter(entry => !policy?.latest_only || ((gated || policy.latest_models.includes(entry.model)) && !policy.disabled_models?.includes(entry.model)))
      .filter(entry => {
        if (observedVersion === undefined || !entry.min_cli_version) return true;
        const observed = observedVersion?.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0];
        return Boolean(observed && versionCompare(observed, entry.min_cli_version) >= 0);
      })
      // Stable sorting preserves catalog precedence within each capability tier.
      .sort((a, b) => (tiers.tier(engine, b.model) ?? 0) - (tiers.tier(engine, a.model) ?? 0))
      .map((entry) => {
        const tier = tiers.tier(engine, entry.model);
        return {
          model: entry.model,
          efforts: [...entry.persistent_efforts],
          session_efforts:
            engine === ENGINE_CLAUDE ? claudeSessionEfforts(entry.model) : [],
          default_effort: entry.default_effort,
          ...(entry.min_cli_version ? { min_cli_version: entry.min_cli_version } : {}),
          ...(tier !== null ? { tier } : {}),
        };
      });
}

function selectedCatalogEntry(
  engine: Engine,
  model: unknown,
  entitlements: ReadonlySet<ModelEntitlement>,
): { entry: ModelDefaultsCatalogEntry; catalog: ModelDefaultsCatalogEntry[] } {
  const catalog = modelDefaultsCatalog(engine, entitlements);
  const requested = typeof model === 'string' ? model : '';
  const entry =
    catalog.find((candidate) => candidate.model === requested) ??
    catalog.find((candidate) => candidate.model === defaultModel(engine));
  if (!entry) {
    throw new Error(`model defaults catalog is missing the ${engine} default`);
  }
  return { entry, catalog };
}

function responseFromSettings(engine: Engine, settings: Record<string, unknown>, entitlements: ReadonlySet<ModelEntitlement>): ModelDefaultsResponse {
  const { entry, catalog } = selectedCatalogEntry(engine, settings.model, entitlements);
  const rawEffort = engine === ENGINE_CLAUDE ? settings.effortLevel : (engine === ENGINE_GROK || engine === ENGINE_KIMI) ? settings.reasoning_effort : settings.model_reasoning_effort;
  const reasoningEffort =
    typeof rawEffort === 'string' && entry.persistent_efforts.includes(rawEffort)
      ? rawEffort
      : entry.default_effort;
  return {
    engine,
    model: entry.model,
    reasoning_effort: reasoningEffort,
    ...(engine === ENGINE_KIMI && { context_window: normalizeKimiContextWindow(settings.context_window) ?? KIMI_MODEL_CONTEXT_WINDOWS[entry.model as keyof typeof KIMI_MODEL_CONTEXT_WINDOWS] ?? KIMI_DEFAULT_CONTEXT_WINDOW }),
    ...(engine === ENGINE_GROK && { context_window: normalizeGrokContextWindow(settings.context_window)
      ?? normalizeGrokContextWindow(asRecord(asRecord(asRecord(settings.native_settings).model)[entry.model]).context_window)
      ?? GROK_DEFAULT_CONTEXT_WINDOW }),
    catalog,
  };
}

function parseUpdate(
  engine: Engine,
  input: unknown,
  entitlements: ReadonlySet<ModelEntitlement>,
): {
  model: string;
  reasoningEffort: string | null;
  contextWindow?: number;
} {
  const body = asRecord(input);
  const allowedKeys = new Set(['model', 'reasoning_effort']);
  if (engine === ENGINE_GROK || engine === ENGINE_KIMI) allowedKeys.add('context_window');
  const extra = Object.keys(body).find((key) => !allowedKeys.has(key));
  if (extra) {
    throw new ValidationError(`Unexpected field: ${extra}`, { param: extra });
  }
  if (typeof body.model !== 'string' || body.model.trim() === '') {
    throw new ValidationError('model must be a supported model id', { param: 'model' });
  }
  const model = body.model.trim();
  const catalog = modelDefaultsCatalog(engine, entitlements);
  const entry = catalog.find((candidate) => candidate.model === model);
  if (!entry) {
    // A gated model is refused with its reason, not as an unknown id.
    const needed = modelEntitlement(engine, model);
    if (needed && modelDefaultsCatalog(engine, new Set([needed])).some((candidate) => candidate.model === model)) {
      throw new ValidationError(gateClosedMessage(needed), { param: 'model' });
    }
    throw new ValidationError(
      `model must be one of: ${catalog.map((candidate) => candidate.model).join(', ')}`,
      { param: 'model' },
    );
  }

  const contextWindow = body.context_window === null ? entry.default_context_window
    : body.context_window === undefined ? undefined : (engine === ENGINE_KIMI ? normalizeKimiContextWindow(body.context_window) : normalizeGrokContextWindow(body.context_window));
  if (contextWindow === null || (contextWindow !== undefined && entry.context_windows && !entry.context_windows.includes(contextWindow))) {
    throw new ValidationError(`context_window must be one of: ${entry.context_windows?.join(', ')}`, { param: 'context_window' });
  }
  const rawEffort = body.reasoning_effort;
  if (rawEffort === undefined || rawEffort === null) {
    return { model, reasoningEffort: entry.default_effort, contextWindow };
  }
  if (typeof rawEffort !== 'string' || rawEffort.trim() === '') {
    throw new ValidationError('reasoning_effort must be a supported effort or null', {
      param: 'reasoning_effort',
    });
  }
  const reasoningEffort = rawEffort.trim();
  if (!entry.persistent_efforts.includes(reasoningEffort)) {
    const allowed = entry.persistent_efforts.length > 0 ? entry.persistent_efforts.join(', ') : 'none';
    throw new ValidationError(`reasoning_effort for ${model} must be one of: ${allowed}`, {
      param: 'reasoning_effort',
    });
  }
  return { model, reasoningEffort, contextWindow };
}

export class ModelDefaultsService {
  private readonly clientConfig: ClientConfigService;

  constructor(private readonly db: Database) {
    this.clientConfig = new ClientConfigService(db);
  }

  /** Explicit Grok provisioning initializes the fleet config; reads stay read-only. */
  stageGrokDefaults(ctx: OwnerMutationContext): void {
    if (ctx.draft.table('clientConfigDocuments').by('engine', ENGINE_GROK).length) return;
    const rendered = this.clientConfig.render({ model: GROK_DEFAULT_MODEL, reasoning_effort: GROK_MODEL_DEFAULT_REASONING_EFFORTS[GROK_DEFAULT_MODEL] }, ENGINE_GROK);
    const now = new Date().toISOString();
    const values = { sha256: rendered.sha256, body: rendered.content, settings: rendered.settings as unknown as Record<string, unknown>, sourceHostId: null, engine: ENGINE_GROK, createdAt: now, updatedAt: now };
    ctx.write(async tx => {
      const [inserted] = await tx.insert(clientConfigDocuments).values(values);
      ctx.draft.upsert('clientConfigDocuments', { ...values, id: Number(inserted.insertId) });
    });
  }

  async ensureGrokDefaults(): Promise<boolean> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    if (owner.state.snapshot().table('clientConfigDocuments').by('engine', ENGINE_GROK).length) return false;
    try {
      await this.clientConfig.store({ settings: { model: GROK_DEFAULT_MODEL, reasoning_effort: GROK_MODEL_DEFAULT_REASONING_EFFORTS[GROK_DEFAULT_MODEL] }, expected_revision: null }, null, ENGINE_GROK);
      return true;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'config_revision_conflict' && owner.state.snapshot().table('clientConfigDocuments').by('engine', ENGINE_GROK).length) return false;
      throw error;
    }
  }

  stageKimiDefaults(ctx: OwnerMutationContext): void {
    if (ctx.draft.table('clientConfigDocuments').by('engine', ENGINE_KIMI).length) return;
    const rendered = this.clientConfig.render({ model: KIMI_DEFAULT_MODEL, reasoning_effort: KIMI_MODEL_DEFAULT_REASONING_EFFORTS[KIMI_DEFAULT_MODEL] }, ENGINE_KIMI);
    const now = new Date().toISOString();
    const values = { sha256: rendered.sha256, body: rendered.content, settings: rendered.settings as unknown as Record<string, unknown>, sourceHostId: null, engine: ENGINE_KIMI, createdAt: now, updatedAt: now };
    ctx.write(async tx => {
      const [inserted] = await tx.insert(clientConfigDocuments).values(values);
      ctx.draft.upsert('clientConfigDocuments', { ...values, id: Number(inserted.insertId) });
    });
  }

  async ensureKimiDefaults(): Promise<boolean> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    if (owner.state.snapshot().table('clientConfigDocuments').by('engine', ENGINE_KIMI).length) return false;
    try {
      await this.clientConfig.store({ settings: { model: KIMI_DEFAULT_MODEL, reasoning_effort: KIMI_MODEL_DEFAULT_REASONING_EFFORTS[KIMI_DEFAULT_MODEL] }, expected_revision: null }, null, ENGINE_KIMI);
      return true;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'config_revision_conflict' && owner.state.snapshot().table('clientConfigDocuments').by('engine', ENGINE_KIMI).length) return false;
      throw error;
    }
  }

  async get(engine: Engine): Promise<ModelDefaultsResponse> {
    const current = await this.clientConfig.adminFetch(engine);
    return this.effectiveResponse(engine, asRecord(current.settings));
  }

  private async effectiveResponse(engine: Engine, settings: Record<string, unknown>): Promise<ModelDefaultsResponse> {
    const policy = await readModelPolicy(this.db, engine);
    const entitlements = new Set(policy.entitlements);
    // A stored gated selection with a closed gate renders as its open fallback; the stored value is untouched.
    const stored = typeof settings.model === 'string' ? settings.model : null;
    const fallback = stored === null ? null : gatedModelFallback(engine, stored, entitlements);
    const base = responseFromSettings(engine, fallback ? { ...settings, model: fallback } : settings, entitlements);
    const response: ModelDefaultsResponse = {
      ...base,
      ...(engine === ENGINE_CLAUDE ? { entitlements: [...entitlements] } : {}),
      ...(fallback && stored ? { gated_fallback: { stored, rendered: base.model } } : {}),
    };
    if (!policy.latest_only) return response;
    const model = applyModelPolicy(policy, response.model);
    const entry = response.catalog.find(entry => entry.model === model)!;
    return { ...response, model, ...(model !== response.model ? { stored_model: response.model } : {}), reasoning_effort: response.reasoning_effort && entry.persistent_efforts.includes(response.reasoning_effort) ? response.reasoning_effort : entry.default_effort,
      catalog: response.catalog.filter(entry => policy.latest_models.includes(entry.model)) };
  }

  async set(engine: Engine, input: unknown, sourceHostId: number | null = null): Promise<ModelDefaultsResponse> {
    const update = parseUpdate(engine, input, engine === ENGINE_CLAUDE ? await this.entitlementsFor(engine, input) : NO_ENTITLEMENTS);
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.merge(engine, update, sourceHostId);
      } catch (error) {
        // Another save landed between the read and this one. Only the fields
        // named here are merged, so the fresh revision can be used as well.
        if (attempt === 5 || !(error instanceof ApiError) || error.code !== 'config_revision_conflict') throw error;
      }
    }
  }

  /**
   * The entitlements a Claude update is checked against: the open ones, plus
   * the gate of the stored model when the update names it unchanged. Re-saving
   * a stored Mythos default while its gate is closed (an effort change) keeps
   * it; choosing Mythos anew stays refused.
   */
  private async entitlementsFor(engine: Engine, input: unknown): Promise<ReadonlySet<ModelEntitlement>> {
    const open = await readModelEntitlements(this.db);
    const requested = input && typeof input === 'object' ? (input as Record<string, unknown>).model : undefined;
    const needed = typeof requested === 'string' ? modelEntitlement(engine, requested.trim()) : null;
    if (!needed || open.has(needed)) return open;
    const stored = asRecord((await this.clientConfig.adminFetch(engine)).settings).model;
    return typeof stored === 'string' && typeof requested === 'string' && stored === requested.trim() ? new Set([...open, needed]) : open;
  }

  private async merge(engine: Engine, update: ReturnType<typeof parseUpdate>, sourceHostId: number | null): Promise<ModelDefaultsResponse> {
    const current = await this.clientConfig.adminFetch(engine);
    const settings: Record<string, unknown> = {
      ...asRecord(current.settings),
      model: update.model,
    };

    if (engine === ENGINE_GROK || engine === ENGINE_KIMI) {
      delete settings.model_reasoning_effort;
      delete settings.effortLevel;
      settings.reasoning_effort = update.reasoningEffort;
      if (engine === ENGINE_KIMI) {
        const native = asRecord(settings.native_settings);
        const thinking = { ...asRecord(native.thinking) };
        if (Object.hasOwn(thinking, 'effort')) {
          // This API explicitly edits the structured control. Retire its old
          // native duplicate while retaining enabled/keep and all other JSON.
          delete thinking.effort;
          settings.native_settings = { ...native, thinking };
        }
      }
      // Older model/effort-only callers must retain the saved window.
      if (update.contextWindow !== undefined) settings.context_window = update.contextWindow;
    } else if (engine === ENGINE_CLAUDE) {
      delete settings.model_reasoning_effort;
      if (update.reasoningEffort === null) delete settings.effortLevel;
      else settings.effortLevel = update.reasoningEffort;
    } else {
      delete settings.effortLevel;
      if (update.reasoningEffort === null) delete settings.model_reasoning_effort;
      else settings.model_reasoning_effort = update.reasoningEffort;
    }

    const stored = await this.clientConfig.store(
      {
        settings,
        expected_revision: current.revision,
      },
      sourceHostId,
      engine,
      sourceHostId === null ? undefined : {
        hostId: sourceHostId, action: 'host.model_defaults.set', createdAt: new Date().toISOString(),
        details: JSON.stringify({ engine, model: update.model, reasoning_effort: update.reasoningEffort }),
      },
    );
    return this.effectiveResponse(engine, asRecord(stored.settings));
  }
}
