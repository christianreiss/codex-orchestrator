-- Account switch safety (2026-11-29). Per lease:
-- * adopted_generation / adopted_at: the binding generation whose credentials
--   this lease's launch reported as adopted by its native CLI
--   (`POST /auth/sessions/adopted`, cxx 0.9.222+). A quota or login
--   continuation after a switch waits for it: the binding moving on the server
--   does not mean the running session uses the new login yet. NULL: never
--   reported (an older wrapper; the documented fallback applies).
-- * previous_account_id (scope-wide, like bound_at): the account the scope ran
--   on before its last switch, so a move onto a login the provider rejects
--   right after the switch can be rolled back. NULL: bound at launch.
SET @pas_adopt_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='provider_account_sessions' AND column_name='adopted_generation');
SET @pas_adopt_ddl=IF(@pas_adopt_exists=0,'ALTER TABLE provider_account_sessions ADD COLUMN adopted_generation INT UNSIGNED NULL','SELECT 1');
PREPARE pas_adopt_stmt FROM @pas_adopt_ddl;
EXECUTE pas_adopt_stmt;
DEALLOCATE PREPARE pas_adopt_stmt;
SET @pas_adopt_at_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='provider_account_sessions' AND column_name='adopted_at');
SET @pas_adopt_at_ddl=IF(@pas_adopt_at_exists=0,'ALTER TABLE provider_account_sessions ADD COLUMN adopted_at VARCHAR(100) NULL','SELECT 1');
PREPARE pas_adopt_at_stmt FROM @pas_adopt_at_ddl;
EXECUTE pas_adopt_at_stmt;
DEALLOCATE PREPARE pas_adopt_at_stmt;
SET @pas_prev_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='provider_account_sessions' AND column_name='previous_account_id');
SET @pas_prev_ddl=IF(@pas_prev_exists=0,'ALTER TABLE provider_account_sessions ADD COLUMN previous_account_id BIGINT UNSIGNED NULL','SELECT 1');
PREPARE pas_prev_stmt FROM @pas_prev_ddl;
EXECUTE pas_prev_stmt;
DEALLOCATE PREPARE pas_prev_stmt;
