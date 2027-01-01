-- A room's chat reads only the chat rows of its scope, which stand among thousands of
-- membership and claim events.
SET @scope_kind_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'agent_scope_events'
     AND index_name = 'idx_scope_event_kind') = 0,
  'ALTER TABLE agent_scope_events ADD INDEX idx_scope_event_kind (scope_id,kind,created_at,id), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE scope_kind_index FROM @scope_kind_ddl;
EXECUTE scope_kind_index;
DEALLOCATE PREPARE scope_kind_index;
