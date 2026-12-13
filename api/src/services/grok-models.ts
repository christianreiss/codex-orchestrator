/**
 * Grok Build subscription catalog service. The model list itself lives in the
 * fleet model registry with its evidence; API-key catalog IDs are separate.
 */
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { setOwnedModelEnabled } from './model-availability.js';
import { SettingsService } from './settings.js';
import type { Database } from '../db/client.js';
import { ApiError } from '../http/errors.js';
import { MODEL_REGISTRY, modelTable, offeredModelIds, type GrokModel } from './model-registry/index.js';
/** Defaults, ids and efforts come from the fleet model registry (`model-registry/data.ts`). */
export const GROK_DEFAULT_MODEL = MODEL_REGISTRY.grok.defaultModel as GrokModel;
export const GROK_SUPPORTED_MODELS = offeredModelIds('grok') as readonly GrokModel[];
export type { GrokModel } from './model-registry/index.js';
export const GROK_MODEL_REASONING_EFFORTS = modelTable('grok', (entry) => entry.efforts) as Record<GrokModel, readonly string[]>;
export const GROK_MODEL_DEFAULT_REASONING_EFFORTS = modelTable('grok', (entry) => entry.defaultEffort ?? undefined) as Record<GrokModel, string>;
export const GROK_MODEL_CONTEXT_TOKENS = 500_000;
/** Native subscription catalog windows (Grok Build 1.0.46, 2026-10-03). */
export const GROK_CONTEXT_WINDOWS = [256_000, 500_000] as const;
export const GROK_DEFAULT_CONTEXT_WINDOW = 256_000;

export function normalizeGrokContextWindow(value: unknown): number | null {
  return typeof value === 'number' && (GROK_CONTEXT_WINDOWS as readonly number[]).includes(value)
    ? value : null;
}

export function normalizeGrokModel(value: unknown): GrokModel | null {
  return typeof value === 'string' && (GROK_SUPPORTED_MODELS as readonly string[]).includes(value.trim())
    ? value.trim() as GrokModel : null;
}

export function normalizeGrokEffort(value: unknown, model: unknown = GROK_DEFAULT_MODEL): string | null {
  const selected = normalizeGrokModel(model) ?? GROK_DEFAULT_MODEL;
  return typeof value === 'string' && GROK_MODEL_REASONING_EFFORTS[selected].includes(value.trim())
    ? value.trim() : null;
}

export function createGrokModelsService(db: Database) {
  async function disabledSet() {
    const owner=ownerRuntimeFor(db);owner.assertOwner();return new Set((owner.state.snapshot().setting('grok_models_disabled')??'').split(',').filter(Boolean));
  }
  async function catalog() {
    const disabled = await disabledSet();
    return GROK_SUPPORTED_MODELS.map(id => ({ id, enabled: !disabled.has(id), ownedBy: 'xai' as const }));
  }
  return {
    supportedModels: () => GROK_SUPPORTED_MODELS,
    disabledSet,
    catalog,
    async setEnabled(model: GrokModel, enabled: boolean) {
      return setOwnedModelEnabled(db,'grok_models_disabled',model,enabled);
    },
    async resolveRequestedModel(value: unknown): Promise<GrokModel> {
      const defaultRequested = value === undefined || value === null || value === '';
      const saved = defaultRequested ? await new SettingsService(db).getString('grok_default_model') : null;
      const model = defaultRequested ? normalizeGrokModel(saved) ?? GROK_DEFAULT_MODEL : normalizeGrokModel(value);
      if (!model) throw new ApiError('Unsupported Grok model', { status: 404, code: 'model_not_found', param: 'model' });
      if ((await disabledSet()).has(model)) throw new ApiError('Grok model is disabled', { status: 403, code: 'model_disabled', param: 'model' });
      return model;
    },
    async modelsResponse() {
      return { object: 'list' as const, data: (await catalog()).filter(m => m.enabled).map(m => ({ id: m.id, object: 'model' as const, created: 1790812800, owned_by: 'xai' })) };
    },
  };
}
