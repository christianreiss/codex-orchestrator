/**
 * Codex 0.180.0 native configuration, audited 2026-12-25.
 * Schema: https://raw.githubusercontent.com/openai/codex/rust-v0.180.0/codex-rs/core/config.schema.json
 * (tag commit cc8ab2ea5654c15673ca3095fee461c88429a0c3)
 * Original SHA-256: e5ff90a8c1114935bd1d81ef0a1276d96b50a2238da56b1e3435a6c5484fe9da.
 * The bundled copy is that file plus four definitions upstream dropped while
 * older fleet hosts still honour them, so stored values for those hosts stay
 * valid: `realtime.voice` (RealtimeVoice, from 0.173.0),
 * `tools.client_search_provider` (WebSearchProvider, from 0.172.0),
 * `features.hosted_search_policy` (root and profile features, from 0.172.0) and
 * `features.incremental_tools_legacy_gcp` (root and profile features, from 0.179.0).
 * client-config.ts omits them for hosts that ignore them.
 * Feature retirement comes from `codex features list` and the feature registry,
 * not the schema: upstream usually, but not always, retains removed keys there.
 */
import { Ajv } from 'ajv';
import { posix, win32 } from 'node:path';
import { validateCodexKeymapSettings } from './codex-native-keymap.js';
import { validateCodexMitmSettings } from './codex-native-mitm.js';
import { validateCodexCredentialMasking } from './codex-native-credentials.js';
import { endpoint, validateCodexGatewayOAuth } from './codex-gateway-oauth.js';
import schema from './codex-config-schema.json' with { type: 'json' };
import { ValidationError } from '../http/errors.js';
import { MODEL_REASONING_EFFORTS, CODEX_MODEL_DEFAULT_REASONING_EFFORTS } from './codex-model-capabilities.js';
import { upgradeCodexModelId } from './codex-model-upgrades.js';

export const CODEX_RETIRED_FEATURE_KEYS: readonly string[] = [
  "apply_patch_freeform",
  "apply_patch_preserve_line_endings",
  "apps_mcp_path_override",
  "code_mode_buffered_exec",
  "code_mode_tool_description_first",
  "codex_git_commit",
  "collaboration_modes",
  "elevated_windows_sandbox",
  "enable_fanout",
  "experimental_windows_sandbox",
  "external_migration",
  "guardian_ext",
  "image_detail_original",
  "item_ids",
  "js_repl",
  "js_repl_tools_only",
  "local_thread_store_shared_compression",
  "multi_agent",
  "multi_agent_mode",
  "personality",
  "plugin_hooks",
  "plugin_discovery_prefetch",
  "realtime_conversation",
  "stable_environment_tools",
  "worktrees",
  "remote_compaction_v2",
  "remote_control",
  "remote_models",
  "request_rule",
  "resize_all_images",
  "responses_websockets",
  "responses_websockets_v2",
  "search_tool",
  "send_async_message",
  "shell_zsh_fork",
  "skill_env_var_dependency_prompt",
  "sqlite",
  "steer",
  "terminal_resize_reflow",
  "tool_search",
  "tool_search_always_defer_mcp_tools",
  "transcript_v2",
  "tui_app_server",
  "unavailable_dummy_tools",
  "undo",
  "unified_exec_zsh_fork",
  "use_legacy_landlock",
  "use_linux_sandbox_bwrap",
  "web_search_cached",
  "web_search_request",
  "workspace_owner_usage_nudge",
  "enable_experimental_windows_sandbox",
  "request_permissions",
  "voice_transcription",
  "web_search",
  "codex_hooks",
  "guardian_native_action_framing"
];

/** Concrete reasons for retired keys whose generic "removed or deprecated" hint would not say enough. */
const CODEX_RETIRED_FEATURE_REASONS: Readonly<Record<string, string>> = {
  guardian_native_action_framing: 'was removed in Codex 0.174.0 before any release honoured it: native multi-agent v2 Guardian reviews frame the pending call automatically, so the flag has no effect',
};

/** One message for every authoring path (native, structured, profile). */
export function codexRetiredFeatureMessage(field: string, key: string): string {
  return `${field} ${CODEX_RETIRED_FEATURE_REASONS[key] ?? 'is removed or deprecated'}; omit it`;
}

export type NativeSettings = Record<string, unknown>;
export type CodexApprovalPolicy = string | { granular: Record<string, boolean> };

const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
const validate = ajv.compile(schema);
const validateOAuth = ajv.compile({ definitions: schema.definitions, $ref: '#/definitions/McpServerOAuthConfig' });
const validateCredentials = ajv.compile({ definitions: schema.definitions, $ref: '#/definitions/CredentialPermissionsToml' });
const retiredRootKeys = new Set([
  'personality', 'profile', 'profiles', 'model_max_output_tokens',
  'model_supports_reasoning_summaries', 'experimental_instructions_file',
]);
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);

export function nativeRecord(value: unknown): NativeSettings {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as NativeSettings : {};
}

/**
 * The wrapper syncs CODEX_HOME/auth.json (lease, refresh, insecure-host purge);
 * any other native auth store would hide credentials from that sync.
 */
