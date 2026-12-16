-- Launch picker: a per-host override of the fleet switch `launch_picker_enabled`.
--
-- NULL follows the fleet, 1 shows the model picker before an interactive
-- cdx/clx/cgx/ckx launch, 0 starts straight away. The wrapper reads the
-- effective value from its signed config (`host.launch_picker`). Idempotent:
-- the column is added behind an information_schema guard.

SET @launch_picker_exists = (SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'hosts' AND column_name = 'launch_picker_override');
SET @launch_picker_ddl = IF(@launch_picker_exists = 0,
  'ALTER TABLE hosts ADD COLUMN launch_picker_override TINYINT NULL', 'SELECT 1');
PREPARE launch_picker_stmt FROM @launch_picker_ddl;
EXECUTE launch_picker_stmt;
DEALLOCATE PREPARE launch_picker_stmt;
