import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ClientConfigService, renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import schema from '../../../src/services/codex-config-schema.json' with { type: 'json' };

// Schema diff rust-v0.175.0 -> rust-v0.177.4 (0.176.0 and 0.177.0 are the two steps).
const flags176 = ['code_mode_schema_composition', 'compress_skill_paths', 'config_tools', 'defer_async_user_messaging',
  'defer_environment_context', 'defer_goal_tools', 'guardian_audio_transcription', 'hide_model_catalog_in_context',
  'model_catalog_lookup', 'omit_tool_namespace_descriptions', 'tui_dots'];
const added176: Array<Record<string, unknown>> = [
  ...flags176.map(key => ({ features: { [key]: false } })),
  { features: { multi_agent_v2: { expose_spawn_agent_environment_ids: true } } },
  { tui: { keymap: { chat: { scroll_up: 'ctrl-up' } } } },
  { tui: { keymap: { chat: { scroll_down: ['ctrl-down'] } } } },
  { mcp_oauth_credentials_store: 'disabled' },
];
const added177: Array<Record<string, unknown>> = [
  { features: { defer_current_time_tool: true } },
  { tui: { keymap: { vim_normal: { delete_char_backward: 'X' } } } },
  { tui: { keymap: { vim_normal: { paste_before: 'P' } } } },
  { tui: { keymap: { vim_normal: { substitute_line: 'S' } } } },
  { otel: { exporter: 'gateway' } },
  { otel: { trace_exporter: 'gateway' } },
  { otel: { metrics_exporter: 'gateway' } },
];
const render = (version: string | null, settings: unknown) => renderTomlForHost({ settings,
  host: { clientVersion: version } as never, baseUrl: null, apiKey: null });
const profileOf = (native: unknown) => ({ profiles: [{ name: 'audit', native_settings: native }] });

describe('Codex 0.177 bundled schema', () => {
  it('keeps every 0.177 key in the bundled schema (now rust-v0.180.0, see codex-native-180)', () => {
    expect(createHash('sha256').update(readFileSync(new URL('../../../src/services/codex-config-schema.json', import.meta.url))).digest('hex'))
      .toBe('d3430393dd78aac8bae25f0eeff31e3b8fb194a8abec824dcc8882aa956cb5c8');
    const definitions = schema.definitions as Record<string, { properties?: Record<string, unknown> }>;
    const rootFeatures = Object.keys((schema.properties.features as { properties: object }).properties);
    const profileFeatures = Object.keys((definitions.ConfigProfile?.properties?.features as { properties: object }).properties);
    for (const key of [...flags176, 'defer_current_time_tool', 'hosted_search_policy']) {
      expect(rootFeatures).toContain(key);
      expect(profileFeatures).toContain(key);
    }
    expect(definitions.RealtimeVoice).toBeDefined();
    expect(definitions.WebSearchProvider).toBeDefined();
    expect(definitions.ToolsToml?.properties?.client_search_provider).toBeDefined();
  });

  it.each([...added176, ...added177])('accepts %j', native => {
    expect(() => normalizeCodexNativeSettings(native)).not.toThrow();
  });

  it.each([
    { features: { tui_dots: 'yes' } },
    { features: { multi_agent_v2: { expose_spawn_agent_environment_ids: 'yes' } } },
    { mcp_oauth_credentials_store: 'never' },
    { otel: { exporter: 'elsewhere' } },
    { tui: { keymap: { chat: { scroll_up: 5 } } } },
  ])('rejects invalid new values: %j', native => {
    expect(() => normalizeCodexNativeSettings(native)).toThrow();
  });
});

