-- Board events in the project activity log (card #3).
--
-- Board events are `coord_project_events` rows, so `project_changes` keeps
-- seeing board activity and the per-project `seq` is the gap-free cursor of
-- `board_changes_since`. Three columns let a reader find a card's history and
-- attribute it without parsing `payload_json`:
--
--   actor_id      the principal (`agent:<address>`, `admin:<user>`, `system`)
--   card_id       the card the event is about
--   card_revision the card revision the event produced
--
-- and one index serves "history of this card, newest first".
--
-- MySQL has no `ADD COLUMN IF NOT EXISTS`, so each change sits behind an
-- information_schema guard (the pattern of 0032 and 0099).
--
-- The backfill names the card of every event the 1.0 board wrote
-- (`entity_type = 'card'`, a 36-character id). It only touches rows whose
-- `card_id` is still NULL, so a second run matches nothing.
--
-- The index build reads the whole table. Check its size before a production
-- deploy; InnoDB builds it online.

SET @board_event_column_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='coord_project_events' AND column_name='actor_id');
SET @board_event_column_ddl=IF(@board_event_column_exists=0,'ALTER TABLE coord_project_events ADD COLUMN actor_id VARCHAR(191) NULL','SELECT 1');
PREPARE board_event_column_stmt FROM @board_event_column_ddl;
EXECUTE board_event_column_stmt;
DEALLOCATE PREPARE board_event_column_stmt;

SET @board_event_column_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='coord_project_events' AND column_name='card_id');
SET @board_event_column_ddl=IF(@board_event_column_exists=0,'ALTER TABLE coord_project_events ADD COLUMN card_id CHAR(36) NULL','SELECT 1');
PREPARE board_event_column_stmt FROM @board_event_column_ddl;
EXECUTE board_event_column_stmt;
DEALLOCATE PREPARE board_event_column_stmt;

SET @board_event_column_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='coord_project_events' AND column_name='card_revision');
SET @board_event_column_ddl=IF(@board_event_column_exists=0,'ALTER TABLE coord_project_events ADD COLUMN card_revision INT UNSIGNED NULL','SELECT 1');
PREPARE board_event_column_stmt FROM @board_event_column_ddl;
EXECUTE board_event_column_stmt;
DEALLOCATE PREPARE board_event_column_stmt;

SET @board_event_index_exists=(SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='coord_project_events' AND index_name='idx_coord_project_events_card');
SET @board_event_index_ddl=IF(@board_event_index_exists=0,'ALTER TABLE coord_project_events ADD INDEX idx_coord_project_events_card (card_id, id)','SELECT 1');
PREPARE board_event_index_stmt FROM @board_event_index_ddl;
EXECUTE board_event_index_stmt;
DEALLOCATE PREPARE board_event_index_stmt;

UPDATE coord_project_events
   SET card_id = entity_id
 WHERE entity_type = 'card'
   AND card_id IS NULL
   AND CHAR_LENGTH(entity_id) = 36;
