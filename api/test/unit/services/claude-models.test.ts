import { describe, it, expect } from 'vitest';
import { ApiError } from '../../../src/http/errors.js';
import {
  CLAUDE_DEFAULT_MODEL,
  CLAUDE_LEGACY_MODEL_UPGRADES,
  CLAUDE_SUPPORTED_MODELS,
  claudeCanonicalModelId,
  createClaudeModelsService,
  normalizeClaudeModelReference,
} from '../../../src/services/claude-models.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

/** No settings stored: every model enabled, no saved default. */
const fakeDb = () => memoryOwner().db;

describe('claude-models', () => {
  it('exposes a non-empty static catalog and a sane default', () => {
    expect(CLAUDE_DEFAULT_MODEL).toBe('claude-sonnet-5');
    expect(CLAUDE_SUPPORTED_MODELS).toEqual([
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-fable-5',
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-opus-4-7',
      'claude-sonnet-4-6',
      'claude-haiku-5-5',
      'claude-opus-4-6',
      'claude-haiku-4-5-20251001',
    ]);
  });

  it('maps legacy model ids onto the current generation', () => {
    expect(CLAUDE_LEGACY_MODEL_UPGRADES['claude-sonnet-4-5']).toBe('claude-sonnet-5-6');
    expect(CLAUDE_LEGACY_MODEL_UPGRADES['claude-3-5-sonnet-20241022']).toBe('claude-sonnet-5-5');
    expect(CLAUDE_LEGACY_MODEL_UPGRADES['claude-3-opus-20240229']).toBe('claude-opus-4-8');
  });

  it('resolves missing/blank model strings to the default', async () => {
    const svc = createClaudeModelsService(fakeDb());
    expect(await svc.resolveRequestedModel(undefined)).toBe(CLAUDE_DEFAULT_MODEL);
    expect(await svc.resolveRequestedModel('')).toBe(CLAUDE_DEFAULT_MODEL);
    expect(await svc.resolveRequestedModel('   ')).toBe(CLAUDE_DEFAULT_MODEL);
  });

  it('resolves canonical and legacy model strings', async () => {
    const svc = createClaudeModelsService(fakeDb());
    expect(await svc.resolveRequestedModel('claude-fable-5')).toBe('claude-fable-5');
    expect(await svc.resolveRequestedModel('claude-opus-5')).toBe('claude-opus-5');
    expect(await svc.resolveRequestedModel('claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(await svc.resolveRequestedModel('CLAUDE-SONNET-5')).toBe('claude-sonnet-5');
    expect(await svc.resolveRequestedModel('claude-opus-4-7')).toBe('claude-opus-4-7');
    expect(await svc.resolveRequestedModel('CLAUDE-SONNET-4-6')).toBe('claude-sonnet-4-6');
    expect(await svc.resolveRequestedModel('claude-3-5-sonnet-latest')).toBe('claude-sonnet-5-5');
  });

  // platform.claude.com/docs/en/about-claude/model-deprecations, checked 2026-10-28:
  // every retired Sonnet names claude-sonnet-5-5 as its recommended replacement.
  it.each([
    'claude-3-sonnet-20240229',
    'claude-3-5-sonnet-20240620',
    'claude-3-5-sonnet-20241022',
    'claude-3-5-sonnet-latest',
    'claude-3-5-sonnet',
    'claude-3-7-sonnet-20250219',
    'claude-3-7-sonnet',
    'claude-3-7-sonnet-latest',
    'claude-sonnet-4-20250514',
    'claude-sonnet-4-0',
  ])('migrates retired or deprecated Sonnet %s to the official successor', async (id) => {
    expect(CLAUDE_LEGACY_MODEL_UPGRADES[id]).toBe('claude-sonnet-5-5');
    expect(normalizeClaudeModelReference(id.toUpperCase() + '[1m]')).toBe('claude-sonnet-5-5[1m]');
    expect(await createClaudeModelsService(fakeDb()).resolveRequestedModel(id)).toBe('claude-sonnet-5-5');
  });

  // Sonnet 4.5 is deprecated; Anthropic's deprecation table names Sonnet 5.6 as its successor.
  it.each([
    'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929',
    'claude-sonnet-4-5-latest',
  ])('migrates deprecated Sonnet 4.5 id %s to Sonnet 5.6', async (id) => {
    expect(CLAUDE_LEGACY_MODEL_UPGRADES[id]).toBe('claude-sonnet-5-6');
    expect(normalizeClaudeModelReference(id.toUpperCase() + '[1m]')).toBe('claude-sonnet-5-6[1m]');
    expect(await createClaudeModelsService(fakeDb()).resolveRequestedModel(id)).toBe('claude-sonnet-5-6');
  });

  it('never reinterprets an already stored active Sonnet 5 or custom ids', () => {
    expect(normalizeClaudeModelReference('claude-sonnet-5')).toBe('claude-sonnet-5');
    expect(normalizeClaudeModelReference('claude-sonnet-5[1m]')).toBe('claude-sonnet-5[1m]');
    expect(normalizeClaudeModelReference('my-provider/claude-3-5-sonnet')).toBe('my-provider/claude-3-5-sonnet');
  });

  it('drops only the `[1m]` modifier for the catalog id', () => {
    expect(claudeCanonicalModelId('claude-opus-4-6[1m]')).toBe('claude-opus-4-6');
    expect(claudeCanonicalModelId(' claude-sonnet-4-5[1M] ')).toBe('claude-sonnet-5-6');
    expect(claudeCanonicalModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(claudeCanonicalModelId('claude-opus-5-6[1m]')).toBe('claude-opus-5-6');
    expect(claudeCanonicalModelId('My-Provider/Model[1m]')).toBe('My-Provider/Model');
  });

  it('keeps active pinned predecessors and canonicalizes their short aliases', async () => {
    const svc = createClaudeModelsService(fakeDb());
    expect(CLAUDE_LEGACY_MODEL_UPGRADES['claude-opus-4-6']).toBeUndefined();
    // Opus 4.5 is deprecated (2026-11-23): both its ids heal to Opus 5.6.
    expect(await svc.resolveRequestedModel('claude-opus-4-5')).toBe('claude-opus-5-6');
    expect(await svc.resolveRequestedModel('claude-opus-4-5-20251101')).toBe('claude-opus-5-6');
    // Opus 5.5 and Sonnet 5.5 stay active predecessors and are never rewritten.
    expect(await svc.resolveRequestedModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(await svc.resolveRequestedModel('claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(CLAUDE_LEGACY_MODEL_UPGRADES['claude-opus-5-5']).toBeUndefined();
    expect(CLAUDE_LEGACY_MODEL_UPGRADES['claude-sonnet-5-5']).toBeUndefined();
    expect(CLAUDE_SUPPORTED_MODELS).not.toContain('claude-opus-4-5-20251101');
    expect(await svc.resolveRequestedModel('claude-haiku-5-5')).toBe('claude-haiku-5-5');
    expect(CLAUDE_LEGACY_MODEL_UPGRADES['claude-haiku-4-5']).toBe('claude-haiku-4-5-20251001');
    expect(await svc.resolveRequestedModel('claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(await svc.resolveRequestedModel('claude-haiku-4-5')).toBe('claude-haiku-4-5-20251001');
  });

  it('throws Anthropic-shaped 404 not_found_error for unsupported ids', async () => {
    const svc = createClaudeModelsService(fakeDb());
    let err: unknown = null;
    try {
      await svc.resolveRequestedModel('gpt-4o');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApiError);
    const apiErr = err as ApiError;
    expect(apiErr.status).toBe(404);
    expect(apiErr.type).toBe('not_found_error');
    expect(apiErr.code).toBe('model_not_found');
    expect(apiErr.param).toBe('model');
  });

  it('404s on inherited Object.prototype names rather than resolving them', async () => {
    const svc = createClaudeModelsService(fakeDb());
    for (const name of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
      let err: unknown = null;
      try {
        await svc.resolveRequestedModel(name);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(404);
      expect(apiErr.code).toBe('model_not_found');
    }
  });

  it('builds an Anthropic-shaped models response body', async () => {
    const svc = createClaudeModelsService(fakeDb());
    const out = await svc.modelsResponse();
    expect(out.data.length).toBe(CLAUDE_SUPPORTED_MODELS.length);
    // Canonical Anthropic Models API envelope.
    expect(out.has_more).toBe(false);
    expect(out.first_id).toBe(CLAUDE_SUPPORTED_MODELS[0]);
    expect(out.last_id).toBe(CLAUDE_SUPPORTED_MODELS[CLAUDE_SUPPORTED_MODELS.length - 1]);
    for (const m of out.data) {
      expect(m.type).toBe('model');
      expect(typeof m.display_name).toBe('string');
      expect(m.display_name.length).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(m.created_at))).toBe(false);
      expect(m.max_input_tokens).toBeGreaterThan(0);
      expect(m.max_tokens).toBeGreaterThan(0);
      expect((CLAUDE_SUPPORTED_MODELS as readonly string[]).includes(m.id)).toBe(true);
      // Retained OpenAI-compat aliases.
      expect(m.object).toBe('model');
      expect(m.owned_by).toBe('anthropic');
      expect(typeof m.created).toBe('number');
    }
    expect(out.object).toBe('list');
  });

  it('retrieves a single model and 404s on an unknown or blank id', async () => {
    const svc = createClaudeModelsService(fakeDb());
    const m = await svc.modelResponse('claude-opus-5');
    expect(m).toMatchObject({
      type: 'model',
      id: 'claude-opus-5',
      display_name: 'Claude Opus 5',
      max_input_tokens: 1_000_000,
      max_tokens: 128_000,
    });
    expect((await svc.modelResponse('claude-haiku-4-5-20251001')).max_input_tokens).toBe(200_000);
    expect(await svc.modelResponse('claude-haiku-5-5')).toMatchObject({ max_input_tokens: 1_000_000, max_tokens: 128_000 });
    expect((await svc.modelResponse('claude-opus-4-5-20251101')).id).toBe('claude-opus-5-6');
    expect((await svc.modelResponse('claude-opus-5-5')).id).toBe('claude-opus-5-5');
    // Legacy aliases resolve to their canonical replacement.
    expect((await svc.modelResponse('claude-sonnet-4-5')).id).toBe('claude-sonnet-5-6');

    for (const bad of ['gpt-4o', '', '   ']) {
      await expect(svc.modelResponse(bad)).rejects.toMatchObject({
        status: 404,
        type: 'not_found_error',
      });
    }
  });
});
