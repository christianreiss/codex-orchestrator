import { describe, expect, it } from 'vitest';
import * as schema from '../../../../src/db/schema.js';
import type { Env } from '../../../../src/env.js';
import { createDbFake } from '../../../helpers/db-fake.js';
import {
  deliveryHint,
  deliveryReceiptFields,
  recipientSnapshot,
  stuckClaimGate,
  STUCK_CLAIM_GATE_SECONDS,
} from '../../../../src/services/agent-messaging/presence-feedback.js';
import { heldWorkEvidence } from '../../../../src/services/agent-messaging/held-work.js';

describe('send receipt delivery hint', () => {
  it('names a claim gate closed longer than two minutes (feedback f2b100b0)', () => {
    const gate = { state: 'thread_other', seconds: 867 };
    expect(deliveryHint('listening', { claimGate: gate })).toContain('claim gate has been thread_other for 867s');
    expect(deliveryReceiptFields('listening', { claimGate: gate })).toMatchObject({
      recipient_presence: 'listening',
      recipient_claim_gate: 'thread_other',
      recipient_claim_gate_seconds: 867,
    });
  });

  it('keeps the ready hint for admitting or young gates', () => {
    const ready = deliveryHint('listening');
    for (const gate of [
      { state: 'open', seconds: 9000 },
      { state: 'work_active', seconds: 9000 },
      { state: 'unknown', seconds: 9000 },
      { state: 'held_delivery', seconds: STUCK_CLAIM_GATE_SECONDS },
    ]) {
      expect(stuckClaimGate(gate)).toBeNull();
      expect(deliveryHint('listening', { claimGate: gate })).toBe(ready);
      expect(deliveryReceiptFields('listening', { claimGate: gate })).not.toHaveProperty('recipient_claim_gate');
    }
    // A gate only qualifies a listening recipient.
    expect(deliveryReceiptFields('online', { claimGate: { state: 'thread_other', seconds: 900 } })).not.toHaveProperty(
      'recipient_claim_gate',
    );
  });

  it('says when no daemon relay can resume an idle daemon helper (feedback f4b31207)', () => {
    for (const presence of ['offline', 'resumable'] as const) {
      const missing = deliveryReceiptFields(presence, { daemonRelay: 'missing' });
      expect(missing.recipient_daemon_relay).toBe('missing');
      expect(missing.delivery_hint).toContain('no daemon relay is connected');
      expect(missing.delivery_hint).not.toContain('may resume');
      const connected = deliveryReceiptFields(presence, { daemonRelay: 'connected' });
      expect(connected.recipient_daemon_relay).toBe('connected');
      expect(connected.delivery_hint).toBe(deliveryHint(presence));
    }
    expect(deliveryHint('offline')).toContain('a background worker may resume');
    expect(deliveryReceiptFields('listening', { daemonRelay: 'missing' })).not.toHaveProperty('recipient_daemon_relay');
  });

  it('says a new request waits behind accepted work, ahead of the gate hint (feedback 9af50590)', () => {
    const gate = { state: 'thread_other', seconds: 808 };
    const same = deliveryReceiptFields('listening', { claimGate: gate, heldWork: { seconds: 900, sameSender: true, messageId: 'r1' } });
    expect(same).toMatchObject({
      recipient_claim_gate: 'thread_other',
      recipient_held_work: { held_seconds: 900, same_sender: true, message_id: 'r1' },
    });
    expect(same.delivery_hint).toContain('holds accepted work from you (r1) since 900s');
    expect(same.delivery_hint).toContain("only after that work's result is stored, with no deadline");
    expect(same.delivery_hint).toContain('agent_send with delivery_class coordination, or agent_reply in an open conversation');
    expect(same.delivery_hint).not.toContain('claim gate');
    const other = deliveryReceiptFields('listening', { claimGate: { state: 'work_active', seconds: 9000 },
      heldWork: { seconds: 5, sameSender: false } });
    expect(other.recipient_held_work).toEqual({ held_seconds: 5, same_sender: false });
    expect(other.delivery_hint).not.toContain('from you');
    expect(other.delivery_hint).not.toContain('ready to receive');
    // Only a listening recipient: offline, disabled and not-ready hints name a more basic blocker.
    for (const presence of ['online', 'offline', 'resumable', 'disabled'] as const) {
      const fields = deliveryReceiptFields(presence, { heldWork: { seconds: 5, sameSender: true, messageId: 'r1' } });
      expect(fields).not.toHaveProperty('recipient_held_work');
      expect(fields.delivery_hint).toBe(deliveryHint(presence));
    }
  });

  it('finds held work only for a queued work message and never the message itself', () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    const row = (id: string, changes: Record<string, unknown> = {}) => ({ id, kind: 'request', workKind: 'request',
      status: 'accepted', senderAddressId: 'a', acceptedAt: '2026-12-04T11:50:00Z', presentedAt: null,
      updatedAt: '2026-12-04T11:59:00Z', ...changes });
    const rows = [
      row('newer', { acceptedAt: '2026-12-04T11:55:00Z' }),
      row('held'),
      row('info', { kind: 'message', workKind: null, status: 'leased', acceptedAt: null, updatedAt: '2026-12-04T11:00:00Z' }),
      row('done', { status: 'completed', acceptedAt: '2026-12-04T10:00:00Z' }),
    ];
    const request = row('new', { status: 'queued', acceptedAt: null });
    expect(heldWorkEvidence(rows, request, now)).toEqual({ seconds: 600, sameSender: true, messageId: 'held' });
    expect(heldWorkEvidence(rows, { ...request, senderAddressId: 'b' }, now)).toEqual({ seconds: 600, sameSender: false });
    expect(heldWorkEvidence(rows, { ...request, kind: 'message', workKind: null }, now)).toBeUndefined();
    expect(heldWorkEvidence(rows, { ...request, status: 'accepted' }, now)).toBeUndefined();
    expect(heldWorkEvidence([row('new')], request, now)).toBeUndefined();
    expect(heldWorkEvidence(rows, undefined, now)).toBeUndefined();
  });

  it('adds held work to a legacy (non-owner) send receipt too', async () => {
    const now = new Date();
    const address = { id: 't', currentSessionId: 's', enabled: 1, readiness: 'ready', archivedAt: null,
      receiveHeartbeatAt: now.toISOString(), lastUpstreamSessionId: null } as unknown as schema.AgentBusAddress;
    const held = { id: 'held', targetAddressId: 't', senderAddressId: 'a', kind: 'request', workKind: 'request',
      status: 'accepted', acceptedAt: new Date(now.getTime() - 60_000).toISOString(), presentedAt: null,
      updatedAt: now.toISOString() };
    const db = createDbFake(new Map<unknown, Record<string, unknown>[]>([
      [schema.agentSessions, [{ id: 's', heartbeatAt: now.toISOString(), endedAt: null, receiver: null }]],
      [schema.agentBusMessages, [held]],
    ]));
    const env = { AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS: 60 } as Env;
    const request = { ...held, id: 'new', status: 'queued', acceptedAt: null } as unknown as schema.AgentBusMessage;
    const receipt = await recipientSnapshot(db as never, address, env, now, 'after_turn', request);
    expect(receipt).toMatchObject({ recipient_presence: 'listening',
      recipient_held_work: { held_seconds: 60, same_sender: true, message_id: 'held' } });
    expect(receipt.delivery_hint).toContain('holds accepted work from you (held)');
    const information = await recipientSnapshot(db as never, address, env, now, 'after_turn',
      { ...request, kind: 'message', workKind: null } as schema.AgentBusMessage);
    expect(information).not.toHaveProperty('recipient_held_work');
    expect(information.delivery_hint).toBe(deliveryHint('listening'));
  });
});
