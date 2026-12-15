-- Plans (card #2, P5): operator coordinator assignment.
--
-- coordinator_assignment: set by POST /admin/plans/:id/coordinator. JSON
-- {address_id, by, at, reason?}. While it is set, only that agent address may
-- take coordination with plan_coordinate (also from a connected coordinator),
-- and the take-over consumes it. The assignment command revokes every active
-- hand-off itself, because a same-address rotation keeps them. NULL means no
-- assignment is pending. Idempotent: the column is added behind an
-- information_schema guard.

SET @plan_assignment_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'plans' AND COLUMN_NAME = 'coordinator_assignment'
);
SET @plan_assignment_ddl = IF(@plan_assignment_exists = 0,
  'ALTER TABLE plans ADD COLUMN coordinator_assignment JSON NULL AFTER coordinator_detached_at',
  'DO 0');
PREPARE plan_assignment_statement FROM @plan_assignment_ddl;
EXECUTE plan_assignment_statement;
DEALLOCATE PREPARE plan_assignment_statement;
