import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ClientConfigService, renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import { normalizeSettings, validateCodexFeatureAuthoring } from '../../../src/services/config-normalizer.js';
import schema from '../../../src/services/codex-config-schema.json' with { type: 'json' };
import { createDbFake } from '../../helpers/db-fake.js';

const flags174 = ['code_mode_all_tools_schema', 'code_mode_mcp_result_dedup', 'compact_filesystem_context',
  'defer_image_generation', 'statsig_gates', 'web_search_indexed_default'];
const helperServer = (extra: Record<string, unknown> = {}) => ({
  url: 'https://mcp.example.test/mcp', http_headers_helper: '/usr/local/bin/mcp-headers', ...extra });
const all174 = () => ({
  features: { ...Object.fromEntries(flags174.map(key => [key, false])),
    send_message_to_user_async: { direct_only: true, root_agent: false, subagents: true },
    multi_agent_v2: { expose_spawn_agent_service_tier: true },
    guardianv3: { enabled: false, shadow_enabled: true, shadow_board_limit_mib: 64,
      housekeeper: { batch_limit: { limit: 20, mode: 'messages' } } } },
  mcp_servers: { 'audit.helper': helperServer({ http_headers_helper_env_vars: ['AUDIT_TOKEN_FILE'] }) },
});
const hookWith = (handler: Record<string, unknown>) => ({ hooks: { PreToolUse: [{ matcher: '*', hooks: [handler] }] } });
const render = (version: string | null, settings: unknown) => renderTomlForHost({ settings,
  host: { clientVersion: version } as never, baseUrl: null, apiKey: null });
const profileOf = (native: unknown) => ({ profiles: [{ name: 'audit', native_settings: native }] });

describe('Codex 0.174 bundled schema', () => {
  it('keeps the three definitions upstream dropped while older hosts still honour them', () => {
    const definitions = schema.definitions as Record<string, { properties?: Record<string, unknown> }>;
    expect(definitions.RealtimeVoice).toBeDefined();
    expect(definitions.WebSearchProvider).toBeDefined();
    expect(definitions.RealtimeToml?.properties?.voice).toEqual({ $ref: '#/definitions/RealtimeVoice' });
    expect(Object.keys(definitions.ToolsToml?.properties ?? {})).toContain('client_search_provider');
    expect(Object.keys((schema.properties.features as { properties: object }).properties)).toContain('hosted_search_policy');
    expect(Object.keys((definitions.ConfigProfile?.properties?.features as { properties: object }).properties)).toContain('hosted_search_policy');
    for (const stored of [{ realtime: { voice: 'alloy' } }, { tools: { client_search_provider: 'search_mcp' } },
      { features: { hosted_search_policy: false } }]) {
      expect(() => normalizeCodexNativeSettings(stored)).not.toThrow();
    }
  });
});

