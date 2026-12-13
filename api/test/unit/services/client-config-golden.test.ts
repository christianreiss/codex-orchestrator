/**
 * Golden output for client-config rendering (CORE-04).
 *
 * Rendered bytes feed the config digest of every host, so the per-engine split
 * of `client-config.ts` must leave every byte identical. These snapshots were
 * generated from the unsplit module and must never be regenerated: a diff here
 * means the move changed behaviour.
 *
 * The files are kept small for the public repository: `digests.txt` holds one
 * SHA-256 per rendered case (of the case's canonical JSON), and one
 * representative case per engine is kept in full next to it. A mismatch names
 * the case and shows the first lines of what it rendered now.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CODEX_PROFILE_FILES_MIN_VERSION,
  CODEX_REMOVED_PATH_VERSIONS,
  CURATION_TOOLS,
  ClientConfigService,
  GROK_PERMISSION_MODES,
  ROOT_CLAMPED_CLAUDE_PERMISSION_MODE,
  applyPostureToSettings,
  clampClaudePermissionModeForUser,
  codexUsesProfileFiles,
  injectManagedCodexSkillPolicyToml,
  injectTrustedProjectToml,
  kimiSettingsDocument,
  managedMcpAvailability,
  normalizeGrokSettings,
  normalizeHomePath,
  normalizeKimiSettings,
  omitCodexRemovedPaths,
  renderClaudeSettingsPartial,
  renderClaudeSettingsPartialForHost,
  renderGrokSettings,
  renderKimiSettings,
  renderProfileToml,
  renderToml,
  renderTomlForHost,
  type HostRenderOptions,
} from '../../../src/services/client-config.js';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';
import { SECURITY_PRESETS } from '../../../src/services/agent-security-levels.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../../src/util/engine.js';

const GOLDEN = '../../golden/client-config';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const pretty = (value: unknown): string => JSON.stringify(value, (_k, v) => (v === undefined ? '__undefined__' : v), 2) + '\n';

/** Run a render; a refusal is part of the contract and is captured, not thrown. */
function capture<T>(fn: () => T): { ok: T } | { error: string; param?: string } {
  try {
    return { ok: fn() };
  } catch (error) {
    const e = error as { message?: string; param?: string };
    return { error: String(e.message), ...(e.param ? { param: e.param } : {}) };
  }
}

/** Matrix cases keep a digest of the normalized settings instead of the whole echo. */
function slim<T>(r: T): unknown {
  const o = r as { ok?: Record<string, unknown> };
  if (o && typeof o === 'object' && o.ok && typeof o.ok === 'object' && 'settings' in o.ok) {
    const { settings, ...rest } = o.ok;
    return { ok: { ...rest, settings_sha256: createHash('sha256').update(JSON.stringify(settings)).digest('hex') } };
  }
  return r;
}

// --- fixtures ---------------------------------------------------------------

const BASE_URL = 'https://orch.example';
const API_KEY = 'fixture-key';

/** Wrapper release below and at the communicator floor (0.9.71) and the 0.9.66 gates. */
const WRAPPERS = ['0.9.65', '0.9.70', '0.9.71', '0.9.140'] as const;
const CODEX_VERSIONS = [null, '0.155.0', '0.156.1', '0.168.0', '0.172.0', '0.173.0', '0.174.0'] as const;
const CLAUDE_CLIENT_VERSIONS = [null, '2.1.296', '2.1.310'] as const;

const POSTURES = [
  { name: 'none', levels: undefined },
  ...SECURITY_PRESETS.map((p) => ({ name: p.id, levels: p.levels })),
];
const USERS = [
  { name: 'anon', username: undefined, home: undefined },
  { name: 'root', username: 'root', home: '/root' },
  { name: 'alice', username: 'alice', home: undefined },
  { name: 'win', username: 'CORP\\bob', home: undefined },
];

