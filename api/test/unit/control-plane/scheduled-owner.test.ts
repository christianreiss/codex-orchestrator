import { messagingMaintenanceObligations } from '../../../src/ops/maintenance-obligations.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { OwnerStateSnapshot } from '../../../src/control-plane/state/store.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { tickOwnedWatchdogs } from '../../../src/services/schedules/watchdog-owner.js';
import { tickOwnedSchedules } from '../../../src/services/schedules/owner.js';
import { watchdogObligations } from '../../../src/ops/schedule-obligations.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

function fixture(engine = 'codex', deadline = '2099-01-01T00:00:00.000Z') {
  const now = new Date().toISOString();
  const seed = {
    versions: [{ name: 'agent_messaging_enabled', version: '1', updatedAt: now }],
    hosts: [{ id: 1, status: 'active', secure: 1, engines: engine, expiresAt: null }],
    agentBusAddresses: [
      {
        id: 'target',
        hostId: 1,
        engine,
        enabled: 1,
        archivedAt: null,
        currentSessionId: 'session',
        lastUpstreamSessionId: 'native',
        continuity: 'native',
      },
    ],
    agentSessions: [
      {
        id: 'session',
        endedAt: null,
        closeRequestedAt: null,
        heartbeatAt: '2000-01-01T00:00:00.000Z',
        bridgeExpiresAt: '2000-01-01T00:00:00.000Z',
        bindingGeneration: 1,
      },
    ],
    agentSchedules: [
      { id: 'schedule', enabled: 1, deletedAt: null, nextDueAt: null, version: 1, updatedAt: now },
    ],
    agentScheduleRuns: [
      {
        id: 'run',
        scheduleId: 'schedule',
        targetAddressId: 'target',
        messageId: 'message',
        status: 'accepted',
        persistent: 1,
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
    agentBusMessages: [
      {
        id: 'message',
        status: 'accepted',
        acceptedAt: now,
        taskResultStatus: null,
        cancelRequestedAt: null,
        lastErrorCode: null,
      },
    ],
    agentWatchdogs: [
      {
        id: 'watchdog',
        targetAddressId: 'target',
        nativeSessionId: 'native',
        sessionId: 'session',
        scheduleId: 'schedule',
        status: 'watching',
        deadlineAt: deadline,
        version: 1,
        quotaAccountId: null,
        messageId: 'message',
      },
    ],
  };
  const memory = memoryOwner(seed);
  return { ...memory, select: vi.spyOn(memory.fake, 'select'), update: vi.spyOn(memory.fake, 'update') };
}
describe('owned scheduled recovery', () => {
  it('does not time out leased or accepted connection-owned executions', () => {
    const snapshot = new OwnerStateSnapshot({ epoch: randomUUID(), sequence: 0n }, {
      agentBusMessages: ['leased', 'accepted'].map((status) => ({
        id: status,
        status,
        ownershipMode: 'connection',
        expiresAt: '2000-01-01T00:00:00.000Z',
        leaseUntil: null,
        updatedAt: '2000-01-01T00:00:00.000Z',
      })),
    } as unknown as StateSeed);
    expect(
      messagingMaintenanceObligations(snapshot, {
        heldWorkGoneAt: () => null,
        sessionConnected: () => false,
        receiverConnected: () => false,
        revision: () => '1',
        conferenceHasPendingDeliveries: () => false,
      }),
    ).toEqual([]);
  });
  it.each(['codex', 'claude', 'grok', 'kimi'])(
    'does not restart %s work because transport and bootstrap credentials are stale',
    async (engine) => {
      const f = fixture(engine);
      for (let index = 0; index < 100; index++) await tickOwnedWatchdogs(f.db);
      expect(f.select).not.toHaveBeenCalled();
      expect(f.update).not.toHaveBeenCalled();
      expect(watchdogObligations(f.state.snapshot(), () => false, 'detached').map((row) => row.key)).toEqual([
        'input',
        'deadline:watchdog',
      ]);
      await tickOwnedSchedules(f.db, testKeyring());
      expect(f.state.snapshot().table('agentScheduleRuns').get('run')?.status).toBe('accepted');
      expect(f.update).not.toHaveBeenCalled();
      f.close();
    },
  );
  it('keeps a watchdog run accepted when its wake ended ambiguous at a usage limit', async () => {
    const f = fixture('claude');
    await mutateOwnerState(f.owner, {
      kind: 'test.capacity',
      payload: {},
      prepare(context) {
        stageUpdate(context, 'agentBusMessages', 'message', { status: 'ambiguous', lastErrorCode: 'schedule_capacity' });
        stageUpdate(context, 'agentScheduleRuns', 'run', {
          quotaRecovery: {
            account_id: 1,
            window: 'short',
            native_session_id: 'native',
            reset_at: '2099-01-01T00:00:00.000Z',
            attempts: 0,
            attempt_at: null,
          },
        });
        return null;
      },
    });
    await tickOwnedSchedules(f.db, testKeyring());
    // The watchdog owns its recovery: no fresh wake from the schedule.
    expect(f.state.snapshot().table('agentScheduleRuns').get('run')).toMatchObject({
      status: 'accepted',
      lastError: 'schedule_capacity',
      messageId: 'message',
    });
    expect(f.state.snapshot().table('agentBusMessages').all()).toHaveLength(1);
    f.close();
  });
  it('enforces an actual watchdog deadline without making accepted execution retryable', async () => {
    const f = fixture('codex', '2000-01-01T00:00:00.000Z');
    await tickOwnedWatchdogs(f.db);
    expect(f.state.snapshot().table('agentWatchdogs').get('watchdog')?.status).toBe('expired');
    expect(f.state.snapshot().table('agentSchedules').get('schedule')?.enabled).toBe(0);
    expect(f.state.snapshot().table('agentScheduleRuns').get('run')?.status).toBe('accepted');
    expect(f.state.snapshot().table('agentBusMessages').get('message')?.status).toBe('accepted');
    f.close();
  });
});
