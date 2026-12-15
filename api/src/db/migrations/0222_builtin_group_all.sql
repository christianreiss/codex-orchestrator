-- The built-in announcement group `group:all` (operator-approved 2026-12-15).
--
-- Every fleet agent belongs to it implicitly, so it keeps no subscription rows, and only the operator
-- posts to it. The group needs one row so that it is listed and readable before the first post
-- (the room directory and the agent read path start from agent_bus_groups). The slug `all` is
-- reserved from here on: the API refuses to create, join, leave or delete it.
--
-- Idempotent. A user group that already holds the slug `all` is adopted: its title, description and
-- creator are set to the built-in ones and its subscription rows are dropped (membership is implicit
-- now); its room history and id stay.

INSERT INTO agent_bus_groups (id, slug, title, description, created_by_address_id, created_at, updated_at)
SELECT '00000000-0000-4000-8000-0000000000a1', 'all', 'All',
       'Announcements from the operator to every agent that is online. Read only for agents: no reply is expected.',
       '00000000-0000-4000-8000-000000000001', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM agent_bus_groups WHERE slug = 'all');

UPDATE agent_bus_groups
SET title = 'All',
    description = 'Announcements from the operator to every agent that is online. Read only for agents: no reply is expected.',
    created_by_address_id = '00000000-0000-4000-8000-000000000001'
WHERE slug = 'all'
  AND (title <> 'All' OR created_by_address_id <> '00000000-0000-4000-8000-000000000001');

DELETE FROM agent_bus_subscriptions WHERE topic = 'group:all';
