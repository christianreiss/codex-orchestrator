-- Notes from other conversations, and a conversation without memory
-- (docs/chat.md, "Memory").
--
-- chat_conversations.memory_off: the conversation uses no memory and leaves
-- none. recap_enc: the note later conversations get, a secretbox envelope
-- (sbox:v1). recap_until: the message up to which it was looked at, also when
-- there was nothing to note. chat_user_settings.recaps_enabled: the user's
-- switch for these notes, on for everybody.
--
-- Idempotent: information_schema guards.

SET @chat_memory_off_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'memory_off');
SET @chat_memory_off_ddl = IF(@chat_memory_off_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN memory_off TINYINT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE chat_memory_off_stmt FROM @chat_memory_off_ddl;
EXECUTE chat_memory_off_stmt;
DEALLOCATE PREPARE chat_memory_off_stmt;

SET @chat_recap_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'recap_enc');
SET @chat_recap_ddl = IF(@chat_recap_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN recap_enc LONGTEXT NULL', 'SELECT 1');
PREPARE chat_recap_stmt FROM @chat_recap_ddl;
EXECUTE chat_recap_stmt;
DEALLOCATE PREPARE chat_recap_stmt;

SET @chat_recap_until_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'recap_until');
SET @chat_recap_until_ddl = IF(@chat_recap_until_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN recap_until CHAR(36) NULL', 'SELECT 1');
PREPARE chat_recap_until_stmt FROM @chat_recap_until_ddl;
EXECUTE chat_recap_until_stmt;
DEALLOCATE PREPARE chat_recap_until_stmt;

SET @chat_recaps_enabled_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_user_settings' AND column_name = 'recaps_enabled');
SET @chat_recaps_enabled_ddl = IF(@chat_recaps_enabled_exists = 0,
  'ALTER TABLE chat_user_settings ADD COLUMN recaps_enabled TINYINT NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE chat_recaps_enabled_stmt FROM @chat_recaps_enabled_ddl;
EXECUTE chat_recaps_enabled_stmt;
DEALLOCATE PREPARE chat_recaps_enabled_stmt;
