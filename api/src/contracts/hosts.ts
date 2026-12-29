/**
 * Wire types of `GET /admin/hosts` and `GET /admin/hosts/:id/detail`.
 *
 * Import-free on purpose, like `services/account-view.ts`: the console imports these types
 * (`import type`, erased from its bundle), and a type checker follows a file's own imports into
 * the API tree, which the console's CI job does not install. `services/host-engine-readiness.ts`
 * re-exports the readiness types under their old names. Add no import here;
 * `test/unit/contract/wire-contracts.test.ts` checks.
 *
 * `Time` is how the handler holds a timestamp column that is a `Date` in the schema; JSON sends it
 * as an ISO string, which is the default the console sees.
 */

/** `util/engine.ts` `Engine`, written out because this file imports nothing. */
type Engine = 'codex' | 'claude' | 'grok' | 'kimi';

export type HostEngineReadinessReason = 'not_assigned' | 'fleet_disabled' | 'auth_missing' | 'cli_unknown' | 'cli_outdated' | 'wrapper_unknown' | 'wrapper_outdated';
export interface HostEngineReadiness {
  state: 'ready' | 'attention' | 'inactive';
  reasons: HostEngineReadinessReason[];
  cli_version: string | null;
  cli_target: string | null;
  wrapper_version: string | null;
  wrapper_target: string | null;
}

/** Connection-owned presence (`services/host-presence.ts`); absent only for a host the owner does not know. */
export interface HostPresence {
  presence?: 'online' | 'offline';
  presence_source?: 'connection';
  presence_heartbeat_at?: null;
  presence_observed_at?: string;
  presence_fresh_seconds?: number;
  last_contact_at?: string | null;
  /** The host has reached the server at least once; false means the install command has not run yet. */
  installed?: boolean;
}

/** The fields both host answers carry. */
export interface HostRowCommon<Time = string> extends HostPresence {
  id: number;
  fqdn: string;
  status: string;
  engines: string;
  engines_list: Engine[];
  created_at: string;
  updated_at: string;
  last_refresh: string | null;
  claude_last_refresh: string | null;
  grok_last_refresh: string | null;
  kimi_last_refresh: string | null;
  client_version: string | null;
  claude_client_version: string | null;
  grok_client_version: string | null;
  kimi_client_version: string | null;
  client_version_override: string | null;
  claude_client_version_override: string | null;
  grok_client_version_override: string | null;
  kimi_client_version_override: string | null;
  wrapper_version: string | null;
  claude_wrapper_version: string | null;
  grok_wrapper_version: string | null;
  kimi_wrapper_version: string | null;
  model_override: string | null;
  claude_model_override: string | null;
  grok_model_override: string | null;
  kimi_model_override: string | null;
  reasoning_effort_override: string | null;
  grok_reasoning_effort_override: string | null;
  kimi_reasoning_effort_override: string | null;
  canonical_digest: string | null;
  claude_canonical_digest: string | null;
  grok_canonical_digest: string | null;
  kimi_canonical_digest: string | null;
  /** Always empty. Kept until the announced removal (FE-09). */
  recent_digests: string[];
  claude_recent_digests: string[];
  grok_recent_digests: string[];
  kimi_recent_digests: string[];
  authed: boolean;
  auth_outdated: boolean;
  api_calls: number;
  ip4: string | null;
  ip6: string | null;
  secure: boolean;
  vip: boolean;
  allow_roaming_ips: boolean;
  curl_insecure: boolean;
  browser_access: boolean;
  wrapper_canary: boolean;
  insecure_enabled_until: Time | null;
  last_cron_check: string | null;
  /** The stored mode number, or null for the fleet default. */
  reverse_dns_mode: number | null;
  lane_preference: string | null;
  config_version: number;
  /** When the one-time installer token was fetched by `/install/:token`. */
  installer_used_at: string | null;
  /** When the most recently minted installer token expires. */
  installer_expires_at: string | null;
}

/** One row of `GET /admin/hosts`. */
export interface HostListRow<Time = string> extends HostRowCommon<Time> {
  cxx_update: CxxUpdateView | null;
  engine_readiness: Record<Engine, HostEngineReadiness>;
  insecure_grace_until: Time | null;
  insecure_window_minutes: number | null;
  claude_reasoning_effort_override: string | null;
  auto_update_override: boolean | null;
  launch_picker_override: boolean | null;
}

