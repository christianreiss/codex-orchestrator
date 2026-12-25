import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientConfigDocuments, hosts, providerAccounts, versions } from '../../../src/db/schema.js';
import { AdvisorService } from '../../../src/services/advisor.js';
import { renderClaudeSettingsPartialForHost, renderTomlForHost } from '../../../src/services/client-config.js';
import { createGatewayBackends } from '../../../src/services/gateway-backends.js';
import { HostDaemonService } from '../../../src/services/host-daemon/service.js';
import { CLAUDE_MODEL_ENV_KEYS } from '../../../src/services/claude-models.js';
import { MYTHOS_FALLBACK_MODEL, entitlementsFromAccounts, gatedModelFallback, readModelEntitlements } from '../../../src/services/model-entitlements.js';
import { ModelDefaultsService, modelDefaultsCatalog, modelLaunchCatalog } from '../../../src/services/model-defaults.js';
import { applyModelPolicy, buildModelPolicy, readModelPolicy } from '../../../src/services/model-policy.js';
import { offeredModelIds } from '../../../src/services/model-registry/index.js';
import { buildModelTierTable, modelTierCatalog, DEFAULT_TIER_RESOLVER } from '../../../src/services/model-tiers.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

afterEach(() => vi.restoreAllMocks());

const OPEN = new Set(['mythos'] as const);
const account = (over: Record<string, unknown> = {}) => ({ id: 1, engine: 'claude', state: 'enabled', cvpVerified: 1, mergedIntoAccountId: null, ...over });
type Rows = Map<unknown, Record<string, unknown>[]>;
const database = (accounts: Record<string, unknown>[] = [], extra: Rows = new Map()) => createDbFake(new Map<unknown, Record<string, unknown>[]>([[providerAccounts, accounts], ...extra]));
const MYTHOS = ['claude-mythos-5-2', 'claude-mythos-5-1'];

describe('the Mythos gate', () => {
  it('is open for an enabled, unmerged, flagged Claude account and for nothing else', async () => {
    expect([...entitlementsFromAccounts([account()])]).toEqual(['mythos']);
    for (const over of [{ state: 'paused' }, { cvpVerified: 0 }, { mergedIntoAccountId: 7 }, { engine: 'codex' }])
      expect([...entitlementsFromAccounts([account(over)])], JSON.stringify(over)).toEqual([]);
    expect([...(await readModelEntitlements(database([account()]) as never))]).toEqual(['mythos']);
    expect([...(await readModelEntitlements(database([account({ cvpVerified: 0 })]) as never))]).toEqual([]);
    expect([...(await readModelEntitlements(database() as never))]).toEqual([]);
  });

  it('keeps every static view free of gated models', () => {
    expect(offeredModelIds('claude')).not.toEqual(expect.arrayContaining(MYTHOS));
    expect(offeredModelIds('claude', OPEN).slice(0, 5)).toEqual(['claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', ...MYTHOS]);
    expect(modelDefaultsCatalog('claude').map((entry) => entry.model)).not.toEqual(expect.arrayContaining(MYTHOS));
    expect(modelDefaultsCatalog('claude', OPEN).filter((entry) => entry.entitlement).map((entry) => entry.model)).toEqual(MYTHOS);
    expect(modelDefaultsCatalog('codex', OPEN).some((entry) => entry.entitlement)).toBe(false);
  });
});

