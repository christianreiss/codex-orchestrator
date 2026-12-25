import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ClientConfigService, renderTomlForHost } from '../../../src/services/client-config.js';
import { normalizeCodexNativeSettings } from '../../../src/services/codex-native-settings.js';
import { clientConfigDocuments } from '../../../src/db/schema.js';
import { createDbFake } from '../../helpers/db-fake.js';

const flags172 = ['connector_tool_result_passthrough', 'realtime_frames_local'];
const all172 = () => ({
  features: { connector_tool_result_passthrough: true, realtime_frames_local: false,
    guardianv3: { enabled: false, message_board_in_memory: true, max_instruction_tokens: 2,
      housekeeper: { batch_timeout_ms: 90000, routing_instructions: '12345678' },
      reviewer: { retrieval_instructions: 'éééé' } } },
  apps: { 'app.with.dots': { tools: { 'tool.with.dots': { approvals_reviewer: 'auto_review' } } } },
  tui: { keymap: { agents: { next_group: 'ctrl-n', previous_group: ['ctrl-p'] } } },
  permissions: { audit: { credentials: {} } },
});
const render = (version: string | null, settings: unknown) => renderTomlForHost({ settings,
  host: { clientVersion: version } as never, baseUrl: null, apiKey: null });
const profileOf = (native: unknown) => ({ profiles: [{ name: 'audit', native_settings: native }] });

describe('Codex 0.172 native settings', () => {
  it('roundtrips, changes and removes root/profile fields with literal names', async () => {
    const service = new ClientConfigService(createDbFake() as never), native = all172();
    const stored = await service.store({ settings: { native_settings: native, profiles: [{ name: 'audit', native_settings: native }] } });
    const fetched = await service.adminFetch();
    expect(fetched.settings?.native_settings).toEqual(native);
    expect(fetched.settings?.profiles[0]?.native_settings).toEqual(native);
    for (const content of [stored.content, service.render(fetched.settings).profiles![0]!.content]) {
      expect(content).toContain('connector_tool_result_passthrough = true');
      expect(content).toContain('realtime_frames_local = false');
      expect(content).toContain('[features.guardianv3]');
      expect(content).toContain('message_board_in_memory = true');
      expect(content).toContain('max_instruction_tokens = 2');
      expect(content).toContain('[features.guardianv3.housekeeper]');
      expect(content).toContain('batch_timeout_ms = 90000');
      expect(content).toContain('routing_instructions = "12345678"');
      expect(content).toContain('[features.guardianv3.reviewer]');
      expect(content).toMatch(/retrieval_instructions = "(éééé|(\\u00e9){4}|(\\u00E9){4})"/);
      expect(content).toContain('[apps."app.with.dots".tools."tool.with.dots"]');
      expect(content).toContain('approvals_reviewer = "auto_review"');
      expect(content).toContain('[tui.keymap.agents]');
      expect(content).toContain('next_group = "ctrl-n"');
      expect(content).toContain('previous_group = ["ctrl-p"]');
      expect(content).toContain('[permissions.audit.credentials]');
    }
    const changed = await service.store({ settings: { native_settings: { features: { guardianv3: { max_instruction_tokens: 0 } } } },
      expected_revision: stored.revision });
    expect(changed.content).toContain('max_instruction_tokens = 0');
    const removed = await service.store({ settings: { native_settings: {}, profiles: [{ name: 'audit', native_settings: {} }] } });
    expect(removed.content).not.toMatch(/guardianv3|approvals_reviewer|next_group|credentials|realtime_frames_local|connector_tool_result/);
  });

  const added172 = [
    ...flags172.map(key => ({ features: { [key]: false } })),
    { apps: { a: { tools: { t: { approvals_reviewer: 'user' } } } } },
    { features: { guardianv3: { housekeeper: {} } } }, { features: { guardianv3: { reviewer: {} } } },
    { features: { guardianv3: { housekeeper: { batch_timeout_ms: 1 } } } },
    { features: { guardianv3: { housekeeper: { routing_instructions: 'route' } } } },
    { features: { guardianv3: { reviewer: { retrieval_instructions: 'retrieve' } } } },
    { features: { guardianv3: { max_instruction_tokens: 0 } } },
    { features: { guardianv3: { message_board_in_memory: false } } },
    { tui: { keymap: { agents: { next_group: [] } } } }, { tui: { keymap: { agents: { previous_group: 'ctrl-p' } } } },
    { permissions: { audit: { credentials: {} } } },
  ];
  it.each(added172)('gates exact 0.172 root/profile additions: %j', native => {
    for (const settings of [{ native_settings: native }, profileOf(native)]) {
      expect(() => render('0.171.0', settings)).toThrow(/0\.172\.0/);
      expect(() => render(null, settings)).toThrow(/0\.172\.0.*unreported/);
      expect(() => render('0.172.0', settings)).not.toThrow();
    }
  });
  it('requires the higher floor when both generations are authored and gates structured profile features', () => {
    const both = { ...all172(), code_mode: { heartbeat_interval_s: 1 } };
    expect(() => render('0.171.0', { native_settings: both })).toThrow(/0\.172\.0/);
    expect(() => render('0.172.0', { native_settings: both })).not.toThrow();
    expect(() => render('0.171.0', { profiles: [{ name: 'audit', features: { realtime_frames_local: true } }] })).toThrow(/0\.172\.0/);
    expect(() => render('0.172.0', { profiles: [{ name: 'audit', features: { realtime_frames_local: true } }] })).not.toThrow();
  });
  it('keeps opaque names, older Guardian V3 forms and earlier floors untouched', () => {
    expect(() => render('0.171.0', { native_settings: {
      apps: { tools: { tools: { approvals_reviewer: { enabled: true } } }, x: { approvals_reviewer: 'user', links: { l: { approvals_reviewer: 'user' } } } },
      mcp_servers: { 'features.realtime_frames_local': { command: '/bin/false' } },
      permissions: { credentials: {} } } })).not.toThrow();
    expect(() => render('0.171.0', { native_settings: { features: { guardianv3: { enabled: false } } } })).not.toThrow();
    expect(() => render('0.171.0', { native_settings: { features: { guardianv3: true } } })).not.toThrow();
    expect(() => render('0.170.0', { native_settings: { code_mode: {} } })).toThrow(/0\.171\.0/);
  });

  it.each([
    { apps: { a: { tools: { t: { approvals_reviewer: 'bogus' } } } } },
    { features: { connector_tool_result_passthrough: 'yes' } },
    { features: { guardianv3: { housekeeper: { batch_timeout_ms: 0 } } } },
    { features: { guardianv3: { housekeeper: { unknown: 1 } } } },
    { features: { guardianv3: { reviewer: { retrieval_instructions: 1 } } } },
    { features: { guardianv3: { max_instruction_tokens: -1 } } },
    { features: { guardianv3: { max_instruction_tokens: 1.5 } } },
    { features: { guardianv3: { unknown: true } } },
    { tui: { keymap: { agents: { next_group: 'not a key !' } } } },
    { tui: { keymap: { agents: { unknown_action: [] } } } },
  ])('rejects invalid new types/ranges/unknown fields: %j', native => {
    expect(() => normalizeCodexNativeSettings(native)).toThrow();
  });
});

