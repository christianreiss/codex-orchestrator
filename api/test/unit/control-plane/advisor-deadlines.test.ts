import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { daemonSweepObligations } from '../../../src/control-plane/streams/daemon-deadlines.js';
import {
  ADVISOR_STOP_GRACE_MS,
  ADVISOR_TURN_TIMEOUT_MINUTES,
  advisorSessionDeadline,
} from '../../../src/services/advisor-delivery.js';

const snapshot = (seed: Record<string, unknown[]>) =>
  new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 1n }, seed as unknown as StateSeed);
const accepted = '2026-12-20T10:00:00.000Z',
  stopped = '2026-12-20T11:00:00.000Z';

describe('advisor turn deadlines', () => {
  const advisor = randomUUID(),
    helper = randomUUID(),
    stopping = randomUUID();
  const session = (id: string, status: string) => ({ id, hostId: 1, status, lastActivityAt: accepted, standingName: null, sessionId: null, addressId: null });
  const state = snapshot({
    hostDaemons: [{ hostId: 1, settings: { enabled: true, max_parallel: 2, idle_minutes: 60, question_minutes: 30, expires_at: null } }],
    hostDaemonSessions: [session(advisor, 'running'), session(helper, 'running'), session(stopping, 'stopping')],
    hostDaemonOperations: [
      { id: randomUUID(), hostId: 1, sessionId: advisor, status: 'accepted', createdAt: accepted, updatedAt: accepted },
      { id: randomUUID(), hostId: 1, sessionId: helper, status: 'accepted', createdAt: accepted, updatedAt: accepted },
    ],
    advisorSessions: [
      { id: randomUUID(), daemonSessionId: advisor, status: 'open', closedAt: null, updatedAt: accepted, conversationId: null },
      { id: randomUUID(), daemonSessionId: stopping, status: 'closed', closedAt: stopped, updatedAt: stopped, conversationId: null },
    ],
  });
  const row = (id: string) => state.table('hostDaemonSessions').get(id)!;

  it('ends a running advisor turn after its timeout and a stop after its grace, and leaves other sessions alone', () => {
    expect(advisorSessionDeadline(state, row(advisor))).toEqual({
      kind: 'turn_timeout',
      at: Date.parse(accepted) + ADVISOR_TURN_TIMEOUT_MINUTES * 60_000,
    });
    expect(advisorSessionDeadline(state, row(stopping))).toEqual({ kind: 'stop_grace', at: Date.parse(stopped) + ADVISOR_STOP_GRACE_MS });
    // A remote helper may run as long as it takes.
    expect(advisorSessionDeadline(state, row(helper))).toBeNull();
  });

  it('schedules the sweep at the earliest advisor deadline', () => {
    expect(daemonSweepObligations(state, 24)).toMatchObject([
      { key: '1', dueAt: Math.min(Date.parse(accepted) + ADVISOR_TURN_TIMEOUT_MINUTES * 60_000, Date.parse(stopped) + ADVISOR_STOP_GRACE_MS) },
    ]);
  });
});
