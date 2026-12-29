-- App keys agents ask for (docs/interface-api.md, "App keys agents ask for").
--
-- api_key_requests: one request of an agent for an app key. principal is
-- agent:<address> or, without a bound session, host:<id>; request_id makes a
-- retry the same request. Approving issues the key (key_id) and stores it as a
-- fleet secret (secret_id, secret_slug) in one command. A pending request nobody
-- answers within seven days counts as expired; that is derived, never written.
-- No key value is ever stored here.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS api_key_requests (
  id char(36) NOT NULL,
  principal varchar(64) NOT NULL,
  request_id varchar(64) NOT NULL,
  host_id bigint unsigned NOT NULL,
  agent_address_id char(36) NULL,
  session_id char(36) NULL,
  agent_name varchar(160) NULL,
  engine varchar(16) NOT NULL,
  name varchar(255) NOT NULL,
  purpose text NOT NULL,
  secret_slug varchar(96) NOT NULL,
  key_expires_at varchar(100) NULL,
  status varchar(16) NOT NULL DEFAULT 'pending',
  prompt_id char(36) NULL,
  decided_by bigint unsigned NULL,
  decided_via varchar(16) NULL,
  decided_at varchar(100) NULL,
  reason text NULL,
  key_id bigint unsigned NULL,
  secret_id bigint unsigned NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_api_key_requests_request (principal, request_id),
  KEY idx_api_key_requests_status (status),
  KEY idx_api_key_requests_host (host_id),
  KEY idx_api_key_requests_key (key_id),
  CONSTRAINT fk_api_key_requests_host FOREIGN KEY (host_id) REFERENCES hosts (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