// resolve_guardian_v3_config (core config, rust-v0.172.0): ceil(UTF-8 bytes of the Rust-trimmed text / 4).
type Guardian = Record<string, unknown>;
const capped = (cap: number | undefined, routing?: string, retrieval?: string, extra: Guardian = {}): Guardian => ({ ...extra,
  ...(cap !== undefined && { max_instruction_tokens: cap }),
  ...(routing !== undefined && { housekeeper: { routing_instructions: routing } }),
  ...(retrieval !== undefined && { reviewer: { retrieval_instructions: retrieval } }) });
const H = (tokens: number, cap: number) => `housekeeper\\.routing_instructions: ${tokens} estimated tokens .*exceeding max_instruction_tokens = ${cap}`;
const R = (tokens: number, cap: number) => `reviewer\\.retrieval_instructions: ${tokens} estimated tokens .*exceeding max_instruction_tokens = ${cap}`;
// [name, guardianv3, expected error or null]
const capCases: Array<[string, Guardian, string | null]> = [
  ['8 ASCII bytes at cap 2', capped(2, '12345678'), null],
  ['9 ASCII bytes at cap 2', capped(2, '123456789'), H(3, 2)],
  ['8 multibyte bytes at cap 2', capped(2, undefined, 'éééé'), null],
  ['10 multibyte bytes at cap 2', capped(2, undefined, 'ééééé'), R(3, 2)],
  ['trailing whitespace is ignored', capped(2, '12345678   \n\t'), null],
  ['a leading NEL is trimmed like Rust', capped(2, '\u008512345678'), null],
  ['ideographic space and line separator are trimmed', capped(2, '　 12345678  '), null],
  ['a BOM is not whitespace', capped(2, '﻿123456'), H(3, 2)],
  ['a four-byte character at cap 1', capped(1, undefined, '\u{1F600}'), null],
  ['a four-byte character plus one byte at cap 1', capped(1, undefined, '\u{1F600}a'), R(2, 1)],
  ['cap 0 with blank text', capped(0, '', ' \n\u0085　 '), null],
  ['cap 0 with text, Guardian disabled', capped(0, undefined, 'x', { enabled: false }), R(1, 0)],
  ['cap 0 with text, Guardian enabled', capped(0, 'x', undefined, { enabled: true }), H(1, 0)],
  ['the housekeeper is reported first', capped(1, '123456789', '123456789'), H(3, 1)],
  ['an omitted cap is uncapped', capped(undefined, 'a'.repeat(100000), 'b'.repeat(100000)), null],
  ['a cap without instructions', capped(0, undefined, undefined, { enabled: true }), null],
  ['a large cap', capped(1000000, 'a'.repeat(100000)), null],
  ['a long interior whitespace run is counted', capped(50001, `x${' '.repeat(200000)}x`), null],
  ['a long interior whitespace run over the cap', capped(50000, `x${' '.repeat(200000)}x`), H(50001, 50000)],
];

