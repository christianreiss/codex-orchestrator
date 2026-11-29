-- The provider's own e-mail for an account's login (Claude and Kimi profile
-- lookups), kept even when the operator gave the account a custom label such as
-- "Private". The admin console shows it so an operator asked to sign in knows
-- which provider account to use. NULL: not resolved yet; it is written at the
-- next upload whose identity lookup names an e-mail.
SET @pa_email_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='provider_accounts' AND column_name='provider_email');
SET @pa_email_ddl=IF(@pa_email_exists=0,'ALTER TABLE provider_accounts ADD COLUMN provider_email VARCHAR(254) NULL','SELECT 1');
PREPARE pa_email_stmt FROM @pa_email_ddl;
EXECUTE pa_email_stmt;
DEALLOCATE PREPARE pa_email_stmt;
