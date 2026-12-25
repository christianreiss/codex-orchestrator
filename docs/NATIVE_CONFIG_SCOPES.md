# Native configuration scopes

Codex 0.166 rejects newly authored `features.code_mode_tool_description_first`
(removed) and `features.guardianv2.async_classifier_mode` (ignored) in both
structured/native root settings and profile sidecars. Stored normalization and
migration 0121 strip those exact paths while retaining sibling Guardian controls,
literal map names and historical TOML/hash snapshots. Codex 0.172 removes
`features.code_mode_host_grpc` (it ignores any value) while 0.163–0.171 still
honour it, so since 2026-11-29 it is retired per host: input is accepted and
stored, and the render omits it from root and profile sidecars only for a host
observed on 0.172.0 or newer. The same per-host omission covers
`features.hosted_search_policy` and `tools.client_search_provider` from 0.173.0,
`features.skill_search` and `realtime.voice` from 0.174.0 (2026-12-04),
`features.command_sessions_world_state` on 0.174 and 0.175 only (0.176.0 honours it
again), `features.guardianv2.async_elastic_sections`
from 0.178.0, `features.defer_environment_context` from 0.179.0, and
`features.analytics_plan_history` and `features.incremental_tools_legacy_gcp` from
0.180.0 (2026-12-25).

The Engines page authors fleet **user defaults**: Codex `config.toml` and named
profile sidecars, Claude `settings.json`, Grok `config.toml` and Kimi Code `config.toml`. The generic
editors complement the existing model, effort, posture, MCP and authentication
controls. This is not a claim that every native file or enterprise policy plane
can be authored centrally. Coverage was reviewed against Codex 0.180.0
(2026-12-25), Claude Code 2.1.358 (2026-12-25), Grok Build 1.0.116 (2026-12-25) and Kimi Code 2.11.0 (2026-12-25).

