import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  roomMemberTiming,
  roomSendDigestBody,
  roomSendSchema,
} from '../../../src/services/agent-room-chat/contracts.js';

const base = () => ({ room_id: randomUUID(), client_request_id: randomUUID(), content: 'Stop the deploy', ask_all: true });
const digest = (input: unknown) => JSON.stringify(roomSendDigestBody(roomSendSchema.parse(input)));

describe('room send delivery timing', () => {
  it('accepts immediate and after_turn and rejects anything else', () => {
    const body = base();
    expect(roomSendSchema.parse({ ...body, delivery_timing: 'immediate' }).delivery_timing).toBe('immediate');
    expect(roomSendSchema.parse({ ...body, delivery_timing: 'after_turn' }).delivery_timing).toBe('after_turn');
    expect(roomSendSchema.parse(body).delivery_timing).toBeUndefined();
    expect(roomSendSchema.safeParse({ ...body, delivery_timing: 'now' }).success).toBe(false);
  });

  it('hashes an omitted timing like explicit after_turn, and immediate differently', () => {
    const body = base();
    expect(digest({ ...body, delivery_timing: 'after_turn' })).toBe(digest(body));
    expect(digest({ ...body, delivery_timing: 'immediate' })).not.toBe(digest(body));
  });

  it('keeps the digest of a body sent before the field existed', () => {
    const body = base();
    const parsed = roomSendSchema.parse(body);
    expect(JSON.stringify(roomSendDigestBody(parsed))).toBe(JSON.stringify(parsed));
  });

  it('requests immediate only from a receiver that advertises delivery_timing_v1', () => {
    expect(roomMemberTiming('immediate', { delivery_timing_v1: true })).toBe('immediate');
    expect(roomMemberTiming('immediate', { delivery_timing_v1: false })).toBeUndefined();
    expect(roomMemberTiming('immediate', null)).toBeUndefined();
    expect(roomMemberTiming('after_turn', { delivery_timing_v1: true })).toBeUndefined();
    expect(roomMemberTiming(undefined, { delivery_timing_v1: true })).toBeUndefined();
  });

  it("asks during the turn for the fleet owner's event, unless the owner says otherwise (feedback 0cf753ef)", () => {
    const capable = { delivery_timing_v1: true };
    expect(roomMemberTiming(undefined, capable, 'owner')).toBe('immediate');
    expect(roomMemberTiming('immediate', capable, 'owner')).toBe('immediate');
    expect(roomMemberTiming('after_turn', capable, 'owner')).toBeUndefined();
    // Kimi and older wrappers get it after their turn, not never.
    expect(roomMemberTiming(undefined, { delivery_timing_v1: false }, 'owner')).toBeUndefined();
    expect(roomMemberTiming(undefined, null, 'owner')).toBeUndefined();
  });
});
