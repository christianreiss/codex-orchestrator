-- 'open' records an authenticated lasting transport for a permanent host.
-- The next owner consumes it once into the fixed latest possible activity time for pruning. NULL is the normal state.
SET @host_guard_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'transport_prune_guard'
);
SET @host_guard_ddl = IF(@host_guard_exists = 0,
  'ALTER TABLE hosts ADD COLUMN transport_prune_guard VARCHAR(100) NULL',
  'DO 0');
PREPARE host_guard_statement FROM @host_guard_ddl;
EXECUTE host_guard_statement;
DEALLOCATE PREPARE host_guard_statement;
