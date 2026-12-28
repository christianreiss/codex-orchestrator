-- Built-in browser (docs/browser.md).
--
-- `browser_tasks`: one row per browser task an agent opened. A task is the set
-- of tabs its runs see; the row says whose it is and when it was last used.
-- Script text, results and typed values are never stored.
--
-- `hosts.browser_access`: whether agents on this host may use the browser.
-- On by default, because the fleet switch `browser_enabled` starts off.
--
-- `hosts.browseros_mcp_enabled` (the retired per-host BrowserOS entry) is no
-- longer read or written. It stays for one release so an earlier commit still
-- finds its column.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS, and an information_schema guard.

CREATE TABLE IF NOT EXISTS browser_tasks (
 id char(36) NOT NULL,
 name varchar(120) NOT NULL,
 host_id bigint unsigned NOT NULL,
 address_id char(36) NULL,
 agent_name varchar(255) NULL,
 source varchar(8) NOT NULL,
 status varchar(16) NOT NULL DEFAULT 'open',
 run_count int unsigned NOT NULL DEFAULT 0,
 last_run_id char(36) NULL,
 last_run_status varchar(16) NULL,
 created_at varchar(100) NOT NULL,
 updated_at varchar(100) NOT NULL,
 closed_at varchar(100) NULL,
 PRIMARY KEY (id),
 KEY idx_browser_tasks_status (status, updated_at),
 KEY idx_browser_tasks_host (host_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @browser_access_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'hosts' AND column_name = 'browser_access');
SET @browser_access_ddl = IF(@browser_access_exists = 0,
  'ALTER TABLE hosts ADD COLUMN browser_access TINYINT(1) NOT NULL DEFAULT 1', 'SELECT 1');
PREPARE browser_access_stmt FROM @browser_access_ddl;
EXECUTE browser_access_stmt;
DEALLOCATE PREPARE browser_access_stmt;
