-- Account drain: why a scope was last bound to its account. A drain pulls
-- running scopes onto the drained account, but never one an operator, a host
-- or an agent moved explicitly after the drain began. bound_reason is the
-- desired_reason of the switch that set bound_at (policy, drain, admin, host,
-- agent), NULL for a scope bound at launch. Scope-wide like bound_at.

SET @pas_bound_reason_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='provider_account_sessions' AND column_name='bound_reason');
SET @pas_bound_reason_ddl=IF(@pas_bound_reason_exists=0,'ALTER TABLE provider_account_sessions ADD COLUMN bound_reason VARCHAR(16) NULL','SELECT 1');
PREPARE pas_bound_reason_stmt FROM @pas_bound_reason_ddl;
EXECUTE pas_bound_reason_stmt;
DEALLOCATE PREPARE pas_bound_reason_stmt;
