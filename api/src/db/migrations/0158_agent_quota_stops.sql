-- Sessions stopped at a provider usage limit (services/quota-stops.ts). One
-- row per stop of a native session, written when a turn fails with capacity
-- and the limit is proven (the provider's refusal or a fresh full reading).
-- open_key is `<address id>:<native session id>` while the stop is open or
-- recovering and NULL afterwards: at most one live stop per native session.
-- watchdog_id / schedule_id link the recovery that runs for the stop.
-- An operator resume arms a watchdog that carries the stop's id
-- (agent_watchdogs.quota_stop_id): the explicit intent that lets that one
-- recovery pass the quota policy's auto-resume switches. Idempotent.
CREATE TABLE IF NOT EXISTS agent_quota_stops (
  id char(36) NOT NULL,
  open_key varchar(300) NULL,
  state varchar(16) NOT NULL DEFAULT 'open',
  version int unsigned NOT NULL DEFAULT 1,
  address_id char(36) NOT NULL,
  session_id char(36) NOT NULL,
  native_session_id varchar(255) NOT NULL,
  host_id bigint unsigned NOT NULL,
  engine varchar(16) NOT NULL,
  username varchar(255) NULL,
  cwd varchar(1024) NULL,
  account_id bigint unsigned NULL,
  quota_window varchar(8) NULL,
  reset_at varchar(100) NULL,
  proof varchar(16) NOT NULL,
  stopped_at varchar(100) NOT NULL,
  watchdog_id char(36) NULL,
  schedule_id char(36) NULL,
  resume_mode varchar(16) NULL,
  resume_request_id char(36) NULL,
  resolved_at varchar(100) NULL,
  resolved_by varchar(191) NULL,
  last_error varchar(100) NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_quota_stop_open (open_key),
  KEY idx_agent_quota_stop_address (address_id),
  KEY idx_agent_quota_stop_state (state, stopped_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @aw_quota_stop_id_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='agent_watchdogs' AND column_name='quota_stop_id');
SET @aw_quota_stop_id_ddl=IF(@aw_quota_stop_id_exists=0,'ALTER TABLE agent_watchdogs ADD COLUMN quota_stop_id CHAR(36) NULL','SELECT 1');
PREPARE aw_quota_stop_id_stmt FROM @aw_quota_stop_id_ddl;
EXECUTE aw_quota_stop_id_stmt;
DEALLOCATE PREPARE aw_quota_stop_id_stmt;
