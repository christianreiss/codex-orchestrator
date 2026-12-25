import { describe, expect, it } from 'vitest';
import { ENGINES, type Engine } from '../../../src/util/engine.js';
import {
  MODEL_REGISTRY,
  acceptedModelIds,
  offeredModelIds,
  registryModels,
  upgradeMap,
} from '../../../src/services/model-registry/index.js';
import { CODEX_FORCED_UPGRADES_FROM } from '../../../src/services/model-registry/data.js';
import {
  CODEX_MODEL_DEFAULT_REASONING_EFFORTS,
  DEFAULT_CODEX_MODEL,
  LEGACY_MODEL_UPGRADES,
  MODEL_REASONING_EFFORTS,
  REASONING_EFFORTS,
  SUPPORTED_MODELS,
} from '../../../src/services/config-normalizer.js';
import { CODEX_MODEL_MIN_CLI_VERSIONS } from '../../../src/services/codex-model-capabilities.js';
import {
  CLAUDE_DEFAULT_MODEL,
  CLAUDE_LEGACY_MODEL_UPGRADES,
  CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS,
  CLAUDE_MODEL_LINES,
  CLAUDE_MODEL_METADATA,
  CLAUDE_MODEL_MIN_CLI_VERSIONS,
  CLAUDE_MODEL_REASONING_EFFORTS,
  CLAUDE_SUPPORTED_MODELS,
} from '../../../src/services/claude-models.js';
import { claudeSessionEfforts, claudeSupportsLegacyUserEffort } from '../../../src/services/claude-effort.js';
import {
  GROK_DEFAULT_MODEL,
  GROK_MODEL_DEFAULT_REASONING_EFFORTS,
  GROK_MODEL_REASONING_EFFORTS,
  GROK_SUPPORTED_MODELS,
} from '../../../src/services/grok-models.js';
import { KIMI_DEFAULT_MODEL, KIMI_SUPPORTED_MODELS, KIMI_MODEL_REASONING_EFFORTS, KIMI_MODEL_DEFAULT_REASONING_EFFORTS, normalizeKimiModel } from '../../../src/services/kimi-models.js';
import { modelTier, tierResolver } from '../../../src/services/model-tiers.js';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';
import { normalizeClaudeNativeSettings } from '../../../src/services/claude-native-settings.js';
import { modelDefaultsCatalog } from '../../../src/services/model-defaults.js';
import { buildModelPolicy } from '../../../src/services/model-policy.js';

/**
 * The registry is the only place a model is defined (docs/model-registry.md).
 * These invariants keep it internally consistent, and the "derived views"
 * block proves every legacy export is computed from it rather than kept beside it.
 */
const ALL_EFFORTS = new Set(REASONING_EFFORTS);

