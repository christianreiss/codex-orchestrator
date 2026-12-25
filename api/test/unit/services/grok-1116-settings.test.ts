import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeGrokNativeSettings, grokNativeOwnedPaths } from '../../../src/services/grok-native-settings.js';
import { ClientConfigService, renderTomlForHost } from '../../../src/services/client-config.js';
import { createDbFake } from '../../helpers/db-fake.js';

const render = (version: string | null, native_settings: Record<string, unknown>) => renderTomlForHost({
  engine: 'grok', settings: { native_settings }, host: { grokClientVersion: version, grokWrapperVersion: '0.9.233' } as never,
  baseUrl: null, apiKey: null,
});

// Floors proven with each release's offline inspector: the release before reports the key as unrecognized.
const additions = [
  ['features', 'agentic_auto_review', '1.0.112', '1.0.113', [true, false]],
  ['features', 'math_rendering', '1.0.112', '1.0.113', [true, false]],
  ['features', 'plugin_refresh_on_open', '1.0.112', '1.0.113', [true, false]],
  ['features', 'dashboard', '1.0.113', '1.0.114', [true, false]],
  ['features', 'detached_command_teardown', '1.0.113', '1.0.114', [true, false]],
  ['features', 'math_images', '1.0.113', '1.0.114', [true, false]],
  ['ui', 'render_math', '1.0.113', '1.0.114', ['auto', 'unicode', 'simple', 'off']],
  ['features', 'own_mode_session_takeover', '1.0.114', '1.0.115', [true, false]],
  ['features', 'relay_idle_detach', '1.0.114', '1.0.115', [true, false]],
  ['ui', 'sidebar_default_open', '1.0.115', '1.0.116', [true, false]],
] as const;
const cases = additions.flatMap(([section, key, before, floor, values]) => values.map(value => ({ section, key, before, floor, value })));

const attemptSettings = (value: unknown): Array<[string, Record<string, unknown>]> => [
  ['models', { models: { subagent_rate_limit_max_attempts: value } }],
  ['model.<id>', { model: { 'custom.with.dots': { subagent_rate_limit_max_attempts: value } } }],
];

describe('Grok 1.0.113–1.0.116 user configuration', () => {
  it.each(cases)('accepts $section.$key = $value and gates it on $floor, defaults and conditional layers included', ({ section, key, before, floor, value }) => {
    const native = { [section]: { [key]: value } };
    expect(normalizeGrokNativeSettings(native)).toEqual(native);
    const required = new RegExp(`require CLI ${floor.replaceAll('.', '\\.')} or newer`);
    expect(() => render(before, native)).toThrow(required);
    expect(() => render(null, native)).toThrow(/unreported/);
    const rendered = render(floor, native);
    expect(rendered.content).toContain(`${key} = ${JSON.stringify(value)}`);
    expect(rendered.owned_paths).toEqual(expect.arrayContaining(grokNativeOwnedPaths(native)));
    const layer = { version_overrides: [{ minimum_version: '1.0.60', ...native }] };
    expect(() => render(before, layer)).toThrow(required);
    expect(() => render(floor, layer)).not.toThrow();
    expect(() => render(before, { version_overrides: [{ minimum_version: floor, ...native }] })).not.toThrow();
  });

  it('keeps all ten keys from console input through storage to host TOML', async () => {
    const native: Record<string, Record<string, unknown>> = { features: {}, ui: {} };
    for (const [section, key, , , values] of additions) native[section]![key] = values.at(-1);
    const configs = new ClientConfigService(createDbFake() as never);
    await configs.store({ settings: { native_settings: native } }, null, 'grok');
    const fetched = await configs.adminFetch('grok');
    expect(fetched.settings?.native_settings).toEqual(native);
    const { content } = render('1.0.116', fetched.settings!.native_settings as Record<string, unknown>);
    for (const [, key, , , values] of additions) expect(content).toContain(`${key} = ${JSON.stringify(values.at(-1))}`);
  });

  it('switches none of them on by itself', () => {
    const { content } = render('1.0.116', {});
    for (const [, key] of additions) expect(content).not.toContain(key);
  });

  it.each([
    ...additions.map(([section, key]) => ({ [section]: { [key]: 'yes' } })),
    ...additions.map(([section, key]) => ({ [section]: { [key]: 1 } })),
    { ui: { render_math: true } },
    { ui: { render_math: 'on' } },
    { version_overrides: [{ minimum_version: '1.0.116', ui: { render_math: 'latex' } }] },
    { features: { math_render: true } },
  ])('refuses %j with a 422', native => {
    expect(() => normalizeGrokNativeSettings(native)).toThrow(expect.objectContaining({ status: 422 }));
  });

  it.each([33, 64].flatMap(attemptSettings))('requires 1.0.113 for %s attempts above 32: %j', (_name, native) => {
    expect(normalizeGrokNativeSettings(native)).toEqual(native);
    expect(() => render('1.0.112', native)).toThrow(/require CLI 1\.0\.113 or newer/);
    expect(() => render(null, native)).toThrow(/unreported/);
    expect(() => render('1.0.113', native)).not.toThrow();
  });

  it.each([0, 8, 32].flatMap(attemptSettings))('keeps the earlier floor for %s attempts up to 32: %j', (_name, native) => {
    expect(() => render('1.0.50', native)).not.toThrow();
  });

  it.each([-1, 65].flatMap(attemptSettings))('refuses %s attempts out of range: %j', (_name, native) => {
    expect(() => normalizeGrokNativeSettings(native)).toThrow('subagent_rate_limit_max_attempts: expected 0–64');
  });

  it('gates raised attempts in applicable version layers only', () => {
    const models = { subagent_rate_limit_max_attempts: 64 };
    expect(() => render('1.0.112', { version_overrides: [{ minimum_version: '1.0.60', models }] })).toThrow(/require CLI 1\.0\.113/);
    expect(() => render('1.0.112', { version_overrides: [{ minimum_version: '1.0.113', models }] })).not.toThrow();
  });

  it.each([
    { features: { required_team_plugins: ['acme'] } },
    { features: { required_team_plugins: true } },
    { version_overrides: [{ minimum_version: '1.0.113', features: { required_team_plugins: false } }] },
  ])('refuses the requirements-only pin %j with its reason', native => {
    expect(() => normalizeGrokNativeSettings(native))
      .toThrow('native_settings.features.required_team_plugins: set by the team administrator in requirements.toml only');
  });

  it('keeps refusing prompt hooks', () => {
    expect(() => normalizeGrokNativeSettings({ hooks: { Stop: [{ hooks: [{ type: 'prompt', prompt: 'Done?' }] }] } })).toThrow();
  });

  it.skipIf(!process.env.GROK_NATIVE_TEST_BIN)('sends 1.0.116 host TOML to the real native offline inspector without an unknown key', () => {
    const home = mkdtempSync(join(tmpdir(), 'grok-1116-config-'));
    try {
      const native: Record<string, Record<string, unknown>> = { features: {}, ui: {}, models: { subagent_rate_limit_max_attempts: 64 } };
      for (const [section, key, , , values] of additions) native[section]![key] = values.at(-1);
      writeFileSync(join(home, 'config.toml'), render('1.0.116', native).content, { mode: 0o600 });
      const output = execFileSync(process.env.GROK_NATIVE_TEST_BIN!, ['--no-leader', 'inspect', '--json'], {
        cwd: home, env: { HOME: home, GROK_HOME: home, GROK_NO_AUTO_UPDATE: '1', PATH: '' }, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(JSON.parse(output).configWarnings ?? []).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
