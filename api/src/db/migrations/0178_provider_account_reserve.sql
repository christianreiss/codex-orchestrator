-- Per-account quota reserve (operator request 2026-12-04): Claude and ChatGPT
-- share one quota between the web chat and coding, so an account may keep a
-- share of it for the operator. reserve_percent (0-50, default 0) is added to
-- the account's pool score: the fleet hands over, stops launching and drains
-- that many points earlier, and the per-account quota_limit_percent on /auth
-- is lowered by it (never below 50, the floor both wrapper personas clamp to).
-- Idempotent: the column is added behind an information_schema guard.

SET @reserve_percent_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_accounts' AND COLUMN_NAME = 'reserve_percent'
);
SET @reserve_percent_ddl = IF(@reserve_percent_exists = 0,
  'ALTER TABLE provider_accounts ADD COLUMN reserve_percent TINYINT UNSIGNED NOT NULL DEFAULT 0',
  'DO 0');
PREPARE reserve_percent_statement FROM @reserve_percent_ddl;
EXECUTE reserve_percent_statement;
DEALLOCATE PREPARE reserve_percent_statement;
