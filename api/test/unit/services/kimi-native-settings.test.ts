import { describe, expect, it } from 'vitest';
import { normalizeKimiNativeSettings, migrateStoredKimiNativeSettings, kimiNativeOwnedPaths, kimiNativeMinimum } from '../../../src/services/kimi-native-settings.js';
import { ClientConfigService, renderTomlForHost } from '../../../src/services/client-config.js';

const service = new ClientConfigService({} as never);
const invalid = [
  { default_plan_mode: 'yes' }, { default_permission_mode: false }, { telemetry: 'false' }, { extra_skill_dirs: [1] },
  { loop_control: { max_attempts_per_step: -1 } }, { loop_control: { max_steps_per_turn: 1.5 } }, { loop_control: { max_attempts_per_step: 9007199254740992 } },
  { loop_control: { max_ralph_iterations: -2 } }, { loop_control: { compaction_trigger_ratio: 0.49 } },
  { loop_control: { compaction_trigger_ratio: 1 } }, { loop_control: { compaction_max_attempts: 0 } },
  { thinking: { enabled: 'yes' } }, { thinking: { enabled: true, typo: false } }, { thinking: { forced_effort: 'high' } },
  { hooks: [{ event: 'NotReal', command: 'echo ok' }] }, { hooks: [{ event: 'Stop', command: '' }] },
  { hooks: [{ event: 'Stop', command: 'echo ok', timeout: 0 }] }, { hooks: [{ event: 'Stop', command: 'echo ok', timeout: 601 }] },
  { hooks: [{ event: 'Stop', command: 'echo ok', cwd: '/tmp' }] },
  { secondary_model: { force: true } }, { secondary_model: { max_output_size: 100 } },
  { loop_control: { max_retries_per_step: 10 } }, { loop_control: { max_steps_per_run: 10 } },
  { task: { max_running_tasks: 2 } }, { background: { max_running_tasks: 2 } }, { task: { print_max_turns: 0 } },
  { providers: { test: { custom_headers: { 'X-Header': false } } } }, { providers: { test: { model_source: 'bogus' } } },
  { providers: { test: { source: { malformed: null } } } }, { providers: { test: { source: { malformed: [null] } } } },
  { models: { 'a.b': { max_context_size: 0 } } }, { models: { 'a.b': { overrides: { provider: 'test' } } } },
  { mcp: { startup_timeout_ms: 2147483648 } }, { subagent: { timeout_ms: -1 } },
  { permission: { rules: [{ decision: 'maybe', pattern: 'Read' }] } },
  { permission: { rules: [{ decision: 'allow', pattern: 'Bash(' }] } },
  { permission: { rules: [{ decision: 'allow', pattern: 'Read', scope: 'session-runtime' }] } },
  { services: { unknown: { base_url: 'https://example.com' } } }, { cron: { disabled: true } },
  { hosts: { box: { host: 'example', enabled: true } } }, { hosts: {} },
  { token_counting: { strategy: 'bogus' } }, { model_catalog: { refresh_interval_ms: -1 } },
  { environments: { default: 'missing' } }, { environments: { local: { type: 'ssh', host: 'test' } } },
  { secondary_model: { default_model: 'missing', models: { primary: '' } } }, { secondary_model: { follow_main: 'yes' } },
  { secondary_model: { providers: [''] } }, { secondary_model: { providers: 'managed:kimi-code' } }, { secondary_model: { rule: ['x'] } },
  { secondary_model: { models: { primary: { effort: 1 } } } }, { secondary_model: { models: { primary: { hint: 'x' } } } },
  { secondary_model: { models: { inherit: '' } } }, { secondary_model: { default_model: 'inherit', follow_main: true } },
  { skills: { config: [{ enabled: false }] } }, { skills: { config: [{ name: 'a', path: '/a/SKILL.md', enabled: false }] } },
  { skills: { config: [{ name: 'a' }] } }, { skills: { config: [{ name: '', enabled: false }] } }, { skills: { config: [{ name: 'a', enabled: false, reason: 'x' }] } },
  { skills: { disabled: ['a'] } },
  { mcp: { max_stdio_message_bytes: 0 } }, { mcp: { max_stdio_message_bytes: 536870889 } }, { mcp: { max_stdio_message_bytes: 1.5 } },
  { cloud_instructions: 'no' }, { auto_review: true }, { auto_review: { model: '' } }, { auto_review: { effort: '' } }, { auto_review: { enabled: true } },
  { auto_review: { timeout_ms: 999 } }, { auto_review: { timeout_ms: 120001 } }, { auto_review: { timeout_ms: 1000.5 } },
  { model_overrides: { temperature: '0.5' } }, { model_overrides: { top_p: false } }, { model_overrides: { thinking_keep: true } },
  { model_overrides: { max_completion_tokens: 1.5 } }, { model_overrides: { stream: 'no' } }, { model_overrides: { seed: 1 } }, { modelOverrides: { stream: false } },
  { nativeTypo: true },
  { experimental: { cli: true } }, { experimental: { desktop: false } }, { experimental: { cli: { beta: 'yes' } } },
  { experimental: { tower: { nested: true } } }, { experimental: { tower: 'yes' } },
  { mcp: { startup_wait_ms: -1 } }, { mcp: { startup_wait_ms: 2147483648 } }, { mcp: { startup_wait_ms: 1.5 } },
  { providers: { test: { display_name: 1 } } },
];

