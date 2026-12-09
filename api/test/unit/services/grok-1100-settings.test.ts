import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeGrokNativeSettings, grokNativeOwnedPaths } from '../../../src/services/grok-native-settings.js';
import { renderTomlForHost } from '../../../src/services/client-config.js';

const render = (version: string | null, native_settings: Record<string, unknown>) => renderTomlForHost({
  engine: 'grok', settings: { native_settings }, host: { grokClientVersion: version, grokWrapperVersion: '0.9.233' } as never,
  baseUrl: null, apiKey: null,
});

describe('Grok 1.0.93–1.0.100 user configuration', () => {
  it.each([
    ['1.0.93', { features: { keybindings: true } }, 'keybindings = true'],
    ['1.0.93', { telemetry: { otel_headers_helper: 'collector-headers --json' } }, 'otel_headers_helper = "collector-headers --json"'],
    ['1.0.94', { features: { cursor_hook_entries: true } }, 'cursor_hook_entries = true'],
    ['1.0.94', { features: { hide_unanswerable_always_allow: true } }, 'hide_unanswerable_always_allow = true'],
  ] as const)('accepts a %s field and gates it, including false and conditional layers', (floor, native, rendered) => {
    expect(normalizeGrokNativeSettings(native)).toEqual(native);
    const previous = floor === '1.0.93' ? '1.0.92' : '1.0.93';
    expect(() => render(previous, native)).toThrow(new RegExp(`require CLI ${floor.replaceAll('.', '\\.')}`));
    expect(() => render(null, native)).toThrow(/unreported/);
    const value = render(floor, native);
    expect(value.content).toContain(rendered);
    expect(value.owned_paths).toEqual(expect.arrayContaining(grokNativeOwnedPaths(native)));
    // An explicit false is still a key older releases report as unknown.
    const off = JSON.parse(JSON.stringify(native).replace(': true', ': false').replace('"collector-headers --json"', '""')) as Record<string, unknown>;
    expect(() => render(previous, off)).toThrow(/require CLI/);
    const layer = { version_overrides: [{ minimum_version: '1.0.60', ...native }] };
    expect(() => render(previous, layer)).toThrow(/require CLI/);
    expect(() => render(floor, layer)).not.toThrow();
    // A layer bounded below the floor never reaches a host that predates it.
    expect(() => render('1.0.92', { version_overrides: [{ minimum_version: floor, ...native }] })).not.toThrow();
  });

  it.each([
    [{ features: { login_dpop: false } }, 'native_settings.features.login_dpop: key-bound (DPoP) sign-in cannot be renewed by the central subscription refresher'],
    [{ features: { unify_team_ask: true } }, 'native_settings.features.unify_team_ask: native team account-unification prompts are outside the managed subscription runtime'],
    [{ version_overrides: [{ minimum_version: '1.0.94', features: { login_dpop: true } }] }, 'native_settings.features.login_dpop: key-bound (DPoP)'],
    [{ version_overrides: [{ features: { unify_team_ask: false } }] }, 'native_settings.features.unify_team_ask: native team'],
    [{ features: { xai_subscription_route: true } }, 'native_settings.features.xai_subscription_route: a second subscription sign-in route is outside the server-owned Grok identity'],
    [{ version_overrides: [{ minimum_version: '1.0.106', features: { xai_subscription_route: false } }] }, 'native_settings.features.xai_subscription_route: a second subscription'],
    [{ ui: { permission_mode: 'bypassPermissions' } }, 'alias of always-approve; use always-approve'],
    [{ features: { login_dpop_upgrade: false } }, 'unknown Grok setting'],
    [{ features: { daemon_sandbox: true } }, 'unknown Grok setting'],
  ])('refuses %j with its reason', (native, message) => {
    expect(() => normalizeGrokNativeSettings(native)).toThrow(message);
  });

  it.skipIf(!process.env.GROK_NATIVE_TEST_BIN)('sends 1.0.94 host TOML to the real native offline inspector without running the headers helper', () => {
    const home = mkdtempSync(join(tmpdir(), 'grok-1100-config-'));
    try {
      const marker = join(home, 'helper-ran');
      const native = {
        features: { keybindings: true, cursor_hook_entries: false, hide_unanswerable_always_allow: true },
        telemetry: { otel_headers_helper: `touch ${marker}` },
      };
      expect(normalizeGrokNativeSettings(native)).toEqual(native);
      expect(existsSync(marker)).toBe(false);
      writeFileSync(join(home, 'config.toml'), render('1.0.94', native).content, { mode: 0o600 });
      const output = execFileSync(process.env.GROK_NATIVE_TEST_BIN!, ['--no-leader', 'inspect', '--json'], {
        cwd: home, env: { HOME: home, GROK_HOME: home, GROK_NO_AUTO_UPDATE: '1', PATH: '' }, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(JSON.parse(output).configWarnings ?? []).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
