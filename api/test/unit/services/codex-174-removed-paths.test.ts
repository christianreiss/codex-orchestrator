import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ClientConfigService, omitCodexRemovedPaths, renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';

// Same per-host retirement as code_mode_host_grpc (operator decision 2026-11-29):
// 0.173.0 drops features.hosted_search_policy and tools.client_search_provider,
// 0.174.0 drops features.skill_search, features.command_sessions_world_state (back
// from 0.176.0) and realtime.voice. Older hosts still honour them, so fleet documents keep them.
const service = new ClientConfigService({} as never);
const render = (settings: unknown, clientVersion: string | null) =>
  renderTomlForHost({ settings, host: { clientVersion } as never, baseUrl: null, apiKey: null });
const removed173 = [/^hosted_search_policy = /m, /^client_search_provider = /m];
const removed174 = [/^skill_search = /m, /^command_sessions_world_state = /m, /^voice = /m];
const native = () => ({
  features: { hosted_search_policy: true, skill_search: false, command_sessions_world_state: true, hooks: false },
  tools: { client_search_provider: 'search_mcp' },
  realtime: { voice: 'alloy', type: 'conversational' },
});
const cases = [false, true].map(profile => ({
  profile, label: profile ? 'profile sidecar' : 'root',
  settings: profile ? { profiles: [{ name: 'review', native_settings: native() }] } : { native_settings: native() },
}));
const body = (result: ReturnType<typeof render>, profile: boolean) =>
  profile ? result.profiles?.find(entry => entry.name === 'review')?.content ?? '' : result.content;

describe('Codex paths removed in 0.173/0.174 are omitted per host', () => {
  it.each(cases)('accepts and keeps every authored value in $label input', ({ settings }) => {
    expect(() => service.render(settings)).not.toThrow();
    expect(normalizeSettings(settings)).toMatchObject(settings);
  });

  it.each(cases)('renders by observed version in $label', ({ profile, settings }) => {
    const before = structuredClone(settings);
    const at = (version: string) => body(render(settings, version), profile);
    for (const version of ['0.168.0', '0.172.0', 'codex-cli 0.172.9']) {
      for (const key of [...removed173, ...removed174]) expect(at(version), version).toMatch(key);
    }
    for (const version of ['0.173.0', 'codex-cli 0.173.1']) {
      for (const key of removed173) expect(at(version), version).not.toMatch(key);
      for (const key of removed174) expect(at(version), version).toMatch(key);
      // An explicit opt-out of a feature 0.173 still honours (stable, default on) survives.
      expect(at(version)).toMatch(/^skill_search = false$/m);
    }
    for (const version of ['0.174.0', '0.175.0-alpha.1']) {
      for (const key of [...removed173, ...removed174]) expect(at(version), version).not.toMatch(key);
      expect(at(version)).toMatch(/^hooks = false$/m);
      expect(at(version)).toMatch(/^type = "conversational"$/m);
      expect(at(version)).not.toContain('[tools]');
    }
    expect(settings).toEqual(before);
  });

  // Stable and on by default again from 0.176.0, so the opt-out matters there.
  it.each([false, true])('omits command_sessions_world_state only on 0.174 and 0.175 (profile: %s)', profile => {
    for (const scope of [{ native_settings: { features: { command_sessions_world_state: false, hooks: false } } },
      { features: { command_sessions_world_state: false, hooks: false } }]) {
      const settings = profile ? { profiles: [{ name: 'review', ...scope }] } : scope;
      for (const version of ['0.173.0', 'codex-cli 0.173.9', '0.176.0', '0.177.4', '0.180.0']) {
        expect(body(render(settings, version), profile), version).toMatch(/^command_sessions_world_state = false$/m);
      }
      for (const version of ['0.174.0', '0.175.0', 'codex-cli 0.175.3']) {
        const rendered = body(render(settings, version), profile);
        expect(rendered, version).not.toContain('command_sessions_world_state');
        expect(rendered, version).toMatch(/^hooks = false$/m);
      }
    }
  });

  it('keeps the other removals on every later release', () => {
    for (const version of ['0.176.0', '0.180.0']) {
      const rendered = render({ native_settings: native() }, version).content;
      for (const key of [...removed173, /^skill_search = /m, /^voice = /m]) expect(rendered, version).not.toMatch(key);
    }
  });

  it('keeps the existing gates for unreported and older hosts', () => {
    // hosted_search_policy, client_search_provider and command_sessions_world_state are 0.168 additions.
    expect(() => render(cases[0]!.settings, null)).toThrow(/0\.168\.0.*unreported/);
    expect(() => render(cases[0]!.settings, '0.167.0')).toThrow(/0\.168\.0/);
    // An unknown version omits nothing; structured features render unchanged.
    const older = { features: { skill_search: false }, native_settings: { realtime: { voice: 'alloy' } } };
    expect(omitCodexRemovedPaths(older, null)).toBe(older);
    expect(render({ features: older.features }, null).content).toMatch(/^skill_search = false$/m);
  });

  it('omits structured feature tables too and drops tables the omission empties', () => {
    const only = {
      features: { skill_search: false },
      native_settings: { tools: { client_search_provider: 'standalone' }, realtime: { voice: 'alloy' } },
      profiles: [{ name: 'p', features: { hosted_search_policy: true } }],
    };
    expect(omitCodexRemovedPaths(only, '0.174.0')).toEqual({ native_settings: {}, profiles: [{ name: 'p' }] });
    expect(omitCodexRemovedPaths(only, '0.173.0')).toEqual({
      features: { skill_search: false }, native_settings: { realtime: { voice: 'alloy' } }, profiles: [{ name: 'p' }] });
    expect(omitCodexRemovedPaths(only, '0.172.0')).toEqual(only);
    expect(omitCodexRemovedPaths(only, '0.171.0')).toBe(only);
  });

  it('keeps literal map names that merely look like a removed path', () => {
    const literal = { native_settings: { mcp_servers: { 'realtime.voice': { command: '/bin/echo' } },
      plugins: { 'skill_search@test': { enabled: false } } } };
    const content = render(literal, '0.174.0').content;
    expect(content).toContain('[mcp_servers."realtime.voice"]');
    expect(content).toContain('[plugins."skill_search@test"]');
  });
});

