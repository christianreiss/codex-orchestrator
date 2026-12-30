/** Claude's own memory and its feedback questions: what each switch adds to a host's settings.json. */
import { describe, expect, it } from 'vitest';
import { renderClaudeSettingsPartialForHost } from '../../../src/services/client-config.js';
import { loadClaudeSessionSwitches, type ClaudeSessionSwitches } from '../../../src/services/claude-session-switches.js';
import { normalizeSettings } from '../../../src/services/config-normalizer.js';
import { isTruthyFlagValue } from '../../../src/services/settings.js';

const SURVEY = 'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY';
const render = (claudeSwitches: ClaudeSessionSwitches | undefined, settings: Record<string, unknown> = {}) => renderClaudeSettingsPartialForHost({
  host: { claudeClientVersion: '2.1.358', claudeWrapperVersion: '1.1.28' } as never,
  settings: normalizeSettings(settings, { applyCodexDefaults: false, engine: 'claude' }), baseUrl: null, apiKey: null, claudeSwitches,
});
const stored = (rows: Record<string, string>) => ({
  getFlag: async (key: string, fallback = false) => isTruthyFlagValue(rows[key] ?? null, fallback),
});

describe('Claude session switches', () => {
  it('keeps the memory and drops the questions while nothing is stored', async () => {
    expect(await loadClaudeSessionSwitches(stored({}))).toEqual({ ownMemory: true, feedbackSurvey: false });
    expect(await loadClaudeSessionSwitches(stored({ claude_own_memory: '0', claude_feedback_survey: '1' }))).toEqual({ ownMemory: false, feedbackSurvey: true });
  });

  it('sends nothing for a switch that is on, so the value of the user stays', () => {
    const on = render({ ownMemory: true, feedbackSurvey: true });
    expect(on.partial).not.toHaveProperty('autoMemoryEnabled');
    expect(on.partial).not.toHaveProperty('env');
    expect(on.owned_paths.filter((path) => path === 'autoMemoryEnabled' || path.startsWith('env'))).toEqual([]);
    expect(on.sha256).toBe(render(undefined).sha256);
  });

  it('owns exactly one path per switch that is off and keeps the other variables', () => {
    const off = render({ ownMemory: false, feedbackSurvey: false }, { env: { FOO: 'bar' } });
    expect(off.partial).toMatchObject({ autoMemoryEnabled: false, env: { FOO: 'bar', [SURVEY]: '1' } });
    expect(off.owned_paths.filter((path) => path === 'autoMemoryEnabled')).toHaveLength(1);
    expect(off.owned_paths).toEqual(expect.arrayContaining(['env.FOO', `env.${SURVEY}`]));
    expect(off.owned_paths).not.toContain('env');
    expect(off.sha256).not.toBe(render(undefined, { env: { FOO: 'bar' } }).sha256);
  });

  it('wins over the same variable in the document and names its path once', () => {
    const off = render({ ownMemory: true, feedbackSurvey: false }, { env: { [SURVEY]: '0' } });
    expect(off.partial).toMatchObject({ env: { [SURVEY]: '1' } });
    expect(off.owned_paths.filter((path) => path === `env.${SURVEY}`)).toHaveLength(1);
  });

  it('adds no child path below an env the document owns as a whole', () => {
    const off = render({ ownMemory: true, feedbackSurvey: false }, { native_settings: { env: {} } });
    expect(off.partial).toMatchObject({ env: { [SURVEY]: '1' } });
    expect(off.owned_paths.filter((path) => path.startsWith('env'))).toEqual(['env']);
  });
});
