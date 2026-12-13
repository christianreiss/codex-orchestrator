import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clientConfigDocuments } from '../../../src/db/schema.js';
import { ClientConfigService } from '../../../src/services/client-config.js';
import { DEFAULT_CODEX_MODEL } from '../../../src/services/codex-model-upgrades.js';
import { ModelDefaultsService } from '../../../src/services/model-defaults.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../../src/util/engine.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const handle = await getTestDb();

// The revision is the id MySQL generates. Run these with TEST_USE_DB=1 against
// a disposable server.
describe.skipIf(!handle)('atomic configuration revisions against MySQL', () => {
  const ownedIds = new Set<number>();
  const engines = [ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI];
  let owner: SqlOwner;
  const service = () => new ClientConfigService(owner.db);
  const remember = (revision: string | null) => {
    if (revision !== null) ownedIds.add(Number(revision));
  };
  async function store(engine: Engine, settings: unknown, expected_revision?: string | null) {
    const result = await service().store({ settings, expected_revision }, null, engine);
    if (result.change !== 'unchanged') remember(result.revision);
    return result;
  }

  beforeEach(async () => { owner = await sqlOwner(handle!.db); });
  afterEach(async () => {
    vi.restoreAllMocks();
    owner.close();
    if (ownedIds.size) await handle!.db.delete(clientConfigDocuments).where(inArray(clientConfigDocuments.id, [...ownedIds]));
    ownedIds.clear();
  });
  afterAll(async () => { await handle?.pool.end(); });

  it.each(engines)('allows one winner for two %s writers using the same revision', async engine => {
    const initial = await store(engine, { orchestrator_mcp_enabled: true });
    const outcomes = await Promise.allSettled([
      store(engine, { orchestrator_mcp_enabled: false }, initial.revision),
      store(engine, { orchestrator_mcp_enabled: false, mcp_servers: [{ name: 'revision-test', command: 'test-mcp' }] }, initial.revision),
    ]);
    const winner = outcomes.find(result => result.status === 'fulfilled');
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const loser = outcomes.find(result => result.status === 'rejected');
    expect(loser && 'reason' in loser && loser.reason).toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect((await service().adminFetch(engine)).revision).toBe(winner && 'value' in winner && winner.value.revision);
  });

  it('atomically rejects the losing create with expected_revision:null', async () => {
    // A unique test-only engine key isolates the empty-range case without
    // deleting pre-existing canonical documents. Rendering follows Codex.
    const engine = `rev-${randomUUID().slice(0, 8)}` as Engine;
    // The isolated key has no engine defaults. Supply a native field so the
    // requests reach the insert race instead of rejecting an empty document.
    const settings = { model: DEFAULT_CODEX_MODEL };
    expect(await service().adminFetch(engine)).toEqual({ status: 'missing', revision: null });
    const outcomes = await Promise.allSettled([
      store(engine, { ...settings, orchestrator_mcp_enabled: true }, null),
      store(engine, { ...settings, orchestrator_mcp_enabled: false }, null),
    ]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const winner = outcomes.find(result => result.status === 'fulfilled');
    const loser = outcomes.find(result => result.status === 'rejected');
    expect(loser && 'reason' in loser && loser.reason).toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect((await service().adminFetch(engine)).revision).toBe(winner && 'value' in winner && winner.value.revision);
  });

  it.each(engines)('detects %s settings-only edits with an unchanged rendered hash', async engine => {
    const initial = await store(engine, { orchestrator_mcp_enabled: true });
    const updated = await store(engine, { ...initial.settings, orchestrator_mcp_enabled: false }, initial.revision);
    expect(updated.sha256).toBe(initial.sha256);
    expect(updated.content).toBe(initial.content);
    expect(updated.revision).not.toBe(initial.revision);
    expect(updated.change).toBe('updated');
    await expect(store(engine, initial.settings, initial.revision)).rejects.toMatchObject({
      status: 409, code: 'config_revision_conflict',
      extra: { current_revision: updated.revision, expected_revision: initial.revision },
    });
    const unchanged = await store(engine, updated.settings, updated.revision);
    expect(unchanged.revision).toBe(updated.revision);
    expect(unchanged.change).toBe('unchanged');
  });

  it.each(engines)('merges a %s model default into a config write that landed under it, and keeps refusing a named revision', async engine => {
    const initial = await store(engine, { orchestrator_mcp_enabled: true });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const originalStore = ClientConfigService.prototype.store;
    let paused = false;
    vi.spyOn(ClientConfigService.prototype, 'store').mockImplementation(async function (this: ClientConfigService, payload, sourceHostId, selectedEngine) {
      if (!paused && selectedEngine === engine && payload.expected_revision === initial.revision) {
        paused = true;
        entered();
        await gate;
      }
      return originalStore.call(this, payload, sourceHostId, selectedEngine);
    });
    const defaults = new ModelDefaultsService(owner.db);
    const current = await defaults.get(engine);
    const selected = current.catalog.find(entry => entry.model !== current.model)!;
    const modelUpdate = defaults.set(engine, { model: selected.model });
    await started;
    // The model update has read the saved settings but not written yet, so this
    // write lands first. The update names no revision of its own: it reads the
    // new settings and merges only its model fields into them.
    let edited: Awaited<ReturnType<typeof store>>;
    try {
      edited = await store(engine, { ...initial.settings, orchestrator_mcp_enabled: false }, initial.revision);
    } finally { release(); }
    await modelUpdate;
    const final = await service().adminFetch(engine);
    remember(final.revision);
    expect(final.revision).not.toBe(edited.revision);
    expect(final.settings).toMatchObject({ model: selected.model, orchestrator_mcp_enabled: false });
    expect((await defaults.get(engine)).model).toBe(selected.model);
    // A writer that names the revision it edited is refused, never merged.
    await expect(store(engine, { ...edited.settings, orchestrator_mcp_enabled: true }, edited.revision))
      .rejects.toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect((await service().adminFetch(engine)).revision).toBe(final.revision);
  });

  it('refuses a model default that meets another write on every attempt', async () => {
    const initial = await store(ENGINE_CODEX, { orchestrator_mcp_enabled: true });
    const originalStore = ClientConfigService.prototype.store;
    let attempts = 0;
    vi.spyOn(ClientConfigService.prototype, 'store').mockImplementation(async function (this: ClientConfigService, payload, sourceHostId, engine) {
      attempts += 1;
      const other = await originalStore.call(this, { settings: { ...initial.settings, orchestrator_mcp_enabled: attempts % 2 === 0 } }, null, engine);
      remember(other.revision);
      return originalStore.call(this, payload, sourceHostId, engine);
    });
    const defaults = new ModelDefaultsService(owner.db);
    const current = await defaults.get(ENGINE_CODEX);
    const selected = current.catalog.find(entry => entry.model !== current.model)!;
    await expect(defaults.set(ENGINE_CODEX, { model: selected.model })).rejects.toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect(attempts).toBe(5);
    expect((await defaults.get(ENGINE_CODEX)).model).toBe(current.model);
  });
});