describe('model policy with the gate', () => {
  it('leaves a closed policy exactly as before', () => {
    const policy = buildModelPolicy('claude', true);
    expect(policy.entitlements).toEqual([]);
    expect(policy.latest_models).toEqual(['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
    expect(Object.keys(policy.replacements)).not.toEqual(expect.arrayContaining(MYTHOS));
    // A stored Mythos selection is not a latest-only target: an unknown id to the policy.
    expect(() => applyModelPolicy(policy, 'claude-mythos-5-2')).toThrow();
  });

  it('adds only the newest Mythos after Fable while open, and maps older Mythos onto it like Fable', () => {
    const policy = buildModelPolicy('claude', true, OPEN);
    expect(policy.entitlements).toEqual(['mythos']);
    expect(policy.latest_models).toEqual(['claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
    for (const model of MYTHOS) expect(applyModelPolicy(policy, model)).toBe('claude-mythos-5-2');
    // Never a target for another family.
    for (const model of ['claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2']) expect(applyModelPolicy(policy, model)).toBe('claude-fable-5-2');
    expect(buildModelPolicy('claude', false, OPEN).latest_models).toContain('claude-mythos-5-2');
  });

  it('reports the gate for Claude only', () => {
    expect(buildModelPolicy('codex', true, OPEN).entitlements).toEqual([]);
    expect(buildModelPolicy('grok', true, OPEN).latest_models).toEqual(buildModelPolicy('grok', true).latest_models);
  });

  it('is read from the accounts', async () => {
    expect((await readModelPolicy(database() as never, 'claude')).entitlements).toEqual([]);
    expect((await readModelPolicy(database([account()]) as never, 'claude')).entitlements).toEqual(['mythos']);
    expect((await readModelPolicy(database([account()]) as never, 'codex')).entitlements).toEqual([]);
  });
});

describe('tier table with the gate', () => {
  it('lists Mythos in the Tier 5 row after the Fable models, only while open', () => {
    const row = (open: boolean) => buildModelTierTable(['claude'], { claude: buildModelPolicy('claude', false, open ? OPEN : undefined).latest_models })
      .find((candidate) => candidate.tier === 5)!.models.map((entry) => entry.model);
    expect(row(false)).toEqual(['claude-fable-5-2']);
    expect(row(true)).toEqual(['claude-fable-5-2', 'claude-mythos-5-2']);
  });

  it('marks the gated models in the operator tier catalog', () => {
    const entries = modelTierCatalog(DEFAULT_TIER_RESOLVER).filter((entry) => entry.engine === 'claude' && entry.family === 'mythos');
    expect(entries.map((entry) => [entry.id, entry.tier, entry.entitlement])).toEqual(MYTHOS.map((id) => [id, 5, 'mythos']));
    expect(modelTierCatalog(DEFAULT_TIER_RESOLVER).find((entry) => entry.id === 'claude-fable-5-2')).not.toHaveProperty('entitlement');
  });
});

describe('fleet model defaults with the gate', () => {
  it('refuses a Mythos default while closed, naming the reason, and accepts it while open', async () => {
    const closed = new ModelDefaultsService(database() as never);
    await expect(closed.set('claude', { model: 'claude-mythos-5-2' })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('CVP-verified') });
    await expect(closed.set('claude', { model: 'claude-nope' })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('model must be one of') });
    const open = new ModelDefaultsService(database([account()]) as never);
    expect(await open.set('claude', { model: 'claude-mythos-5-2' })).toMatchObject({ model: 'claude-mythos-5-2', reasoning_effort: 'medium', entitlements: ['mythos'] });
    expect(await open.set('claude', { model: 'claude-mythos-5-1' })).toMatchObject({ model: 'claude-mythos-5-1', reasoning_effort: 'high' });
  });

  it('renders a stored Mythos default as Fable 5.2 while closed, keeps the stored value, and restores it on reopening', async () => {
    const db = database([account()]);
    const service = new ModelDefaultsService(db as never);
    await service.set('claude', { model: 'claude-mythos-5-2', reasoning_effort: 'high' });
    const stored = () => db.tables.get(clientConfigDocuments)?.at(-1)?.settings;
    expect(stored()).toMatchObject({ model: 'claude-mythos-5-2' });

    db.tables.set(providerAccounts, [account({ cvpVerified: 0 })]);
    db.syncOwner();
    const closed = await service.get('claude');
    expect(closed).toMatchObject({ model: MYTHOS_FALLBACK_MODEL, reasoning_effort: 'high', entitlements: [], gated_fallback: { stored: 'claude-mythos-5-2', rendered: MYTHOS_FALLBACK_MODEL } });
    expect(closed.catalog.map((entry) => entry.model)).not.toEqual(expect.arrayContaining(MYTHOS));
    expect(stored()).toMatchObject({ model: 'claude-mythos-5-2' });
    // Re-saving the stored Mythos default (an effort change) keeps it; another Mythos id stays refused.
    expect(await service.set('claude', { model: 'claude-mythos-5-2', reasoning_effort: 'low' })).toMatchObject({ model: MYTHOS_FALLBACK_MODEL, reasoning_effort: 'low', gated_fallback: { stored: 'claude-mythos-5-2' } });
    expect(stored()).toMatchObject({ model: 'claude-mythos-5-2', effortLevel: 'low' });
    await expect(service.set('claude', { model: 'claude-mythos-5-1' })).rejects.toMatchObject({ status: 422 });

    db.tables.set(providerAccounts, [account()]);
    db.syncOwner();
    const reopened = await service.get('claude');
    expect(reopened).toMatchObject({ model: 'claude-mythos-5-2', entitlements: ['mythos'] });
    expect(reopened).not.toHaveProperty('gated_fallback');
    expect(reopened.catalog.filter((entry) => entry.entitlement).map((entry) => entry.model)).toEqual(MYTHOS);
  });

  it('adds no gate field to another engine', async () => {
    const response = await new ModelDefaultsService(database([account()]) as never).get('codex');
    expect(response).not.toHaveProperty('entitlements');
    expect(response).not.toHaveProperty('gated_fallback');
  });

  it('puts Mythos in the signed launch catalog only while open, with its tier and floor', () => {
    const models = (open: boolean) => modelLaunchCatalog('claude', buildModelPolicy('claude', false, open ? OPEN : undefined), '2.1.352').models;
    expect(models(false).some((entry) => entry.model.includes('mythos'))).toBe(false);
    expect(models(true).filter((entry) => entry.model.includes('mythos'))).toEqual([
      expect.objectContaining({ model: 'claude-mythos-5-2', tier: 5, min_cli_version: '2.1.347', default_effort: 'medium', session_efforts: ['max'] }),
      expect.objectContaining({ model: 'claude-mythos-5-1' }),
    ]);
    // The CLI floor still filters it for an older host, and the default model never becomes Mythos.
    expect(modelLaunchCatalog('claude', buildModelPolicy('claude', false, OPEN), '2.1.346').models.some((entry) => entry.model.includes('mythos'))).toBe(false);
    expect(modelLaunchCatalog('claude', buildModelPolicy('claude', true, OPEN), '2.1.352').default_model).toBe('claude-sonnet-5-6');
    // On a CLI that meets the Sonnet 5.6 floor the default is also one of the offered models.
    const atFloor = modelLaunchCatalog('claude', buildModelPolicy('claude', true, OPEN), '2.1.354');
    expect(atFloor.models.map((entry) => entry.model)).toContain(atFloor.default_model);
    expect(modelLaunchCatalog('claude', buildModelPolicy('claude', true, OPEN), '2.1.352').models.map((entry) => entry.model)).toContain('claude-mythos-5-2');
    expect(modelLaunchCatalog('claude', buildModelPolicy('claude', true, OPEN), '2.1.352').models.map((entry) => entry.model)).not.toContain('claude-mythos-5-1');
  });
});

describe('gateway with the gate', () => {
  const backend = (db: unknown) => createGatewayBackends({ db: db as never, env: {} as never, keyring: {} as never }).get('claude');

  it('answers Mythos exactly as an unknown model while closed', async () => {
    const claude = backend(database());
    await expect(claude.models.resolve('claude-mythos-5-2')).rejects.toMatchObject({ status: 404, code: 'model_not_found' });
    expect((await claude.models.catalog()).map((model) => model.id)).not.toEqual(expect.arrayContaining(MYTHOS));
  });

  it('lists and resolves Mythos while open, with latest-only mapping older Mythos onto 5.2', async () => {
    const claude = backend(database([account()]));
    expect(await claude.models.resolve('claude-mythos-5-1')).toBe('claude-mythos-5-1');
    // Anthropic serves no `claude-mythos-5` (2026-12-20): unknown even while open.
    await expect(claude.models.resolve('claude-mythos-5')).rejects.toMatchObject({ status: 404 });
    expect((await claude.models.catalog()).map((model) => model.id)).toEqual(expect.arrayContaining(MYTHOS));
    const latest = backend(database([account()], new Map([[versions, [{ name: 'claude_models_latest_only', version: '1' }]]])));
    expect(await latest.models.resolve('claude-mythos-5-1')).toBe('claude-mythos-5-2');
    expect((await latest.models.catalog()).map((model) => model.id)).toEqual(['claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
  });
});

describe('rendered Claude settings with the gate', () => {
  const host = (override: string | null = null) => ({ claudeClientVersion: '2.1.352', claudeModelOverride: override, claudeReasoningEffortOverride: null }) as never;
  const render = (settings: Record<string, unknown>, open: boolean, override: string | null = null) =>
    renderClaudeSettingsPartialForHost({ settings, host: host(override), baseUrl: null, apiKey: null, engine: 'claude', modelPolicy: buildModelPolicy('claude', false, open ? OPEN : undefined) });

  it('renders a stored Mythos selection as Fable 5.2 while closed, in model and modelSettings', () => {
    const closed = render({ model: 'claude-mythos-5-2', effortLevel: 'high' }, false).partial;
    expect(closed).toMatchObject({ model: MYTHOS_FALLBACK_MODEL, modelSettings: { [MYTHOS_FALLBACK_MODEL]: { effortLevel: 'high' } } });
    expect(JSON.stringify(closed)).not.toContain('mythos');
    const open = render({ model: 'claude-mythos-5-2', effortLevel: 'high' }, true).partial;
    expect(open).toMatchObject({ model: 'claude-mythos-5-2', modelSettings: { 'claude-mythos-5-2': { effortLevel: 'high' } } });
  });

  it('applies the fallback to a host override and keeps the 1m modifier', () => {
    expect(render({ model: 'claude-sonnet-5' }, false, 'claude-mythos-5-1[1m]').partial['model']).toBe(`${MYTHOS_FALLBACK_MODEL}[1m]`);
    expect(render({ model: 'claude-sonnet-5' }, true, 'claude-mythos-5-1[1m]').partial['model']).toBe('claude-mythos-5-1[1m]');
  });

  it('treats a missing policy as closed and never touches an ungated model', () => {
    const noPolicy = renderClaudeSettingsPartialForHost({ settings: { model: 'claude-mythos-5' }, host: host(), baseUrl: null, apiKey: null, engine: 'claude' });
    expect(noPolicy.partial['model']).toBe(MYTHOS_FALLBACK_MODEL);
    expect(render({ model: 'claude-opus-5-5' }, false).partial['model']).toBe('claude-opus-5-5');
    expect(gatedModelFallback('claude', 'claude-opus-5-5', [])).toBeNull();
    expect(gatedModelFallback('codex', 'claude-mythos-5', [])).toBeNull();
  });

  it('falls back in native model env keys and hook models too, and leaves them while open', () => {
    const settings = {
      model: 'claude-sonnet-5',
      native_settings: {
        env: { ANTHROPIC_MODEL: 'claude-mythos-5-2', CLAUDE_CODE_SUBAGENT_MODEL: 'claude-mythos-5-1[1m]', OTHER: 'claude-mythos-5' },
        hooks: { Stop: [{ hooks: [{ type: 'prompt', prompt: 'x', model: 'claude-mythos-5' }, { type: 'command', command: 'true' }] }] },
      },
    };
    type Rendered = { env: Record<string, string>; hooks: { Stop: { hooks: Record<string, unknown>[] }[] } };
    const closed = render(settings, false).partial as unknown as Rendered;
    expect(closed.env).toMatchObject({ ANTHROPIC_MODEL: MYTHOS_FALLBACK_MODEL, CLAUDE_CODE_SUBAGENT_MODEL: `${MYTHOS_FALLBACK_MODEL}[1m]`, OTHER: 'claude-mythos-5' });
    expect(closed.hooks.Stop[0]!.hooks[0]!.model).toBe(MYTHOS_FALLBACK_MODEL);
    expect(closed.hooks.Stop[0]!.hooks[1]).toEqual({ type: 'command', command: 'true' });
    // The stored settings are never mutated by the render.
    expect(settings.native_settings.env.ANTHROPIC_MODEL).toBe('claude-mythos-5-2');
    const open = render(settings, true).partial as unknown as Rendered;
    expect(open.env.ANTHROPIC_MODEL).toBe('claude-mythos-5-2');
    expect(open.hooks.Stop[0]!.hooks[0]!.model).toBe('claude-mythos-5');
  });

  it.each(['CLAUDE_CODE_WEB_SEARCH_MODEL', 'CLAUDE_CODE_AUTO_MODE_MODEL'])('falls back in %s while closed, and leaves other values', (key) => {
    const envOf = (value: string, open: boolean) =>
      (render({ model: 'claude-sonnet-5', native_settings: { env: { [key]: value } } }, open).partial as { env: Record<string, string> }).env[key];
    expect(envOf('claude-mythos-5-2', false)).toBe(MYTHOS_FALLBACK_MODEL);
    expect(envOf('claude-mythos-5-1[1m]', false)).toBe(`${MYTHOS_FALLBACK_MODEL}[1m]`);
    expect(envOf('claude-mythos-5-2', true)).toBe('claude-mythos-5-2');
    for (const value of ['inherit', 'sonnet', 'provider/custom-model']) expect(envOf(value, false)).toBe(value);
    // The gate matches every Mythos spelling (isMythosModel), provider-prefixed ids included.
    expect(envOf('us.anthropic.claude-mythos-5', false)).toBe(MYTHOS_FALLBACK_MODEL);
  });

  it.each(CLAUDE_MODEL_ENV_KEYS)('falls back in the structured env block for %s, which outranks the native one', (key) => {
    const legacyEnv = (settings: Record<string, unknown>, open: boolean) =>
      JSON.parse(renderTomlForHost({ settings, host: host(), baseUrl: null, apiKey: null, engine: 'claude', modelPolicy: buildModelPolicy('claude', false, open ? OPEN : undefined) }).content).env as Record<string, string>;
    const settings = {
      model: 'claude-sonnet-5',
      env: { [key]: 'claude-mythos-5-1[1m]', OTHER: 'claude-mythos-5' },
      native_settings: { env: { [key]: 'claude-mythos-5-2' } },
    };
    const closed = { [key]: `${MYTHOS_FALLBACK_MODEL}[1m]`, OTHER: 'claude-mythos-5' };
    const open = { [key]: 'claude-mythos-5-1[1m]', OTHER: 'claude-mythos-5' };
    // The fleet default, and a host with its own (ungated) model override.
    for (const override of [null, 'claude-opus-5-5']) {
      expect(render(settings, false, override).partial['env']).toEqual(closed);
      expect(render(settings, true, override).partial['env']).toEqual(open);
    }
    expect(legacyEnv(settings, false)).toMatchObject(closed);
    expect(legacyEnv(settings, true)).toMatchObject(open);
    expect(settings.env[key]).toBe('claude-mythos-5-1[1m]');
    for (const value of ['inherit', 'sonnet', 'provider/custom-model']) {
      expect((render({ env: { [key]: value } }, false).partial['env'] as Record<string, string>)[key]).toBe(value);
    }
    // Retired ids heal in this block too, whatever the gate says.
    expect((render({ env: { [key]: 'claude-opus-4-1' } }, false).partial['env'] as Record<string, string>)[key]).toBe('claude-opus-4-8');
  });

  it('applies the same fallback in the legacy settings.json render', () => {
    const legacy = (open: boolean) => renderTomlForHost({ settings: { model: 'claude-mythos-5-2' }, host: host(), baseUrl: null, apiKey: null, engine: 'claude', modelPolicy: buildModelPolicy('claude', false, open ? OPEN : undefined) });
    expect(JSON.parse(legacy(false).content).model).toBe(MYTHOS_FALLBACK_MODEL);
    expect(JSON.parse(legacy(true).content).model).toBe('claude-mythos-5-2');
  });
});

describe('Fleet Advisor with the gate', () => {
  const service = (accounts: Record<string, unknown>[], versionRows: Record<string, unknown>[] = []) => {
    const db = database(accounts, new Map<unknown, Record<string, unknown>[]>([
      [hosts, [{ id: 264, internalRole: 'advisor', status: 'active', engines: 'claude' }]],
      [versions, [{ name: 'agent_messaging_enabled', version: '1' }, ...versionRows]],
    ]));
    vi.spyOn(HostDaemonService.prototype, 'view').mockResolvedValue({ enabled: true, health: { state: 'green' }, engines: ['claude'] } as never);
    return new AdvisorService({ db, env: loadTestEnv(), keyring: testKeyring() } as never);
  };
  const choose = (advisor: AdvisorService, availability: unknown, input: Record<string, unknown>) =>
    (advisor as unknown as { choose(a: unknown, i: unknown): { engine: string; model: string } }).choose(availability, input);

  it('never defaults to Mythos, but offers it for an explicit pick', async () => {
    const closed = await service([]).availability();
    expect(closed.default).toEqual({ engine: 'claude', model: 'claude-fable-5-2' });
    expect(closed.models.map((model) => model.model)).not.toContain('claude-mythos-5-2');

    const advisor = service([account()]);
    const open = await advisor.availability();
    expect(open.default).toEqual({ engine: 'claude', model: 'claude-fable-5-2' });
    expect(open.models.map((model) => model.model)).toEqual(expect.arrayContaining(['claude-fable-5-2', 'claude-mythos-5-2']));
    expect(open.models.find((model) => model.model === 'claude-mythos-5-2')).toMatchObject({ tier: 5, default_effort: 'xhigh' });
    // Unasked, and with only the engine named, the pick stays ungated; asked, Mythos is allowed.
    expect(choose(advisor, open, {})).toEqual({ engine: 'claude', model: 'claude-fable-5-2' });
    expect(choose(advisor, open, { engine: 'claude' })).toEqual({ engine: 'claude', model: 'claude-fable-5-2' });
    expect(choose(advisor, open, { model: 'claude-mythos-5-2' })).toEqual({ engine: 'claude', model: 'claude-mythos-5-2' });
  });

  it('refuses an explicit Mythos pick while the gate is closed', async () => {
    const advisor = service([]);
    const closed = await advisor.availability();
    expect(() => choose(advisor, closed, { model: 'claude-mythos-5-2' })).toThrow(/not available to the Fleet Advisor/);
  });
});
