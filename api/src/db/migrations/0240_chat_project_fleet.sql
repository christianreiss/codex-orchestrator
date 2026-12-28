-- A chat project can keep its files and instructions in a fleet project
-- (docs/chat.md, "Projects").
--
-- chat_projects.fleet_project_id: the coord_projects row, by id and not by slug,
-- because the slug of a deleted project can be taken again by another one. No
-- foreign key: the chat project outlives the fleet project and says that it is gone.
--
-- Idempotent: information_schema guard.

SET @chat_project_fleet_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'chat_projects' AND column_name = 'fleet_project_id');
SET @chat_project_fleet_ddl = IF(@chat_project_fleet_exists = 0,
  'ALTER TABLE chat_projects ADD COLUMN fleet_project_id BIGINT UNSIGNED NULL', 'SELECT 1');
PREPARE chat_project_fleet_stmt FROM @chat_project_fleet_ddl;
EXECUTE chat_project_fleet_stmt;
DEALLOCATE PREPARE chat_project_fleet_stmt;
