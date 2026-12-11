-- Agent roles are retired (2026-12-11). Release 1 (9d876a094, cxx 0.9.243)
-- removed every reader and writer of these tables and kept them owner-cold.
-- This drop ships in a later deploy, after every API instance ran that build,
-- so an outgoing or restarting old API never met a missing table (the same
-- two-step rule as 0019 and 0147). There are no foreign keys to or from these
-- tables. The module switch row goes with them. Idempotent: IF EXISTS drops
-- and a keyed DELETE.

DROP TABLE IF EXISTS agent_role_proposal_events;
DROP TABLE IF EXISTS agent_role_proposals;
DROP TABLE IF EXISTS agent_role_assignments;
DROP TABLE IF EXISTS agent_role_version_files;
DROP TABLE IF EXISTS agent_role_blobs;
DROP TABLE IF EXISTS agent_role_versions;
DROP TABLE IF EXISTS agent_roles;

DELETE FROM versions WHERE name = 'roles_enabled';