describe('Kimi native settings schema and retirements', () => {
  it.each(invalid)('rejects invalid or ignored authored fields: %j', input => {
    expect(() => normalizeKimiNativeSettings(input)).toThrow();
    expect(() => service.render({ native_settings: input }, 'kimi')).toThrow();
  });
  it('preserves real user defaults, exact map names, boundaries and absence without coercion', () => {
    const input = {
      default_provider: 'my.provider', default_plan_mode: false, extra_skill_dirs: ['/tmp/custom'],
      model_catalog: { refresh_on_start: false, refresh_interval_ms: 0 },
      loop_control: { max_attempts_per_step: 0, max_steps_per_turn: 0, max_ralph_iterations: -1, compaction_trigger_ratio: 0.99, compaction_max_attempts: 1 },
      secondary_model: { default_model: 'my.model', models: { 'my.model': '' }, default_effort: 'high' },
      providers: { 'my.provider': { type: 'openai', api_key_env: 'TEST_API_KEY', custom_headers: { 'X.Literal-Header': 'yes' }, env: { 'LITERAL.ENV': 'value' } } },
      models: { 'my.model': { provider: 'my.provider', model: 'my-model', max_context_size: 1000, overrides: { max_output_size: 5 } } },
      hooks: [{ event: 'Stop', command: 'false', timeout: 600 }],
      permission: { rules: [{ decision: 'allow', pattern: 'Bash(echo *)' }] },
      mcp: { startup_timeout_ms: 2147483647 }, background: { bash_task_timeout_s: 0 },
      environments: { box: { type: 'ssh', host: 'example', defaultCwd: '/tmp', remoteBin: '/bin/kimi' }, default: 'box' },
    };
    expect(normalizeKimiNativeSettings(input)).toEqual(input);
    expect(normalizeKimiNativeSettings({})).toEqual({});
    expect(kimiNativeOwnedPaths(input)).toContain('json:["providers","my.provider","custom_headers","X.Literal-Header"]');
    const rendered = service.render({ native_settings: input }, 'kimi');
    expect(rendered.content).toContain('[models."my.model".overrides]');
    expect(rendered.content).toContain('refresh_on_start = false');
    expect(rendered.content).toContain('remoteBin = "/bin/kimi"');
    expect(input.permission.rules[0]).not.toHaveProperty('scope');
  });
  it('accepts the Kimi 2.9 experimental flag tables beside flat flags, startup_wait_ms and provider display_name', () => {
    const input = {
      experimental: { tower: true, notify_user: false, cli: { beta: true, 'literal.flag': false }, desktop: {} },
      mcp: { startup_wait_ms: 0, startup_timeout_ms: 1 },
      providers: { 'my.provider': { type: 'openai', display_name: 'My provider' } },
    };
    expect(normalizeKimiNativeSettings(input)).toEqual(input);
    expect(normalizeKimiNativeSettings({ mcp: { startup_wait_ms: 2147483647 } })).toEqual({ mcp: { startup_wait_ms: 2147483647 } });
    const rendered = service.render({ native_settings: input }, 'kimi').content;
    expect(rendered).toContain('[experimental.cli]');
    expect(rendered).toContain('"literal.flag" = false');
    expect(rendered).toContain('startup_wait_ms = 0');
    expect(rendered).toContain('display_name = "My provider"');
    expect(() => normalizeKimiNativeSettings({ experimental: { cli: true } })).toThrow(/experimental\.cli: reserved for the Kimi 2\.9 \[experimental\.cli\] flag table/);
    expect(() => normalizeKimiNativeSettings({ experimental: { tower: { on: true } } })).toThrow(/experimental\.tower: Expected boolean/);
  });
  it('refuses [hosts] with a specific reason while other unknown keys keep the generic one', () => {
    expect(() => normalizeKimiNativeSettings({ hosts: { box: { host: 'example' } } })).toThrow(/native_settings\.hosts: SSH hosts are consumed only by the Kimi web\/desktop server bridge/);
    expect(() => normalizeKimiNativeSettings({ nativeTypo: true })).toThrow(/native_settings\.nativeTypo: unsupported user setting/);
    expect(() => normalizeKimiNativeSettings({ services: { unknown: {} } })).toThrow(/unsupported user setting/);
    // A provider or model that merely uses the name "hosts" stays a literal map key.
    expect(() => normalizeKimiNativeSettings({ providers: { hosts: { type: 'openai' } }, models: { hosts: { model: 'm' } } })).not.toThrow();
  });
  it('heals exact stored legacy paths without overwriting explicit successors or unrelated data', () => {
    const input = { loop_control: { max_retries_per_step: 4, max_attempts_per_step: 8, max_steps_per_run: 0, reserved_context_size: 100 },
      secondary_model: { force: false, capabilities: ['thinking'], default_model: 'my.model', default_effort: 'high' },
      task: { max_running_tasks: 2, bash_task_timeout_s: 10 },
      models: { 'secondary_model.force': { model: 'literal', max_context_size: 123 } },
    };
    const expected = { loop_control: { max_attempts_per_step: 8, max_steps_per_turn: 0, reserved_context_size: 100 },
      secondary_model: { default_model: 'my.model', default_effort: 'high' }, task: { bash_task_timeout_s: 10 }, models: input.models };
    expect(migrateStoredKimiNativeSettings(input)).toEqual(expected);
    expect(migrateStoredKimiNativeSettings(expected)).toEqual(expected);
    expect(input.secondary_model.force).toBe(false);
    const rendered = renderTomlForHost({ settings: { native_settings: input }, engine: 'kimi', host: null, baseUrl: null, apiKey: null });
    expect(rendered.content).not.toContain('max_retries_per_step');
    expect(rendered.content).toContain('[models."secondary_model.force"]');
    expect(rendered.settings.native_settings).toEqual(expected);
  });
  it('moves retired K3 aliases of the subagent pool to K3.1 Pro and merges into an existing entry', () => {
    const heal = (secondary_model: unknown) => (migrateStoredKimiNativeSettings({ secondary_model }) as { secondary_model: unknown }).secondary_model;
    const pool = { default_model: 'kimi-code/k3-256k', models: { 'kimi-code/k3-256k': 'Long context', custom: 'kimi-code/k3' } };
    const healed = { default_model: 'kimi-code/k3.1-pro', models: { 'kimi-code/k3.1-pro': 'Long context', custom: 'kimi-code/k3' } };
    expect(heal(pool)).toEqual(healed);
    expect(heal(healed)).toEqual(healed);
    expect(pool.default_model).toBe('kimi-code/k3-256k');
    // The entry already written for the successor keeps its own hint, whatever the order.
    for (const models of [{ 'kimi-code/k3': 'Old', 'kimi-code/k3.1-pro': 'New' }, { 'kimi-code/k3.1-pro': 'New', 'kimi-code/k3': 'Old', 'kimi-code/k3-256k': 'Older' }])
      expect(heal({ default_model: 'kimi-code/k3', models })).toEqual({ default_model: 'kimi-code/k3.1-pro', models: { 'kimi-code/k3.1-pro': 'New' } });
    expect(heal({ default_model: 'kimi-code/k3' })).toEqual({ default_model: 'kimi-code/k3.1-pro' });
    expect(heal({ model: 'kimi-code/k3' })).toEqual({ model: 'kimi-code/k3.1-pro' });
    // An alias that only looks similar belongs to the operator.
    expect(heal({ default_model: 'k3', models: { k3: '' } })).toEqual({ default_model: 'k3', models: { k3: '' } });
    const rendered = renderTomlForHost({ settings: { native_settings: { secondary_model: pool } }, engine: 'kimi', host: null, baseUrl: null, apiKey: null });
    expect(rendered.content).toContain('default_model = "kimi-code/k3.1-pro"');
    expect(rendered.content).toContain('"kimi-code/k3.1-pro" = "Long context"');
    expect(rendered.content).not.toContain('k3-256k');
  });
  it('retains invalid stored values and unknown siblings as actionable errors', () => {
    for (const input of [{ loop_control: { max_retries_per_step: 'bad' } }, { loop_control: { max_steps_per_run: -1 } }, { thinking: { unknown: true } }]) {
      expect(migrateStoredKimiNativeSettings(input)).toEqual(input);
      expect(() => renderTomlForHost({ settings: { native_settings: input }, engine: 'kimi', host: null, baseUrl: null, apiKey: null })).toThrow();
    }
  });
});

