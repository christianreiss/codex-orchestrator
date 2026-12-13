import { describe, expect, it, vi } from 'vitest';
import type { ModelEntry } from '../../../src/services/model-registry/index.js';

// Stand-ins for models added to the registry after 0.9.255: only those inherit
// their family's placement (feedback 46fa07a1).
const ADDED: Record<string, ModelEntry> = {
  codex: { id: 'gpt-6.4-astra', label: 'GPT-6.4 Astra', family: 'astra', tier: 5, status: 'active' } as ModelEntry,
  claude: { id: 'claude-opus-6', label: 'Opus 6', family: 'opus', tier: 4, status: 'active' } as ModelEntry,
};
vi.mock('../../../src/services/model-registry/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/model-registry/index.js')>();
  return { ...real, registryModels: (engine: string) => (ADDED[engine] ? [ADDED[engine], ...real.registryModels(engine as never)] : real.registryModels(engine as never)) };
});

const { buildModelTierTable, modelTierCatalog, renderModelTierGuidance, serializeModelTierOverrides, tierResolver, validateModelTierOverrides } =
  await import('../../../src/services/model-tiers.js');
const { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK } = await import('../../../src/util/engine.js');

describe('a model registered after 0.9.255 inherits the placement of its family (feedback 46fa07a1)', () => {
  const placed = (value: unknown) => tierResolver(JSON.stringify(value));
  // Every existing Astra placed at Tier 4, GPT-6.3 Astra included.
  const astra = { codex: { 'gpt-6.3-astra': 4, 'gpt-6.2-astra': 4, 'gpt-6-astra': 4 } };

  it('puts the new model at the placed tier, in the rendered table and the guidance', () => {
    const resolver = placed(astra);
    expect(resolver.tier(ENGINE_CODEX, 'gpt-6.4-astra')).toBe(4);
    const table = buildModelTierTable([ENGINE_CODEX], { codex: ['gpt-6.4-astra', 'gpt-6.3-astra'] }, resolver);
    expect(table.find((row) => row.tier === 4)?.models.map((entry) => entry.model)).toEqual(['gpt-6.4-astra', 'gpt-6.3-astra']);
    const guidance = renderModelTierGuidance(table, { engine: ENGINE_CODEX, model: 'gpt-6.4-astra', tier: resolver.tier(ENGINE_CODEX, 'gpt-6.4-astra') });
    expect(guidance).toContain('(Tier 4)');
  });

  // An existing member without a placement counts at the tier it keeps, as if the
  // upgrade had pinned it there, so a placement of only some members is mixed.
  it('counts an unplaced existing member at its own tier, so placing only older members is mixed', () => {
    const resolver = placed({ codex: { 'gpt-6.2-astra': 4, 'gpt-6-astra': 4 } });
    expect(resolver.tier(ENGINE_CODEX, 'gpt-6.3-astra')).toBe(5);
    expect(resolver.tier(ENGINE_CODEX, 'gpt-6.4-astra')).toBe(5);
    expect(modelTierCatalog(resolver).find((entry) => entry.id === 'gpt-6.4-astra')).toMatchObject({ tier: 5, inherited_from: null });
  });

  it('leaves a new Opus at its tier when only an old Opus was moved, and inherits once every Opus is placed', () => {
    expect(placed({ claude: { 'claude-opus-4-6': 3 } }).tier(ENGINE_CLAUDE, 'claude-opus-6')).toBe(4);
    const all = { 'claude-opus-5-5': 3, 'claude-opus-5': 3, 'claude-opus-4-8': 3, 'claude-opus-4-7': 3, 'claude-opus-4-6': 3 };
    expect(placed({ claude: all }).tier(ENGINE_CLAUDE, 'claude-opus-6')).toBe(3);
    expect(placed({ grok: { 'grok-4.5': 3 } }).tier(ENGINE_GROK, 'grok-4.7')).toBe(2);
  });

  it('inherits nothing without a placement in the family, even when the existing members agree', () => {
    expect(tierResolver(null).tier(ENGINE_CODEX, 'gpt-6.4-astra')).toBe(5);
    expect(placed({ codex: { 'gpt-6.2-sol': 2 } }).tier(ENGINE_CODEX, 'gpt-6.4-astra')).toBe(5);
  });

  it('lets an explicit placement of the new model win', () => {
    expect(placed({ codex: { ...astra.codex, 'gpt-6.4-astra': 5 } }).tier(ENGINE_CODEX, 'gpt-6.4-astra')).toBe(5);
  });

  it('does not inherit when the older placements disagree', () => {
    expect(placed({ codex: { 'gpt-6.3-astra': 4, 'gpt-6.2-astra': 4, 'gpt-6-astra': 3 } }).tier(ENGINE_CODEX, 'gpt-6.4-astra')).toBe(5);
  });

  it('names the model the inherited placement came from in the console catalog', () => {
    const entry = (resolver: ReturnType<typeof tierResolver>, id: string) => modelTierCatalog(resolver).find((candidate) => candidate.id === id)!;
    expect(entry(placed(astra), 'gpt-6.4-astra')).toMatchObject({ default_tier: 5, tier: 4, inherited_from: { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' } });
    expect(entry(placed(astra), 'gpt-6.3-astra')).toMatchObject({ tier: 4, inherited_from: null });
    expect(entry(placed({ codex: { ...astra.codex, 'gpt-6.4-astra': 5 } }), 'gpt-6.4-astra')).toMatchObject({ tier: 5, inherited_from: null });
  });

  it('stores a pin back to the registry default only where the new model would inherit another tier', () => {
    const stored = (tiers: unknown) => serializeModelTierOverrides(validateModelTierOverrides(tiers).overrides);
    expect(stored({ codex: astra.codex })).toBe('{"codex":{"gpt-6.3-astra":4,"gpt-6.2-astra":4,"gpt-6-astra":4}}');
    const pinned = stored({ codex: { ...astra.codex, 'gpt-6.4-astra': 5 } });
    expect(pinned).toBe('{"codex":{"gpt-6.4-astra":5,"gpt-6.3-astra":4,"gpt-6.2-astra":4,"gpt-6-astra":4}}');
    expect(placed(JSON.parse(pinned)).tier(ENGINE_CODEX, 'gpt-6.4-astra')).toBe(5);
    // No inheritance to pin against: the default is the default, nothing stored.
    expect(stored({ codex: { 'gpt-6.4-astra': 5, 'gpt-6.2-astra': 4 } })).toBe('{"codex":{"gpt-6.2-astra":4}}');
    expect(stored({ codex: { ...astra.codex, 'gpt-6.4-astra': 4 } })).toBe('{"codex":{"gpt-6.4-astra":4,"gpt-6.3-astra":4,"gpt-6.2-astra":4,"gpt-6-astra":4}}');
  });
});
