-- Tasks and notifications of Iris Chat (docs/chat.md, "Tasks").
--
-- chat_tasks: a text the chat sends as its user at set times. next_at is null
-- while a task is paused or over. chat_push: browsers that asked for
-- notifications; endpoint_sha256 finds one again, subscription_enc holds its
-- address and keys. chat_user_settings.time_zone: IANA name, from the browser.
-- Content columns (*_enc) are secretbox envelopes (sbox:v1).
--
-- Idempotent: CREATE TABLE IF NOT EXISTS and an information_schema guard.

CREATE TABLE IF NOT EXISTS chat_tasks (
  id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  name_enc longtext NOT NULL,
  prompt_enc longtext NOT NULL,
  timing json NOT NULL,
  selection json NULL,
  web_search tinyint(1) NOT NULL DEFAULT 1,
  mode varchar(16) NOT NULL DEFAULT 'chat',
  project_id char(36) NULL,
  same_chat tinyint(1) NOT NULL DEFAULT 0,
  enabled tinyint(1) NOT NULL DEFAULT 1,
  next_at varchar(100) NULL,
  last_at varchar(100) NULL,
  conversation_id char(36) NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_tasks_user (user_id),
  CONSTRAINT fk_chat_tasks_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_push (
  id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  endpoint_sha256 char(64) NOT NULL,
  subscription_enc longtext NOT NULL,
  created_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_chat_push_endpoint (endpoint_sha256),
  KEY idx_chat_push_user (user_id),
  CONSTRAINT fk_chat_push_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @chat_time_zone_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_user_settings' AND column_name = 'time_zone');
SET @chat_time_zone_ddl = IF(@chat_time_zone_exists = 0,
  'ALTER TABLE chat_user_settings ADD COLUMN time_zone VARCHAR(64) NULL', 'SELECT 1');
PREPARE chat_time_zone_stmt FROM @chat_time_zone_ddl;
EXECUTE chat_time_zone_stmt;
DEALLOCATE PREPARE chat_time_zone_stmt;