| Engine | Centrally authored | Remains native-owned | Decision and reason |
| --- | --- | --- | --- |
| Codex | Current user configuration and named profile layers | System `requirements.toml`, MDM and cloud Agent Security policy; repository config | Requirements enforce constraints with separate authority and platform/cloud applicability. Writing them as user defaults would not enforce them. Repository policy belongs to that repository. |
| Claude | Current user `settings.json`; managed MCP entries and existing native artifact collections | General `managed-settings.json`/drop-ins and cloud enterprise policy; global preferences/state in `~/.claude.json`; project/local settings; Desktop-only `sshHostCommands` | Native global state also contains sign-in and project trust. Native `/config` owns its local preferences. Enterprise policies take precedence over defaults and require a separate policy deployment contract. The existing narrow channels-policy drop-in remains supported. |
| Kimi Code | Validated user paths of `config.toml`, native Skills, `mcp.json` and AGENTS.md | `tui.toml`, project registry/trust records, private per-launch credentials/identity, remote-runtime provisioning and the 2.9.0 organization-managed scope (`/etc/kimi/code/`, macOS `/Library/Application Support/Kimi/Code/`: `config.toml`, `config.d/*.toml`, `policy.toml`, `AGENTS.md`, `rules/*.md`, `mcp.json`, `plugins/`) | File defaults and declarations do not establish trust, refresh credentials or provision remote runtimes; see [ckx](interface-ckx.md#native-configuration-maintenance). The managed scope is OS-admin owned, read only when root-owned and not group/other-writable, and outranks user config and env; authoring it as user defaults would not enforce it, so it would need its own policy deployment contract. `ckx doctor` reports it and warns when `policy.toml` can drop the fleet hooks or MCP servers. |
| Grok | Current user `config.toml`, including references to local sandbox profiles | `managed_config.toml`, signed `requirements.toml`/MDM, `pager.toml`, custom sandbox profile files and project configuration | Managed defaults and enforced signed requirements have different precedence. Machine-local UI customizations and filesystem-specific sandbox artifacts remain provisioned on their host; the config editor may select an existing profile. |

These exclusions preserve the engines' native configuration layering; they do
not disable externally provisioned policy. Config editors do not distribute
referenced files. A path setting can be authored centrally while its referenced
file must already exist where the native engine expects it. Authentication,
account refresh, updater selection and managed MCP ownership continue through
their existing fleet controls. Native updater keys are therefore rejected in the
user-settings editors with that reason: Claude `autoUpdatesChannel` and
`minimumVersion`; Grok `cli.auto_update = true`, `cli.channel`, `cli.channels.<name>`,
`cli.minimum_version`, `cli.maximum_version`, `cli.required_minimum_version`,
`cli.required_maximum_version`, `cli.npm_registry` and `cli.installer` (root and
`version_overrides`). Migration 0115 removed previously stored values.

Grok user defaults and supported version layers reject numeric values outside
the stable 1.0.70 reference's documented bounds, rather than let the native CLI
silently clamp them. This covers batch-Dream budgets, prompt suggestions,
long-reasoning reminders, per-model compaction percentages and subagent retry
attempts; [the exact ranges](interface-cgx.md#native-configuration-maintenance)
retain native number-versus-integer types. Invalid historical snapshots remain
available for explicit correction with their original body/hash and a validation
error; this validation change performs no data migration.

Grok `permission.rules` are validated against the native permission consumer:
an exact `allow|deny|ask` action is required; optional tool, pattern and
`glob|domain` matching mode retain native defaults. Unknown fields and rules the
CLI would skip are rejected with indexed paths before save or preview, including
conditional layers. The editor keeps invalid historical snapshots visible for
correction. See [the permission rule contract](interface-cgx.md#native-configuration-maintenance).

Fixed Grok nested user tables (named auth/model providers, marketplace sources,
MCP setup, reasoning-effort menus, S3 output and worktree GC) receive full known
field/type validation; custom model context-window lists and mixed string/table
effort menus are supported. Invalid saved snapshots remain editable rather than
being silently pruned. Native defaults, short-token-TTL helper behavior and the
optional read-only S3 fallback are preserved. Validation executes no helper,
connection, download or cleanup; native selection/preferences stay on the host.
See [the detailed contracts and ranges](interface-cgx.md#native-configuration-maintenance).

Kimi user settings preserve literal map names, reject wrong nested types and
ignored retirements, and support existing `default_provider` / `model_catalog`
fields. The floor remains 2.5.3; only newly audited provider endpoint fields and
the newly unreserved `primary` subagent-pool alias require observed 2.6.2+, and
the per-start subagent pool (`follow_main`, `providers`, `rule`, entries with an
`effort`, no `default_model`) requires 2.11.0. `[[skills.config]]`,
`max_stdio_message_bytes`, `cloud_instructions`, `[model_overrides]` and
`[auto_review]` need no gate: older clients accept and ignore them. Provider
registries, `update_channel` and the removed `wait_for` flag are refused with a reason.
Migration 0134 and stored reads heal exact old loop names and remove obsolete
secondary tuning/force and task concurrency keys while preserving siblings,
other engines and historical body/hash snapshots. Stored reads also remove the
`database` search keys Kimi 2.10 dropped and the `wait_for` flag 2.11 dropped, so the next save no longer carries them. Unknown or invalid legacy data
stays visible for correction. See [the inventory, ranges and verification limits](interface-ckx.md#native-configuration-maintenance).

Use the official native mechanisms for the separate scopes:

- [Codex configuration and requirements reference](https://learn.chatgpt.com/docs/config-file/config-reference#requirementstoml).
- [Claude files and precedence](https://code.claude.com/docs/en/settings) and
  [managed settings deployment](https://code.claude.com/docs/en/managed-settings).
- [Kimi configuration and native file scopes](https://github.com/MoonshotAI/kimi-code/blob/6a8493df3e1d796a63f7c7ca0de76c1e690cd943/docs/en/configuration/config-files.md).
- [Grok complete configuration and precedence reference](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md)
  and [current configuration guide](https://docs.grok.com/build/settings).

Wrong-scope input is not silently accepted as support. Claude reports managed-only
and global-only keys explicitly; Codex identifies requirements-only root keys and
rejects other unknown schema keys. Grok rejects keys outside its current user
configuration registry, with removed memory controls rejected on new input and
removed from saved settings by migration 0072 (including version layers). Existing
body/hash pairs remain historical snapshots until the next save; generated host
config and validation previews use the migrated settings. A key shared by multiple
native scopes is authored here only with **user-default** semantics, never as an enforced requirement.

## Claude global config lock (`~/.claude.json`)

The wrapper writes three things into Claude Code's native global state file:
the managed user-scope `mcpServers` entries, their trust-loss strip, and the
one-time `hasCompletedOnboarding` seed. Each read-modify-rename takes Claude
Code's own config lock (`wrappers/cxx/internal/claudeconfiglock`), so it cannot
interleave with a native save or with `claude mcp add/remove --scope user`.

Protocol, verified on 2026-11-06 in the managed 2.1.317 and 2.1.318 Linux x64
binaries (bundled JS strings): `saveConfigWithLock` calls the bundled
proper-lockfile `lock(configPath, {lockfilePath: configPath + ".lock",
onCompromised})` with library defaults (`stale: 1e4`, `update: stale/2`,
`retries: 0`), then retries `ELOCKED` itself at 200/400/800/1600/3200/4000 ms ×
(1 + random). `claude mcp add/remove` at user scope go through the same lock
(`writesOnlyUnderLock`). In effect:

| Aspect | Native behaviour | Wrapper |
| --- | --- | --- |
| Lock object | Directory `<config>.lock`, created with `mkdir`, path built from the unresolved config path | Same directory |
| Live holder | `mkdir` gives `EEXIST` and the directory mtime is at most 10 s old → `ELOCKED` | Same test; never removed or touched |
| Stale holder | mtime older than 10 s → `rmdir`, then one more `mkdir` (a second `EEXIST` is `ELOCKED`) | Same; re-stats just before `rmdir` |
| Hold | Holder refreshes the mtime every 5 s; release is `rmdir` | Short hold without refresh; refuses to rename once the lock changed or 5 s passed; releases only its own directory |
| Contention | Retries for roughly 10–20 s, then (for ordinary saves) an unlocked fallback write | Retries for at most 3 s, then **skips** the write: no `~/.claude.json` change, the `managed-mcp.json` sidecar is not advanced, a warning is logged, and the next sync retries |

No PID or owner file exists, so liveness is the mtime alone. A deferred MCP
merge or strip reports a `config` resource error for that sync (the scope is
not marked freshly synchronized, so it is retried). Like any other failed
managed write, that error fails a strict-cache launch. A deferred onboarding seed is
only logged.

Boundaries: native resolves the file from `CLAUDE_CONFIG_DIR`, OAuth-environment
suffixes (`.claude-staging-oauth.json` and similar) and a legacy
`~/.claude/.config.json`. The wrapper writes only `~/.claude.json` and locks
next to that file. Native also has an opt-in v5 storage backend (pinned by the
`tengu_hover_rest` flag) with its own lock. In 2.1.318 that backend factory returns
nothing, so the mkdir lock is the only path. Re-verify both points when the
managed Claude version moves. `cxx` engine destroy (`enginedestroy`) still
strips managed servers without this lock.

## Claude user-settings concurrency (`settings.json`)

The global-config lock above does not protect Claude's user settings. Verified
against native 2.1.322: a user-scope plugin save uses an in-process queue and
atomic publication, without a cooperative cross-process settings lock.

cxx 0.9.173 reads settings only after global MCP work completes. Its own
`~/.clx/state/managed-keys.json.lock` serializes wrapper apply/strip/fallback
publication and settings ownership state. Partial apply and strip stage output,
check current bytes/inode/mode/mtime, and re-read/re-merge up to three times on
detected changes. Contentious or unparseable input defers with a config error;
mirror/ownership do not advance for a failed primary publication. Removing
managed leaves uses the same protection and preserves local siblings.

The actual-native regression disables a plugin during the global MCP wait in a
temporary home; its disabled value survives the subsequent wrapper merge.
This closes that reproduced stale-read window, not every race: native can still
write in the final check/rename gap, or publish a stale native transform after
the wrapper. The wrapper lock excludes only cooperating wrapper writers. A
strict multi-process transaction would require native cooperation; changing to
a higher-priority `--settings` overlay would change the user-default contract
and is deliberately outside this maintenance fix.

## Grok 1.0.88 additions and exclusions

The Grok editor authors the documented 1.0.88 user additions, including tool-shell
`env`, canonical HTTP/SSE `headers_helper`, model tool-schema compatibility,
telemetry shutdown budget, UI preferences and supported native feature gates.
Each new authored value requires a reported 1.0.88, including false or empty
values; inactive version layers do not raise another host's floor. No optional
native defaults are inserted. Project `[env]` can override user shell variables
when the project is trusted, but project files are not centrally distributed.

Shared daemons, Cursor relay/sign-in selection, cloud agents, unified-session
import/account unification, idle root unloading and `/proc` process protection
are explicitly refused until they are integrated with managed auth, native
identity and receiver lifetime. Native artifact-base policy, worker configuration,
experiments and per-machine picker hints remain separately owned. See
[the exact fields and decisions](interface-cgx.md#grok-1088-user-settings).

Four further Boolean fields from Grok 1.0.89 (`features.auto_title_border`,
`features.dashboard_workspace_mode`, `features.slow_link_paint_floor`,
`ui.contextual_hints.thinking_collapse`) follow the same rules with a reported
1.0.89 floor. The 1.0.90 classifier and per-model reasoning replay settings
and 1.0.92 image relay and headless deadline each require their observed version.
Older dashboard settings can be retained in a conditional layer through 1.0.89.
Native shared-daemon lifetime remains controlled by the managed session.
See the [1.0.92 fields and compatibility rules](interface-cgx.md#grok-1092-settings).
Grok 1.0.93 adds `features.keybindings` and `telemetry.otel_headers_helper`,
1.0.94 `features.cursor_hook_entries` and `features.hide_unanswerable_always_allow`;
each requires its observed version. `features.login_dpop`, `features.unify_team_ask`
and `ui.permission_mode = "bypassPermissions"` receive specific refusals. See the
[1.0.100 fields](interface-cgx.md#grok-10100-settings).
Grok 1.0.111 adds `features.saved_cloud_turns`, `features.collapsed_shortcuts_footer`
and `features.cursor_project_policy` (each requires 1.0.111); the requirements-only
pins (`features.headless_team_check`, `first_party_plugin_list_check`,
`third_party_plugin_import_check`, `endpoints.backend_url`) and `sandbox.profiles`
are refused with a reason. See the [1.0.112 fields](interface-cgx.md#grok-10112-settings).
Grok 1.0.113 adds `features.agentic_auto_review`, `features.math_rendering` and
`features.plugin_refresh_on_open`; 1.0.114 `features.dashboard`,
`features.detached_command_teardown`, `features.math_images` and `ui.render_math`;
1.0.115 `features.own_mode_session_takeover` and `features.relay_idle_detach`;
1.0.116 `ui.sidebar_default_open`. Each requires its release, as do
`subagent_rate_limit_max_attempts` values 33–64 (1.0.113). The requirements-only
`features.required_team_plugins` is refused with a reason. See the
[1.0.116 fields](interface-cgx.md#grok-10116-settings), including the session
takeover risk.

## Native version compatibility

Nonempty Codex native settings, including profile native settings, require a
reported native CLI version of at least 0.162.1. Fields introduced in 0.163.0
raise the floor to 0.163.0 only when configured, even when false or empty: environment
context time, async compaction and the new feature switches, the new multi-agent
options, plugin defaults, global leader binding, selection clearing, Windows MXC,
government-cloud guidance and the new realtime voices. This checks both root and
profile settings, including structured feature/notice controls, using exact field
paths. Opaque plugin/MCP names never trigger a version gate. Existing supported
values retain the 0.162.1 floor. New 0.164.0 fields require 0.164.0 only
when configured: TUI presets/open-presets binding, model-request hooks, hook
content trust metadata, remote-plugin provisioning metadata, new feature
switches/runtime-agent options, EMA token authentication methods/IdP secrets
and MITM version/scoped ports/schemes/credential placeholders. New 0.165.0
fields require 0.165.0 only when configured: the `guardianv3`,
`guardian_recorded_items`, `prediction_preserve_parent_tools` and
`tui_multi_backend` feature switches, `auto_review.timeout_ms`, and
`model_provider = "gcp"`. Both root and profile fields are checked; map names
remain opaque, so a `model_providers.gcp` entry is not gated, but its native
built-in field limits are validated during authoring (see
[Codex 0.165 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01650)).
New 0.166.0 fields require 0.166.0 only when configured: the still-supported feature switches
(`plugin_discovery_prefetch` was subsequently retired in 0.169),
rollout-budget enforcement, memory consolidation service tier, transcript-selection
binding, provider project/location/ADC fields, OpenAI catalog routing and scoped
MITM signing/body substitutions. The editor validates native provider and proxy
constraints without reading referenced credentials. All keybinding actions also
validate the exact native string/chord grammar; alternatives and explicit `[]`
unbinding preserve authored values. Older binding actions keep their older floor. See
[Codex 0.166 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01660).
New 0.167.0 fields require 0.167.0 only when configured: seven new feature switches,
`otel.log_sse_deltas`, custom provider `capabilities.cyber_access_programs` and
`gateway_oauth.credentials_store`, and plugin `apps` connector settings.
`cli_auth_credentials_store` is wrapper-owned at every version: only omission or
`"file"` is accepted, because the wrapper syncs `auth.json`. See
[Codex 0.167 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01670).
Claude native settings require
2.1.296, or 2.1.305 when `native_settings.sandbox.allowNestedUserNamespaces`
is present (including `false`). This opt-in boolean defaults to false; true
allows sandbox escape and disables the sandbox as a security boundary. Only
user/managed settings can enable it; subprocess environment scrubbing overrides true.
`native_settings.permissions.blockWritesOutsideWorkingDirectories` requires
2.1.314 whenever present, including `false`. With `true`, native Write, Edit and
NotebookEdit refuse writes outside the working directories in every permission
mode; it stays unset unless authored. Removing it withdraws that leaf only.
`native_settings.permissions.denyInsteadOfPrompting` requires 2.1.319 whenever
present, including `false`. It is supported in native user/managed settings and
`--settings`, not project/local files. True denies calls that would wait on an
approval prompt; false does not override another scope's true. It remains unset
unless authored, and removal withdraws only that owned permission leaf.
`native_settings.attributionProject` requires 2.1.305 whenever present, or
2.1.318 when its value starts with `chan_` (the newer Project IDs). The hook
event `native_settings.hooks.PreSkillShellCommand` requires 2.1.332 and
`native_settings.hooks.Interrupt` 2.1.335 whenever named, an empty array
included. `native_settings.sandbox.network.allowLocalPorts` requires 2.1.352 and
`native_settings.sandbox.filesystem.ask` 2.1.354 whenever present, an empty array
included: an older CLI does not know `ask`, so the listed paths would stay open.
Claude Desktop 3.6556.0+ owns `sshHostCommands`; CLI defaults reject it with a scope explanation.
`disableRemotePreviewScripts` belongs exclusively to Desktop managed settings on
the Desktop machine, not to CLI user settings or the connected SSH/WSL target.
`desktopMcpServersListScope` (`code`, `all` or `off`) is likewise a Desktop managed policy
(Claude Desktop v6.28899.2+); CLI user defaults reject it with a scope explanation.
Claude 2.1.323 removed `subagentStatusLine`: new input is rejected, and migration
0133 plus stored-read normalization remove only that native root key. Siblings,
literal map names and historical body/hash snapshots remain unchanged; no
replacement command is run or setting activated.
Claude 2.1.353 made `skipAutoPermissionPrompt` inert: new input is rejected and
stored-read normalization drops that native root key.
`pluginRedirects`, `inferenceIdpOidc`, `allowNestedModelAccessUnderForceLogin` and
`allowMobileSimulatorToolsOutsideSandbox` belong to native managed settings, and
`showNotificationPreviews` to `~/.claude.json`; user defaults reject all five with
that scope as the reason.
Older or unreported versions receive an actionable config validation
error with observed and required versions. Empty extensions and existing
structured-only settings do not raise either fleet-wide minimum. Grok already
enforces its 1.0.50 native floor. Grok additions use exact conditional floors:
1.0.63 for hook args/program status, 1.0.67 for inherited worktree approvals,
1.0.68 for Vim keys (1.0.71 for `keys.vim = "all"`), 1.0.70 for additions without
a proven earlier release, 1.0.71–1.0.77 for the 1.0.77 audit's additions, and
1.0.93/1.0.94 for the 1.0.100 audit's additions, 1.0.105/1.0.106 for the next two, 1.0.111 for the 1.0.112 audit's, and
1.0.113–1.0.116 for the 1.0.116 audit's.
Only applicable version overrides contribute to the floor. Native experiments
and independent Cursor-worker settings are rejected because they require separate
rollout-state and auth/session-lifecycle ownership. Project Grok configuration
remains native-owned and supports MCP/plugins/permissions plus
`mcp.max_output_bytes`. Literal-key ownership independently requires
cxx 0.9.66 where documented.

Admin validation and previews require no host. Before host sync, `cdx update`,
`clx update` and `cgx update` install and report the actual CLI version. Maintenance cron reports
the observed installed version before retrieving version-gated configuration,
including after an update. Its update/check/report routes remain usable when
config rendering is gated. Run `cdx cron run`, `clx cron run` or `cgx cron run` to refresh a stale
version report after an external installation. A config error is not proof that
an update succeeded or that a running session adopted new settings.

## Codex profile editor

The separate **Codex profiles** editor uses an array of
`{name, model?, model_reasoning_effort?, native_settings?}` objects. Names are
file-safe and unique. Omit model or effort, or set them to null, to inherit the
underlying config layer. Current model IDs and effort values appear beside an
example. Other native fields go inside `native_settings`; model and effort stay
outside it. Existing unrepresented structured profile fields are preserved.

Validation previews each `<name>.config.toml` separately. Adding an entry creates
a managed profile; removing one withdraws it through the existing wrapper
ownership manifest on the next sync. The editor rejects conflicting edits and
protects a concurrently changed profile from removal. Saves retain the config
document revision check, including for sidecar-only changes that leave the root
TOML digest unchanged.


### Native model availability

Fleet model authoring is independent of a host installation. Host-specific Codex
rendering checks effective root/profile choices and latest-family mapping against
the reported installed CLI version. Desired version pins do not establish support.
Signed bootstrap remains available for recovery; launchpad and wrapper execution
check the actual native binary and retain unavailable selections without fallback.
See [Terra native availability](interface-cdx.md#gpt-61-terra-native-availability).

### Codex 0.169 scope update (2026-11-17)

Shared user defaults now cover the 0.169 schema, including 0.168 pane/search and
Guardian controls, 0.169 turn-collapse/sidebar controls and gateway device-auth
or credential-export configuration. Exact paths carry conditional 0.168/0.169
floors in root and profile sidecars; existing fields keep their earlier floors.
`tui.default_hosts` stays local because project/host selections are specific to
one native machine, rather than portable fleet defaults. The editor rejects it
with that scope explanation. Credential-export definitions are authored only;
validation never runs commands. Retired multi-agent/prefetch flags and two
removed auto-review prompt fields are rejected on new saves and removed from
known stored paths by migration 0132. Legacy multi-agent opt-outs transfer to
`agents.enabled=false` only when no explicit successor exists; no agent mode is
enabled by this migration.
Custom gateway OAuth also validates native endpoint, delivery-header,
authentication-conflict and model-catalog-origin constraints in root settings
and each self-contained profile sidecar. Invalid historical values stay editable
with a field-specific error; validation never runs credential commands or guesses
a missing gateway URL.
See [Codex 0.169 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01690).

### Codex 0.171 scope update (2026-11-20)

Shared user defaults now cover the 0.171 schema. Fields first appearing in 0.170
(`multi_environment_mcp`, OTel `headers_helper*`, Guardian synchronous
`nested_tool_names`) require an observed 0.170.0 host; everything new in 0.171
(`code_mode`, `responses`, `rollout_trace`, `tui.status_line_provider`,
marketplace `auto_update`, new keymap actions, feature switches, asynchronous
Guardian elastic sections and `transparent_tcp`) requires 0.171.0, in root
settings and profile sidecars. `features.rollout_budget` accepts `limit_budget`
as an alternative to `limit_tokens`; both together are rejected.
See [Codex 0.171 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01710).

### Codex 0.172 scope update (2026-11-28)

Shared user defaults now cover the 0.172 schema. Everything new in 0.172 requires
an observed 0.172.0 host, in root settings and profile sidecars, even when false
or empty: the feature switches `connector_tool_result_passthrough` and
`realtime_frames_local`, per-tool `approvals_reviewer` under `apps`, the
Guardian V3 `housekeeper`, `reviewer`, `max_instruction_tokens` and
`message_board_in_memory` fields, the agents keymap actions `next_group` and
`previous_group`, and `permissions.<profile>.credentials`. Two native load rules
are checked at save and render: each Guardian V3 instruction text must fit within
`max_instruction_tokens` (UTF-8 bytes after trimming, divided by 4 and rounded
up), even while Guardian V3 is disabled, and `credentials` must be an empty
table.
See [Codex 0.172 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01720).

### Codex 0.173 and 0.174 scope update (2026-12-04)

Shared user defaults now cover the 0.174 schema. `onFailure` on a hook handler
(0.173) requires an observed 0.173.0 host, because 0.172 loads the key, ignores
it and fails open. Everything new in 0.174 requires 0.174.0, in root settings
and profile sidecars, even when false or empty: six feature switches, the table
form of `send_message_to_user_async` (the boolean form keeps its floor), Guardian
V3 `shadow_enabled`, `shadow_board_limit_mib` and `housekeeper.batch_limit`,
`multi_agent_v2.expose_spawn_agent_service_tier` and
`mcp_servers.<name>.http_headers_helper_env_vars`. Three inputs are refused with
their reason instead of a gate: `features.daemon_updates` (Codex reads it only
from `requirements.toml`/MDM), `features.guardian_native_action_framing`
(removed in the release that introduced it) and `tui.default_cloud_environments`
(a host-local Cloud choice the TUI writes; Cloud chats are not supported under
`cdx`).
See [Codex 0.174 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01740).

### Codex 0.180 scope update (2026-12-25)

Shared user defaults now cover the 0.180.0 schema. Each new path needs an observed
host of its release (0.178.0, 0.179.0 or 0.180.0), in root settings and profile
sidecars, even when false. Three inputs stay out of shared defaults and are
refused with their reason: `features.chatgpt_account_switching = true` (it keeps
other logins' refresh tokens in the fleet-managed `auth.json`),
`features.rollout_image_blobs = true` (images leave the files session housekeeping
scans) and `tui.recap_2026_seen` (per-device state the TUI writes). Credential
file masking (`permissions.<profile>.credentials`) can be authored as a user
default; the managed policy in `requirements.toml` keeps precedence and remains
native-owned. Guardian elastic budgets follow the rule of each host's release
(exact sum below 0.176, at most 128000 from there, one shared table from 0.178). Exact key list and load rules:
[Codex 0.180.0 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01800).

### Codex 0.177 scope update (2026-12-13)

Shared user defaults now cover the 0.177.4 schema. Eleven new feature switches,
`features.multi_agent_v2.expose_spawn_agent_environment_ids`, the chat scroll
keymap actions `tui.keymap.chat.scroll_up` and `scroll_down` and
`mcp_oauth_credentials_store = "disabled"` need an observed 0.176.0 host;
`features.defer_current_time_tool`, the three vim-normal keymap actions
(`delete_char_backward`, `paste_before`, `substitute_line`) and the OTel exporter
kind `"gateway"` need 0.177.0. Details
and the exact key list: [Codex 0.177.4 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01774).

### Codex 0.175 scope update (2026-12-09)

Shared user defaults now cover the 0.175 schema. Everything new in 0.175
requires an observed 0.175.0 host, in root settings and profile sidecars, even
when false: the feature switches `pets`, `pets_creation` and
`mcp_refresh_reason_telemetry`, `tui.max_conversation_width` (20–65535; the TUI
only reads it) and `model_providers.<id>.usage_url`. One native load rule is
checked at save and render: `usage_url` must be HTTPS (or loopback HTTP) without
user information or a fragment, on a custom provider with its own
authentication (not `requires_openai_auth`, AWS, Bedrock or Google Cloud), and
on the gateway's origin when `gateway_oauth` sends Bearer credentials or exports
them.
Nothing was removed, so no new per-host omission.
See [current Codex maintenance](interface-cdx.md#native-configuration-maintenance-codex-01750).
