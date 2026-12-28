-- Iris Chat (docs/chat.md): conversations, messages, running answers, files,
-- memories and settings of one console user each. Content columns (*_enc) are
-- secretbox envelopes (sbox:v1). chat_messages is a tree: an edited question or
-- a second answer is a sibling under the same parent. Messages reference their
-- conversation without a foreign key, like other CHAR(36) references here; the
-- service deletes them together, and a deleted user cascades to every table.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS chat_conversations (
  id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  title_enc longtext NOT NULL,
  title_source varchar(8) NOT NULL DEFAULT 'auto',
  selection json NULL,
  pinned tinyint NOT NULL DEFAULT 0,
  archived_at varchar(100) NULL,
  head_message_id char(36) NULL,
  last_account_id bigint unsigned NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_conversations_user (user_id, updated_at),
  CONSTRAINT fk_chat_conversations_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_messages (
  id char(36) NOT NULL,
  conversation_id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  parent_id char(36) NULL,
  role varchar(16) NOT NULL,
  status varchar(16) NOT NULL,
  engine varchar(16) NULL,
  model varchar(128) NULL,
  effort varchar(16) NULL,
  native_session char(36) NULL,
  client_message_id char(36) NULL,
  body_enc longtext NOT NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_chat_messages_client (user_id, client_message_id),
  KEY idx_chat_messages_conversation (conversation_id, created_at),
  CONSTRAINT fk_chat_messages_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_runs (
  id char(36) NOT NULL,
  conversation_id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  client_message_id char(36) NOT NULL,
  status varchar(16) NOT NULL,
  web_search tinyint NOT NULL DEFAULT 1,
  created_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_runs_conversation (conversation_id),
  CONSTRAINT fk_chat_runs_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_files (
  id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  conversation_id char(36) NULL,
  name_enc longtext NOT NULL,
  media_type varchar(100) NOT NULL,
  size_bytes bigint unsigned NOT NULL,
  created_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_files_user (user_id),
  KEY idx_chat_files_conversation (conversation_id),
  CONSTRAINT fk_chat_files_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_memories (
  id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  text_enc longtext NOT NULL,
  source varchar(8) NOT NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_memories_user (user_id, created_at),
  CONSTRAINT fk_chat_memories_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_user_settings (
  user_id bigint unsigned NOT NULL,
  instructions_enc longtext NOT NULL,
  memory_enabled tinyint NOT NULL DEFAULT 1,
  selection json NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (user_id),
  CONSTRAINT fk_chat_user_settings_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
