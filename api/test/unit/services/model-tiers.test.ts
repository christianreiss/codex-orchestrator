import { describe, expect, it } from 'vitest';
import {
  buildModelTierTable,
  modelTier,
  modelTierCatalog,
  tierResolver,
  validateModelTierOverrides,
  serializeModelTierOverrides,
  ENGINE_VENDOR,
  renderModelTierGuidance,
  renderSubagentModelGuidance,
} from '../../../src/services/model-tiers.js';
import { buildModelPolicy } from '../../../src/services/model-policy.js';
import { SUPPORTED_MODELS } from '../../../src/services/config-normalizer.js';
import { CLAUDE_SUPPORTED_MODELS } from '../../../src/services/claude-models.js';
import { KIMI_SUPPORTED_MODELS } from '../../../src/services/kimi-models.js';
import { GROK_SUPPORTED_MODELS } from '../../../src/services/grok-models.js';
import { registryModels } from '../../../src/services/model-registry/index.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINES } from '../../../src/util/engine.js';

it('guides model selection in both directions and preserves the underclassed fallback', () => {
  const table = buildModelTierTable([ENGINE_CODEX], { codex: ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra'] });
  const guidance = renderSubagentModelGuidance(table, ENGINE_CODEX);
  expect(guidance).toContain('stronger or lighter model');
  expect(guidance).toContain('Quality comes first');
  expect(guidance).toContain('`gpt-6-astra`');
  expect(guidance).toContain('`gpt-6.1-terra`');
  const configured = { engine: ENGINE_CODEX, model: 'gpt-6.1-terra' };
  expect(renderModelTierGuidance(table, configured, true)).toContain('delegate the assignment to that model');
  expect(renderModelTierGuidance(table, configured, false)).not.toContain('delegate the assignment to that model');
});

describe('modelTier', () => {
  // A catalog addition without a tier must fail here, not vanish from guidance.
  it.each([
    [ENGINE_CODEX, SUPPORTED_MODELS],
    [ENGINE_CLAUDE, CLAUDE_SUPPORTED_MODELS],
    [ENGINE_GROK, GROK_SUPPORTED_MODELS],
    [ENGINE_KIMI, KIMI_SUPPORTED_MODELS],
  ] as const)('assigns a tier to every supported %s model', (engine, models) => {
    for (const model of models) expect(modelTier(engine, model), `${engine}/${model}`).not.toBeNull();
  });

  it.each([
    [ENGINE_CLAUDE, 'claude-haiku-5-5', 1],
    [ENGINE_CLAUDE, 'claude-sonnet-5', 3],
    [ENGINE_CLAUDE, 'claude-opus-5-5[1m]', 4],
    [ENGINE_CLAUDE, 'opus', 4],
    [ENGINE_CLAUDE, 'claude-fable-5-1', 5],
    [ENGINE_CLAUDE, 'claude-fable-5-2', 5],
    [ENGINE_CODEX, 'gpt-6-luna', 1],
    [ENGINE_CODEX, 'gpt-5.6-terra', 2],
    [ENGINE_CODEX, 'gpt-6.1-terra', 2],
    [ENGINE_CODEX, 'gpt-6.2-sol', 3],
    [ENGINE_CODEX, 'gpt-6.1-sol', 3],
    [ENGINE_CODEX, 'gpt-6-astra', 5],
    [ENGINE_GROK, 'grok-4.5', 1],
    [ENGINE_GROK, 'grok-4.6', 2],
    [ENGINE_GROK, 'grok-4.7-build-fast', 2],
    [ENGINE_GROK, 'grok-4.7', 2],
  ] as const)('%s %s is Tier %d', (engine, model, tier) => {
    expect(modelTier(engine, model)).toBe(tier);
  });

  it('returns null for unknown or custom ids', () => {
    expect(modelTier(ENGINE_CODEX, 'my-local-llm')).toBeNull();
    expect(modelTier(ENGINE_CLAUDE, 'claude-mythos-1')).toBeNull();
    expect(modelTier(ENGINE_GROK, 'grok-9')).toBeNull();
    expect(modelTier(ENGINE_CODEX, null)).toBeNull();
  });
});

describe('every registry model identifies itself', () => {
  // The greeting and the tier check both read the configured model; each
  // registry id and alias must resolve to its own tier and be named verbatim.
  it.each(ENGINES.map((engine) => [engine] as const))('%s: ids, aliases and variants resolve to the registry tier', (engine) => {
    const models = registryModels(engine);
    expect(models.length).toBeGreaterThan(0);
    for (const entry of models) {
      const ids = [entry.id, ...(entry.aliases ?? [])];
      if (engine === ENGINE_CLAUDE) ids.push(`${entry.id}[1m]`);
      for (const id of ids) {
        expect(modelTier(engine, id), `${engine}/${id}`).toBe(entry.tier);
        const text = renderModelTierGuidance([], { engine, model: id });
        expect(text).toContain(`configured ${engine} model is \`${id}\` (Tier ${entry.tier})`);
        expect(text).toContain(`von ${ENGINE_VENDOR[engine]} `);
      }
    }
  });

  it('keeps labels distinct and family names usable for the greeting', () => {
    for (const engine of ENGINES) {
      const models = registryModels(engine);
      expect(new Set(models.map((entry) => entry.id)).size).toBe(models.length);
      expect(new Set(models.map((entry) => entry.label)).size, `${engine} labels`).toBe(models.length);
      for (const entry of models) expect(entry.family, `${engine}/${entry.id}`).toMatch(/^[a-z][a-z0-9-]*$/);
    }
  });
});

describe('buildModelTierTable', () => {
  const latest = Object.fromEntries(ENGINES.map((engine) => [engine, buildModelPolicy(engine).latest_models]));

  it('lists only the latest models of the active engines in canonical order', () => {
    const table = buildModelTierTable([ENGINE_GROK, ENGINE_CLAUDE], latest);
    expect(table.flatMap((row) => row.models.map((entry) => entry.engine))).not.toContain(ENGINE_CODEX);
    expect(table.find((row) => row.tier === 2)?.models).toEqual([
      { engine: ENGINE_GROK, model: 'grok-4.7' },
      { engine: ENGINE_GROK, model: 'grok-4.7-build-fast' },
    ]);
    expect(table.find((row) => row.tier === 3)?.models).toEqual([
      { engine: ENGINE_CLAUDE, model: 'claude-sonnet-5-5' },
    ]);
    expect(table.find((row) => row.tier === 4)?.models).toEqual([
      { engine: ENGINE_CLAUDE, model: 'claude-opus-5-5' },
    ]);
    expect(table.flatMap((row) => row.models.map((entry) => entry.model))).not.toContain('grok-4.6');
  });

  it('recommends Sol 6.2 in the rendered Model Class Check without changing the configured older Sol identity', () => {
    const table = buildModelTierTable([ENGINE_CODEX], latest);
    expect(table.find(row => row.tier === 3)?.models).toEqual([{ engine: ENGINE_CODEX, model: 'gpt-6.2-sol' }]);
    const guidance = renderModelTierGuidance(table, { engine: ENGINE_CODEX, model: 'gpt-6.1-sol' });
    expect(guidance).toContain('`gpt-6.2-sol`');
    expect(guidance).toContain('configured codex model is `gpt-6.1-sol` (Tier 3)');
  });

  it('drops the retired K3 and K3 256K from the rendered Kimi Model Class Check (2026-12-18)', () => {
    const table = buildModelTierTable([ENGINE_KIMI], latest);
    const models = table.flatMap((row) => row.models.map((entry) => entry.model));
    expect(models).toContain('k3.1-pro');
    expect(models).not.toContain('k3');
    expect(models).not.toContain('k3-256k');
    const guidance = renderModelTierGuidance(table, { engine: ENGINE_KIMI, model: 'k3.1-pro' });
    expect(guidance).not.toMatch(/`k3(?:-256k)?`/);
    expect(guidance).toContain('configured kimi model is `k3.1-pro` (Tier 3)');
  });

  it('omits empty tiers', () => {
    const table = buildModelTierTable([ENGINE_GROK], latest);
    expect(table.map((row) => row.tier)).toEqual([2]);
    expect(buildModelTierTable([], latest)).toEqual([]);
  });
});

describe('renderModelTierGuidance', () => {
  const table = buildModelTierTable([ENGINE_CODEX], { codex: ['gpt-6-luna', 'gpt-6-astra'] });

  it('names the configured model and its tier', () => {
    const text = renderModelTierGuidance(table, { engine: ENGINE_CODEX, model: 'gpt-6-astra' });
    expect(text).toContain("configured codex model is `gpt-6-astra` (Tier 5)");
    expect(text).toContain('| 1 | ');
    expect(text).toContain('`gpt-6-luna`');
    expect(text).toContain('| 2 | ');
    expect(text).toContain('None available');
    expect(text).toContain('`Underclassed: Tier <n> required');
    // A one-tier gap is a self-rating too fuzzy to stop on; only two or more stop.
    expect(text).toMatch(/\*\*Task one tier above yours:\*\* report and proceed/);
    expect(text).toMatch(/\*\*Task two or more tiers above yours:\*\* stop before scouting or planning/);
    expect(text).not.toContain('Overclassed');
    // An explicit operator instruction outranks fleet policy; the stop must say so.
    expect(text).toContain('explicit operator override acknowledging this mismatch');
    expect(text).toContain('Call `agent_self` and use `session_model.id`');
    expect(text).toContain('The host model is only a default.');
    expect(text).toContain('selecting a model or assigning the task is not an override');
    expect(text).toContain('state that the session model is unknown and proceed');
  });

  it.each([[ENGINE_CODEX, 'OpenAI'], [ENGINE_CLAUDE, 'Anthropic'], [ENGINE_GROK, 'xAI'], [ENGINE_KIMI, 'MoonshotAI']])(
    'greets with the real vendor of %s and no fixed name or model', (engine, vendor) => {
      const text = renderModelTierGuidance([], { engine, model: null });
      expect(text).toContain(`Hey, ich bin <launch name> von ${vendor} und bin ein <model family> (Tier <n>).`);
      expect(text).toContain('not after resume');
      expect(text).toContain('never guess');
      expect(text).not.toContain('Lisa');
      expect(ENGINE_VENDOR[engine]).toBe(vendor);
    });

  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI])('keeps all task definitions with only one available %s model', (engine) => {
    const models = { codex: 'gpt-6-luna', claude: 'claude-haiku-5-5', grok: 'grok-4.7', kimi: 'k3.1-pro' };
    const text = renderModelTierGuidance(
      buildModelTierTable([engine], { [engine]: [models[engine]] }), { engine, model: models[engine] },
    );
    for (const tier of [1, 2, 3, 4, 5]) expect(text).toContain(`| ${tier} |`);
    expect(text).not.toContain('Whole-stack cleanup assessment is Tier 4');
    expect(text).toContain('takes the tier of the decisions it feeds');
    expect(text).toContain('`scout and prepare`');
    expect(text).toContain('stop before scouting or planning');
    expect(text).toContain('if none fits, say so');
  });

  it('falls back to self-identification for unpinned or unknown models', () => {
    expect(renderModelTierGuidance(table, { engine: ENGINE_CLAUDE, model: null }))
      .toContain('No claude model is pinned for this host.');
    expect(renderModelTierGuidance(table, { engine: ENGINE_CODEX, model: 'my-local-llm' }))
      .toContain('which has no fleet tier');
  });
});

