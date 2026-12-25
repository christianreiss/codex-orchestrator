import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ClientConfigService, omitCodexRemovedPaths, renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import schema from '../../../src/services/codex-config-schema.json' with { type: 'json' };

// Schema diff rust-v0.177.4 -> rust-v0.180.0 (0.178.0, 0.179.0 and 0.180.0 are the three steps).
const oauth = { authorization_url: 'https://idp.example.test/auth', token_url: 'https://idp.example.test/token', client_id: 'audit' };
const openaiDelivery = { kind: 'header', name: 'X-Provider-Auth' };
const gateway = (extra: Record<string, unknown> = {}, gatewayExtra: Record<string, unknown> = {}) => ({ model_providers: { audit: {
  name: 'Audit', base_url: 'https://gateway.example.test/v1', requires_openai_auth: true,
  gateway_oauth: { ...oauth, openai_delivery: openaiDelivery, ...gatewayExtra }, ...extra } } });
const hookWith = (handler: Record<string, unknown>) => ({ hooks: { PreToolUse: [{ matcher: '*', hooks: [handler] }] } });
const rule = (extra: Record<string, unknown> = {}) => ({ path: '/etc/audit/token', extract: '(?m)^token=(\\S+)$',
  url_prefixes: ['https://api.example.test/v1'], ...extra });
const masking = (credentials: unknown = { mask_files: true, files: [rule()] },
  features: Record<string, unknown> = { credential_masking: true, network_proxy: true }) => ({ features,
  permissions: { audit: { filesystem: { ':root': 'read' }, network: { enabled: true }, credentials } } });

const flags178 = ['host_skills_read', 'pathless_host_skills', 'prefer_search_mcp', 'reuse_executor_config_for_mcp'];
const flags180 = ['mcp_direct_call_mixed_output', 'rollout_image_blobs'];
const added178: Array<Record<string, unknown>> = [
  ...flags178.flatMap(key => [{ features: { [key]: false } }, { features: { [key]: true } }]),
  { features: { chatgpt_account_switching: false } },
  { skills: { catalog_layout: 'descriptions_and_names' } },
  gateway(),
  hookWith({ type: 'command', command: 'true', includeWorkspaceRoots: false }),
  hookWith({ type: 'mcp_tool', server: 's', tool: 't', includeWorkspaceRoots: true }),
];
const added179: Array<Record<string, unknown>> = [
  { tui: { close_command_center_on_chat_switch: false } },
  { tui: { keymap: { global: { hide_all_sidebars: 'leader o' } } } },
];
const added180: Array<Record<string, unknown>> = [
  ...flags180.map(key => ({ features: { [key]: false } })),
  { features: { mcp_direct_call_mixed_output: true } },
  { features: { guardianv3: { shadow_variant_split: { dedicated_turn: 40, persistent: 60 } } } },
  { otel: { resource_attributes: {} } },
  { otel: { resource_attributes: { 'deployment.region': 'eu' } } },
  { tools: { image_generation: { storage: 'workspace' } } },
  masking({ mask_files: false }),
  masking({ files: [] }),
  masking(),
];
const render = (version: string | null, settings: unknown) => renderTomlForHost({ settings,
  host: { clientVersion: version } as never, baseUrl: null, apiKey: null });
const profileOf = (native: unknown) => ({ profiles: [{ name: 'audit', native_settings: native }] });

