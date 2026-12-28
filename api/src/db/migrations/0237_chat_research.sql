-- Deep research in Iris Chat (docs/chat.md, "Research"): chat_runs.mode is
-- `chat` or `research`. A research takes minutes, so an API restart queues it
-- again and it goes on from what its answer has stored.
--
-- Idempotent: information_schema guard around the ADD COLUMN.

SET @chat_run_mode_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_runs' AND column_name = 'mode');
SET @chat_run_mode_ddl = IF(@chat_run_mode_exists = 0,
  'ALTER TABLE chat_runs ADD COLUMN mode VARCHAR(16) NOT NULL DEFAULT ''chat''', 'SELECT 1');
PREPARE chat_run_mode_stmt FROM @chat_run_mode_ddl;
EXECUTE chat_run_mode_stmt;
DEALLOCATE PREPARE chat_run_mode_stmt;