function wrapperOwnsCliAuthStore(native: NativeSettings): boolean {
  return Object.hasOwn(native, 'cli_auth_credentials_store') && native.cli_auth_credentials_store !== 'file';
}

/** Stored compatibility only; authoring must use the strict normalizer first. */
export function normalizeStoredCodexNativeSettings(value: unknown, structuredFeatures?: unknown, upgrades?: Readonly<Record<string, string>>): NativeSettings | undefined {
  const structuredLegacy = nativeRecord(structuredFeatures).multi_agent;
  if ((value === undefined || value === null) && structuredLegacy === false) value = {};
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    return normalizeCodexNativeSettings(value, upgrades);
  }
  let input = nativeRecord(value);
  if (wrapperOwnsCliAuthStore(input)) {
    input = { ...input };
    delete input.cli_auth_credentials_store;
  }
  // Heal only verified obsolete paths, preserving invalid/unknown inputs for
  // strict validation rather than silently replacing their types.
  const healed = { ...input };
  const legacyMultiAgent = typeof structuredLegacy === 'boolean' ? structuredLegacy : nativeRecord(input.features).multi_agent;
  // Removing the deprecated flag must not turn an explicit opt-out into the
  // native default (true). Preserve an explicit successor and V2 precedence.
  const agents = nativeRecord(input.agents);
  if (legacyMultiAgent === false && !Object.hasOwn(agents, 'enabled')
    && (input.agents === undefined || input.agents === agents)) {
    healed.agents = { ...agents, enabled: false };
  }
  const strip = (scope: NativeSettings, keys: string[]) => {
    const out = { ...scope };
    for (const key of keys) delete out[key];
    return out;
  };
  const features = nativeRecord(input.features);
  if (['code_mode_tool_description_first', 'multi_agent', 'plugin_discovery_prefetch']
    .some(key => Object.hasOwn(features, key))) {
    healed.features = strip(features, ['code_mode_tool_description_first', 'multi_agent', 'plugin_discovery_prefetch']);
  }
  if (Object.hasOwn(nativeRecord(features.guardianv2), 'async_classifier_mode')) {
    healed.features = { ...nativeRecord(healed.features), guardianv2: strip(nativeRecord(features.guardianv2), ['async_classifier_mode']) };
  }
  const autoReview = nativeRecord(input.auto_review);
  if (['experimental_policy_template', 'extra_policy'].some(key => Object.hasOwn(autoReview, key))) {
    healed.auto_review = strip(autoReview, ['experimental_policy_template', 'extra_policy']);
  }
  return normalizeCodexNativeSettings(healed, upgrades);
}

