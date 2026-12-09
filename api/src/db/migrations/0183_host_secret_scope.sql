-- Per-host secret scope (2026-12-09, feedback d616a5c7).
--
-- secret_scope: an optional allowlist of fleet secret slugs this host may see
-- and use over MCP (secret_list, secret_search, secret_get and with it
-- `cxx secret exec`, secret_store, secret_delete). Entries are exact slugs or
-- a slug prefix ending in `*` (`tower.*`). NULL keeps today's behaviour: the
-- host is unrestricted. An empty JSON array means no secrets at all. Admin
-- and console paths are not affected. Idempotent: the column is added behind
-- an information_schema guard.

SET @secret_scope_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'secret_scope'
);
SET @secret_scope_ddl = IF(@secret_scope_exists = 0,
  'ALTER TABLE hosts ADD COLUMN secret_scope JSON NULL',
  'DO 0');
PREPARE secret_scope_statement FROM @secret_scope_ddl;
EXECUTE secret_scope_statement;
DEALLOCATE PREPARE secret_scope_statement;
