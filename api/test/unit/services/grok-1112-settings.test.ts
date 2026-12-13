import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeGrokNativeSettings, grokNativeOwnedPaths } from '../../../src/services/grok-native-settings.js';
import { renderTomlForHost } from '../../../src/services/client-config.js';

const render = (version: string | null, native_settings: Record<string, unknown>) => renderTomlForHost({
  engine: 'grok', settings: { native_settings }, host: { grokClientVersion: version, grokWrapperVersion: '0.9.233' } as never,
  baseUrl: null, apiKey: null,
});

describe('Grok 1.0.111–1.0.112 user configuration', () => {
  it.each([
    ['saved_cloud_turns', true], ['saved_cloud_turns', false],
    ['collapsed_shortcuts_footer', true], ['collapsed_shortcuts_footer', false],
    ['cursor_project_policy', true], ['cursor_project_policy', false],
  ] as const)('accepts features.%s = %s and gates it on 1.0.111, defaults and conditional layers included', (key, flag) => {
    const native = { features: { [key]: flag } };
    expect(normalizeGrokNativeSettings(native)).toEqual(native);
    // 1.0.110 reports all three as unrecognized config keys (offline inspector).
    expect(() => render('1.0.110', native)).toThrow(/require CLI 1\.0\.111/);
    expect(() => render('1.0.100', native)).toThrow(/require CLI/);
    expect(() => render(null, native)).toThrow(/unreported/);
    const value = render('1.0.111', native);
    expect(value.content).toContain(`${key} = ${flag}`);
    expect(value.owned_paths).toEqual(expect.arrayContaining(grokNativeOwnedPaths(native)));
    expect(() => render('1.0.112', native)).not.toThrow();
    const layer = { version_overrides: [{ minimum_version: '1.0.60', ...native }] };
    expect(() => render('1.0.110', layer)).toThrow(/require CLI/);
    expect(() => render('1.0.111', layer)).not.toThrow();
    expect(() => render('1.0.99', { version_overrides: [{ minimum_version: '1.0.111', ...native }] })).not.toThrow();
  });

  it.each([
    [{ features: { saved_cloud_turns: 'yes' } }],
    [{ features: { collapsed_shortcuts_footer: 1 } }],
    [{ features: { cursor_project_policy: 'false' } }],
    [{ features: { saved_cloud_turn: true } }],
  ])('refuses %j', native => {
    expect(() => normalizeGrokNativeSettings(native)).toThrow();
  });

  it.skipIf(!process.env.GROK_NATIVE_TEST_BIN)('sends 1.0.111 host TOML to the real native offline inspector without an unknown key', () => {
    const home = mkdtempSync(join(tmpdir(), 'grok-1112-config-'));
    try {
      const native = { features: { saved_cloud_turns: false, collapsed_shortcuts_footer: false, cursor_project_policy: false } };
      expect(normalizeGrokNativeSettings(native)).toEqual(native);
      writeFileSync(join(home, 'config.toml'), render('1.0.111', native).content, { mode: 0o600 });
      const output = execFileSync(process.env.GROK_NATIVE_TEST_BIN!, ['--no-leader', 'inspect', '--json'], {
        cwd: home, env: { HOME: home, GROK_HOME: home, GROK_NO_AUTO_UPDATE: '1', PATH: '' }, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(JSON.parse(output).configWarnings ?? []).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