describe('Codex 0.172 Guardian V3 instruction cap', () => {
  it.each(capCases)('%s', (_name, guardian, error) => {
    const check = () => normalizeCodexNativeSettings({ features: { guardianv3: guardian } });
    if (error === null) expect(check).not.toThrow();
    else expect(check).toThrow(new RegExp(`^native_settings\\.features\\.guardianv3\\.${error}`));
  });

  it('enforces the cap at root and profile store and at render', async () => {
    const service = new ClientConfigService(createDbFake() as never);
    const bad = { features: { guardianv3: capped(2, '123456789') } };
    await expect(service.store({ settings: { native_settings: bad } })).rejects.toThrow(/routing_instructions: 3 estimated tokens/);
    await expect(service.store({ settings: { profiles: [{ name: 'audit', native_settings: bad } ] } }))
      .rejects.toThrow(/routing_instructions: 3 estimated tokens/);
    expect(() => render('0.172.0', { native_settings: bad })).toThrow(/routing_instructions: 3 estimated tokens/);
  });

  it('checks the merged document: cap and instructions from different layers', () => {
    const service = new ClientConfigService({} as never);
    expect(() => service.render({ native_settings: { features: { guardianv3: capped(undefined, '12345') } },
      features: { guardianv3: { max_instruction_tokens: 1 } } })).toThrow(/routing_instructions: 2 estimated tokens/);
    expect(() => service.render({ native_settings: { features: { guardianv3: { max_instruction_tokens: 1 } } },
      features: { guardianv3: capped(undefined, undefined, '12345') } })).toThrow(/retrieval_instructions: 2 estimated tokens/);
    expect(() => service.render({ native_settings: { features: { guardianv3: capped(undefined, '12345') } },
      features: { guardianv3: { max_instruction_tokens: 2 } } })).not.toThrow();
  });
});

describe('Codex 0.172 permission profile credentials', () => {
  it.each([
    [{}, null], [{ x: 1 }, /^native_settings\.permissions\.audit\.credentials\.x: unknown credentials setting/],
    [{ allow: [] }, /^native_settings\.permissions\.audit\.credentials\.allow: unknown credentials setting/],
    ['x', /^native_settings\.permissions\.audit\.credentials: must be object/], [true, /^native_settings\.permissions\.audit\.credentials: must be object/],
    [[], /^native_settings\.permissions\.audit\.credentials: must be object/],
  ] as const)('credentials %j', (credentials, error) => {
    const check = () => normalizeCodexNativeSettings({ permissions: { audit: { credentials } } });
    if (error === null) expect(check).not.toThrow();
    else expect(check).toThrow(error);
  });

  it('keeps an invalid historical credentials table editable with a field error', async () => {
    const db = createDbFake(), service = new ClientConfigService(db as never);
    const stored = await service.store({ settings: { native_settings: { permissions: { audit: { credentials: {} } } } } });
    const row = db.tables.get(clientConfigDocuments)!.at(-1)!;
    const authored = { native_settings: { permissions: { audit: { credentials: { x: 1 } } } } };
    row.settings = authored;
    db.syncOwner();
    const fetched = await service.adminFetch();
    expect(fetched.settings).toEqual(authored);
    expect(fetched.revision).toBe(stored.revision);
    expect(fetched.content).toBe(stored.content);
    expect(fetched.validation_error?.param).toBe('native_settings.permissions.audit.credentials.x');
    expect(row.settings).toEqual(authored);
    // 0.172-0.179 refuse any key in the table, so the 0.180 gate answers first there.
    expect(() => render('0.172.0', authored)).toThrow(/0\.180\.0/);
    expect(() => render('0.180.0', authored)).toThrow(/credentials\.x: unknown credentials setting/);
  });
});

