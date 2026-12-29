/**
 * The orchestrator's MCP tools that only read.
 *
 * `tools/list` marks each of them with `annotations.readOnlyHint: true`. Claude
 * Code needs that mark: in plan mode it asks before every MCP tool without it,
 * and neither a `permissions.allow` rule nor a session started in auto or bypass
 * mode changes that ("Cannot call … while in plan mode", measured with 2.1.357).
 *
 * A tool belongs here only if no call of it changes fleet state. Bookkeeping of
 * the read itself (access logs, download counters, a worktree heartbeat) does
 * not count. A write listed here would run in plan mode without a question.
 */
export const READ_ONLY_TOOLS = [
  'feedback_preflight',
  'feedback_list',
  'feedback_get',
  'host_spawn_status',
  'memory_retrieve',
  'memory_search',
  'shared_memory_list',
  'shared_memory_read',
  'shared_memory_search',
  'secret_list',
  'secret_search',
  'secret_get',
  'project_list',
  'project_summary',
  'project_detail',
  'project_changes',
  'project_files',
  'project_file_read',
  'project_notes',
  'project_memory_get',
  'project_memory_list',
  'project_memory_search',
  'project_feedback_list',
  'project_changelog_list',
  'project_changelog_search',
  'skill_list',
  'skill_retrieve',
  'workflow_list',
  'workflow_get',
  'workflow_run_list',
  'workflow_run_get',
  'resource_list',
  'resource_read',
  // The board ops of kind `read` (held equal by the unit test), then the 1.0 adapters.
  'board_get',
  'board_rules',
  'board_members_list',
  'board_cards_search',
  'board_cards_get',
  'board_changes_since',
  'questions_list',
  'inbox_get',
  'project_board_list',
  'project_card_get',
  'git_list',
  'git_merge_status',
  'slop_job_list',
  'slop_job_get',
  'slop_job_result',
  'slop_job_diff',
  'transfer_list',
  'transfer_info',
  'transfer_get',
  'fs_read_file',
  'fs_list_dir',
  'fs_file_exists',
  'fs_stat',
  'fs_search_in_files',
  'schedule_list',
  'schedule_get',
  'api_key_request_status',
  'plan_list',
  'plan_get',
  'plan_next',
] as const;

const READ_ONLY = new Set<string>(READ_ONLY_TOOLS);

export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY.has(name);
}

/**
 * Reads that stay out of the Claude allowlist: a secret's value and the
 * server's own file system keep whatever check the session's mode applies.
 */
const NOT_PREAPPROVED = new Set<string>([
  'secret_get',
  'fs_read_file',
  'fs_list_dir',
  'fs_file_exists',
  'fs_stat',
  'fs_search_in_files',
]);

export const PREAPPROVED_READ_TOOLS: readonly string[] = READ_ONLY_TOOLS.filter((name) => !NOT_PREAPPROVED.has(name));
