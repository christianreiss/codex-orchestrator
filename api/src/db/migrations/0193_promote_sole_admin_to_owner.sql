-- Agents treat only the owner's room messages as instructions, but an
-- installation older than the setup wizard may have an admin and no owner.
-- When no account is an owner and exactly one active account is an admin,
-- that account becomes the owner. Owner and admin hold the same capabilities.
-- With several admins nothing changes; the People page asks for a choice.
-- Idempotent: once an owner exists, nothing matches.
UPDATE admin_users AS u
JOIN (
  SELECT SUM(access_level='owner') AS owners, SUM(access_level='admin' AND active=1) AS admins FROM admin_users
) AS c
SET u.access_level='owner', u.updated_at=DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ')
WHERE c.owners=0 AND c.admins=1 AND u.access_level='admin' AND u.active=1;
