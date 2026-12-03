-- Seek the oldest delivered record of each scope, including a bounded retention
-- page. An existing index covers the global pending delivery queue.
SET @scope_history_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'agent_scope_events'
     AND index_name = 'idx_scope_event_history') = 0,
  'ALTER TABLE agent_scope_events ADD INDEX idx_scope_event_history (scope_id,dispatched,created_at,id), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE scope_history_index FROM @scope_history_ddl;
EXECUTE scope_history_index;
DEALLOCATE PREPARE scope_history_index;
