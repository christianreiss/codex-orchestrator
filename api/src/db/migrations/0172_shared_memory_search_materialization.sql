-- Existing SQL segments are usable. Owner writes flag the canonical document for a future standalone search.
SET @add_chunk_marker = IF(EXISTS(
  SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE()
    AND table_name = 'shared_memories' AND column_name = 'chunk_index_pending'),
  'DO 0', 'ALTER TABLE shared_memories ADD COLUMN chunk_index_pending TINYINT UNSIGNED NOT NULL DEFAULT 0');
PREPARE stmt FROM @add_chunk_marker;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @add_chunk_index = IF(EXISTS(
  SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE()
    AND table_name = 'shared_memories' AND index_name = 'idx_shared_memory_chunk_pending'),
  'DO 0', 'ALTER TABLE shared_memories ADD INDEX idx_shared_memory_chunk_pending (chunk_index_pending, id)');
PREPARE stmt FROM @add_chunk_index;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
