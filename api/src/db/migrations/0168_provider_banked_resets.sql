-- Banked usage-limit resets per provider account (services/banked-resets/).
-- Claude serves them as the `cedar_ember` block of its OAuth usage answer.
-- One row per account and grant; grant_key is sha256 of the provider's grant
-- id (the raw id spends a reset and is never stored). Spent grants stay listed
-- by the provider with resets_left 0, so the rows are the account's history.
-- last_seen_at older than the account's last eligible read means the provider
-- no longer lists the grant. Idempotent.
CREATE TABLE IF NOT EXISTS provider_banked_resets (
  account_id bigint unsigned NOT NULL,
  grant_key char(64) NOT NULL,
  engine varchar(16) NOT NULL,
  label varchar(255) NOT NULL DEFAULT '',
  kind varchar(16) NOT NULL,
  clears json NOT NULL,
  percent_used json NOT NULL,
  resets_total int unsigned NOT NULL DEFAULT 0,
  resets_left int unsigned NOT NULL DEFAULT 0,
  starts_at varchar(100) NULL,
  ends_at varchar(100) NULL,
  paused tinyint(1) NOT NULL DEFAULT 0,
  usable_now tinyint(1) NOT NULL DEFAULT 0,
  use_requires_limit tinyint(1) NOT NULL DEFAULT 1,
  unavailable_reason varchar(64) NULL,
  source varchar(16) NOT NULL,
  host_id bigint unsigned NULL,
  first_seen_at varchar(100) NOT NULL,
  last_seen_at varchar(100) NOT NULL,
  PRIMARY KEY (account_id, grant_key),
  KEY idx_provider_banked_resets_engine (engine, ends_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
