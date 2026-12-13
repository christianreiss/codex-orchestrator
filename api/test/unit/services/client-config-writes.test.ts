import { describe, expect, it, vi } from 'vitest';
import { clientConfigDocuments } from '../../../src/db/schema.js';
import { ClientConfigService } from '../../../src/services/client-config.js';
import { ModelDefaultsService } from '../../../src/services/model-defaults.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';

const operations = {
  config: ['codex', (db) => new ClientConfigService(db).store({ settings: {} })],
  model: ['claude', (db) => new ModelDefaultsService(db).set('claude', { model: 'claude-sonnet-5' })],
  'Grok provisioning': ['grok', (db) => new ModelDefaultsService(db).ensureGrokDefaults()],
  'Kimi provisioning': ['kimi', (db) => new ModelDefaultsService(db).ensureKimiDefaults()],
} satisfies Record<string, [string, (db: never) => Promise<unknown>]>;
const names = Object.keys(operations) as Array<keyof typeof operations>;

describe('Canonical config writes', () => {
  it.each(names)('publishes %s updates only after commit', async operation => {
    const [engine, save] = operations[operation];
    const { db, fake, state, close } = memoryOwner();
    const heads = () => state.snapshot().table('clientConfigDocuments').by('engine', engine);
    const publish = vi.spyOn(wsPublisher, 'publish').mockImplementation(() => { expect(heads()).toHaveLength(1); });
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) await save(db as never);
      // The second write is unchanged and has no invalidation to publish.
      expect(publish).toHaveBeenCalledOnce();
      expect(persisted(fake, clientConfigDocuments)).toHaveLength(1);
    } finally {
      publish.mockRestore();
      close();
    }
  });

  it.each(names)('keeps the state and publishes nothing when the %s commit fails, and a retry saves', async operation => {
    const [engine, save] = operations[operation];
    const { db, fake, state, close } = memoryOwner();
    const publish = vi.spyOn(wsPublisher, 'publish');
    const failure = new Error('rolled back');
    vi.spyOn(fake, 'insert').mockImplementationOnce(() => { throw failure; });
    try {
      await expect(save(db as never)).rejects.toBe(failure);
      expect(publish).not.toHaveBeenCalled();
      expect(state.snapshot().table('clientConfigDocuments').by('engine', engine)).toEqual([]);
      await save(db as never);
      expect(publish).toHaveBeenCalledOnce();
      expect(persisted(fake, clientConfigDocuments)).toHaveLength(1);
    } finally {
      publish.mockRestore();
      close();
    }
  });

  it('gives two simultaneous first-use provisions one document', async () => {
    const { db, fake, close } = memoryOwner();
    try {
      const defaults = () => new ModelDefaultsService(db);
      const created = await Promise.all([defaults().ensureGrokDefaults(), defaults().ensureGrokDefaults()]);
      expect(created.sort()).toEqual([false, true]);
      expect(persisted(fake, clientConfigDocuments)).toHaveLength(1);
    } finally { close(); }
  });

  it('keeps saved digest conflicts of operator Grok writes effective', async () => {
    const db = createDbFake();
    const configs = new ClientConfigService(db as never);
    const saved = await configs.store({ settings: { model: 'grok-4.5', reasoning_effort: 'low' } }, null, 'grok');
    expect(saved.settings).toMatchObject({ model: 'grok-4.5', reasoning_effort: 'low' });
    await expect(configs.store({ settings: { model: 'grok-4.6' }, sha256: 'f'.repeat(64) }, null, 'grok'))
      .rejects.toMatchObject({ status: 422, param: 'sha256' });
    expect(db.tables.get(clientConfigDocuments)).toHaveLength(1);
  });

  it.each(['codex', 'claude', 'grok', 'kimi'] as const)('guards the %s missing state and keeps omitted revisions compatible', async engine => {
    const db = createDbFake();
    const configs = new ClientConfigService(db as never);
    expect(await configs.adminFetch(engine)).toEqual({ status: 'missing', revision: null });
    const saved = await configs.store({ settings: {}, expected_revision: null }, null, engine);
    expect(saved.revision).toBe('1');
    expect((await configs.adminFetch(engine)).revision).toBe(saved.revision);
    await expect(configs.store({ settings: {}, expected_revision: null }, null, engine))
      .rejects.toMatchObject({ status: 409, code: 'config_revision_conflict' });
    expect((await configs.store({ settings: {} }, null, engine)).change).toBe('unchanged');
    expect(db.tables.get(clientConfigDocuments)).toHaveLength(1);
  });

  it.each([0, false, '', ' 1', '0', '-1', '1.0', {}, []])('rejects malformed expected revisions: %j', async expected_revision => {
    const configs = new ClientConfigService(createDbFake() as never);
    await expect(configs.store({ settings: {}, expected_revision }))
      .rejects.toMatchObject({ status: 422, param: 'expected_revision' });
  });
});
