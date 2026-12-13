import { describe, expect, it, vi } from 'vitest';
import {
  API_SURFACES,
  createSurfaceRouting,
  effectiveSurfaceFallback,
  identityRouting,
  isApiSurfaceId,
  storedBackend,
  storedFallback,
  storedProviderKey,
  effectiveSurfaceProviderKey,
} from '../../../src/services/api-surfaces.js';
import {
  createGatewayBackends,
  resolveGenerationModel,
  type GatewayBackend,
} from '../../../src/services/gateway-backends.js';
import { ApiError } from '../../../src/http/errors.js';
import { OwnerUnavailableError } from '../../../src/control-plane/commands.js';
import { SettingsService } from '../../../src/services/settings.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

/** Routing over an owner's settings, and the admin write that changes one. */
function routingOver(values: Record<string, string> = {}) {
  const updatedAt = '2026-07-28T00:00:00Z';
  const memory = memoryOwner({ versions: Object.entries(values).map(([name, version]) => ({ name, version, updatedAt })) });
  const settings = new SettingsService(memory.db);
  return { memory, routing: createSurfaceRouting(memory.db), set: (name: string, value: string) => settings.set(name, value) };
}

describe('api surfaces', () => {
  it('keeps keys and kill switches on the surface, not the backend', () => {
    expect(API_SURFACES.openai).toMatchObject({ basePath: '/v1', keyEngine: 'codex', identityBackend: 'codex', disabledFlag: 'openai_api_disabled' });
    expect(API_SURFACES.anthropic).toMatchObject({ basePath: '/anthropic/v1', wire: 'anthropic', keyEngine: 'claude', disabledFlag: 'claude_api_disabled' });
    expect(API_SURFACES.grok).toMatchObject({ basePath: '/grok/v1', wire: 'openai', keyEngine: 'grok', disabledFlag: 'grok_api_disabled' });
    expect(API_SURFACES.kimi).toMatchObject({ basePath: '/kimi/v1', wire: 'openai', keyEngine: 'kimi', identityBackend: 'kimi', disabledFlag: 'kimi_api_disabled', backendFlag: 'api_surface_backend_kimi' });
    expect(isApiSurfaceId('kimi')).toBe(true);
    expect(isApiSurfaceId('anthropic')).toBe(true);
    expect(isApiSurfaceId('claude')).toBe(false);
  });

  it('reads a missing or unparseable backend row as the identity backend', () => {
    expect(storedBackend(null, 'openai')).toBe('codex');
    expect(storedBackend('', 'anthropic')).toBe('claude');
    expect(storedBackend('gemini', 'grok')).toBe('grok');
    expect(storedBackend(' Claude ', 'openai')).toBe('claude');
    return expect(identityRouting.backendFor('anthropic')).resolves.toBe('claude');
  });

  it('routes every request by the stored value, so an admin change applies at once', async () => {
    const { routing, set } = routingOver({ api_surface_backend_openai: 'claude' });
    expect(await routing.backendFor('openai')).toBe('claude');
    expect(await routing.backendFor('anthropic')).toBe('claude');
    expect(await routing.backendFor('grok')).toBe('grok');
    await set('api_surface_backend_openai', 'grok');
    await set('api_surface_backend_anthropic', 'gemini');
    expect(await routing.backendFor('openai')).toBe('grok');
    expect(await routing.backendFor('anthropic')).toBe('claude');
  });

  it('reads source and provider key pin per request too', async () => {
    const { routing, set } = routingOver();
    expect(await routing.sourceFor!('openai')).toBe('emulated');
    expect(await routing.providerKeyFor!('openai')).toBeNull();
    await set(API_SURFACES.openai.sourceFlag, 'upstream');
    await set(API_SURFACES.openai.providerKeyFlag, '7');
    expect(await routing.sourceFor!('openai')).toBe('upstream');
    expect(await routing.providerKeyFor!('openai')).toBe(7);
    expect(await routing.sourceFor!('anthropic')).toBe('emulated');
  });

  it('never routes from a lost owner', async () => {
    const { memory, routing } = routingOver({ api_surface_backend_anthropic: 'grok' });
    vi.spyOn(memory.owner, 'assertOwner').mockImplementation(() => {
      throw new OwnerUnavailableError('Control-plane owner lost');
    });
    for (const read of [routing.backendFor, routing.sourceFor!, routing.fallbackFor!, routing.providerKeyFor!])
      await expect(read('anthropic')).rejects.toThrow('Control-plane owner lost');
  });

  it('reads only an exact emulated fallback, and only beside an upstream default', async () => {
    expect(Object.values(API_SURFACES).map((surface) => surface.fallbackFlag)).toEqual([
      'api_surface_fallback_openai', 'api_surface_fallback_anthropic', 'api_surface_fallback_grok', 'api_surface_fallback_kimi',
    ]);
    expect(storedFallback('emulated')).toBe('emulated');
    expect(storedFallback(' Emulated ')).toBe('emulated');
    for (const raw of [null, undefined, '', 'none', 'upstream', 'yes']) expect(storedFallback(raw)).toBeNull();
    // A provider key pin is a positive integer id; anything else is no pin, and only upstream uses it.
    expect(storedProviderKey(' 12 ')).toBe(12);
    for (const raw of [null, undefined, '', 'none', '0', '-3', '1.5', '01', 'x9']) expect(storedProviderKey(raw)).toBeNull();
    expect(effectiveSurfaceProviderKey('upstream', '4')).toBe(4);
    expect(effectiveSurfaceProviderKey('emulated', '4')).toBeNull();
    expect(effectiveSurfaceFallback('upstream', 'emulated')).toBe('emulated');
    expect(effectiveSurfaceFallback('emulated', 'emulated')).toBeNull();
    expect(await identityRouting.fallbackFor!('openai')).toBeNull();
  });

  it('reads the default fallback per request and has none without a stored one', async () => {
    const { routing, set } = routingOver({ api_surface_fallback_anthropic: 'emulated' });
    expect(await routing.fallbackFor!('anthropic')).toBe('emulated');
    expect(await routing.fallbackFor!('openai')).toBeNull();
    await set('api_surface_fallback_anthropic', 'none');
    expect(await routing.fallbackFor!('anthropic')).toBeNull();
  });
});

