import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { mutateOwnedSchedule, tickOwnedSchedules } from '../../../src/services/schedules/owner.js';
import {
  NATIVE_SESSION_UNKNOWN_MESSAGE,
  REPLACED_BY_UPDATE,
  nextDueAfterReplacement,
  runPolicyChanged,
  runReplaceable,
} from '../../../src/services/schedules/pending-runs.js';
import { retryClientMessageId } from '../../../src/services/schedules/recovery.js';
import { supervisorFixture } from '../../helpers/supervisor.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const MINUTE = 60_000,
  HOUR = 60 * MINUTE;

/**
 * Feedback 4a9452a0: an interval schedule whose first run waits, ordinary,
 * for a receiver that never comes back. The address is a resting agent on a
 * persistent host, so a persistent run could resume it.
 */
function waitingSchedule(
  options: { run?: Record<string, unknown>; message?: Record<string, unknown>; nativeKnown?: boolean } = {},
) {
  const keyring = testKeyring(),
    target = { addressId: randomUUID(), native: randomUUID(), name: 'Daniele' },
    prompt = encrypt('Wake up and check the queue.', keyring),
    now = new Date().toISOString();
  const f = supervisorFixture('claude', {
    agentBusAddresses: [
      {
        id: target.addressId,
        address: `agent:${target.addressId}`,
        hostId: 94251,
        engine: 'claude',
        username: 'root',
        cwd: '/repo',
        launchName: target.name,
        enabled: 1,
        archivedAt: null,
        // The spawned -p session has ended: nothing receives ordinary mail.
        currentSessionId: null,
        lastUpstreamSessionId: options.nativeKnown === false ? null : target.native,
        bindingGeneration: 1,
        continuity: options.nativeKnown === false ? 'reset' : 'native',
        adapterCapabilities: { execution_contract_version: 2 },
        readiness: 'resumable',
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
    agentSchedules: [
      {
        id: 'schedule',
        name: 'Standing wake',
        targetAddressId: target.addressId,
        // The fake database returns whole rows to column-aliased selects.
        promptEnc: prompt,
        encrypted: prompt,
        prompt,
        kind: 'interval',
        atTime: null,
        cronExpression: null,
        intervalMinutes: 15,
        timezone: 'Europe/Berlin',
        enabled: 1,
        persistent: 0,
        progressTimeoutSeconds: null,
        maxRecoveryAttempts: null,
        // Minting the waiting run moved it on; that time has passed meanwhile.
        nextDueAt: at(-MINUTE),
        pauseReason: null,
        version: 1,
        deletedAt: null,
        createdBy: 'test',
        updatedBy: 'test',
        createdAt: at(-20 * MINUTE),
        updatedAt: at(-20 * MINUTE),
      },
    ],
    agentScheduleRuns: [
      {
        id: 'stale',
        scheduleId: 'schedule',
        targetAddressId: target.addressId,
        promptEnc: prompt,
        encrypted: prompt,
        persistent: 0,
        progressTimeoutSeconds: null,
        retrySeconds: 900,
        maxRecoveryAttempts: null,
        dueAt: at(-16 * MINUTE),
        nextAttemptAt: at(-16 * MINUTE),
        quotaRecovery: null,
        warningAt: null,
        status: 'waiting',
        messageId: null,
        recoveryCount: 0,
        lastError: null,
        createdAt: at(-16 * MINUTE),
        updatedAt: at(-16 * MINUTE),
        ...options.run,
      },
    ],
    agentBusMessages: options.message ? [options.message] : [],
  } as unknown as StateSeed);
  closers.push(f.close);
  return { ...f, target };
}
const runs = (f: ReturnType<typeof waitingSchedule>) =>
  f.state.snapshot().table('agentScheduleRuns').by('scheduleId', 'schedule');
const schedule = (f: ReturnType<typeof waitingSchedule>) =>
  f.state.snapshot().table('agentSchedules').get('schedule')!;

describe('pending schedule runs (feedback 4a9452a0)', () => {
  it('a waiting ordinary run blocks every later tick while nothing receives it', async () => {
    const f = waitingSchedule();
    for (let index = 0; index < 3; index++) await tickOwnedSchedules(f.db, f.keyring);
    expect(runs(f).map((run) => [run.id, run.status])).toEqual([['stale', 'waiting']]);
  });

  it('switching to persistent replaces the waiting run and the next tick resumes the agent', async () => {
    const f = waitingSchedule();
    await mutateOwnedSchedule(f.db, f.keyring, 'update', 'schedule', 'agent:test', {
      persistent: true,
      progress_timeout_seconds: 600,
    }, 1);
    const stale = f.state.snapshot().table('agentScheduleRuns').get('stale')!;
    expect(stale).toMatchObject({ status: 'canceled', lastError: REPLACED_BY_UPDATE, persistent: 0 });
    expect(schedule(f)).toMatchObject({ persistent: 1, version: 2 });
    expect(Date.parse(schedule(f).nextDueAt!)).toBeLessThanOrEqual(Date.now());

    await tickOwnedSchedules(f.db, f.keyring);
    const fresh = runs(f).find((run) => run.id !== 'stale')!;
    expect(fresh).toMatchObject({ persistent: 1, progressTimeoutSeconds: 600, status: 'queued' });
    expect(fresh.dueAt).not.toBe(stale.dueAt);
    expect(f.state.snapshot().table('agentBusMessages').get(fresh.messageId!)?.status).toBe('queued');
    expect(Date.parse(schedule(f).nextDueAt!)).toBeGreaterThan(Date.now());
  });

  it('an update that leaves the run policy alone keeps the pending run', async () => {
    const f = waitingSchedule();
    await mutateOwnedSchedule(f.db, f.keyring, 'update', 'schedule', 'agent:test', { name: 'Renamed wake' }, 1);
    expect(runs(f).map((run) => [run.id, run.status])).toEqual([['stale', 'waiting']]);
  });

  it('keeps a delivery that is being handed over', async () => {
    const f = waitingSchedule({
      run: { status: 'leased', messageId: 'leased-message' },
      message: { id: 'leased-message', status: 'leased', acceptedAt: null, taskResultStatus: null, lastErrorCode: null },
    });
    await mutateOwnedSchedule(f.db, f.keyring, 'update', 'schedule', 'agent:test', {
      persistent: true,
      progress_timeout_seconds: 600,
    }, 1);
    expect(f.state.snapshot().table('agentScheduleRuns').get('stale')?.status).toBe('leased');
    expect(f.state.snapshot().table('agentBusMessages').get('leased-message')?.status).toBe('leased');
  });

  it.each(['ambiguous', 'dead', 'expired'])(
    'settles a wake whose accepted execution ended %s without a result instead of pinning it',
    async (status) => {
      const f = waitingSchedule({
        run: { status: 'accepted', messageId: 'ended', persistent: 1, progressTimeoutSeconds: 600 },
        message: {
          id: 'ended',
          status,
          acceptedAt: at(-10 * MINUTE),
          taskResultStatus: null,
          lastErrorCode: 'relay_instance_lost',
        },
      });
      await tickOwnedSchedules(f.db, f.keyring);
      // Settled, not re-driven: the execution is never repeated.
      expect(f.state.snapshot().table('agentScheduleRuns').get('stale')).toMatchObject({
        status,
        lastError: 'relay_instance_lost',
      });
      expect(f.state.snapshot().table('agentBusMessages').get('ended')?.status).toBe(status);
      // The schedule's own due time wakes the agent again.
      await tickOwnedSchedules(f.db, f.keyring);
      expect(runs(f).filter((run) => run.id !== 'stale')).toHaveLength(1);
    },
  );

  const quotaRecovery = (resetAt: string) => ({
    account_id: 1,
    window: 'short',
    native_session_id: 'native',
    reset_at: resetAt,
    attempts: 0,
    attempt_at: null,
    stop_id: null,
  });

  it.each([
    ['schedule_capacity', null],
    ['relay_instance_lost', 2 * HOUR],
  ] as const)(
    'waits to run a persistent wake again whose accepted turn ended ambiguous with capacity evidence (%s)',
    async (code, resetIn) => {
      const f = waitingSchedule({
        run: {
          status: 'accepted',
          messageId: 'ended',
          persistent: 1,
          progressTimeoutSeconds: 600,
          quotaRecovery: resetIn === null ? null : quotaRecovery(at(resetIn)),
        },
        message: { id: 'ended', status: 'ambiguous', acceptedAt: at(-10 * MINUTE), taskResultStatus: null, lastErrorCode: code },
      });
      await tickOwnedSchedules(f.db, f.keyring);
      expect(f.state.snapshot().table('agentScheduleRuns').get('stale')).toMatchObject({
        status: 'capacity_wait',
        lastError: code,
        recoveryCount: 0,
        messageId: 'ended',
      });
      // Nothing is queued before the retry is due.
      expect(f.state.snapshot().table('agentBusMessages').all()).toHaveLength(1);
      expect(f.state.snapshot().table('agentBusMessages').get('ended')?.status).toBe('ambiguous');
    },
  );

  it.each([
    ['dead at the limit', 'dead', 'schedule_capacity', 1, null],
    ['expired at the limit', 'expired', 'schedule_capacity', 1, null],
    ['an ordinary wake ambiguous at the limit', 'ambiguous', 'schedule_capacity', 0, null],
    ['dead with a recorded reset ahead', 'dead', 'native_start_failed_after_accept', 1, 2 * HOUR],
    ['ambiguous with a recorded reset that had passed', 'ambiguous', 'relay_instance_lost', 1, -HOUR],
  ] as const)(
    'keeps settling an accepted wake instead of running it again: %s',
    async (_case, status, code, persistent, resetIn) => {
      const f = waitingSchedule({
        run: {
          status: 'accepted',
          messageId: 'ended',
          persistent,
          progressTimeoutSeconds: persistent ? 600 : null,
          quotaRecovery: resetIn === null ? null : quotaRecovery(at(resetIn)),
        },
        message: { id: 'ended', status, acceptedAt: at(-10 * MINUTE), taskResultStatus: null, lastErrorCode: code },
      });
      await tickOwnedSchedules(f.db, f.keyring);
      expect(f.state.snapshot().table('agentScheduleRuns').get('stale')).toMatchObject({
        status,
        lastError: code,
        recoveryCount: 0,
        messageId: 'ended',
      });
      expect(f.state.snapshot().table('agentBusMessages').all()).toHaveLength(1);
    },
  );

  it('explains when a spawned agent can get a persistent schedule', async () => {
    const f = waitingSchedule({ nativeKnown: false });
    await expect(
      mutateOwnedSchedule(f.db, f.keyring, 'update', 'schedule', 'agent:test', {
        persistent: true,
        progress_timeout_seconds: 600,
      }, 1),
    ).rejects.toThrow(NATIVE_SESSION_UNKNOWN_MESSAGE);
    expect(NATIVE_SESSION_UNKNOWN_MESSAGE).toMatch(/first turn ends/);
    expect(f.state.snapshot().table('agentScheduleRuns').get('stale')?.status).toBe('waiting');
  });
});

describe('pending-run decisions', () => {
  const policy = { persistent: false, progress_timeout_seconds: null, max_recovery_attempts: null, prompt: 'x' };
  it('notices every snapshotted field', () => {
    expect(runPolicyChanged(policy, { ...policy })).toBe(false);
    expect(runPolicyChanged(policy, { ...policy, progress_timeout_seconds: undefined })).toBe(false);
    expect(runPolicyChanged(policy, { ...policy, persistent: true })).toBe(true);
    expect(runPolicyChanged(policy, { ...policy, progress_timeout_seconds: 600 })).toBe(true);
    expect(runPolicyChanged(policy, { ...policy, max_recovery_attempts: 3 })).toBe(true);
    expect(runPolicyChanged(policy, { ...policy, prompt: 'y' })).toBe(true);
  });
  it('replaces only runs nothing executes', () => {
    expect(runReplaceable({ status: 'waiting' }, null)).toBe(true);
    expect(runReplaceable({ status: 'queued' }, { status: 'queued' })).toBe(true);
    expect(runReplaceable({ status: 'recovering' }, { status: 'expired' })).toBe(true);
    expect(runReplaceable({ status: 'capacity_wait' }, { status: 'failed' })).toBe(true);
    expect(runReplaceable({ status: 'queued' }, { status: 'leased' })).toBe(false);
    expect(runReplaceable({ status: 'queued' }, { status: 'reboot_hold' })).toBe(false);
    expect(runReplaceable({ status: 'leased' }, { status: 'leased' })).toBe(false);
    expect(runReplaceable({ status: 'accepted' }, { status: 'ambiguous' })).toBe(false);
    expect(runReplaceable({ status: 'completed' }, null)).toBe(false);
  });
  it('gives each fresh retry wake of a run its own client id that fits the bus column', () => {
    const run = randomUUID(),
      first = retryClientMessageId(run, 1);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(retryClientMessageId(run, 1)).toBe(first);
    // The first wake uses the run id itself; (sender, client id) is unique on the bus.
    expect(new Set([run, first, retryClientMessageId(run, 2), retryClientMessageId(randomUUID(), 1)]).size).toBe(4);
  });
  it('makes the replacement due at once, never at a replaced run time', () => {
    const now = '2026-12-09T10:00:00.000Z';
    expect(nextDueAfterReplacement('2026-12-09T10:09:00.000Z', now)).toBe(now);
    expect(nextDueAfterReplacement(null, now)).toBe(now);
    expect(nextDueAfterReplacement('2026-12-09T09:55:00.000Z', now)).toBe('2026-12-09T09:55:00.000Z');
  });
});
