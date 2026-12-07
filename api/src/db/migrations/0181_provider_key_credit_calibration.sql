-- Calibration and renewal of a provider key's monthly API credit (2026-12-07).
--
-- credit_metered_from: since when this server has metered the key's current
-- credit configuration. A cycle is "fully metered" when its start is a reset
-- this server saw (credit_renewed_at set) and that start is at or after this
-- moment; only then is the estimate at a provider refusal a fair measure of
-- the estimate's error. A new credit, a new reset day and a manual correction
-- move it to that moment; a detected renewal sets it to the new cycle's start,
-- because the key was empty until then.
--
-- credit_refused_spent_micros: this server's estimate of the cycle's spend at
-- the moment the provider first refused the key for a used-up credit. It is
-- the ground-truth comparison: the provider says the credit is spent, the
-- estimate says how much we thought was spent.
--
-- credit_renewed_at: when this server last saw a refused credit work again
-- (a probe or a forwarded answer succeeded). The reset day is learned from it;
-- a reset day typed by the operator clears it.
--
-- Backfill: existing credits were metered from their last configuration
-- (credit_adjusted_at). A row the provider already refused gets its current
-- spend as the refusal estimate: a refused key is ordered last, so little or
-- nothing was added after the refusal. Idempotent: each column is added behind
-- an information_schema guard and each backfill only fills NULLs.

SET @credit_metered_from_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_metered_from'
);
SET @credit_metered_from_ddl = IF(@credit_metered_from_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_metered_from VARCHAR(100) NULL',
  'DO 0');
PREPARE credit_metered_from_statement FROM @credit_metered_from_ddl;
EXECUTE credit_metered_from_statement;
DEALLOCATE PREPARE credit_metered_from_statement;

SET @credit_refused_spent_micros_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_refused_spent_micros'
);
SET @credit_refused_spent_micros_ddl = IF(@credit_refused_spent_micros_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_refused_spent_micros BIGINT UNSIGNED NULL',
  'DO 0');
PREPARE credit_refused_spent_micros_statement FROM @credit_refused_spent_micros_ddl;
EXECUTE credit_refused_spent_micros_statement;
DEALLOCATE PREPARE credit_refused_spent_micros_statement;

SET @credit_renewed_at_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'provider_api_keys' AND COLUMN_NAME = 'credit_renewed_at'
);
SET @credit_renewed_at_ddl = IF(@credit_renewed_at_exists = 0,
  'ALTER TABLE provider_api_keys ADD COLUMN credit_renewed_at VARCHAR(100) NULL',
  'DO 0');
PREPARE credit_renewed_at_statement FROM @credit_renewed_at_ddl;
EXECUTE credit_renewed_at_statement;
DEALLOCATE PREPARE credit_renewed_at_statement;

UPDATE provider_api_keys
  SET credit_metered_from = credit_adjusted_at
  WHERE credit_cents IS NOT NULL AND credit_metered_from IS NULL AND credit_adjusted_at IS NOT NULL;

UPDATE provider_api_keys
  SET credit_refused_spent_micros = credit_spent_micros
  WHERE credit_cents IS NOT NULL AND credit_exhausted_at IS NOT NULL AND credit_refused_spent_micros IS NULL;
