import type { Host } from '../../db/schema.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../util/engine.js';
import { claudeCanonicalModelId } from '../claude-models.js';
import { codexModelUpgradesForHost } from '../codex-model-support.js';
import {
  CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS,
  defaultCodexReasoningEffortForModel,
  modelEntry,
  normalizeClaudeEffortLevel,
  normalizeClaudeModel,
  normalizeReasoningEffort,
  normalizeReasoningEffortForModel,
  normalizeStoredCodexEffort,
  normalizeStoredModel,
} from '../config-normalizer.js';
import {
  GROK_DEFAULT_MODEL,
  GROK_MODEL_DEFAULT_REASONING_EFFORTS,
  normalizeGrokEffort,
  normalizeGrokModel,
} from '../grok-models.js';
import { KIMI_DEFAULT_MODEL, kimiRetiredContextWindow, normalizeKimiEffort, normalizeKimiModel } from '../kimi-models.js';
import { normalizeName } from './records.js';

// Per-host model and effort overrides, applied before normalization.

export function applyHostModelOverrides(
  settings: Record<string, unknown>,
  host: Host | null,
  engine: Engine = ENGINE_CODEX,
): Record<string, unknown> {
  if (!host) return settings;
  if (engine === ENGINE_GROK) {
    const out = { ...settings };
    const model =
      normalizeGrokModel(host.grokModelOverride) ?? normalizeGrokModel(out.model) ?? GROK_DEFAULT_MODEL;
    out.model = model;
    out.reasoning_effort =
      normalizeGrokEffort(host.grokReasoningEffortOverride, model) ??
      normalizeGrokEffort(out.reasoning_effort, model) ??
      GROK_MODEL_DEFAULT_REASONING_EFFORTS[model];
    return out;
  }
  if (engine === ENGINE_KIMI) {
    const out = { ...settings };
    const model =
      normalizeKimiModel(host.kimiModelOverride) ?? normalizeKimiModel(out.model) ?? KIMI_DEFAULT_MODEL;
    // A retired override (K3 256K) keeps its window when the fleet stored none.
    const retiredWindow = normalizeKimiModel(host.kimiModelOverride) ? kimiRetiredContextWindow(host.kimiModelOverride) : null;
    if (retiredWindow !== null && out.context_window == null) out.context_window = retiredWindow;
    out.model = model;
    const effort = normalizeKimiEffort(host.kimiReasoningEffortOverride, model);
    // Without an explicit host effort, preserve both the structured input and
    // native on/off for the stored normalizer; do not invent a root override.
    if (effort !== null) out.reasoning_effort = effort;
    return out;
  }
  // Claude reads model/effort overrides from the claude_* columns. Unlike
  // Codex, Claude has no profile layer, so the overrides apply at the root.
  if (engine === ENGINE_CLAUDE) {
    const out = { ...settings };
    const claudeModel = normalizeClaudeModel(host.claudeModelOverride ?? null);
    const effectiveModel = claudeModel ?? normalizeClaudeModel(out['model']);
    const explicitEffort = normalizeClaudeEffortLevel(
      host.claudeReasoningEffortOverride ?? null,
      effectiveModel,
    );
    if (claudeModel !== null) {
      out['model'] = claudeModel;
      const effortLevel =
        explicitEffort ??
        modelEntry(CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS, claudeCanonicalModelId(claudeModel)) ??
        null;
      if (effortLevel === null) delete out['effortLevel'];
      else out['effortLevel'] = effortLevel;
    } else if (explicitEffort !== null) {
      out['effortLevel'] = explicitEffort;
    }
    return out;
  }
  const out = { ...settings };
  const upgrades = codexModelUpgradesForHost(host);
  const rawModelOverride = host.modelOverride ?? null;
  const modelOverride = normalizeStoredModel(rawModelOverride, upgrades);
  const effectiveModel = modelOverride ?? normalizeStoredModel(out['model'], upgrades);
  const effortOverrideRaw = normalizeReasoningEffort(host.reasoningEffortOverride ?? null);
  const effortOverride =
    modelOverride !== null
      ? (normalizeStoredCodexEffort(effortOverrideRaw, rawModelOverride, upgrades) ??
        defaultCodexReasoningEffortForModel(modelOverride))
      : normalizeReasoningEffortForModel(effortOverrideRaw, effectiveModel);

  if (modelOverride !== null) out['model'] = modelOverride;
  if (effortOverride !== null) out['model_reasoning_effort'] = effortOverride;
  else if (modelOverride !== null) delete out['model_reasoning_effort'];

  const activeProfile = normalizeName(out['profile']);
  const profiles = Array.isArray(out['profiles']) ? out['profiles'] : null;
  if (activeProfile && profiles) {
    out['profiles'] = profiles.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const profile = { ...(entry as Record<string, unknown>) };
      if (normalizeName(profile['name']) !== activeProfile) return profile;
      const profileModel = modelOverride ?? normalizeStoredModel(profile['model'], upgrades) ?? effectiveModel;
      const profileEffort =
        modelOverride !== null
          ? effortOverride
          : normalizeReasoningEffortForModel(effortOverrideRaw, profileModel);
      if (modelOverride !== null) profile['model'] = modelOverride;
      if (profileEffort !== null) profile['model_reasoning_effort'] = profileEffort;
      else if (modelOverride !== null) delete profile['model_reasoning_effort'];
      return profile;
    });
  }
  return out;
}