describe('Codex 0.180 bundled schema', () => {
  it('is upstream rust-v0.180.0 plus the four retained definitions', () => {
    expect(createHash('sha256').update(readFileSync(new URL('../../../src/services/codex-config-schema.json', import.meta.url))).digest('hex'))
      .toBe('d3430393dd78aac8bae25f0eeff31e3b8fb194a8abec824dcc8882aa956cb5c8');
    const definitions = schema.definitions as Record<string, { properties?: Record<string, unknown> }>;
    const rootFeatures = Object.keys((schema.properties.features as { properties: object }).properties);
    const profileFeatures = Object.keys((definitions.ConfigProfile?.properties?.features as { properties: object }).properties);
    for (const key of [...flags178, ...flags180, 'chatgpt_account_switching', 'hosted_search_policy', 'incremental_tools_legacy_gcp']) {
      expect(rootFeatures).toContain(key);
      expect(profileFeatures).toContain(key);
    }
    expect(definitions.RealtimeVoice).toBeDefined();
    expect(definitions.WebSearchProvider).toBeDefined();
    expect(definitions.ToolsToml?.properties?.client_search_provider).toBeDefined();
  });

  it.each([...added178, ...added179, ...added180])('accepts and preserves %j', native => {
    expect(normalizeCodexNativeSettings(native)).toEqual(native);
  });

  it.each([
    { features: { host_skills_read: 'yes' } },
    { skills: { catalog_layout: 'compact' } },
    gateway({}, { openai_delivery: { kind: 'cookie', name: 'x' } }),
    { tui: { close_command_center_on_chat_switch: 1 } },
    { tui: { keymap: { global: { hide_all_sidebars: 5 } } } },
    { otel: { resource_attributes: { region: 1 } } },
    { tools: { image_generation: { storage: 'cloud' } } },
    { features: { guardianv3: { shadow_variant_split: { dedicated_turn: 100 } } } },
  ])('rejects invalid new values: %j', native => {
    expect(() => normalizeCodexNativeSettings(native)).toThrow();
  });
});

describe('Codex 0.178 / 0.179 / 0.180 per-host gates', () => {
  const steps = [['0.178.0', '0.177.4', added178], ['0.179.0', '0.178.0', added179], ['0.180.0', '0.179.0', added180]] as const;
  it.each(steps.flatMap(([minimum, older, list]) => list.map(native => ({ minimum, older, native }))))(
    'requires an observed $minimum host: $native', ({ minimum, older, native }) => {
      const pattern = minimum.replaceAll('.', '\\.');
      for (const settings of [{ native_settings: native }, profileOf(native)]) {
        expect(() => render(older, settings)).toThrow(new RegExp(pattern));
        expect(() => render(null, settings)).toThrow(new RegExp(`${pattern}.*unreported`));
        expect(() => render(minimum, settings)).not.toThrow();
      }
    });

  it('gates structured root and profile features, even when false', () => {
    expect(() => render('0.177.4', { features: { prefer_search_mcp: false } })).toThrow(/0\.178\.0/);
    expect(() => render('0.179.0', { profiles: [{ name: 'audit', features: { rollout_image_blobs: false } }] })).toThrow(/0\.180\.0/);
  });

  it('keeps map identifiers and earlier forms ungated', () => {
    expect(() => render('0.177.4', { native_settings: { mcp_servers: { host_skills_read: { command: '/bin/false' }, image_generation: { command: '/bin/false' } } } })).not.toThrow();
    expect(() => render('0.177.4', { native_settings: { skills: { include_instructions: false }, otel: { span_attributes: { resource_attributes: 'x' } } } })).not.toThrow();
    expect(() => render('0.177.4', { native_settings: hookWith({ type: 'command', command: 'true' }) })).not.toThrow();
    // The empty credentials table stays on its 0.172 floor.
    expect(() => render('0.172.0', { native_settings: masking({}, {}) })).not.toThrow();
  });
});

describe('Codex 0.178 - 0.180 inputs refused with a reason', () => {
  it.each([
    [{ features: { chatgpt_account_switching: true } }, /features\.chatgpt_account_switching = true .*auth\.json/],
    [{ features: { rollout_image_blobs: true } }, /features\.rollout_image_blobs = true .*SQLite/],
    [{ tui: { recap_2026_seen: true } }, /tui\.recap_2026_seen .*device/],
    [{ tui: { recap_2026_seen: false } }, /tui\.recap_2026_seen .*device/],
  ])('%j', (native, error) => {
    const service = new ClientConfigService({} as never);
    expect(() => normalizeCodexNativeSettings(native)).toThrow(error);
    expect(() => service.render(profileOf(native))).toThrow(error);
    if ('features' in native) {
      expect(() => service.render({ features: native.features })).toThrow(error);
      expect(() => service.render({ profiles: [{ name: 'audit', features: native.features }] })).toThrow(error);
    }
  });
});