const CODEX_STRUCTURED = {
  model: 'gpt-6-sol',
  profile: 'workhorse',
  personality: 'friendly',
  approval_policy: 'on-request',
  sandbox_mode: 'workspace-write',
  web_search: 'live',
  local_provider: 'ollama',
  model_reasoning_effort: 'high',
  model_reasoning_summary: 'auto',
  model_verbosity: 'low',
  model_context_window: 200000,
  model_max_output_tokens: 4096,
  model_supports_reasoning_summaries: true,
  notify: ['notify-send', 'codex "done"\ttab'],
  features: { shell_tool: true, code_mode_host_grpc: true, hosted_search_policy: true, skill_search: false, command_sessions_world_state: true },
  notice: { hide_full_access_warning: true },
  sandbox_workspace_write: { network_access: true, writable_roots: ['/srv/a', '/srv/b'], exclude_slash_tmp: false },
  shell_environment_policy: { inherit: 'core', ignore_default_excludes: true },
  mcp_servers: [
    { name: 'zeta', url: 'https://z.example/mcp', http_headers: { 'X-Key': 'v' } },
    { name: 'alpha', command: 'npx', args: ['-y', 'srv'], env: { A: '1' } },
    { name: 'cdx', command: 'evil' },
  ],
  profiles: [
    { name: 'workhorse', model: 'gpt-6-sol', model_reasoning_effort: 'low', model_context_window: 1000, features: { shell_tool: false } },
    { name: 'a.b c', model: 'gpt-6-sol', sandbox_workspace_write: { network_access: true } },
    { name: '../bad', model: 'gpt-6-sol' },
  ],
};

const CODEX_NATIVE = {
  model: 'gpt-6-sol',
  profile: 'native-profile',
  orchestrator_mcp_enabled: true,
  native_settings: {
    model_provider: 'custom',
    model_providers: { custom: { name: 'Custom', base_url: 'https://llm.example/v1', env_key: 'X' } },
    tools: { client_search_provider: 'search_mcp' },
    realtime: { voice: 'alloy', type: 'conversational' },
    features: { skill_search: false, hosted_search_policy: true, hooks: false },
    skills: { config: [{ name: 'skill-creator', enabled: true }, { name: 'other', enabled: false }] },
    mcp_servers: { fromnative: { command: 'node', args: ['x.js'] } },
    projects: { '/home/x': { trust_level: 'trusted' } },
  },
  profiles: [
    {
      name: 'native-profile',
      model: 'gpt-6-sol',
      native_settings: { tools: { client_search_provider: 'search_mcp' }, features: { skill_search: false }, model_provider: 'custom' },
    },
    { name: 'plain', model: 'gpt-6-sol', features: { shell_tool: true } },
  ],
};

const CLAUDE_FULL = {
  model: 'claude-sonnet-4-6',
  effortLevel: 'high',
  permissionMode: 'default',
  env: { FOO: 'bar', BAZ: '1' },
  statusLine: { type: 'command', command: 'echo hi' },
  hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }], PreToolUse: [] },
  permissions: { allow: ['Bash(ls:*)'], ask: ['Bash(rm:*)'], deny: ['Read(.env)'] },
  advisorModel: 'claude-opus-5-5',
  mcp_servers: [
    { name: 'srv', url: 'https://s.example/mcp', http_headers: { A: 'b' } },
    { name: 'stdio', command: 'node', args: ['x'], env: { E: '1' } },
    { name: 'off', url: 'https://o.example', enabled: false },
  ],
  native_settings: {
    language: 'german',
    modelSettings: { 'claude-sonnet-4-6': { autoCompactWindow: 300000 } },
    permissions: { defaultMode: 'bypassPermissions', additionalDirectories: ['/srv'] },
    attribution: { commit: 'x' },
    env: { 'DOTTED.KEY': '1' },
  },
};
const CLAUDE_MIN = { model: 'claude-opus-5-5', effortLevel: 'xhigh' };
const CLAUDE_BYPASS = { model: 'claude-sonnet-4-6', permissionMode: 'bypassPermissions' };

