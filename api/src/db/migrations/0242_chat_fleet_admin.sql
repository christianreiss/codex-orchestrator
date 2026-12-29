-- The switch "Fleet admin" of a conversation (docs/chat.md, "Fleet admin"): while it is
-- on, the chat has the tools of Chatty. Off for every conversation there is.
--
-- Idempotent: information_schema guard.

SET @chat_fleet_admin_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'fleet_admin');
SET @chat_fleet_admin_ddl = IF(@chat_fleet_admin_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN fleet_admin TINYINT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE chat_fleet_admin_stmt FROM @chat_fleet_admin_ddl;
EXECUTE chat_fleet_admin_stmt;
DEALLOCATE PREPARE chat_fleet_admin_stmt;