describe('Kimi 2.10 removed global search settings', () => {
  const removed = { global_search: true, search: false, search_sync_session_cap: 100, search_sync_debounce_ms: 500 };
  it.each(Object.entries(removed))('refuses database.%s for new input with the reason', (key, value) => {
    const input = { database: { [key]: value } };
    expect(() => normalizeKimiNativeSettings(input)).toThrow(new RegExp(`database\\.${key}: removed in Kimi 2\\.10.*ignored with a warning`));
    expect(() => service.render({ native_settings: input }, 'kimi')).toThrow(/removed in Kimi 2\.10/);
  });
  it('still accepts database.base', () => {
    expect(normalizeKimiNativeSettings({ database: { base: true } })).toEqual({ database: { base: true } });
  });
  it('drops stored values on read and never renders them', () => {
    const input = { database: { base: true, ...removed } };
    expect(migrateStoredKimiNativeSettings(input)).toEqual({ database: { base: true } });
    expect(migrateStoredKimiNativeSettings({ database: removed, telemetry: false })).toEqual({ telemetry: false });
    expect(input.database).toMatchObject(removed);
    const rendered = renderTomlForHost({ settings: { native_settings: input }, engine: 'kimi', host: null, baseUrl: null, apiKey: null });
    expect(rendered.settings.native_settings).toEqual({ database: { base: true } });
    for (const key of Object.keys(removed)) expect(rendered.content).not.toContain(key);
    expect(rendered.content).toContain('[database]');
    expect(rendered.content).toContain('base = true');
    const only = renderTomlForHost({ settings: { native_settings: { database: removed } }, engine: 'kimi', host: null, baseUrl: null, apiKey: null });
    expect(only.content).not.toContain('database');
  });
});

