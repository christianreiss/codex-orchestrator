import { describe, expect, it } from 'vitest';
import {
  receiverView,
  type ReceiverState,
} from '../../../src/services/agent-receiver-state.js';
const now = Date.parse('2026-09-16T12:00:00Z');
function state(): ReceiverState {
  return {
    generation: 'one',
    protocol: 'codex-queue-v1',
    native_session_id: 'thread',
    heartbeat_at: new Date(now).toISOString(),
    failure: null,
    probes: { peer: {}, portal: {} },
  };
}
/** The state the view gives one source; undefined while the source is not offered. */
const source = (s: ReceiverState, name: 'peer' | 'portal', at: number) =>
  receiverView(s, at)?.sources.find((item) => item.source === name)?.state;
describe('receiver transport health', () => {
  it.each(['codex-queue-v1', 'claude-channel-v1'] as const)(
    'needs no model acknowledgment for %s',
    (protocol) => {
      const s = { ...state(), protocol };
      expect(source(s, 'peer', now)).toBe('ready');
      expect(source(s, 'portal', now)).toBe('ready');
      expect(receiverView(s, now)?.state).toBe('ready');
    },
  );
  it('expires health independently of wrapper heartbeats and rejects future health', () => {
    const s = state();
    expect(source(s, 'peer', now + 45_000)).toBe('unavailable');
    expect(receiverView(s, now + 45_000)?.state).toBe('unavailable');
    expect(source(s, 'peer', now - 1)).toBe('unavailable');
    s.failure = 'adapter_disconnected';
    expect(source(s, 'peer', now)).toBe('failed');
    expect(receiverView(s, now)?.state).toBe('failed');
  });
  it('keeps disabled and closed sources unavailable without closing the peer source', () => {
    const s = state();
    s.portal_closed = true;
    expect(source(s, 'portal', now)).toBeUndefined();
    expect(receiverView(s, now)?.sources.map((p) => p.source)).toEqual(['peer']);
    expect(source(s, 'peer', now)).toBe('ready');
    delete s.probes.peer;
    expect(source(s, 'peer', now)).toBeUndefined();
    expect(receiverView(s, now)?.state).toBe('unavailable');
  });
  it('ignores old pending, expired, or acknowledged probes without exposing their evidence', () => {
    for (const acknowledged_at of [null, new Date(now - 180_000).toISOString()]) {
      const s = state();
      s.probes.peer = {
        id: 'old',
        nonce: 'secret-nonce',
        delivered_at: new Date(now - 180_000).toISOString(),
        acknowledged_at,
        latency_ms: 7,
      };
      expect(source(s, 'peer', now)).toBe('ready');
      expect(receiverView(s, now)?.state).toBe('ready');
      expect(receiverView(s, now)?.sources[0]).toMatchObject({
        delivery_id: null,
        acknowledged_at: null,
        latency_ms: null,
      });
      expect(JSON.stringify(receiverView(s, now))).not.toContain('secret-nonce');
    }
  });
  it.each(['codex-queue-v1', 'claude-channel-v1', 'grok-acp-v1', 'kimi-hooks-v1'] as const)(
    'exposes a fresh negotiated claim gate without changing %s transport readiness',
    (protocol) => {
      const s = { ...state(), protocol, claim_gate_v1: true, claim_gate: { state: 'thread_active' as const, seconds: 18, observed_at: new Date(now).toISOString() } };
      expect(source(s, 'peer', now)).toBe('ready');
      expect(receiverView(s, now)).toMatchObject({ state: 'ready', claim_gate: 'thread_active', claim_gate_seconds: 18, claim_gate_observed_at: s.heartbeat_at });
      expect(receiverView(s, now + 45_000)).not.toHaveProperty('claim_gate');
      expect(receiverView({ ...s, failure: 'disconnected' }, now)).not.toHaveProperty('claim_gate');
      expect(receiverView({ ...s, claim_gate_v1: false }, now)).not.toHaveProperty('claim_gate');
      expect(receiverView({ ...s, claim_gate: { ...s.claim_gate, observed_at: new Date(now - 1).toISOString() } }, now)).not.toHaveProperty('claim_gate');
    },
  );
  it.each([
    { state: 'thread_prompt-secret', seconds: 5 },
    { state: 'thread_active', seconds: -1 },
    { state: 'thread_active', seconds: 604801 },
    { state: 'thread_active', seconds: 1.5 },
  ])('never projects invalid claim-gate metadata: %j', (gate) => {
    const s = { ...state(), claim_gate_v1: true, claim_gate: { ...gate, observed_at: new Date(now).toISOString() } };
    expect(receiverView(s, now)).not.toHaveProperty('claim_gate');
  });
});