function cloneJson(value: unknown, path: string): unknown {
  if (value === null) throw new ValidationError(`${path}: TOML has no null value; omit the key instead`, { param: path });
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((entry, i) => cloneJson(entry, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    const out: NativeSettings = {};
    for (const [key, entry] of Object.entries(value)) {
      if (unsafeKeys.has(key)) throw new ValidationError(`${path}.${key} is not a safe configuration key`, { param: path });
      out[key] = cloneJson(entry, `${path}.${key}`);
    }
    return out;
  }
  throw new ValidationError(`${path} must contain JSON values`, { param: path });
}

/** Authoring boundary: upstream schema constraints, no retired keys or coercion. */
export function normalizeCodexNativeSettings(value: unknown, upgrades?: Readonly<Record<string, string>>): NativeSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('native_settings must be an object', { param: 'native_settings' });
  }
  const out = cloneJson(value, 'native_settings') as NativeSettings;
  for (const key of ['requirements', 'allowed_approval_policies', 'allowed_sandbox_modes', 'allow_managed_hooks_only', 'managed_hooks', 'allow_remote_control']) {
    if (Object.hasOwn(out, key)) throw new ValidationError(`native_settings.${key} belongs to admin-enforced requirements.toml, not user config.toml; configure it through your native device or enterprise policy deployment`, { param: `native_settings.${key}` });
  }
  if (wrapperOwnsCliAuthStore(out)) {
    throw new ValidationError('native_settings.cli_auth_credentials_store is owned by the fleet wrapper, which syncs CODEX_HOME/auth.json; keyring, auto or ephemeral storage would hide credentials from fleet auth sync. Omit it or set "file"', { param: 'native_settings.cli_auth_credentials_store' });
  }
  for (const key of Object.keys(out)) {
    if (retiredRootKeys.has(key)) throw new ValidationError(`native_settings.${key} is retired; use current native settings or profile sidecars`, { param: `native_settings.${key}` });
  }
  for (const key of ['model', 'model_reasoning_effort']) {
    if (Object.hasOwn(out, key)) throw new ValidationError(`native_settings.${key} is owned by the structured model controls; set ${key} outside native_settings`, { param: `native_settings.${key}` });
  }
  const autoReview = nativeRecord(out.auto_review);
  for (const key of ['experimental_policy_template', 'extra_policy']) {
    if (Object.hasOwn(autoReview, key)) throw new ValidationError(`native_settings.auto_review.${key} was removed in Codex 0.169.0; omit it`, { param: `native_settings.auto_review.${key}` });
  }
  if (Object.hasOwn(nativeRecord(out.tui), 'default_hosts')) {
    throw new ValidationError('native_settings.tui.default_hosts is a host-local project/host selection preference; configure it on the native host, not as shared fleet user defaults', { param: 'native_settings.tui.default_hosts' });
  }
  if (Object.hasOwn(nativeRecord(out.tui), 'default_cloud_environments')) {
    throw new ValidationError('native_settings.tui.default_cloud_environments is a host-local Codex Cloud environment choice, keyed by project and local user, that the native TUI writes itself; Codex Cloud chats (--cloud) are not supported under cdx, so it has no effect as shared fleet user defaults', { param: 'native_settings.tui.default_cloud_environments' });
  }
  if (Object.hasOwn(nativeRecord(out.tui), 'recap_2026_seen')) {
    throw new ValidationError('native_settings.tui.recap_2026_seen records whether this device already showed the 2026 recap; the native TUI writes it itself, so omit it from shared fleet user defaults', { param: 'native_settings.tui.recap_2026_seen' });
  }
  const features = nativeRecord(out.features);
  for (const key of Object.keys(features)) {
    if (CODEX_RETIRED_FEATURE_KEYS.includes(key)) throw new ValidationError(codexRetiredFeatureMessage(`native_settings.features.${key}`, key), { param: `native_settings.features.${key}` });
  }
  validateCodexRetiredGuardianSettings(features, 'native_settings.features');
  // Model ids live in several native scopes, including profile sidecars. Migrate
  // known deprecated choices only; provider-specific and future ids pass through.
  const agents = nativeRecord(out.agents);
  const rawSubagentModel = agents.default_subagent_model;
  for (const [record, keys] of [
    [out, ['review_model', 'experimental_realtime_ws_model']],
    [nativeRecord(out.agents), ['default_subagent_model']],
    [nativeRecord(out.memories), ['extract_model', 'consolidation_model']],
  ] as const) {
    for (const key of keys) if (typeof record[key] === 'string') record[key] = upgradeCodexModelId(record[key], upgrades);
  }
  if (typeof rawSubagentModel === 'string' && agents.default_subagent_model !== rawSubagentModel) {
    const model = String(agents.default_subagent_model);
    const rawEffort = agents.default_subagent_reasoning_effort;
    const effort = typeof rawEffort === 'string' ? rawEffort.trim().toLowerCase() : '';
    agents.default_subagent_reasoning_effort = MODEL_REASONING_EFFORTS[model]?.includes(effort)
      ? effort : CODEX_MODEL_DEFAULT_REASONING_EFFORTS[model];
  }
  validateCodexConfigDocument(out);
  return out;
}

/** Native feature switches the fleet cannot run safely; `false` stays authorable (and gated by version). */
const refusedWhenOn: Readonly<Record<string, string>> = {
  chatgpt_account_switching: 'makes Codex store the refresh tokens of further ChatGPT logins in CODEX_HOME/auth.json, the file the fleet syncs, leases and replaces per account',
  rollout_image_blobs: 'moves session images out of the rollout files into a SQLite database that fleet session housekeeping does not scan',
};

/** Validate the final render-equivalent object after explicit fleet overrides. */
export function validateCodexConfigDocument(out: NativeSettings, opts: { partialFeatures?: boolean; path?: string } = {}): void {
  const path = opts.path ?? 'native_settings';
  // resolve_rollout_budget_config, codex-rs/core/src/config/mod.rs (rust-v0.171.0).
  const budget = nativeRecord(nativeRecord(out.features).rollout_budget);
  const budgetPath = `${path}.features.rollout_budget`;
  if (Object.hasOwn(budget, 'limit_tokens') && Object.hasOwn(budget, 'limit_budget')) {
    throw new ValidationError(`${budgetPath}: limit_tokens and limit_budget cannot both be set`, { param: `${budgetPath}.limit_budget` });
  }
  if (!opts.partialFeatures && budget.enabled === true) {
    if (!Object.hasOwn(budget, 'limit_tokens') && !Object.hasOwn(budget, 'limit_budget')) {
      throw new ValidationError(`${budgetPath}.limit_tokens or limit_budget is required when enabled`, { param: `${budgetPath}.limit_tokens` });
    }
    if (!Object.hasOwn(budget, 'reminder_at_remaining_tokens')) {
      throw new ValidationError(`${budgetPath}.reminder_at_remaining_tokens is required when enabled`, { param: `${budgetPath}.reminder_at_remaining_tokens` });
    }
  }
  // FeaturesToml::entries() drops it from user config (codex-rs/features, rust-v0.173.0+):
  // only managed requirements.toml or MDM can set the app-server daemon's update policy.
  if (Object.hasOwn(nativeRecord(out.features), 'daemon_updates')) {
    const field = `${path}.features.daemon_updates`;
    throw new ValidationError(`${field} has no effect in user config.toml: Codex 0.173+ discards it there and reads the app-server daemon's self-update policy only from admin-managed requirements.toml or MDM; configure it through your native device or enterprise policy deployment, or omit it`, { param: field });
  }
  for (const [key, reason] of Object.entries(refusedWhenOn)) {
    if (nativeRecord(out.features)[key] !== true) continue;
    const field = `${path}.features.${key}`;
    throw new ValidationError(`${field} = true ${reason}; omit it or set false`, { param: field });
  }
  if (!validate(out)) {
    const error = validate.errors?.[0];
    const location = error?.instancePath.replaceAll('/', '.') ?? '';
    const property = error?.keyword === 'additionalProperties' ? `.${String(error.params.additionalProperty)}` : '';
    // Only describe paths/rules, never echo settings (which may hold credentials).
    throw new ValidationError(`${path}${location}${property}: ${error?.message ?? 'invalid Codex configuration'}`, { param: `${path}${location}${property}` });
  }
  validateCodexNativeSemantics(out, path);
  // deserialize_guardian_v3_feature, codex-rs/features/src/feature_configs.rs (rust-v0.180.0).
  const split = nativeRecord(nativeRecord(nativeRecord(out.features).guardianv3).shadow_variant_split);
  if (Object.hasOwn(split, 'dedicated_turn') && Number(split.dedicated_turn) + Number(split.persistent) !== 100) {
    const field = `${path}.features.guardianv3.shadow_variant_split`;
    throw new ValidationError(`${field}: dedicated_turn and persistent must sum to 100; Codex refuses to load any other split`, { param: field });
  }
  // Every elastic rule hangs on the merged enable switch, so partial overlays wait for the final document.
  if (!opts.partialFeatures) validateCodexGuardianElasticBudgets(nativeRecord(nativeRecord(out.features).guardianv2), path);
  // The cap and its instructions may come from different layers; check them once merged.
  if (!opts.partialFeatures) validateCodexGuardianV3Instructions(nativeRecord(out.features).guardianv3, path);
}