describe('gateway backends', () => {
  const ctx = { db: {} as never, env: {} as never, keyring: {} as never };

  it('builds each engine bundle once, so Grok keeps a single auth owner', () => {
    const backends = createGatewayBackends(ctx);
    expect(backends.get('grok')).toBe(backends.get('grok'));
    expect(backends.get('kimi')).toBe(backends.get('kimi'));
    expect(backends.get('kimi')).not.toBe(backends.get('codex'));
    expect(backends.get('codex')).not.toBe(backends.get('grok'));
  });

  function backend(engine: 'codex' | 'claude' | 'grok' | 'kimi', ids: string[]): GatewayBackend {
    return {
      engine,
      authSnapshot: async () => null,
      onExecSuccess: () => undefined,
      models: {
        resolve: async (value) => {
          const id = typeof value === 'string' ? value.trim() : '';
          if (id === '') return ids[0]!;
          if (ids.includes(id)) return id;
          throw new ApiError('Unsupported model', { status: 404, code: 'model_not_found' });
        },
        catalog: async () => [],
        info: (id) => ({ id, display_name: id, created: 0, owned_by: engine }),
      },
    };
  }

  it('maps a native-family model id of the surface to the backend default', async () => {
    const claude = backend('claude', ['claude-sonnet-5', 'claude-opus-5']);
    expect(await resolveGenerationModel(claude, 'codex', 'gpt-6-sol')).toBe('claude-sonnet-5');
    for (const model of ['k3', 'k3-256k', 'k3.1-pro', 'kimi-for-coding', 'kimi-code/k3']) {
      expect(await resolveGenerationModel(claude, 'kimi', model)).toBe('claude-sonnet-5');
    }
    expect(await resolveGenerationModel(backend('kimi', ['k3.1-pro']), 'grok', 'grok-4.7')).toBe('k3.1-pro');
    expect(await resolveGenerationModel(claude, 'codex', 'claude-opus-5')).toBe('claude-opus-5');
    expect(await resolveGenerationModel(backend('codex', ['gpt-6-sol']), 'claude', 'claude-sonnet-5')).toBe('gpt-6-sol');
    expect(await resolveGenerationModel(backend('grok', ['grok-4.7']), 'claude', 'claude-3-5-haiku-latest')).toBe('grok-4.7');
  });

  it('stays strict for ids outside the native family and for identity routing', async () => {
    const claude = backend('claude', ['claude-sonnet-5']);
    await expect(resolveGenerationModel(claude, 'codex', 'llama-3')).rejects.toMatchObject({ status: 404 });
    await expect(resolveGenerationModel(claude, 'claude', 'claude-nope')).rejects.toMatchObject({ status: 404 });
    await expect(resolveGenerationModel(claude, 'grok', 'gpt-6-sol')).rejects.toMatchObject({ status: 404 });
  });

  it('resolves leniently on the identity backend after a fallback, still naming the model that runs', async () => {
    const codex = backend('codex', ['gpt-6-astra', 'gpt-6.1-sol']);
    // A provider id the catalog knows runs as itself; another id of the family runs on the default.
    expect(await resolveGenerationModel(codex, 'codex', 'gpt-6.1-sol', { lenient: true })).toBe('gpt-6.1-sol');
    for (const model of ['gpt-4o', 'gpt-4.1-mini', 'o3', 'o4-mini', 'chatgpt-4o-latest', 'codex-mini-latest']) {
      expect(await resolveGenerationModel(codex, 'codex', model, { lenient: true })).toBe('gpt-6-astra');
    }
    const claude = backend('claude', ['claude-sonnet-5', 'claude-opus-5']);
    expect(await resolveGenerationModel(claude, 'claude', 'claude-opus-5', { lenient: true })).toBe('claude-opus-5');
    expect(await resolveGenerationModel(claude, 'claude', 'claude-3-7-sonnet-20250219', { lenient: true })).toBe('claude-sonnet-5');
    // Other families, and the same ids without lenient, stay strict.
    await expect(resolveGenerationModel(codex, 'codex', 'text-embedding-3-small', { lenient: true })).rejects.toMatchObject({ status: 404 });
    await expect(resolveGenerationModel(codex, 'codex', 'davinci-002', { lenient: true })).rejects.toMatchObject({ status: 404 });
    await expect(resolveGenerationModel(claude, 'claude', 'gpt-4o', { lenient: true })).rejects.toMatchObject({ status: 404 });
    await expect(resolveGenerationModel(codex, 'codex', 'gpt-4o')).rejects.toMatchObject({ status: 404 });
  });

  it('keeps an admin-disabled model strict even when lenient', async () => {
    const disabled: GatewayBackend = {
      ...backend('claude', ['claude-sonnet-5']),
      models: {
        ...backend('claude', ['claude-sonnet-5']).models,
        resolve: async () => {
          throw new ApiError('Model disabled', { status: 403, code: 'model_disabled' });
        },
      },
    };
    await expect(resolveGenerationModel(disabled, 'claude', 'claude-opus-5', { lenient: true })).rejects.toMatchObject({ status: 403 });
  });
});