describe('Kimi native conditional capabilities', () => {
  const render = (version: string | null, native: unknown) => renderTomlForHost({ settings: { native_settings: native }, engine: 'kimi',
    host: { kimiClientVersion: version } as never, baseUrl: null, apiKey: null });
  it.each([{ providers: { example: { search_url: '' } } }, { providers: { example: { feedback_url: '' } } },
    { secondary_model: { default_model: 'primary', models: { primary: '' } } },
  ])('requires source-audited 2.6.2 for new semantics, including empty strings: %j', input => {
    expect(() => render('2.5.3', input)).toThrow(/2\.6\.2.*ckx update/);
    expect(() => render(null, input)).toThrow(/2\.6\.2.*unreported/);
    expect(() => render('not-a-version', input)).toThrow(/unreported/);
    expect(() => render('Kimi Code 2.6.2', input)).not.toThrow();
    expect(() => render('2.6.2', input)).not.toThrow();
    expect(() => render('2.6.3', input)).not.toThrow();
  });
  it('keeps 2.5.3 supported and treats map keys literally', () => {
    for (const input of [{ model_catalog: { refresh_on_start: false } }, { default_provider: 'search_url' },
      { providers: { 'feedback_url': { type: 'openai' } } }, { models: { primary: { model: 'literal' } } },
    ]) expect(() => render('2.5.3', input)).not.toThrow();
    expect(() => render('2.5.2', { watch: { enabled: false } })).toThrow(/2\.5\.3/);
  });
  it.each([{ providers: { aws: { type: 'bedrock' } } }, { providers: { example: { type: 'openai' }, aws: { type: 'bedrock', env: { AWS_REGION: 'eu-central-1' } } } },
    { providers: { aws: { type: 'bedrock', search_url: '' } } },
  ])('requires 2.7.0 for the Bedrock provider type, even alongside 2.6.2 features: %j', input => {
    expect(kimiNativeMinimum(input)).toBe('2.7.0');
    expect(() => render('2.6.2', input)).toThrow(/2\.7\.0.*ckx update/);
    expect(() => render('2.5.3', input)).toThrow(/2\.7\.0.*ckx update/);
    expect(() => render(null, input)).toThrow(/2\.7\.0.*unreported/);
    expect(() => render('not-a-version', input)).toThrow(/unreported/);
    expect(() => render('Kimi Code 2.6.3', input)).toThrow(/2\.7\.0/);
    expect(() => render('Kimi Code 2.7.0', input)).not.toThrow();
    expect(() => render('2.7.2', input)).not.toThrow();
  });
  it.each([{ experimental: { cli: { beta: true } } }, { experimental: { tower: true, desktop: {} } },
    { experimental: { desktop: { tower: false } }, providers: { aws: { type: 'bedrock' } } },
  ])('requires 2.9.0 for experimental flag tables, which older CLIs reject: %j', input => {
    expect(kimiNativeMinimum(input)).toBe('2.9.0');
    expect(() => render('2.8.1', input)).toThrow(/2\.9\.0.*ckx update/);
    expect(() => render('2.5.3', input)).toThrow(/2\.9\.0/);
    expect(() => render(null, input)).toThrow(/2\.9\.0.*unreported/);
    expect(() => render('Kimi Code 2.9.0', input)).not.toThrow();
    expect(() => render('2.9.1', input)).not.toThrow();
  });
  it('does not gate flat experimental flags, startup_wait_ms or provider display_name, which older CLIs ignore', () => {
    for (const input of [{ experimental: { tower: true } }, { mcp: { startup_wait_ms: 30000 } },
      { providers: { example: { type: 'openai', display_name: 'Example' } } }, { experimental: {} },
    ]) {
      expect(kimiNativeMinimum(input)).toBe('2.5.3');
      expect(() => render('2.5.3', input)).not.toThrow();
    }
  });
  it('does not gate empty, differently typed or literally named providers on 2.7.0', () => {
    for (const input of [{ providers: { bedrock: { type: 'openai' } } }, { providers: { example: { type: '' } } },
      { providers: { example: {} } }, { providers: { example: { type: 'Bedrock' } } }, { models: { bedrock: { model: 'literal' } } },
      { default_provider: 'bedrock' }, {}, { secondary_model: { default_model: 'primary', models: { primary: 'bedrock' } } },
    ]) expect(kimiNativeMinimum(input)).not.toBe('2.7.0');
    expect(kimiNativeMinimum({ providers: { example: { type: 'openai' } } })).toBe('2.5.3');
    expect(kimiNativeMinimum({ providers: { example: { search_url: '' } } })).toBe('2.6.2');
    expect(kimiNativeMinimum(undefined)).toBe('2.5.3');
    expect(() => render('2.5.3', { providers: { bedrock: { type: 'openai' } } })).not.toThrow();
  });
});

