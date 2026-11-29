import { describe, expect, it } from 'vitest';
import { deliveryTerminal, deliveryView, type DeliveryRow } from '../../../src/services/agent-portal/delivery-view.js';

const at = '2026-11-29T12:00:00.000Z';
const row = (patch: Partial<DeliveryRow> = {}): DeliveryRow => ({
  status: 'queued',
  attempts: 0,
  nextAttemptAt: at,
  lastError: null,
  upstreamId: null,
  acceptedAt: null,
  readAt: null,
  processingAt: null,
  repliedAt: null,
  terminalReason: null,
  updatedAt: at,
  ...patch,
});
const idle = { activeTurnId: null, listening: true };
const accepted = { status: 'accepted', acceptedAt: at, upstreamId: 'turn-1' };

describe('deliveryView: one row per derivation rule, first match wins', () => {
  it.each([
    ['withdrawn', row({ status: 'canceled', terminalReason: 'withdrawn' }), idle, 'withdrawn', null],
    ['expired', row({ status: 'canceled', terminalReason: 'expired' }), idle, 'expired', null],
    ['canceled at session end', row({ status: 'canceled', terminalReason: 'session_ended' }), idle, 'failed', 'session_ended'],
    ['canceled, operator inactive', row({ status: 'canceled', terminalReason: 'operator_inactive' }), idle, 'failed', 'operator_inactive'],
    ['canceled after the attempt limit', row({ status: 'canceled', terminalReason: 'attempts_exhausted' }), idle, 'failed', 'attempts_exhausted'],
    ['canceled before 0166 (no reason)', row({ status: 'canceled' }), idle, 'failed', null],
    ['dead, refused', row({ status: 'dead', terminalReason: 'refused' }), idle, 'failed', 'refused'],
    ['dead, attempts exhausted', row({ status: 'dead', terminalReason: 'attempts_exhausted' }), idle, 'failed', 'attempts_exhausted'],
    ['dead before 0166 (no reason)', row({ status: 'dead' }), idle, 'failed', 'attempts_exhausted'],
    ['replied', row({ ...accepted, readAt: at, processingAt: at, repliedAt: at }), idle, 'replied', null],
    ['working', row({ ...accepted, readAt: at, processingAt: at }), idle, 'working', null],
    ['working without a read receipt', row({ ...accepted, processingAt: at }), idle, 'working', null],
    ['read', row({ ...accepted, readAt: at }), idle, 'read', null],
    ['delivered', row(accepted), idle, 'delivered', null],
    ['delivering', row({ status: 'leased', attempts: 1 }), idle, 'delivering', null],
    ['retrying', row({ attempts: 2, lastError: 'busy' }), idle, 'retrying', null],
    ['waiting, another turn runs', row(), { activeTurnId: 'other', listening: true }, 'waiting', 'busy'],
    ['waiting, receiver not ready', row(), { activeTurnId: null, listening: false }, 'waiting', 'receiver_not_ready'],
    ['queued', row(), idle, 'queued', null],
  ] as const)('%s', (_label, input, session, state, reason) => {
    expect(deliveryView(input, session)).toMatchObject({ state, reason });
  });

  it('prefers retrying over waiting and busy over receiver_not_ready', () => {
    expect(deliveryView(row({ attempts: 1, lastError: 'x' }), { activeTurnId: 'other', listening: false }).state).toBe('retrying');
    expect(deliveryView(row(), { activeTurnId: 'other', listening: false }).reason).toBe('busy');
  });

  it('needs a stored error before calling a queued row with attempts a retry', () => {
    expect(deliveryView(row({ attempts: 1 }), idle).state).toBe('queued');
  });

  it('carries the counters, times and retry deadline', () => {
    const next = '2026-11-29T12:00:08.000Z';
    expect(deliveryView(row({ attempts: 3, lastError: 'x', nextAttemptAt: next }), { activeTurnId: null, listening: false })).toEqual({
      state: 'retrying',
      reason: null,
      attempts: 3,
      max_attempts: 12,
      retry_at: next,
      waiting_for_receiver: true,
      accepted_at: null,
      read_at: null,
      processing_at: null,
      replied_at: null,
      updated_at: at,
    });
    expect(deliveryView(row({ ...accepted, readAt: at }), idle)).toMatchObject({ retry_at: null, accepted_at: at, read_at: at, waiting_for_receiver: false });
  });

  it('treats rows hydrated before 0166 (receipt fields absent) as unstamped', () => {
    const { readAt: _r, processingAt: _p, repliedAt: _d, terminalReason: _t, ...old } = row(accepted);
    expect(deliveryView(old, idle)).toMatchObject({ state: 'delivered', read_at: null, replied_at: null });
  });

  it('names the terminal states', () => {
    expect(['replied', 'withdrawn', 'expired', 'failed'].every((state) => deliveryTerminal({ state: state as never }))).toBe(true);
    expect(['queued', 'waiting', 'delivering', 'retrying', 'delivered', 'read', 'working'].some((state) => deliveryTerminal({ state: state as never }))).toBe(false);
  });
});
