-- Claude Mythos access (2026-12-20).
--
-- provider_accounts.cvp_verified: the operator marks a Claude account whose
-- organization Anthropic verified in its Cyber Verification Program. Such an
-- account may serve the restricted `claude-mythos-*` models. Anthropic exposes
-- no API field for the verification, so the flag is set in the console and
-- audited (`provider_account.cvp_changed`). Not named `verified`: that word
-- already means the runner's credential check.
--
-- provider_account_sessions.model: the model a lease's launch last reported
-- (`POST /auth/sessions`, `POST /auth/sessions/heartbeat`). A scope with a
-- Mythos session only moves to a CVP-verified account.
--
-- Idempotent: each column is added behind an information_schema guard.

SET @cvp_verified_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'provider_accounts' AND column_name = 'cvp_verified');
SET @cvp_verified_ddl = IF(@cvp_verified_exists = 0,
  'ALTER TABLE provider_accounts ADD COLUMN cvp_verified TINYINT NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE cvp_verified_stmt FROM @cvp_verified_ddl;
EXECUTE cvp_verified_stmt;
DEALLOCATE PREPARE cvp_verified_stmt;

SET @lease_model_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'provider_account_sessions' AND column_name = 'model');
SET @lease_model_ddl = IF(@lease_model_exists = 0,
  'ALTER TABLE provider_account_sessions ADD COLUMN model VARCHAR(128) NULL', 'SELECT 1');
PREPARE lease_model_stmt FROM @lease_model_ddl;
EXECUTE lease_model_stmt;
DEALLOCATE PREPARE lease_model_stmt;
