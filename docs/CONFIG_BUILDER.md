# Config Builder

Server-owned `config.toml` with per-host baking, delivered by `cdx`. This doc is for admins/operators wiring Codex defaults across hosts.

## Surfaces

- Console: the direct `/admin/engines` workspace owns the supported Codex
  model, reasoning-effort, version, and quota controls. There is no
  generic Settings, Config, or Profiles tab in the SPA; keeping those broad
  controls out of the task-oriented console prevents a second editable owner
  for model defaults.
- API: `/admin/config` (GET metadata + `content` + `settings`),
  `/admin/config/render` (preview without saving), `/admin/config/store`
  (persist normalized `settings`), and the `config` block of `/sync/bootstrap`
  (host-facing baked download) retain the full advanced `config.toml` contract for managed
  automation and integrations.

## Flow

1. A trusted admin integration reads the advanced document from
   `/admin/config`, previews a structured `settings` payload through
   `/admin/config/render`, and stores it through `/admin/config/store`.
2. Server normalizes and renders TOML, stores both the rendered file and the normalized `settings`, and returns `sha256` + size.
3. Hosts receive it as the `config` block of `POST /sync/bootstrap`. The server:
   - Applies any per-host `model_override` + `reasoning_effort_override` to the effective settings.
   - Injects managed HTTP MCP auth for the host: the host API key on secure hosts, or a short-lived MCP bearer on insecure hosts (when orchestrator MCP is enabled).
   - When that managed Codex MCP entry is successfully injected, appends a `[[skills.config]]` entry with `name = "skill-creator"` and `enabled = false` so the built-in local creator cannot bypass authoritative fleet Skill discovery. MCP-disabled or unavailable renders do not suppress it.
   - Appends a trusted projects stanza when `username`/`home` identify a valid home path.
   - Returns baked `sha256` plus `base_sha256` (the stored template hash). When hashes match, `status:unchanged` omits the body.
   - Returns `status:missing` when no config is stored; clients should delete the effective `CODEX_HOME/config.toml` (default `~/.codex/config.toml`).
4. `cdx` writes the baked file to effective `CODEX_HOME/config.toml` during the pre-run sync phase and deletes it when `status:missing`. If an active-run lock skips sync (without `--allow-concurrent-sync`), that invocation does not refresh config.

Default notice mappings:
- Builder defaults include `notice.model_migrations` entries for retired models (`gpt-5.1-codex-max`, `gpt-5.1-codex-mini`, `gpt-5.2-codex`, `gpt-5.2`, `gpt-5.3-codex`, `gpt-5.4`, `gpt-5.4-mini`) to `gpt-6-astra` so Codex upgrade prompts can be auto-resolved from fleet-managed config. This is the intended state, not necessarily the stored one — `notice.model_migrations` is operator-entered template data, not code-derived, so it drifts silently when the default model changes and nobody revisits it. **Found drifted 2026-08-08**: the live template mapped 3 of the then-retired IDs to `gpt-5.4` instead of the then-current default, was missing `gpt-5.2` and `gpt-5.3-codex`, and additionally carried a wrong `gpt-5.3-codex-spark` → `gpt-5.4` entry. Fix stored template drift with a one-off admin-API write; there is no code-level template default to repair. **Still drifted 2026-09-06**: the live `~/.codex/config.toml` on a managed host continues to map `gpt-5.2-codex` / `gpt-5.1-codex-max` / `gpt-5.1-codex-mini` / `gpt-5.3-codex-spark` to `gpt-5.4`, which is itself a retired id now — and `gpt-5.3-codex-spark` is a currently supported model that must not be migrated away at all. `gpt-5.4-mini` joined the retired set on 2026-08-31 and should map to `gpt-5.6-luna` (its catalog-named replacement), not to Astra.
- New top-level config drafts default to `gpt-6-astra` with its native `medium` reasoning effort.

## Managed MCP entry

- Native HTTP MCP transport; no node bridge.
- Controlled by `orchestrator_mcp_enabled` in the builder (enabled by default).
- For each host, the server injects a managed entry ahead of any supplied MCP
  servers and filters out reserved orchestrator aliases (`codex-memory`,
  `codex-orchestrator`, `cdx`; Claude renders additionally reserve `clx`) from
  the persisted list. The managed `browseros` entry (Codex hosts with the
  BrowserOS toggle) and the `cxx-agent` stdio entry (Agent Messaging switch on)
  are injected and reserved the same way.
