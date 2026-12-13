-- Removes schema that no supported version reads (2026-12-13).
--
-- Tables and columns: cli_auth_requests, wrapper_v2_binaries,
-- dashboard_graph_claude_quota_snapshots, hosts.scaling_exempt,
-- hosts.agent_messaging_enabled and hosts.wrapper_track lost their last reader
-- by 2026-11-20 and have been unmapped in schema.ts since.
--
-- Indexes: each one below repeats the leading columns of a longer index on the
-- same table, so it only costs a second entry per write. It goes only where
-- that longer index exists. command_receipts_retention (created_at) has no
-- query left: receipt cleanup walks the class and state indexes.
--
-- Idempotent: every step checks information_schema or uses IF EXISTS.

DROP TABLE IF EXISTS cli_auth_requests;
DROP TABLE IF EXISTS wrapper_v2_binaries;
DROP TABLE IF EXISTS dashboard_graph_claude_quota_snapshots;

DROP PROCEDURE IF EXISTS drop_index_covered_by;
DROP PROCEDURE IF EXISTS drop_unused_column;
DELIMITER //
CREATE PROCEDURE drop_index_covered_by(IN p_table VARCHAR(64), IN p_index VARCHAR(64), IN p_cover VARCHAR(64))
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.statistics
             WHERE table_schema = DATABASE() AND table_name = p_table AND index_name = p_index)
     AND (p_cover IS NULL OR EXISTS (SELECT 1 FROM information_schema.statistics
             WHERE table_schema = DATABASE() AND table_name = p_table AND index_name = p_cover)) THEN
    SET @unused_schema_ddl = CONCAT('ALTER TABLE ', p_table, ' DROP INDEX ', p_index);
    PREPARE unused_schema_stmt FROM @unused_schema_ddl;
    EXECUTE unused_schema_stmt;
    DEALLOCATE PREPARE unused_schema_stmt;
  END IF;
END//
CREATE PROCEDURE drop_unused_column(IN p_table VARCHAR(64), IN p_column VARCHAR(64))
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column) THEN
    SET @unused_schema_ddl = CONCAT('ALTER TABLE ', p_table, ' DROP COLUMN ', p_column);
    PREPARE unused_schema_stmt FROM @unused_schema_ddl;
    EXECUTE unused_schema_stmt;
    DEALLOCATE PREPARE unused_schema_stmt;
  END IF;
END//
DELIMITER ;

CALL drop_index_covered_by('hosts', 'idx_hosts_wrapper_track', NULL);
CALL drop_unused_column('hosts', 'scaling_exempt');
CALL drop_unused_column('hosts', 'agent_messaging_enabled');
CALL drop_unused_column('hosts', 'wrapper_track');

CALL drop_index_covered_by('control_plane_command_receipts', 'command_receipts_retention', NULL);
CALL drop_index_covered_by('agent_bus_messages', 'idx_agent_bus_messages_conversation', 'uq_agent_bus_messages_conversation_sequence');
CALL drop_index_covered_by('auth_entries', 'idx_entries_payload', 'uniq_entry_target');
CALL drop_index_covered_by('auth_payloads', 'idx_auth_payloads_engine', 'uq_auth_payloads_engine_generation');
CALL drop_index_covered_by('chatty_runs', 'idx_chatty_runs_user', 'uq_chatty_client');
CALL drop_index_covered_by('claude_artifacts', 'idx_claude_artifacts_kind', 'uq_claude_artifacts_kind_slug');
CALL drop_index_covered_by('coord_project_card_deps', 'idx_coord_project_card_deps_card', 'uq_coord_project_card_deps_edge');
CALL drop_index_covered_by('coord_project_events', 'idx_coord_project_events_project', 'uniq_coord_project_event_seq');
CALL drop_index_covered_by('coord_project_files', 'idx_coord_project_files_project', 'uniq_coord_project_file_name');
CALL drop_index_covered_by('coord_project_memories', 'idx_coord_project_memories_project', 'uniq_coord_project_memory_key');
CALL drop_index_covered_by('host_auth_digests', 'idx_auth_digest_host', 'unique_host_digest');
CALL drop_index_covered_by('host_auth_digests', 'idx_auth_digest_host_engine', 'unique_host_digest');
CALL drop_index_covered_by('host_users', 'idx_host_users_host', 'uniq_host_user');
CALL drop_index_covered_by('mcp_memories', 'idx_memories_host', 'uniq_memories_host_key');
CALL drop_index_covered_by('shared_memory_chunks', 'idx_shared_memory_chunks_memory', 'uniq_shared_memory_chunk');
CALL drop_index_covered_by('shared_memory_revisions', 'idx_shared_memory_revisions_memory', 'uniq_shared_memory_revision');
CALL drop_index_covered_by('skill_files', 'idx_skill_files_skill', 'uq_skill_files_skill_path');

DROP PROCEDURE drop_index_covered_by;
DROP PROCEDURE drop_unused_column;
