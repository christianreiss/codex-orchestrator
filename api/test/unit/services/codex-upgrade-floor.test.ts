import { describe, expect, it } from 'vitest';
import { ClientConfigService, renderTomlForHost } from '../../../src/services/client-config.js';
import { CODEX_MODEL_MIN_CLI_VERSIONS } from '../../../src/services/codex-model-capabilities.js';
import { codexModelUpgradesForHost } from '../../../src/services/codex-model-support.js';
import { LEGACY_MODEL_UPGRADES } from '../../../src/services/codex-model-upgrades.js';
import { modelLaunchCatalog } from '../../../src/services/model-defaults.js';
import { buildModelPolicy } from '../../../src/services/model-policy.js';
import { createDbFake } from '../../helpers/db-fake.js';

// Operator decision 2026-11-29: GPT-6.2 Sol needs Codex 0.166.0 (bundled catalog
// minimal_client_version), and a host below that floor is not healed onto it.
const retired = 'gpt-5.6-sol';
const successor = 'gpt-6.2-sol';
const stored = {
  model: retired,
  model_reasoning_effort: 'ultra',
  profiles: [{ name: 'sol', model: retired, model_reasoning_effort: 'high' }],
};
const nativeStored = {
  model: retired,
  native_settings: { review_model: retired, agents: { default_subagent_model: retired, default_subagent_reasoning_effort: 'high' } },
  profiles: [{ name: 'deep', model: retired, native_settings: { review_model: retired } }],
};
const host = (clientVersion: string | null, modelOverride: string | null = null) =>
  ({ clientVersion, modelOverride, reasoningEffortOverride: null }) as never;
const render = (settings: unknown, clientVersion: string | null, modelOverride: string | null = null, latestOnly = false) =>
  renderTomlForHost({
    settings, host: host(clientVersion, modelOverride), baseUrl: null, apiKey: null,
    ...(latestOnly && { modelPolicy: buildModelPolicy('codex', true) }),
  });
const bodies = (result: ReturnType<typeof render>) => [result.content, ...(result.profiles ?? []).map(p => p.content)];

describe('GPT-6.2 Sol client floor and per-host heal', () => {
  it('exports the 0.166.0 floor to host-scoped checks and the signed launch catalog', () => {
    expect(CODEX_MODEL_MIN_CLI_VERSIONS[successor]).toBe('0.166.0');
    expect(modelLaunchCatalog('codex').min_cli_versions?.[successor]).toBe('0.166.0');
    expect(modelLaunchCatalog('codex').models.find(entry => entry.model === successor)?.min_cli_version).toBe('0.166.0');
    for (const version of [null, '0.165.0']) {
      expect(modelLaunchCatalog('codex', undefined, version).models.map(entry => entry.model)).not.toContain(successor);
    }
    expect(modelLaunchCatalog('codex', undefined, '0.166.0').models.map(entry => entry.model)).toContain(successor);
  });

  it.each(['0.164.0', 'codex-cli 0.165.9', null])('keeps the retired id for a host on %s (root, profile sidecar, effort)', version => {
    const result = render(stored, version);
    expect(result.content).toContain(`model = "${retired}"`);
    expect(result.content).toContain('model_reasoning_effort = "ultra"');
    expect(result.profiles?.[0]?.content).toContain(`model = "${retired}"`);
    expect(result.profiles?.[0]?.content).toContain('model_reasoning_effort = "high"');
    for (const body of bodies(result)) expect(body).not.toContain(successor);
  });

  it.each(['0.166.0', '0.172.0'])('heals onto the successor for a host on %s', version => {
    const result = render(stored, version);
    expect(result.content).toContain(`model = "${successor}"`);
    expect(result.profiles?.[0]?.content).toContain(`model = "${successor}"`);
    for (const body of bodies(result)) expect(body).not.toContain(retired);
  });

  it('applies the same gate to native model keys and native profile sidecars', () => {
    const old = render(nativeStored, '0.164.0');
    for (const body of bodies(old)) expect(body).not.toContain(successor);
    expect(old.content).toContain(`review_model = "${retired}"`);
    expect(old.content).toContain(`default_subagent_model = "${retired}"`);
    expect(old.profiles?.[0]?.content).toContain(`review_model = "${retired}"`);
    const current = render(nativeStored, '0.166.0');
    for (const body of bodies(current)) expect(body).not.toContain(retired);
    expect(current.profiles?.[0]?.content).toContain(`review_model = "${successor}"`);
  });

  it('does not heal a stored host model override onto the successor below the floor', () => {
    expect(() => render({ model: 'gpt-6-astra' }, '0.164.0', retired)).not.toThrow();
    expect(render({ model: 'gpt-6-astra' }, '0.164.0', retired).content).toContain(`model = "${retired}"`);
    expect(render({ model: 'gpt-6-astra' }, '0.166.0', retired).content).toContain(`model = "${successor}"`);
    const active = { model: 'gpt-6-astra', profile: 'sol', profiles: [{ name: 'sol', model: 'gpt-6-astra' }] };
    expect(render(active, '0.164.0', retired).profiles?.[0]?.content).toContain(`model = "${retired}"`);
  });

  it('keeps explicit and latest-only selections of the successor under the documented strict floor', () => {
    // Same contract as GPT-6.1 Terra: an explicit selection the host cannot run fails sync with update guidance.
    expect(() => render({ model: successor }, '0.164.0')).toThrow(/0\.166\.0.*cdx update/);
    expect(() => render({ model: 'gpt-6-astra' }, '0.164.0', successor)).toThrow(/0\.166\.0/);
    expect(() => render({ model: 'gpt-6.1-sol' }, '0.164.0', null, true)).toThrow(/0\.166\.0/);
    expect(() => render({ model: retired }, '0.164.0', null, true)).toThrow(/0\.166\.0/);
    expect(() => render({ model: successor }, '0.166.0')).not.toThrow();
  });

  it('derives the per-host upgrade map generically from successor floors', () => {
    expect(codexModelUpgradesForHost(null)).toBe(LEGACY_MODEL_UPGRADES);
    const old = codexModelUpgradesForHost(host('0.164.0'));
    expect(old).not.toHaveProperty(retired);
    expect(old['gpt-5.6-terra']).toBe('gpt-6.1-terra');
    expect(codexModelUpgradesForHost(host('0.158.0'))).not.toHaveProperty('gpt-5.6-terra');
    expect(codexModelUpgradesForHost(host(null))).not.toHaveProperty('gpt-5.6-terra');
    expect(codexModelUpgradesForHost(host('0.166.0'))[retired]).toBe(successor);
    for (const [from, to] of Object.entries(LEGACY_MODEL_UPGRADES)) {
      if (!CODEX_MODEL_MIN_CLI_VERSIONS[to]) expect(old[from]).toBe(to);
    }
  });

  it('leaves host-blind fleet normalization and saves unchanged', async () => {
    const configs = new ClientConfigService(createDbFake() as never);
    const saved = await configs.store({ settings: stored });
    expect(saved.settings.model).toBe(successor);
    expect(saved.settings.profiles[0]?.model).toBe(successor);
    expect(saved.content).toContain(`model = "${successor}"`);
    expect((await configs.adminFetch('codex')).validation_error).toBeUndefined();
  });
});

