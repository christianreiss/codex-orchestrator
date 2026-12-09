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

describe('Grok 1.0.105–1.0.106 user configuration', () => {
  it.each([
    ['1.0.105', '1.0.100', { features: { resume_cut_off_turn: true } }, { features: { resume_cut_off_turn: false } }, 'resume_cut_off_turn = true'],
    ['1.0.106', '1.0.105', { ui: { double_escape: 'tree' } }, { ui: { double_escape: 'none' } }, 'double_escape = "tree"'],
    ['1.0.106', '1.0.105', { ui: { shortcut_hints: 'minimal' } }, { ui: { shortcut_hints: 'full' } }, 'shortcut_hints = "minimal"'],
    ['1.0.106', '1.0.105', { network: { http_compatibility: 'http1.1' } }, { network: { http_compatibility: 'http2' } }, 'http_compatibility = "http1.1"'],
  ] as const)('accepts a %s field and gates it, including defaults and conditional layers', (floor, previous, native, off, rendered) => {
    expect(normalizeGrokNativeSettings(native)).toEqual(native);
    expect(() => render('1.0.100', native)).toThrow(new RegExp(`require CLI ${floor.replaceAll('.', '\\.')}`));
    expect(() => render(previous, native)).toThrow(/require CLI/);
    expect(() => render(null, native)).toThrow(/unreported/);
    const value = render(floor, native);
    expect(value.content).toContain(rendered);
    expect(value.owned_paths).toEqual(expect.arrayContaining(grokNativeOwnedPaths(native)));
    // A default value is still a key older releases report as unknown.
    expect(() => render('1.0.100', off)).toThrow(/require CLI/);
    const layer = { version_overrides: [{ minimum_version: '1.0.60', ...native }] };
    expect(() => render('1.0.100', layer)).toThrow(/require CLI/);
    expect(() => render(floor, layer)).not.toThrow();
    expect(() => render('1.0.99', { version_overrides: [{ minimum_version: floor, ...native }] })).not.toThrow();
  });

  it.each([
    [{ ui: { double_escape: 'rewind' } }], [{ ui: { shortcut_hints: 'full' } }],
    [{ network: { http_compatibility: 'http1.0' } }], [{ features: { resume_cut_off_turn: false } }],
  ])('accepts the documented value in %j', native => {
    expect(normalizeGrokNativeSettings(native)).toEqual(native);
  });

  it.each([
    [{ ui: { double_escape: 'close' } }],
    [{ ui: { shortcut_hints: 'verbose' } }],
    [{ network: { http_compatibility: 'http3' } }],
    [{ features: { resume_cut_off_turn: 'yes' } }],
    [{ network: { http_compat: 'http2' } }],
  ])('refuses %j', native => {
    expect(() => normalizeGrokNativeSettings(native)).toThrow();
  });

  it.skipIf(!process.env.GROK_NATIVE_TEST_BIN)('sends 1.0.106 host TOML to the real native offline inspector without an unknown key', () => {
    const home = mkdtempSync(join(tmpdir(), 'grok-1106-config-'));
    try {
      const native = {
        features: { resume_cut_off_turn: true },
        ui: { double_escape: 'tree', shortcut_hints: 'minimal' },
        network: { http_compatibility: 'http1.1' },
      };
      expect(normalizeGrokNativeSettings(native)).toEqual(native);
      writeFileSync(join(home, 'config.toml'), render('1.0.106', native).content, { mode: 0o600 });
      const output = execFileSync(process.env.GROK_NATIVE_TEST_BIN!, ['--no-leader', 'inspect', '--json'], {
        cwd: home, env: { HOME: home, GROK_HOME: home, GROK_NO_AUTO_UPDATE: '1', PATH: '' }, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(JSON.parse(output).configWarnings ?? []).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
