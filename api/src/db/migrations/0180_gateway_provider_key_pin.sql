-- Per-gateway-key provider key pin: NULL means the normal failover order.
-- Only meaningful beside a pinned `source='upstream'`: the forward tries this
-- `provider_api_keys` id first and fails over to the provider's other keys as
-- before. A key with NULL `source` follows the surface defaults (including
-- `api_surface_provider_key_<surface>`) and ignores this column. No foreign
-- key: deleting a provider key clears its pins in the same mutation, and a
-- stale id is simply not a candidate (normal order).
SET @oak_pin_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='openai_api_keys' AND column_name='provider_key_id');
SET @oak_pin_ddl=IF(@oak_pin_exists=0,'ALTER TABLE openai_api_keys ADD COLUMN provider_key_id BIGINT UNSIGNED NULL','SELECT 1');
PREPARE oak_pin_stmt FROM @oak_pin_ddl;
EXECUTE oak_pin_stmt;
DEALLOCATE PREPARE oak_pin_stmt;
