-- Multi-account parity: what a launch can do when its scope is asked to change
-- account. switch_modes is this lease's own (never inherited from the scope),
-- a comma-separated subset of `live` (the native CLI adopts new credentials in
-- place) and `restart` (the wrapper restarts its backend at an idle point).
-- NULL means the launch cannot switch: every older wrapper and, today, every
-- Codex, Grok and Kimi launch. Claude scopes ignore the column.
SET @pas_modes_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='provider_account_sessions' AND column_name='switch_modes');
SET @pas_modes_ddl=IF(@pas_modes_exists=0,'ALTER TABLE provider_account_sessions ADD COLUMN switch_modes VARCHAR(32) NULL','SELECT 1');
PREPARE pas_modes_stmt FROM @pas_modes_ddl;
EXECUTE pas_modes_stmt;
DEALLOCATE PREPARE pas_modes_stmt;
