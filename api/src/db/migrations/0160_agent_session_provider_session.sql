-- Multi-account phase 2 (Grok): the provider lease an agent session registered
-- with (`provider_session_id` of POST /host/agent-sessions). A live account
-- switch moves exactly the agent sessions of the switched scope's leases, so
-- their ACCOUNT/1 notice and quota account follow the switch even when another
-- launch of the same host still runs on the previous account (per-launch Grok
-- scopes). Recorded for every engine (Claude, Codex, Grok, Kimi) at
-- registration. NULL for sessions registered before, or without a lease;
-- those keep the old rule (moved only when no other scope still uses the
-- account).
SET @as_psid_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='agent_sessions' AND column_name='provider_session_id');
SET @as_psid_ddl=IF(@as_psid_exists=0,'ALTER TABLE agent_sessions ADD COLUMN provider_session_id VARCHAR(64) NULL','SELECT 1');
PREPARE as_psid_stmt FROM @as_psid_ddl;
EXECUTE as_psid_stmt;
DEALLOCATE PREPARE as_psid_stmt;