// Operator decision 2026-11-29: GPT-6.2 Astra gets the same bundled 0.166.0 floor
// as GPT-6.2 Sol; the generic per-host skip then covers any heal onto it.
describe('GPT-6.2 Astra client floor', () => {
  const astra = 'gpt-6.2-astra';

  it('exports the 0.166.0 floor to host-scoped checks and the signed launch catalog', () => {
    expect(CODEX_MODEL_MIN_CLI_VERSIONS[astra]).toBe('0.166.0');
    expect(modelLaunchCatalog('codex').min_cli_versions?.[astra]).toBe('0.166.0');
    for (const version of [null, '0.165.0']) {
      expect(modelLaunchCatalog('codex', undefined, version).models.map(entry => entry.model)).not.toContain(astra);
    }
    expect(modelLaunchCatalog('codex', undefined, '0.166.0').models.map(entry => entry.model)).toContain(astra);
  });

  it('never heals a host below a successor floor onto that successor', () => {
    for (const [version, below] of [['0.165.0', true], [null, true], ['0.166.0', false]] as const) {
      const upgrades = codexModelUpgradesForHost(host(version));
      for (const [from, to] of Object.entries(LEGACY_MODEL_UPGRADES)) {
        if (to !== astra && to !== successor) continue;
        if (below) expect(upgrades).not.toHaveProperty(from);
        else expect(upgrades[from]).toBe(to);
      }
    }
  });
});

// Measured 2026-12-12: the provider rejects GPT-6.3 Astra from Codex 0.175.0 and
// 0.177.0 (the bundled catalog's stated floor) and answers 0.177.1.
describe('GPT-6.3 Astra client floor', () => {
  const astra = 'gpt-6.3-astra';

  it.each([null, '0.175.0', '0.177.0'])('is not offered to a host on %s', version => {
    expect(modelLaunchCatalog('codex', undefined, version).models.map(entry => entry.model)).not.toContain(astra);
    expect(() => render({ model: astra }, version)).toThrow(/0\.177\.1.*cdx update/);
  });

  it('is offered and rendered from 0.177.1 on', () => {
    expect(modelLaunchCatalog('codex', undefined, '0.177.1').models.map(entry => entry.model)).toContain(astra);
    expect(render({ model: astra }, '0.177.1').content).toContain(`model = "${astra}"`);
  });

  it('is the latest-only target of older Astra selections, under the same strict floor', () => {
    expect(() => render({ model: 'gpt-6.2-astra' }, '0.175.0', null, true)).toThrow(/0\.177\.1/);
    expect(() => render({ model: 'gpt-6.2-astra' }, '0.177.1', null, true)).not.toThrow();
    expect(() => render({ model: 'gpt-6.2-astra' }, '0.175.0')).not.toThrow();
  });
});
