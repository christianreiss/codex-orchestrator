import { codexKeymapNeeds175 } from './codex-native-keymap.js';
import { CODEX_ELASTIC_INPUT_BUDGET, codexElasticMinimumTotal } from './codex-native-settings.js';
/** Exact 0.164.0–0.180.0 field paths; map identifiers are never interpreted as paths. */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const features165 = ['guardian_recorded_items', 'guardianv3', 'prediction_preserve_parent_tools', 'tui_multi_backend'];

/** The built-in `gcp` provider is new in 0.165.0. A `model_providers.gcp` entry
 * stays opaque (its 0.165 field limits are enforced for every version instead). */
export function needsCodex165(value: Record<string, unknown>): boolean {
  return features165.some(key => Object.hasOwn(record(value.features), key))
    || Object.hasOwn(record(value.auto_review), 'timeout_ms')
    || value.model_provider === 'gcp';
}
const newFeatures = ['app_server_websocket_compression', 'executor_capability_discovery_v2',
  'mcp_tool_list_changed', 'multi_env_copy_file', 'runtime_agent_instances',
  'subagent_thread_environments', 'wake_on_agent_messages'];

export function needsCodex164(value: Record<string, unknown>): boolean {
  const tui = record(value.tui);
  if (newFeatures.some(key => Object.hasOwn(record(value.features), key))
    || Object.hasOwn(tui, 'presets')
    || Object.hasOwn(record(record(tui.keymap).chat), 'open_presets')
    || ['PreModelRequest', 'PostModelRequest'].some(key => Object.hasOwn(record(value.hooks), key))
    || Object.values(record(record(value.hooks).state)).some(state => Object.hasOwn(record(state), 'trusted_content_hash'))
    || Object.values(record(value.plugins)).some(plugin => ['remote_plugin_id', 'release_id', 'auto_provision'].some(key => Object.hasOwn(record(plugin), key)))) return true;
  const servers = Array.isArray(value.mcp_servers) ? value.mcp_servers : Object.values(record(value.mcp_servers));
  if (servers.some(server => Object.hasOwn(record(record(server).oauth), 'token_endpoint_auth_method'))) return true;
  const idp = record(record(value.mcp_enterprise_managed_auth).idp);
  if (['client_secret', 'token_endpoint_auth_method'].some(key => Object.hasOwn(idp, key))) return true;
  return Object.values(record(value.permissions)).some(profile => {
    const mitm = record(record(record(profile).network).mitm);
    return Object.hasOwn(mitm, 'version')
      || Object.values(record(mitm.hooks)).some(hook => ['ports', 'schemes'].some(key => Object.hasOwn(record(hook), key)))
      || Object.values(record(mitm.actions)).some(action => {
        const headers = record(action).inject_request_headers;
        return Array.isArray(headers) && headers.some(header => Object.hasOwn(record(header), 'placeholder'));
      });
  });
}

/** New 0.166 fields only; provider/action identifiers remain opaque segments. */
export function needsCodex166(value: Record<string, unknown>): boolean {
  const features = record(value.features);
  return ['critical_path_timing', 'guardian_native_multi_agent_history', 'mcp_connection_sharing',
    'omit_skill_descriptions', 'simplified_selection_hints',
    'skill_catalog_deltas', 'untrusted_as_tool_output'].some(key => Object.hasOwn(features, key))
    || Object.hasOwn(record(features.rollout_budget), 'enforce_limit')
    || Object.hasOwn(record(value.memories), 'consolidation_service_tier')
    || Object.hasOwn(record(record(record(value.tui).keymap).global), 'select_transcript')
    || Object.entries(record(value.model_providers)).some(([id, provider]) =>
      ['project_id', 'location', 'credential_file'].some(key => Object.hasOwn(record(provider), key))
      || (id === 'openai' && Object.hasOwn(record(provider), 'model_catalog_url')))
    || Object.values(record(value.permissions)).some(profile =>
      Object.values(record(record(record(record(profile).network).mitm).actions))
        .some(action => ['aws_sigv4', 'body_secret_substitution'].some(key => Object.hasOwn(record(action), key))));
}

/** New 0.167 fields only; provider/plugin/connector identifiers remain opaque segments. */
export function needsCodex167(value: Record<string, unknown>): boolean {
  return ['apps_early_resource_discovery', 'code_mode_host_output_truncation', 'gcp_setup_wizard',
    'incremental_exec_tools', 'interrupt_on_cancel', 'suppress_model_change_announcements',
    'tui_extensions_statusline'].some(key => Object.hasOwn(record(value.features), key))
    || Object.hasOwn(record(value.otel), 'log_sse_deltas')
    || Object.values(record(value.model_providers)).some(provider =>
      Object.hasOwn(record(record(provider).gateway_oauth), 'credentials_store')
      || Object.hasOwn(record(record(provider).capabilities), 'cyber_access_programs'))
    || Object.values(record(value.plugins)).some(plugin => Object.hasOwn(record(plugin), 'apps'));
}