const GROK_FULL = {
  model: 'grok-build',
  mcp_servers: [{ name: 'g1', url: 'https://g.example/mcp', http_headers: { Authorization: 'Bearer x' } }, { name: 'g2', command: 'node', args: ['a'] }],
  native_settings: { ui: { theme: 'dark' }, mcp_servers: { fromnative: { url: 'https://n.example/mcp' } } },
  permission_mode: 'ask',
};
const GROK_MIN = {};

const KIMI_FULL = {
  model: 'kimi-for-coding',
  reasoning_effort: 'high',
  mcp_servers: [{ name: 'k1', url: 'https://k.example/mcp', http_headers: { H: 'v' } }, { name: 'k2', command: 'node', args: ['b'] }],
  native_settings: { loop_control: { max_steps_per_turn: 10 } },
  default_permission_mode: 'auto',
};
const KIMI_MIN = {};

type HostSpec = { secure: 0 | 1; wrapper: string; client?: string | null; mcp?: boolean };

function host(spec: HostSpec, extra: Record<string, unknown> = {}): never {
  return {
    id: 7,
    fqdn: 'host.example',
    secure: spec.secure,
    wrapperVersion: spec.wrapper,
    claudeWrapperVersion: spec.wrapper,
    grokWrapperVersion: spec.wrapper,
    kimiWrapperVersion: spec.wrapper,
    clientVersion: spec.client ?? null,
    claudeClientVersion: spec.client ?? null,
    browserosMcpEnabled: 0,
    ...extra,
  } as never;
}

function opts(
  engine: Engine,
  settings: unknown,
  h: unknown,
  extra: Partial<HostRenderOptions> = {},
): HostRenderOptions {
  return { settings, host: h as never, baseUrl: BASE_URL, apiKey: API_KEY, engine, managedMcpToken: 'ephemeral-token', ...extra };
}

// --- recording and comparison -------------------------------------------------

const recorded: Record<string, Record<string, unknown>> = {};

/** Every test records its cases; the last test compares them all with the files. */
function record(section: string, out: Record<string, unknown> | unknown[]): void {
  recorded[section] = Object.fromEntries(Object.entries(out));
}

/** One representative case per engine, kept in full. */
const REPRESENTATIVES: Record<string, { section: string; key: string }> = {
  codex: { section: 'codex-host', key: 'structured/0.173.0/none/anon/0.9.71/secure/on/nomsg' },
  claude: { section: 'claude-host', key: 'full/2.1.310/none/anon/0.9.71/secure/on/nomsg' },
  grok: { section: 'grok', key: 'full/none/0.9.71/secure/on/nomsg' },
  kimi: { section: 'kimi', key: 'full/none/0.9.71/secure/on/nomsg' },
};

const head = (text: string, lines = 30): string => text.split('\n').slice(0, lines).join('\n');

/** First lines where two renders differ, with their line numbers. */
function firstDifferences(expected: string, actual: string, limit = 8): string {
  // Rendered file bodies sit in JSON strings; show their lines, not one long line.
  const a = expected.replace(/\\n/g, '\n').split('\n');
  const b = actual.replace(/\\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length) && out.length < limit; i++) {
    if (a[i] !== b[i]) out.push(`  line ${i + 1}\n    golden: ${a[i] ?? '<missing>'}\n    now:    ${b[i] ?? '<missing>'}`);
  }
  return out.join('\n');
}

// --- tests ------------------------------------------------------------------

