import { describe, expect, it } from 'vitest';
import { CLAUDE_SUPPORTED_MODELS } from '../../../src/services/claude-models.js';
import {
  claudeAutoCompactFragment,
  parseClaudeAutoCompact,
  readClaudeAutoCompact,
} from '../../../src/services/claude-auto-compact.js';

describe('claude auto-compact choice', () => {
  it('reads an unset or unreadable row as auto for every model', () => {
    for (const raw of [null, '', 'not json', '{"mode":"sometimes"}']) {
      expect(readClaudeAutoCompact(raw)).toEqual({ mode: 'auto', models: {} });
    }
    const models = claudeAutoCompactFragment(readClaudeAutoCompact(null))!['modelSettings'] as Record<string, unknown>;
    // Per model, never top-level: Claude Code 2.1.337 ignores a top-level "auto" in flag settings.
    expect(Object.keys(models).sort()).toEqual([...CLAUDE_SUPPORTED_MODELS].sort());
    expect(models['claude-opus-5-5']).toEqual({ autoCompactWindow: 'auto' });
  });

  it('keeps auto for unlisted models and overrides the listed ones', () => {
    const choice = parseClaudeAutoCompact({ mode: 'per_model', models: { 'claude-opus-5-5': 'auto', 'claude-sonnet-5-5[1m]': 600000, 'vendor-model': 300000 } });
    const models = claudeAutoCompactFragment(choice)!['modelSettings'] as Record<string, unknown>;
    expect(models['claude-opus-5-5']).toEqual({ autoCompactWindow: 'auto' });
    expect(models['claude-fable-5-2']).toEqual({ autoCompactWindow: 'auto' });
    expect(models['claude-sonnet-5-5']).toEqual({ autoCompactWindow: 600000 });
    expect(models['vendor-model']).toEqual({ autoCompactWindow: 300000 });
  });

  it('sends nothing when the fleet leaves it to the user, and drops models outside per_model', () => {
    expect(claudeAutoCompactFragment(parseClaudeAutoCompact({ mode: 'unmanaged' }))).toBeNull();
    expect(parseClaudeAutoCompact({ mode: 'auto', models: { x: 1 } })).toEqual({ mode: 'auto', models: {} });
  });

  it('refuses what Claude Code would not accept, naming the field', () => {
    const param = (body: unknown) => {
      try {
        parseClaudeAutoCompact(body);
      } catch (err) {
        return (err as { details?: { param?: string }; param?: string }).details?.param ?? (err as { param?: string }).param ?? 'thrown';
      }
      return null;
    };
    expect(param({ mode: 'off' })).toBe('mode');
    expect(param({ mode: 'per_model', models: [] })).toBe('models');
    expect(param({ mode: 'per_model', models: { 'claude-opus-5-5': 99999 } })).toBe('models.claude-opus-5-5');
    expect(param({ mode: 'per_model', models: { 'claude-opus-5-5': 400000.5 } })).toBe('models.claude-opus-5-5');
    expect(param({ mode: 'per_model', models: { 'bad id!': 'auto' } })).toBe('models.bad id!');
  });
});
