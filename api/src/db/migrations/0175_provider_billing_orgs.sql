-- Provider billing orgs: one row per OpenAI or Anthropic organisation whose
-- spend is read through the provider's Admin API and compared with a manually
-- entered monthly credit budget (the API credits that come with ChatGPT Pro /
-- Business and Claude Max / Team). The admin key lives only as a secretbox
-- envelope (admin_key_enc, owner-private core content) plus a SHA-256 for
-- per-provider dedupe; the admin API returns admin_key_hint and never the
-- value. These keys are never inference candidates, never leased to hosts and
-- never leave the server. The last reading of the current cycle is kept on the
-- row (period_*, spent_micros, daily_json, checked_at, error_reason); the
-- error is a fixed vocabulary, never a provider response body.
-- Idempotent: CREATE TABLE IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS provider_billing_orgs (
  id bigint unsigned NOT NULL AUTO_INCREMENT,
  provider varchar(16) NOT NULL,
  label varchar(255) NOT NULL,
  admin_key_enc longtext NULL,
  admin_key_hash char(64) NULL,
  admin_key_hint varchar(32) NULL,
  budget_cents bigint unsigned NULL,
  cycle_day int NOT NULL DEFAULT 1,
  verification_state varchar(16) NOT NULL DEFAULT 'unverified',
  verification_checked_at varchar(100) NULL,
  verification_reason varchar(48) NULL,
  period_start varchar(100) NULL,
  period_end varchar(100) NULL,
  spent_micros bigint unsigned NULL,
  daily_json text NULL,
  checked_at varchar(100) NULL,
  next_due_at varchar(100) NULL,
  error_reason varchar(48) NULL,
  created_by_admin_user_id bigint unsigned NULL,
  created_at varchar(100) NOT NULL,
  updated_at varchar(100) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_provider_billing_orgs_hash (provider, admin_key_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