describe('Codex 0.180 Guardian V3 shadow variant split', () => {
  it.each([[40, 50], [0, 0], [100, 100]])('refuses %i + %i', (dedicated_turn, persistent) => {
    const features = { guardianv3: { shadow_variant_split: { dedicated_turn, persistent } } };
    expect(() => normalizeCodexNativeSettings({ features })).toThrow(/shadow_variant_split: .*sum to 100/);
    expect(() => new ClientConfigService({} as never).render({ features })).toThrow(/shadow_variant_split: .*sum to 100/);
  });
});

// Every row was checked against the real 0.180.0 loader (see the oracle below).
const gatewayRows: Array<[string, Record<string, unknown>, RegExp | null]> = [
  ['OpenAI credential in its own header', gateway(), null],
  ['an explicit Bearer Authorization gateway delivery', gateway({}, { delivery: { kind: 'header', name: 'authorization', scheme: 'bearer' } }), null],
  ['a further provider credential next to it', gateway({ env_key: 'AUDIT_KEY' }), null],
  ['without openai_delivery', gateway({ gateway_oauth: oauth }), /conflict in Authorization/],
  ['without requires_openai_auth', gateway({ requires_openai_auth: false }), /openai_delivery: requires requires_openai_auth = true/],
  ['with the gateway token elsewhere', gateway({}, { delivery: { kind: 'header', name: 'X-Gateway', scheme: 'Bearer' } }), /openai_delivery: requires requires_openai_auth = true/],
  ['with a gateway cookie', gateway({}, { delivery: { kind: 'cookie', name: 'gw' } }), /openai_delivery: requires requires_openai_auth = true/],
  ['with a reserved header', gateway({}, { openai_delivery: { kind: 'header', name: 'Authorization' } }), /openai_delivery: expected an unreserved HTTP header/],
  ['with a reserved prefix', gateway({}, { openai_delivery: { kind: 'header', name: 'X-OpenAI-Key' } }), /openai_delivery: expected an unreserved HTTP header/],
  ['with an invalid header name', gateway({}, { openai_delivery: { kind: 'header', name: 'bad name' } }), /openai_delivery: expected an unreserved HTTP header/],
  ['duplicated in http_headers', gateway({ http_headers: { 'x-PROVIDER-auth': 'v' } }), /http_headers: duplicate/],
  ['duplicated in env_http_headers', gateway({ env_http_headers: { 'X-Provider-Auth': 'V' } }), /env_http_headers: duplicate/],
  ['a duplicated gateway header', gateway({ http_headers: { authorization: 'v' } }), /http_headers: duplicate/],
];
describe('Codex 0.178 gateway openai_delivery', () => {
  it.each(gatewayRows)('%s', (_name, native, error) => {
    if (error === null) expect(normalizeCodexNativeSettings(native)).toEqual(native);
    else expect(() => normalizeCodexNativeSettings(native)).toThrow(error);
  });
});

