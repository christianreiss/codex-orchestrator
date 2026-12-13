import { describe, expect, it } from 'vitest';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';
import { renderClaudeSettingsPartialForHost } from '../../../src/services/client-config.js';
import { normalizeClaudeNativeSettings } from '../../../src/services/claude-native-settings.js';

const normalize = (native: Record<string, unknown>) =>
  normalizeSettings({ native_settings: native }, { applyCodexDefaults: false, engine: 'claude' });
const forHost = (version: string | null, native: Record<string, unknown>) =>
  renderClaudeSettingsPartialForHost({
    host: { claudeClientVersion: version, claudeWrapperVersion: '0.9.181' } as never,
    settings: normalize(native), baseUrl: null, apiKey: null,
  });

describe('Claude 2.1.346 settings catalog', () => {
  it.each([true, false])('keeps precomputeCompactionEnabled %j at the 2.1.296 settings floor', value => {
    const native = { precomputeCompactionEnabled: value };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    const rendered = forHost('2.1.296', native);
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('precomputeCompactionEnabled');
  });

  it('rejects a non-boolean precomputeCompactionEnabled', () => {
    expect(() => normalizeClaudeNativeSettings({ precomputeCompactionEnabled: 'yes' }))
      .toThrow(/precomputeCompactionEnabled: expected boolean/);
  });

  it.each(['standard', 'none'])('keeps sandbox.credentials.preset %j beside the other credential fields', value => {
    const native = { sandbox: { credentials: { preset: value, envVars: [{ name: 'GH_TOKEN', mode: 'mask' }] } } };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    const rendered = forHost('2.1.341', native);
    expect(rendered.partial).toMatchObject(native);
    // Only the leaf is owned, so a local sandbox.credentials sibling survives the merge.
    expect(rendered.owned_paths).toContain('sandbox.credentials.preset');
    expect(rendered.owned_paths).not.toContain('sandbox.credentials');
    expect(rendered.owned_paths).not.toContain('sandbox');
  });

  it('rejects an unknown sandbox.credentials.preset value at its exact path', () => {
    expect(() => normalizeClaudeNativeSettings({ sandbox: { credentials: { preset: 'off' } } }))
      .toThrow(/native_settings\.sandbox\.credentials\.preset: expected standard, none/);
    expect(() => normalizeClaudeNativeSettings({ sandbox: { credentials: { preset: true } } }))
      .toThrow(/sandbox\.credentials\.preset/);
  });

  it.each([null, '2.1.340', '2.1.337'])('gates sandbox.credentials.preset on observed CLI 2.1.341 (observed %s)', version => {
    // An older CLI ignores the preset and keeps reading saved logins.
    expect(() => forHost(version, { sandbox: { credentials: { preset: 'none' } } }))
      .toThrow(/require CLI 2\.1\.341 or newer.*clx update/);
  });

  it.each([true, false])('keeps sandbox.allowNewRepositories %j from 2.1.346', value => {
    const native = { sandbox: { allowNewRepositories: value } };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    const rendered = forHost('2.1.346 (Claude Code)', native);
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('sandbox.allowNewRepositories');
  });

  it.each([null, '2.1.345'])('gates sandbox.allowNewRepositories on observed CLI 2.1.346 (observed %s)', version => {
    expect(() => forHost(version, { sandbox: { allowNewRepositories: false } }))
      .toThrow(/require CLI 2\.1\.346 or newer/);
  });

  it('keeps the higher gate when both sandbox keys are set', () => {
    const native = { sandbox: { allowNewRepositories: false, credentials: { preset: 'standard' } } };
    expect(() => forHost('2.1.341', native)).toThrow(/2\.1\.346.*observed 2\.1\.341/);
    expect(forHost('2.1.346', native).partial).toMatchObject(native);
  });

  it('reserves customHeadersHelper with a reason instead of calling it unknown', () => {
    expect(() => normalizeClaudeNativeSettings({ customHeadersHelper: '/usr/local/bin/headers' }))
      .toThrow(/customHeadersHelper: .*managed launch/);
    expect(() => normalizeClaudeNativeSettings({ customHeadersHelper: '/usr/local/bin/headers' }))
      .not.toThrow(/unknown/);
  });

  it.each(['lockedEffortLevel', 'allowManagedModsOnly'])('explains that %s needs native managed settings', key => {
    expect(() => normalizeClaudeNativeSettings({ [key]: key === 'lockedEffortLevel' ? 'high' : true }))
      .toThrow(new RegExp(`${key}: requires native managed settings`));
  });

  it.each([
    [{ permissions: { webFetchAllowRulesSkipAsk: true } }, 'permissions.webFetchAllowRulesSkipAsk'],
    [{ sandbox: { allowManagedExcludedCommandsOnly: true } }, 'sandbox.allowManagedExcludedCommandsOnly'],
  ])('explains that nested %j needs native managed settings', (native, path) => {
    expect(() => normalizeClaudeNativeSettings(native))
      .toThrow(`native_settings.${path}: requires native managed settings`);
  });
});
