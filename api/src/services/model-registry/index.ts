/**
 * Read-only views over the fleet model registry (`./data.ts`). The legacy
 * modules (`config-normalizer`, `codex-model-*`, `claude-models`, `grok-models`,
 * `claude-effort`, `model-tiers`) re-export their historical names from these
 * views, so nothing below is hand-maintained. See docs/model-registry.md.
 */
import type { Engine } from '../../util/engine.js';
import {
  CLAUDE_DEFAULT_MODEL,
  CLAUDE_MODELS,
  CODEX_DEFAULT_MODEL,
  CODEX_FORCED_UPGRADES_FROM,
  CODEX_MODELS,
  GROK_DEFAULT_MODEL,
  GROK_MODELS,
  KIMI_MODELS,
  KIMI_DEFAULT_MODEL,
} from './data.js';
import type { EngineRegistry, ModelEntitlement, ModelEntry } from './types.js';

export type { ClaudeModelLine, ModelEntitlement, ModelEntry, ModelTier } from './types.js';
export { CODEX_DEFAULT_EFFORT } from './data.js';

export type ClaudeModel = (typeof CLAUDE_MODELS)[number]['id'];
export type GrokModel = (typeof GROK_MODELS)[number]['id'];
export type KimiModel = (typeof KIMI_MODELS)[number]['id'];

export const MODEL_REGISTRY: Readonly<Record<Engine, EngineRegistry>> = {
  codex: { models: CODEX_MODELS, defaultModel: CODEX_DEFAULT_MODEL },
  claude: { models: CLAUDE_MODELS, defaultModel: CLAUDE_DEFAULT_MODEL },
  grok: { models: GROK_MODELS, defaultModel: GROK_DEFAULT_MODEL },
  kimi: { models: KIMI_MODELS, defaultModel: KIMI_DEFAULT_MODEL },
};

/** Every registered entry of an engine, in canonical order, whatever its status. */
export function registryModels(engine: Engine): readonly ModelEntry[] {
  return MODEL_REGISTRY[engine].models;
}

/** Ids the fleet accepts (active + deprecated), in canonical order. */
export function acceptedModelIds(engine: Engine): string[] {
  return registryModels(engine).filter((entry) => entry.status !== 'retired').map((entry) => entry.id);
}

const NO_ENTITLEMENTS: ReadonlySet<ModelEntitlement> = new Set();

/**
 * Ids the fleet offers in pickers and catalogs (active only), in canonical
 * order. An account-gated model (`entitlement`) is offered only when the caller
 * passes the entitlement as open; the static views never do.
 */
export function offeredModelIds(engine: Engine, entitlements: ReadonlySet<ModelEntitlement> = NO_ENTITLEMENTS): string[] {
  return registryModels(engine)
    .filter((entry) => entry.status === 'active' && (!entry.entitlement || entitlements.has(entry.entitlement)))
    .map((entry) => entry.id);
}

/** The entitlement an id needs (exact registry id), or null for an ungated or unknown id. */
export function registryEntitlement(engine: Engine, id: string): ModelEntitlement | null {
  return registryEntry(engine, id)?.entitlement ?? null;
}

/** Exact registry entry for an id (no alias or upgrade resolution). */
export function registryEntry(engine: Engine, id: string): ModelEntry | undefined {
  return registryModels(engine).find((entry) => entry.id === id);
}

export function liveCatalogRequired(engine: Engine, id: string): boolean {
  return registryEntry(engine, id)?.liveCatalogRequired === true;
}

/** Per-id table of one field over the accepted models. */
export function modelTable<T>(engine: Engine, pick: (entry: ModelEntry) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const entry of registryModels(engine)) {
    if (entry.status === 'retired') continue;
    const value = pick(entry);
    if (value !== undefined) out[entry.id] = value;
  }
  return out;
}

/**
 * Retired id -> successor, plus active aliases -> canonical id. Codex ids with
 * no named successor follow the fleet default (`CODEX_FORCED_UPGRADES_FROM`).
 */
export function upgradeMap(engine: Engine): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of registryModels(engine)) {
    if (entry.status === 'retired') continue;
    for (const from of entry.upgradesFrom ?? []) out[from] = entry.id;
  }
  if (engine === 'codex') for (const from of CODEX_FORCED_UPGRADES_FROM) out[from] = MODEL_REGISTRY.codex.defaultModel;
  for (const entry of registryModels(engine)) {
    if (entry.status === 'retired') continue;
    for (const alias of entry.aliases ?? []) out[alias] = entry.id;
  }
  return out;
}