// Raw TOML keeps the native oracle independent of the central renderer (and lets it
// express documents the central validator refuses).
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([key, item]) => `${toml(key)} = ${toml(item)}`).join(', ')} }`;
  if (typeof value !== 'string') return JSON.stringify(value);
  return `"${[...value].map(char => {
    const code = char.codePointAt(0)!;
    if (char === '"' || char === '\\') return `\\${char}`;
    if (code < 0x20 || code >= 0x7f) return code > 0xffff ? `\\U${code.toString(16).padStart(8, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
    return char;
  }).join('')}"`;
}
const credentialCases: Array<[string, unknown, string | null]> = [
  ['an empty table', {}, null], ['a key', { x: 1 }, 'there are no fields'], ['a string', 'x', 'expected struct CredentialPermissionsToml'],
];
function withNativeHome(prefix: string, run: (bin: string, home: string, env: Record<string, string>) => void): void {
  const bin = process.env.CODEX_NATIVE_TEST_BIN!;
  const home = mkdtempSync(join(tmpdir(), prefix));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(home, 'home'), CODEX_HOME: home };
  mkdirSync(env.HOME);
  try {
    const version = spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout;
    // Everything here is a 0.172 key; an older binary rejects or ignores it.
    if (!/\b0\.(17[2-9]|1[89]\d)\./.test(version)) return;
    run(bin, home, env);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const load = (bin: string, env: Record<string, string>) => spawnSync(bin, ['features', 'list'], { env, encoding: 'utf8', timeout: 15000 });

describe.skipIf(!process.env.CODEX_NATIVE_TEST_BIN)('Codex 0.172 actual loader', () => {
  it('accepts and rejects exactly the central instruction-cap table', () => {
    withNativeHome('codex-172-cap-', (bin, home, env) => {
      for (const [name, guardian, error] of capCases) {
        writeFileSync(join(home, 'config.toml'), `[features]\nguardianv3 = ${toml(guardian)}\n`);
        const probe = load(bin, env);
        expect(probe.error).toBeUndefined();
        expect(probe.status, `${name}\n${probe.stderr}`).toBe(error === null ? 0 : 1);
        if (error !== null) expect(probe.stderr).toMatch(new RegExp(`features\\.guardianv3\\.${error.replace(': ', ' is ').replace(' .*exceeding', ', exceeding')}`));
        expect(existsSync(join(home, 'auth.json'))).toBe(false);
      }
    });
  });

  it('accepts only an empty credentials table', () => {
    withNativeHome('codex-172-credentials-', (bin, home, env) => {
      // 0.180 has credential settings and ignores an unknown key; the central rule stays strict.
      const ignoresKeys = !/\b0\.17\d\./.test(spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 15000 }).stdout);
      for (const [name, credentials, error] of credentialCases) {
        // The loader requires a default when [permissions] profiles exist.
        writeFileSync(join(home, 'config.toml'), `default_permissions = "audit"\n[permissions.audit]\ncredentials = ${toml(credentials)}\n`);
        const probe = load(bin, env);
        const refused = error !== null && !(ignoresKeys && name === 'a key');
        expect(probe.status, `${name}\n${probe.stderr}`).toBe(refused ? 1 : 0);
        if (refused) expect(probe.stderr).toContain(error);
        if (error === null) expect(normalizeCodexNativeSettings({ permissions: { audit: { credentials } } })).toBeDefined();
        if (error !== null) expect(() => normalizeCodexNativeSettings({ permissions: { audit: { credentials } } })).toThrow(/credentials(?:\.x: unknown credentials setting|: must be object)/);
      }
    });
  });

  it('loads rendered root/profile without auth or running helpers', () => {
    withNativeHome('codex-172-parser-', (bin, home, env) => {
      const native = { ...all172(), default_permissions: 'audit' };
      const result = new ClientConfigService({} as never).render({ native_settings: native, profiles: [{ name: 'audit', native_settings: native }] });
      expect(result.profiles).toHaveLength(1);
      for (const content of [result.content, ...result.profiles!.map(profile => profile.content)]) {
        writeFileSync(join(home, 'config.toml'), content);
        const probe = load(bin, env);
        expect(probe.error).toBeUndefined();
        expect(probe.status, probe.stderr).toBe(0);
        expect(probe.stderr).not.toMatch(/failed to load|Error loading/);
        for (const key of flags172) expect(probe.stdout).toMatch(new RegExp(`^${key}\\s.*(true|false)\\s*$`, 'm'));
        expect(existsSync(join(home, 'auth.json'))).toBe(false);
      }
    });
  });
});
