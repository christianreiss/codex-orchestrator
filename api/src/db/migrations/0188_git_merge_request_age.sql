-- Completed merge requests leave 90 days after completion; find them without reading the table.
SET @merge_request_age_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'git_merge_requests'
     AND index_name = 'idx_git_merge_requests_completed') = 0,
  'ALTER TABLE git_merge_requests ADD INDEX idx_git_merge_requests_completed (completed_at), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE merge_request_age_index FROM @merge_request_age_ddl;
EXECUTE merge_request_age_index;
DEALLOCATE PREPARE merge_request_age_index;
