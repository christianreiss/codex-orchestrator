-- Drops chatty_sessions.summary_enc, the last column of the retired Chatty
-- summary. Release 0.9.250 stopped reading and clearing it, and production has
-- run that release since, so an earlier release can no longer be deployed
-- against this schema by rollback in the way migration 0197 had to guard.
--
-- Idempotent: the column is dropped only while it exists.

DROP PROCEDURE IF EXISTS drop_retired_column;
DELIMITER //
CREATE PROCEDURE drop_retired_column(IN p_table VARCHAR(64), IN p_column VARCHAR(64))
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = DATABASE() AND table_name = p_table AND column_name = p_column) THEN
    SET @retired_schema_ddl = CONCAT('ALTER TABLE ', p_table, ' DROP COLUMN ', p_column);
    PREPARE retired_schema_stmt FROM @retired_schema_ddl;
    EXECUTE retired_schema_stmt;
    DEALLOCATE PREPARE retired_schema_stmt;
  END IF;
END//
DELIMITER ;

CALL drop_retired_column('chatty_sessions', 'summary_enc');

DROP PROCEDURE drop_retired_column;