describe('Kimi 2.11 subagent pool', () => {
  const render = (version: string | null, native: unknown) => renderTomlForHost({ settings: { native_settings: native }, engine: 'kimi',
    host: { kimiClientVersion: version } as never, baseUrl: null, apiKey: null });
  const pool = { follow_main: true, providers: ['managed:kimi-code'], rule: 'Prefer the light model for searches.',
    models: { 'kimi-code/k3.1-pro': { description: 'Hard problems', effort: 'max' }, 'kimi-code/kimi-for-coding': 'Everyday work', bare: {} } };
  it('round-trips follow_main, providers, rule and per-entry description and effort', () => {
    const native = { secondary_model: pool };
    expect(normalizeKimiNativeSettings(native)).toEqual(native);
    expect(migrateStoredKimiNativeSettings(native)).toEqual(native);
    const rendered = render('2.11.0', native);
    expect(rendered.settings.native_settings).toEqual(native);
    for (const line of ['follow_main = true', 'providers = ["managed:kimi-code"]', 'rule = "Prefer the light model for searches."',
      '[secondary_model.models."kimi-code/k3.1-pro"]', 'description = "Hard problems"', 'effort = "max"', '"kimi-code/kimi-for-coding" = "Everyday work"',
    ]) expect(rendered.content).toContain(line);
    expect(kimiNativeOwnedPaths(native)).toContain('json:["secondary_model","models","kimi-code/k3.1-pro","effort"]');
  });
  it.each([
    { follow_main: false }, { providers: [] }, { rule: '' }, { models: {} }, { models: { primary: '' } },
    { default_model: 'primary', models: { primary: { effort: 'high' } } }, { default_model: 'primary', models: { primary: '', other: {} } },
    { default_model: 'primary', follow_main: true }, { model: 'primary', models: { primary: '' } }, pool,
  ])('requires 2.11.0 for %j', secondary_model => {
    const native = { secondary_model };
    expect(kimiNativeMinimum(native)).toBe('2.11.0');
    for (const version of ['2.10.2', '2.10.0', '2.5.3']) expect(() => render(version, native)).toThrow(/2\.11\.0.*ckx update/);
    expect(() => render(null, native)).toThrow(/2\.11\.0.*unreported/);
    for (const version of ['2.11.0', 'Kimi Code 2.11.0', '2.12.0']) expect(() => render(version, native)).not.toThrow();
  });
  it('renders the older pool unchanged for 2.10 and 2.11 hosts, including keys 2.11 ignores', () => {
    const native = { secondary_model: { default_model: 'fast', default_effort: 'high', models: { fast: 'Quick', deep: 'Thorough' } } };
    expect(kimiNativeMinimum(native)).toBe('2.5.3');
    const older = render('2.10.0', native);
    expect(render('2.11.0', native).content).toBe(older.content);
    expect(older.settings.native_settings).toEqual(native);
    expect(older.content).toContain('[secondary_model]\ndefault_model = "fast"\ndefault_effort = "high"\n\n[secondary_model.models]\nfast = "Quick"\ndeep = "Thorough"');
    expect(kimiNativeMinimum({ secondary_model: { default_model: 'fast' } })).toBe('2.5.3');
    expect(kimiNativeMinimum({ secondary_model: { default_model: 'primary', models: { primary: '' } } })).toBe('2.6.2');
  });
  it('names the accepted shapes and the reserved alias', () => {
    expect(() => normalizeKimiNativeSettings({ secondary_model: { models: { a: 1 } } })).toThrow(/secondary_model\.models\.a: Expected a hint text or \{ description, effort \}/);
    expect(() => normalizeKimiNativeSettings({ secondary_model: { models: { inherit: '' } } })).toThrow(/secondary_model\.models\.inherit: .*follow_main/);
    // Kimi 2.10 and older have no reserved alias, so a stored older pool keeps working there.
    expect(() => render('2.10.0', { secondary_model: { default_model: 'inherit', models: { inherit: '' } } })).not.toThrow();
  });
  it('heals a retired alias that carries an effort', () => {
    const entry = { description: 'Hard problems', effort: 'max' };
    expect(migrateStoredKimiNativeSettings({ secondary_model: { models: { 'kimi-code/k3': entry } } })).toEqual({ secondary_model: { models: { 'kimi-code/k3.1-pro': entry } } });
  });
});

