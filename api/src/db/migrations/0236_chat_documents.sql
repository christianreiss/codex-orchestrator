-- Documents of Iris Chat (docs/chat.md, "Documents"): a text, page, app or
-- drawing beside the conversation. chat_documents holds the head, one row of
-- chat_document_versions each state of it, written by the assistant or the
-- user. trusted is 0 when a page, a search or an agent had a say in the
-- conversation at that moment. Content columns (*_enc) are secretbox envelopes
-- (sbox:v1). The service deletes documents with their conversation.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS chat_documents (
  id char(36) NOT NULL,
  conversation_id char(36) NOT NULL,
  user_id bigint unsigned NOT NULL,
  kind varchar(16) NOT NULL,
  language varchar(32) NULL,
  title_enc longtext NOT NULL,
  version int unsigned NOT NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_chat_documents_conversation (conversation_id),
  CONSTRAINT fk_chat_documents_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chat_document_versions (
  document_id char(36) NOT NULL,
  version int unsigned NOT NULL,
  user_id bigint unsigned NOT NULL,
  author varchar(16) NOT NULL,
  trusted tinyint NOT NULL,
  content_enc longtext NOT NULL,
  created_at varchar(100) NOT NULL,
  PRIMARY KEY (document_id, version),
  KEY idx_chat_document_versions_user (user_id),
  CONSTRAINT fk_chat_document_versions_user FOREIGN KEY (user_id) REFERENCES admin_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
