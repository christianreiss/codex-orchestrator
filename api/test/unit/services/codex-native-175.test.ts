import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ClientConfigService, renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import schema from '../../../src/services/codex-config-schema.json' with { type: 'json' };
import { createDbFake } from '../../helpers/db-fake.js';

const flags175 = ['mcp_refresh_reason_telemetry', 'pets', 'pets_creation'];
const provider = (extra: Record<string, unknown> = {}) => ({ name: 'Acme', base_url: 'https://llm.example.test/v1',
  env_key: 'ACME_API_KEY', usage_url: 'https://llm.example.test/v1/usage/me', ...extra });
const gatewayOAuth = { authorization_url: 'https://idp.example.test/authorize', client_id: 'audit-client', token_url: 'https://idp.example.test/token' };
// Bearer Authorization delivery or an exported credential pins usage_url to the gateway origin (0.175 gateway_oauth.rs).
const gatewayProvider = (usageUrl: string, oauth: Record<string, unknown> = gatewayOAuth) => ({ name: 'Audit gateway',
  base_url: 'https://gateway.example.test/v1', usage_url: usageUrl, gateway_oauth: oauth });
const all175 = (width = 120, pets = false) => ({
  features: Object.fromEntries(flags175.map(key => [key, pets])),
  tui: { max_conversation_width: width },
  model_providers: { 'acme.usage': provider() },
});
const render = (version: string | null, settings: unknown) => renderTomlForHost({ settings,
  host: { clientVersion: version } as never, baseUrl: null, apiKey: null });
const profileOf = (native: unknown) => ({ profiles: [{ name: 'audit', native_settings: native }] });

describe('Codex 0.175 bundled schema', () => {
  it('adds exactly the 0.175 paths and still keeps the three retained definitions', () => {
    const definitions = schema.definitions as Record<string, { properties?: Record<string, unknown> }>;
    const rootFeatures = Object.keys((schema.properties.features as { properties: object }).properties);
    const profileFeatures = Object.keys((definitions.ConfigProfile?.properties?.features as { properties: object }).properties);
    for (const key of flags175) {
      expect(rootFeatures).toContain(key);
      expect(profileFeatures).toContain(key);
    }
    expect(definitions.Tui?.properties?.max_conversation_width).toMatchObject({ minimum: 20, maximum: 65535, type: 'integer' });
    expect(Object.keys(definitions.ModelProviderInfo?.properties ?? {})).toContain('usage_url');
    expect(definitions.RealtimeVoice).toBeDefined();
    expect(definitions.WebSearchProvider).toBeDefined();
    expect(rootFeatures).toContain('hosted_search_policy');
    expect(profileFeatures).toContain('hosted_search_policy');
  });
});

