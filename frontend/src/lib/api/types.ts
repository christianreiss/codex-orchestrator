/**
 * Shared API types. Intentionally minimal — feature agents in Phase 2 will
 * extend these (or add their own per-resource files).
 */

export type Role = "admin" | "fleet_operator" | "trusted_user" | "user";

export interface User {
  id: number | string;
  username: string;
  name?: string | null;
  email?: string | null;
  role?: Role | string;
  roles?: string[];
  created_at?: string | null;
  updated_at?: string | null;
}

export interface AuthStatus {
  enforced: boolean;
  authenticated: boolean;
  user: User | null;
  roles?: string[];
  /**
   * The caller's row of the server's role→capability matrix. Absent when the
   * API predates the capability layer; the console then offers nothing beyond
   * reads rather than assuming a permission it cannot confirm.
   */
  capabilities?: string[];
  /** `"compatible"` or `"strict"`; see `lib/auth/capabilities.ts`. */
  authorization_mode?: string;
}

// projects feature ↓
export interface ProjectAbout {
  title?: string | null;
  name?: string | null;
  description?: string | null;
  [key: string]: unknown;
}

export interface ProjectCounts {
  notes: number;
  open_todos: number;
  done_todos: number;
  files: number;
  feedback: number;
}

export interface ProjectSummary {
  slug: string;
  title: string;
  name: string;
  description: string;
  about: ProjectAbout | null;
  latest_seq: number;
  created_at: string | null;
  updated_at: string | null;
  /** Set once the project has been closed; archived projects stay readable. */
  archived_at?: string | null;
  /** Counts strip — present on the list endpoint. */
  counts?: ProjectCounts;
}

export interface ProjectListResponse {
  projects: ProjectSummary[];
}

export interface ProjectDetailProject {
  slug: string;
  about: ProjectAbout | null;
  roster_markdown: string;
  latest_seq: number;
  created_at: string | null;
  updated_at: string | null;
  counts: ProjectCounts;
  /** Set once the project has been closed; archived projects stay readable. */
  archived_at?: string | null;
}

/**
 * The lean counterpart of `ProjectDetailResponse` — everything the detail layout
 * needs for its header and tiles, and none of the project's contents.
 */
export interface ProjectSummaryResponse {
  project: ProjectDetailProject & {
    /** Counts per feedback type, plus `status_*` keys per feedback status. */
    feedback_by_type: Record<string, number>;
  };
}

