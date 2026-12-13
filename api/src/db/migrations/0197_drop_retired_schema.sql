-- Removes schema the server stopped reading in the release before (2026-12-13).
--
-- dashboard_graph_quota_snapshots and shared_memory_chunks lost their last
-- reader when knowledge search and the quota graph moved into the owner's
-- memory. The columns below belonged to removed features: the ChatGPT usage
-- detail fields, timed claim and coordinator leases, and the chunk index flag.
-- Their data was derived or expired; nothing reads it.
--
-- chatty_sessions.summary_enc stays one more release: the previous release
-- still clears it during retention, so dropping it now would break a rollback.
--
-- coord_project_cards.source_todo_id and coord_project_boards.claim_ttl_seconds
-- stay: migration 0026 inserts into them, and every migration must remain
-- re-appliable.
--
-- Re-applying 0196 on its own after this migration fails on the dropped
-- claim_ownership_mode columns; it stays re-appliable as part of the ordered
-- set, where 0099 and 0101 recreate them first (the contract in
-- api/src/db/README.md). 0196 already shipped, so it is not edited.
--
-- Idempotent: every step uses IF EXISTS or checks information_schema.

DROP TABLE IF EXISTS shared_memory_chunks;
DROP TABLE IF EXISTS dashboard_graph_quota_snapshots;

DROP PROCEDURE IF EXISTS drop_retired_column;
DELIMITER //
CREATE PROCEDURE drop_retired_column(IN p_table VARCHAR(64), IN p_column VARCHAR(64))
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column) THEN
    SET @retired_schema_ddl = CONCAT('ALTER TABLE ', p_table, ' DROP COLUMN ', p_column);
    PREPARE retired_schema_stmt FROM @retired_schema_ddl;
    EXECUTE retired_schema_stmt;
    DEALLOCATE PREPARE retired_schema_stmt;
  END IF;
END//
DELIMITER ;

CALL drop_retired_column('chatgpt_usage_snapshots', 'approx_cloud_messages');
CALL drop_retired_column('chatgpt_usage_snapshots', 'approx_local_messages');
CALL drop_retired_column('chatgpt_usage_snapshots', 'credit_balance');
CALL drop_retired_column('chatgpt_usage_snapshots', 'has_credits');
CALL drop_retired_column('chatgpt_usage_snapshots', 'raw');
CALL drop_retired_column('chatgpt_usage_snapshots', 'unlimited');
CALL drop_retired_column('coord_project_cards', 'claim_expires_at');
CALL drop_retired_column('coord_project_cards', 'claim_ownership_mode');
CALL drop_retired_column('shared_memories', 'chunk_index_pending');
CALL drop_retired_column('workflow_run_tasks', 'claim_lease_until');
CALL drop_retired_column('workflow_run_tasks', 'claim_ownership_mode');
CALL drop_retired_column('workflow_runs', 'coordinator_lease_until');
CALL drop_retired_column('workflow_runs', 'coordinator_ownership_mode');

DROP PROCEDURE drop_retired_column;
