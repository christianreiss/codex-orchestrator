import { modelTier, tierResolver } from '../../../src/services/model-tiers.js';
import { describe, expect, it } from 'vitest';
import { clientConfigDocuments } from '../../../src/db/schema.js';
import { ModelDefaultsService, modelDefaultsCatalog, modelLaunchCatalog } from '../../../src/services/model-defaults.js';
import { ClientConfigService } from '../../../src/services/client-config.js';
import { KIMI_DEFAULT_MODEL } from '../../../src/services/kimi-models.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../../src/util/engine.js';
import { createDbFake } from '../../helpers/db-fake.js';

function configRow(engine: Engine, settings: Record<string, unknown>, sha = 'a'.repeat(64)) {
  return {
    id: 1,
    engine,
    sha256: sha,
    body: engine === 'claude' ? '{}\n' : 'model = "old"\n',
    settings,
    sourceHostId: null,
    createdAt: '2026-07-10T00:00:00.000Z',
    updatedAt: '2026-07-10T00:00:00.000Z',
  };
}

describe('ModelDefaultsService', () => {
  it.each([undefined, 'ultra'])('persists Astra 6.2 with native/default or explicit effort %s', async (effort) => {
    const db = createDbFake();
    const service = new ModelDefaultsService(db as never);
    const expectedEffort = effort ?? 'low';
    expect(await service.set(ENGINE_CODEX, { model: 'gpt-6.2-astra', reasoning_effort: effort }))
      .toMatchObject({ model: 'gpt-6.2-astra', reasoning_effort: expectedEffort });
    expect(await service.get(ENGINE_CODEX))
      .toMatchObject({ model: 'gpt-6.2-astra', reasoning_effort: expectedEffort });
    const saved = db.tables.get(clientConfigDocuments)!.at(-1)!;
    expect(saved.body).toContain('model = "gpt-6.2-astra"');
    expect(saved.body).toContain(`model_reasoning_effort = "${expectedEffort}"`);
    await expect(service.set(ENGINE_CODEX, { model: 'gpt-6.2-astra', reasoning_effort: 'minimal' }))
      .rejects.toMatchObject({ status: 422, param: 'reasoning_effort' });
    expect(await service.get(ENGINE_CODEX))
      .toMatchObject({ model: 'gpt-6.2-astra', reasoning_effort: expectedEffort });
  });

  it.each([undefined, 'ultra'])('persists Sol 6.2 with native/default or explicit effort %s', async (effort) => {
    const db = createDbFake();
    const service = new ModelDefaultsService(db as never);
    const expectedEffort = effort ?? 'low';
    expect(await service.set(ENGINE_CODEX, { model: 'gpt-6.2-sol', reasoning_effort: effort }))
      .toMatchObject({ model: 'gpt-6.2-sol', reasoning_effort: expectedEffort });
    expect(await service.get(ENGINE_CODEX))
      .toMatchObject({ model: 'gpt-6.2-sol', reasoning_effort: expectedEffort });
    const saved = db.tables.get(clientConfigDocuments)!.at(-1)!;
    expect(saved.body).toContain('model = "gpt-6.2-sol"');
    expect(saved.body).toContain(`model_reasoning_effort = "${expectedEffort}"`);
    await expect(service.set(ENGINE_CODEX, { model: 'gpt-6.2-sol', reasoning_effort: 'minimal' }))
      .rejects.toMatchObject({ status: 422, param: 'reasoning_effort' });
    expect(await service.get(ENGINE_CODEX))
      .toMatchObject({ model: 'gpt-6.2-sol', reasoning_effort: expectedEffort });
  });

  it('saves Grok windows in native model config and preserves them across older model/effort-only writes', async () => {
    const db = createDbFake();
    const service = new ModelDefaultsService(db as never);
    expect(await service.get(ENGINE_GROK)).toMatchObject({ context_window: 256_000 });
    expect(db.inserts).toHaveLength(0);
    expect(await service.set(ENGINE_GROK, { model: 'grok-4.7', context_window: 500_000 })).toMatchObject({ context_window: 500_000 });
    expect(await service.get(ENGINE_GROK)).toMatchObject({ context_window: 500_000 });
    expect(db.tables.get(clientConfigDocuments)!.at(-1)!.body).toContain('[model."grok-4.7"]\ncontext_window = 500000');
    expect(await service.set(ENGINE_GROK, { model: 'grok-4.5', reasoning_effort: 'low' })).toMatchObject({ context_window: 500_000 });
    const saved = db.tables.get(clientConfigDocuments)!.at(-1)!;
    expect(saved.body).toContain('[model."grok-4.5"]\ncontext_window = 500000');
    expect(saved.body).not.toContain('[model."grok-4.7"]');
    expect(await service.set(ENGINE_GROK, { model: 'grok-4.5', context_window: null })).toMatchObject({ context_window: 256_000 });
  });

  it.each([0, -1, 256_001, 1_000_000, '500000', true, [], {}])('rejects an invalid Grok context window: %j', async context_window => {
    const db = createDbFake();
    const service = new ModelDefaultsService(db as never);
    await expect(service.set(ENGINE_GROK, { model: 'grok-4.7', context_window }))
      .rejects.toMatchObject({ status: 422, param: 'context_window' });
    expect(db.inserts).toHaveLength(0);
  });

  it.each([ENGINE_CODEX, ENGINE_CLAUDE])('keeps context-window selection Grok/Kimi-only for %s', async engine => {
    const service = new ModelDefaultsService(createDbFake() as never);
    const current = await service.get(engine);
    expect(current).not.toHaveProperty('context_window');
    expect(current.catalog.every(entry => !entry.context_windows)).toBe(true);
    await expect(service.set(engine, { model: current.model, context_window: 500_000 }))
      .rejects.toMatchObject({ status: 422, param: 'context_window' });
  });

  it('initializes Grok once through its native store path while defaults reads stay unpersisted', async () => {
    const db = createDbFake();
    const service = new ModelDefaultsService(db as never);
    expect(await service.get(ENGINE_GROK)).toMatchObject({ model: 'grok-4.7', reasoning_effort: 'high' });
    expect(db.inserts).toHaveLength(0);
    expect(await service.ensureGrokDefaults()).toBe(true);
    expect(await service.ensureGrokDefaults()).toBe(false);
    expect(db.tables.get(clientConfigDocuments)).toHaveLength(1);
    const saved = db.tables.get(clientConfigDocuments)![0]!;
    expect(saved.body).toContain('[models]\ndefault = "grok-4.7"');
    expect(saved.body).not.toContain('model_reasoning_effort');
    expect(saved.settings).toMatchObject({ model: 'grok-4.7', reasoning_effort: 'high' });
  });

  it.each([ENGINE_GROK, ENGINE_KIMI] as const)('initializes %s once when two requests provision it together', async (engine) => {
    const db = createDbFake();
    const service = new ModelDefaultsService(db as never);
    const ensure = () => engine === ENGINE_GROK ? service.ensureGrokDefaults() : service.ensureKimiDefaults();
    expect((await Promise.all([ensure(), ensure()])).sort()).toEqual([false, true]);
    expect(db.tables.get(clientConfigDocuments)).toHaveLength(1);
  });

  it('preserves existing Grok policy and does not initialize from another engine document', async () => {
    const db = createDbFake();
    const codex = configRow('codex', { model: 'gpt-6-astra', approval_policy: 'never' });
    db.tables.set(clientConfigDocuments, [codex]);
    const service = new ModelDefaultsService(db as never);
    expect(await service.ensureGrokDefaults()).toBe(true);
    expect(db.tables.get(clientConfigDocuments)![0]).toEqual(codex);
    const rows = db.tables.get(clientConfigDocuments)!;
    const existingGrok = rows.find(row => row.engine === ENGINE_GROK)!;
    existingGrok.settings = { model: 'grok-4.5', reasoning_effort: 'low', orchestrator_mcp_enabled: false };
    db.syncOwner();
    const before = structuredClone(rows);
    expect(await service.ensureGrokDefaults()).toBe(false);
    expect(db.tables.get(clientConfigDocuments)).toEqual(before);
  });

  it('reports greenfield defaults and the complete per-engine catalogs', async () => {
    const db = createDbFake();
    const service = new ModelDefaultsService(db as never);

    const codex = await service.get(ENGINE_CODEX);
    expect(codex).toMatchObject({
      engine: 'codex',
      model: 'gpt-6-astra',
      reasoning_effort: 'low',
    });
    expect(codex.catalog).toEqual([
      {
        model: 'gpt-6.2-sol',
        min_cli_version: '0.166.0',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        default_effort: 'low',
      },
      {
        model: 'gpt-6.1-sol',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        default_effort: 'low',
      },
      {
        model: 'gpt-6.1-terra',
        min_cli_version: '0.159.0',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        default_effort: 'low',
      },
      {
        model: 'gpt-6.1-luna',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        default_effort: 'medium',
        live_catalog_required: true,
      },
      {
        model: 'gpt-6.3-astra',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        default_effort: 'low',
        min_cli_version: '0.177.1',
      },
      {
        model: 'gpt-6.2-astra',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        default_effort: 'low',
        min_cli_version: '0.166.0',
      },
      {
        model: 'gpt-6-astra',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        default_effort: 'low',
      },
      {
        model: 'gpt-6-sol',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        default_effort: 'medium',
      },
      {
        model: 'gpt-6-luna',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        default_effort: 'medium',
      },
      {
        model: 'gpt-5.6-luna',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        default_effort: 'medium',
      },
    ]);

    const claude = await service.get(ENGINE_CLAUDE);
    expect(claude).toMatchObject({
      engine: 'claude',
      model: 'claude-sonnet-5',
      reasoning_effort: 'high',
    });
    expect(claude.catalog).toEqual([
      {
        model: 'claude-fable-5-2',
        min_cli_version: '2.1.321',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'medium',
      },
      {
        model: 'claude-fable-5-1',
        min_cli_version: '2.1.257',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'high',
      },
      {
        model: 'claude-fable-5',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'high',
      },
      {
        model: 'claude-opus-5-6',
        min_cli_version: '2.1.354',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'medium',
      },
      {
        model: 'claude-opus-5-5',
        min_cli_version: '2.1.280',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'medium',
      },
      {
        model: 'claude-opus-5',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'high',
      },
      {
        model: 'claude-opus-4-8',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'high',
      },
      {
        model: 'claude-sonnet-5-6',
        min_cli_version: '2.1.354',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'medium',
      },
      {
        model: 'claude-sonnet-5-5',
        min_cli_version: '2.1.284',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'medium',
      },
      {
        model: 'claude-sonnet-5',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'high',
      },
      {
        model: 'claude-opus-4-7',
        persistent_efforts: ['low', 'medium', 'high', 'xhigh'],
        default_effort: 'xhigh',
      },
      {
        model: 'claude-sonnet-4-6',
        persistent_efforts: ['low', 'medium', 'high'],
        default_effort: 'high',
      },
      { model: 'claude-haiku-5-5', min_cli_version: '2.1.293', persistent_efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'medium' },
      { model: 'claude-opus-4-6', persistent_efforts: ['low', 'medium', 'high'], default_effort: 'high' },
      {
        model: 'claude-haiku-4-5-20251001',
        persistent_efforts: [],
        default_effort: null,
      },
    ]);
  });

  it('merges Codex defaults into the canonical document without losing other settings', async () => {
    const db = createDbFake();
    db.tables.set(clientConfigDocuments, [
      configRow('codex', {
        model: 'gpt-5.4',
        model_reasoning_effort: 'medium',
        approval_policy: 'never',
        features: { memories: true },
      }),
    ]);
    const service = new ModelDefaultsService(db as never);

    const response = await service.set(ENGINE_CODEX, {
      model: 'gpt-6.2-sol',
      reasoning_effort: 'ultra',
    });
    expect(response).toMatchObject({
      engine: 'codex',
      model: 'gpt-6.2-sol',
      reasoning_effort: 'ultra',
    });

    const rows = db.tables.get(clientConfigDocuments) ?? [];
    const saved = rows.at(-1)?.settings as Record<string, unknown>;
    expect(saved).toMatchObject({
      model: 'gpt-6.2-sol',
      model_reasoning_effort: 'ultra',
      approval_policy: 'never',
      features: { memories: true },
    });
  });

  // Kimi 2.10 removed global search. A value stored before then is dropped on
  // the next save instead of failing every Kimi model-defaults write with 422.
  it.each([
    ['global_search', true], ['search', false], ['search_sync_session_cap', 100], ['search_sync_debounce_ms', 500],
  ])('saves Kimi model defaults over a stored database.%s and drops the key', async (key, value) => {
    const db = createDbFake();
    db.tables.set(clientConfigDocuments, [
      configRow('kimi', { model: KIMI_DEFAULT_MODEL, native_settings: { database: { base: true, [key]: value }, telemetry: false } }),
    ]);
    const before = await new ClientConfigService(db as never).adminFetch(ENGINE_KIMI);
    expect(before.validation_error).toBeUndefined();
    expect(before.settings?.native_settings).toEqual({ database: { base: true }, telemetry: false });

    await expect(new ModelDefaultsService(db as never).set(ENGINE_KIMI, { model: KIMI_DEFAULT_MODEL }))
      .resolves.toMatchObject({ engine: 'kimi', model: KIMI_DEFAULT_MODEL });
    const saved = db.tables.get(clientConfigDocuments)!.at(-1)!;
    expect((saved.settings as Record<string, unknown>).native_settings).toEqual({ database: { base: true }, telemetry: false });
    expect(saved.body).not.toContain(key);
  });

  it('uses Claude model defaults and removes effortLevel for Haiku', async () => {
    const db = createDbFake();
    db.tables.set(clientConfigDocuments, [
      configRow('claude', {
        model: 'claude-opus-4-7',
        effortLevel: 'xhigh',
        env: { FOO: 'bar' },
        hooks: { Stop: [{ commands: ['echo done'] }] },
      }),
    ]);
    const service = new ModelDefaultsService(db as never);

    const response = await service.set(ENGINE_CLAUDE, {
      model: 'claude-haiku-4-5-20251001',
      reasoning_effort: null,
    });
    expect(response).toMatchObject({
      engine: 'claude',
      model: 'claude-haiku-4-5-20251001',
      reasoning_effort: null,
    });

    const rows = db.tables.get(clientConfigDocuments) ?? [];
    const saved = rows.at(-1)?.settings as Record<string, unknown>;
    expect(saved.model).toBe('claude-haiku-4-5-20251001');
    expect(saved).not.toHaveProperty('effortLevel');
    expect(saved).toMatchObject({
      env: { FOO: 'bar' },
      hooks: { Stop: [{ commands: ['echo done'] }] },
    });
  });

  it('strictly rejects unknown fields, models, and incompatible efforts', async () => {
    const service = new ModelDefaultsService(createDbFake() as never);

    await expect(
      service.set(ENGINE_CODEX, {
        model: 'gpt-5.5',
        reasoning_effort: 'max',
      }),
    ).rejects.toMatchObject({ status: 422, param: 'model' });
    await expect(
      service.set(ENGINE_CODEX, {
        model: 'gpt-5.6-luna',
        reasoning_effort: 'ultra',
      }),
    ).rejects.toMatchObject({ status: 422, param: 'reasoning_effort' });
    await expect(
      service.set(ENGINE_CODEX, {
        model: 'gpt-6-sol',
        reasoning_effort: 'minimal',
      }),
    ).rejects.toMatchObject({ status: 422, param: 'reasoning_effort' });
    await expect(
      service.set(ENGINE_CLAUDE, {
        model: 'claude-haiku-4-5-20251001',
        reasoning_effort: 'high',
      }),
    ).rejects.toMatchObject({ status: 422, param: 'reasoning_effort' });
    await expect(
      service.set(ENGINE_CLAUDE, {
        model: 'claude-unknown',
      }),
    ).rejects.toMatchObject({ status: 422, param: 'model' });
    await expect(
      service.set(ENGINE_CODEX, {
        model: 'gpt-6-astra',
        extra: true,
      }),
    ).rejects.toMatchObject({ status: 422, param: 'extra' });
  });
});

