import { describe, expect, it } from 'vitest';
import { SCHEDULE_CONFIG_BLOCKS, scheduleNeedsOperator } from '../../../src/services/schedules/attention.js';

describe('scheduleNeedsOperator (D-12)', () => {
  const on = { enabled: 1, pauseReason: null };
  it('counts a wake-up stopped after repeated failed recoveries, switched on or not', () => {
    expect(scheduleNeedsOperator({ enabled: 0, pauseReason: 'recovery_limit_reached' }, null)).toBe(true);
    expect(scheduleNeedsOperator({ enabled: 1, pauseReason: 'recovery_limit_reached' }, { status: 'done', reason: null })).toBe(true);
  });
  it('counts a switched-on wake-up whose newest run its own configuration blocked', () => {
    for (const reason of SCHEDULE_CONFIG_BLOCKS) expect(scheduleNeedsOperator(on, { status: 'blocked', reason })).toBe(true);
  });
  it('leaves out what waits or repairs itself, and what the operator switched off', () => {
    expect(scheduleNeedsOperator(on, null)).toBe(false);
    expect(scheduleNeedsOperator(on, { status: 'waiting', reason: null })).toBe(false);
    expect(scheduleNeedsOperator(on, { status: 'recovering', reason: 'native_outcome_ambiguous' })).toBe(false);
    expect(scheduleNeedsOperator(on, { status: 'blocked', reason: 'engine_disabled' })).toBe(false);
    expect(scheduleNeedsOperator({ enabled: 0, pauseReason: null }, { status: 'blocked', reason: 'schedule_host_not_persistent' })).toBe(false);
    expect(scheduleNeedsOperator({ enabled: 0, pauseReason: 'agent_gone' }, null)).toBe(false);
    expect(scheduleNeedsOperator({ enabled: 0, pauseReason: 'quota_stop_dismissed' }, null)).toBe(false);
  });
});
