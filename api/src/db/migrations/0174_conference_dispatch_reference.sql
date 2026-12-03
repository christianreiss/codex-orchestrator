-- Conversation cleanup releases conference references by the message IDs being retired.
SET @conference_dispatch_ddl = IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'agent_bus_conference_members'
     AND index_name = 'idx_conference_member_dispatch_message') = 0,
  'ALTER TABLE agent_bus_conference_members ADD INDEX idx_conference_member_dispatch_message (dispatch_message_id), ALGORITHM=INPLACE, LOCK=NONE',
  'DO 0'
);
PREPARE conference_dispatch_index FROM @conference_dispatch_ddl;
EXECUTE conference_dispatch_index;
DEALLOCATE PREPARE conference_dispatch_index;
