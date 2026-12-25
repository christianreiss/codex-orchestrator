import { describe, expect, it } from 'vitest';
import { normalizeClaudeEnv, normalizeSettings } from '../../../src/services/config-normalizer.js';
import { ClientConfigService, renderClaudeSettingsPartialForHost } from '../../../src/services/client-config.js';
import { normalizeClaudeNativeSettings, normalizeStoredClaudeNativeSettings } from '../../../src/services/claude-native-settings.js';

const normalize = (native: Record<string, unknown>) =>
  normalizeSettings({ native_settings: native }, { applyCodexDefaults: false, engine: 'claude' });
const forHost = (version: string | null, native: Record<string, unknown>) =>
  renderClaudeSettingsPartialForHost({
    host: { claudeClientVersion: version, claudeWrapperVersion: '0.9.181' } as never,
    settings: normalize(native), baseUrl: null, apiKey: null,
  });
const ask = (value: unknown) => ({ sandbox: { filesystem: { ask: value } } });
const ports = (value: unknown) => ({ sandbox: { network: { allowLocalPorts: value } } });
/** The refusal a caller sees: status and exact field path. */
const refusal = (native: Record<string, unknown>) => {
  try { normalizeClaudeNativeSettings(native); } catch (error) {
    const { status, param } = error as { status: number; param: string };
    return { status, param };
  }
  return null;
};

describe('Claude 2.1.358 settings catalog', () => {
  it.each([
    [[]],
    [['~/Notes', { path: '~/Reports', access: 'write', reason: 'Quarterly numbers', yesLasts: 'session' }, { path: '/srv/data' }]],
  ])('keeps sandbox.filesystem.ask %j from 2.1.354 and owns only its leaf', value => {
    const native = ask(value);
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    const rendered = forHost('2.1.354 (Claude Code)', native);
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('sandbox.filesystem.ask');
    expect(rendered.owned_paths).not.toContain('sandbox.filesystem');
    expect(rendered.owned_paths).not.toContain('sandbox');
  });

  it.each([null, '2.1.353', '2.1.346'])('gates sandbox.filesystem.ask on observed CLI 2.1.354 (observed %s)', version => {
    expect(() => forHost(version, ask(['~/Notes']))).toThrow(/require CLI 2\.1\.354 or newer.*clx update/);
    expect(() => forHost(version, ask([]))).toThrow(/require CLI 2\.1\.354 or newer/);
  });

  it.each([
    [ask('~/Notes'), 'sandbox.filesystem.ask'],
    [ask([7]), 'sandbox.filesystem.ask.0'],
    [ask(['~/Notes', { access: 'write' }]), 'sandbox.filesystem.ask.1.path'],
    [ask([{ path: '~/Notes', access: 'read' }]), 'sandbox.filesystem.ask.0.access'],
    [ask([{ path: '~/Notes', yesLasts: 'always' }]), 'sandbox.filesystem.ask.0.yesLasts'],
    [ask([{ path: '~/Notes', reason: 1 }]), 'sandbox.filesystem.ask.0.reason'],
    [ask([{ path: '~/Notes', mode: 'write' }]), 'sandbox.filesystem.ask.0.mode'],
    [ports(3000), 'sandbox.network.allowLocalPorts'],
    [ports([3000, '80']), 'sandbox.network.allowLocalPorts.1'],
    [ports([0]), 'sandbox.network.allowLocalPorts.0'],
    [ports([1.5]), 'sandbox.network.allowLocalPorts.0'],
    [ports([65536]), 'sandbox.network.allowLocalPorts.0'],
  ])('refuses %j with 422 at its path', (native, path) => {
    expect(refusal(native)).toEqual({ status: 422, param: `native_settings.${path}` });
  });

  it.each([[[]], [[1, 5432, 65535]]])('keeps sandbox.network.allowLocalPorts %j from 2.1.352 and owns only its leaf', value => {
    const native = ports(value);
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    const rendered = forHost('2.1.352', native);
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('sandbox.network.allowLocalPorts');
    expect(rendered.owned_paths).not.toContain('sandbox.network');
  });

  it.each([null, '2.1.351'])('gates sandbox.network.allowLocalPorts on observed CLI 2.1.352 (observed %s)', version => {
    expect(() => forHost(version, ports([5432]))).toThrow(/require CLI 2\.1\.352 or newer.*clx update/);
  });

  it('keeps the higher gate when both sandbox keys are set', () => {
    const native = { sandbox: { filesystem: { ask: ['~/Notes'] }, network: { allowLocalPorts: [5432] } } };
    expect(() => forHost('2.1.352', native)).toThrow(/2\.1\.354.*observed 2\.1\.352/);
    expect(forHost('2.1.354', native).partial).toMatchObject(native);
  });

  it.each([true, false])('refuses new skipAutoPermissionPrompt %j and drops a stored one', value => {
    const raw = { skipAutoPermissionPrompt: value, skipDangerousModePermissionPrompt: true };
    expect(() => normalizeClaudeNativeSettings(raw)).toThrow(/skipAutoPermissionPrompt: .*2\.1\.353/);
    expect(() => new ClientConfigService({} as never).render({ native_settings: raw }, 'claude'))
      .toThrow('native_settings.skipAutoPermissionPrompt');
    expect(normalizeStoredClaudeNativeSettings(raw)).toEqual({ skipDangerousModePermissionPrompt: true });
    const rendered = forHost('2.1.358', raw);
    expect(rendered.partial).not.toHaveProperty('skipAutoPermissionPrompt');
    expect(rendered.owned_paths).not.toContain('skipAutoPermissionPrompt');
    expect(rendered.owned_paths).toContain('skipDangerousModePermissionPrompt');
  });

  it.each([
    ['pluginRedirects', { 'a@b': 'c@d' }],
    ['inferenceIdpOidc', { clientId: 'x', issuer: 'https://idp.example.org' }],
    ['allowNestedModelAccessUnderForceLogin', true],
    ['allowMobileSimulatorToolsOutsideSandbox', true],
  ])('explains that %s needs native managed settings', (key, value) => {
    expect(() => normalizeClaudeNativeSettings({ [key]: value })).toThrow(`${key}: requires native managed settings`);
  });

  it('explains that showNotificationPreviews belongs in ~/.claude.json', () => {
    expect(() => normalizeClaudeNativeSettings({ showNotificationPreviews: false }))
      .toThrow('showNotificationPreviews: belongs in ~/.claude.json');
  });
});

describe('Claude model env keys added after 2.1.300', () => {
  const keys = ['CLAUDE_CODE_WEB_SEARCH_MODEL', 'CLAUDE_CODE_AUTO_MODE_MODEL'];

  it.each(keys)('heals a retired id in %s', key => {
    expect(normalizeClaudeNativeSettings({ env: { [key]: 'claude-opus-4-1' } })).toEqual({ env: { [key]: 'claude-opus-4-8' } });
    expect(normalizeClaudeEnv({ [key]: 'claude-opus-4-1[1m]' })).toEqual({ [key]: 'claude-opus-4-8[1m]' });
  });

  it.each(keys.flatMap(key => ['inherit', 'sonnet', 'provider/claude-opus-4-1', 'claude-opus-5-5'].map(value => [key, value])))(
    'leaves %s=%s alone', (key, value) => {
      const env = { [key!]: value };
      expect(normalizeClaudeNativeSettings({ env })).toEqual({ env });
      expect(normalizeClaudeEnv(env)).toEqual(env);
    });
});