/** `GET /admin/hosts`. */
export interface HostsListResponse {
  hosts: HostListRow[];
}

/** The phases a host's cxx reports of its self-update, in order. `running` is read, not reported. */
export type CxxUpdatePhase = 'started' | 'downloaded' | 'verified' | 'swapped';
export type CxxUpdateStatus = CxxUpdatePhase | 'running' | 'failed';

/**
 * A host's latest cxx self-update attempt (`cxx_update` of the list and detail rows), from the
 * phases its cxx reported to `POST /host/cxx-update/report`. Absent or null for a host whose cxx
 * has never reported one; the console then shows no steps.
 */
export interface CxxUpdateView {
  attempt_id: string;
  target_version: string;
  from_version: string | null;
  status: CxxUpdateStatus;
  /** When the server received each phase; null = not reported. `running` has no time of its own. */
  reached: Record<CxxUpdatePhase, string | null>;
  /** The last phase reached before a failure. */
  failed_after: CxxUpdatePhase | null;
  reason: string | null;
  started_at: string;
  updated_at: string;
  /** An unfinished attempt silent for 30 minutes. */
  stalled: boolean;
}

/** `host` of `GET /admin/hosts/:id/detail`. */
export interface HostDetailRow<Time = string> extends HostRowCommon<Time> {
  cxx_update: CxxUpdateView | null;
  /** Same rules and cached targets as the list row's `engine_readiness`. */
  engine_readiness: Record<Engine, HostEngineReadiness>;
  claude_reasoning_effort_override: string | null;
  agents_document_id_override: number | null;
  /** Length in minutes of the host's sliding access window; null until one was set. Always 480 for a rescue media host. */
  insecure_window_minutes: number | null;
  /** The host's own auto-update choice; null = it follows the fleet setting. */
  auto_update_override: boolean | null;
  effective_auto_update_enabled: boolean;
  /** The host's own launch-picker choice; null = it follows the fleet setting. */
  launch_picker_override: boolean | null;
  effective_launch_picker_enabled: boolean;
  /** Always null. Kept until the announced removal (FE-09). */
  auto_update_label: null;
  /** A temporary host: removed 2 hours after its last contact unless it is kept (`POST /admin/hosts/:id/temporary`). */
  temporary: boolean;
  /**
   * When the pruner removes the host if nothing changes, from its own rules (`services/host-pruning.ts`);
   * null when no rule applies (inactivity pruning off, a connected installed host, reconnect grace).
   */
  removal_at: string | null;
  /** The rule behind `removal_at`: the temporary expiry, the inactivity window, or never installed. */
  removal_reason: 'temporary' | 'inactive' | 'not_installed' | null;
  /**
   * Claude accounts this host's live sessions have used for 2 hours while no usage reading of the
   * account arrived (`services/claude-usage-silence.ts`, the accounts row's `usageSilent` rule):
   * readings may be behind. Empty when none; absent on older servers.
   */
  claude_usage_silence?: Array<{ account_id: number; account_label: string; since: string; last_reading_at: string | null }>;
  /** A rescue media host (`services/rescue-identity.ts`): `POST /admin/hosts/:id/rescue-identity` answers. Absent on older servers. */
  rescue_media?: boolean;
}

/** `overview` of `GET /admin/hosts/:id/detail`: the fleet's targets and settings. */
export interface HostDetailOverview {
  versions: {
    client_version: string | null;
    wrapper_version: string | null;
    client_version_checked_at: string | null;
    claude_version: string | null;
    grok_version: string | null;
    kimi_version: string | null;
    grok_version_available: string | null;
    kimi_version_available: string | null;
    grok_version_checked_at: string | null;
    kimi_version_checked_at: string | null;
    grok_version_stale: boolean;
    kimi_version_stale: boolean;
  };
  reverse_dns_enabled: boolean;
  auto_update_enabled: boolean;
  /** Fleet default of the wrapper's launch picker. */
  launch_picker_enabled: boolean;
  inactivity_window_days: number;
}

/** `GET /admin/hosts/:id/detail`. */
export interface HostDetailResponse {
  host: HostDetailRow;
  overview: HostDetailOverview;
}
