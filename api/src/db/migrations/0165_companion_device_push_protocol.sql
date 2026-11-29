-- Android companion push protocol per device (app 1.0, companion API 2).
-- 1 = the 0.10.x payload set (default, also for every existing device);
-- 2 = the device also takes `resolved` and `question` pushes. Set through
-- PATCH /companion/v1/device {push_protocol}; older APKs never send it.
SET @cd_push_protocol_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='companion_devices' AND column_name='push_protocol');
SET @cd_push_protocol_ddl=IF(@cd_push_protocol_exists=0,'ALTER TABLE companion_devices ADD COLUMN push_protocol TINYINT NOT NULL DEFAULT 1','SELECT 1');
PREPARE cd_push_protocol_stmt FROM @cd_push_protocol_ddl;
EXECUTE cd_push_protocol_stmt;
DEALLOCATE PREPARE cd_push_protocol_stmt;
