/**
 * Tables and columns the server no longer maps that are still in the database. The release
 * after the one that stopped reading them drops them, so that an earlier
 * commit can still be deployed in between.
 */
export const TABLES_AWAITING_DROP: ReadonlySet<string> = new Set([
  'dashboard_graph_quota_snapshots',
  'shared_memory_chunks',
]);

export const COLUMNS_AWAITING_DROP: ReadonlySet<string> = new Set([
  'chatgpt_usage_snapshots.approx_cloud_messages',
  'chatgpt_usage_snapshots.approx_local_messages',
  'chatgpt_usage_snapshots.credit_balance',
  'chatgpt_usage_snapshots.has_credits',
  'chatgpt_usage_snapshots.raw',
  'chatgpt_usage_snapshots.unlimited',
  'chatty_sessions.summary_enc',
  'coord_project_boards.claim_ttl_seconds',
  'coord_project_cards.claim_expires_at',
  'coord_project_cards.claim_ownership_mode',
  'coord_project_cards.source_todo_id',
  'shared_memories.chunk_index_pending',
  'workflow_run_tasks.claim_lease_until',
  'workflow_run_tasks.claim_ownership_mode',
  'workflow_runs.coordinator_lease_until',
  'workflow_runs.coordinator_ownership_mode',
]);