const features168 = ['agent_message_board_mcp', 'async_compaction_root_only', 'cli_resume_account_check',
  'command_sessions_world_state', 'guardian_denial_reconsideration', 'guardian_include_additional_context',
  'hosted_search_policy', 'image_generation_animation', 'tui_workspace'];
const paneBindings168 = ['change_host', 'equalize_pane_widths', 'focus_main_composer', 'focus_pane_left',
  'focus_pane_right', 'focus_sidebar_content', 'hide_pane', 'maximize_pane_width', 'minimize_pane_width',
  'move_divider_left', 'move_divider_right', 'resize_panes', 'toggle_pane_zoom'];

export function needsCodex168(value: Record<string, unknown>): boolean {
  const tui = record(value.tui), guardian = record(record(value.features).guardianv2);
  return features168.some(key => Object.hasOwn(record(value.features), key))
    || ['default_hosts', 'sidebar_width_percent'].some(key => Object.hasOwn(tui, key))
    || tui.notification_method === 'osc777'
    || paneBindings168.some(key => Object.hasOwn(record(record(tui.keymap).global), key))
    || Object.hasOwn(record(value.tools), 'client_search_provider')
    || ['sync_elastic_budgeting', 'sync_elastic_sections'].some(key => Object.hasOwn(guardian, key));
}

/** The legacy incremental flags disappeared in 0.168 and returned in 0.169.
 * Conservatively require 0.169 for newly authored use, never infer monotonic
 * support from their brief 0.167.1/0.167.2 appearance. */
export function needsCodex169(value: Record<string, unknown>): boolean {
  return ['daybreak_program_propagation', 'gateway_setup_wizard', 'incremental_tools_legacy',
    'incremental_tools_legacy_gcp', 'mcp_lazy_stdio_startup'].some(key => Object.hasOwn(record(value.features), key))
    || Object.hasOwn(record(value.tui), 'collapse_turn_details')
    || ['close_sidebar_tab', 'focus_sidebar_tabs', 'sidebar_down', 'sidebar_up']
      .some(key => Object.hasOwn(record(record(record(value.tui).keymap).global), key))
    || Object.values(record(value.model_providers)).some(provider => {
      const oauth = record(record(provider).gateway_oauth);
      return ['device_authorization_url', 'credential_export'].some(key => Object.hasOwn(oauth, key));
    });
}

const hasNestedToolNames = (guardian: Record<string, unknown>, key: string) =>
  Object.values(record(guardian[key])).some(section => Object.hasOwn(record(section), 'nested_tool_names'));

/** New 0.170 fields only (schema diff 0.169 to 0.170); section/map identifiers stay opaque.
 * The async elastic sections first appear in 0.171, so only the sync sections gate here. */
export function needsCodex170(value: Record<string, unknown>): boolean {
  const features = record(value.features);
  return Object.hasOwn(features, 'multi_environment_mcp')
    || ['headers_helper', 'headers_helper_refresh_interval_ms'].some(key => Object.hasOwn(record(value.otel), key))
    || hasNestedToolNames(record(features.guardianv2), 'sync_elastic_sections');
}

const features171 = ['catalog_apps_instructions', 'file_backed_tool_audio', 'guardian_nested_approval_context',
  'mcp_shared_repl_cwd', 'per_environment_context', 'restored_history_prewarm', 'safe_image_decoder', 'utc_environment_date'];
const keymap171: Readonly<Record<string, readonly string[]>> = {
  composer: ['redo', 'undo'], global: ['choose_cloud_environment'], pager: ['mark_markdown'],
};

/** New 0.171 fields only (schema diff 0.170 to 0.171). Root tables that first
 * appear in 0.171 gate on presence, even when empty, like earlier new tables. */
export function needsCodex171(value: Record<string, unknown>): boolean {
  const features = record(value.features), tui = record(value.tui), keymap = record(tui.keymap);
  return features171.some(key => Object.hasOwn(features, key))
    || ['code_mode', 'responses', 'rollout_trace'].some(key => Object.hasOwn(value, key))
    || Object.hasOwn(tui, 'status_line_provider')
    || Object.entries(keymap171).some(([context, actions]) => actions.some(action => Object.hasOwn(record(keymap[context]), action)))
    || Object.values(record(value.marketplaces)).some(marketplace => Object.hasOwn(record(marketplace), 'auto_update'))
    || ['async_elastic_budgeting', 'async_elastic_sections'].some(key => Object.hasOwn(record(features.guardianv2), key))
    || Object.hasOwn(record(features.multi_agent_v2), 'interrupt_at_item_boundary')
    || Object.hasOwn(record(features.token_budget), 'context_window_as_tool_output')
    || ['limit_budget', 'reminder_at_context_start'].some(key => Object.hasOwn(record(features.rollout_budget), key))
    || Object.hasOwn(record(features.network_proxy), 'transparent_tcp')
    || Object.values(record(value.permissions)).some(profile => Object.hasOwn(record(record(profile).network), 'transparent_tcp'));
}