/**
 * `resolve_guardian_v3_config` in codex-rs/core/src/config/mod.rs (rust-v0.172.0): with
 * `max_instruction_tokens` set, each custom instruction is estimated as
 * `approx_token_count(text.trim())` = ceil(UTF-8 bytes / 4), Rust `trim` stripping Unicode
 * White_Space (not a BOM). Exceeding the cap fails config load, whether or not Guardian V3
 * is enabled. An omitted cap means uncapped; the boolean form has no instructions.
 */
const rustWhitespace = /^\p{White_Space}$/u;
/** Rust `str::trim` in linear time. Every White_Space code point is in the BMP, so one
 * UTF-16 unit at a time is exact (a regex `\s+$` scan is quadratic on interior runs). */
function trimRustWhitespace(text: string): string {
  let start = 0, end = text.length;
  while (start < end && rustWhitespace.test(text[start]!)) start++;
  while (end > start && rustWhitespace.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

function validateCodexGuardianV3Instructions(guardian: unknown, path: string): void {
  const settings = nativeRecord(guardian);
  if (!Object.hasOwn(settings, 'max_instruction_tokens')) return;
  const limit = Number(settings.max_instruction_tokens);
  for (const [table, key] of [['housekeeper', 'routing_instructions'], ['reviewer', 'retrieval_instructions']] as const) {
    const text = nativeRecord(settings[table])[key];
    if (typeof text !== 'string') continue;
    const tokens = Math.ceil(Buffer.byteLength(trimRustWhitespace(text), 'utf8') / 4);
    if (tokens > limit) {
      const field = `${path}.features.guardianv3.${table}.${key}`;
      throw new ValidationError(`${field}: ${tokens} estimated tokens (UTF-8 bytes after trimming Unicode whitespace, divided by 4 and rounded up), exceeding max_instruction_tokens = ${limit}; Codex 0.172 refuses to load this configuration even when guardianv3 is disabled. Shorten the instructions or raise or omit max_instruction_tokens`, { param: field });
    }
  }
}

/** Native minimum assumed for each omitted section (canonical names only). */
const elasticSectionDefaults: Readonly<Record<string, number>> = {
  transcript_messages: 5000, transcript_tools: 1000, transcript_selected_exec_results: 0, transcript_audio: 0,
  root_conversation_messages: 900, retained_user_instructions: 900, trusted_user_answers: 900,
  sender_user_messages: 900, planned_action: 900, previous_reviews: 900, trusted_tools: 900,
  trusted_skills: 900, transcript_images: 900, node_repl_evidence: 900, permission_context: 900,
};
const elasticSectionAliases: Readonly<Record<string, string>> = {
  root_messages: 'root_conversation_messages', retained_instructions: 'retained_user_instructions',
  user_answers: 'trusted_user_answers', sender_messages: 'sender_user_messages',
  tool_descriptions: 'planned_action', planned_action_tool_descriptions: 'planned_action',
  images: 'transcript_images', repl_evidence: 'node_repl_evidence',
};

/** Canonical section behind a name or native alias. */
const elasticSection = (name: string): string | undefined => Object.hasOwn(elasticSectionAliases, name) ? elasticSectionAliases[name]
  : Object.hasOwn(elasticSectionDefaults, name) ? name : undefined;

/** DEFAULT_MAX_INPUT_TOKENS in codex-rs/guardian-context/src/budget.rs. */
export const CODEX_ELASTIC_INPUT_BUDGET = 128000;

/** `total_minimum_tokens`: configured section minimums plus native defaults for omitted sections. */
export function codexElasticMinimumTotal(sections: NativeSettings): number {
  const minimums = { ...elasticSectionDefaults };
  for (const [name, limits] of Object.entries(sections)) {
    const section = elasticSection(name);
    if (section !== undefined) minimums[section] = Number(nativeRecord(limits).min_total_section_tokens);
  }
  return Object.values(minimums).reduce((sum, minimum) => sum + minimum, 0);
}

/**
 * Guardian elastic budgets: the resolver in codex-rs/core/src/config/mod.rs and
 * `ElasticBudgetConfig`/`ElasticSectionLimits` in codex-rs/guardian-context/src/budget.rs
 * (rust-v0.171.0 to rust-v0.180.0). Guardian's own `enabled` switch does not matter.
 * A fleet document serves hosts of every release, so this accepts what any release loads
 * and refuses what none does; `codexGuardianElasticMinimum` gates the rest per host:
 * - up to 0.177 each side checks its own table while `<side>_elastic_budgeting` is true;
 *   from 0.178 `async_elastic_sections` is ignored and `sync_elastic_sections` also serves
 *   asynchronous scoring, so it is checked when sync is false and async is true as well;
 * - section minimums sum to exactly 128000 up to 0.175 and to at most 128000 from 0.176;
 * - entry caps above 9000 need 0.175, the `transcript_audio` section needs 0.174.
 * Runs after the schema has checked types.
 */
function validateCodexGuardianElasticBudgets(guardian: NativeSettings, path: string): void {
  const asyncOn = guardian.async_elastic_budgeting === true;
  const shared = asyncOn && guardian.sync_elastic_budgeting === false && Object.hasOwn(guardian, 'sync_elastic_sections');
  for (const side of ['sync', 'async'] as const) {
    if (guardian[`${side}_elastic_budgeting`] !== true && !(side === 'sync' && shared)) continue;
    const field = `${path}.features.guardianv2.${side}_elastic_sections`;
    const sections = nativeRecord(guardian[`${side}_elastic_sections`]);
    if (Object.keys(sections).length === 0) {
      if (side === 'async') continue; // 0.178 takes the shared table or its built-in policy
      if (shared) {
        throw new ValidationError(`${field}: at least one section is required when only async_elastic_budgeting is enabled (Codex 0.178 shares this table); omit the table for the native policy`, { param: field });
      }
      throw new ValidationError(`${field}: at least one section is required when ${side}_elastic_budgeting is enabled`, { param: field });
    }
    const seen = new Set<string>();
    // Native decodes a BTreeMap, so the first reported problem follows sorted names.
    for (const name of Object.keys(sections).sort()) {
      const at = `${field}.${name}`;
      const fail = (key: string, message: string): never => {
        throw new ValidationError(`${at}${key}: ${message}`, { param: `${at}${key}` });
      };
      const section = elasticSection(name);
      if (section === undefined) fail('', `unknown elastic section; expected one of ${Object.keys(elasticSectionDefaults).join(', ')} or a native alias`);
      const limits = nativeRecord(sections[name]);
      const toolNames = Array.isArray(limits.nested_tool_names) ? limits.nested_tool_names : [];
      if (section === 'transcript_selected_exec_results') {
        if (side === 'async') fail('', 'only supported for sync elastic budgeting');
        // Rust `str::trim` strips Unicode White_Space, which differs from JS `trim`.
        if (toolNames.length === 0 || toolNames.some(tool => /^\p{White_Space}*$/u.test(String(tool)))) {
          fail('.nested_tool_names', 'requires nonblank tool names');
        }
      } else if (toolNames.length > 0) {
        fail('.nested_tool_names', 'only supported for transcript_selected_exec_results');
      }
      const minimum = Number(limits.min_total_section_tokens), entry = Number(limits.max_section_entry_tokens);
      if (minimum === 0) fail('.min_total_section_tokens', 'must be greater than zero');
      if (entry === 0) fail('.max_section_entry_tokens', 'must be greater than zero');
      if (entry > minimum) fail('.max_section_entry_tokens', 'must not exceed min_total_section_tokens');
      if (Object.hasOwn(limits, 'max_total_section_tokens') && Number(limits.max_total_section_tokens) < minimum) {
        fail('.max_total_section_tokens', 'must be at least min_total_section_tokens');
      }
      if (seen.has(section!)) fail('', `duplicates the ${section} section; native aliases name the same section`);
      seen.add(section!);
    }
    const total = codexElasticMinimumTotal(sections);
    if (total > CODEX_ELASTIC_INPUT_BUDGET) {
      throw new ValidationError(`${field}: section minimums (including native defaults for omitted sections: transcript_messages 5000, transcript_tools 1000, transcript_selected_exec_results and transcript_audio 0, every other section 900) must sum to at most 128000 (exactly 128000 before Codex 0.176); got ${total}`, { param: field });
    }
  }
}

/** Native constraints described by the schema but enforced outside JSON Schema. */
function validateCodexNativeSemantics(out: NativeSettings, path: string): void {
  const presets = nativeRecord(nativeRecord(out.tui).presets);
  for (const [slot, value] of Object.entries(presets)) {
    const field = `${path}.tui.presets.${slot}`;
    if (!/^[0-9]$/.test(slot)) {
      throw new ValidationError(`${field}: preset slot must be a single digit (0 through 9)`, { param: field });
    }
    const input = nativeRecord(value).input;
    if (typeof input === 'string' && Buffer.byteLength(input, 'utf8') > 8000) {
      throw new ValidationError(`${field}.input: preset input exceeds 8000 UTF-8 bytes`, { param: `${field}.input` });
    }
  }
  validateCodexMcpOAuthSemantics(nativeRecord(out.mcp_servers), path);
  validateCodexModelProviders(nativeRecord(out.model_providers), path);
  validateCodexKeymapSettings(nativeRecord(out.tui).keymap, `${path}.tui.keymap`);
  for (const [name, value] of Object.entries(nativeRecord(out.permissions))) {
    // The schema leaves permission profiles open, so check the credentials table here.
    // CredentialPermissionsToml (rust-v0.180.0) ignores unknown keys; a typo must not
    // silently leave a credential unmasked.
    if (Object.hasOwn(nativeRecord(value), 'credentials')) {
      const credentials = nativeRecord(value).credentials, field = `${path}.permissions.${name}.credentials`;
      const unknown = Object.keys(nativeRecord(credentials)).find(key => key !== 'mask_files' && key !== 'files');
      if (unknown !== undefined) {
        throw new ValidationError(`${field}.${unknown}: unknown credentials setting; expected mask_files or files`, { param: `${field}.${unknown}` });
      }
      if (!validateCredentials(credentials)) {
        const error = validateCredentials.errors?.[0];
        const at = `${field}${error?.instancePath.replaceAll('/', '.') ?? ''}${error?.keyword === 'additionalProperties' ? `.${String(error.params.additionalProperty)}` : ''}`;
        throw new ValidationError(`${at}: ${error?.message ?? 'invalid credentials table'}`, { param: at });
      }
    }
    const network = nativeRecord(nativeRecord(value).network);
    if (Object.hasOwn(network, 'mitm')) {
      validateCodexMitmSettings(network.mitm, `${path}.permissions.${name}.network.mitm`);
    }
  }
  validateCodexCredentialMasking(out, path);
  const idp = nativeRecord(nativeRecord(out.mcp_enterprise_managed_auth).idp);
  if ((Object.hasOwn(idp, 'token_endpoint_auth_method') || Object.hasOwn(idp, 'client_secret'))
    && (typeof idp.client_secret !== 'string' || idp.client_secret.trim() === '')) {
    const field = `${path}.mcp_enterprise_managed_auth.idp.${Object.hasOwn(idp, 'token_endpoint_auth_method') ? 'token_endpoint_auth_method' : 'client_secret'}`;
    throw new ValidationError(`${field}: token authentication requires a nonempty IdP client_secret`, { param: field });
  }
}

const reservedProviderIds = new Set(['ollama', 'lmstudio']);
const bedrockProviderIds = new Set(['amazon-bedrock', 'amazon-bedrock-runtime']);
/** Serde defaults of `ModelProviderInfo`; every other field is an Option. */
const providerFieldDefaults: Readonly<Record<string, unknown>> = {
  name: '', wire_api: 'responses', requires_openai_auth: false,
  supports_websockets: false, supports_standalone_web_search: false,
};

/**
 * Built-in provider rules from `merge_configured_model_providers` in
 * codex-rs/model-provider-info (rust-v0.166.0) and the config loader. Each
 * violation stops every native launch at config load. Exact-case IDs only;
 * other (custom) IDs keep their native meaning and are never renamed.
 */
function validateCodexModelProviders(providers: NativeSettings, path: string): void {
  for (const [id, value] of Object.entries(providers)) {
    const field = `${path}.model_providers.${id}`;
    if (reservedProviderIds.has(id)) {
      throw new ValidationError(`${field}: built-in provider ${id} cannot be overridden; Codex refuses to load reserved model_providers IDs (ollama, lmstudio). Use a custom provider ID such as ${id}-custom and select it with model_provider`, { param: field });
    }
    const provider = nativeRecord(value);
    if (id === 'openai') {
      if (!Object.hasOwn(provider, 'model_catalog_url')) {
        throw new ValidationError(`${field}: built-in provider openai cannot be overridden except for model_catalog_url; other fields are ignored by native Codex`, { param: field });
      }
      for (const key of Object.keys(provider)) if (key !== 'model_catalog_url') {
        throw new ValidationError(`${field}.${key}: built-in openai only consumes model_catalog_url; other fields have no effect`, { param: `${field}.${key}` });
      }
      const rawUrl = String(provider.model_catalog_url);
      const authority = /^https:\/\/([^/?#]*)/i.exec(rawUrl)?.[1];
      let url: URL | undefined;
      try { url = new URL(rawUrl); } catch { /* report the field, never its value */ }
      const host = url?.hostname.toLowerCase();
      const invalidUriCharacter = [...rawUrl].some(char => char.codePointAt(0)! <= 32 || char === '\u007f' || char === '\\');
      if (!url || !authority || /[@%\\\s\u0080-\uffff]/.test(authority) || invalidUriCharacter
        || url.protocol !== 'https:' || url.username || url.password || !host
        || !(['chatgpt.com', 'chat.openai.com', 'chatgpt-staging.com'].includes(host)
          || host.endsWith('.chatgpt.com') || host.endsWith('.chatgpt-staging.com'))) {
        throw new ValidationError(`${field}.model_catalog_url: expected HTTPS on an allowed ChatGPT host without user information; use a custom provider for third-party catalogs`, { param: `${field}.model_catalog_url` });
      }
      continue;
    }
    if ((id === 'gcp' || provider.name === 'Google Cloud Vertex AI') && Object.hasOwn(provider, 'credential_file')) {
      const source = String(provider.credential_file);
      if (!posix.isAbsolute(source) && !(win32.isAbsolute(source) && win32.parse(source).root.length > 1)) {
        throw new ValidationError(`${field}.credential_file: expected an absolute ADC path on the native host`, { param: `${field}.credential_file` });
      }
    }
    // ModelProviderInfo::validate (codex-rs/model-provider-info, rust-v0.175.0): the
    // spend endpoint is read with the provider's own credentials, so Codex refuses
    // it on OpenAI-authenticated, AWS, Bedrock and Google Cloud providers (matched
    // by name too) and checks the URL. Errors name the field, never the value.
    if (Object.hasOwn(provider, 'usage_url')) {
      endpoint(provider.usage_url, `${field}.usage_url`);
      if (provider.requires_openai_auth === true || Object.hasOwn(provider, 'aws') || bedrockProviderIds.has(id) || id === 'gcp'
        || ['Amazon Bedrock', 'Amazon Bedrock Runtime', 'Google Cloud Vertex AI'].includes(String(provider.name))) {
        throw new ValidationError(`${field}.usage_url: requires a custom provider with its own authentication; Codex 0.175 refuses it with requires_openai_auth, aws, Amazon Bedrock or Google Cloud`, { param: `${field}.usage_url` });
      }
    }
    const bedrock = bedrockProviderIds.has(id);
    if (Object.hasOwn(provider, 'aws') && !bedrock) {
      throw new ValidationError(`${field}.aws: provider aws is only supported for amazon-bedrock or amazon-bedrock-runtime`, { param: `${field}.aws` });
    }
    if (!bedrock && id !== 'gcp') {
      validateCodexGatewayOAuth(provider, field);
      continue;
    }
    const allowed = bedrock ? ['base_url', 'auth', 'http_headers', 'aws'] : ['base_url', 'auth', 'http_headers', 'project_id', 'location', 'credential_file'];
    for (const key of Object.keys(provider)) {
      if (allowed.includes(key) || (Object.hasOwn(providerFieldDefaults, key) && provider[key] === providerFieldDefaults[key])) continue;
      throw new ValidationError(`${field}.${key}: the built-in ${id} provider only supports changing ${bedrock
        ? 'base_url, auth, http_headers, aws.profile, aws.region, aws.credential_export and aws.auth_refresh'
        : 'base_url, auth and http_headers, project_id, location and credential_file'}; use a custom provider ID for other provider fields`, { param: `${field}.${key}` });
    }
  }
}

/** Shared by native settings and the legacy structured MCP authoring surface. */
export function validateCodexMcpOAuthSemantics(servers: NativeSettings, path = 'settings'): void {
  for (const [name, value] of Object.entries(servers)) {
    const server = nativeRecord(value);
    const oauth = nativeRecord(server.oauth);
    const field = `${path}.mcp_servers.${name}`;
    // validate_http_headers_helper_grants (codex-rs/config/src/mcp_header_helper.rs, rust-v0.174.0, unchanged in 0.175.0)
    // runs per config layer before merging; an empty list only clears an inherited grant.
    const helperEnv = server.http_headers_helper_env_vars;
    if (Array.isArray(helperEnv) && helperEnv.length > 0) {
      const at = `${field}.http_headers_helper_env_vars`;
      const helper = typeof server.http_headers_helper === 'string' ? server.http_headers_helper : '';
      if (typeof server.url !== 'string' || !(posix.isAbsolute(helper) || (win32.isAbsolute(helper) && win32.parse(helper).root.length > 1))) {
        throw new ValidationError(`${at} requires a URL and an absolute helper path (http_headers_helper) in the same entry; Codex 0.174 refuses to load it otherwise`, { param: at });
      }
      if (helperEnv.some(entry => typeof entry !== 'string' || entry === '' || /[=\0]/.test(entry))) {
        throw new ValidationError(`${at} must be a list of valid environment variable names (nonempty, without "=" or NUL)`, { param: at });
      }
    }
    if (Object.hasOwn(server, 'oauth') && !validateOAuth(server.oauth)) {
      throw new ValidationError(`${field}.oauth: invalid native OAuth fields or types`, { param: `${field}.oauth` });
    }
    if (Object.hasOwn(oauth, 'token_endpoint_auth_method')) {
      const field = `${path}.mcp_servers.${name}.oauth.token_endpoint_auth_method`;
      if (server.auth !== 'ema_auth' || typeof oauth.client_secret !== 'string' || oauth.client_secret.trim() === ''
        || typeof oauth.client_id !== 'string' || oauth.client_id.trim() === '') {
        throw new ValidationError(`${field}: EMA token authentication requires auth=ema_auth, a nonempty OAuth client_id and client_secret`, { param: field });
      }
    }
    // mcp_types.rs validates confidential clients independently of EMA's method.
    // mcp_ema.rs additionally checks these fields when establishing a connection.
    if (Object.hasOwn(server, 'oauth') && (typeof server.url !== 'string' || Object.hasOwn(server, 'command'))) {
      throw new ValidationError(`${field}.oauth: OAuth requires streamable HTTP`, { param: `${field}.oauth` });
    }
    if (Object.hasOwn(oauth, 'client_secret')) {
      if (typeof oauth.client_secret !== 'string' || oauth.client_secret.trim() === '') {
        throw new ValidationError(`${field}.oauth.client_secret: must not be empty`, { param: `${field}.oauth.client_secret` });
      }
      if (typeof oauth.client_id !== 'string' || oauth.client_id.trim() === '') {
        throw new ValidationError(`${field}.oauth.client_secret: requires a nonempty oauth.client_id`, { param: `${field}.oauth.client_secret` });
      }
    }
    if (Object.hasOwn(oauth, 'authorization_server_issuer') && server.auth !== 'ema_auth') {
      throw new ValidationError(`${field}.oauth.authorization_server_issuer: requires auth=ema_auth`, { param: `${field}.oauth.authorization_server_issuer` });
    }
    if (server.auth === 'ema_auth') {
      if (server.environment_id !== undefined && server.environment_id !== 'local') {
        throw new ValidationError(`${field}.environment_id: ema_auth requires a host-owned local MCP connection`, { param: `${field}.environment_id` });
      }
      if (typeof server.url !== 'string' || Object.hasOwn(server, 'command')) {
        throw new ValidationError(`${field}.auth: ema_auth requires streamable HTTP`, { param: `${field}.auth` });
      }
      if (Object.hasOwn(oauth, 'client_secret')
        && (typeof oauth.authorization_server_issuer !== 'string' || oauth.authorization_server_issuer.trim() === '')) {
        throw new ValidationError(`${field}.oauth.authorization_server_issuer: confidential ema_auth requires a nonempty issuer`, { param: `${field}.oauth.authorization_server_issuer` });
      }
      if (Object.hasOwn(server, 'bearer_token_env_var') || Object.hasOwn(server, 'http_headers_helper')
        || Object.keys(nativeRecord(server.http_headers)).length > 0 || Object.keys(nativeRecord(server.env_http_headers)).length > 0) {
        throw new ValidationError(`${field}.auth: ema_auth cannot be combined with alternate HTTP credentials`, { param: `${field}.auth` });
      }
    }
  }
}

/** Known structured feature nulls withdraw an override; validate their keys too.
 * Nested nulls remain invalid because TOML cannot represent them.
 */
export function validateCodexFeatureDocument(features: NativeSettings, path: string, partialFeatures = false): void {
  validateCodexRetiredGuardianSettings(features, `${path}.features`);
  const checked = Object.fromEntries(Object.entries(features).map(([key, value]) => [key, value === null ? false : value]));
  validateCodexConfigDocument({ features: cloneJson(checked, `${path}.features`) }, { path, partialFeatures });
}

/** Upstream retains these compatibility keys in its schema but ignores them. */
function validateCodexRetiredGuardianSettings(features: NativeSettings, path: string): void {
  for (const key of ['thread_context', 'async_classifier_mode']) {
    if (Object.hasOwn(nativeRecord(features.guardianv2), key)) {
      const field = `${path}.guardianv2.${key}`;
      throw new ValidationError(`${field} is removed or deprecated and ignored; omit it${key === 'async_classifier_mode' ? ' (asynchronous classification always uses conversations)' : ''}`, { param: field });
    }
  }
}

/** Deep merge with explicit values winning. No array concatenation or mutation. */
export function mergeNativeSettings(base: NativeSettings, overlay: NativeSettings): NativeSettings {
  const out = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (unsafeKeys.has(key) || value === null || value === undefined) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = mergeNativeSettings(nativeRecord(out[key]), value as NativeSettings);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Compose MCP only while rendering; never persist native entries as structured copies. */
export function codexMcpServers(settings: NativeSettings): Array<Record<string, unknown>> {
  const nativeMcp = nativeRecord(nativeRecord(settings.native_settings).mcp_servers);
  const servers = new Map(Object.entries(nativeMcp).map(([name, entry]) => [name, { ...nativeRecord(entry), name }]));
  if (Array.isArray(settings.mcp_servers)) {
    for (const server of settings.mcp_servers) {
      const record = nativeRecord(server);
      if (typeof record.name === 'string') servers.set(record.name, { ...mergeNativeSettings(servers.get(record.name) ?? {}, record), name: record.name });
    }
  }
  return [...servers.values()];
}
