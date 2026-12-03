-- Terminal watchdog history leaves owner memory (control-plane/state/working-history.ts).
-- 1. Indexes for the reference checks the boot projection now makes per watchdog.
-- 2. Retire the schedules of already stopped watchdogs whose runs have all ended:
--    they were only paused, never deleted, so every address that ever had a
--    supervisor stayed pinned against history retention (and loaded into memory).
--    Stops from now on do this themselves (stageRetireStoppedWatchdogSchedule).
-- Idempotent: indexes are added only when missing; the backfill only touches
-- schedules with deleted_at IS NULL.

SET @needs_work_watchdog_index := (
  SELECT COUNT(*) = 0 FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'agent_work_states'
     AND INDEX_NAME = 'idx_agent_work_watchdog'
);
SET @work_watchdog_ddl := IF(
  @needs_work_watchdog_index,
  'ALTER TABLE agent_work_states ADD INDEX idx_agent_work_watchdog (watchdog_id), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE add_work_watchdog_index FROM @work_watchdog_ddl;
EXECUTE add_work_watchdog_index;
DEALLOCATE PREPARE add_work_watchdog_index;

SET @needs_quota_stop_watchdog_index := (
  SELECT COUNT(*) = 0 FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'agent_quota_stops'
     AND INDEX_NAME = 'idx_agent_quota_stop_watchdog'
);
SET @quota_stop_watchdog_ddl := IF(
  @needs_quota_stop_watchdog_index,
  'ALTER TABLE agent_quota_stops ADD INDEX idx_agent_quota_stop_watchdog (watchdog_id), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE add_quota_stop_watchdog_index FROM @quota_stop_watchdog_ddl;
EXECUTE add_quota_stop_watchdog_index;
DEALLOCATE PREPARE add_quota_stop_watchdog_index;

UPDATE agent_schedules s
  JOIN agent_watchdogs w ON w.schedule_id = s.id COLLATE utf8mb4_unicode_ci
   SET s.deleted_at = w.updated_at,
       s.updated_at = w.updated_at
 WHERE s.deleted_at IS NULL
   AND w.status IN ('completed', 'disabled', 'expired', 'blocked')
   AND NOT EXISTS (
     SELECT 1 FROM agent_schedule_runs r
      WHERE r.schedule_id = s.id COLLATE utf8mb4_unicode_ci
        AND r.status IN ('waiting', 'queued', 'leased', 'accepted', 'recovering', 'capacity_wait')
   );
