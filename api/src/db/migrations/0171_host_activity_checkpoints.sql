-- Before bounded permanent-host checkpoints, a persisted contact could be arbitrarily
-- older than its last confirmed activity. This one-time lower bound protects these
-- existing hosts for their inactivity window without claiming they made contact.
INSERT IGNORE INTO versions (name, version, updated_at)
VALUES ('host_activity_checkpoints_since',
        DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ'),
        DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.%fZ'));