describe('Codex 0.175 native settings', () => {
  it('roundtrips add, change and remove in root and profile scopes', async () => {
    const service = new ClientConfigService(createDbFake() as never);
    const settingsOf = (native: unknown) => ({ native_settings: native, profiles: [{ name: 'audit', native_settings: native }] });
    // Every stage is stored over the previous one; the fetch check uses a fresh
    // store because the DB fake does not order revisions.
    const stage = async (native: unknown) => {
      const stored = await service.store({ settings: settingsOf(native) });
      const fresh = new ClientConfigService(createDbFake() as never);
      await fresh.store({ settings: settingsOf(native) });
      const fetched = await fresh.adminFetch();
      expect(fetched.settings?.native_settings).toEqual(native);
      expect(fetched.settings?.profiles[0]?.native_settings).toEqual(native);
      return [stored.content, service.render(stored.settings).profiles![0]!.content];
    };

    for (const content of await stage(all175())) {
      for (const key of flags175) expect(content).toContain(`${key} = false`);
      expect(content).toContain('max_conversation_width = 120');
      expect(content).toContain('[model_providers."acme.usage"]');
      expect(content).toContain('usage_url = "https://llm.example.test/v1/usage/me"');
    }

    const changed = { ...all175(80, true), model_providers: { 'acme.usage': provider({ usage_url: 'http://127.0.0.1:8080/usage' }) } };
    for (const content of await stage(changed)) {
      for (const key of flags175) expect(content).toContain(`${key} = true`);
      expect(content).toContain('max_conversation_width = 80');
      expect(content).toContain('usage_url = "http://127.0.0.1:8080/usage"');
      expect(content).not.toMatch(/max_conversation_width = 120|v1\/usage\/me/);
    }

    const removed = await service.store({ settings: { native_settings: {}, profiles: [{ name: 'audit', native_settings: {} }] } });
    expect(removed.content).not.toMatch(/pets|mcp_refresh_reason_telemetry|max_conversation_width|usage_url/);
  });

  const added175 = [
    ...flags175.map(key => ({ features: { [key]: false } })),
    { tui: { max_conversation_width: 20 } },
    { model_providers: { acme: provider() } },
  ];
  it.each(added175)('gates exact 0.175 root/profile additions: %j', native => {
    for (const settings of [{ native_settings: native }, profileOf(native)]) {
      expect(() => render('0.174.0', settings)).toThrow(/0\.175\.0/);
      expect(() => render(null, settings)).toThrow(/0\.175\.0.*unreported/);
      expect(() => render('0.175.0', settings)).not.toThrow();
    }
  });

  it('renders the new keys for a 0.175 host and refuses them for a 0.174 host', () => {
    const settings = { native_settings: all175(), profiles: [{ name: 'audit', features: { pets: true } }] };
    expect(() => render('0.174.0', settings)).toThrow(/codex native settings require CLI 0\.175\.0 or newer; observed 0\.174\.0/);
    const content = render('0.175.0', settings).content;
    expect(content).toContain('pets_creation = false');
    expect(content).toContain('max_conversation_width = 120');
    expect(content).toContain('usage_url = "https://llm.example.test/v1/usage/me"');
  });

  it('gates structured profile features and keeps map identifiers opaque', () => {
    expect(() => render('0.174.0', { profiles: [{ name: 'audit', features: { pets: true } }] })).toThrow(/0\.175\.0/);
    expect(() => render('0.175.0', { profiles: [{ name: 'audit', features: { pets: true } }] })).not.toThrow();
    expect(() => render('0.174.0', { native_settings: { model_providers: { usage_url: { name: 'Acme', base_url: 'https://llm.example.test/v1', env_key: 'ACME_API_KEY' } } } })).not.toThrow();
    expect(() => render('0.174.0', { native_settings: { mcp_servers: { 'features.pets': { command: '/bin/false' } } } })).not.toThrow();
    expect(() => render('0.174.0', { native_settings: { tui: { collapse_turn_details: true } } })).not.toThrow();
  });

  it.each([
    { tui: { max_conversation_width: 19 } },
    { tui: { max_conversation_width: 65536 } },
    { tui: { max_conversation_width: 80.5 } },
    { tui: { max_conversation_width: '80' } },
    { features: { pets: 'yes' } },
    { model_providers: { acme: provider({ usage_url: 42 }) } },
  ])('rejects invalid new types and ranges: %j', native => {
    expect(() => normalizeCodexNativeSettings(native)).toThrow();
  });
});

describe('Codex 0.175 provider usage_url load rule', () => {
  it.each([
    [{ acme: provider() }, null],
    [{ acme: provider({ usage_url: 'http://localhost:9000/usage' }) }, null],
    [{ acme: provider({ usage_url: 'http://[::1]:9000/usage' }) }, null],
    [{ acme: provider({ usage_url: 'http://llm.example.test/usage' }) }, /usage_url: expected HTTPS \(or loopback HTTP\)/],
    [{ acme: provider({ usage_url: 'https://user:secret@llm.example.test/usage' }) }, /usage_url: expected HTTPS/],
    [{ acme: provider({ usage_url: 'https://llm.example.test/usage#frag' }) }, /usage_url: expected HTTPS/],
    [{ acme: provider({ usage_url: 'not a url' }) }, /usage_url: expected HTTPS/],
    [{ acme: provider({ requires_openai_auth: true, env_key: undefined }) }, /usage_url: requires a custom provider with its own authentication/],
    [{ acme: provider({ name: 'Google Cloud Vertex AI' }) }, /usage_url: requires a custom provider/],
    [{ acme: provider({ name: 'Amazon Bedrock' }) }, /usage_url: requires a custom provider/],
    [{ acme: provider({ env_key: undefined, aws: { profile: 'p' } }) }, /usage_url: requires a custom provider/],
    [{ 'amazon-bedrock': { usage_url: 'https://bedrock.example.test/usage' } }, /usage_url: requires a custom provider/],
    [{ gcp: { usage_url: 'https://vertex.example.test/usage' } }, /usage_url: requires a custom provider/],
    [{ gw: gatewayProvider('https://gateway.example.test/usage/me') }, null],
    [{ gw: gatewayProvider('https://usage.example.test/me') }, /usage_url: gateway credentials require the same scheme, host, and port as base_url/],
    [{ gw: gatewayProvider('https://usage.example.test/me', { credential_export: { command: '/never-run/export' } }) }, /usage_url: gateway credentials require the same/],
    [{ gw: gatewayProvider('https://usage.example.test/me', { ...gatewayOAuth, delivery: { kind: 'header', name: 'X-Gateway-Token', scheme: 'Bearer' } }) }, null],
    [{ openai: { model_catalog_url: 'https://chatgpt.com/backend-api/codex/models', usage_url: 'https://chatgpt.com/u' } }, /built-in openai only consumes model_catalog_url/],
  ] as const)('%j', (providers, error) => {
    const clean = JSON.parse(JSON.stringify(providers));
    const check = () => normalizeCodexNativeSettings({ model_providers: clean });
    if (error === null) expect(check).not.toThrow();
    else expect(check).toThrow(error);
  });

  it('never echoes the endpoint value in the error', () => {
    try {
      normalizeCodexNativeSettings({ model_providers: { acme: provider({ usage_url: 'https://user:topsecret@llm.example.test/u' }) } });
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('topsecret');
    }
  });
});

