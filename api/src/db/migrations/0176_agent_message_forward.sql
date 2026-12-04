-- A participant may forward an original message to a named peer (feedback 8625abd9).
-- forwarded_message_id names the original; forwarded_enc is the secretbox JSON snapshot
-- of its metadata and body taken at send time. The recipient gets no read right on the
-- original, so the copy is what it sees. NULL on every ordinary message.
SET @forward_id_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'agent_bus_messages' AND COLUMN_NAME = 'forwarded_message_id'
);
SET @forward_id_ddl = IF(@forward_id_exists = 0,
  'ALTER TABLE agent_bus_messages ADD COLUMN forwarded_message_id CHAR(36) NULL',
  'DO 0');
PREPARE forward_id_statement FROM @forward_id_ddl;
EXECUTE forward_id_statement;
DEALLOCATE PREPARE forward_id_statement;
SET @forward_enc_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'agent_bus_messages' AND COLUMN_NAME = 'forwarded_enc'
);
SET @forward_enc_ddl = IF(@forward_enc_exists = 0,
  'ALTER TABLE agent_bus_messages ADD COLUMN forwarded_enc LONGTEXT NULL',
  'DO 0');
PREPARE forward_enc_statement FROM @forward_enc_ddl;
EXECUTE forward_enc_statement;
DEALLOCATE PREPARE forward_enc_statement;
