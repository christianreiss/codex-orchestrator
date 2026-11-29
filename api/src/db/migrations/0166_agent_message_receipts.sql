-- Per-message delivery receipts for the Android companion (app 1.0, companion
-- API 2). The owned portal stamps each once: read_at / processing_at from the
-- receiver's message_read / message_processing receipts on the active turn,
-- replied_at from the first assistant_message or waiting_input that answers the
-- message. terminal_reason records why a canceled or dead message was not
-- delivered (withdrawn, expired, attempts_exhausted, refused, session_ended,
-- operator_inactive). Earlier rows keep NULL; readers derive a conservative state.
SET @am_read_at_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='agent_messages' AND column_name='read_at');
SET @am_read_at_ddl=IF(@am_read_at_exists=0,'ALTER TABLE agent_messages ADD COLUMN read_at VARCHAR(100) NULL','SELECT 1');
PREPARE am_read_at_stmt FROM @am_read_at_ddl;
EXECUTE am_read_at_stmt;
DEALLOCATE PREPARE am_read_at_stmt;

SET @am_processing_at_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='agent_messages' AND column_name='processing_at');
SET @am_processing_at_ddl=IF(@am_processing_at_exists=0,'ALTER TABLE agent_messages ADD COLUMN processing_at VARCHAR(100) NULL','SELECT 1');
PREPARE am_processing_at_stmt FROM @am_processing_at_ddl;
EXECUTE am_processing_at_stmt;
DEALLOCATE PREPARE am_processing_at_stmt;

SET @am_replied_at_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='agent_messages' AND column_name='replied_at');
SET @am_replied_at_ddl=IF(@am_replied_at_exists=0,'ALTER TABLE agent_messages ADD COLUMN replied_at VARCHAR(100) NULL','SELECT 1');
PREPARE am_replied_at_stmt FROM @am_replied_at_ddl;
EXECUTE am_replied_at_stmt;
DEALLOCATE PREPARE am_replied_at_stmt;

SET @am_terminal_reason_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='agent_messages' AND column_name='terminal_reason');
SET @am_terminal_reason_ddl=IF(@am_terminal_reason_exists=0,'ALTER TABLE agent_messages ADD COLUMN terminal_reason VARCHAR(32) NULL','SELECT 1');
PREPARE am_terminal_reason_stmt FROM @am_terminal_reason_ddl;
EXECUTE am_terminal_reason_stmt;
DEALLOCATE PREPARE am_terminal_reason_stmt;