describe.each(ENGINES)('model registry invariants: %s', (engine: Engine) => {
  const entries = registryModels(engine);
  const ids = entries.map((entry) => entry.id);
  const upgrades = upgradeMap(engine);

  it('has unique ids, and no retired id or alias shadows a registered id', () => {
    expect(new Set(ids).size).toBe(ids.length);
    const accepted = new Set(acceptedModelIds(engine));
    for (const from of Object.keys(upgrades)) expect(accepted.has(from), `${from} is both registered and an upgrade source`).toBe(false);
    const sources = entries.flatMap((entry) => [...(entry.upgradesFrom ?? []), ...(entry.aliases ?? [])]);
    expect(new Set(sources).size, 'an upgrade source names two successors').toBe(sources.length);
  });

  it('upgrades only to accepted, non-gated models', () => {
    for (const [from, to] of Object.entries(upgrades)) {
      expect(acceptedModelIds(engine), `${from} -> ${to}`).toContain(to);
      expect(entries.find((entry) => entry.id === to)?.liveCatalogRequired, `${from} -> ${to} is unverified`).not.toBe(true);
    }
  });

  it('gives every model a tier, a known effort set and a default inside it', () => {
    for (const entry of entries) {
      expect([1, 2, 3, 4, 5], entry.id).toContain(entry.tier);
      expect(entry.label.trim(), entry.id).not.toBe('');
      expect(entry.family.trim(), entry.id).not.toBe('');
      for (const effort of [...entry.efforts, ...(entry.sessionEfforts ?? [])]) expect(ALL_EFFORTS.has(effort), `${entry.id}: ${effort}`).toBe(true);
      if (entry.defaultEffort === null) expect(entry.efforts, entry.id).toEqual([]);
      else expect(entry.efforts, entry.id).toContain(entry.defaultEffort);
      if (entry.minCliVersion !== undefined) expect(entry.minCliVersion, entry.id).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it('defaults to an active, verified model', () => {
    const fallback = entries.find((entry) => entry.id === MODEL_REGISTRY[engine].defaultModel);
    expect(fallback?.status).toBe('active');
    expect(fallback?.liveCatalogRequired).not.toBe(true);
  });

  it('lists every retired entry as some successor\'s upgrade source', () => {
    for (const entry of entries.filter((candidate) => candidate.status === 'retired')) {
      expect(Object.keys(upgrades), entry.id).toContain(entry.id);
    }
  });

  it('keeps one tier per Codex/Claude family', () => {
    if (engine === 'grok') return;
    const tiers = new Map(entries.map((entry) => [entry.family, entry.tier]));
    for (const entry of entries) expect(tiers.get(entry.family), entry.id).toBe(entry.tier);
  });

  it('resolves every model and alias to its registry tier', () => {
    for (const entry of entries) {
      expect(modelTier(engine, entry.id), entry.id).toBe(entry.tier);
      for (const alias of entry.aliases ?? []) expect(modelTier(engine, alias), alias).toBe(entry.tier);
    }
  });
});

describe('derived views equal the registry', () => {
  const table = <T>(engine: Engine, pick: (entry: ReturnType<typeof registryModels>[number]) => T | undefined) =>
    Object.fromEntries(registryModels(engine).flatMap((entry) => (pick(entry) === undefined ? [] : [[entry.id, pick(entry)]])));

  it('codex', () => {
    expect(SUPPORTED_MODELS).toEqual(acceptedModelIds('codex'));
    expect(MODEL_REASONING_EFFORTS).toEqual(table('codex', (entry) => entry.efforts));
    expect(CODEX_MODEL_DEFAULT_REASONING_EFFORTS).toEqual(table('codex', (entry) => entry.defaultEffort ?? undefined));
    expect(CODEX_MODEL_MIN_CLI_VERSIONS).toEqual(table('codex', (entry) => entry.minCliVersion));
    expect(DEFAULT_CODEX_MODEL).toBe(MODEL_REGISTRY.codex.defaultModel);
    expect(LEGACY_MODEL_UPGRADES).toEqual(upgradeMap('codex'));
    for (const from of CODEX_FORCED_UPGRADES_FROM) expect(LEGACY_MODEL_UPGRADES[from]).toBe(DEFAULT_CODEX_MODEL);
    expect(modelDefaultsCatalog('codex').map((entry) => entry.model)).toEqual(acceptedModelIds('codex'));
  });

  it('claude', () => {
    expect(CLAUDE_SUPPORTED_MODELS).toEqual(offeredModelIds('claude'));
    expect(CLAUDE_DEFAULT_MODEL).toBe(MODEL_REGISTRY.claude.defaultModel);
    expect(CLAUDE_MODEL_REASONING_EFFORTS).toEqual(table('claude', (entry) => entry.efforts));
    expect(CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS).toEqual(table('claude', (entry) => entry.defaultEffort));
    expect(CLAUDE_MODEL_MIN_CLI_VERSIONS).toEqual(table('claude', (entry) => entry.minCliVersion));
    expect(CLAUDE_LEGACY_MODEL_UPGRADES).toEqual(upgradeMap('claude'));
    for (const entry of registryModels('claude')) {
      expect(CLAUDE_MODEL_METADATA[entry.id as keyof typeof CLAUDE_MODEL_METADATA]?.displayName).toBe(`Claude ${entry.label}`);
      expect(CLAUDE_MODEL_LINES[entry.id as keyof typeof CLAUDE_MODEL_LINES]).toBe(entry.api?.line);
      expect(claudeSessionEfforts(entry.id)).toEqual([...(entry.sessionEfforts ?? [])]);
      expect(claudeSupportsLegacyUserEffort(entry.id)).toBe(entry.legacyUserEffort === true);
    }
  });

  it('kimi', () => {
    expect(KIMI_SUPPORTED_MODELS).toEqual(offeredModelIds('kimi'));
    expect(KIMI_DEFAULT_MODEL).toBe(MODEL_REGISTRY.kimi.defaultModel);
    expect(KIMI_MODEL_REASONING_EFFORTS).toEqual(table('kimi', entry => entry.efforts));
    expect(KIMI_MODEL_DEFAULT_REASONING_EFFORTS).toEqual(table('kimi', entry => entry.defaultEffort ?? undefined));
  });

  it('grok', () => {
    expect(GROK_SUPPORTED_MODELS).toEqual(offeredModelIds('grok'));
    expect(GROK_DEFAULT_MODEL).toBe(MODEL_REGISTRY.grok.defaultModel);
    expect(GROK_MODEL_REASONING_EFFORTS).toEqual(table('grok', (entry) => entry.efforts));
    expect(GROK_MODEL_DEFAULT_REASONING_EFFORTS).toEqual(table('grok', (entry) => entry.defaultEffort ?? undefined));
  });
});

describe('deprecated models (2026-11-28)', () => {
  it('drops GPT-5.6 Sol/Terra and Opus 4.5 from every offered list and heals them to the named successor', () => {
    const codexOffered = offeredModelIds('codex');
    const claudeOffered = offeredModelIds('claude');
    for (const gone of ['gpt-5.6-sol', 'gpt-5.6-terra']) expect(codexOffered).not.toContain(gone);
    for (const gone of ['claude-opus-4-5-20251101', 'claude-opus-4-5']) expect(claudeOffered).not.toContain(gone);
    expect(codexOffered).toContain('gpt-5.6-luna');
    expect(upgradeMap('codex')).toMatchObject({ 'gpt-5.6-sol': 'gpt-6.2-sol', 'gpt-5.6-terra': 'gpt-6.1-terra' });
    expect(upgradeMap('claude')).toMatchObject({ 'claude-opus-4-5-20251101': 'claude-opus-5-6', 'claude-opus-4-5': 'claude-opus-5-6' });
    // Opus 5.5 stays offered and is not itself a retired id.
    expect(claudeOffered).toContain('claude-opus-5-5');
    expect(Object.keys(upgradeMap('claude'))).not.toContain('claude-opus-5-5');
    expect(Object.keys(upgradeMap('codex'))).not.toContain('gpt-5.6-luna');
  });

  it('keeps a stored effort the successor supports and falls back to its default otherwise', () => {
    expect(normalizeSettings({ model: 'gpt-5.6-terra', model_reasoning_effort: 'ultra' })).toMatchObject({ model: 'gpt-6.1-terra', model_reasoning_effort: 'ultra' });
    expect(normalizeSettings({ model: 'gpt-5.6-sol' })).toMatchObject({ model: 'gpt-6.2-sol', model_reasoning_effort: 'low' });
    const opus = normalizeSettings({ model: 'claude-opus-4-5', effortLevel: 'high' }, { engine: 'claude' });
    expect(opus.model).toBe('claude-opus-5-6');
    expect(normalizeSettings({ model: 'claude-opus-4-5-20251101' }, { engine: 'claude' }).model).toBe('claude-opus-5-6');
    expect(normalizeSettings({ model: 'claude-opus-5-5', effortLevel: 'high' }, { engine: 'claude' })).toMatchObject({ model: 'claude-opus-5-5', effortLevel: 'high' });
    expect(normalizeClaudeNativeSettings({ modelSettings: { 'claude-opus-4-5-20251101': { effortLevel: 'high' } } }))
      .toEqual({ modelSettings: { 'claude-opus-5-6': { effortLevel: 'high' } } });
  });

  it('ignores a tier placement stored for a removed id', () => {
    const resolver = tierResolver(JSON.stringify({ claude: { 'claude-opus-4-5-20251101': 1 } }));
    expect(resolver.tier('claude', 'claude-opus-5-6')).toBe(4);
    expect(resolver.tier('claude', 'claude-opus-5-5')).toBe(4);
  });
});

describe('Kimi K3.2 Flash (2026-12-21)', () => {
  it('is offered at Tier 2 with its published efforts, capabilities and window', () => {
    expect(registryModels('kimi').find((entry) => entry.id === 'k3.2-flash')).toMatchObject({
      label: 'K3.2 Flash', tier: 2, status: 'active', efforts: ['low', 'high', 'max'], defaultEffort: 'high',
      kimiCapabilities: ['thinking', 'always_thinking', 'image_in', 'video_in', 'tool_use'],
    });
    expect(modelDefaultsCatalog('kimi').find((entry) => entry.model === 'k3.2-flash')).toMatchObject({
      persistent_efforts: ['low', 'high', 'max'], default_effort: 'high', default_context_window: 1_048_576,
    });
    expect(modelTier('kimi', 'k3.2-flash')).toBe(2);
  });

  it('is its own family: latest-only neither replaces it nor moves another model to it', () => {
    const { latest_models, replacements } = buildModelPolicy('kimi', true);
    expect(latest_models).toContain('k3.2-flash');
    for (const id of KIMI_SUPPORTED_MODELS) expect(replacements[id]).toBe(id);
  });
});

describe('retired Kimi K3 and K3 256K', () => {
  it('leaves every offered list, tier row and family, and heals both to K3.1 Pro', () => {
    for (const gone of ['k3', 'k3-256k']) {
      expect(KIMI_SUPPORTED_MODELS).not.toContain(gone);
      expect(modelDefaultsCatalog('kimi').map((entry) => entry.model)).not.toContain(gone);
      expect(KIMI_MODEL_REASONING_EFFORTS).not.toHaveProperty(gone);
      expect(normalizeKimiModel(gone)).toBe('k3.1-pro');
      expect(modelTier('kimi', gone)).toBeNull();
    }
    expect(upgradeMap('kimi')).toEqual({ k3: 'k3.1-pro', 'k3-256k': 'k3.1-pro' });
    expect(registryModels('kimi').map((entry) => entry.family)).not.toContain('k3');
  });

  it('ignores a tier placement stored for a retired Kimi id', () => {
    expect(tierResolver(JSON.stringify({ kimi: { k3: 5 } })).tier('kimi', 'k3.1-pro')).toBe(3);
  });
});

describe('registry snapshot', () => {
  it('records every model change for review', () => {
    // One line per model: a model change is this snapshot diff plus data.ts.
    const summary = Object.fromEntries(ENGINES.map((engine) => [engine, {
      default: MODEL_REGISTRY[engine].defaultModel,
      models: registryModels(engine).map((entry) => [
        entry.id, entry.status, `tier ${entry.tier}`, entry.efforts.join('|') || '-', entry.defaultEffort ?? '-',
        ...(entry.minCliVersion ? [`cli>=${entry.minCliVersion}`] : []),
        ...(entry.liveCatalogRequired ? ['live-catalog'] : []),
        ...(entry.kimiCapabilities ? [`capabilities=${entry.kimiCapabilities.join('|')}`] : []),
      ].join(' ')),
      upgrades: upgradeMap(engine),
    }]));
    expect(summary).toMatchSnapshot();
  });
});
