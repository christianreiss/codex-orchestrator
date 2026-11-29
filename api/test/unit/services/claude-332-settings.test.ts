import { describe, expect, it } from 'vitest';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';
import { renderClaudeSettingsPartialForHost } from '../../../src/services/client-config.js';
import { normalizeClaudeNativeSettings } from '../../../src/services/claude-native-settings.js';

const normalize = (native: Record<string, unknown>) =>
  normalizeSettings({ native_settings: native }, { applyCodexDefaults: false, engine: 'claude' });
const skillHook = (handler: Record<string, unknown>, group: Record<string, unknown> = {}) => ({
  hooks: { PreSkillShellCommand: [{ matcher: 'Bash|PowerShell', ...group, hooks: [handler] }] },
});
const forHost = (version: string | null, native: Record<string, unknown>) =>
  renderClaudeSettingsPartialForHost({
    host: { claudeClientVersion: version, claudeWrapperVersion: '0.9.181' } as never,
    settings: normalize(native), baseUrl: null, apiKey: null,
  });

describe('Claude 2.1.332 PreSkillShellCommand hook', () => {
  it.each([
    { type: 'command', command: 'check-skill.sh' },
    { type: 'http', url: 'https://example.com/hook' },
    { type: 'mcp_tool', server: 'policy.server', tool: 'check' },
  ])('keeps a $type handler through normalization', handler => {
    const native = skillHook(handler);
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    expect(normalize(native).native_settings).toEqual(native);
  });

  it.each([
    { type: 'prompt', prompt: 'x' },
    { type: 'agent', prompt: 'x' },
  ])('rejects $type handlers at the exact path', handler => {
    expect(() => normalizeClaudeNativeSettings(skillHook(handler)))
      .toThrow(`hooks.PreSkillShellCommand.0.hooks.0.type: hook type ${handler.type} is not supported on PreSkillShellCommand`);
  });

  it('accepts if as a tool event', () => {
    const native = skillHook({ type: 'command', command: 'x', if: 'Bash(git *)' });
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
  });

  it.each([null, '2.1.331', '2.1.330'])('gates the event on observed CLI 2.1.332 (observed %s)', version => {
    const native = skillHook({ type: 'command', command: 'x' });
    expect(() => forHost(version, native)).toThrow(/require CLI 2\.1\.332 or newer.*observed/);
    expect(() => forHost(version, native)).toThrow(/settings\.native_settings|2\.1\.332/);
  });

  it('gates an empty event array too', () => {
    expect(() => forHost('2.1.331', { hooks: { PreSkillShellCommand: [] } })).toThrow(/2\.1\.332.*observed 2\.1\.331.*clx update/);
  });

  it('renders at 2.1.332 and newer', () => {
    const native = skillHook({ type: 'command', command: 'x' });
    expect(forHost('2.1.332', native).partial).toMatchObject(native);
    expect(forHost('2.1.333 (Claude Code)', native).partial).toMatchObject(native);
  });

  it('needs 2.1.332 for an mcp_tool onFailure on the new event', () => {
    const native = skillHook({ type: 'mcp_tool', server: 's', tool: 't', onFailure: 'block' });
    expect(() => forHost('2.1.328', native)).toThrow(/2\.1\.332/);
    expect(forHost('2.1.332', native).partial).toMatchObject(native);
  });

  it('keeps the 2.1.328 onFailure gate and unrelated events on older versions', () => {
    const onFailure = { hooks: { PreToolUse: [{ hooks: [{ type: 'mcp_tool', server: 's', tool: 't', onFailure: 'block' }] }] } };
    expect(() => forHost('2.1.327', onFailure)).toThrow(/2\.1\.328/);
    expect(forHost('2.1.328', onFailure).partial).toMatchObject(onFailure);
    const plain = { hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] } };
    expect(forHost('2.1.327', plain).partial).toMatchObject(plain);
  });

  it('explains that disableDirectMcpSkills needs native managed settings', () => {
    expect(() => normalizeClaudeNativeSettings({ disableDirectMcpSkills: true }))
      .toThrow(/disableDirectMcpSkills.*requires native managed settings/);
  });
});