describe('a new family member inherits the operator placement of its family (feedback 46fa07a1)', () => {
  const placed = (value: unknown) => tierResolver(JSON.stringify(value));
  const astra = { codex: { 'gpt-6.2-astra': 4, 'gpt-6-astra': 4 } };

  it('puts a model newer than every placed member at the placed tier, in the rendered table', () => {
    const resolver = placed(astra);
    expect(resolver.tier(ENGINE_CODEX, 'gpt-6.3-astra')).toBe(4);
    const latest = buildModelPolicy('codex', true).latest_models;
    const table = buildModelTierTable([ENGINE_CODEX], { codex: latest }, resolver);
    expect(table.find((row) => row.tier === 4)?.models.map((entry) => entry.model)).toContain('gpt-6.3-astra');
    expect(table.find((row) => row.tier === 5)?.models.map((entry) => entry.model) ?? []).not.toContain('gpt-6.3-astra');
    const guidance = renderModelTierGuidance(table, { engine: ENGINE_CODEX, model: 'gpt-6.3-astra', tier: resolver.tier(ENGINE_CODEX, 'gpt-6.3-astra') });
    expect(guidance).toContain('(Tier 4)');
  });

  it('lets an explicit placement of the new model win and ignores families without a placement', () => {
    expect(placed({ codex: { ...astra.codex, 'gpt-6.3-astra': 5 } }).tier(ENGINE_CODEX, 'gpt-6.3-astra')).toBe(5);
    expect(placed({ codex: { 'gpt-6.2-sol': 2 } }).tier(ENGINE_CODEX, 'gpt-6.3-astra')).toBe(5);
    expect(tierResolver(null).tier(ENGINE_CODEX, 'gpt-6.3-astra')).toBe(5);
  });

  it('does not inherit when the older placements disagree, or into a model older than the placed one', () => {
    expect(placed({ codex: { 'gpt-6.2-astra': 4, 'gpt-6-astra': 3 } }).tier(ENGINE_CODEX, 'gpt-6.3-astra')).toBe(5);
    expect(placed({ codex: { 'gpt-6.2-astra': 4 } }).tier(ENGINE_CODEX, 'gpt-6-astra')).toBe(5);
  });

  it('works for Claude and leaves engines without versioned families alone', () => {
    expect(placed({ claude: { 'claude-opus-5': 3 } }).tier(ENGINE_CLAUDE, 'claude-opus-5-5')).toBe(3);
    expect(placed({ grok: { 'grok-4.5': 3 } }).tier(ENGINE_GROK, 'grok-4.7')).toBe(2);
  });

  it('names the model the inherited placement came from in the console catalog', () => {
    const entry = (resolver: ReturnType<typeof tierResolver>, id: string) => modelTierCatalog(resolver).find((candidate) => candidate.id === id)!;
    expect(entry(placed(astra), 'gpt-6.3-astra')).toMatchObject({ default_tier: 5, tier: 4, inherited_from: { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' } });
    expect(entry(placed(astra), 'gpt-6.2-astra').inherited_from).toBeNull();
    expect(entry(placed({ codex: { ...astra.codex, 'gpt-6.3-astra': 5 } }), 'gpt-6.3-astra')).toMatchObject({ tier: 5, inherited_from: null });
  });

  it('stores a pin back to the registry default only where the model would inherit another tier', () => {
    const stored = (tiers: unknown) => serializeModelTierOverrides(validateModelTierOverrides(tiers).overrides);
    // Left out of the write: inherited, nothing stored for it.
    expect(stored({ codex: astra.codex })).toBe('{"codex":{"gpt-6.2-astra":4,"gpt-6-astra":4}}');
    // Sent at the registry default while it would inherit 4: the operator's pin.
    const pinned = stored({ codex: { ...astra.codex, 'gpt-6.3-astra': 5 } });
    expect(pinned).toBe('{"codex":{"gpt-6.3-astra":5,"gpt-6.2-astra":4,"gpt-6-astra":4}}');
    expect(placed(JSON.parse(pinned)).tier(ENGINE_CODEX, 'gpt-6.3-astra')).toBe(5);
    // Without a placed family the default is the default: nothing stored.
    expect(stored({ codex: { 'gpt-6.3-astra': 5, 'gpt-6.2-sol': 3 } })).toBe('{}');
    // A move to the tier it would inherit anyway stays the operator's own placement.
    expect(stored({ codex: { ...astra.codex, 'gpt-6.3-astra': 4 } })).toBe('{"codex":{"gpt-6.3-astra":4,"gpt-6.2-astra":4,"gpt-6-astra":4}}');
  });
});
