-- The #context skill is no longer part of the server; its text moved into the
-- managed AGENTS.md block and #coco. Its slug is free again, so the row that an
-- early release seeded must not come back as a stored skill. Only that row
-- matches: a skill an operator wrote under this slug stays.
-- Idempotent: a deleted row does not match.
UPDATE skills
SET deleted_at=DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ'), updated_at=DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ')
WHERE slug='context' AND deleted_at IS NULL
  AND (display_name='Durable task context' OR description LIKE 'Use #context for work that spans sessions or weeks%');