describe('Kimi 2.10.1 and 2.11 settings', () => {
  const native = {
    skills: { config: [{ name: 'plugin:review', enabled: false }, { path: '/opt/skills/deploy/SKILL.md', enabled: true }] },
    mcp: { max_stdio_message_bytes: 536870888 }, cloud_instructions: false,
    model_overrides: { temperature: 0, top_p: 0.95, thinking_keep: 'all', max_completion_tokens: 0, stream: false },
    auto_review: { model: 'kimi-code/kimi-for-coding', effort: 'high', timeout_ms: 1000 },
  };
  const render = (version: string | null, value: unknown) => renderTomlForHost({ settings: { native_settings: value }, engine: 'kimi',
    host: { kimiClientVersion: version } as never, baseUrl: null, apiKey: null });
  it('round-trips the settings and needs no gate, since older clients ignore them', () => {
    expect(normalizeKimiNativeSettings(native)).toEqual(native);
    expect(migrateStoredKimiNativeSettings(native)).toEqual(native);
    expect(kimiNativeMinimum(native)).toBe('2.5.3');
    for (const version of ['2.5.3', '2.10.0', '2.11.0', null]) {
      const { content, settings } = render(version, native);
      expect(settings.native_settings).toEqual(native);
      for (const line of ['[skills]', 'max_stdio_message_bytes = 536870888', 'cloud_instructions = false', '[model_overrides]', 'max_completion_tokens = 0',
        'stream = false', '[auto_review]', 'timeout_ms = 1000']) expect(content).toContain(line);
    }
    for (const bound of [{ mcp: { max_stdio_message_bytes: 1 } }, { auto_review: { timeout_ms: 120000 } }, { model_overrides: { max_completion_tokens: -1 } }])
      expect(normalizeKimiNativeSettings(bound)).toEqual(bound);
  });
  it('never turns cloud instructions or the approval review on or off by itself', () => {
    expect(render('2.11.0', {}).content).not.toMatch(/cloud_instructions|auto_review/);
    expect(render('2.11.0', { auto_review: { timeout_ms: 30000 } }).content).not.toContain('experimental');
    expect(render('2.11.0', { experimental: { cli: { auto_review: true } } }).content).toContain('[experimental.cli]\nauto_review = true');
  });
  it.each([
    [{ provider_registries: { corp: { url: 'https://example.com/api.json' } } }, /native_settings\.provider_registries: .*kimi provider add/],
    [{ providers: { corp: { type: 'openai', registry: 'corp' } } }, /native_settings\.providers\.corp\.registry: .*kimi provider add/],
    [{ update_channel: 'stable' }, /native_settings\.update_channel: .*ckx update/],
    [{ experimental: { wait_for: true } }, /native_settings\.experimental\.wait_for: removed in Kimi 2\.11/],
    [{ experimental: { cli: { wait_for: false } } }, /native_settings\.experimental\.cli\.wait_for: removed in Kimi 2\.11/],
    [{ experimental: { desktop: { wait_for: true } } }, /native_settings\.experimental\.desktop\.wait_for: removed in Kimi 2\.11/],
  ])('refuses %j with the reason', (input, reason) => {
    expect(() => normalizeKimiNativeSettings(input)).toThrow(reason);
  });
  it('drops a stored wait_for flag on read and keeps every other flag', () => {
    expect(migrateStoredKimiNativeSettings({ experimental: { wait_for: true, tower: true, cli: { wait_for: true, beta: true }, desktop: { wait_for: false } } }))
      .toEqual({ experimental: { tower: true, cli: { beta: true } } });
    expect(migrateStoredKimiNativeSettings({ telemetry: false, experimental: { cli: { wait_for: true } } })).toEqual({ telemetry: false });
    for (const untouched of [{ experimental: {} }, { experimental: { cli: {}, tower: true } }, { experimental: 'invalid' }])
      expect(migrateStoredKimiNativeSettings(untouched)).toEqual(untouched);
    expect(render('2.10.0', { experimental: { cli: { wait_for: true } } }).content).not.toContain('experimental');
  });
});
