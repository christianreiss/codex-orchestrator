-- Last contact for hosts that 0082 left empty (2026-12-21).
--
-- 0082 backfilled hosts.last_contact_at from surviving log rows and from
-- last_cron_check as they stood then. A host whose logs were already pruned and
-- whose cron report came later kept NULL, so the console showed it as "Not
-- installed yet" although it had reported. A cron report is a genuine host
-- contact, so it fills the gap. Provider auth times (last_refresh) are not
-- contact evidence and are not used.
--
-- Idempotent: only NULL rows are touched.

UPDATE hosts
SET last_contact_at = last_cron_check
WHERE last_contact_at IS NULL
  AND last_cron_check IS NOT NULL
  AND last_cron_check <> '';
