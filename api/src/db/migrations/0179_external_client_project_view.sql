-- Project view for external clients (operator request 2026-12-05): an admin may
-- give one external client sight of the agents working in one repository.
-- project_repository_key holds the same SHA-256 of the normalised Git remote
-- that agent workspaces carry as repository_key; the remote text itself is
-- never stored. NULL (default) keeps the client fleet-only, as before.
-- `GET /external/v1/agents?scope=project` answers only with it set.
-- Idempotent: the column is added behind an information_schema guard.

SET @project_repository_key_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'external_clients' AND COLUMN_NAME = 'project_repository_key'
);
SET @project_repository_key_ddl = IF(@project_repository_key_exists = 0,
  'ALTER TABLE external_clients ADD COLUMN project_repository_key CHAR(64) NULL',
  'DO 0');
PREPARE project_repository_key_statement FROM @project_repository_key_ddl;
EXECUTE project_repository_key_statement;
DEALLOCATE PREPARE project_repository_key_statement;