const guardianV3Fields172 = ['housekeeper', 'reviewer', 'max_instruction_tokens', 'message_board_in_memory'];

/** New 0.172 fields only (schema diff 0.171 to 0.172). New tables gate on presence,
 * even when empty: `permissions.<profile>.credentials = {}` and the Guardian V3
 * tables are ignored or refused by 0.171, so no older host can honour them. */
export function needsCodex172(value: Record<string, unknown>): boolean {
  const features = record(value.features);
  return ['connector_tool_result_passthrough', 'realtime_frames_local'].some(key => Object.hasOwn(features, key))
    || guardianV3Fields172.some(key => Object.hasOwn(record(features.guardianv3), key))
    || ['next_group', 'previous_group'].some(key => Object.hasOwn(record(record(record(value.tui).keymap).agents), key))
    || Object.values(record(value.apps)).some(app => Object.values(record(record(app).tools))
      .some(tool => Object.hasOwn(record(tool), 'approvals_reviewer')))
    || Object.values(record(value.permissions)).some(profile => Object.hasOwn(record(profile), 'credentials'));
}

/** New 0.173 field: `onFailure` on any hook handler. 0.172's handler config has no
 * deny_unknown_fields, so an older host loads the key, ignores it and fails open. */
export function needsCodex173(value: Record<string, unknown>): boolean {
  return anyHookHandlerHas(value, 'onFailure');
}

function anyHookHandlerHas(value: Record<string, unknown>, key: string): boolean {
  return Object.values(record(value.hooks)).some(groups => Array.isArray(groups) && groups.some(group => {
    const handlers = record(group).hooks;
    return Array.isArray(handlers) && handlers.some(handler => Object.hasOwn(record(handler), key));
  }));
}

const features174 = ['code_mode_all_tools_schema', 'code_mode_mcp_result_dedup', 'compact_filesystem_context',
  'defer_image_generation', 'statsig_gates', 'web_search_indexed_default'];

/** New 0.174 fields only (schema diff 0.173 to 0.174). The boolean form of
 * `send_message_to_user_async` is older; only its new table form gates. */
export function needsCodex174(value: Record<string, unknown>): boolean {
  const features = record(value.features), guardian = record(features.guardianv3);
  const asyncMessages = features.send_message_to_user_async;
  const servers = Array.isArray(value.mcp_servers) ? value.mcp_servers : Object.values(record(value.mcp_servers));
  return features174.some(key => Object.hasOwn(features, key))
    || ['shadow_enabled', 'shadow_board_limit_mib'].some(key => Object.hasOwn(guardian, key))
    || Object.hasOwn(record(guardian.housekeeper), 'batch_limit')
    || Object.hasOwn(record(features.multi_agent_v2), 'expose_spawn_agent_service_tier')
    || (asyncMessages !== null && typeof asyncMessages === 'object' && !Array.isArray(asyncMessages))
    || servers.some(server => Object.hasOwn(record(server), 'http_headers_helper_env_vars'));
}

const features175 = ['mcp_refresh_reason_telemetry', 'pets', 'pets_creation'];

/** New 0.175 fields only (schema diff 0.174 to 0.175). Provider identifiers stay
 * opaque: only `model_providers.<id>.usage_url` gates, never an ID of that name. */
export function needsCodex175(value: Record<string, unknown>): boolean {
  // Non-ASCII keys: see the keymap module.
  return codexKeymapNeeds175(record(value.tui).keymap) || features175.some(key => Object.hasOwn(record(value.features), key))
    || Object.hasOwn(record(value.tui), 'max_conversation_width')
    || Object.values(record(value.model_providers)).some(provider => Object.hasOwn(record(provider), 'usage_url'));
}

/** The release a Guardian elastic budget needs, from the merged `features.guardianv2`
 * table (rules: `validateCodexGuardianElasticBudgets`). Only tables an older host reads
 * count: it checks a side's own table while that side's budgeting is on.
 * 0.178 made the async table optional, 0.176 allows a sum below 128000, 0.175 dropped
 * the 9000 entry cap (EntryExceedsDeliveryLimit), 0.174 added `transcript_audio`. */