- A usable managed Codex entry also owns the `skill-creator` disable rule described above. It is host-baked policy, not part of the stored operator template, and does not apply to Claude.
- Keys are injected at bake time only; the server never stores host API keys inside the template. The exact TOML shape is derived from the internal settings and may change; treat it as implementation-defined rather than a user-editable block.

## Feature switches

The config builder exposes current Codex feature flags under **Security & Features**. These map to `[features]` in rendered `config.toml`:

- `fast_mode` — prefer lower-latency fast mode (enabled by default).
- `unified_exec` — use the unified PTY-backed exec tool.
- `apps` — enable connected ChatGPT Apps, including `$` App invocations after `/apps` install + restart. **Disabled by default** — both upstream Codex's own default and the fleet template agree on `false`; this entry previously (incorrectly) said "enabled by default", corrected 2026-08-08.
- `memories` — enable native Codex Memories (`[features].memories = true`) so eligible threads can contribute local memory and later sessions can read it (enabled by default; hosts need Codex `0.125.0+`).
- `guardian_approval` — dispatch `on-request` approval prompts such as sandbox escapes or blocked network access to a carefully-prompted security reviewer subagent instead of blocking on direct user input (disabled by default).
- `prevent_idle_sleep` — keep the computer awake while Codex is running a thread (disabled by default; still `experimental` stage upstream as of codex-cli 0.147.0).
- `multi_agent` — allow Codex to spawn multiple agents in parallel (enabled by default).
- `code_mode_host` — spawns a companion `codex-code-mode-host` process to back Code Mode execution. Upstream ships this **stable and enabled by default**. **Do not disable this in the template as a fix** — verified 2026-08-08 that disabling it does not even suppress the warning (`claude`/`codex` still prints "Code Mode is unavailable because code-mode host is disabled"; only an absent/true key with the binary actually present produces clean output). The real gap is that the fleet's own wrapper distribution has never published the companion binary to any host's `/usr/local/bin` (confirmed absent from the wrapper store, 2026-08-08) — but it is a real, version-pinned artifact OpenAI publishes on every `openai/codex` GitHub release (e.g. `codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz` on tag `rust-v0.147.0`, matching `codex-cli` 0.147.0 exactly; the CLI and host binary share a versioned handshake, so they must be pinned together). Manually installed and proven clean (real `cdx --execute` round trip, zero warning) on 2 hosts on 2026-08-08. Fleet-wide fix is to teach the wrapper's install/update path to fetch and place this binary alongside `codex` itself, the same way it already tracks the `codex` version — not yet built.
- Additional current feature flags may be supplied in the API `features` object.
  Root and profile input is validated before normalization against the native
  schema: unknown names, invalid types and invalid nested feature options fail
  preview/store with HTTP 422 and a field path, including without `native_settings`.
- New values must be native booleans or supported structured feature objects.
  A known feature set to null withdraws its structured override, preserving any
  native fallback; an empty/null features object withdraws all structured feature
  overrides. Unknown names remain invalid even with null. Nested nulls and null
  values inside native feature objects are invalid because TOML has no null.
- Historical stored values retain boolean-ish read normalization (`true`/`1`/`"yes"`/`"on"` and their negatives). Unrecognized stored values may normalize to null, but new author input is never coerced this way. The final legacy feature render is schema-validated too.

