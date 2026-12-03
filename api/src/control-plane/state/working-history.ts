import { sql, type SQL } from 'drizzle-orm';
import type { OwnedTableName } from './catalog.js';
import type { OwnerStateDraft } from './store.js';

const CLOSED_FEEDBACK = new Set(['resolved', 'dismissed', 'duplicate']);
const TERMINAL_RUNS = new Set(['completed', 'blocked', 'dead', 'canceled']);
const LIVE_WATCHDOGS = new Set(['watching', 'recovering', 'capacity_wait']);
const feedbackLive = `(f.status NOT IN ('resolved','dismissed','duplicate') OR EXISTS (SELECT 1 FROM feedback_pipeline p WHERE BINARY p.feedback_id=BINARY f.id AND (p.next_attempt_at IS NOT NULL OR p.lease_token IS NOT NULL OR p.delivery_state='uncertain')))`;
/** A terminal watchdog stays in owner memory only while something still reads it:
 * an unfinished run on its schedule, a work state or open quota stop naming it, or
 * a live current session on its address (`forSession` gates quota recovery on it),
 * or a schedule not yet retired (the watchdog worker deletes it once its runs ended;
 * stageRetireStoppedWatchdogSchedule). Everything else is cold history in MySQL; the
 * readers fall back to SQL. This
 * replaced "newest watchdog per address, forever", which kept one terminal row
 * (and its schedule) for every address that ever had a supervisor. */
// Correlated lookups compare `indexed_inner_column = outer COLLATE <inner collation>`.
// `BINARY a = BINARY b` (used before for mixed collations) defeats every index and
// turned each boot/retention projection into nested full scans. An explicit COLLATE
// is valid whatever the actual column collations are (all utf8mb4) and lets MySQL
// use the inner index where it matches (prod: unicode_ci; quota stops: 0900_ai_ci).
const U = 'utf8mb4_unicode_ci',
  Q = 'utf8mb4_0900_ai_ci';
const openRunOn = (scheduleId: string) =>
  `EXISTS (SELECT 1 FROM agent_schedule_runs r WHERE r.schedule_id=${scheduleId} COLLATE ${U} AND r.status NOT IN ('completed','blocked','dead','canceled'))`;
const watchdogKept = (w: string) =>
  `(${w}.status IN ('watching','recovering','capacity_wait') OR ${openRunOn(`${w}.schedule_id`)} OR EXISTS (SELECT 1 FROM agent_work_states ws WHERE ws.watchdog_id=${w}.id COLLATE ${U}) OR EXISTS (SELECT 1 FROM agent_quota_stops q WHERE q.watchdog_id=${w}.id COLLATE ${Q} AND q.state IN ('open','recovering')) OR EXISTS (SELECT 1 FROM agent_bus_addresses a JOIN agent_sessions cs ON cs.id=a.current_session_id COLLATE ${U} WHERE a.id=${w}.target_address_id COLLATE ${U} AND cs.ended_at IS NULL) OR EXISTS (SELECT 1 FROM agent_schedules ws2 WHERE ws2.id=${w}.schedule_id COLLATE ${U} AND ws2.deleted_at IS NULL))`;
const scheduleLive = `((s.deleted_at IS NULL AND (NOT EXISTS (SELECT 1 FROM agent_watchdogs w WHERE w.schedule_id=s.id COLLATE ${U}) OR EXISTS (SELECT 1 FROM agent_watchdogs w WHERE w.schedule_id=s.id COLLATE ${U} AND ${watchdogKept('w')}))) OR ${openRunOn('s.id')} OR EXISTS (SELECT 1 FROM agent_watchdogs w WHERE w.schedule_id=s.id COLLATE ${U} AND w.status IN ('watching','recovering','capacity_wait')))`;
/** SQL boot projection and the runtime projection below deliberately use the same
 * terminal sets. Unknown outcomes are retained; no age can make them terminal. */
