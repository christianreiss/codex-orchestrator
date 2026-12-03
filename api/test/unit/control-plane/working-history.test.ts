import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OwnerStateSnapshot, OwnerStateDraft } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { pruneDomainHistory } from '../../../src/control-plane/state/working-history.js';

describe('bounded owner history projections', () => {
  it('evicts settled feedback but retains every unfinished publication and unknown work', () => {
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      feedbackItems: ['settled', 'retry', 'uncertain', 'open'].map((id) => ({
        id,
        status: id === 'open' ? 'open' : 'resolved',
      })),
      feedbackPipeline: [
        { feedbackId: 'settled', deliveryState: 'sent', nextAttemptAt: null, leaseToken: null },
        { feedbackId: 'retry', deliveryState: 'local', nextAttemptAt: '2099-01-01', leaseToken: null },
        { feedbackId: 'uncertain', deliveryState: 'uncertain', nextAttemptAt: null, leaseToken: null },
      ],
    } as unknown as StateSeed);
    const draft = new OwnerStateDraft(snapshot);
    pruneDomainHistory(draft, true);
    expect(
      draft
        .table('feedbackItems')
        .all()
        .map((row) => row.id)
        .sort(),
    ).toEqual(['open', 'retry', 'uncertain']);
    expect(draft.table('feedbackPipeline').has('settled')).toBe(false);
  });
  it('keeps terminal watchdog history only while something reads it, and never discards accepted uncertainty', () => {
    const done = Array.from({ length: 100 }, (_, n) => ({
      id: String(n).padStart(3, '0'),
      createdAt: '2026-10-24',
      status: 'completed',
    }));
    const extra = ['work', 'stop', 'live-session', 'pending-retire', 'accepted'];
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      // Retired (deleted) schedules for the bulk; `pending-retire` was kept for a run that just ended.
      agentSchedules: done
        .map((row): { id: string; deletedAt: string | null } => ({ id: row.id, deletedAt: '2026-10-24' }))
        .concat(extra.map((id) => ({ id, deletedAt: id === 'pending-retire' ? null : '2026-10-24' }))),
      agentWatchdogs: done
        .map((row) => ({ ...row, targetAddressId: 'gone', scheduleId: row.id }))
        .concat(
          extra.map((id) => ({
            id,
            createdAt: '2026-10-23',
            status: 'completed',
            targetAddressId: id === 'live-session' ? 'live' : 'gone',
            scheduleId: id,
          })),
        ),
      agentScheduleRuns: done
        .map((row) => ({ ...row, scheduleId: row.id }))
        .concat([{ id: 'accepted', createdAt: '2026-10-23', status: 'accepted', scheduleId: 'accepted' }]),
      agentWorkStates: [{ addressId: 'worker', watchdogId: 'work' }],
      agentQuotaStops: [
        { id: 'q1', state: 'recovering', watchdogId: 'stop' },
        { id: 'q2', state: 'resumed', watchdogId: '000' },
      ],
      agentBusAddresses: [
        { id: 'live', currentSessionId: 'session-live' },
        { id: 'gone', currentSessionId: 'session-ended' },
      ],
      agentSessions: [
        { id: 'session-live', endedAt: null },
        { id: 'session-ended', endedAt: '2026-10-24' },
      ],
    } as unknown as StateSeed);
    const draft = new OwnerStateDraft(snapshot);
    pruneDomainHistory(draft, true);
    const ids = (name: 'agentWatchdogs' | 'agentSchedules' | 'agentScheduleRuns') =>
      draft
        .table(name)
        .all()
        .map((row) => row.id)
        .sort();
    expect(ids('agentWatchdogs')).toEqual(['accepted', 'live-session', 'pending-retire', 'stop', 'work']);
    // A watched schedule is in memory only together with its watchdog (never mistaken for a user schedule).
    expect(ids('agentSchedules')).toEqual(['accepted', 'pending-retire']);
    expect(ids('agentScheduleRuns')).toEqual(['accepted']);
  });
});