Legacy compatibility:
- Dropped feature keys: `apply_patch_freeform`, `apply_patch_preserve_line_endings`, `apps_mcp_path_override`, `code_mode_buffered_exec`, `code_mode_tool_description_first`, `codex_git_commit`, `collaboration_modes`, `elevated_windows_sandbox`, `enable_fanout`, `experimental_windows_sandbox`, `external_migration`, `guardian_ext`, `image_detail_original`, `item_ids`, `js_repl`, `js_repl_tools_only`, `local_thread_store_shared_compression`, `multi_agent`, `multi_agent_mode`, `personality`, `plugin_hooks`, `plugin_discovery_prefetch`, `realtime_conversation`, `stable_environment_tools`, `worktrees`, `remote_compaction_v2`, `remote_control`, `remote_models`, `request_rule`, `resize_all_images`, `responses_websockets`, `responses_websockets_v2`, `search_tool`, `send_async_message`, `shell_zsh_fork`, `skill_env_var_dependency_prompt`, `sqlite`, `steer`, `terminal_resize_reflow`, `tool_search`, `tool_search_always_defer_mcp_tools`, `transcript_v2`, `tui_app_server`, `unavailable_dummy_tools`, `undo`, `unified_exec_zsh_fork`, `use_legacy_landlock`, `use_linux_sandbox_bwrap`, `web_search_cached`, `web_search_request`, `workspace_owner_usage_nudge`, `enable_experimental_windows_sandbox`, `request_permissions`, `voice_transcription`, `web_search`, `codex_hooks`, `guardian_native_action_framing`.
- Historical structured settings drop these retired keys. A saved `multi_agent=false` first becomes `native_settings.agents.enabled=false` when no explicit successor exists, preserving structured/native precedence without enabling `multi_agent_v2`. New structured input rejects removed/inert controls; only the boolean web-search aliases and `codex_hooks` retain value-preserving migration to current controls. An explicit canonical setting wins.
- Codex 0.166 new structured/native root and profile input rejects `features.code_mode_tool_description_first` (removed) and `features.guardianv2.async_classifier_mode` (deprecated and ignored), including explicit false. Omit both; asynchronous Guardian classification always uses conversations. Stored normalization and migration 0121 remove only these exact paths, preserving Guardian siblings, literal map names, profile order and historical TOML/hash snapshots.
- `features.guardian_native_action_framing` appears in the Codex 0.174.0 schema, but its feature stage is already removed ("native MAv2 reviews frame the pending call automatically"), so no release ever honoured it; input is rejected with that reason. `features.daemon_updates` (0.173+) is not a dropped key but is rejected in every scope: Codex discards it from user `config.toml` and reads it only from admin-managed `requirements.toml` or MDM (2026-12-04).
- `features.code_mode_host_grpc` is not a dropped key: Codex 0.172 removed it, but 0.163–0.171 honour it. It is accepted and stored, and the per-host render omits it only for hosts observed on 0.172.0 or newer (2026-11-29).
- The same per-host omission covers `features.hosted_search_policy` and `tools.client_search_provider` (removed in Codex 0.173.0) and `features.skill_search`, `features.command_sessions_world_state` and `realtime.voice` (removed in 0.174.0): accepted, stored and rendered for older hosts, omitted for hosts observed on the removing release or newer (2026-12-04). 0.176.0 honours `features.command_sessions_world_state` again, so it is omitted for 0.174 and 0.175 only. `features.guardianv2.async_elastic_sections` (ignored from 0.178.0), `features.defer_environment_context` (0.179.0), `features.analytics_plan_history` and `features.incremental_tools_legacy_gcp` (0.180.0) follow the same rule (2026-12-25).
- The list was rechecked against Codex 0.169.0 (`codex features list`) on 2026-11-17, and includes both removed and deprecated switches. Migration 0071 removes `shell_zsh_fork` and migration 0109 removes `realtime_conversation`, `stable_environment_tools` and `worktrees` from saved root/profile documents; new input rejects them. Structured feature tables remain intact. Strict `native_settings` authoring requires canonical keys.

## Security toggles

The builder still accepts a `[security]` block, but be aware of what it does — which, today, is nothing. As of the fix below, it is also no longer rendered into `config.toml` at all.

