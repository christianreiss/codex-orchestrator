/**
 * Tables and columns the server no longer maps that are still in the database. The release
 * after the one that stopped reading them drops them, so that an earlier
 * commit can still be deployed in between.
 */
export const TABLES_AWAITING_DROP: ReadonlySet<string> = new Set([]);

export const COLUMNS_AWAITING_DROP: ReadonlySet<string> = new Set([
  // Unmapped and no longer written; the release before still clears it.
  'chatty_sessions.summary_enc',
]);