// `--strict-config` refuses unknown fields; only it makes a dead key visible.
// The provider points at a closed local port, so nothing leaves the machine; a
// successful load is recognised by exec reaching its stdin read.
describe.skipIf(!process.env.CODEX_NATIVE_TEST_BIN)('Codex removed paths under the real strict loader', () => {
  it('loads the render for the binary\'s own version strictly, root and profile sidecar', () => {
    const bin = process.env.CODEX_NATIVE_TEST_BIN!;
    const version = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 }).stdout.trim();
    if (!/\b0\.(17[3-9]|1[89]\d)\./.test(version)) return;
    const home = mkdtempSync(join(tmpdir(), 'codex-174-removed-'));
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(home, 'home'), CODEX_HOME: home };
    mkdirSync(env.HOME);
    const strict = (args: string[]) => spawnSync(bin, ['exec', '--strict-config', '--skip-git-repo-check', ...args, 'hi'],
      { env, cwd: env.HOME, input: '', encoding: 'utf8', timeout: 6000 });
    try {
      const settings = { native_settings: native(), profiles: [{ name: 'review', native_settings: native() }] };
      for (const [renderVersion, loads] of [[version, true], ['0.172.0', false]] as const) {
        const rendered = render(settings, renderVersion);
        const dead = 'openai_base_url = "http://127.0.0.1:9/v1"\n';
        writeFileSync(join(home, 'config.toml'), dead + rendered.content);
        writeFileSync(join(home, 'review.config.toml'), body(rendered, true));
        for (const args of [[], ['--profile', 'review']]) {
          const probe = strict(args);
          if (loads) {
            expect(probe.stderr, `${renderVersion} ${args.join(' ')}`).not.toMatch(/Error loading config|unknown configuration field/);
            expect(probe.stderr).toContain('Reading additional input from stdin');
          } else {
            expect(probe.status).toBe(1);
            expect(probe.stderr).toMatch(/unknown configuration field `(features\.hosted_search_policy|tools\.client_search_provider)`/);
          }
        }
      }
    // A child of the timed-out exec may still write its caches for a moment.
    } finally { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  }, 60000);
});