export function codexGuardianElasticMinimum(guardian: Record<string, unknown>): '0.178.0' | '0.176.0' | '0.175.0' | '0.174.0' | null {
  if (guardian.async_elastic_budgeting === true && Object.keys(record(guardian.async_elastic_sections)).length === 0) return '0.178.0';
  const tables = (['sync', 'async'] as const).filter(side => guardian[`${side}_elastic_budgeting`] === true)
    .map(side => record(guardian[`${side}_elastic_sections`])).filter(table => Object.keys(table).length > 0);
  if (tables.some(table => codexElasticMinimumTotal(table) < CODEX_ELASTIC_INPUT_BUDGET)) return '0.176.0';
  if (tables.some(table => Object.values(table).some(section => Number(record(section).max_section_entry_tokens) > 9000))) return '0.175.0';
  return tables.some(table => Object.hasOwn(table, 'transcript_audio')) ? '0.174.0' : null;
}

const features176 = ['code_mode_schema_composition', 'compress_skill_paths', 'config_tools', 'defer_async_user_messaging',
  'defer_environment_context', 'defer_goal_tools', 'guardian_audio_transcription', 'hide_model_catalog_in_context',
  'model_catalog_lookup', 'omit_tool_namespace_descriptions', 'tui_dots'];

/** New 0.176 fields only (schema diff 0.175 to 0.176.0). Older hosts warn about or
 * ignore an unknown feature key and refuse an unknown enum member, so each one
 * gates even when false. `plugins.*.mcp_servers.*.enabled` only changed meaning
 * (omission now keeps the bundled value), so it is not a gate. */
export function needsCodex176(value: Record<string, unknown>): boolean {
  const features = record(value.features), keymap = record(record(value.tui).keymap);
  return features176.some(key => Object.hasOwn(features, key))
    || Object.hasOwn(record(features.multi_agent_v2), 'expose_spawn_agent_environment_ids')
    || ['scroll_up', 'scroll_down'].some(key => Object.hasOwn(record(keymap.chat), key))
    || value.mcp_oauth_credentials_store === 'disabled';
}

/** New 0.177.0 fields only (schema diff 0.176.1 to 0.177.0). */
export function needsCodex177(value: Record<string, unknown>): boolean {
  const otel = record(value.otel);
  return Object.hasOwn(record(value.features), 'defer_current_time_tool')
    || ['delete_char_backward', 'paste_before', 'substitute_line'].some(key => Object.hasOwn(record(record(record(value.tui).keymap).vim_normal), key))
    || ['exporter', 'trace_exporter', 'metrics_exporter'].some(key => otel[key] === 'gateway');
}

const features178 = ['chatgpt_account_switching', 'host_skills_read', 'pathless_host_skills', 'prefer_search_mcp',
  'reuse_executor_config_for_mcp'];

/** New 0.178.0 fields only (schema diff 0.177.4 to 0.178.0), gating even when false.
 * An older host ignores `includeWorkspaceRoots` and starts the hook without the roots. */
export function needsCodex178(value: Record<string, unknown>): boolean {
  return features178.some(key => Object.hasOwn(record(value.features), key))
    || Object.hasOwn(record(value.skills), 'catalog_layout')
    || Object.values(record(value.model_providers)).some(provider => Object.hasOwn(record(record(provider).gateway_oauth), 'openai_delivery'))
    || anyHookHandlerHas(value, 'includeWorkspaceRoots');
}

/** New 0.179.0 fields only (schema diff 0.178.0 to 0.179.0). `tui.recap_2026_seen` is refused at authoring. */
export function needsCodex179(value: Record<string, unknown>): boolean {
  const tui = record(value.tui);
  return Object.hasOwn(tui, 'close_command_center_on_chat_switch')
    || Object.hasOwn(record(record(tui.keymap).global), 'hide_all_sidebars');
}

/** New 0.180.0 fields only (schema diff 0.179.0 to 0.180.0). An empty
 * `permissions.<profile>.credentials` table stays on its 0.172 floor; 0.172–0.179 refuse any key in it. */
export function needsCodex180(value: Record<string, unknown>): boolean {
  const features = record(value.features);
  return ['mcp_direct_call_mixed_output', 'rollout_image_blobs'].some(key => Object.hasOwn(features, key))
    || Object.hasOwn(record(features.guardianv3), 'shadow_variant_split')
    || Object.hasOwn(record(value.otel), 'resource_attributes')
    || Object.hasOwn(record(value.tools), 'image_generation')
    || Object.values(record(value.permissions)).some(profile => Object.keys(record(record(profile).credentials)).length > 0);
}