describe('modelLaunchCatalog', () => {
  it.each([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI] as Engine[])('preserves the %s catalog capabilities in descending tier order', (engine) => {
    const launch = modelLaunchCatalog(engine);
    // Unverified (live-catalog) models travel in their own additive list.
    const catalog = modelDefaultsCatalog(engine).filter((entry) => !entry.live_catalog_required);
    expect(launch.models.map((entry) => entry.model).sort()).toEqual(catalog.map((entry) => entry.model).sort());
    expect((launch.live_catalog_models ?? []).map((entry) => entry.model)).toEqual(
      modelDefaultsCatalog(engine).filter((entry) => entry.live_catalog_required).map((entry) => entry.model),
    );
    const tiers = launch.models.map(entry => modelTier(engine, entry.model) ?? 0);
    expect(tiers).toEqual([...tiers].sort((a, b) => b - a));
    for (const tier of new Set(tiers)) {
      expect(launch.models.filter(entry => modelTier(engine, entry.model) === tier).map(entry => entry.model)).toEqual(
        catalog.filter(entry => modelTier(engine, entry.model) === tier).map(entry => entry.model),
      );
    }
    expect(launch.models.map((entry) => entry.model)).toContain(launch.default_model);
    for (const entry of launch.models) {
      const original = catalog.find(candidate => candidate.model === entry.model)!;
      expect(entry.efforts).toEqual(original.persistent_efforts);
      expect(entry.default_effort).toBe(original.default_effort);
      // The launchpad's single-engine model cross places models by this tier.
      expect(entry.tier).toBe(modelTier(engine, entry.model));
    }
    for (const entry of launch.live_catalog_models ?? []) expect(entry.tier).toBe(modelTier(engine, entry.model));
  });

  it('carries the operator tier placements the menu is sorted by', () => {
    const tiers = tierResolver(JSON.stringify({ claude: { 'claude-haiku-5-5': 5 } }));
    const launch = modelLaunchCatalog(ENGINE_CLAUDE, undefined, undefined, tiers);
    expect(launch.models[0]).toMatchObject({ tier: 5 });
    expect(launch.models.find(entry => entry.model === 'claude-haiku-5-5')).toMatchObject({ tier: 5 });
    expect(launch.models.find(entry => entry.model === 'claude-opus-5-5')).toMatchObject({ tier: 4 });
  });

  it('offers session-only max independently of the persistent ceiling', () => {
    for (const entry of modelLaunchCatalog(ENGINE_CLAUDE).models) {
      expect(entry.session_efforts).toEqual(entry.efforts.length > 0 ? ['max'] : []);
    }
    for (const model of ['claude-opus-4-6', 'claude-sonnet-4-6']) {
      expect(modelLaunchCatalog(ENGINE_CLAUDE).models.find(entry => entry.model === model)).toMatchObject({ efforts: ['low', 'medium', 'high'], session_efforts: ['max'] });
    }
    for (const engine of [ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI] as Engine[]) {
      expect(modelLaunchCatalog(engine).models.every((entry) => entry.session_efforts.length === 0)).toBe(true);
    }
  });
});
