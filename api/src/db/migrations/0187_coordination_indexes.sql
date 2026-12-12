-- Two indexes that schema.ts declared and no migration created: the pending event
-- scan and the claim state scan read their whole table without them.
SET @scope_pending_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'agent_scope_events'
     AND index_name = 'idx_scope_event_pending') = 0,
  'ALTER TABLE agent_scope_events ADD INDEX idx_scope_event_pending (dispatched,created_at), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE scope_pending_index FROM @scope_pending_ddl;
EXECUTE scope_pending_index;
DEALLOCATE PREPARE scope_pending_index;
SET @claim_state_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'agent_resource_claims'
     AND index_name = 'idx_resource_claim_state') = 0,
  'ALTER TABLE agent_resource_claims ADD INDEX idx_resource_claim_state (state,expires_at), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE claim_state_index FROM @claim_state_ddl;
EXECUTE claim_state_index;
DEALLOCATE PREPARE claim_state_index;