const files = (...rules: unknown[]) => masking({ mask_files: true, files: rules });
const maskRows: Array<[string, Record<string, unknown>, RegExp | null]> = [
  ['a whole-file rule', files({ path: '/etc/audit/token', url_prefixes: ['https://api.example.test'] }), null],
  ['a named capture group', files(rule({ extract: 'token=(?P<value>\\S+)' })), null],
  ['network_proxy as an enabled table', masking(undefined, { credential_masking: true, network_proxy: { enabled: true } }), null],
  ['inert rules without the features', masking({ files: [rule()] }, {}), null],
  ['no rules', masking({ mask_files: true }), /credentials\.files: .*at least one/],
  ['an empty rule list', files(), /credentials\.files: .*at least one/],
  ['without credential_masking', masking(undefined, { network_proxy: true }), /mask_files: .*features\.credential_masking/],
  ['without the network proxy', masking(undefined, { credential_masking: true }), /mask_files: .*features\.network_proxy/],
  ['a network_proxy table that does not enable it', masking(undefined, { credential_masking: true, network_proxy: {} }), /mask_files: .*features\.network_proxy/],
  ['a relative path', files(rule({ path: 'token' })), /files\[0\]\.path: expected/],
  ['a home path', files(rule({ path: '~/token' })), /files\[0\]\.path: expected/],
  ['a non-canonical path', files(rule({ path: '/etc/../etc/token' })), /files\[0\]\.path: expected/],
  ['a /proc path', files(rule({ path: '/proc/self/environ' })), /files\[0\]\.path: expected/],
  ['no destination', files(rule({ url_prefixes: [] })), /files\[0\]\.url_prefixes: .*at least one/],
  ['plain HTTP', files(rule({ url_prefixes: ['http://api.example.test'] })), /files\[0\]\.url_prefixes\[0\]: expected/],
  ['a wildcard host', files(rule({ url_prefixes: ['https://*.example.test'] })), /files\[0\]\.url_prefixes\[0\]: expected/],
  ['user information', files(rule({ url_prefixes: ['https://u:p@api.example.test'] })), /files\[0\]\.url_prefixes\[0\]: expected/],
  ['a query', files(rule({ url_prefixes: ['https://api.example.test/?a=1'] })), /files\[0\]\.url_prefixes\[0\]: expected/],
  ['an ambiguous path', files(rule({ url_prefixes: ['https://api.example.test/a/../b'] })), /files\[0\]\.url_prefixes\[0\]: expected/],
  ['no capture group', files(rule({ extract: 'token=\\S+' })), /files\[0\]\.extract: .*capture group/],
  ['only a non-capturing group', files(rule({ extract: '(?:token)=\\S+' })), /files\[0\]\.extract: .*capture group/],
  ['only escaped or bracketed parentheses', files(rule({ extract: '\\(token[()]' })), /files\[0\]\.extract: .*capture group/],
  ['conflicting rules for one file', files(rule(), rule({ url_prefixes: ['https://other.example.test'] })), /files: .*conflicting/],
];
describe('Codex 0.180 credential file masking', () => {
  it.each(maskRows)('%s', (_name, native, error) => {
    if (error === null) expect(normalizeCodexNativeSettings(native)).toEqual(native);
    else expect(() => normalizeCodexNativeSettings(native)).toThrow(error);
  });

  it.each([
    ['an unknown key, which native ignores', { mask_file: true }, /credentials\.mask_file: /],
    ['a wrong type', { mask_files: 'yes' }, /credentials\.mask_files: /],
    ['an unknown rule key', { files: [rule({ url: 'x' })] }, /credentials\.files\.0\.url: /],
    ['a rule without destinations', { files: [{ path: '/etc/audit/token' }] }, /credentials\.files\.0: /],
    ['a non-table', true, /credentials: /],
  ])('refuses %s', (_name, credentials, error) => {
    expect(() => normalizeCodexNativeSettings(masking(credentials))).toThrow(error);
  });

  it('follows extends for rules and the switch', () => {
    const chain = (base: Record<string, unknown>, child: Record<string, unknown>) => ({ features: { credential_masking: true, network_proxy: true },
      permissions: { base: { credentials: base }, child: { extends: 'base', credentials: child } } });
    expect(() => normalizeCodexNativeSettings(chain({ files: [rule()] }, { mask_files: true }))).not.toThrow();
    expect(() => normalizeCodexNativeSettings(chain({ mask_files: true, files: [rule()] }, { mask_files: false, files: [rule({ url_prefixes: ['https://other.example.test'] })] }))).not.toThrow();
    expect(() => normalizeCodexNativeSettings(chain({ mask_files: true, files: [rule()] }, { files: [rule({ url_prefixes: ['https://other.example.test'] })] })))
      .toThrow(/permissions\.child\.credentials\.files: .*conflicting/);
    expect(() => normalizeCodexNativeSettings({ ...chain({}, { mask_files: true }), permissions: {
      a: { extends: 'b', credentials: { mask_files: true } }, b: { extends: 'a' } } })).toThrow(/at least one/);
  });

  it('never echoes a configured value', () => {
    for (const bad of [rule({ path: 'PRIVATE_SENTINEL' }), rule({ url_prefixes: ['http://PRIVATE_SENTINEL'] }), rule({ extract: 'PRIVATE_SENTINEL' })]) {
      let message = '';
      try { normalizeCodexNativeSettings(files(bad)); } catch (error) { message = (error as Error).message; }
      expect(message).toMatch(/files\[0\]/);
      expect(message).not.toContain('PRIVATE_SENTINEL');
    }
  });
});

