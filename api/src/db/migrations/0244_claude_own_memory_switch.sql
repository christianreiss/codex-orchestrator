-- Claude's own memory has a switch of its own (versions row claude_own_memory,
-- docs/interface-clx.md, "Switching Claude's own memory off"). Until now it was
-- the native setting autoMemoryEnabled, which new input now rejects. An "off" in
-- the current Claude configuration becomes the switch; a stored true needs no
-- row, because on is the default. Then the key leaves every stored document.
-- Only the native root leaf is touched: siblings, literal map keys, other
-- engines and historical body/sha256 stay, as in 0133.
--
-- Idempotent: INSERT IGNORE keeps a choice already made, and the second run
-- finds no key to take over.
INSERT IGNORE INTO versions (name, version, updated_at)
SELECT 'claude_own_memory', '0', DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%sZ')
FROM client_config_documents
WHERE id = (SELECT MAX(id) FROM client_config_documents WHERE engine = 'claude')
  AND JSON_TYPE(JSON_EXTRACT(settings, '$.native_settings')) = 'OBJECT'
  AND JSON_CONTAINS(settings, 'false', '$.native_settings.autoMemoryEnabled') = 1;

UPDATE client_config_documents
SET settings = JSON_REMOVE(settings, '$.native_settings.autoMemoryEnabled')
WHERE engine = 'claude'
  AND JSON_TYPE(JSON_EXTRACT(settings, '$.native_settings')) = 'OBJECT'
  AND JSON_CONTAINS_PATH(settings, 'one', '$.native_settings.autoMemoryEnabled');
