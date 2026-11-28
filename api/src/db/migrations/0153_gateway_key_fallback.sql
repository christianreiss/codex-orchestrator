-- Per-gateway-key fallback source: NULL means none. Only meaningful beside a
-- pinned source: `fallback='emulated'` with `source='upstream'` answers through
-- the subscription backend when no provider API key could take the request
-- (none configured, all cooling or refused, provider unreachable). A key with
-- NULL `source` follows the surface defaults (`api_surface_source_<surface>`,
-- `api_surface_fallback_<surface>`) and ignores this column. A separate column
-- instead of a wider `source` vocabulary, so code without it degrades to the
-- provider key only (fail closed).
SET @oak_fallback_exists=(SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='openai_api_keys' AND column_name='fallback');
SET @oak_fallback_ddl=IF(@oak_fallback_exists=0,'ALTER TABLE openai_api_keys ADD COLUMN fallback VARCHAR(16) NULL','SELECT 1');
PREPARE oak_fallback_stmt FROM @oak_fallback_ddl;
EXECUTE oak_fallback_stmt;
DEALLOCATE PREPARE oak_fallback_stmt;
