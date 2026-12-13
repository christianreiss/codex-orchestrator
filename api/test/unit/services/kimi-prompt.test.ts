import type { StateRow } from '../../../src/control-plane/state/catalog.js';
import { stageCoordinationNotice } from '../../../src/control-plane/state/coordination-notices.js';
import type { OwnerMutationContext } from '../../../src/control-plane/state/runtime.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { describe, expect, it } from 'vitest';
import { assertHeadlessPrompt } from '../../../src/services/headless-prompt.js';

describe('Kimi argv prompt bound', () => {
  it.each(['a'.repeat(100_000), 'é'.repeat(50_000), '😀'.repeat(25_000)])(
    'accepts exactly 100000 bytes',
    (prompt) => {
      expect(() => assertHeadlessPrompt('kimi', prompt)).not.toThrow();
      expect(() => assertHeadlessPrompt('kimi', prompt + 'a')).toThrow('100000 UTF-8 bytes');
    },
  );
  it.each(['codex', 'claude', 'grok'])('preserves %s input semantics', (engine) => {
    expect(() => assertHeadlessPrompt(engine, '界'.repeat(100_000))).not.toThrow();
  });
});

it('rejects an oversized Kimi notice before staging a queue entry', () => {
  expect(() =>
    stageCoordinationNotice(
      {} as OwnerMutationContext,
      testKeyring(),
      { engine: 'kimi' } as StateRow<'agentSessions'>,
      '界'.repeat(33_334),
    ),
  ).toThrow(expect.objectContaining({ status: 422, param: 'prompt' }));
});