describe('Codex 0.173/0.174 native settings', () => {
  it('roundtrips root/profile fields with literal names', async () => {
    const service = new ClientConfigService(createDbFake() as never), native = all174();
    const stored = await service.store({ settings: { native_settings: native, profiles: [{ name: 'audit', native_settings: native }] } });
    const fetched = await service.adminFetch();
    expect(fetched.settings?.native_settings).toEqual(native);
    expect(fetched.settings?.profiles[0]?.native_settings).toEqual(native);
    for (const content of [stored.content, service.render(fetched.settings).profiles![0]!.content]) {
      for (const key of flags174) expect(content).toContain(`${key} = false`);
      expect(content).toContain('[features.send_message_to_user_async]');
      expect(content).toContain('subagents = true');
      expect(content).toContain('expose_spawn_agent_service_tier = true');
      expect(content).toContain('shadow_enabled = true');
      expect(content).toContain('shadow_board_limit_mib = 64');
      expect(content).toContain('[features.guardianv3.housekeeper.batch_limit]');
      expect(content).toContain('mode = "messages"');
      expect(content).toContain('[mcp_servers."audit.helper"]');
      expect(content).toContain('http_headers_helper_env_vars = ["AUDIT_TOKEN_FILE"]');
    }
    const removed = await service.store({ settings: { native_settings: {}, profiles: [{ name: 'audit', native_settings: {} }] } });
    expect(removed.content).not.toMatch(/send_message_to_user_async|shadow_|batch_limit|http_headers_helper_env_vars/);
  });

  const added173 = [
    hookWith({ type: 'command', command: 'true', onFailure: 'block' }),
    hookWith({ type: 'mcp_tool', server: 's', tool: 't', onFailure: 'continue' }),
  ];
  it.each(added173)('gates hook onFailure at 0.173.0: %j', native => {
    for (const settings of [{ native_settings: native }, profileOf(native)]) {
      expect(() => render('0.172.0', settings)).toThrow(/0\.173\.0/);
      expect(() => render(null, settings)).toThrow(/0\.173\.0.*unreported/);
      expect(() => render('0.173.0', settings)).not.toThrow();
    }
  });

  const added174 = [
    ...flags174.map(key => ({ features: { [key]: true } })),
    { features: { send_message_to_user_async: {} } },
    { features: { multi_agent_v2: { expose_spawn_agent_service_tier: false } } },
    { features: { guardianv3: { shadow_enabled: false } } },
    { features: { guardianv3: { shadow_board_limit_mib: 1 } } },
    { features: { guardianv3: { housekeeper: { batch_limit: { limit: 1, mode: 'tokens' } } } } },
    { mcp_servers: { s: helperServer({ http_headers_helper_env_vars: [] }) } },
  ];
  it.each(added174)('gates exact 0.174 root/profile additions: %j', native => {
    for (const settings of [{ native_settings: native }, profileOf(native)]) {
      expect(() => render('0.173.0', settings)).toThrow(/0\.174\.0/);
      expect(() => render(null, settings)).toThrow(/0\.174\.0.*unreported/);
      expect(() => render('0.174.0', settings)).not.toThrow();
    }
  });

  it('keeps older forms on their earlier floors and gates structured profile features', () => {
    expect(() => render('0.172.0', { native_settings: { features: { send_message_to_user_async: true } } })).not.toThrow();
    expect(() => render('0.172.0', { native_settings: { features: { guardianv3: { housekeeper: { batch_timeout_ms: 1 } } } } })).not.toThrow();
    expect(() => render('0.172.0', { native_settings: hookWith({ type: 'command', command: 'true' }) })).not.toThrow();
    expect(() => render('0.172.0', { native_settings: { mcp_servers: { 'features.statsig_gates': { command: '/bin/false' } } } })).not.toThrow();
    expect(() => render('0.173.0', { profiles: [{ name: 'audit', features: { statsig_gates: true } }] })).toThrow(/0\.174\.0/);
    expect(() => render('0.174.0', { profiles: [{ name: 'audit', features: { statsig_gates: true } }] })).not.toThrow();
    const both = { ...all174(), ...hookWith({ type: 'command', command: 'true', onFailure: 'block' }) };
    expect(() => render('0.173.0', { native_settings: both })).toThrow(/0\.174\.0/);
    expect(() => render('0.174.0', { native_settings: both })).not.toThrow();
  });

  it.each([
    { features: { send_message_to_user_async: { unknown: true } } },
    { features: { guardianv3: { housekeeper: { batch_limit: { limit: 0, mode: 'messages' } } } } },
    { features: { guardianv3: { housekeeper: { batch_limit: { limit: 1, mode: 'bytes' } } } } },
    { features: { guardianv3: { shadow_board_limit_mib: -1 } } },
    { features: { web_search_indexed_default: 'yes' } },
    hookWith({ type: 'command', command: 'true', onFailure: 'retry' }),
  ])('rejects invalid new types/ranges/unknown fields: %j', native => {
    expect(() => normalizeCodexNativeSettings(native)).toThrow();
  });
});

describe('Codex 0.174 MCP header helper environment grants', () => {
  it.each([
    [helperServer({ http_headers_helper_env_vars: ['A'] }), null],
    [helperServer({ http_headers_helper_env_vars: [] }), null],
    [{ url: 'https://mcp.example.test/mcp', http_headers_helper_env_vars: [] }, null],
    [{ url: 'https://mcp.example.test/mcp', http_headers_helper_env_vars: ['A'] }, /requires a URL and an absolute helper path/],
    [helperServer({ http_headers_helper: 'mcp-headers', http_headers_helper_env_vars: ['A'] }), /requires a URL and an absolute helper path/],
    [{ command: '/bin/false', http_headers_helper_env_vars: ['A'] }, /requires a URL and an absolute helper path/],
    [helperServer({ http_headers_helper_env_vars: ['A=B'] }), /valid environment variable names/],
    [helperServer({ http_headers_helper_env_vars: [''] }), /valid environment variable names/],
  ] as const)('%j', (server, error) => {
    const check = () => normalizeCodexNativeSettings({ mcp_servers: { audit: server } });
    if (error === null) expect(check).not.toThrow();
    else expect(check).toThrow(error);
  });
});