export interface ProjectNote {
  id: number;
  header: string;
  body: string;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface BoardCardClaim {
  held: boolean;
  role?: string | null;
  username?: string | null;
  host_id?: number | null;
  host?: string | null;
  worktree_path?: string | null;
  claimed_at?: string | null;
  expires_at?: string | null;
  agent_address_bound?: boolean;
  /** True when the claim belongs to the caller. Always false in the console. */
  yours?: boolean;
  released_at?: string | null;
  release_reason?: string | null;
}

export interface BoardCard {
  id: string;
  number: number;
  title: string;
  detail: string;
  labels: string[];
  priority: number;
  /** RFC3339 instant, or null. */
  due_at?: string | null;
  /** Card numbers this one waits on. */
  depends_on?: number[];
  /** False while any dependency is outside a terminal column. */
  ready?: boolean;
  /** The unfinished dependencies, which is what makes `ready` actionable. */
  waiting_on?: { number: number; title: string; column: string | null }[];
  blocked_reason: string | null;
  column: { id: string; key: string; title: string } | null;
  claim: BoardCardClaim | null;
  entered_column_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface BoardColumn {
  id: string;
  key: string;
  title: string;
  position: number;
  wip_limit: number | null;
  allowed_roles: string[] | null;
  default_next_column_id: string | null;
  is_intake: boolean;
  is_terminal: boolean;
  is_blocked: boolean;
  card_count: number;
  over_wip: boolean;
  cards: BoardCard[];
  truncated: boolean;
}

export interface BoardReclaimed {
  id: string;
  number: number;
  title: string;
  released_at: string | null;
  reason: string | null;
}

export interface BoardResponse {
  project: string;
  board_slug: string;
  latest_seq: number;
  columns: BoardColumn[];
  your_claims: BoardCard[];
  reclaimed_recently: BoardReclaimed[];
}

export interface ProjectBoardModuleState {
  enabled: boolean;
  boards: number;
  cards: number;
  claimed: number;
  updated_at: string | null;
}

export interface ProjectTodo {
  id: number;
  title: string;
  detail?: string | null;
  done: boolean;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ProjectFileMetadata {
  id: number;
  stored_name: string;
  description?: string | null;
  content_sha256?: string | null;
  mime_type?: string | null;
  /** 'utf8' or 'base64'; size_bytes and the sha describe the decoded bytes. */
  content_encoding?: string | null;
  size_bytes: number;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ProjectFile extends ProjectFileMetadata {
  content: string;
}

export type ProjectFeedbackType = "bug" | "feature" | "note" | "issue" | "test";

export type ProjectFeedbackStatus = "open" | "acknowledged" | "resolved" | "dismissed";

export interface ProjectFeedback {
  id: number;
  project_id?: number | null;
  type: ProjectFeedbackType;
  status?: ProjectFeedbackStatus;
  title: string;
  body: string;
  created_at?: string | null;
  updated_at?: string | null;
}

/** Shape is the raw Drizzle row from coordProjectEvents — camelCase, not
 * the hand-mapped snake_case most other admin responses use. */
export interface ProjectChange {
  id?: number;
  seq: number;
  eventType?: string;
  action: string;
  entityType?: string | null;
  entityId?: number | string | null;
  payloadJson?: Record<string, unknown> | null;
  sourceHostId?: number | string | null;
  createdAt?: string | null;
}

export interface ProjectDetailResponse {
  project: ProjectDetailProject;
  notes: ProjectNote[];
  todos: ProjectTodo[];
  files: ProjectFile[];
  feedback: ProjectFeedback[];
  recent_changes: ProjectChange[];
}

export interface ProjectModuleState {
  enabled: boolean;
  updated_at?: string | null;
  managed_skill?: unknown;
}

export interface ProjectAssistResponse {
  project: string;
  about: ProjectAbout | null;
  roster_markdown: string;
  assistant_message: string;
  changed_fields: string[];
  latency_ms?: number | null;
  codex_version?: string | null;
}

export interface ProjectChangesResponse {
  project: string;
  since: number;
  latest_seq: number;
  changes: ProjectChange[];
}
// projects feature ↑

export interface Skill {
  id?: number | string;
  slug: string;
  name: string;
  manifest?: string | null;
  body?: string | null;
  updated_at?: string | null;
}

// account feature ↓
export interface Passkey {
  id: number;
  name: string;
  transports?: string | string[] | null;
  created_at?: string | null;
  last_used_at?: string | null;
}

export interface PasskeyListResponse {
  passkeys: Passkey[];
}

export interface PasskeyRegisterResponse {
  passkey: Passkey;
}

/**
 * PublicKeyCredentialCreationOptionsJSON-compatible shape returned by
 * `POST /admin/auth/passkey/register/options`. Strings are base64url —
 * @simplewebauthn/browser consumes this directly via startRegistration().
 */
export interface PasskeyRegistrationOptionsJSON {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  timeout?: number;
  attestation?: string;
  authenticatorSelection?: Record<string, unknown>;
  excludeCredentials?: Array<{
    type: "public-key";
    id: string;
    transports?: string[];
  }>;
}

export interface PasswordChangeRequest {
  current_password: string;
  new_password: string;
  confirm_password: string;
}

export interface PasswordChangeResponse {
  user: User;
}

// api-keys feature ↓

export type ApiKeyEngine = "openai" | "claude" | "grok" | "kimi";

/**
 * Shape of a row returned by `GET /admin/{openai|claude}/keys`.
 *
 * Mirrors the columns selected by `OpenaiApiKeyRepository::listByEngine()`:
 *   id, name, key_prefix, admin_user_id, is_active,
 *   use_count, last_used_at, expires_at, engine, created_at, updated_at.
 */
export interface AdminApiKey {
  /** NULL or omitted means the API default. */
  backend_engine?: ApiBackendEngine | null;
  /** Pinned source; NULL or omitted follows the surface default (source and fallback). */
  source?: ApiSource | null;
  /** Fallback of a pinned `upstream` source; ignored while `source` is NULL. */
  fallback?: ApiFallback | null;
  /** Provider key tried first beside a pinned `upstream` source; ignored while `source` is NULL. */
  provider_key_id?: number | null;
  id: number;
  name: string;
  key_prefix: string;
  admin_user_id?: number | null;
  is_active: number | boolean;
  use_count: number;
  last_used_at?: string | null;
  expires_at?: string | null;
  engine?: string;
  created_at?: string | null;
  updated_at?: string | null;
}

/**
 * Shape returned by `POST /admin/{openai|claude|grok}/keys`: the freshly minted
 * plaintext key (shown exactly once) plus the persisted record.
 */
export interface AdminApiKeyCreated {
  key: string;
  record: AdminApiKey;
}

export interface CreateApiKeyPayload {
  backend_engine?: ApiBackendEngine;
  /** Omit to follow the surface default source. */
  source?: ApiSource;
  /** Only beside `source: "upstream"`. */
  fallback?: ApiFallback;
  name: string;
  /** ISO 8601 timestamp or `null` to never expire. */
  expires_at?: string | null;
}

/**
 * `PATCH /admin/{openai|claude|grok|kimi}/keys/{id}`: at least one field.
 * `null` follows the API default. An omitted `fallback` is kept while the
 * resulting source is `upstream`, so a routing change sends both.
 */
export interface UpdateApiKeyPayload {
  name?: string;
  backend_engine?: ApiBackendEngine | null;
  source?: ApiSource | null;
  fallback?: ApiFallback | null;
  /** Only beside `source: "upstream"`; an omitted one is kept like `fallback`. */
  provider_key_id?: number | null;
}

// authoring feature ↓
// ---------------------------------------------------------------------------
// Skills

export interface SkillRow {
  slug: string;
  display_name?: string | null;
  description?: string | null;
  sha256?: string | null;
  manifest?: string | null;
  uri?: string | null;
  canonical_uri?: string | null;
  managed?: boolean;
  status?: string | null;
  source_type?: string | null;
  source_repository?: string | null;
  source_path?: string | null;
  source_revision?: string | null;
  source_license?: string | null;
  bundle_sha256?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  deleted_at?: string | null;
  engine?: string | null;
}

export interface SkillListResponse {
  skills: SkillRow[];
}

export interface SkillDetail extends SkillRow {
  manifest: string;
}

export interface SkillStoreResult {
  status: "created" | "updated" | "unchanged" | string;
  slug: string;
  sha256: string;
  updated_at?: string | null;
  managed?: boolean;
  uri?: string;
  canonical_uri?: string;
}

export interface SkillGenerateResult {
  slug: string;
  display_name?: string;
  description?: string;
  manifest: string;
  tags?: string[];
  what?: string;
  when?: string;
  steps?: string;
  latency_ms?: number | null;
  codex_version?: string | null;
}

export interface SkillAssistMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface SkillAssistResult {
  slug?: string;
  display_name?: string;
  description?: string;
  manifest?: string;
  assistant_message?: SkillAssistMessage | null;
  tags?: string[];
  what?: string;
  when?: string;
  steps?: string;
  latency_ms?: number | null;
}

// Agents (AGENTS.md)

export interface AgentsVersionMeta {
  id: number;
  sha256: string;
  updated_at?: string | null;
  created_at?: string | null;
  size_bytes?: number;
  is_latest?: boolean;
  is_active?: boolean;
  is_served?: boolean;
  builder_mode?: boolean;
}

export type AgentPolicyModuleId =
  | "operating_contract"
  | "remote_access"
  | "fast_loop"
  | "evidence_and_commands"
  | "security"
  | "git_shared_worktree"
  | "failure_handling"
  | "no_execution_access"
  | "response_style"
  | "midnight_rule";

export interface AgentPolicyComposition {
  schema_version: 1;
  template_id: "fleet-standard";
  template_version: 1;
  enabled_modules: AgentPolicyModuleId[];
  custom_instructions: string;
}

export interface AgentPolicyCatalogItem {
  id: string;
  label: string;
  description: string;
  required: boolean;
  default_enabled: boolean;
  /** The `##` heading this module emits. Absent on the required pseudo-modules. */
  heading?: string;
}

export interface AgentPolicyCatalog {
  template_id: "fleet-standard";
  template_version: 1;
  required: AgentPolicyCatalogItem[];
  modules: AgentPolicyCatalogItem[];
}

/**
 * The fleet's master switch for the canonical middle of AGENTS.md/CLAUDE.md.
 * `off` still serves the mandatory policy block and the managed feature block —
 * it drops only what the policy builder generated.
 */
export type AgentsGenerationMode = "managed" | "manual" | "off";

export interface AgentsDocument {
  status: "ok" | "missing" | string;
  mode: "latest" | "locked" | string;
  generation_mode?: AgentsGenerationMode;
  active_id?: number | null;
  served_id?: number | null;
  latest_id?: number | null;
  backup_limit?: number;
  sha256?: string;
  updated_at?: string | null;
  size_bytes?: number;
  content?: string;
  builder_state?: AgentPolicyComposition | null;
  builder_catalog?: AgentPolicyCatalog;
  versions: AgentsVersionMeta[];
  pruned_count?: number;
}

export interface AgentsVersion extends AgentsVersionMeta {
  content: string;
  builder_state?: AgentPolicyComposition | null;
}

export interface AgentsManagedFeatureSection {
  present: boolean;
  reason: string;
  count?: number;
  sha256?: string;
  transport?: "mcp" | "native";
}

export interface AgentsRenderedDocument {
  status: "ok" | "missing" | string;
  host_id: number;
  host_fqdn: string;
  engine: "codex" | "claude" | "grok" | "kimi" | string;
  version_id?: number;
  sha256?: string;
  base_sha256?: string;
  managed_sha256?: string | null;
  policy_sha256?: string | null;
  features_sha256?: string | null;
  updated_at?: string | null;
  size_bytes?: number;
  content?: string;
  sections?: Record<string, AgentsManagedFeatureSection>;
  /** Highlightable blocks in document order; preview-only, absent on the serve path. */
  provenance?: AgentPolicyProvenanceEntry[];
  /** Policy sections each security axis currently contributes text to. */
  axis_sections?: Record<string, string[]>;
}

export interface AgentsStoreResult {
  status: string;
  version_id?: number | null;
  sha256?: string;
  updated_at?: string | null;
  size_bytes?: number;
  pruned_count?: number;
}

export interface AgentPolicyComposeResult {
  composition: AgentPolicyComposition;
  content: string;
  sha256: string;
  size_bytes: number;
  /**
   * Base-only: composing knows nothing of a host or a posture, so it describes
   * the module and custom-instruction blocks and no others. The policy and
   * feature blocks are described by the render endpoint, which is the only one
   * that produces them.
   */
  provenance?: AgentPolicyProvenanceEntry[];
}

/** One highlightable block of a rendered document, as the server emitted it. */
export interface AgentPolicyProvenanceEntry {
  key: string;
  label: string;
  group: "policy" | "module" | "custom" | "feature" | "legacy";
  headings: string[];
}

// Claude collection artifacts (subagents / commands / output-styles)

export interface ArtifactView {
  id: number | string;
  kind: string;
  slug: string;
  sha256: string;
  display_name: string;
  description: string | null;
  model: string | null;
  frontmatter: Record<string, unknown>;
  body: string;
  source_host_id?: number | string | null;
  engine?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  deleted_at?: string | null;
}

export interface ArtifactListResponse {
  kind: string;
  artifacts: ArtifactView[];
}

export interface ArtifactStorePayload {
  slug: string;
  description?: string | null;
  model?: string | null;
  color?: string | null;
  argument_hint?: string | null;
  tools?: string[];
  allowed_tools?: string[];
  body?: string | null;
}

export interface ArtifactStoreResult {
  status: string;
  kind: string;
  slug: string;
  sha256: string;
  updated_at?: string | null;
}

export interface ArtifactDeleteResult {
  deleted: string;
  kind: string;
}

// Claude fleet settings (settings.json sub-blocks)

export interface ClaudePermissions {
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

export interface ClaudeStatusLine {
  type?: string;
  command?: string;
  [key: string]: unknown;
}

/** One command inside a hook entry, as claude-cli's `Et()` schema declares it. */
export interface ClaudeHookCommand {
  type: "command";
  command: string;
  timeout?: number;
  [key: string]: unknown;
}

/**
 * A hook entry. `hooks` is the array claude-cli requires; `commands` is the
 * pre-2026-09-06 shape this fleet used to write, kept optional so stored fleet
 * documents still parse and get migrated on the next save.
 */
export interface ClaudeHookEntry {
  matcher?: string;
  hooks?: ClaudeHookCommand[];
  /** @deprecated Not a key claude-cli accepts; read-only, for migrating old docs. */
  commands?: string[];
  [key: string]: unknown;
}

export type ClaudeHooks = Record<string, ClaudeHookEntry[]>;

export interface ClaudeConfigSettings {
  model?: string;
  /** Fleet-wide Claude reasoning level, managed by the model-defaults endpoint. */
  effortLevel?: string;
  env?: Record<string, string>;
  permissions?: ClaudePermissions;
  /** Fleet default permission mode → rendered as `permissions.defaultMode`. */
  permissionMode?: string;
  statusLine?: ClaudeStatusLine;
  hooks?: ClaudeHooks;
  advisorModel?: string;
  [key: string]: unknown;
}

/** Mirrors `AdminFetchResult` in api/src/services/client-config.ts. */
export interface ClaudeConfigResponse {
  status: string;
  revision: string | null;
  sha256?: string;
  updated_at?: string | null;
  size_bytes?: number;
  content?: string;
  settings?: ClaudeConfigSettings;
  validation_error?: { code: 'validation_failed'; message: string; param?: string };
}

/**
 * Mirrors `StoreResult` in api/src/services/client-config.ts. Unlike every
 * other store endpoint, the save verb rides on `change` — `status` is always
 * `"ok"`, since a failed store throws instead of returning.
 */
export interface ClaudeConfigStoreResult {
  status: "ok";
  revision: string;
  sha256: string;
  updated_at?: string | null;
  size_bytes?: number;
  content?: string;
  settings?: ClaudeConfigSettings;
  change: "created" | "updated" | "unchanged";
}

// Memories

// hosts feature ↓ ----------------------------------------------------------
//
// Rich host shapes that mirror the actual response payloads produced by
// AdminOverviewController::hosts() / hostDetail() and the AdminHostController
// register / quick-register endpoints. These supersede the minimal `Host`
// stub above for everything under /hosts.

export type HostEngine = "codex" | "claude" | "grok" | "kimi";

export type HostAutoUpdateState =
  | "disabled"
  | "current"
  | "available"
  | "applying"
  | "error"
  | "unknown"
  | string;

export type HostEngineReadinessReason = "not_assigned" | "fleet_disabled" | "auth_missing" | "cli_unknown" | "cli_outdated" | "wrapper_unknown" | "wrapper_outdated";
export interface HostEngineReadiness {
  state: "ready" | "attention" | "inactive";
  reasons: HostEngineReadinessReason[];
  cli_version: string | null;
  cli_target: string | null;
  wrapper_version: string | null;
  wrapper_target: string | null;
}

/** Row shape returned by GET /admin/hosts. */
export interface HostListItem {
  presence?: "online" | "offline";
  /** Connection-owned presence changes only on owner events, never heartbeat age. */
  presence_source?: "connection";
  presence_heartbeat_at?: string | null;
  presence_observed_at?: string;
  presence_fresh_seconds?: number;
  last_contact_at?: string | null;
  /** Browser receipt time, used only to age server evidence despite clock skew. */
  presence_received_at?: number;
  /** Optional for compatibility with cached/older host-list responses. */
  engine_readiness?: Record<HostEngine, HostEngineReadiness>;
  id: number;
  fqdn: string;
  status: string;
  last_refresh: string | null;
  claude_last_refresh: string | null;
  updated_at: string | null;
  created_at: string | null;
  client_version: string | null;
  claude_client_version: string | null;
  client_version_override: string | null;
  claude_client_version_override: string | null;
  agents_document_id_override: number | null;
  wrapper_version: string | null;
  claude_wrapper_version: string | null;
  api_calls: number | null;
  ip4: string | null;
  ip6: string | null;
  allow_roaming_ips: boolean;
  secure: boolean;
  vip: boolean;
  insecure_enabled_until: string | null;
  insecure_grace_until: string | null;
  insecure_window_minutes: number | null;
  curl_insecure: boolean;
  browseros_mcp_enabled: boolean;
  /** Receives staged cxx rollouts before every wave. Absent from older APIs. */
  wrapper_canary?: boolean;
  last_cron_check: string | null;
  /** When the one-time installer token was fetched by `/install/:token`. */
  installer_used_at?: string | null;
  /** When the most recently minted installer token expires. */
  installer_expires_at?: string | null;
  reverse_dns_mode: string | null;
  lane_preference: string | null;
  model_override: string | null;
  reasoning_effort_override: string | null;
  claude_model_override: string | null;
  claude_reasoning_effort_override: string | null;
  engines: string;
  /** Structured on current servers; optional while an older host-list payload is cached or served. */
  engines_list?: HostEngine[] | string[];
  auto_update_override: boolean | null;
  effective_auto_update_enabled: boolean;
  auto_update_state: HostAutoUpdateState;
  auto_update_label: string | null;
  auto_update_emoji: string | null;
  auto_update_rank: number | null;
  auto_update_last_event_at: string | null;
  auto_update_target_version: string | null;
  canonical_digest: string | null;
  claude_canonical_digest: string | null;
  recent_digests: string[];
  claude_recent_digests: string[];
  authed: boolean;
  auth_outdated: boolean;
  auth_source: boolean;
  users: Array<{
    user_id?: number | string;
    username?: string;
    [key: string]: unknown;
  }>;
  grok_last_refresh?: string | null;
  kimi_last_refresh?: string | null;
  grok_client_version?: string | null;
  kimi_client_version?: string | null;
  grok_client_version_override?: string | null;
  kimi_client_version_override?: string | null;
  grok_wrapper_version?: string | null;
  kimi_wrapper_version?: string | null;
  grok_model_override?: string | null;
  kimi_model_override?: string | null;
  grok_reasoning_effort_override?: string | null;
  kimi_reasoning_effort_override?: string | null;
  grok_canonical_digest?: string | null;
  kimi_canonical_digest?: string | null;
  grok_recent_digests?: string[];
  kimi_recent_digests?: string[];
}

export interface HostDetail extends HostListItem {}

export interface HostsListResponse {
  hosts: HostListItem[];
}

/** GET/PUT /admin/hosts/{id}/agents-extra — optional per-host agent instructions. */
/** GET/PUT /admin/hosts/:id/secret-scope. `scope: null` = unrestricted, `[]` = no secrets. */
export interface HostSecretScope {
  host_id: number;
  fqdn: string;
  restricted: boolean;
  scope: string[] | null;
}

export interface HostAgentsExtra {
  host_id: number;
  fqdn: string;
  content: string | null;
  size_bytes: number;
  sha256: string | null;
  max_bytes: number;
}

export interface HostDetailResponse {
  host: HostDetail;
  overview: {
    versions: {
      client_version: string | null;
      wrapper_version: string | null;
      client_version_checked_at: string | null;
      claude_version: string | null;
    grok_version?: string | null;
    kimi_version?: string | null;
    };
    reverse_dns_enabled: boolean;
    auto_update_enabled: boolean;
    inactivity_window_days: number;
  };
}

export interface HostInsecureWindowItem {
  id: number;
  fqdn: string;
  active: boolean;
  insecure_enabled_until: string | null;
  secure: boolean;
}

export interface InsecureDomainAllowItem {
  id: number;
  domain: string | null;
  active: boolean;
  enabled_until: string | null;
  window_minutes: number | null;
}

export interface InsecureFleetWindow {
  open: boolean;
  until: string | null;
  opened_at: string | null;
}

export interface InsecureSummaryResponse {
  count: number;
  active: number;
  hosts: HostInsecureWindowItem[];
  domains: InsecureDomainAllowItem[];
  domains_active: number;
  fleet_window?: InsecureFleetWindow;
}

export interface InsecureApprovalRequest {
  id: number;
  host_id: number;
  fqdn: string;
  request_ip: string | null;
  requested_at: string | null;
  /** Last time the requesting wrapper polled; the heartbeat. */
  updated_at: string | null;
  status: string;
  /** When the server auto-denies it if nobody answers. */
  expires_at?: string | null;
  /** True once the wrapper polled again after asking — someone is waiting. */
  live?: boolean;
}

export interface InsecureApprovalsResponse {
  requests: InsecureApprovalRequest[];
}

export interface InstallerInfo {
  token: string;
  mode: string;
  label: string;
  url: string;
  command: string;
  expires_at: string;
}

export interface HostRegisterResponse {
  host: Record<string, unknown> & {
    id: number;
    fqdn?: string;
    api_key?: string;
  };
  installer: InstallerInfo;
}

export interface HostInstallerResponse {
  host: HostDetail;
  installer: InstallerInfo;
}

export interface HostInstallerPayload {
  engines?: HostEngine[] | string[];
  curl_insecure?: boolean;
}

export interface HostRegisterPayload {
  fqdn: string;
  daemon_enabled?: boolean;
  secure?: boolean;
  vip?: boolean;
  temporary?: boolean;
  curl_insecure?: boolean;
  engines?: HostEngine[] | string[];
  duration_minutes?: number;
  reverse_dns_mode?: "global" | "enabled" | "disabled";
}

export interface HostQuickRegisterPayload {
  engines: HostEngine[] | string[];
  duration_minutes?: number;
}
// hosts feature ↑ ----------------------------------------------------------

// logs feature ↓
/** A row from `/admin/logs` (admin audit trail). */
export interface AdminAuditLogRow {
  id: number | string;
  host_id: number | null;
  action: string;
  details?: unknown;
  created_at?: string | null;
  engine?: string | null;
}

/** Minimal host shape used by the logs host-FQDN map. */
export interface HostFqdnSummary {
  id: number | string;
  fqdn?: string | null;
  hostname?: string | null;
  display_name?: string | null;
}

// manual feature ↓

export interface ManualArticleSummary {
  slug: string;
  title: string;
  section: string;
  summary: string;
  tags?: string[];
  verified?: string;
}

export interface ManualManifest {
  version: string;
  articles: ManualArticleSummary[];
}

// settings feature ↓
export interface ApiStateValue {
  disabled: boolean;
}

/** Exposed API surface id (`/v1`, `/anthropic/v1`, `/grok/v1`). */
export type ApiSurfaceId = "openai" | "anthropic" | "grok" | "kimi";
/** Backend engine that answers a surface's requests. */
export type ApiBackendEngine = "codex" | "claude" | "grok" | "kimi";

/**
 * Who answers a surface: `emulated` (a subscription backend through the runner)
 * or `upstream` (forwarded 1:1 to the surface's provider with a stored provider
 * API key).
 */
export type ApiSource = "emulated" | "upstream";

/**
 * The only fallback: `upstream` → `emulated`, taken when no provider key could
 * take the request. Null is none.
 */
export type ApiFallback = "emulated" | null;

/** The real provider behind a surface's `upstream` source; fixed per surface. */
export type ProviderId = "openai" | "anthropic" | "xai" | "moonshot";

/** GET /admin/api/surfaces row. Keys and the kill switch belong to the surface. */
export interface ApiSurfaceRow {
  surface: ApiSurfaceId;
  label: string;
  base_path: string;
  wire: "openai" | "anthropic";
  backend: ApiBackendEngine;
  identity_backend: ApiBackendEngine;
  disabled: boolean;
  key_count: number;
  /** Default source of unpinned keys; absent from older servers, meaning `emulated`. */
  source?: ApiSource;
  /** Default fallback beside `source: "upstream"`; null otherwise or from older servers. */
  fallback?: ApiFallback;
  /** Default provider key pin beside `source: "upstream"`; null otherwise or from older servers. */
  provider_key_id?: number | null;
  provider?: ProviderId;
  /** The fleet engine whose master switch gates the provider path. */
  provider_engine?: ApiBackendEngine;
  provider_label?: string;
  /** Stored provider keys: `active`, and active and not rejected (`usable`). */
  provider_keys?: { active: number; usable: number };
}

export interface ApiSurfacesValue {
  surfaces: ApiSurfaceRow[];
  backends: Array<{ engine: ApiBackendEngine; label: string }>;
}

export interface ApiSurfaceUpdate {
  surface: ApiSurfaceId;
  backend?: ApiBackendEngine;
  disabled?: boolean;
}

/* ─────────────── Provider API keys (the `upstream` source) ─────────────── */

export type ProviderKeyState = "active" | "paused";
export type ProviderKeyVerificationState = "unverified" | "valid" | "invalid" | "error";

/**
 * One stored provider API key: metadata only. The key value is write-only, so
 * no response ever carries it; `key_hint` is its type prefix and last four
 * characters. Reasons are `<reason> (HTTP <status>)` from a fixed vocabulary.
 */
export interface ProviderKey {
  id: number;
  provider: ProviderId;
  label: string;
  key_hint: string;
  /** NULL means the provider default, which `effective_base_url` then shows. */
  base_url: string | null;
  effective_base_url: string | null;
  sort_order: number;
  state: ProviderKeyState;
  verification_state: ProviderKeyVerificationState;
  verification_reason: string | null;
  verification_checked_at: string | null;
  last_used_at: string | null;
  last_error_at: string | null;
  last_error_status: number | null;
  last_error_reason: string | null;
  /** OpenAI and Anthropic keys can carry a monthly credit; absent from older servers. */
  credit_supported?: boolean;
  /** The key's monthly API credit as of now; null without one, absent from older servers. */
  credit?: ProviderKeyCredit | null;
  created_by_admin_user_id: number | null;
  created_at: string;
  updated_at: string;
  /** Where the key is pinned: as its API's default and by how many gateway keys. Absent from older servers. */
  pinned_by?: { surface: boolean; gateway_keys: number };
}

/**
 * A provider key's monthly API credit (`ProviderKey.credit`). Spent and
 * remaining are this server's estimate from the usage of the answers it
 * forwarded, not a provider reading.
 */
export interface ProviderKeyCredit {
  amount_cents: number;
  /** UTC day of the month the credit renews (1–31, clamped to the month). */
  reset_day: number;
  period_start: string;
  next_reset_at: string;
  spent_cents: number;
  /** Never below 0; `exhausted` says when it is used up. */
  remaining_cents: number;
  exhausted: boolean;
  /** The provider refused a request for a used-up credit this cycle. */
  provider_refused_at: string | null;
  /** Answers this cycle whose usage could not be read: the spend is a lower bound. */
  unmetered_requests: number;
  /** Last model priced at the provider's most expensive rate because the table lacks it. */
  unpriced_model: string | null;
  /** Last manual correction or credit change. */
  adjusted_at: string | null;
  /** Since when this server meters the current credit configuration; absent from older servers. */
  metered_from?: string | null;
  /** The cycle started at a renewal this server saw and was metered from then, so an estimate at a refusal measures its error. */
  fully_metered?: boolean;
  /** This server's estimate of the cycle's spend when the provider refused; null without a refusal. */
  refused_estimate_cents?: number | null;
  /** The estimate's error at the refusal in percent of the credit (negative: estimated too low); only for a fully metered cycle. */
  estimate_error_percent?: number | null;
  /** When a refused credit was last seen working again; the reset day was taken from it. */
  renewed_at?: string | null;
}

/** One provider row of `GET /admin/provider-keys`, in surface order. */
export interface ProviderKeyProvider {
  provider: ProviderId;
  label: string;
  engine: FleetEngineId;
  engine_enabled: boolean;
  default_base_url: string;
  surface: ApiSurfaceId | null;
  base_path: string | null;
  source: ApiSource;
  /** The surface default fallback; absent from older servers, meaning none. */
  fallback?: ApiFallback;
  counts: { total: number; active: number; usable: number };
  credit_supported?: boolean;
  /**
   * Usable key ids in the order the next request tries them, ignoring cooldowns:
   * credit left by soonest reset, then keys without a credit from the key in use
   * on (sticky round robin), then used-up credits. Absent from older servers.
   */
  key_order?: number[];
  /** The key the next request starts with: the first of `key_order`; null without a usable key. */
  current_key_id: number | null;
  /**
   * The admin's preferred key: tried first, ahead of the credit order, while its
   * credit is not used up. Null without one; absent from older servers.
   */
  preferred_key_id?: number | null;
  /** The preferred key leads the order now; false while its credit is used up or it is paused or rejected. */
  preferred_leads?: boolean;
}

export interface ProviderKeysValue {
  providers: ProviderKeyProvider[];
  keys: ProviderKey[];
}

export interface CreateProviderKeyPayload {
  provider: ProviderId;
  label: string;
  key: string;
  base_url?: string;
  /** Monthly credit in US cents; needs `credit_reset_day`. */
  credit_cents?: number;
  credit_reset_day?: number;
}

/** At least one field; `base_url: ""` returns to the provider default, `credit_cents: null` removes the credit. */
export interface UpdateProviderKeyPayload {
  label?: string;
  key?: string;
  base_url?: string;
  credit_cents?: number | null;
  credit_reset_day?: number;
}

/** Exactly one: what was spent this cycle, or what is left of the credit. */
export type ProviderKeyCreditCorrection = { spent_cents: number } | { remaining_cents: number };

/** Engine id of a fleet-wide master switch. */
export type FleetEngineId = "codex" | "claude" | "grok" | "kimi";

/**
 * GET /admin/engines/state row. `enabled: false` turns the engine off for the
 * whole fleet: hosts are suspended, the server stops refreshing, verifying and
 * polling its accounts, and exposed APIs whose backend it is answer 503.
 */
export interface EngineStateRow {
  engine: FleetEngineId;
  label: string;
  enabled: boolean;
  updated_at: string | null;
  updated_by: string | null;
  /** Hosts that carry this engine in their assignment. */
  assigned_hosts: number;
}

export interface EngineStateValue {
  /** Always four rows, canonical order codex, claude, grok, kimi. */
  engines: EngineStateRow[];
}

/**
 * GET /admin/engines/active row (admin.read): the console's one source for
 * which engines belong to the fleet. A switched-off engine appears nowhere
 * but the Engines page.
 */
export interface EngineActiveRow {
  engine: FleetEngineId;
  label: string;
  enabled: boolean;
}

export interface EngineActiveValue {
  /** Always four rows, canonical order codex, claude, grok, kimi. */
  engines: EngineActiveRow[];
}

export interface EngineStateUpdate {
  engine: FleetEngineId;
  enabled: boolean;
}

/** POST /admin/engines/:engine/state response. */
export interface EngineStateChange extends EngineStateRow {
  previous: boolean;
  hosts_suspended: number;
}

export interface CdxSilentValue {
  silent: boolean;
}

export interface ReverseDnsValue {
  enabled: boolean;
}

export interface AutoUpdateValue {
  enabled: boolean;
}

export interface ApiKeysInChatValue {
  enabled: boolean;
}

export interface InsecureApprovalValue {
  enabled: boolean;
}

export interface ClaudeSettingsValue {
  default_model: string;
  max_tokens: number;
  disabled: boolean;
}

export type ModelDefaultsEngine = "codex" | "claude" | "grok" | "kimi";

export interface ModelDefaultsCatalogEntry {
  model: string;
  persistent_efforts: string[];
  default_effort: string | null;
  context_windows?: number[];
  default_context_window?: number;
  min_cli_version?: string;
}

export interface ModelDefaultsValue {
  stored_model?: string;
  engine: ModelDefaultsEngine;
  model: string;
  reasoning_effort: string | null;
  context_window?: number;
  catalog: ModelDefaultsCatalogEntry[];
}

export interface ModelDefaultsUpdate {
  model: string;
  reasoning_effort?: string | null;
  context_window?: number | null;
}

export interface ClaudeVersionLockValue {
  locked_version: string | null;
  locked_at: string | null;
}

export interface QuotaAdviceSettings {
  mode: "off" | "hint" | "ask";
  high_usage_percent: number;
  projected_usage_percent: number;
  min_pressure_gap: number;
  max_age_minutes: number;
  remember_day: boolean;
}

export interface QuotaModeValue {
  advice?: QuotaAdviceSettings;
  hard_fail: boolean;
  limit_percent: number;
  week_partition: number | "off" | "5" | "7";
}

/** GET /admin/settings/host-overrides: how many hosts diverge from each fleet-wide setting. */
export interface HostOverrideCounts {
  auto_update: number;
  reverse_dns: number;
  rtk: Record<"codex" | "claude" | "grok" | "kimi", number>;
  session_housekeeping: Record<"codex" | "claude" | "grok" | "kimi", number>;
}

export interface CodexVersionsSummary {
  client_version_lock?: string | null;
  client_version_lock_updated_at?: string | null;
  client_version: string | null;
  client_version_checked_at?: string | null;
  client_version_source?: string | null;
  client_version_enforce_exact?: boolean;
  wrapper_version?: string | null;
  [key: string]: unknown;
}

export interface CodexVersionsCheckResult {
  available_client: {
    version?: string | null;
    updated_at?: string | null;
    source?: string | null;
    [key: string]: unknown;
  };
  versions: CodexVersionsSummary;
  claude_available_client?: {
    version?: string | null;
    url?: string | null;
    [key: string]: unknown;
  } | null;
  claude_versions?: CodexVersionsSummary | null;
  grok_versions?: CodexVersionsCheckResult["claude_versions"];
  kimi_versions?: CodexVersionsCheckResult["claude_versions"];
  grok_available_client?: CodexVersionsCheckResult["claude_available_client"];
  kimi_available_client?: CodexVersionsCheckResult["claude_available_client"];
}

// users feature ↓
/** Mirrors `VALID_ACCESS_LEVELS` in api/src/services/admin-auth.ts. */
export const USER_ROLES = [
  "owner",
  "admin",
  "viewer",
  "fleet_operator",
  "trusted_user",
  "user",
] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Admin user shape as returned by `AdminAuthService::sanitizeUser`. */
export interface AdminUser {
  id: number;
  name: string;
  username: string;
  email: string;
  access_level: UserRole | string;
  active: boolean;
  last_login_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface AdminUserListResponse {
  users: AdminUser[];
}

export interface AdminUserResponse {
  user: AdminUser;
}

export interface AdminUserPayload {
  name?: string;
  username: string;
  email?: string;
  access_level: UserRole | string;
  active: boolean;
  password?: string;
}

// ── Fleet secrets store ──────────────────────────────────────────────────────

/**
 * A secret's metadata. Structurally incapable of carrying a value: the backend
 * DTO is typed on a shape with no ciphertext field, and the plaintext is only
 * ever returned by the dedicated reveal endpoint.
 */
export interface AdminSecret {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  /** Host that created it over MCP; null means an operator did, via this UI. */
  source_host_id: number | null;
  source_engine: "codex" | "claude" | "grok" | "kimi" | null;
  tags: string[];
  created_at: string;
  updated_at: string;
  last_rotated_at: string | null;
  deleted_at: string | null;
}

export interface AdminSecretListResponse {
  secrets: AdminSecret[];
}

export interface AdminSecretResponse {
  secret: AdminSecret;
}

/** `rotated` is true only when an update genuinely changed the stored value. */
export interface AdminSecretUpdateResponse extends AdminSecretResponse {
  rotated: boolean;
}

export interface AdminSecretRevealResponse extends AdminSecretResponse {
  value: string;
}

export interface AdminSecretsModuleState {
  enabled: boolean;
  updated_at: string | null;
  count: number;
}

export interface CreateSecretPayload {
  slug: string;
  name: string;
  value: string;
  description?: string | null;
  tags?: string[];
}

/** `slug` is deliberately absent: the backend rejects a rename with a 400. */
export interface UpdateSecretPayload {
  name?: string;
  value?: string;
  description?: string | null;
  tags?: string[];
}
