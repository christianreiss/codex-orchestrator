import { describe, it, expect } from 'vitest';
import {
  OPENAI_DEFAULT_MODEL,
  OPENAI_LEGACY_MODEL_UPGRADES,
  OPENAI_MODELS,
  UnsupportedModelError,
  buildModelObject,
  isSupportedModel,
  resolveRequestedModel,
} from '../../../src/services/openai-models.js';
import { createGatewayBackends } from '../../../src/services/gateway-backends.js';
import { createDbFake } from '../../helpers/db-fake.js';

describe('resolveRequestedModel', () => {
  it('falls back to the default for empty, blank and non-string values', () => {
    expect(resolveRequestedModel('')).toBe(OPENAI_DEFAULT_MODEL);
    expect(resolveRequestedModel(' ')).toBe(OPENAI_DEFAULT_MODEL);
    expect(resolveRequestedModel('   ')).toBe(OPENAI_DEFAULT_MODEL);
    expect(resolveRequestedModel(undefined)).toBe(OPENAI_DEFAULT_MODEL);
    expect(resolveRequestedModel(null)).toBe(OPENAI_DEFAULT_MODEL);
    expect(resolveRequestedModel(42)).toBe(OPENAI_DEFAULT_MODEL);
    expect(resolveRequestedModel({ id: 'gpt-5.6-terra' })).toBe(OPENAI_DEFAULT_MODEL);
  });

  it('passes every catalog model through unchanged', () => {
    expect(OPENAI_MODELS.length).toBeGreaterThan(0);
    for (const id of OPENAI_MODELS) {
      expect(isSupportedModel(id)).toBe(true);
      expect(resolveRequestedModel(id)).toBe(id);
      expect(resolveRequestedModel(`  ${id}  `)).toBe(id);
    }
  });

  it('upgrades every legacy alias, case-insensitively', () => {
    const legacy = Object.entries(OPENAI_LEGACY_MODEL_UPGRADES);
    expect(legacy.length).toBeGreaterThan(0);
    for (const [alias, upgraded] of legacy) {
      expect(resolveRequestedModel(alias)).toBe(upgraded);
      expect(resolveRequestedModel(alias.toUpperCase())).toBe(upgraded);
    }
    // Explicit mixed-case spelling of a known alias.
    expect(resolveRequestedModel('GPT-5.3-Codex')).toBe(OPENAI_LEGACY_MODEL_UPGRADES['gpt-5.3-codex']);
  });

  it('throws for unknown models', () => {
    expect(() => resolveRequestedModel('gpt-4o')).toThrow(UnsupportedModelError);
  });

  it('rejects inherited Object.prototype keys instead of resolving them', () => {
    for (const name of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
      expect(() => resolveRequestedModel(name)).toThrow(UnsupportedModelError);
    }
  });
});

describe('buildModelObject', () => {
  it('reports a stable created timestamp and owner', () => {
    const first = buildModelObject('gpt-5.6-terra');
    const second = buildModelObject('gpt-5.6-terra');
    expect(first).toEqual({
      id: 'gpt-5.6-terra',
      object: 'model',
      created: Math.floor(Date.UTC(2026, 0, 1) / 1000),
      owned_by: 'codex-orchestrator',
    });
    // Must not move between polls the way Date.now() would.
    expect(second.created).toBe(first.created);
  });
});

describe('the Codex gateway catalog', () => {
  const catalog = () => createGatewayBackends({ db: createDbFake() as never, env: {} as never, keyring: {} as never }).get('codex').models.catalog();

  it('lists the catalog in order, each id once', async () => {
    const list = await catalog();
    expect(list.map((m) => m.id)).toEqual([...OPENAI_MODELS]);
    expect(new Set(list.map((m) => m.id)).size).toBe(list.length);
    for (const entry of list) expect(entry).toMatchObject(buildModelObject(entry.id));
  });

  it('offers no deprecated model', async () => {
    const deprecated = Object.keys(OPENAI_LEGACY_MODEL_UPGRADES);
    expect(deprecated).toEqual(expect.arrayContaining(['gpt-5.5', 'gpt-5.3-codex-spark']));
    expect((await catalog()).filter((m) => deprecated.includes(m.id))).toEqual([]);
  });
});
