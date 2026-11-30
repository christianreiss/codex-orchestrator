-- Chatty history (phase C). "New chat" archives the current conversation instead
-- of deleting it: one row per archived generation of an admin's conversation,
-- with its secretbox-sealed title (the first question, at most 80 characters).
-- Events stay in chatty_events under their generation; this row is what the
-- history list reads. Retention keeps the newest 50 per admin and removes a
-- conversation 90 days after its last activity (services/server-retention).
CREATE TABLE IF NOT EXISTS chatty_conversations (
 user_id BIGINT UNSIGNED NOT NULL, generation INT NOT NULL,
 title_enc LONGTEXT NOT NULL,
 created_at VARCHAR(100) NOT NULL, updated_at VARCHAR(100) NOT NULL,
 PRIMARY KEY (user_id, generation),
 INDEX idx_chatty_conversations_retention(updated_at),
 FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
