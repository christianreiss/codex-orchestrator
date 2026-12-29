import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  queuePolicy,
  captureQueuePolicy,
  deliveryTimingReceipt,
  receivesImmediately,
  targetTimingReceipt,
  assertQueuePolicyReplay,
} from '../../../../src/services/agent-messaging/smart-queue.js';
import {
  ownedClaimCandidates,
  type OwnedClaimOptions,
} from '../../../../src/services/agent-messaging/owned-claim.js';
import { OwnerStateSnapshot } from '../../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../../src/control-plane/state/catalog.js';
import type { AgentBusMessage } from '../../../../src/db/schema.js';

describe('explicit message delivery timing', () => {
  it('defaults to after_turn independently of delivery class', () => {
    expect(queuePolicy(undefined)).toMatchObject({ deliveryTiming: 'after_turn' });
    expect(queuePolicy({ delivery_class: 'coordination' })).toMatchObject({ deliveryTiming: 'after_turn' });
    expect(
      queuePolicy({ delivery_timing: 'immediate', delivery_class: 'information' } as never),
    ).toMatchObject({ deliveryTiming: 'immediate', deliveryClass: 'information' });
  });
  it('captures immutable policy and preserves the legacy default replay shape', () => {
    expect(captureQueuePolicy({ delivery_timing: 'after_turn' })).toBeUndefined();
    const supplied = { delivery_timing: 'immediate' as 'immediate' | 'after_turn' };
    const captured = captureQueuePolicy(supplied);
    supplied.delivery_timing = 'after_turn';
    expect(captured?.delivery_timing).toBe('immediate');
    expect(deliveryTimingReceipt('immediate', false)).toEqual({
      requested_delivery_timing: 'immediate',
      effective_delivery_timing: null,
      timing_fallback_reason: 'receiver_capability_missing',
    });
    expect(deliveryTimingReceipt('immediate', true)).toMatchObject({
      effective_delivery_timing: 'immediate',
    });
  });
  it('treats an external REST poll as immediate and native receivers by their capability (feedback bc801c25)', () => {
    expect(receivesImmediately('external', null)).toBe(true);
    expect(receivesImmediately('claude', null)).toBe(false);
    const receiver = (capable: boolean) => ({ generation: 'g', heartbeat_at: '2026-12-08T00:00:00Z', probes: {}, delivery_timing_v1: capable });
    expect(receivesImmediately('codex', receiver(false))).toBe(false);
    expect(receivesImmediately('claude', receiver(true))).toBe(true);
  });
  it('keeps coordination priority within the immediate lane independently of deferred rows', () => {
    const target = randomUUID(),
      now = '2026-10-25T12:00:00Z';
    const row = (order: number, timing: string, deliveryClass: string) => ({
      id: randomUUID(),
      targetAddressId: target,
      kind: 'message',
      workKind: null,
      deliveryTiming: timing,
      deliveryClass,
      status: 'queued',
      dispatchOrder: order,
      conversationId: randomUUID(),
      expiresAt: '2099-01-01T00:00:00Z',
      nextAttemptAt: now,
    });
    const deferred = row(1, 'after_turn', 'coordination'),
      ordinary = row(2, 'immediate', 'information');
    const coordination = row(3, 'immediate', 'coordination');
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      agentBusMessages: [deferred, ordinary, coordination],
    } as unknown as StateSeed);
    const options = {
      targetAddressIds: [target],
      leaseOwner: `session:${randomUUID()}`,
      relayGeneration: null,
      smartQueue: true,
      informationalOnly: true,
      immediateOnly: true,
      deliveryTimingEnabled: true,
    } as OwnedClaimOptions;
    expect(ownedClaimCandidates(snapshot, options, now).map((message) => message.id)).toEqual([
      coordination.id,
    ]);
  });
  it('names relay delivery on the receipt only where a relay brings the mail (feedback 8acc34eb)', () => {
    const receiver = { generation: 'g', heartbeat_at: '2026-12-29T00:00:00Z', probes: {}, delivery_timing_v1: true };
    const sessions = [
      { id: 'capable', invocationKind: 'interactive', receiver },
      { id: 'incapable', invocationKind: 'interactive', receiver: null },
      { id: 'headless', invocationKind: 'peer_delivery', receiver: null },
    ];
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { agentSessions: sessions } as unknown as StateSeed);
    const receipt = (engine: string, currentSessionId: string | null, requested = 'immediate') => {
      const r = targetTimingReceipt(snapshot, { engine, currentSessionId }, requested);
      return [r.effective_delivery_timing, r.timing_fallback_reason];
    };
    for (const engine of ['codex', 'claude', 'grok', 'kimi']) {
      expect(receipt(engine, 'capable')).toEqual(['immediate', null]);
      expect(receipt(engine, 'incapable')).toEqual([null, 'receiver_capability_missing']);
      expect(receipt(engine, 'headless')).toEqual(['after_turn', 'relay_delivery']);
      expect(receipt(engine, null)).toEqual(['after_turn', 'relay_delivery']);
      expect(receipt(engine, null, 'after_turn')).toEqual(['after_turn', null]);
    }
    // No relay serves an external client or an unknown recipient.
    expect(receipt('external', null)).toEqual([null, 'receiver_capability_missing']);
    expect(targetTimingReceipt(snapshot, undefined, 'immediate')).toMatchObject({ effective_delivery_timing: null });
  });
  it('gives a relay immediate mail in dispatch order, and a session without the capability none of it (feedback 8acc34eb)', () => {
    const target = randomUUID(),
      now = '2026-12-29T12:00:00Z';
    const row = (order: number, patch: Record<string, unknown>) => ({
      id: randomUUID(), targetAddressId: target, kind: 'message', workKind: null, deliveryTiming: 'after_turn', deliveryClass: 'information',
      status: 'queued', dispatchOrder: order, conversationId: randomUUID(), expiresAt: '2099-01-01T00:00:00Z', nextAttemptAt: now, ...patch,
    });
    const first = row(1, {}), stop = row(2, { deliveryTiming: 'immediate', deliveryClass: 'coordination' }), last = row(3, {});
    const candidates = (rows: ReturnType<typeof row>[], options: Partial<OwnedClaimOptions>) =>
      ownedClaimCandidates(new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, { agentBusMessages: rows } as unknown as StateSeed), {
        targetAddressIds: [target], claimId: randomUUID(), informationalOnly: false, smartQueue: false, peerBatch: false,
        skipReceiveCapable: false, relayGeneration: null, leaseOwner: `session:${randomUUID()}`, ...options,
      }, now).map((message) => message.id);
    const relay = { leaseOwner: `relay:${randomUUID()}:1`, relayGeneration: 1, skipReceiveCapable: true };
    expect(candidates([first, stop, last], relay)).toEqual([first.id]);
    expect(candidates([stop, last], relay)).toEqual([stop.id]);
    // The turn it started occupies the address like any other delivery.
    expect(candidates([{ ...stop, status: 'accepted' }, last], relay)).toEqual([]);
    expect(candidates([stop, last], {})).toEqual([last.id]);
  });
  it('rejects immediate work and conflicting UUID policy replay', () => {
    expect(() => queuePolicy({ delivery_timing: 'immediate' } as never, true)).toThrow();
    expect(() =>
      assertQueuePolicyReplay(
        { deliveryClass: 'information', deliveryTiming: 'after_turn' } as AgentBusMessage,
        queuePolicy({ delivery_timing: 'immediate' } as never),
      ),
    ).toThrow();
  });
  it('admits one immediate informational message alongside held work without admitting more work', () => {
    const targetId = randomUUID(),
      now = '2026-10-25T12:00:00Z';
    const message = (order: number, patch: Record<string, unknown>) => ({
      id: randomUUID(),
      conversationId: randomUUID(),
      targetAddressId: targetId,
      status: 'queued',
      kind: 'message',
      deliveryTiming: 'immediate',
      workKind: null,
      deliveryClass: 'information',
      relatedWorkId: null as string | null,
      acceptedAt: null as string | null,
      dispatchOrder: order,
      expiresAt: '2099-01-01T00:00:00Z',
      nextAttemptAt: now,
      ...patch,
    });
    const work = message(1, {
      status: 'accepted',
      kind: 'task',
      workKind: 'task',
      deliveryTiming: 'after_turn',
    });
    const normal = message(2, { deliveryTiming: 'after_turn' });
    const immediate = message(3, {}),
      maliciousWork = message(4, { kind: 'task', workKind: 'task' });
    const options = {
      targetAddressIds: [targetId],
      leaseOwner: `session:${randomUUID()}`,
      relayGeneration: null,
      smartQueue: false,
      informationalOnly: true,
      immediateOnly: true,
      deliveryTimingEnabled: true,
    } as OwnedClaimOptions;
    const snapshot = (held = false) =>
      new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
        agentBusMessages: [
          work,
          normal,
          { ...immediate, ...(held ? { status: 'leased' } : {}) },
          maliciousWork,
        ],
      } as unknown as StateSeed);
    expect(ownedClaimCandidates(snapshot(), options, now).map((row) => row.id)).toEqual([immediate.id]);
    expect(ownedClaimCandidates(snapshot(true), options, now)).toEqual([]);
    immediate.relatedWorkId = work.id;
    expect(ownedClaimCandidates(snapshot(), options, now)).toEqual([]);
    work.acceptedAt = now;
    expect(ownedClaimCandidates(snapshot(), options, now).map((row) => row.id)).toEqual([immediate.id]);
  });
});
