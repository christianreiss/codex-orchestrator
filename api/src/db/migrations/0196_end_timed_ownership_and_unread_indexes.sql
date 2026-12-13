-- Resource claims and Git registrations have been tied to a live connection
-- since 2026-10-24. Rows from before that (ownership_mode 'timed') could only
-- be confirmed by a session that was already running at that upgrade. That
-- support is gone, so such a row would block its resource for good: end it.
-- Idempotent: an ended row no longer matches.
UPDATE agent_resource_claims
SET state='released', uncertainty_reason=NULL, updated_at=DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ')
WHERE ownership_mode='timed' AND state IN ('active','uncertain','waiting');

UPDATE git_worktrees
SET status='expired', uncertainty_reason=NULL,
    released_at=DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ'), updated_at=DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ')
WHERE ownership_mode='timed' AND status IN ('active','uncertain');

-- Workflow work of the same age: what it started may still run, so a held task
-- needs reconciliation, and an open run gets its coordinator from an operator.
UPDATE workflow_run_tasks
SET status=IF(status='running','uncertain',status), claim_owner_address_id=NULL, claim_session_id=NULL, claim_binding_generation=NULL,
    claim_token_hash=NULL, claim_recovery=0, reason='Claim from before connection ownership ended', version=version+1
WHERE claim_ownership_mode='timed' AND claim_owner_address_id IS NOT NULL AND claim_native_instance_id IS NULL;

-- Project cards claimed before connection ownership.
UPDATE coord_project_cards
SET claim_released_at=DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ'), claim_release_reason='Claim from before connection ownership ended', claim_uncertainty_reason=NULL
WHERE claim_ownership_mode='timed' AND claimed_at IS NOT NULL AND claim_released_at IS NULL AND claim_native_instance_id IS NULL;

-- Claims and knowledge search are answered from memory; no query uses these
-- indexes, and the FULLTEXT ones cost a rebuild of their words on every write.
DROP PROCEDURE IF EXISTS drop_unread_index;
DELIMITER //
CREATE PROCEDURE drop_unread_index(IN p_table VARCHAR(64), IN p_index VARCHAR(64))
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.statistics
             WHERE table_schema = DATABASE() AND table_name = p_table AND index_name = p_index) THEN
    SET @unread_index_ddl = CONCAT('ALTER TABLE ', p_table, ' DROP INDEX ', p_index);
    PREPARE unread_index_stmt FROM @unread_index_ddl;
    EXECUTE unread_index_stmt;
    DEALLOCATE PREPARE unread_index_stmt;
  END IF;
END//
DELIMITER ;
CALL drop_unread_index('coord_project_cards', 'idx_coord_project_cards_claim');
CALL drop_unread_index('workflow_run_tasks', 'idx_workflow_tasks_claim');
CALL drop_unread_index('coord_project_cards', 'uq_coord_project_cards_todo');
CALL drop_unread_index('shared_memories', 'idx_shared_memory_chunk_pending');
CALL drop_unread_index('shared_memories', 'idx_shared_memories_search');
CALL drop_unread_index('shared_memory_chunks', 'idx_shared_memory_chunks_search');
CALL drop_unread_index('mcp_memories', 'idx_memories_search');
CALL drop_unread_index('coord_project_memories', 'idx_coord_project_memories_search');
CALL drop_unread_index('coord_project_changelog', 'idx_coord_project_changelog_search');
DROP PROCEDURE IF EXISTS drop_unread_index;
