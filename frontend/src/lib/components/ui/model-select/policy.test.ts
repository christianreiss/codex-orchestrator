import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
const modulePath = './policy.ts';
const { filterModelOptions, gatedFallbackText, modelOptionsEngine } = await import(modulePath) as typeof import('./policy');
describe('model choice policy', () => {
  it('infers the engine and leaves non-model controls alone', () => {
    assert.equal(modelOptionsEngine([{ value: 'gpt-6.1-sol', label: 'Sol' }]), 'codex');
    assert.equal(modelOptionsEngine([{ value: 'claude-opus-5', label: 'Opus' }]), 'claude');
    assert.equal(modelOptionsEngine([{ value: 'grok-4.7', label: 'Grok' }]), 'grok');
    assert.equal(modelOptionsEngine([{ value: 'k3', label: 'K3' }]), 'kimi');
    assert.equal(modelOptionsEngine([{ value: 'kimi-k3', label: 'Kimi K3' }]), 'kimi');
    assert.equal(modelOptionsEngine([{ value: 'low', label: 'Low' }]), null);
  });
  it('filters old versions, preserves inherit/clear sentinels, and restores the full list when off', () => {
    const options = ['inherit', 'old', 'new'].map(value => ({ value, label: value }));
    const policy = { engine: 'codex' as const, latest_only: true, replacements: { old: 'new', new: 'new' }, latest_models: ['new'] };
    assert.deepEqual(filterModelOptions(options, policy).map(item => item.value), ['inherit', 'new']);
    assert.equal(filterModelOptions(options, { ...policy, latest_only: false }), options);
    assert.equal(filterModelOptions(options), options);
  });
  describe('Mythos gate', () => {
    const options = [
      { value: 'claude-fable-5-2', label: 'Fable 5.2' },
      { value: 'claude-mythos-5-2', label: 'Mythos 5.2', gate: 'mythos' as const },
    ];
    const policy = { engine: 'claude' as const, latest_only: false, replacements: {}, latest_models: [] };
    it('hides a gated option while the gate is closed or the policy is unknown', () => {
      assert.deepEqual(filterModelOptions(options).map(item => item.value), ['claude-fable-5-2']);
      assert.deepEqual(filterModelOptions(options, policy).map(item => item.value), ['claude-fable-5-2']);
      assert.deepEqual(filterModelOptions(options, { ...policy, entitlements: [] }).map(item => item.value), ['claude-fable-5-2']);
    });
    it('offers it while the gate is open, and returns the list itself when nothing is hidden', () => {
      assert.equal(filterModelOptions(options, { ...policy, entitlements: ['mythos'] }), options);
    });
    it('keeps a stored gated value listed while the gate is closed', () => {
      assert.deepEqual(filterModelOptions(options, policy, 'claude-mythos-5-2').map(item => item.value), ['claude-fable-5-2', 'claude-mythos-5-2']);
      assert.deepEqual(filterModelOptions(options, policy, ['claude-mythos-5-2']), options);
      assert.deepEqual(filterModelOptions(options, policy, 'claude-fable-5-2').map(item => item.value), ['claude-fable-5-2']);
    });
    it('keeps the latest-only rule independent of the stored value', () => {
      const latest = { engine: 'claude' as const, latest_only: true, replacements: { 'claude-fable-5-1': 'claude-fable-5-2' }, latest_models: ['claude-fable-5-2'], entitlements: ['mythos'] };
      const list = [{ value: 'claude-fable-5-1', label: 'old' }, ...options];
      assert.deepEqual(filterModelOptions(list, latest, 'claude-fable-5-1').map(item => item.value), ['claude-fable-5-2', 'claude-mythos-5-2']);
    });
  });
  it('words the gated fallback', () => {
    assert.equal(
      gatedFallbackText({ stored: 'claude-mythos-5-2', rendered: 'claude-fable-5-2' }, id => (id.includes('mythos') ? 'Mythos 5.2' : 'Fable 5.2')),
      'The stored default Mythos 5.2 is currently rendered as Fable 5.2: no CVP-verified Claude account is enabled. Mark an enabled Claude account as CVP-verified under Accounts to serve it again.',
    );
  });
});