describe('Codex paths removed or ignored in 0.178 - 0.180 are omitted per host', () => {
  const section = { min_total_section_tokens: 117100, max_section_entry_tokens: 9000 };
  const native = () => ({ features: { guardianv2: { enabled: false, async_elastic_sections: { transcript_messages: section } },
    defer_environment_context: false, analytics_plan_history: false, incremental_tools_legacy_gcp: false, hooks: false } });
  const keys = [['async_elastic_sections', '0.178.0', '0.177.4'], ['defer_environment_context', '0.179.0', '0.178.0'],
    ['analytics_plan_history', '0.180.0', '0.179.0'], ['incremental_tools_legacy_gcp', '0.180.0', '0.179.0']] as const;
  it.each(keys)('%s is gone from %s and kept at %s', (key, removed, last) => {
    for (const settings of [{ native_settings: native() }, profileOf(native()), { features: native().features }]) {
      const before = structuredClone(settings);
      const text = (version: string) => {
        const result = render(version, settings);
        return 'profiles' in settings ? result.profiles![0]!.content : result.content;
      };
      expect(text(last)).toContain(key);
      expect(text(removed)).not.toContain(key);
      expect(text('0.180.0')).not.toContain(key);
      expect(text(removed)).toMatch(/^hooks = false$/m);
      expect(settings).toEqual(before);
    }
  });

  it('drops only the tables a nested omission empties', () => {
    const only = { features: { guardianv2: { async_elastic_sections: {} } }, native_settings: native(), profiles: [{ name: 'p', features: { guardianv2: true } }] };
    expect(omitCodexRemovedPaths(only, '0.180.0')).toEqual({
      native_settings: { features: { guardianv2: { enabled: false }, hooks: false } }, profiles: [{ name: 'p', features: { guardianv2: true } }] });
    expect(omitCodexRemovedPaths(only, '0.177.4')).toEqual(only);
  });
});