function withNativeHome(prefix: string, run: (bin: string, home: string, env: Record<string, string>) => void): void {
  const bin = process.env.CODEX_NATIVE_TEST_BIN!;
  const home = mkdtempSync(join(tmpdir(), prefix));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(home, 'home'), CODEX_HOME: home };
  mkdirSync(env.HOME);
  try {
    const version = spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout;
    // Everything here is a 0.175 key; an older binary rejects or ignores it.
    if (!/\b0\.(17[5-9]|1[89]\d)\./.test(version)) return;
    run(bin, home, env);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const load = (bin: string, env: Record<string, string>) => spawnSync(bin, ['features', 'list'], { env, encoding: 'utf8', timeout: 15000 });

describe.skipIf(!process.env.CODEX_NATIVE_TEST_BIN)('Codex 0.175 actual loader', () => {
  it('loads rendered root/profile without auth', () => {
    withNativeHome('codex-175-parser-', (bin, home, env) => {
      const native = { ...all175(), model_provider: 'acme.usage' };
      const result = new ClientConfigService({} as never).render({ native_settings: native, profiles: [{ name: 'audit', native_settings: native }] });
      expect(result.profiles).toHaveLength(1);
      for (const content of [result.content, ...result.profiles!.map(profile => profile.content)]) {
        writeFileSync(join(home, 'config.toml'), content);
        const probe = load(bin, env);
        expect(probe.error).toBeUndefined();
        expect(probe.status, probe.stderr).toBe(0);
        expect(probe.stderr).not.toMatch(/failed to load|Error loading|unknown/i);
        for (const key of flags175) expect(probe.stdout).toMatch(new RegExp(`^${key}\\s.*false\\s*$`, 'm'));
        expect(existsSync(join(home, 'auth.json'))).toBe(false);
      }
    });
  });

  it('refuses the usage_url forms the central validator refuses', () => {
    withNativeHome('codex-175-usage-', (bin, home, env) => {
      const flat = (value: Record<string, unknown>) => Object.entries(value).filter(([, item]) => typeof item !== 'object')
        .map(([key, item]) => `${key} = ${JSON.stringify(item)}`).join('\n');
      const crossOrigin = gatewayProvider('https://usage.example.test/me');
      // 0.178 dropped the requires_openai_auth refusal; the central rule keeps it for every host.
      const strict = /\b0\.17[5-7]\./.test(spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout);
      for (const body of [...(strict ? [flat(provider({ requires_openai_auth: true }))] : []), flat(provider({ usage_url: 'http://llm.example.test/usage' })),
        `${flat(crossOrigin)}\n[model_providers.acme.gateway_oauth]\n${flat(gatewayOAuth)}`]) {
        writeFileSync(join(home, 'config.toml'), `model_provider = "acme"\n[model_providers.acme]\n${body}\n`);
        const probe = load(bin, env);
        expect(probe.status, `${body}: ${probe.stderr}`).not.toBe(0);
        expect(probe.stderr).toMatch(/usage_url/);
      }
    });
  });
});
