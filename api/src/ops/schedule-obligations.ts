import { createHash } from 'node:crypto';
import { semanticTableToken, type OwnerStateSnapshot } from '../control-plane/state/store.js';
import type { OwnedTableName, StateRow } from '../control-plane/state/catalog.js';
import type { OwnerWorkObligation } from './owner-worker.js';
import { SCHEDULE_TARGET_GRACE_SECONDS } from '../services/schedules/staleness.js';

export const SCHEDULE_TABLES = [
  'versions',
  'hosts',
  'hostDaemons',
  'agentSchedules',
  'agentScheduleRuns',
  'agentWatchdogs',
  'agentBusAddresses',
  'agentSessions',
  'agentBusMessages',
  'agentPrompts',
  'providerAccounts',
  'chatgptUsageSnapshots',
  'claudeUsageSnapshots',
  'grokUsageSnapshots',
  'kimiUsageSnapshots',
  'quotaEmulationStates',
] as const satisfies readonly OwnedTableName[];
const active = new Set(['waiting', 'queued', 'leased', 'accepted', 'recovering', 'capacity_wait']);
const dependencyViewTokens = new WeakMap<object, string>();
let nextDependencyViewToken = 0n;
/** Views are immutable and reused across commits until their table changes.
 * These process-local tokens are invalidation hints, not content digests. Include
 * the owner epoch so durable command IDs derived from them cannot replay a prior
 * owner's result after restart. An identical replacement may conservatively wake
 * work again; unrelated table commits do not change its dependency revision. */
export function dependencyRevision(snapshot: OwnerStateSnapshot, tables: readonly OwnedTableName[]): string {
  const tokens = tables.map((table) => {
    // Observation-only writes (heartbeats, contact times) keep the token: they
    // must not re-run every scan that depends on these tables.
    const view = semanticTableToken(snapshot, table);
    let token = dependencyViewTokens.get(view);
    if (token === undefined) {
      token = (++nextDependencyViewToken).toString(10);
      dependencyViewTokens.set(view, token);
    }
    return [table, token];
  });
  return createHash('sha256')
    .update(JSON.stringify([snapshot.revision.epoch, tokens]))
    .digest('hex');
}
/** Input changes and business deadlines are separate obligations: observing an input
 * never suppresses its later deadline. Domain handlers must avoid no-op writes. */
export function scheduleObligations(
  snapshot: OwnerStateSnapshot,
  presenceRevision = '',
): OwnerWorkObligation[] {
  const revision = `${dependencyRevision(snapshot, SCHEDULE_TABLES)}:${presenceRevision}`;
  const result: OwnerWorkObligation[] = [];
  const add = (key: string, value: string | null | undefined, delay = 0) => {
    const dueAt = value ? Date.parse(value) + delay : NaN;
    if (Number.isFinite(dueAt)) result.push({ key, dueAt, revision });
  };
  // One pass per table, not one per schedule: this runs on every owner-state change.
  const runsBySchedule = new Map<string, Array<Readonly<StateRow<'agentScheduleRuns'>>>>();
  for (const run of snapshot.table('agentScheduleRuns').all()) {
    const group = runsBySchedule.get(run.scheduleId);
    if (group) group.push(run);
    else runsBySchedule.set(run.scheduleId, [run]);
  }
  const watchedSchedules = new Set(snapshot.table('agentWatchdogs').all().map((row) => row.scheduleId));
  // The schedules handler is one global tick whatever obligation it runs for, so
  // input changes are a single obligation. One per schedule ran the same global
  // tick N times after every commit, and each tick's own commit restarted it.
  let input = false;
  for (const schedule of snapshot.table('agentSchedules').all()) {
    if (schedule.deletedAt) continue;
    const runs = runsBySchedule.get(schedule.id) ?? [];
    const liveRuns = runs.filter((run) => active.has(run.status));
    if (schedule.enabled || liveRuns.length) input = true;
    if (schedule.enabled && !liveRuns.length) add(`due:${schedule.id}`, schedule.nextDueAt);
    for (const run of liveRuns) {
      if (['waiting', 'recovering', 'capacity_wait'].includes(run.status))
        add(`retry:${run.id}`, run.nextAttemptAt);
    }
    if (watchedSchedules.has(schedule.id)) continue;
    const grace = SCHEDULE_TARGET_GRACE_SECONDS * 1000;
    if (schedule.kind === 'once' && schedule.nextDueAt === null && !liveRuns.length) {
      const last =
        runs
          .map((row) => row.updatedAt)
          .sort()
          .at(-1) ?? schedule.updatedAt;
      add(`retire:${schedule.id}`, last, grace);
    }
    const target = snapshot.addresses.get(schedule.targetAddressId);
    if (!schedule.enabled || (schedule.persistent && target && !target.archivedAt)) continue;
    const session = target?.currentSessionId ? snapshot.sessions.get(target.currentSessionId) : undefined;
    const since = !target
      ? new Date(0).toISOString()
      : (target.archivedAt ??
        (session?.endedAt
          ? [session.endedAt, target.lastSeenAt].sort().at(-1)!
          : session
            ? null
            : target.lastSeenAt));
    add(`gone:${schedule.id}`, since, grace);
  }
  if (input) result.unshift({ key: 'input', dueAt: 0, revision });
  return result;
}
export function watchdogObligations(
  snapshot: OwnerStateSnapshot,
  _sessionConnected: (id: string, binding: number) => boolean,
  presenceRevision: string,
): OwnerWorkObligation[] {
  const revision = `${dependencyRevision(snapshot, SCHEDULE_TABLES)}:${presenceRevision}`;
  const live = snapshot
    .table('agentWatchdogs')
    .all()
    .filter((row) => ['watching', 'recovering', 'capacity_wait'].includes(row.status));
  // Socket silence is uncertainty, never proof authorizing another native execution.
  // The watchdogs handler is one global tick: a single input obligation, as above.
  return live.length
    ? [
        { key: 'input', dueAt: 0, revision },
        ...live.map((row) => ({ key: `deadline:${row.id}`, dueAt: Date.parse(row.deadlineAt), revision })),
      ]
    : [];
}
