-- Gateway API keys are stored only as their SHA-256 hash. The encrypted copy
-- in `openai_api_keys.key_enc` had no reader: the key is shown once, when it
-- is issued. Existing copies are cleared, then the column goes. Existing keys
-- keep working, because a request is matched by the hash.
-- Idempotent: both steps run only while the column exists.
SET @oak_key_copy=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='openai_api_keys' AND column_name='key_enc');
SET @oak_clear=IF(@oak_key_copy=1,'UPDATE openai_api_keys SET key_enc=NULL WHERE key_enc IS NOT NULL','SELECT 1');
PREPARE oak_clear_stmt FROM @oak_clear;
EXECUTE oak_clear_stmt;
DEALLOCATE PREPARE oak_clear_stmt;
SET @oak_drop=IF(@oak_key_copy=1,'ALTER TABLE openai_api_keys DROP COLUMN key_enc','SELECT 1');
PREPARE oak_drop_stmt FROM @oak_drop;
EXECUTE oak_drop_stmt;
DEALLOCATE PREPARE oak_drop_stmt;
