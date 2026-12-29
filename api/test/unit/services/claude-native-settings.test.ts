import { describe, expect, it, onTestFinished } from 'vitest';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';
import {
  ClientConfigService,
  clampClaudePermissionModeForUser,
  renderClaudeSettingsPartial,
  renderClaudeSettingsPartialForHost,
} from '../../../src/services/client-config.js';
import { normalizeClaudeNativeSettings } from '../../../src/services/claude-native-settings.js';
import { memoryOwner, persisted } from '../../helpers/memory-owner.js';
import { clientConfigDocuments } from '../../../src/db/schema.js';

const normalize = (native: Record<string, unknown>, structured: Record<string, unknown> = {}) =>
  normalizeSettings({ native_settings: native, ...structured }, { applyCodexDefaults: false, engine: 'claude' });

describe('Claude native user settings', () => {
  // Feedback 6973891d: switching Claude's file memory off also stops loading the notes that exist, so
  // it stays the operator's choice (Engines -> Claude -> Native settings); the fleet sends no default.
  it('leaves autoMemoryEnabled to the user until the operator sets it for the fleet', () => {
    const forHost = (native: Record<string, unknown>) => renderClaudeSettingsPartialForHost({
      host: { claudeClientVersion: '2.1.358', claudeWrapperVersion: '1.1.26' } as never,
      settings: normalize(native), baseUrl: null, apiKey: null,
    });
    const unset = forHost({});
    expect(unset.partial).not.toHaveProperty('autoMemoryEnabled');
    expect(unset.owned_paths).not.toContain('autoMemoryEnabled');
    const off = forHost({ autoMemoryEnabled: false });
    expect(off.partial).toMatchObject({ autoMemoryEnabled: false });
    expect(off.owned_paths).toContain('autoMemoryEnabled');
  });

  it.each([false, true])('preserves denyInsteadOfPrompting=%s without owning permission siblings', denyInsteadOfPrompting => {
    const native = {
      permissions: { denyInsteadOfPrompting, blockReadsOutsideWorkingDirectories: true },
      env: { 'permissions.denyInsteadOfPrompting': 'opaque' },
    };
    const settings = normalize(native);
    expect(settings.native_settings).toEqual(native);
    expect(JSON.parse(new ClientConfigService({} as never).render(settings, 'claude').content)).toMatchObject(native);
    const rendered = renderClaudeSettingsPartialForHost({
      host: { claudeClientVersion: '2.1.319', claudeWrapperVersion: '0.9.66' } as never,
      settings, baseUrl: null, apiKey: null,
    });
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('permissions.denyInsteadOfPrompting');
    expect(rendered.owned_paths).not.toContain('permissions');
    expect(rendered.owned_paths).toContain('json:["env","permissions.denyInsteadOfPrompting"]');
    const removed = renderClaudeSettingsPartial(normalize({ permissions: { blockReadsOutsideWorkingDirectories: true } }));
    expect(removed.partial.permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true });
    expect(removed.partial.permissions).not.toHaveProperty('denyInsteadOfPrompting');
    expect(removed.owned_paths).not.toContain('permissions.denyInsteadOfPrompting');
  });

  it.each(['false', 0, null, {}, []])('rejects non-boolean denyInsteadOfPrompting=%j', denyInsteadOfPrompting => {
    expect(() => normalize({ permissions: { denyInsteadOfPrompting } }))
      .toThrow('native_settings.permissions.denyInsteadOfPrompting');
  });

  it.each([false, true])('preserves blockWritesOutsideWorkingDirectories=%s with exact leaf ownership', blockWritesOutsideWorkingDirectories => {
    const native = {
      permissions: { blockWritesOutsideWorkingDirectories, blockReadsOutsideWorkingDirectories: true },
      env: { 'permissions.blockWritesOutsideWorkingDirectories': 'opaque' },
    };
    const settings = normalize(native);
    expect(settings.native_settings).toEqual(native);
    expect(JSON.parse(new ClientConfigService({} as never).render(settings, 'claude').content)).toMatchObject(native);
    const rendered = renderClaudeSettingsPartialForHost({
      host: { claudeClientVersion: '2.1.314', claudeWrapperVersion: '0.9.66' } as never,
      settings, baseUrl: null, apiKey: null,
    });
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('permissions.blockWritesOutsideWorkingDirectories');
    expect(rendered.owned_paths).not.toContain('permissions');
    expect(rendered.owned_paths).toContain('json:["env","permissions.blockWritesOutsideWorkingDirectories"]');
    const removed = renderClaudeSettingsPartial(normalize({ permissions: { blockReadsOutsideWorkingDirectories: true } }));
    expect(removed.partial.permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true });
    expect(removed.partial.permissions).not.toHaveProperty('blockWritesOutsideWorkingDirectories');
    expect(removed.owned_paths).not.toContain('permissions.blockWritesOutsideWorkingDirectories');
  });

  it.each(['false', 0, null, {}, []])('rejects non-boolean blockWritesOutsideWorkingDirectories=%j', blockWritesOutsideWorkingDirectories => {
    expect(() => normalize({ permissions: { blockWritesOutsideWorkingDirectories } }))
      .toThrow('native_settings.permissions.blockWritesOutsideWorkingDirectories');
  });

  it.each([false, true])('preserves allowNestedUserNamespaces=%s without claiming sibling settings', allowNestedUserNamespaces => {
    const native = { sandbox: { allowNestedUserNamespaces, enabled: true }, env: { 'sandbox.allowNestedUserNamespaces': 'opaque' } };
    const settings = normalize(native);
    expect(settings.native_settings).toEqual(native);
    expect(JSON.parse(new ClientConfigService({} as never).render(settings, 'claude').content)).toMatchObject(native);
    const rendered = renderClaudeSettingsPartialForHost({
      host: { claudeClientVersion: '2.1.305', claudeWrapperVersion: '0.9.66' } as never,
      settings, baseUrl: null, apiKey: null,
    });
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('sandbox.allowNestedUserNamespaces');
    expect(rendered.owned_paths).not.toContain('sandbox');
    expect(rendered.owned_paths).toContain('json:["env","sandbox.allowNestedUserNamespaces"]');
    const removed = renderClaudeSettingsPartial(normalize({ sandbox: { enabled: true } }));
    expect(removed.partial.sandbox).toEqual({ enabled: true });
    expect(removed.owned_paths).toContain('sandbox.enabled');
    expect(removed.owned_paths).not.toContain('sandbox.allowNestedUserNamespaces');
  });

  it.each(['false', 0, null, {}, []])('rejects non-boolean allowNestedUserNamespaces=%j', allowNestedUserNamespaces => {
    expect(() => normalize({ sandbox: { allowNestedUserNamespaces } })).toThrow('native_settings.sandbox.allowNestedUserNamespaces');
  });

  it('directs Desktop-only SSH host commands to their actual consumer', () => {
    expect(() => normalize({ sshHostCommands: [{ id: 'devbox', name: 'Dev box', command: 'acme-dev create' }] }))
      .toThrow('Only Claude Desktop 3.6556.0 or newer reads this setting');
  });

  it.each([false, true])('preserves explicit idleCompaction=%s through preview and host rendering', idleCompaction => {
    const native = { idleCompaction };
    const settings = normalize(native);
    expect(settings.native_settings).toEqual(native);
    expect(JSON.parse(new ClientConfigService({} as never).render(settings, 'claude').content))
      .toMatchObject(native);
    const rendered = renderClaudeSettingsPartialForHost({
      host: { claudeClientVersion: '2.1.296', claudeWrapperVersion: '0.9.66' } as never,
      settings, baseUrl: null, apiKey: null,
    });
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('idleCompaction');
    const removed = renderClaudeSettingsPartial(normalize({}));
    expect(removed.partial).not.toHaveProperty('idleCompaction');
    expect(removed.owned_paths).not.toContain('idleCompaction');
  });

  it.each(['false', 0, null, {}, []])('rejects non-boolean idleCompaction=%j', idleCompaction => {
    expect(() => normalize({ idleCompaction })).toThrow('native_settings.idleCompaction');
  });

  it.each([
    [{ voice: { enabld: true } }, 'voice.enabld'],
    [{ permissions: { additionalDirectory: ['/tmp'] } }, 'permissions.additionalDirectory'],
    [{ permissions: { blockWriteOutsideWorkingDirectories: true } }, 'permissions.blockWriteOutsideWorkingDirectories'],
    [{ sandbox: { filesystem: { denyReads: ['/tmp'] } } }, 'sandbox.filesystem.denyReads'],
    [{ sandbox: { credentials: { files: [{ path: '/tmp/key', mode: 'mask', injectHost: ['example.com'] }] } } }, 'sandbox.credentials.files.0.injectHost'],
    [{ sandbox: { credentials: { envVars: [{ name: 'KEY', mode: 'secret' }] } } }, 'sandbox.credentials.envVars.0.mode'],
    [{ sandbox: { credentials: { sigv4: { streaming: 'allow' } } } }, 'sandbox.credentials.sigv4.streaming'],
    [{ sandbox: { ripgrep: { command: 'rg', args: [false] } } }, 'sandbox.ripgrep.args.0'],
    [{ modelSettings: { 'vendor.model': { effortLevels: 'high' } } }, 'modelSettings["vendor.model"].effortLevels'],
    [{ modelPicker: { options: [{ model: 'sonnet', lable: 'Test' }] } }, 'modelPicker.options.0.lable'],
    [{ statusLine: { type: 'command', command: 'test', refreshIntervals: 10 } }, 'statusLine.refreshIntervals'],
    [{ fileSuggestion: { type: 'command', command: 'test', padding: 2 } }, 'fileSuggestion.padding'],
    [{ subagentStatusLine: { type: 'command', command: 'test', hideVimModeIndicator: true } }, 'subagentStatusLine'],
    [{ spinnerVerbs: { mode: 'merge', verbs: [] } }, 'spinnerVerbs.mode'],
    [{ spinnerTipsOverride: { tips: [{ id: 'tip', text: 'test', cooldownSession: 2 }] } }, 'spinnerTipsOverride.tips.0.cooldownSession'],
    [{ spellcheck: { checker: 'magic' } }, 'spellcheck.checker'],
    [{ pluginConfigs: { 'plugin@fleet.example': { option: {} } } }, 'pluginConfigs["plugin@fleet.example"].option'],
    [{ extraKnownMarketplaces: { 'fleet.example': { source: { source: 'github', repo: 'org/repo', brach: 'main' } } } }, 'extraKnownMarketplaces["fleet.example"].source.brach'],
    [{ extraKnownMarketplaces: { fleet: { source: { source: 'github', repo: 'org/repo', skipLfs: true } } } }, 'extraKnownMarketplaces.fleet.source.skipLfs'],
    [{ allowedMcpServers: [{ serverCommands: ['test'] }] }, 'allowedMcpServers.0.serverCommands'],
    [{ deniedMcpServers: [{ serverName: 'test', serverUrl: 'https://example.com' }] }, 'deniedMcpServers.0'],
    [{ sshConfigs: [{ id: 'test', name: 'Test', sshHost: 'host', sshPort: '22' }] }, 'sshConfigs.0.sshPort'],
    [{ footerLinksRegexes: [{ type: 'regexp', pattern: '.*', url: 'https://example.com' }] }, 'footerLinksRegexes.0.type'],
    [{ hooks: { PostToolUses: [] } }, 'hooks.PostToolUses'],
    [{ hooks: { PermissionRequest: [{ hooks: [{ type: 'agent', prompt: 'test' }] }] } }, 'hooks.PermissionRequest.0.hooks.0.type'],
    [{ hooks: { SessionStart: [{ hooks: [{ type: 'http', url: 'https://example.com' }] }] } }, 'hooks.SessionStart.0.hooks.0.type'],
    [{ hooks: { PreCompact: [{ hooks: [{ type: 'prompt', prompt: 'test' }] }] } }, 'hooks.PreCompact.0.hooks.0.type'],
    [{ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'test', if: 'Bash(*)' }] }] } }, 'hooks.Stop.0.hooks.0.if'],
    [{ hooks: { Stop: [{ hook: [] }] } }, 'hooks.Stop.0.hooks'],
    [{ hooks: { Stop: [{ hooks: [{ type: 'prompt', prompt: 'test', modle: 'sonnet' }] }] } }, 'hooks.Stop.0.hooks.0.modle'],
    [{ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'test', async: 'true' }] }] } }, 'hooks.PostToolUse.0.hooks.0.async'],
    [{ hooks: { PostToolUse: [{ hooks: [{ type: 'http', url: 'https://example.com', headers: { 'X.Test': false } }] }] } }, 'hooks.PostToolUse.0.hooks.0.headers["X.Test"]'],
    [{ hooks: { Stop: [{ hooks: [{ type: 'agent', prompt: 'test', command: 'inert' }] }] } }, 'hooks.Stop.0.hooks.0.command'],
    [{ hooks: { Stop: [{ hooks: [{ type: 'mcp_tool', server: 'name.with.dots', tool: 'test', onFailure: 'warn' }] }] } }, 'hooks.Stop.0.hooks.0.onFailure'],
  ])('rejects nested invalid authoring at the exact path: %j', (native, path) => {
    expect(() => normalizeClaudeNativeSettings(native)).toThrow(`native_settings.${path}`);
    expect(() => new ClientConfigService({} as never).render({ native_settings: native }, 'claude')).toThrow(`native_settings.${path}`);
  });

  it('retains arbitrary map keys and payloads through normalization, host render and exact ownership', () => {
    const native = {
      env: { 'custom.name': 'value' },
      modelSettings: { 'custom.model': { effortLevel: 'high', autoCompactWindow: 'auto' } },
      enabledPlugins: { 'review@fleet.example': true },
      skillOverrides: { 'review.code': 'name-only' },
      pluginConfigs: { 'review@fleet.example': { options: { 'custom.option': ['one'] }, mcpServers: { 'server.name': { 'custom.field': true } } } },
      sandbox: { ignoreViolations: { '/tmp/*.socket': ['network'] }, credentials: { files: [{ path: '/tmp/key', mode: 'mask', decode: 'jwt', maskClaims: ['api_key'] }], envVars: [{ name: 'TOKEN', mode: 'mask' }], sigv4: { streaming: 'deny' } } },
      extraKnownMarketplaces: { 'fleet.example': { source: { source: 'settings', name: 'fleet.example', plugins: [{ name: 'review', source: { source: 'archive', url: 'https://example.com/plugin.zip' } }] } } },
      hooks: { PostToolUse: [{ matcher: 'mcp__server.name__tool', hooks: [
        { type: 'command', command: 'test', args: ['--test'], async: true, shell: 'bash', onFailure: 'continue', timeout: 10 },
        { type: 'http', url: 'https://example.com', headers: { 'X.Name': 'value' }, allowedEnvVars: ['NAME'] },
        { type: 'mcp_tool', server: 'server.name', tool: 'tool.name', input: { arbitrary: { 'nested.name': [true, 1, null] } } },
        { type: 'prompt', prompt: 'test', model: 'sonnet', continueOnBlock: true },
        { type: 'agent', prompt: 'test', statusMessage: 'checking' },
      ] }] },
    };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    const rendered = renderClaudeSettingsPartialForHost({
      host: { claudeClientVersion: '2.1.301', claudeWrapperVersion: '0.9.88' } as never,
      settings: { native_settings: native }, baseUrl: null, apiKey: null,
    });
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('json:["pluginConfigs","review@fleet.example","mcpServers","server.name","custom.field"]');
    expect(rendered.owned_paths).toContain('json:["sandbox","ignoreViolations","/tmp/*.socket"]');
    expect(rendered.owned_paths).toContain('hooks.PostToolUse');
    const afterRemoval = renderClaudeSettingsPartial(normalize({ env: native.env }));
    expect(afterRemoval.owned_paths).toContain('json:["env","custom.name"]');
    expect(afterRemoval.owned_paths.some(path => path.includes('pluginConfigs'))).toBe(false);
  });

  it('preserves public autoMode rule lists, their defaults marker and exact ownership', () => {
    const publicExample = { autoMode: { soft_deny: ['$defaults', 'Never run terraform apply'] } };
    expect(normalizeClaudeNativeSettings(publicExample)).toEqual(publicExample);
    const native = { autoMode: {
      environment: ['$defaults', 'Trust repositories under /srv/team'],
      allow: ['$defaults', 'Allow read-only internal issue lookups'],
      soft_deny: ['$defaults', 'Never run terraform apply'],
      hard_deny: ['Never delete a production database'],
      classifyAllShell: true,
    }, permissions: { disableAutoMode: 'disable' } };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    expect(normalize(native).native_settings).toEqual(native);
    expect(JSON.parse(new ClientConfigService({} as never).render({ native_settings: native }, 'claude').content)).toMatchObject(native);
    const rendered = renderClaudeSettingsPartialForHost({
      host: { claudeClientVersion: '2.1.301', claudeWrapperVersion: '0.9.88' } as never,
      settings: { native_settings: native }, baseUrl: null, apiKey: null,
    });
    expect(rendered.partial).toMatchObject(native);
    for (const key of Object.keys(native.autoMode)) expect(rendered.owned_paths).toContain(`autoMode.${key}`);
    expect(rendered.owned_paths).toContain('permissions.disableAutoMode');
    const removed = renderClaudeSettingsPartial(normalize({ env: { LOCAL_SIBLING: 'preserved' } }));
    expect(removed.owned_paths.some(path => path.startsWith('autoMode.'))).toBe(false);
    expect(removed.partial.env).toEqual({ LOCAL_SIBLING: 'preserved' });
    expect(normalize({}).native_settings).toBeUndefined();
  });

  it.each(['environment', 'allow', 'soft_deny', 'hard_deny'])('validates autoMode.%s as a string array', field => {
    expect(() => normalizeClaudeNativeSettings({ autoMode: { [field]: 'rule' } })).toThrow(`native_settings.autoMode.${field}`);
    expect(() => normalizeClaudeNativeSettings({ autoMode: { [field]: ['$defaults', false] } })).toThrow(`native_settings.autoMode.${field}.1`);
  });

  it('still rejects autoMode typos and invalid disableAutoMode aliases', () => {
    expect(() => normalizeClaudeNativeSettings({ autoMode: { softDenies: ['$defaults'] } })).toThrow('native_settings.autoMode.softDenies');
    expect(() => normalizeClaudeNativeSettings({ permissions: { disableAutoMode: true } })).toThrow('native_settings.permissions.disableAutoMode');
    expect(() => normalizeClaudeNativeSettings({ permissions: { disableAutoMode: 'enabled' } })).toThrow('native_settings.permissions.disableAutoMode');
  });

  it('migrates deprecated model references without changing custom IDs or current overrides', () => {
    const native = {
      modelSettings: {
        'claude-sonnet-5-5': { effortLevel: 'medium' },
        'claude-sonnet-4-5-20250929': { effortLevel: 'high', autoCompactWindow: 300000 },
        'vendor.model': { effortLevel: 'high' },
      },
      fallbackModel: ['claude-sonnet-4-5', 'claude-sonnet-5-5', 'my-provider/deployment'],
      availableModels: ['claude-sonnet-4-5-20250929', 'opus'],
      modelPicker: { options: [{ model: 'claude-3-7-sonnet-20250219', behavesAs: 'claude-sonnet-4-5' }] },
      modelOverrides: { 'claude-sonnet-4-5': 'my-provider/deployment' },
      env: { ANTHROPIC_MODEL: 'claude-sonnet-4-5[1m]', CUSTOM: 'claude-sonnet-4-5' },
      hooks: { Stop: [{ hooks: [{ type: 'prompt', prompt: 'Check', model: 'claude-3-5-haiku-20241022' }] }] },
    };
    const result = normalizeClaudeNativeSettings(native);
    expect(result).toMatchObject({
      modelSettings: {
        // Sonnet 4.5 heals to Sonnet 5.6; the explicit, still-active 5.5 entry stays untouched.
        'claude-sonnet-5-6': { effortLevel: 'high', autoCompactWindow: 300000 },
        'claude-sonnet-5-5': { effortLevel: 'medium' },
        'vendor.model': { effortLevel: 'high' },
      },
      fallbackModel: ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'my-provider/deployment'],
      availableModels: ['claude-sonnet-5-6', 'opus'],
      // 3.7 Sonnet is older than Sonnet 4.5 and still heals to 5.5; behavesAs names Sonnet 4.5 and heals to 5.6.
      modelPicker: { options: [{ model: 'claude-sonnet-5-5', behavesAs: 'claude-sonnet-5-6' }] },
      modelOverrides: { 'claude-sonnet-5-6': 'my-provider/deployment' },
      env: { ANTHROPIC_MODEL: 'claude-sonnet-5-6[1m]', CUSTOM: 'claude-sonnet-4-5' },
      hooks: { Stop: [{ hooks: [{ model: 'claude-haiku-4-5-20251001' }] }] },
    });
    expect(result.modelSettings).not.toHaveProperty('claude-sonnet-4-5-20250929');
    expect(result.modelSettings).toHaveProperty('claude-sonnet-5-5');
    expect(native.modelSettings).toHaveProperty('claude-sonnet-4-5-20250929');
    expect(normalizeClaudeNativeSettings(result)).toEqual(result);
    expect(JSON.parse(new ClientConfigService({} as never).render({ native_settings: native }, 'claude').content)).toMatchObject(result);
  });

  it('merges retired Sonnet entries onto Sonnet 5.5 while an explicit 5.5 entry and stored Sonnet 5 win', () => {
    const native = {
      modelSettings: {
        'claude-sonnet-4-20250514': { effortLevel: 'xhigh', autoCompactWindow: 400000 },
        'claude-sonnet-5-5': { effortLevel: 'low' },
        'claude-sonnet-5': { effortLevel: 'high' },
      },
      fallbackModel: ['claude-3-5-sonnet-20241022', 'claude-sonnet-5'],
    };
    const result = normalizeClaudeNativeSettings(native);
    expect(result.modelSettings).toEqual({
      'claude-sonnet-5-5': { effortLevel: 'low', autoCompactWindow: 400000 },
      'claude-sonnet-5': { effortLevel: 'high' },
    });
    expect(result.fallbackModel).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5']);
    expect(normalizeClaudeNativeSettings(result)).toEqual(result);
    const rendered = JSON.parse(new ClientConfigService({} as never).render({ model: 'claude-sonnet-5', native_settings: native }, 'claude').content);
    expect(rendered.model).toBe('claude-sonnet-5');
    expect(JSON.parse(new ClientConfigService({} as never).render({ model: 'claude-3-5-sonnet-20241022', effortLevel: 'xhigh' }, 'claude').content)).toMatchObject({ model: 'claude-sonnet-5-5', modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'xhigh' } } });
  });

  it('preserves opt-in features through normalization, stored settings and both renders', () => {
    const native = {
      modelSettings: { 'claude-opus-5-5': { effortLevel: 'high', maxEffortLevel: 'xhigh', autoCompactWindow: 300000 } },
      fallbackModel: ['sonnet', 'haiku'],
      ultracode: true,
      availableModels: ['opus', 'sonnet'],
      autoCompactWindow: 500000,
      voice: { enabled: true, mode: 'tap' },
      worktree: { bgIsolation: 'worktree', sparsePaths: ['api/'] },
      permissions: { additionalDirectories: ['/srv/project'], defaultMode: 'plan' },
      attribution: { commit: '', pr: '', sessionUrl: false },
      sandbox: { enabled: true, filesystem: { denyRead: ['/etc/private'] }, network: { allowedDomains: ['example.com'], tlsTerminate: { caCertPath: '/etc/cert.pem' } } },
      modelPicker: { options: [{ model: 'sonnet', label: 'Daily' }], replaceBuiltInOptions: false },
      pluginConfigs: { 'deployer@fleet.example': { options: { target: 'test', retries: 3 }, mcpServers: { deploy: { project: 'example' } } } },
      outputStyle: 'Concise',
    };
    const settings = normalize(native);
    expect(settings.native_settings).toEqual(native);
    expect(normalizeSettings(settings, { applyCodexDefaults: false, engine: 'claude' }).native_settings).toEqual(native);
    const rendered = new ClientConfigService({} as never).render({ native_settings: native }, 'claude');
    expect(JSON.parse(rendered.content)).toMatchObject(native);
    const { partial, owned_paths } = renderClaudeSettingsPartial(settings);
    expect(partial).toMatchObject(native);
    expect(owned_paths).toContain('modelSettings.claude-opus-5-5.effortLevel');
    expect(owned_paths).toContain('permissions.additionalDirectories');
    expect(owned_paths).not.toContain('modelSettings');
    expect(owned_paths).not.toContain('permissions');
  });


  it.each([
    ['claude-sonnet-4-6', 'xhigh'], ['claude-opus-4-6', 'xhigh'], ['claude-sonnet-4-6[1m]', 'xhigh'],
    ['claude-haiku-4-5-20251001', 'low'],
    ['claude-opus-5-5', 'max'], ['claude-opus-5-5', 'ultracode'],
  ])('rejects incompatible persisted effort for %s: %s', (model, effortLevel) => {
    expect(() => normalizeClaudeNativeSettings({ modelSettings: { [model]: { effortLevel } } })).toThrow(`native_settings.modelSettings.${model}.effortLevel`);
  });

  it('allows per-model persistent levels and separate session caps', () => {
    const native = { ultracode: true, modelSettings: {
      'claude-haiku-5-5': { effortLevel: 'xhigh', maxEffortLevel: 'max' },
      'claude-opus-4-6': { effortLevel: 'high', maxEffortLevel: 'max' },
      'claude-sonnet-4-6': { effortLevel: 'medium', maxEffortLevel: 'max' },
    } };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    expect(() => normalizeClaudeNativeSettings({ modelSettings: { 'claude-sonnet-4-6': { maxEffortLevel: 'xhigh' } } })).toThrow('maxEffortLevel');
  });

  it('validates other engines separately and leaves absent extensions unchanged', () => {
    const raw = { native_settings: { language: 'german' } };
    expect(() => normalizeSettings(raw)).toThrow('native_settings.language');
    expect(normalizeSettings(raw, { applyCodexDefaults: false, engine: 'grok' }).native_settings).toBeUndefined();
    expect(normalize({}).native_settings).toBeUndefined();
  });

  it('keeps native edits and removal authoritative across store/fetch cycles', async () => {
    const owner = memoryOwner();
    onTestFinished(() => owner.close());
    const service = new ClientConfigService(owner.db);
    const newest = () => persisted(owner.fake, clientConfigDocuments).at(-1);
    const autoMode = {
      environment: ['$defaults', 'Trust internal infrastructure'],
      allow: ['$defaults', 'Allow read-only lookups'],
      soft_deny: ['$defaults', 'Never run terraform apply'],
      hard_deny: ['Never delete production data'],
      classifyAllShell: true,
    };
    await service.store({ settings: { native_settings: { autoMode, env: { CUSTOM: 'first' }, permissions: { defaultMode: 'plan', denyInsteadOfPrompting: false, blockWritesOutsideWorkingDirectories: false, blockReadsOutsideWorkingDirectories: true }, idleCompaction: false, sandbox: { allowNestedUserNamespaces: false, enabled: true } } } }, null, 'claude');
    const first = await service.adminFetch('claude');
    expect(first.settings?.native_settings?.idleCompaction).toBe(false);
    expect(first.settings?.native_settings?.permissions).toMatchObject({ denyInsteadOfPrompting: false, blockWritesOutsideWorkingDirectories: false, blockReadsOutsideWorkingDirectories: true });
    expect(first.settings?.native_settings?.sandbox).toEqual({ allowNestedUserNamespaces: false, enabled: true });
    expect(first.settings?.native_settings?.autoMode).toEqual(autoMode);
    expect(JSON.parse(first.content!).autoMode).toEqual(autoMode);
    const beforeInvalid = structuredClone(newest());
    for (const [native_settings, message] of [
      [{ subagentStatusLine: { type: 'command', command: 'old' } }, 'Removed in Claude Code 2.1.323'],
      [{ disableRemotePreviewScripts: false }, 'Desktop managed settings'],
    ] as const) {
      await expect(service.store({ settings: { native_settings } }, null, 'claude')).rejects.toThrow(message);
      expect(newest()).toEqual(beforeInvalid);
    }
    await expect(service.store({ settings: { native_settings: { voice: { enabld: true } } } }, null, 'claude'))
      .rejects.toThrow('native_settings.voice.enabld');
    expect(newest()).toEqual(beforeInvalid);
    expect(await service.adminFetch('claude')).toEqual(first);
    await expect(service.store({ settings: { native_settings: { idleCompaction: 'false' } } }, null, 'claude'))
      .rejects.toThrow('native_settings.idleCompaction');
    expect(newest()).toEqual(beforeInvalid);
    await expect(service.store({ settings: { native_settings: { permissions: { blockWritesOutsideWorkingDirectories: 'false' } } } }, null, 'claude'))
      .rejects.toThrow('native_settings.permissions.blockWritesOutsideWorkingDirectories');
    expect(newest()).toEqual(beforeInvalid);
    await expect(service.store({ settings: { native_settings: { permissions: { denyInsteadOfPrompting: 'false' } } } }, null, 'claude'))
      .rejects.toThrow('native_settings.permissions.denyInsteadOfPrompting');
    expect(newest()).toEqual(beforeInvalid);
    expect(first.settings?.env).toBeUndefined();
    expect(first.settings?.permissionMode).toBeUndefined();
    const changed = await service.store({ settings: { ...first.settings, native_settings: { autoMode: { ...autoMode, soft_deny: ['Replacement rule without defaults'] }, env: { CUSTOM: 'second' }, permissions: { defaultMode: 'manual', denyInsteadOfPrompting: true, blockWritesOutsideWorkingDirectories: true, blockReadsOutsideWorkingDirectories: true }, idleCompaction: true, sandbox: { allowNestedUserNamespaces: true, enabled: true } } } }, null, 'claude');
    expect(JSON.parse(changed.content)).toMatchObject({ env: { CUSTOM: 'second' }, permissions: { defaultMode: 'manual', denyInsteadOfPrompting: true, blockWritesOutsideWorkingDirectories: true, blockReadsOutsideWorkingDirectories: true }, idleCompaction: true });
    const second = await service.adminFetch('claude');
    expect(second.settings?.native_settings?.idleCompaction).toBe(true);
    expect(second.settings?.native_settings?.permissions).toMatchObject({ denyInsteadOfPrompting: true, blockWritesOutsideWorkingDirectories: true, blockReadsOutsideWorkingDirectories: true });
    expect(second.settings?.native_settings?.sandbox).toEqual({ allowNestedUserNamespaces: true, enabled: true });
    expect(second.settings?.native_settings?.autoMode).toEqual({ ...autoMode, soft_deny: ['Replacement rule without defaults'] });
    await service.store({ settings: { native_settings: { permissions: { blockReadsOutsideWorkingDirectories: true } } } }, null, 'claude');
    const afterRemoval = await service.adminFetch('claude');
    expect(afterRemoval.settings?.native_settings?.permissions).toEqual({ blockReadsOutsideWorkingDirectories: true });
    expect(JSON.parse(afterRemoval.content!).permissions).not.toHaveProperty('blockWritesOutsideWorkingDirectories');
    expect(JSON.parse(afterRemoval.content!).permissions).not.toHaveProperty('denyInsteadOfPrompting');
    await service.store({ settings: { ...second.settings, native_settings: {} } }, null, 'claude');
    const cleared = await service.adminFetch('claude');
    expect(cleared.settings?.native_settings).toBeUndefined();
    const rendered = JSON.parse(cleared.content!);
    expect(rendered).not.toHaveProperty('idleCompaction');
    expect(rendered).not.toHaveProperty('sandbox');
    expect(rendered.env).toBeUndefined();
    expect(rendered.autoMode).toBeUndefined();
    expect(rendered.permissions.defaultMode).not.toBe('manual');
  });

  it('gives explicit structured fields precedence without erasing native siblings', () => {
    const settings = normalize({
      permissions: { allow: ['Read'], additionalDirectories: ['/srv'], defaultMode: 'plan' },
      env: { CUSTOM_A: 'native', CUSTOM_B: 'preserved' },
      statusLine: { type: 'command', command: 'native', hideVimModeIndicator: true },
    }, {
      permissionMode: 'auto',
      env: { CUSTOM_A: 'structured' },
      statusLine: { type: 'command', command: 'structured' },
    });
    const { partial } = renderClaudeSettingsPartial(settings);
    expect(partial.permissions).toMatchObject({ defaultMode: 'auto', additionalDirectories: ['/srv'] });
    expect((partial.permissions as { allow: string[] }).allow).toContain('Read');
    expect(partial.env).toEqual({ CUSTOM_A: 'structured', CUSTOM_B: 'preserved' });
    expect(partial.statusLine).toEqual({ type: 'command', command: 'structured', hideVimModeIndicator: true });
  });

  it('preserves native hooks while adding the managed receiver hooks', () => {
    const nativeHooks = { Stop: [{ hooks: [{ type: 'command', command: 'printf test' }] }] };
    const { partial } = renderClaudeSettingsPartial(normalize({ hooks: nativeHooks }), { agentMessagingEnabled: true });
    expect((partial.hooks as typeof nativeHooks).Stop).toHaveLength(2);
    expect((partial.hooks as typeof nativeHooks).Stop[0]).toEqual(nativeHooks.Stop[0]);
  });

  it('clamps a native root bypass mode exactly like the structured mode', () => {
    const result = clampClaudePermissionModeForUser({ native_settings: { permissions: { defaultMode: 'bypassPermissions' } } }, 'root');
    expect(result.clamped).toMatchObject({ from: 'bypassPermissions', username: 'root' });
    expect(result.settings.permissionMode).not.toBe('bypassPermissions');
  });

  it('preserves the supported statusline boolean from the structured editor', () => {
    const normalized = normalize({}, { statusLine: { type: 'command', command: 'printf test', hideVimModeIndicator: true } });
    expect(normalized.statusLine?.hideVimModeIndicator).toBe(true);
  });

  it.each(['includeCoAuthoredBy', 'disableArtifact', 'voiceEnabled', 'keybindingFlavor', 'taskOutputMaxChars', 'ignorePatterns', 'permissionExplainerEnabled', 'teammateDefaultModel'])('rejects deprecated %s with a named diagnostic', key => {
    expect(() => normalize({ [key]: true })).toThrow(`native_settings.${key}`);
  });

  it.each([
    { imaginarySetting: true },
    { language: false },
    { availableModels: [2] },
    { maxEffortLevel: 'ultra' },
    { modelSettings: { 'claude-opus-5-5': { effortLevel: 'max' } } },
    { autoCompactWindow: 10 },
    { cleanupPeriodDays: 0 },
    { skillListingBudgetFraction: 0 },
    { permissions: { additionalDirectories: false } },
    { statusLine: { type: 'command', command: 'printf test', hideVimModeIndicator: 'true' } },
    { hooks: { Stop: [{ commands: ['false'] }] } },
    { hooks: { PostToolUse: [{ hooks: [{ type: 'mcp_tool', server: 'scan' }] }] } },
    { sandbox: { filesystem: { denyRead: false } } },
    { sandbox: { network: { tlsTerminate: { caCertPath: false } } } },
    { modelPicker: { options: [{ model: false }] } },
    { pluginConfigs: { 'plugin@local': { options: { broken: {} } } } },
    { worktree: { bgIsolation: 'shared' } },
    { voice: { mode: 'toggle' } },
  ])('rejects invalid values before they can poison native config: %j', native => {
    expect(() => normalizeClaudeNativeSettings(native)).toThrow(/native_settings/);
  });

  it('explains managed, global and fleet-owned scopes instead of silently accepting inert values', () => {
    expect(() => normalize({ managedMcpServers: {} })).toThrow('requires native managed settings');
    expect(() => normalize({ autoConnectIde: true })).toThrow('belongs in ~/.claude.json');
    expect(() => normalize({ apiKeyHelper: 'echo secret' })).toThrow('Authentication is owned');
    expect(() => normalize({ autoUpdatesChannel: 'stable' })).toThrow('native_settings.autoUpdatesChannel: Native updates are disabled; use the fleet Claude version control.');
    expect(() => normalize({ minimumVersion: '2.1.300' })).toThrow('native_settings.minimumVersion: Native updates are disabled; use the fleet Claude version control.');
    expect(() => new ClientConfigService({} as never).render({ native_settings: { minimumVersion: '2.1.300' } }, 'claude'))
      .toThrow(expect.objectContaining({ status: 422, param: 'native_settings.minimumVersion' }));
    expect(() => normalize({ model: 'retired-model' })).toThrow('Use the model control');
    expect(() => normalize({ sandbox: { network: { allowManagedDomainsOnly: true } } })).toThrow('requires native managed settings');
  });

  it('rejects every ASCII control code in either Vim remap key position', () => {
    const controls = [...Array.from({ length: 32 }, (_, index) => String.fromCharCode(index)), String.fromCharCode(127)];
    for (const character of controls) {
      for (const name of [`${character}j`, `j${character}`]) {
        expect(() => normalizeClaudeNativeSettings({ vimInsertModeRemaps: { [name]: '<Esc>' } })).toThrow('expected a two-character printable key');
      }
    }
  });

  it('preserves printable Vim remap keys without changing their two-code-unit contract', () => {
    const native = { vimInsertModeRemaps: { jj: '<Esc>', ' j': '<Esc>', '~j': '<Esc>', 'äj': '<Esc>' } };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    expect(() => normalizeClaudeNativeSettings({ vimInsertModeRemaps: { j: '<Esc>' } })).toThrow('two-character printable key');
    expect(() => normalizeClaudeNativeSettings({ vimInsertModeRemaps: { jjj: '<Esc>' } })).toThrow('two-character printable key');
  });

  it('rejects prototype keys and encodes literal dots in ownership paths', () => {
    expect(() => normalize(JSON.parse('{"env":{"__proto__":"x"}}'))).toThrow('unsafe key');
    const { partial, owned_paths } = renderClaudeSettingsPartial(normalize({ modelSettings: { 'custom.model': { effortLevel: 'high' } } }));
    expect(partial.modelSettings).toEqual({ 'custom.model': { effortLevel: 'high' } });
    expect(owned_paths).toContain('json:["modelSettings","custom.model","effortLevel"]');
  });

  it('owns explicit empty objects that enable native features', () => {
    const { partial, owned_paths } = renderClaudeSettingsPartial(normalize({ sandbox: { network: { tlsTerminate: {} } } }));
    expect(partial.sandbox).toEqual({ network: { tlsTerminate: {} } });
    expect(owned_paths).toContain('sandbox.network.tlsTerminate');
  });

  it('requires an upgraded host only when literal-key ownership is needed', () => {
    const opts = {
      host: { claudeClientVersion: '2.1.296', claudeWrapperVersion: '0.9.65' } as never,
      settings: { native_settings: { enabledPlugins: { 'review@fleet.example': true } } },
      baseUrl: null,
      apiKey: null,
    };
    expect(() => renderClaudeSettingsPartialForHost(opts)).toThrow('require cxx 0.9.66');
    expect(() => renderClaudeSettingsPartialForHost({ ...opts, host: { claudeClientVersion: '2.1.296', claudeWrapperVersion: '0.9.66' } as never })).not.toThrow();
    expect(() => renderClaudeSettingsPartialForHost({ ...opts, settings: { native_settings: { language: 'german' } } })).not.toThrow();
  });
});
