-- What an app key was last refused (docs/interface-api.md, "Refused app keys").
--
-- openai_api_keys.last_refusal: JSON {at, code, message, kind} of the last
-- request this server refused itself, or NULL. Cleared by the next request of
-- the same kind that is answered; nothing older than a day is shown.
--
-- Idempotent: information_schema guard.

SET @oak_refusal_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='openai_api_keys' AND column_name='last_refusal');
SET @oak_refusal_ddl=IF(@oak_refusal_exists=0,'ALTER TABLE openai_api_keys ADD COLUMN last_refusal TEXT NULL','SELECT 1');
PREPARE oak_refusal_stmt FROM @oak_refusal_ddl;
EXECUTE oak_refusal_stmt;
DEALLOCATE PREPARE oak_refusal_stmt;