// Raw TOML keeps the native oracle independent of the central validator.
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)} = ${toml(item)}`).join(', ')} }`;
  return JSON.stringify(value);
}
const document = (native: Record<string, unknown>) => Object.entries(native).map(([key, value]) => `${key} = ${toml(value)}\n`).join('');
const bin = process.env.CODEX_NATIVE_TEST_BIN;
describe.skipIf(!bin)('Codex 0.180 actual loader', () => {
  const session = (run: (home: string, native: (args: string[], config: string) => { status: number | null; stderr: string; stdout: string }) => void, timeout = 15000) => {
    const home = mkdtempSync(join(tmpdir(), 'codex-180-parser-'));
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(home, 'home'), CODEX_HOME: home };
    mkdirSync(env.HOME);
    try {
      const version = spawnSync(bin!, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout;
      if (!/\b0\.1[89]\d\.\d+/.test(version)) return;
      run(home, (args, config) => {
        writeFileSync(join(home, 'config.toml'), config);
        const probe = spawnSync(bin!, args, { env, cwd: env.HOME, input: '', encoding: 'utf8', timeout });
        // exec keeps retrying the closed port until the timeout; every other command ends by itself.
        if (args[0] !== 'exec') expect(probe.error).toBeUndefined();
        return probe;
      });
    } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  };

  it('loads a rendered document with every new key strictly', () => session((_home, native) => {
    const all = { default_permissions: 'audit', ...gateway(), ...masking(), ...hookWith({ type: 'command', command: 'true', includeWorkspaceRoots: true }),
      features: { ...Object.fromEntries([...flags178, ...flags180, 'chatgpt_account_switching'].map(key => [key, false])),
        credential_masking: true, network_proxy: true, plugins: false, guardianv3: { shadow_variant_split: { dedicated_turn: 40, persistent: 60 } },
        // Removed keys: the per-host render drops them, so --strict-config passes.
        guardianv2: { enabled: false, async_elastic_sections: {} }, defer_environment_context: true, analytics_plan_history: true, incremental_tools_legacy_gcp: false },
      skills: { catalog_layout: 'descriptions' }, otel: { resource_attributes: { region: 'eu' } }, tools: { image_generation: { storage: 'workspace' } },
      tui: { close_command_center_on_chat_switch: true, keymap: { global: { hide_all_sidebars: 'leader o' } } } };
    const { content } = render('0.180.0', { native_settings: all });
    const list = native(['features', 'list'], content);
    expect(list.status, list.stderr).toBe(0);
    for (const key of [...flags178, ...flags180]) expect(list.stdout).toMatch(new RegExp(`^${key}\\s.*false\\s*$`, 'm'));
    // A closed local port: nothing leaves the machine; reaching stdin proves the strict load.
    const local = 'openai_base_url = "http://127.0.0.1:9/v1"\n';
    const strict = native(['exec', '--strict-config', '--skip-git-repo-check', 'hi'], local + content);
    expect(strict.stderr).not.toMatch(/Error loading config|unknown configuration field/);
    expect(strict.stderr).toContain('Reading additional input from stdin');
    const legacy = native(['exec', '--strict-config', '--skip-git-repo-check', 'hi'], `${local}[features]\nplugins = false\nincremental_tools_legacy_gcp = false\n`);
    expect(legacy.stderr).toMatch(/unknown configuration field `features\.incremental_tools_legacy_gcp`/);
  }, 6000), 60000);

  it('agrees on gateway delivery and the shadow split', () => session((_home, native) => {
    for (const [name, value, error] of [...gatewayRows,
      ['split 100', { features: { guardianv3: { shadow_variant_split: { dedicated_turn: 40, persistent: 60 } } } }, null],
      ['split 90', { features: { guardianv3: { shadow_variant_split: { dedicated_turn: 40, persistent: 50 } } } }, /./]] as const) {
      const probe = native(['features', 'list'], document(value));
      expect(probe.status, `${name}\n${probe.stderr}`).toBe(error === null ? 0 : 1);
    }
  }), 60000);

  // Masking rules are checked when `codex sandbox` starts, on Linux only.
  it.skipIf(process.platform !== 'linux')('agrees on credential masking at sandbox launch', () => session((home, native) => {
    const token = join(home, 'token');
    writeFileSync(token, 'token=PRIVATE_SENTINEL_VALUE\n');
    const refused = /at least one credential file rule|credential files require|credential file routes require HTTPS|invalid credential file route|ambiguous credential file route|requires capture group 1|canonical read-only path|conflicting credential rules/;
    for (const [name, value, error] of maskRows) {
      const config = `default_permissions = "audit"\n${document(value).replaceAll('"/etc/audit/token"', JSON.stringify(token))
        .replaceAll('"/etc/../etc/token"', JSON.stringify(`${home}/home/../token`))}`;
      const probe = native(['sandbox', '--', '/bin/cat', token], config);
      if (name === 'without credential_masking') expect(probe.stdout).toContain('PRIVATE_SENTINEL_VALUE'); // silently unmasked
      else if (error === null) expect(probe.stderr, name).not.toMatch(refused);
      else expect(probe.stderr, name).toMatch(refused);
    }
  }), 120000);
});
