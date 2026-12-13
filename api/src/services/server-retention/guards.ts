export const SERVER_RETENTION_SECONDS = 86400;
export const RETENTION_BATCH_SIZE = 100;
export const RETENTION_BATCH_YIELD_MS = 1000;

/**
 * The server's own bus address (`SERVER_ADDRESS_ID` in agent-messaging/groups.ts,
 * repeated here so retention imports nothing from messaging). Every QUOTA/1,
 * PRESENCE/1, WATCHDOG/1 and schedule notice opens a conversation with it, and
 * it almost always has some notice queued, so an address-wide hold on it would
 * keep every one of those conversations forever (2026-12-09: 6,657 of 13,455
 * stale conversations). Its holds are judged per conversation instead.
 */
export const RETENTION_SERVER_ADDRESS_ID = '00000000-0000-4000-8000-000000000001';
