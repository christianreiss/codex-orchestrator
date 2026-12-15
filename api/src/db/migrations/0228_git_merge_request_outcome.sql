-- Git Director: keep the decided verdict apart from how the request ended.
--
-- Until now `verdict` carried both: it held allow / wait / deny while a request
-- was open, then every terminal path overwrote it with `expired` or `withdrawn`.
-- A git_release (even one reporting a merge) therefore turned every granted
-- request into `withdrawn` and the decision itself was lost.
--
-- outcome: how the request ended - merged | failed | withdrawn | expired |
-- denied. NULL while the request is open. `verdict` is no longer overwritten.
-- Rows written before this migration keep their verdict as it stands (an
-- `expired` / `withdrawn` verdict there is history of unknown decision); their
-- outcome is derived from what the row recorded. Idempotent: the column is
-- added behind an information_schema guard and the backfill only touches rows
-- whose outcome is still NULL.

SET @git_outcome_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'git_merge_requests' AND column_name = 'outcome');
SET @git_outcome_ddl = IF(@git_outcome_exists = 0,
  'ALTER TABLE git_merge_requests ADD COLUMN outcome VARCHAR(16) NULL', 'SELECT 1');
PREPARE git_outcome_stmt FROM @git_outcome_ddl;
EXECUTE git_outcome_stmt;
DEALLOCATE PREPARE git_outcome_stmt;

UPDATE git_merge_requests SET outcome = 'merged'
  WHERE outcome IS NULL AND completed_at IS NOT NULL AND reported_outcome = 'merged';
UPDATE git_merge_requests SET outcome = 'failed'
  WHERE outcome IS NULL AND completed_at IS NOT NULL AND reported_outcome = 'aborted';
UPDATE git_merge_requests SET outcome = 'denied'
  WHERE outcome IS NULL AND completed_at IS NOT NULL AND verdict = 'deny';
UPDATE git_merge_requests SET outcome = verdict
  WHERE outcome IS NULL AND completed_at IS NOT NULL AND verdict IN ('expired', 'withdrawn');
