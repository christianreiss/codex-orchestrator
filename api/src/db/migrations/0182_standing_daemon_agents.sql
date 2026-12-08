-- Standing agents (2026-12-08, Tower Werkstatt request via Anne-Luise).
--
-- standing_name: set when an operator marks a host-daemon session as a
-- standing agent. It holds the address's launch name at that moment. While it
-- is set:
--   * delivery to the address wakes the session from closed/failed/unknown,
--     exactly like an operator message does (the daemon relay resumes the
--     native transcript per delivery);
--   * the idle and question timeouts do not close the session;
--   * history retention never purges the session row;
--   * the name is reserved: the pool never hands it to another launch and a
--     name lookup resolves to the standing address even after the usual
--     24-hour quarantine.
-- NULL is an ordinary helper. Idempotent: the column is added behind an
-- information_schema guard.

SET @standing_name_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_daemon_sessions' AND COLUMN_NAME = 'standing_name'
);
SET @standing_name_ddl = IF(@standing_name_exists = 0,
  'ALTER TABLE host_daemon_sessions ADD COLUMN standing_name VARCHAR(96) NULL',
  'DO 0');
PREPARE standing_name_statement FROM @standing_name_ddl;
EXECUTE standing_name_statement;
DEALLOCATE PREPARE standing_name_statement;
