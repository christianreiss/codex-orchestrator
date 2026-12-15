-- Agent grants of an insecure host window (host_insecure_enable /
-- host_insecure_revoke). One row per agent and target host while the window it
-- opened is live. The grant never writes hosts.insecure_window_minutes; the
-- previous_* columns keep the window as it stood before the chain's first grant
-- so the granting agent can revoke it. Timestamps are ISO strings like the
-- other insecure-window tables; a deleted target host takes its rows along.
-- Idempotent: CREATE TABLE IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS insecure_agent_grants (
  id char(36) NOT NULL,
  host_id bigint unsigned NOT NULL,
  grantor_host_id bigint unsigned NOT NULL,
  grantor_address_id char(36) NOT NULL,
  grantor_session_id char(36) NOT NULL,
  reason varchar(500) NULL,
  granted_minutes int NOT NULL,
  granted_until varchar(100) NOT NULL,
  previous_until varchar(100) NULL,
  previous_grace_until varchar(100) NULL,
  previous_renewal_blocked tinyint NOT NULL DEFAULT 0,
  superseded_at varchar(100) NULL,
  revoked_at varchar(100) NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_insecure_agent_grants_host (host_id),
  CONSTRAINT fk_insecure_agent_grants_host FOREIGN KEY (host_id) REFERENCES hosts (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
