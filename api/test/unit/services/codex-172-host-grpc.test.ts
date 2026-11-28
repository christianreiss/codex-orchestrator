import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ClientConfigService, omitCodexRemovedFeatures, renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';

// Operator decision 2026-11-29: Codex 0.172.0 removed code_mode_host_grpc (it
// ignores any value), but 0.163-0.171 still honour it, so the retirement is
// per host: the fleet document keeps the value and only 0.172+ renders omit it.
const service = new ClientConfigService({} as never);
const render = (settings: unknown, clientVersion: string | null) =>
  renderTomlForHost({ settings, host: { clientVersion } as never, baseUrl: null, apiKey: null });
const grpc = /^code_mode_host_grpc = false$/m;

const cases = [false, true].flatMap(native => [false, true].map(profile => {
  const features = { code_mode_host_grpc: false, hooks: false };
  const scope = native ? { native_settings: { features } } : { features };
  const settings = profile ? { profiles: [{ name: 'review', ...scope }] } : scope;
  return { native, profile, settings, label: `${native ? 'native' : 'structured'} ${profile ? 'profile' : 'root'}` };
}));
const body = (result: ReturnType<typeof render>, profile: boolean) =>
  profile ? result.profiles?.find(entry => entry.name === 'review')?.content ?? '' : result.content;

describe('Codex code_mode_host_grpc per host (removed in 0.172.0)', () => {
  it.each(cases)('accepts and keeps the authored opt-out in $label input', ({ native, profile, settings }) => {
    for (const value of [false, true]) {
      const input = JSON.parse(JSON.stringify(settings).replace('"code_mode_host_grpc":false', `"code_mode_host_grpc":${value}`));
      expect(() => service.render(input)).not.toThrow();
      const stored = normalizeSettings(input);
      const scope = profile ? stored.profiles[0]! : stored;
      const features = (native ? scope.native_settings as Record<string, unknown> : scope).features as Record<string, unknown>;
      expect(features).toEqual({ code_mode_host_grpc: value, hooks: false });
    }
  });

  it.each(cases)('renders the value for a 0.171 host and omits it for 0.172+ in $label', ({ profile, settings }) => {
    const before = structuredClone(settings);
    for (const version of ['0.163.0', '0.171.0', 'codex-cli 0.171.9']) {
      expect(body(render(settings, version), profile), version).toMatch(grpc);
    }
    for (const version of ['0.172.0', 'codex-cli 0.173.1']) {
      const rendered = body(render(settings, version), profile);
      expect(rendered, version).not.toContain('code_mode_host_grpc');
      expect(rendered, version).toMatch(/^hooks = false$/m);
    }
    expect(settings).toEqual(before);
  });

  it('keeps the existing 0.163 gate for unreported and older hosts', () => {
    for (const { settings } of cases) {
      expect(() => render(settings, null)).toThrow(/0\.163\.0.*unreported/);
      expect(() => render(settings, '0.162.1')).toThrow(/0\.163\.0/);
    }
  });

  it('drops a features table the omission empties and leaves no-host input untouched', () => {
    const only = { native_settings: { features: { code_mode_host_grpc: false } }, profiles: [{ name: 'p', features: { code_mode_host_grpc: true } }] };
    expect(omitCodexRemovedFeatures(only, '0.172.0')).toEqual({ native_settings: {}, profiles: [{ name: 'p' }] });
    expect(omitCodexRemovedFeatures(only, '0.171.0')).toBe(only);
    expect(omitCodexRemovedFeatures(only, null)).toBe(only);
    expect(render(only, '0.172.0').content).not.toContain('code_mode_host_grpc');
  });

  it('keeps literal map names that merely look like the feature path', () => {
    const native = { mcp_servers: { 'features.code_mode_host_grpc': { command: '/bin/echo' } },
      plugins: { 'code_mode_host_grpc@test': { enabled: false } } };
    expect(normalizeCodexNativeSettings(native)).toEqual(native);
    expect(render({ native_settings: native }, '0.172.0').content).toContain('[mcp_servers."features.code_mode_host_grpc"]');
    expect(render({ native_settings: native }, '0.172.0').content).toContain('[plugins."code_mode_host_grpc@test"]');
  });

  it.skipIf(!process.env.CODEX_NATIVE_TEST_BIN)('loads the render for the binary\'s own version (root and profile sidecar)', () => {
    const bin = process.env.CODEX_NATIVE_TEST_BIN!;
    const version = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 }).stdout.trim();
    const settings = { native_settings: { features: { code_mode_host_grpc: false } },
      profiles: [{ name: 'review', native_settings: { features: { code_mode_host_grpc: false } } }] };
    const rendered = render(settings, version);
    // A sidecar is a config layer with top-level keys, so each body loads as config.toml.
    for (const content of [rendered.content, rendered.profiles![0]!.content]) {
      const home = mkdtempSync(join(tmpdir(), 'grpc-config-'));
      try {
        writeFileSync(join(home, 'config.toml'), content);
        const result = spawnSync(bin, ['features', 'list'], { env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8', timeout: 15000 });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toMatch(/code_mode_host_grpc\s+\S+\s+false/);
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
  });
});
