-- Projects, temporary chats, summaries and the import of Iris Chat
-- (docs/chat.md, "Projects", "History").
--
-- chat_projects: instructions, files and memories a group of conversations
-- shares. chat_conversations.project_id, chat_files.project_id and
-- chat_memories.project_id tie them to it. temporary_until: a chat outside the
-- history that is deleted at that time. summary_enc and summary_until: what a
-- long conversation said up to that message. import_key: SHA-256 of source and
-- original id, so that a second import adds nothing twice.
-- Content columns (*_enc) are secretbox envelopes (sbox:v1).
--
-- Idempotent: CREATE TABLE IF NOT EXISTS and information_schema guards.

CREATE TABLE IF NOT EXISTS chat_projects (
  id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  name_enc longtext NOT NULL,
  instructions_enc longtext NOT NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_projects_user (user_id),
  CONSTRAINT fk_chat_projects_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @chat_conversation_project_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'project_id');
SET @chat_conversation_project_ddl = IF(@chat_conversation_project_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN project_id CHAR(36) NULL', 'SELECT 1');
PREPARE chat_conversation_project_stmt FROM @chat_conversation_project_ddl;
EXECUTE chat_conversation_project_stmt;
DEALLOCATE PREPARE chat_conversation_project_stmt;

SET @chat_temporary_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'temporary_until');
SET @chat_temporary_ddl = IF(@chat_temporary_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN temporary_until VARCHAR(100) NULL', 'SELECT 1');
PREPARE chat_temporary_stmt FROM @chat_temporary_ddl;
EXECUTE chat_temporary_stmt;
DEALLOCATE PREPARE chat_temporary_stmt;

SET @chat_summary_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'summary_enc');
SET @chat_summary_ddl = IF(@chat_summary_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN summary_enc LONGTEXT NULL', 'SELECT 1');
PREPARE chat_summary_stmt FROM @chat_summary_ddl;
EXECUTE chat_summary_stmt;
DEALLOCATE PREPARE chat_summary_stmt;

SET @chat_summary_until_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'summary_until');
SET @chat_summary_until_ddl = IF(@chat_summary_until_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN summary_until CHAR(36) NULL', 'SELECT 1');
PREPARE chat_summary_until_stmt FROM @chat_summary_until_ddl;
EXECUTE chat_summary_until_stmt;
DEALLOCATE PREPARE chat_summary_until_stmt;

SET @chat_import_key_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'import_key');
SET @chat_import_key_ddl = IF(@chat_import_key_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN import_key CHAR(64) NULL', 'SELECT 1');
PREPARE chat_import_key_stmt FROM @chat_import_key_ddl;
EXECUTE chat_import_key_stmt;
DEALLOCATE PREPARE chat_import_key_stmt;

SET @chat_file_project_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_files' AND column_name = 'project_id');
SET @chat_file_project_ddl = IF(@chat_file_project_exists = 0,
  'ALTER TABLE chat_files ADD COLUMN project_id CHAR(36) NULL', 'SELECT 1');
PREPARE chat_file_project_stmt FROM @chat_file_project_ddl;
EXECUTE chat_file_project_stmt;
DEALLOCATE PREPARE chat_file_project_stmt;

SET @chat_memory_project_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_memories' AND column_name = 'project_id');
SET @chat_memory_project_ddl = IF(@chat_memory_project_exists = 0,
  'ALTER TABLE chat_memories ADD COLUMN project_id CHAR(36) NULL', 'SELECT 1');
PREPARE chat_memory_project_stmt FROM @chat_memory_project_ddl;
EXECUTE chat_memory_project_stmt;
DEALLOCATE PREPARE chat_memory_project_stmt;