export function domainHistoryPredicate(name: OwnedTableName): SQL | undefined {
  switch (name) {
    case 'feedbackItems':
      return sql.raw(
        `EXISTS (SELECT 1 FROM feedback_items f WHERE f.id=feedback_items.id AND ${feedbackLive})`,
      );
    case 'feedbackPipeline':
      return sql.raw(
        `EXISTS (SELECT 1 FROM feedback_items f WHERE BINARY f.id=BINARY feedback_pipeline.feedback_id AND ${feedbackLive})`,
      );
    case 'agentSchedules':
      return sql.raw(
        `EXISTS (SELECT 1 FROM agent_schedules s WHERE s.id=agent_schedules.id AND ${scheduleLive})`,
      );
    case 'agentScheduleRuns':
      return sql.raw(
        `agent_schedule_runs.status NOT IN ('completed','blocked','dead','canceled') OR (EXISTS (SELECT 1 FROM agent_schedules s WHERE s.id=agent_schedule_runs.schedule_id COLLATE ${U} AND ${scheduleLive}) AND NOT EXISTS (SELECT 1 FROM agent_schedule_runs newer WHERE newer.schedule_id=agent_schedule_runs.schedule_id AND (newer.created_at>agent_schedule_runs.created_at OR (newer.created_at=agent_schedule_runs.created_at AND newer.id>agent_schedule_runs.id))))`,
      );
    case 'agentWatchdogs':
      return sql.raw(watchdogKept('agent_watchdogs'));
    default:
      return undefined;
  }
}
export function pruneDomainHistory(draft: OwnerStateDraft, force = false): void {
  const feedbackChanged =
    force ||
    draft.table('feedbackItems') !== draft.base.table('feedbackItems') ||
    draft.table('feedbackPipeline') !== draft.base.table('feedbackPipeline');
  if (feedbackChanged) {
    const pipelines = draft.table('feedbackPipeline');
    for (const row of draft.table('feedbackItems').all()) {
      const pipeline = pipelines.get(row.id);
      if (
        CLOSED_FEEDBACK.has(row.status) &&
        !(pipeline?.nextAttemptAt || pipeline?.leaseToken || pipeline?.deliveryState === 'uncertain')
      ) {
        draft.remove('feedbackItems', row.id);
        draft.remove('feedbackPipeline', row.id);
      }
    }
  }
  if (
    !force &&
    ['agentSchedules', 'agentScheduleRuns', 'agentWatchdogs'].every((name) => {
      const table = name as 'agentSchedules' | 'agentScheduleRuns' | 'agentWatchdogs';
      return draft.table(table) === draft.base.table(table);
    })
  )
    return;
  const runs = draft.table('agentScheduleRuns').all(),
    watchdogs = draft.table('agentWatchdogs').all();
  const latestRuns = new Map<string, (typeof runs)[number]>();
  for (const run of runs) {
    const old = latestRuns.get(run.scheduleId);
    if (!old || run.createdAt > old.createdAt || (run.createdAt === old.createdAt && run.id > old.id))
      latestRuns.set(run.scheduleId, run);
  }
  // Membership sets built once over the pre-removal rows (per-row scans made every
  // commit O(schedules x (watchdogs + runs))). Same rule as the SQL boot predicate.
  const openRunSchedules = new Set(
    runs.filter((run) => !TERMINAL_RUNS.has(run.status)).map((run) => run.scheduleId),
  );
  const workRefs = new Set(
    draft
      .table('agentWorkStates')
      .all()
      .map((work) => work.watchdogId)
      .filter((id): id is string => !!id),
  );
  const stopRefs = new Set(
    draft
      .table('agentQuotaStops')
      .all()
      .filter((stop) => stop.state === 'open' || stop.state === 'recovering')
      .map((stop) => stop.watchdogId)
      .filter((id): id is string => !!id),
  );
  const addresses = draft.table('agentBusAddresses'),
    sessions = draft.table('agentSessions');
  const liveAddress = (addressId: string) => {
    const address = addresses.get(addressId);
    const session = address?.currentSessionId ? sessions.get(address.currentSessionId) : undefined;
    return !!session && !session.endedAt;
  };
  const schedules = draft.table('agentSchedules');
  const keptWatchdogs = new Set<string>(),
    watchdogBySchedule = new Map<string, (typeof watchdogs)[number]>();
  for (const row of watchdogs) {
    watchdogBySchedule.set(row.scheduleId, row);
    if (
      schedules.get(row.scheduleId)?.deletedAt === null ||
      LIVE_WATCHDOGS.has(row.status) ||
      openRunSchedules.has(row.scheduleId) ||
      workRefs.has(row.id) ||
      stopRefs.has(row.id) ||
      liveAddress(row.targetAddressId)
    )
      keptWatchdogs.add(row.id);
  }
  const retainedSchedules = new Set<string>();
  for (const row of schedules.all()) {
    const watchdog = watchdogBySchedule.get(row.id);
    if (
      (!row.deletedAt && (!watchdog || keptWatchdogs.has(watchdog.id))) ||
      openRunSchedules.has(row.id) ||
      (watchdog !== undefined && LIVE_WATCHDOGS.has(watchdog.status))
    )
      retainedSchedules.add(row.id);
    else draft.remove('agentSchedules', row.id);
  }
  for (const row of runs)
    if (
      TERMINAL_RUNS.has(row.status) &&
      (!retainedSchedules.has(row.scheduleId) || latestRuns.get(row.scheduleId)?.id !== row.id)
    )
      draft.remove('agentScheduleRuns', row.id);
  for (const row of watchdogs) if (!keptWatchdogs.has(row.id)) draft.remove('agentWatchdogs', row.id);
}
