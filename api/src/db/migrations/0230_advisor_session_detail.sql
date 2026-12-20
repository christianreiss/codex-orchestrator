-- Fleet Advisor session detail.
--
-- advisor_sessions records the engine, model and reasoning effort an advisor
-- runs on, so advisor_status and the admin view can name them.
-- host_daemon_sessions.effort pins the effort for every native turn of a
-- daemon session, beside the model that migration 0077 pins. NULL leaves the
-- native default.
-- advisor_turns keeps one row per advisor turn. The question and the answer
-- are secretbox envelopes (sbox:v1). A turn row has no FK to its session,
-- because CHAR(36) FKs need matching collations. It carries host_id, so
-- deleting the advisor host takes it along. Retention deletes it together
-- with its advisor_sessions row.
--
-- Idempotent: information_schema guards around each ADD COLUMN, and
-- CREATE TABLE IF NOT EXISTS.

SET @advisor_engine_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'advisor_sessions' AND column_name = 'engine');
SET @advisor_engine_ddl = IF(@advisor_engine_exists = 0,
  'ALTER TABLE advisor_sessions ADD COLUMN engine VARCHAR(16) NULL', 'SELECT 1');
PREPARE advisor_engine_stmt FROM @advisor_engine_ddl;
EXECUTE advisor_engine_stmt;
DEALLOCATE PREPARE advisor_engine_stmt;

SET @advisor_model_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'advisor_sessions' AND column_name = 'model');
SET @advisor_model_ddl = IF(@advisor_model_exists = 0,
  'ALTER TABLE advisor_sessions ADD COLUMN model VARCHAR(128) NULL', 'SELECT 1');
PREPARE advisor_model_stmt FROM @advisor_model_ddl;
EXECUTE advisor_model_stmt;
DEALLOCATE PREPARE advisor_model_stmt;

SET @advisor_effort_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'advisor_sessions' AND column_name = 'effort');
SET @advisor_effort_ddl = IF(@advisor_effort_exists = 0,
  'ALTER TABLE advisor_sessions ADD COLUMN effort VARCHAR(16) NULL', 'SELECT 1');
PREPARE advisor_effort_stmt FROM @advisor_effort_ddl;
EXECUTE advisor_effort_stmt;
DEALLOCATE PREPARE advisor_effort_stmt;

SET @daemon_effort_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'host_daemon_sessions' AND column_name = 'effort');
SET @daemon_effort_ddl = IF(@daemon_effort_exists = 0,
  'ALTER TABLE host_daemon_sessions ADD COLUMN effort VARCHAR(16) NULL', 'SELECT 1');
PREPARE daemon_effort_stmt FROM @daemon_effort_ddl;
EXECUTE daemon_effort_stmt;
DEALLOCATE PREPARE daemon_effort_stmt;

CREATE TABLE IF NOT EXISTS advisor_turns (
  id char(36) NOT NULL,
  advisor_session_id char(36) NOT NULL,
  host_id bigint unsigned NOT NULL,
  turn int unsigned NOT NULL,
  operation_id char(36) NULL,
  kind varchar(24) NOT NULL,
  model varchar(128) NULL,
  effort varchar(16) NULL,
  status varchar(16) NOT NULL,
  question_enc longtext NULL,
  reply_enc longtext NULL,
  verdict varchar(16) NULL,
  diagnostic varchar(512) NULL,
  started_at varchar(100) NOT NULL,
  finished_at varchar(100) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_advisor_turn (advisor_session_id, turn),
  KEY idx_advisor_turns_host (host_id),
  CONSTRAINT fk_advisor_turns_host FOREIGN KEY (host_id) REFERENCES hosts (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
