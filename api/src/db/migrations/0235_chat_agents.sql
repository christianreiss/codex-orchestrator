-- Iris Chat talks to agents (docs/chat.md, "Agents and fleet knowledge").
--
-- chat_conversations.web_search: whether the last question allowed web search,
-- so an answer that starts by itself follows it. unread: something arrived by
-- itself since the user last looked. auto_turns: answers written without a
-- question in between; the user's next message sets it back to 0.
-- chat_peers: the external client a user's chat speaks as. No foreign key: the
-- service still has to remove the client after its user is gone.
-- chat_threads: which conversation a bus conversation (source `bus`) or the
-- first run of a started agent (source `start`, the daemon operation) belongs to.
-- chat_arrivals: agent messages that wait until the conversation is free.
-- chat_actions: cards that wait for the user's click, and what became of them.
-- Content columns (*_enc) are secretbox envelopes (sbox:v1).
--
-- Idempotent: information_schema guards around each ADD COLUMN, and
-- CREATE TABLE IF NOT EXISTS.

SET @chat_web_search_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'web_search');
SET @chat_web_search_ddl = IF(@chat_web_search_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN web_search TINYINT NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE chat_web_search_stmt FROM @chat_web_search_ddl;
EXECUTE chat_web_search_stmt;
DEALLOCATE PREPARE chat_web_search_stmt;

SET @chat_unread_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'unread');
SET @chat_unread_ddl = IF(@chat_unread_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN unread TINYINT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE chat_unread_stmt FROM @chat_unread_ddl;
EXECUTE chat_unread_stmt;
DEALLOCATE PREPARE chat_unread_stmt;

SET @chat_auto_turns_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_conversations' AND column_name = 'auto_turns');
SET @chat_auto_turns_ddl = IF(@chat_auto_turns_exists = 0,
  'ALTER TABLE chat_conversations ADD COLUMN auto_turns INT UNSIGNED NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE chat_auto_turns_stmt FROM @chat_auto_turns_ddl;
EXECUTE chat_auto_turns_stmt;
DEALLOCATE PREPARE chat_auto_turns_stmt;

CREATE TABLE IF NOT EXISTS chat_peers (
  user_id bigint unsigned NOT NULL,
  client_id char(36) NOT NULL,
  address_id char(36) NULL,
  created_at varchar(100) NOT NULL,
  PRIMARY KEY (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_threads (
  id char(36) NOT NULL,
  conversation_id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  source varchar(8) NOT NULL,
  address_id char(36) NULL,
  daemon_session_id char(36) NULL,
  name varchar(160) NOT NULL,
  engine varchar(16) NOT NULL,
  work_message_id char(36) NULL,
  waiting_until varchar(100) NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_threads_conversation (conversation_id),
  CONSTRAINT fk_chat_threads_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_arrivals (
  id char(36) NOT NULL,
  conversation_id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  wants_answer tinyint NOT NULL,
  body_enc longtext NOT NULL,
  created_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_arrivals_conversation (conversation_id),
  CONSTRAINT fk_chat_arrivals_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_actions (
  id char(36) NOT NULL,
  conversation_id char(36) NOT NULL,
  message_id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  kind varchar(24) NOT NULL,
  state varchar(16) NOT NULL,
  body_enc longtext NOT NULL,
  result_enc longtext NULL,
  decided_at varchar(100) NULL,
  expires_at varchar(100) NOT NULL,
  created_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_actions_conversation (conversation_id),
  CONSTRAINT fk_chat_actions_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