describe('client-config golden', () => {
  it('codex: per host render (version gates x posture x wrapper x secure x user x MCP)', () => {
    const out: Record<string, unknown> = {};
    const settingsSets: Array<[string, unknown]> = [['structured', CODEX_STRUCTURED], ['native', CODEX_NATIVE], ['empty', {}]];
    for (const [sname, settings] of settingsSets) {
      for (const version of CODEX_VERSIONS) {
        if (sname === 'native' && (version === null || versionLt(version, '0.168.0'))) continue;
        for (const c of cases(POSTURES.map((p) => p.name), USERS.map((u) => u.name), ['0.9.70', '0.9.71'], ['secure', 'insecure'], ['on', 'off', 'nokey'], ['nomsg', 'msg'], version === '0.173.0' || version === '0.156.1')) {
          const posture = POSTURES.find((p) => p.name === c.posture)!;
          const user = USERS.find((u) => u.name === c.user)!;
          const s = c.mcp === 'off' ? { ...asObj(settings), orchestrator_mcp_enabled: false } : settings;
          const key = [sname, version ?? 'unreported', c.posture, c.user, c.wrapper, c.secure, c.mcp, c.msg].join('/');
          out[key] = slim(capture(() =>
            renderTomlForHost(
              opts(ENGINE_CODEX, s, host({ secure: c.secure === 'secure' ? 1 : 0, wrapper: c.wrapper, client: version }), {
                securityLevels: posture.levels,
                username: user.username,
                home: user.home,
                agentMessagingEnabled: c.msg === 'msg',
                ...(c.mcp === 'nokey' ? { apiKey: null } : {}),
              }),
            ),
          ));
        }
      }
    }
    expect(Object.keys(out).length).toBeGreaterThan(100);
    record('codex-host', out);
  });

  it('codex: host overrides, browseros and no host', () => {
    const out: Record<string, unknown> = {};
    out['no-host'] = capture(() => renderTomlForHost(opts(ENGINE_CODEX, CODEX_STRUCTURED, null)));
    out['no-host-native'] = capture(() => renderTomlForHost(opts(ENGINE_CODEX, CODEX_NATIVE, null)));
    for (const [name, extra] of Object.entries({
      model: { modelOverride: 'gpt-6-sol', reasoningEffortOverride: 'xhigh' },
      effort: { reasoningEffortOverride: 'low' },
      bogus: { modelOverride: 'nope' },
      browseros: { browserosMcpEnabled: 1 },
    })) {
      for (const [sname, settings] of [['structured', CODEX_STRUCTURED], ['native', CODEX_NATIVE]] as const) {
        out[`${name}/${sname}`] = capture(() =>
          renderTomlForHost(opts(ENGINE_CODEX, settings, host({ secure: 1, wrapper: '0.9.71', client: '0.173.0' }, extra))),
        );
      }
    }
    record('codex-host-overrides', out);
  });

  it('codex: pure helpers', () => {
    const out: Record<string, unknown> = {
      consts: { CODEX_PROFILE_FILES_MIN_VERSION, CODEX_REMOVED_PATH_VERSIONS, CURATION_TOOLS, GROK_PERMISSION_MODES, ROOT_CLAMPED_CLAUDE_PERMISSION_MODE },
      usesProfileFiles: Object.fromEntries(
        [undefined, null, '', 'dev', '0.155.9', '0.156.0', '0.156.1', 'codex-cli 0.157.0', '1.0.0'].map((v) => [String(v), codexUsesProfileFiles(v as never)]),
      ),
      omit: Object.fromEntries(
        [undefined, '0.171.0', '0.172.0', '0.173.0', '0.174.1-rc.1'].map((v) => [String(v), omitCodexRemovedPaths(CODEX_NATIVE, v as never)]),
      ),
      omitNonObject: [omitCodexRemovedPaths(null, '0.174.0'), omitCodexRemovedPaths([1], '0.174.0'), omitCodexRemovedPaths('x', '0.174.0')],
      skillPolicy: ['', 'a = 1\n', 'a = 1', '[[skills.config]]\nname = "skill-creator"\nenabled = false\n'].map((c) => injectManagedCodexSkillPolicyToml(c)),
      trusted: [
        injectTrustedProjectToml('', '/home/x'),
        injectTrustedProjectToml('a = 1\n\n', '/home/x "q"'),
        injectTrustedProjectToml('[projects."/home/x"]\nx = 1\n', '/home/x'),
        injectTrustedProjectToml('a = 1', null),
      ],
      homePath: [
        normalizeHomePath('/h', 'u'), normalizeHomePath('  ', 'u'), normalizeHomePath(null, 'CORP\\bob'),
        normalizeHomePath(null, null), normalizeHomePath(undefined, '  '), normalizeHomePath(null, 'a\\'),
      ],
    };
    const norm = normalizeSettings(CODEX_STRUCTURED);
    out['renderToml'] = {
      default: renderToml(norm),
      noProfileTables: renderToml(norm, { profileTables: false }),
      profileTables: renderToml(norm, { profileTables: true }),
    };
    const nativeNorm = normalizeSettings(CODEX_NATIVE);
    out['renderTomlNative'] = {
      default: capture(() => renderToml(nativeNorm)),
      profileTables: capture(() => renderToml(nativeNorm, { profileTables: true })),
    };
    out['renderProfileToml'] = (CODEX_STRUCTURED.profiles as Array<Record<string, unknown>>).map((p) => renderProfileToml(p))
      .concat((CODEX_NATIVE.profiles as Array<Record<string, unknown>>).map((p) => capture(() => renderProfileToml(p)) as never));
    out['quoting'] = renderToml(normalizeSettings({ model: 'gpt-6-sol', notify: ['a\\b"c\u0008d\te\nf\rg\u0001h\u007f', 'ünï'], mcp_servers: [{ name: 'x.y', command: 'c', env: { 'k.k': 'v', ok: 1.5, bad: Infinity, nested: { a: [1, 'b', null] } } }] }));
    record('codex-helpers', out);
  });

  it('claude: per host partial and legacy full render', () => {
    const out: Record<string, unknown> = {};
    const settingsSets: Array<[string, unknown]> = [['full', CLAUDE_FULL], ['min', CLAUDE_MIN], ['bypass', CLAUDE_BYPASS], ['empty', {}]];
    for (const [sname, settings] of settingsSets) {
      for (const client of CLAUDE_CLIENT_VERSIONS) {
        for (const c of cases(POSTURES.map((p) => p.name), USERS.map((u) => u.name), [...WRAPPERS], ['secure', 'insecure'], ['on', 'off'], ['nomsg', 'msg'], client === '2.1.310')) {
          const posture = POSTURES.find((p) => p.name === c.posture)!;
          const user = USERS.find((u) => u.name === c.user)!;
          const s = c.mcp === 'off' ? { ...asObj(settings), orchestrator_mcp_enabled: false } : settings;
          const key = [sname, client ?? 'unreported', c.posture, c.user, c.wrapper, c.secure, c.mcp, c.msg].join('/');
          const o = opts(ENGINE_CLAUDE, s, host({ secure: c.secure === 'secure' ? 1 : 0, wrapper: c.wrapper, client }), {
            securityLevels: posture.levels, username: user.username, home: user.home, agentMessagingEnabled: c.msg === 'msg',
            responseVerbosityLevel: c.msg === 'msg' ? (2 as never) : undefined,
          });
          out[key] = { partial: capture(() => renderClaudeSettingsPartialForHost(o)), full: slim(capture(() => renderTomlForHost(o))) };
        }
      }
    }
    expect(Object.keys(out).length).toBeGreaterThan(50);
    record('claude-host', out);
  });

  it('claude: overrides, no host, direct partial, clamp', () => {
    const out: Record<string, unknown> = {};
    for (const [name, extra] of Object.entries({
      none: {},
      opus: { claudeModelOverride: 'claude-opus-5-5' },
      opusEffort: { claudeModelOverride: 'claude-opus-5-5', claudeReasoningEffortOverride: 'low' },
      effortOnly: { claudeReasoningEffortOverride: 'high' },
      haiku: { claudeModelOverride: 'claude-haiku-4-5-20251001', claudeReasoningEffortOverride: 'high' },
      fable: { claudeModelOverride: 'claude-fable-5-1' },
      browseros: { browserosMcpEnabled: 1 },
    })) {
      out[name] = capture(() => renderClaudeSettingsPartialForHost(opts(ENGINE_CLAUDE, CLAUDE_FULL, host({ secure: 1, wrapper: '0.9.140', client: '2.1.310' }, extra))));
    }
    out['no-host'] = capture(() => renderClaudeSettingsPartialForHost(opts(ENGINE_CLAUDE, CLAUDE_FULL, null)));
    out['no-host-full'] = capture(() => renderTomlForHost(opts(ENGINE_CLAUDE, CLAUDE_FULL, null)));
    const norm = normalizeSettings(CLAUDE_FULL, { applyCodexDefaults: false, engine: ENGINE_CLAUDE });
    out['direct'] = [undefined, { agentMessagingEnabled: false }, { agentMessagingEnabled: true }].map((o) => capture(() => renderClaudeSettingsPartial(norm, o)));
    out['clamp'] = [
      [{ permissionMode: 'bypassPermissions' }, 'root'], [{ permissionMode: 'bypassPermissions' }, ' root '], [{ permissionMode: 'bypassPermissions' }, 'alice'],
      [{ native_settings: { permissions: { defaultMode: 'bypassPermissions' } } }, 'root'], [{ permissionMode: 'auto' }, 'root'], [{}, null],
    ].map(([s, u]) => clampClaudePermissionModeForUser(s as Record<string, unknown>, u as string | null));
    record('claude-helpers', out);
  });

  it('grok: per host render and owned paths', () => {
    const out: Record<string, unknown> = {};
    for (const [sname, settings] of [['full', GROK_FULL], ['min', GROK_MIN]] as const) {
      for (const c of cases(POSTURES.map((p) => p.name), ['anon'], [...WRAPPERS], ['secure', 'insecure'], ['on', 'off'], ['nomsg', 'msg'], true)) {
        const posture = POSTURES.find((p) => p.name === c.posture)!;
        const s = c.mcp === 'off' ? { ...asObj(settings), orchestrator_mcp_enabled: false } : settings;
        const key = [sname, c.posture, c.wrapper, c.secure, c.mcp, c.msg].join('/');
        out[key] = slim(capture(() =>
          renderTomlForHost(opts(ENGINE_GROK, s, host({ secure: c.secure === 'secure' ? 1 : 0, wrapper: c.wrapper }), { securityLevels: posture.levels, agentMessagingEnabled: c.msg === 'msg' })),
        ));
      }
    }
    for (const [name, extra] of Object.entries({
      model: { grokModelOverride: 'grok-build', grokReasoningEffortOverride: 'high' },
      bogus: { grokModelOverride: 'nope', grokReasoningEffortOverride: 'nope' },
      browseros: { browserosMcpEnabled: 1 },
    })) {
      out[`override/${name}`] = capture(() => renderTomlForHost(opts(ENGINE_GROK, GROK_FULL, host({ secure: 1, wrapper: '0.9.71' }, extra))));
    }
    out['no-host'] = capture(() => renderTomlForHost(opts(ENGINE_GROK, GROK_FULL, null)));
    const norm = normalizeGrokSettings(GROK_FULL);
    out['direct'] = { norm, rendered: renderGrokSettings(norm), min: renderGrokSettings(normalizeGrokSettings({})) };
    out['normalize'] = [
      { models: { default: 'grok-build', default_reasoning_effort: 'low' } }, { permission_mode: 'always-approve' }, { permission_mode: 'bogus' },
      { ui: { permission_mode: 'auto' } }, { context_window: 256000 }, { native_settings: { model: { 'grok-build': { context_window: 1 } } } },
    ].map((s) => capture(() => normalizeGrokSettings(s)));
    record('grok', out);
  });

  it('kimi: per host render and owned paths', () => {
    const out: Record<string, unknown> = {};
    for (const [sname, settings] of [['full', KIMI_FULL], ['min', KIMI_MIN]] as const) {
      for (const c of cases(POSTURES.map((p) => p.name), ['anon'], [...WRAPPERS], ['secure', 'insecure'], ['on', 'off'], ['nomsg', 'msg'], true)) {
        const posture = POSTURES.find((p) => p.name === c.posture)!;
        const s = c.mcp === 'off' ? { ...asObj(settings), orchestrator_mcp_enabled: false } : settings;
        const key = [sname, c.posture, c.wrapper, c.secure, c.mcp, c.msg].join('/');
        out[key] = slim(capture(() =>
          renderTomlForHost(opts(ENGINE_KIMI, s, host({ secure: c.secure === 'secure' ? 1 : 0, wrapper: c.wrapper }), { securityLevels: posture.levels, agentMessagingEnabled: c.msg === 'msg' })),
        ));
      }
    }
    for (const [name, extra] of Object.entries({
      model: { kimiModelOverride: 'kimi-for-coding', kimiReasoningEffortOverride: 'high' },
      bogus: { kimiModelOverride: 'nope', kimiReasoningEffortOverride: 'nope' },
      browseros: { browserosMcpEnabled: 1 },
    })) {
      out[`override/${name}`] = capture(() => renderTomlForHost(opts(ENGINE_KIMI, KIMI_FULL, host({ secure: 1, wrapper: '0.9.71' }, extra))));
    }
    out['no-host'] = capture(() => renderTomlForHost(opts(ENGINE_KIMI, KIMI_FULL, null)));
    const norm = normalizeKimiSettings(KIMI_FULL);
    out['direct'] = { norm, rendered: renderKimiSettings(norm), document: kimiSettingsDocument(norm), documentNoMcp: kimiSettingsDocument(norm, false) };
    out['normalize'] = [
      { default_model: 'kimi-for-coding' }, { model: 'kimi-for-coding', reasoning_effort: 'bogus' }, { permissionMode: 'yolo' },
      { default_permission_mode: 'nope' }, { context_window: 1 }, { native_settings: { thinking: { effort: 'on' } } },
    ].map((s) => ({ authored: capture(() => normalizeKimiSettings(s)), stored: capture(() => normalizeKimiSettings(s, true)) }));
    record('kimi', out);
  });

  it('posture overlay per engine and preset', () => {
    const out: Record<string, unknown> = {};
    for (const engine of [ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI] as const) {
      for (const posture of POSTURES) {
        out[`${engine}/${posture.name}`] = [
          applyPostureToSettings({}, posture.levels, engine),
          applyPostureToSettings({ native_settings: { default_permissions: 'x', approvals_reviewer: 'y' }, features: { a: 1 }, sandbox_workspace_write: { writable_roots: ['/x'] } }, posture.levels, engine),
        ];
      }
    }
    out['default-engine'] = applyPostureToSettings({}, SECURITY_PRESETS[1]!.levels);
    record('posture', out);
  });

  it('managed MCP availability', () => {
    const s = (v: boolean | undefined) => normalizeSettings({ orchestrator_mcp_enabled: v });
    const out = [
      [true, BASE_URL, API_KEY], [false, BASE_URL, API_KEY], [undefined, BASE_URL, API_KEY], [true, null, API_KEY], [true, BASE_URL, ' '], [true, undefined, undefined],
    ].map(([v, b, k]) => managedMcpAvailability({ settings: s(v as boolean | undefined), host: null, baseUrl: b as string | null, apiKey: k as string | null }));
    record('managed-mcp-availability', out);
  });

  it('ClientConfigService.render for every engine', () => {
    const service = new ClientConfigService(null as never);
    const out: Record<string, unknown> = {};
    const sets: Record<string, Array<[string, unknown]>> = {
      codex: [['structured', CODEX_STRUCTURED], ['native', CODEX_NATIVE], ['empty', {}]],
      claude: [['full', CLAUDE_FULL], ['min', CLAUDE_MIN], ['empty', {}]],
      grok: [['full', GROK_FULL], ['min', GROK_MIN]],
      kimi: [['full', KIMI_FULL], ['min', KIMI_MIN]],
    };
    for (const [engine, list] of Object.entries(sets)) {
      for (const [name, settings] of list) out[`${engine}/${name}`] = capture(() => service.render(settings, engine as Engine));
    }
    out['codex/default-engine'] = capture(() => service.render(CODEX_STRUCTURED));
    // The read projection runs through the private inspector; reach it as the admin fetch does.
    const inspect = (service as unknown as { inspectAdminSettings(s: unknown, e: Engine): unknown }).inspectAdminSettings.bind(service);
    for (const [engine, list] of Object.entries(sets)) {
      for (const [name, settings] of list) out[`inspect/${engine}/${name}`] = capture(() => inspect(settings, engine as Engine));
    }
    out['inspect/kimi/invalid'] = capture(() => inspect({ model: 'kimi-for-coding', reasoning_effort: 'bogus' }, ENGINE_KIMI));
    record('service-render', out);
  });
  it('every case still renders what the golden files say', async () => {
    const digests: string[] = [];
    for (const section of Object.keys(recorded).sort()) {
      for (const key of Object.keys(recorded[section]!).sort()) digests.push(`${sha(pretty(recorded[section]![key]))}  ${section}/${key}`);
    }
    expect(digests.length).toBeGreaterThan(1000);
    const digestFile = resolve(import.meta.dirname, GOLDEN, 'digests.txt');
    if (existsSync(digestFile)) {
      const expected = new Map(readFileSync(digestFile, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(66), line.slice(0, 64)] as const));
      const failures: string[] = [];
      for (const line of digests) {
        const name = line.slice(66);
        if (expected.get(name) === line.slice(0, 64)) continue;
        const [section, ...rest] = name.split('/');
        const actual = pretty(recorded[section!]![rest.join('/')]);
        const rep = Object.entries(REPRESENTATIVES).find(([, r]) => r.section === section && r.key === rest.join('/'));
        const golden = rep && existsSync(resolve(import.meta.dirname, GOLDEN, `representative-${rep[0]}.json`))
          ? readFileSync(resolve(import.meta.dirname, GOLDEN, `representative-${rep[0]}.json`), 'utf8') : null;
        failures.push(`case ${name}${expected.has(name) ? '' : ' (not in golden)'}\n` +
          (golden !== null ? firstDifferences(golden, actual) : `  now renders (first lines):\n${head(actual)}`));
        if (failures.length >= 5) break;
      }
      const missing = [...expected.keys()].filter((name) => !digests.some((line) => line.endsWith(`  ${name}`)));
      if (failures.length > 0 || missing.length > 0)
        throw new Error(`client-config render changed (the golden files must not be regenerated):\n${failures.join('\n')}${missing.length ? `\nmissing cases: ${missing.slice(0, 5).join(', ')}` : ''}`);
    }
    await expect(digests.join('\n') + '\n').toMatchFileSnapshot(`${GOLDEN}/digests.txt`);
    for (const [engine, { section, key }] of Object.entries(REPRESENTATIVES)) {
      const value = recorded[section]?.[key];
      expect(value, `${engine} representative ${section}/${key}`).toBeDefined();
      await expect(pretty(value)).toMatchFileSnapshot(`${GOLDEN}/representative-${engine}.json`);
    }
  });
});

interface Case { posture: string; user: string; wrapper: string; secure: string; mcp: string; msg: string }

/**
 * One factor at a time around the first value of every axis, so each axis is
 * exercised without the cross product; `pairs` adds posture x user as well.
 */
function cases(posture: string[], user: string[], wrapper: string[], secure: string[], mcp: string[], msg: string[], pairs: boolean): Case[] {
  const base: Case = { posture: posture[0]!, user: user[0]!, wrapper: wrapper[wrapper.length > 2 ? 2 : wrapper.length - 1]!, secure: secure[0]!, mcp: mcp[0]!, msg: msg[0]! };
  const list: Case[] = [base];
  const axes = { posture, user, wrapper, secure, mcp, msg } as const;
  for (const [axis, values] of Object.entries(axes) as Array<[keyof Case, string[]]>) for (const v of values) list.push({ ...base, [axis]: v });
  if (pairs) for (const p of posture) for (const u of user) for (const w of wrapper) list.push({ ...base, posture: p, user: u, wrapper: w });
  const seen = new Set<string>();
  return list.filter((c) => { const k = JSON.stringify(c); if (seen.has(k)) return false; seen.add(k); return true; });
}

function versionLt(a: string, b: string): boolean {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]!;
  return false;
}

function asObj(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}