describe('Codex 0.173/0.174 inert or retired inputs', () => {
  it.each([
    ['daemon_updates', /features\.daemon_updates has no effect in user config\.toml: .*requirements\.toml or MDM/],
    ['guardian_native_action_framing', /features\.guardian_native_action_framing was removed in Codex 0\.174\.0 .*frame the pending call automatically/],
  ] as const)('rejects %s with a concrete reason in every scope', (key, error) => {
    for (const value of [true, false]) {
      expect(() => normalizeCodexNativeSettings({ features: { [key]: value } })).toThrow(error);
      expect(() => validateCodexFeatureAuthoring({ native_settings: {}, profiles: [{ name: 'p', native_settings: { features: { [key]: value } } }] }))
        .toThrow(error);
      expect(() => validateCodexFeatureAuthoring({ features: { [key]: value } })).toThrow(error);
      expect(() => validateCodexFeatureAuthoring({ profiles: [{ name: 'p', features: { [key]: value } }] })).toThrow(error);
    }
  });

  it('rejects the native Cloud environment write-back as a fleet default', () => {
    expect(() => normalizeCodexNativeSettings({ tui: { default_cloud_environments: { '/repo': { user: 'env_1' } } } }))
      .toThrow(/default_cloud_environments is a host-local Codex Cloud environment choice/);
  });

  it('never silently keeps a retired framing flag in historical structured data', () => {
    expect(normalizeSettings({ features: { guardian_native_action_framing: true, memories: true } }).features)
      .toEqual({ memories: true });
  });
});

// Raw TOML keeps the native oracle independent of the central renderer.
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([key, item]) => `${toml(key)} = ${toml(item)}`).join(', ')} }`;
  return JSON.stringify(value);
}
function withNativeHome(prefix: string, run: (bin: string, home: string, env: Record<string, string>) => void): void {
  const bin = process.env.CODEX_NATIVE_TEST_BIN!;
  const home = mkdtempSync(join(tmpdir(), prefix));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(home, 'home'), CODEX_HOME: home };
  mkdirSync(env.HOME);
  try {
    const version = spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout;
    // Everything here is a 0.174 key; an older binary rejects or ignores it.
    if (!/\b0\.(17[4-9]|1[89]\d)\./.test(version)) return;
    run(bin, home, env);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const load = (bin: string, env: Record<string, string>) => spawnSync(bin, ['features', 'list'], { env, encoding: 'utf8', timeout: 15000 });

describe.skipIf(!process.env.CODEX_NATIVE_TEST_BIN)('Codex 0.174 actual loader', () => {
  it('loads rendered root/profile without auth or running helpers', () => {
    withNativeHome('codex-174-parser-', (bin, home, env) => {
      const native = { ...all174(), ...hookWith({ type: 'command', command: 'true', onFailure: 'block' }) };
      const result = new ClientConfigService({} as never).render({ native_settings: native, profiles: [{ name: 'audit', native_settings: native }] });
      expect(result.profiles).toHaveLength(1);
      for (const content of [result.content, ...result.profiles!.map(profile => profile.content)]) {
        writeFileSync(join(home, 'config.toml'), content);
        const probe = load(bin, env);
        expect(probe.error).toBeUndefined();
        expect(probe.status, probe.stderr).toBe(0);
        expect(probe.stderr).not.toMatch(/failed to load|Error loading/);
        for (const key of flags174) expect(probe.stdout).toMatch(new RegExp(`^${key}\\s.*(true|false)\\s*$`, 'm'));
        expect(existsSync(join(home, 'auth.json'))).toBe(false);
      }
    });
  });

  it('refuses exactly the helper grants the central validator refuses', () => {
    withNativeHome('codex-174-helper-', (bin, home, env) => {
      for (const [server, ok] of [
        [helperServer({ http_headers_helper_env_vars: ['A'] }), true],
        [{ url: 'https://mcp.example.test/mcp', http_headers_helper_env_vars: ['A'] }, false],
        [helperServer({ http_headers_helper: 'mcp-headers', http_headers_helper_env_vars: ['A'] }), false],
        [helperServer({ http_headers_helper_env_vars: ['A=B'] }), false],
      ] as const) {
        writeFileSync(join(home, 'config.toml'), `[mcp_servers]\naudit = ${toml(server)}\n`);
        const probe = load(bin, env);
        expect(probe.status, `${JSON.stringify(server)}\n${probe.stderr}`).toBe(ok ? 0 : 1);
        if (!ok) expect(probe.stderr).toContain('http_headers_helper_env_vars');
        const central = () => normalizeCodexNativeSettings({ mcp_servers: { audit: server } });
        if (ok) expect(central).not.toThrow(); else expect(central).toThrow(/http_headers_helper_env_vars/);
      }
    });
  });

  it('keeps the removed keys loadable, so stored values for older hosts never break a 0.174 load', () => {
    withNativeHome('codex-174-removed-', (bin, home, env) => {
      writeFileSync(join(home, 'config.toml'), '[realtime]\nvoice = "alloy"\n[tools]\nclient_search_provider = "search_mcp"\n'
        + '[features]\nhosted_search_policy = true\nskill_search = false\ncommand_sessions_world_state = true\n');
      const probe = load(bin, env);
      expect(probe.status, probe.stderr).toBe(0);
    });
  });
});
