-- Exchanging an app key (docs/interface-api.md, "Exchanging an app key").
--
-- api_key_requests.replaces_key_id: the openai_api_keys row whose value a
-- request exchanges, or NULL when it asks for a further key. No foreign key: an
-- operator may revoke the old key before answering, and the request still stands.
-- The old key's value is never stored here.
--
-- Idempotent: information_schema guard.

SET @oak_replace_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='api_key_requests' AND column_name='replaces_key_id');
SET @oak_replace_ddl=IF(@oak_replace_exists=0,'ALTER TABLE api_key_requests ADD COLUMN replaces_key_id BIGINT UNSIGNED NULL','SELECT 1');
PREPARE oak_replace_stmt FROM @oak_replace_ddl;
EXECUTE oak_replace_stmt;
DEALLOCATE PREPARE oak_replace_stmt;
