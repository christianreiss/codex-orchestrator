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

describe('Claude 2.1.336 settings catalog', () => {
  const uuid = '4b1d7e2a-9c3f-4e8a-b6d1-2f5a7c9e0b13';

  it.each([uuid, 'chan_01ABC', ''])('keeps attributionProject %j through normalization', value => {
    const native = { attributionProject: value };
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    expect(normalize(native).native_settings).toEqual(native);
  });

  it('rejects a non-string attributionProject', () => {
    expect(() => normalizeClaudeNativeSettings({ attributionProject: 42 })).toThrow(/attributionProject: expected string/);
  });

  it('renders attributionProject as an owned user setting from 2.1.305', () => {
    const native = { attributionProject: uuid };
    const rendered = forHost('2.1.305', native);
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('attributionProject');
    expect(forHost('2.1.336 (Claude Code)', native).partial).toMatchObject(native);
  });

  it.each([null, '2.1.304', '2.1.296'])('gates attributionProject on observed CLI 2.1.305 (observed %s)', version => {
    expect(() => forHost(version, { attributionProject: uuid })).toThrow(/require CLI 2\.1\.305 or newer.*clx update/);
  });

  it('needs 2.1.318 for a chan_ Project ID', () => {
    const native = { attributionProject: 'chan_01ABC' };
    expect(() => forHost('2.1.317', native)).toThrow(/2\.1\.318.*observed 2\.1\.317/);
    expect(forHost('2.1.318', native).partial).toMatchObject(native);
  });

  it('keeps a higher gate when another setting needs more', () => {
    const native = { attributionProject: 'chan_01ABC', permissions: { denyInsteadOfPrompting: true } };
    expect(() => forHost('2.1.318', native)).toThrow(/2\.1\.319/);
    expect(forHost('2.1.319', native).partial).toMatchObject(native);
  });

  it.each(['attributionProjectPolicy', 'disableWindowsBashCommandSplit', 'allowedAdminConsoleOrgUUIDs'])(
    'explains that %s needs native managed settings', key => {
      expect(() => normalizeClaudeNativeSettings({ [key]: true }))
        .toThrow(new RegExp(`${key}.*requires native managed settings`));
    });

  it('keeps disableLocalMcpServers unknown (internal, undocumented)', () => {
    expect(() => normalizeClaudeNativeSettings({ disableLocalMcpServers: true }))
      .toThrow(/disableLocalMcpServers.*unknown Claude Code setting/);
  });
});

const interruptHook = (handler: Record<string, unknown>, group: Record<string, unknown> = {}) => ({
  hooks: { Interrupt: [{ matcher: 'user', ...group, hooks: [handler] }] },
});

describe('Claude 2.1.335 Interrupt hook', () => {
  it.each([
    { type: 'command', command: 'on-interrupt.sh' },
    { type: 'command', command: 'on-interrupt.sh', async: true, timeout: 5 },
    { type: 'http', url: 'https://example.com/hook' },
    { type: 'mcp_tool', server: 'policy.server', tool: 'note' },
  ])('keeps a $type handler through normalization', handler => {
    const native = interruptHook(handler);
    expect(normalizeClaudeNativeSettings(native)).toEqual(native);
    expect(normalize(native).native_settings).toEqual(native);
  });

  it.each([
    { type: 'prompt', prompt: 'x' },
    { type: 'agent', prompt: 'x' },
  ])('rejects $type handlers at the exact path', handler => {
    expect(() => normalizeClaudeNativeSettings(interruptHook(handler)))
      .toThrow(`hooks.Interrupt.0.hooks.0.type: hook type ${handler.type} is not supported on Interrupt`);
  });

  it('rejects if, which only tool events evaluate', () => {
    expect(() => normalizeClaudeNativeSettings(interruptHook({ type: 'command', command: 'x', if: 'Bash(*)' })))
      .toThrow(/hooks\.Interrupt\.0\.hooks\.0\.if: if is only evaluated on tool events/);
  });

  it.each([null, '2.1.334', '2.1.332'])('gates the event on observed CLI 2.1.335 (observed %s)', version => {
    expect(() => forHost(version, interruptHook({ type: 'command', command: 'x' }))).toThrow(/require CLI 2\.1\.335 or newer.*observed/);
  });

  it('gates an empty event array too', () => {
    expect(() => forHost('2.1.334', { hooks: { Interrupt: [] } })).toThrow(/2\.1\.335.*observed 2\.1\.334.*clx update/);
  });

  it('renders at 2.1.335 and newer with an owned hooks path', () => {
    const native = interruptHook({ type: 'command', command: 'x' });
    const rendered = forHost('2.1.335', native);
    expect(rendered.partial).toMatchObject(native);
    expect(rendered.owned_paths).toContain('hooks.Interrupt');
    expect(forHost('2.1.336 (Claude Code)', native).partial).toMatchObject(native);
  });

  it.each(['code', 'all', 'off'])('rejects managed-only desktopMcpServersListScope %j with a Desktop scope error', value => {
    expect(() => normalizeClaudeNativeSettings({ desktopMcpServersListScope: value })).toThrow(/Claude Desktop.*managed settings/);
    expect(() => normalizeClaudeNativeSettings({ desktopMcpServersListScope: value })).not.toThrow(/unknown/);
    expect(() => normalize({ desktopMcpServersListScope: value })).toThrow(/desktopMcpServersListScope.*Desktop/);
  });
});
