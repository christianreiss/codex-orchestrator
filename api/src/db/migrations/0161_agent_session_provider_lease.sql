-- Multi-account phase 2 (Kimi): the provider lease an agent session was bound
-- with. Kimi gives every launch its own account scope, so two launches on one
-- host can run on the same account; when one of them switches, only the agent
-- sessions bound through that scope's leases may move with it. NULL: bound
-- before this column, or no provider lease (the host-wide move applies).
SET @as_lease_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='agent_sessions' AND column_name='provider_session_id');
SET @as_lease_ddl=IF(@as_lease_exists=0,'ALTER TABLE agent_sessions ADD COLUMN provider_session_id VARCHAR(64) NULL','SELECT 1');
PREPARE as_lease_stmt FROM @as_lease_ddl;
EXECUTE as_lease_stmt;
DEALLOCATE PREPARE as_lease_stmt;
