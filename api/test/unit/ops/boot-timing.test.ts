import { describe, expect, it } from 'vitest';
import { BootTimer, StepClock } from '../../../src/ops/boot-timing.js';

describe('boot timing', () => {
  it('measures each phase from the previous one, the first from the process start', () => {
    let now = 850;
    const timer = new BootTimer(() => now);
    timer.lap('process load');
    now += 12.4;
    timer.lap('owner lock');
    now += 30_000.6;
    timer.lap('hydration');
    now += 3;
    timer.lap('listen');
    timer.hydration([
      ['agentBusMessages', 9000],
      ['versions', 2],
      ['room unread counts', 15000],
      ['hosts', 40],
    ]);
    expect(timer.summary(2)).toEqual({
      total_ms: 30866,
      phases_ms: { 'process load': 850, 'owner lock': 12, hydration: 30001, listen: 3 },
      hydration_slowest_ms: { 'room unread counts': 15000, agentBusMessages: 9000 },
    });
    expect(timer.line()).toBe(
      'boot took 30866 ms: process load=850 owner lock=12 hydration=30001 listen=3; slowest hydration steps (ms): room unread counts=15000 agentBusMessages=9000 hosts=40 versions=2',
    );
  });

  it('starts a step clock at its creation', () => {
    let now = 100;
    const clock = new StepClock(() => now);
    now = 107;
    clock.lap('a');
    expect(clock.steps).toEqual([['a', 7]]);
  });
});