- `dangerously_bypass_approvals_and_sandbox` — **inert, and no longer rendered.** No Go code parses
  a `[security]` block; the sentence that used to appear here ("`cdx` adds
  `--dangerously-bypass-approvals-and-sandbox`") described the retired *bash* `cdx`, which had its
  own TOML parser. The current wrapper reads `engine_options.dangerously_bypass_approvals_and_sandbox`
  from the **signed** config (`wrappers/cxx/internal/codex/lane.go`), and `wrapper-config.ts`'s
  `engineOptions()` never emits that key. codex-cli 0.156.1 now also reports the whole `[security]`
  table as unrecognized (confirmed live, 2026-09-23), so `client-config.ts`'s `renderToml` stopped
  writing it — the field is still accepted/normalized for ingest back-compat, just never rendered.
- Do **not** "fix" this by baking `engine_options`. That would arm the bypass on every host whose
  `[security]` key is already `true`, over a revoke channel that is not the launch path: the signed
  config has a 30-day TTL and is refreshed by wrapper maintenance (on each wrapper run, or by the nightly
  `cxx cron` on auto-update hosts only, from cxx 0.9.82), while a launch refetches it only once it has already expired.
- The working equivalent is the pair `approval_policy = "never"` + `sandbox_mode =
  "danger-full-access"`, both of which are real Codex keys on the fast path and revoke within one
  launch.

## Security posture overlay

Fleet security levels are applied as a **per-host bake-time overlay**, layered over the stored
template immediately after the model/effort host overrides and before normalization. Nothing is
written back into the stored document, so the operator template remains the single editable owner.

For the keys posture claims — `approval_policy`, `sandbox_mode`,
`sandbox_workspace_write.network_access`, `web_search`, `features.guardian_approval`, and Claude's
`permissions.defaultMode` — the posture value **wins over** the same key in the template, exactly
as a host model override already does. `sandbox_workspace_write` is merged rather than replaced, so
operator `writable_roots` and exclusions survive. Native permission-profile selectors and approval reviewers are also reconciled with the host posture; see Current native Codex settings below.

One posture value is not served verbatim. **A host whose agent user is root is never sent
`permissions.defaultMode: bypassPermissions`**, because Claude Code refuses to start in that mode
under root or sudo and has no supported override for it. Serving the operator's selection there
would yield an agent that cannot launch rather than a permissive one, and the failure is silent on
the relay path — a peer dies before reporting and its delivery goes terminally `ambiguous`. The
bake substitutes `auto`, upstream's own recommended replacement for a bypass, and reports the
substitution so `clx doctor` and the posture console can name it. Every other posture value, and
every non-root host, is unaffected. The posture mapping itself is unchanged: `securityLevelEnforcement`
still reports that the vector asks for `bypassPermissions`, because this is a delivery constraint
and not a change to what the operator selected.

`sandbox_mode` accepts `read-only`, `workspace-write`, or `danger-full-access`. It is validated on
write only; values already stored normalize with a warning rather than throwing, so one bad row
cannot take the fleet down.

## Approval policy values

`approval_policy` is rendered at the root of `config.toml`.

- Accepted values: `on-request`, `never`.
- `untrusted` was removed upstream (codex-cli 0.158.0 refuses to load a config containing it), so a stored `untrusted` is healed to `on-request`.
- Legacy `on-failure` and `untrusted` values migrate to `on-request`; neither is emitted. Native configuration also supports schema-validated granular approval objects.
- Any other value normalizes to `null` and the `approval_policy` line is omitted from the rendered config, leaving the host on its own default.

## Web search toggle

`web_search` is a string enum and is rendered at the root of `config.toml` (not under `[features]`).

- Accepted values: `disabled`, `cached`, `indexed`, `live`.
- This is Codex's own enum, verified against codex-cli 0.146.0. A **boolean makes
  Codex reject the entire `config.toml`** (`invalid type: unit variant, expected
  string only in web_search`), not just this key — so the builder must never emit one.
- Legacy boolean-ish inputs are migrated rather than dropped, because stored
  documents still hold them: `true`/`1`/`"yes"`/`"on"` become `live`, and
  `false`/`0`/`"no"`/`"off"` become `disabled`.
- Anything else, including an absent key, normalizes to `null`, and the root `web_search` line is then omitted from the rendered config.
- Legacy true `features.web_search_request` becomes `live`; otherwise true `features.web_search_cached` becomes `cached`, then true `features.web_search` becomes `live`. False aliases without an enabled alias become `disabled`. The migration applies at root and profile scope; an explicit setting in that scope wins.

## OTEL wiring

The builder can also emit an `[otel]` block. The wrapper (`cdx`) reads this and exports `OTEL_*` environment variables when launching the Codex CLI, so your existing collector can ingest traces without per-host shell glue.

Example:
```toml
[otel]
environment = "prod"
exporter = { "otlp-http" = { endpoint = "https://otel.example.com", protocol = "http/protobuf", headers = { "x-otlp-api-key" = "${OTLP_TOKEN}" } } } # or otlp-grpc
log_user_prompt = false
```

Recognized OTEL input keys are `environment`, `exporter`, `endpoint`, `protocol`, `headers`, and `log_user_prompt`. Unknown keys are ignored.

## Failure modes / edge cases

- API key + IP binding enforced (same as `/auth`); roaming hosts need `allow_roaming_ips` toggled if their IP changes.
- Hash short-circuit: if the client sends `sha256` matching the baked file, response is `status:unchanged` with no `content`.
- Missing config: `status:missing` → client must delete local file to avoid stale defaults.
- Origin: `/admin/config*` is behind admin authentication (and deployment
  the admin session); host fetches use host API key auth and the same host/IP
  policy checks used by `/auth`.

## Quick commands

- Preview without saving:
  ```bash
  curl -s "$BASE/admin/config/render" \
    -H "Content-Type: application/json" \
    -d '{"settings":{"model":"gpt-6-astra","model_reasoning_effort":"medium","approval_policy":"on-request"}}' | jq .
  ```
- Fetch baked config for a host:
  ```bash
  curl -s "$BASE/sync/bootstrap" \
    -H "Authorization: Bearer $HOST_API_KEY" \
    -H "Content-Type: application/json" \
    -d '{"engine":"codex","include_auth":false}' | jq .config
  ```

## Model provider controls

The builder can also set:

- `model_provider` — top-level `config.toml` key that maps to `codex --config model_provider=...` (e.g. `openai` or `oss`). Leave blank to inherit client defaults.
- `local_provider` — used alongside `model_provider=oss` to select the local provider (e.g. `lmstudio` or `ollama`). Stored/accepted under this name for API back-compat, but upstream renamed the `config.toml` key to `oss_provider`; codex-cli 0.156.1 reports a literal `local_provider = "…"` as unrecognized (confirmed live, 2026-09-23). `client-config.ts`'s renderer writes it out as `oss_provider` — see `renderToml`'s `RENAMED_SCALAR_RENDER_KEYS`.
- `model_provider = "gcp"` selects the built-in Vertex provider and requires Codex 0.165.0 on the host. Provider definitions live in `native_settings.model_providers`; built-in IDs follow the native loader rules (reserved `openai`/`ollama`/`lmstudio`, limited Bedrock/GCP overrides, `aws` only on Bedrock) — see [Codex 0.165 maintenance](interface-cdx.md#native-configuration-maintenance-codex-01650).

## When to update

- Whenever you change models/providers, approval policy, sandbox defaults, notices, MCP servers, OTEL, or custom blocks.
- After rotating host API keys if you rely on the managed MCP entry (baked hash will change automatically).

## Communication style

`personality` is retained only as an old stored field. Codex 0.162.1 marks it deprecated and it is not emitted at the root or in profile sidecars.

- Accepted values: `friendly`, `pragmatic`, `none`.
- These values remain readable for compatibility, but no longer control writing style. Use `native_settings.developer_instructions` for active guidance.
- Both root `personality` and `features.personality` are rejected in native authoring.

## Current native Codex settings

The API accepts `settings.native_settings` as a native JSON configuration object. It is
validated against the vendored official Codex 0.165.0 schema (retrieved 2026-10-28),
then rendered as TOML with nested tables and arrays intact. Unknown schema fields,
invalid types and removed/deprecated keys return a validation error. This includes
agents, hooks, apps, service tiers, permission profiles, TUI, history, providers,
MCP transport/tool settings and structured feature options. Experimental features
remain opt-in, including async compaction: Codex 0.163.0 still marks
`async_compaction` under development and off by default, so absent settings render
no key for any client version. Engines → Codex offers an immediately saved switch.
Explicit true/false and tuning objects retain their semantics; deleting the whole
option restores the native default (off). Profiles inherit the root value unless
they contain an explicit override.

Explicit structured settings win over native values; empty/null defaults do not
erase native values. Native values stay in the native object
when stored; editing or deleting them never competes with an older structured
copy. `model` and `model_reasoning_effort` belong to the existing structured
model controls and are rejected inside native settings with an actionable error. Host model overrides, resolved security posture and managed
MCP take precedence at serve time. A posture clears native `default_permissions`
so a permission-profile selector cannot supersede the host sandbox, and selects
the appropriate approval reviewer.

Profiles can carry their own `native_settings`, rendered into current native
`<name>.config.toml` sidecars. Legacy `profile`/`profiles` TOML keys are rejected
inside native settings. Root `personality` is deprecated in 0.162.1 and is no
longer emitted; use developer instructions for writing-style guidance.

Legacy web-search feature switches migrate to the root or profile `web_search`
mode, with an explicit setting in that scope winning. Enabled request selects
`live`, then enabled cached search selects `cached`, then enabled web search
selects `live`; false aliases
without an enabled alias select `disabled`. `features.codex_hooks` migrates to `features.hooks`.
Native authoring uses canonical keys and rejects these deprecated aliases.

## Configuration scope and client compatibility

See [native configuration scopes](NATIVE_CONFIG_SCOPES.md) for the exact central
authoring boundary, native version requirements and the Codex profile editor.
