-- Monthly API credit belongs to the provider key (operator decision 2026-12-04).
-- ChatGPT / Claude plans include a monthly API credit; each stored provider key
-- may now carry it: credit_cents (US cents per cycle, NULL = no credit) and
-- credit_reset_day (1-31, 00:00 UTC; a day past a month's end is that month's
-- last day). The server meters every upstream answer it forwards with such a
-- key against a dated price table and keeps the current cycle on the row:
-- credit_period_start, credit_spent_micros (USD micros), credit_unmetered
-- (answers whose usage could not be read), credit_unpriced_model (last model
-- priced with the fallback rate), credit_exhausted_at (the provider itself
-- refused for a used-up credit this cycle) and credit_adjusted_at (last manual
-- correction). A row whose period_start is not the current cycle reads as a
-- fresh cycle; nothing needs a reset job.
--
-- The separate "API credit" feature (0175, provider_billing_orgs: org spend
-- through the providers' Admin APIs) is retired in the same change: no code
-- reads the table any more and production held 0 rows, so it is dropped in one
-- step. Idempotent: every column is added behind an information_schema guard,
-- and the drop is IF EXISTS.

SET @credit_cents_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_cents'
);
SET @credit_cents_ddl = IF(@credit_cents_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_cents BIGINT UNSIGNED NULL',
  'DO 0');
PREPARE credit_cents_statement FROM @credit_cents_ddl;
EXECUTE credit_cents_statement;
DEALLOCATE PREPARE credit_cents_statement;

SET @credit_reset_day_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_reset_day'
);
SET @credit_reset_day_ddl = IF(@credit_reset_day_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_reset_day TINYINT UNSIGNED NULL',
  'DO 0');
PREPARE credit_reset_day_statement FROM @credit_reset_day_ddl;
EXECUTE credit_reset_day_statement;
DEALLOCATE PREPARE credit_reset_day_statement;

SET @credit_period_start_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_period_start'
);
SET @credit_period_start_ddl = IF(@credit_period_start_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_period_start VARCHAR(100) NULL',
  'DO 0');
PREPARE credit_period_start_statement FROM @credit_period_start_ddl;
EXECUTE credit_period_start_statement;
DEALLOCATE PREPARE credit_period_start_statement;

SET @credit_spent_micros_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_spent_micros'
);
SET @credit_spent_micros_ddl = IF(@credit_spent_micros_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_spent_micros BIGINT UNSIGNED NOT NULL DEFAULT 0',
  'DO 0');
PREPARE credit_spent_micros_statement FROM @credit_spent_micros_ddl;
EXECUTE credit_spent_micros_statement;
DEALLOCATE PREPARE credit_spent_micros_statement;

SET @credit_unmetered_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_unmetered'
);
SET @credit_unmetered_ddl = IF(@credit_unmetered_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_unmetered INT UNSIGNED NOT NULL DEFAULT 0',
  'DO 0');
PREPARE credit_unmetered_statement FROM @credit_unmetered_ddl;
EXECUTE credit_unmetered_statement;
DEALLOCATE PREPARE credit_unmetered_statement;

SET @credit_unpriced_model_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_unpriced_model'
);
SET @credit_unpriced_model_ddl = IF(@credit_unpriced_model_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_unpriced_model VARCHAR(128) NULL',
  'DO 0');
PREPARE credit_unpriced_model_statement FROM @credit_unpriced_model_ddl;
EXECUTE credit_unpriced_model_statement;
DEALLOCATE PREPARE credit_unpriced_model_statement;

SET @credit_exhausted_at_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_exhausted_at'
);
SET @credit_exhausted_at_ddl = IF(@credit_exhausted_at_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_exhausted_at VARCHAR(100) NULL',
  'DO 0');
PREPARE credit_exhausted_at_statement FROM @credit_exhausted_at_ddl;
EXECUTE credit_exhausted_at_statement;
DEALLOCATE PREPARE credit_exhausted_at_statement;

SET @credit_adjusted_at_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_adjusted_at'
);
SET @credit_adjusted_at_ddl = IF(@credit_adjusted_at_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_adjusted_at VARCHAR(100) NULL',
  'DO 0');
PREPARE credit_adjusted_at_statement FROM @credit_adjusted_at_ddl;
EXECUTE credit_adjusted_at_statement;
DEALLOCATE PREPARE credit_adjusted_at_statement;

DROP TABLE IF EXISTS provider_billing_orgs;
