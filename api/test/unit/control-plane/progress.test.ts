import { describe, expect, it } from 'vitest';
import {
  noteWatchdogProgress,
  startWatchdogProgress,
  watchdogProgressAt,
} from '../../../src/control-plane/progress.js';
import type { OwnerRuntime } from '../../../src/control-plane/state/runtime.js';

const owner = () => ({}) as unknown as OwnerRuntime;
const old = '2026-01-01T00:00:00Z';

describe('RAM-only watchdog progress', () => {
  it('counts a live watchdog as progressed at owner boot until it reports (no early reminder after a restart)', () => {
    const o = owner(),
      before = Date.now();
    startWatchdogProgress(o);
    const at = watchdogProgressAt(o, { id: 'w', lastProgressAt: old, status: 'watching' });
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
  });
  it('keeps the durable value for terminal watchdogs and without an owner', () => {
    const o = owner();
    startWatchdogProgress(o);
    noteWatchdogProgress(o, 'w', new Date().toISOString(), () => true);
    expect(watchdogProgressAt(o, { id: 'w', lastProgressAt: old, status: 'completed' })).toBe(old);
    expect(watchdogProgressAt(undefined, { id: 'w', lastProgressAt: old, status: 'watching' })).toBe(old);
  });
  it('only moves forward, compares instants across timestamp formats, and prunes dead entries', () => {
    const o = owner();
    startWatchdogProgress(o);
    const later = new Date(Date.now() + 60_000).toISOString();
    noteWatchdogProgress(o, 'w', later, () => true);
    noteWatchdogProgress(o, 'w', new Date(Date.now() + 1_000).toISOString(), () => true);
    expect(watchdogProgressAt(o, { id: 'w', lastProgressAt: old, status: 'watching' })).toBe(later);
    // A durable value without milliseconds that is newer still wins.
    const durable = new Date(Date.now() + 120_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    expect(watchdogProgressAt(o, { id: 'w', lastProgressAt: durable, status: 'watching' })).toBe(durable);
    for (let i = 0; i < 5000; i++) noteWatchdogProgress(o, `dead-${i}`, later, (id) => !id.startsWith('dead-'));
    expect(watchdogProgressAt(o, { id: 'w', lastProgressAt: old, status: 'watching' })).toBe(later);
  });
});