describe('Codex 0.176 / 0.177 per-host gates', () => {
  it.each(added176)('requires an observed 0.176.0 host: %j', native => {
    for (const settings of [{ native_settings: native }, profileOf(native)]) {
      expect(() => render('0.175.0', settings)).toThrow(/0\.176\.0/);
      expect(() => render(null, settings)).toThrow(/0\.176\.0.*unreported/);
      expect(() => render('0.176.0', settings)).not.toThrow();
      expect(() => render('0.177.4', settings)).not.toThrow();
    }
  });

  it.each(added177)('requires an observed 0.177.0 host: %j', native => {
    for (const settings of [{ native_settings: native }, profileOf(native)]) {
      expect(() => render('0.176.1', settings)).toThrow(/0\.177\.0/);
      expect(() => render(null, settings)).toThrow(/0\.177\.0.*unreported/);
      expect(() => render('0.177.0', settings)).not.toThrow();
    }
  });

  it('gates structured profile and root features, even when false', () => {
    expect(() => render('0.175.0', { features: { tui_dots: false } })).toThrow(/0\.176\.0/);
    expect(() => render('0.175.0', { profiles: [{ name: 'audit', features: { config_tools: false } }] })).toThrow(/0\.176\.0/);
    expect(() => render('0.176.0', { profiles: [{ name: 'audit', features: { defer_current_time_tool: true } }] })).toThrow(/0\.177\.0/);
  });

  it('keeps older values, enum members and map identifiers ungated', () => {
    expect(() => render('0.175.0', { native_settings: { mcp_oauth_credentials_store: 'file', otel: { exporter: 'statsig' } } })).not.toThrow();
    expect(() => render('0.175.0', { native_settings: { mcp_servers: { tui_dots: { command: '/bin/false' }, gateway: { command: '/bin/false' } } } })).not.toThrow();
    expect(() => render('0.175.0', { native_settings: { model_providers: { scroll_up: { name: 'Acme', base_url: 'https://llm.example.test/v1', env_key: 'K' } } } })).not.toThrow();
  });

  it('raises the floor to the highest needed link', () => {
    expect(() => render('0.176.0', { native_settings: { features: { tui_dots: false, defer_current_time_tool: true } } })).toThrow(/0\.177\.0/);
  });
});

describe('Codex 0.177 plugin MCP server enabled', () => {
  it('keeps an omitted enabled omitted (no default is invented)', () => {
    const native = { plugins: { 'example.plugin': { enabled: true, mcp_servers: { audit: {} } } } };
    expect(normalizeCodexNativeSettings(native)).toEqual(native);
    const content = render('0.177.4', { native_settings: native }).content;
    expect(content).not.toMatch(/^enabled = .*\n.*audit/m);
    expect(content).toContain('audit');
  });
});

const bin = process.env.CODEX_NATIVE_TEST_BIN;
describe.skipIf(!bin)('Codex 0.177 actual loader', () => {
  it('loads the rendered document through the real loader', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-177-parser-'));
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(home, 'home'), CODEX_HOME: home };
    mkdirSync(env.HOME);
    try {
      const version = spawnSync(bin!, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout;
      if (!/\b0\.177\.(?:[4-9]|\d\d)\b|\b0\.1[89]\d\.\d+/.test(version)) return;
      const native = { features: Object.fromEntries([...flags176, 'defer_current_time_tool'].map(key => [key, false])),
        mcp_oauth_credentials_store: 'disabled', otel: { exporter: 'gateway' },
        tui: { keymap: { chat: { scroll_up: 'ctrl-up' }, vim_normal: { paste_before: 'P' } } } };
      const result = new ClientConfigService({} as never).render({ native_settings: native });
      writeFileSync(join(home, 'config.toml'), result.content);
      const probe = spawnSync(bin!, ['features', 'list'], { env, encoding: 'utf8', timeout: 15000 });
      expect(probe.error).toBeUndefined();
      expect(probe.status, probe.stderr).toBe(0);
      expect(probe.stderr).not.toMatch(/failed to load|Error loading|unknown/i);
      for (const key of flags176) expect(probe.stdout).toMatch(new RegExp(`^${key}\\s.*false\\s*$`, 'm'));
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
