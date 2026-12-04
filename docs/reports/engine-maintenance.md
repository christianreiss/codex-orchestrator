# Engine maintenance — 2026-12-04

Run ID: `engine-maint-c087b4d4` (2026-12-04). Full four-engine maintenance run
(Codex, Claude Code, Grok Build, Kimi Code) plus a platform study of Claude Code on
macOS, FreeBSD and pfSense. Coordinator: Nelly (`claude-opus-5-5`, agent
`c087b4d4-66a2-4050-81fb-f24fe529c5ba`) on biest. Research and implementation used
separate subagents: one research and one implementation subagent per engine, three
platform research agents (macOS, FreeBSD, pfSense) and two platform implementation
agents. Every fix ran in its own branch and git worktree. The integration branch
`feedback-sweep-c087b4d4` also carries the feedback sweep of the same session. It
ships as cxx 0.9.234 together with the nebula boot card (`7cf57cea5`, main at the time
of the last merge). The coordinating agent reruns the full checks, merges, pushes and
deploys; this report records what the branch contains and what was verified.

## Baseline

- Integration worktree `/tmp/agents/c087b4d4-66a2-4050-81fb-f24fe529c5ba/integration`,
  branch `feedback-sweep-c087b4d4`, base `cfdd43eae` (main). Main `7cf57cea5` (nebula
  boot card) was merged in at `0e1ddac80`.
- Engines in the repository (`api/src/util/engine.ts`): codex, claude, grok, kimi.
- Research ran read-only against throwaway homes; no live login, refresh or
  inference was performed. Upstream sources were retrieved on 2026-12-04.

| Engine | Runner pin at base | Pin after this run | Upstream stable (2026-12-04) | Managed install on biest |
| --- | --- | --- | --- | --- |
| Codex | 0.172.0 | **0.174.0** (0.173.0 recorded as fallback in `runner/README.md`) | 0.174.0 (`rust-v0.174.0`, commit `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`, 2026-12-04T02:05Z, under a day old at audit time); alpha 0.176.0 | 0.174.0 |
| Claude Code | 2.1.332 | **2.1.336** | npm `latest` = `next` = 2.1.336 (2026-12-03); `stable` tag 2.1.332 | 2.1.336 |
| Grok Build | 1.0.92 | **1.0.100** | `latest` / `x.ai/cli/stable` 1.0.100 (2026-12-02); alpha 1.0.103 | none |
| Kimi Code | 2.8.1 | **2.9.0** | 2.9.0 (`/latest` since 2026-12-03T12:15Z); canary 2.9.1 | none |

Hosts that follow `latest` already resolve to the upstream column (Codex 0.174.0,
Claude 2.1.336, Grok 1.0.100, Kimi 2.9.0 on the next `ckx update`), so for Codex,
Claude and Kimi the runner and the wrapper config were behind what the fleet runs.
The server version locks (`client_version_lock_*`) and the production tier overrides
(`versions.model_tier_overrides`) were not readable in this run.

## Assignment

| Engine | Research | Implementation |
| --- | --- | --- |
| Codex | research (read-only) | Codex implementation subagent: CODEX-01..06 |
| Claude Code | research (read-only) | Claude implementation subagent: CLX-01..05, CLX-07 |
| Grok Build | research (read-only) | Grok implementation subagent: GROK-01..06 |
| Kimi Code | research (read-only) | Kimi implementation subagent: CKX-*-290 |
| macOS, FreeBSD, pfSense | three platform research agents (read-only) | two platform implementation agents (Keychain shim MAC-01..03; platform hardening for the rest) |

Shared hotspots (`native-config-support.ts`, `runner/Dockerfile`, `runner/README.md`,
`docs/auth-runner.md`, `docs/NATIVE_CONFIG_SCOPES.md`, `NativeSettingsEditor.svelte`,
`nativeargs/args.go`) were serialized by merge order. The merges conflicted only in
those files and were resolved by keeping both sides. The coordinator alone edited
`CHANGELOG.md` and this report.

## Issue ledger

Engine issues. "Skipped" and "documented" mean no code change.

| ID | Engine | Finding | Result | Commit(s) |
| --- | --- | --- | --- | --- |
| CODEX-01 | Codex | Runner pin 0.172.0 behind the fleet's 0.174.0; 0.174 `exec` no longer forces `approval_policy = never` | Fixed: pin 0.174.0 with musl digests (both hashed from real downloads), `-c approval_policy="never"` after `exec`, login fixtures re-recorded at 0.174.0 | `a90af9825` |
| CODEX-02 | Codex | 0.173/0.174 config paths could not be authored | Fixed: schema is upstream 0.174 plus the three definitions upstream dropped (`realtime.voice`, `tools.client_search_provider`, `features.hosted_search_policy`); per-host gates `needsCodex173` (`hooks.*.onFailure`) and `needsCodex174` (new features, Guardian V3 shadow/batch, `send_message_to_user_async` object form, `http_headers_helper_env_vars`, `tui.default_cloud_environments`); `features.daemon_updates` refused with a reason | `9be67f945` |
| CODEX-03 | Codex | Dead keys kept rendering to hosts that ignore them (breaks `--strict-config`) | Fixed per the 2026-11-29 `code_mode_host_grpc` precedent: keys stay authorable, per-host render omits `hosted_search_policy` and `client_search_provider` (>= 0.173.0) and `skill_search`, `command_sessions_world_state`, `realtime.voice` (>= 0.174.0); `omitCodexRemovedFeatures` became `omitCodexRemovedPaths`; no migration | `9da9627f4` |
| CODEX-04 | Codex | 0.174 `exec` runs with the fleet posture (`on-request`) and rejects every approval | Fixed: wrapper `--execute` (new `lifecycle.Options.ExecuteOneShot`) adds `-c approval_policy="never"` unless the caller chose a policy or the reviewer is `auto_review`. Native probes showed the reported MCP regression is narrower than reported (see Codex) | `4f01b0b6d` |
| CODEX-05 | Codex | `--cloud` / `--env` (Codex Cloud chats) pass the wrapper, then fail natively after lease and auth work | Fixed: refused before config, lease and auth work; option values and `--help` stay data; `--env` alone is not a key (collides with `mcp add --env`); help snapshot restamped | `f5a893d95` |
| CODEX-06 | Codex | Registry evidence comments stale (GPT-5.6 retirement "one account only") | Fixed: comments and `docs/model-registry.md` only, no catalog change | `6ee5528b3` |
| CLX-01 | Claude | Runner pin 2.1.332 (vendor `stable`) behind `latest` 2.1.336 | Fixed: pin 2.1.336, login fixtures re-recorded and renamed (byte-identical to 2.1.332 after the compact-link edit), refresh shape re-derived and unchanged | `099225407` |
| CLX-02 | Claude | `--launch-model-request`, `--instruction-dirs` missing from the root value table | Fixed: both required values, opaque | `3903980f6` |
| CLX-03 | Claude | `--routine`, `--desktop`, hidden `remote-control-only-plugins` and `self-hosted-agent-proxy` leave the managed lifecycle | Fixed: refused like `--bg`; `docs/USAGE.md` updated | `f7d9049b8`, `b51794430` |
| CLX-04 | Claude | `attributionProject` rejected as unknown; three managed keys unclassified | Fixed: `attributionProject` user-scope string with 2.1.305 gate (2.1.318 for `chan_` ids); `attributionProjectPolicy`, `disableWindowsBashCommandSplit`, `allowedAdminConsoleOrgUUIDs` managed-only; `disableLocalMcpServers` stays unknown | `36de0c854` |
| CLX-05 | Claude | `Interrupt` hook event (2.1.335) refused by the strict hooks schema | Fixed: accepted with a 2.1.335 gate (empty array included); command/http/mcp_tool handlers, prompt/agent refused | `cd1fbf979`, `009c8037d` |
| CLX-06 | Claude | Use `Interrupt` in the receiver, account gate and sibling-turn marker | **Skipped**: native dispatches the event without awaiting it, behind a GrowthBook flag, and skips it for shutdown/background aborts, so its order against the next turn's hooks cannot be proven from source; needs a live session. Payload and limits documented; wrapper fallbacks unchanged | docs in `cd1fbf979` |
| CLX-07 | Claude | Runner installs Claude Code by version only (open since 2026-11-28) | Fixed: `CLAUDE_CODE_SHA256_AMD64/ARM64` checked after `npm install -g`; build fails on mismatch or unsupported arch; test mutation-checked | `1645648ed` |
| GROK-01 | Grok | Runner pin 1.0.92 behind 1.0.100 | Fixed: pin and sha512 integrities for linux-x64/arm64 (installer run for both) | `0bbe1d85a` |
| GROK-02 | Grok | 1.0.93-1.0.97 user fields unknown | Fixed: `features.keybindings`, `telemetry.otel_headers_helper` (1.0.93), `features.cursor_hook_entries`, `hide_unanswerable_always_allow` (1.0.94) accepted with floors checked by each release's offline inspector; `login_dpop`, `unify_team_ask` and `ui.permission_mode = bypassPermissions` refused with reasons; registry stamp 1.0.100 | `24aa26752` |
| GROK-03 | Grok | `keybindings.toml` not in the private `GROK_HOME` | Fixed: copied as a read-only regular-file snapshot. Whether the managed TUI is on the "daemon route" the feature needs is unverified, so it may be accepted but inert | `387b47acd` |
| GROK-04 | Grok | Key-bound (DPoP) sign-in is remote-gated when unset and cannot be renewed centrally | Fixed: `GROK_LOGIN_DPOP=0` and `GROK_LOGIN_DPOP_UPGRADE=0` pinned for managed runs and the seed script; login upload and every canonical write refuse a `dpop`-named field; projections strip it; the owner refuses to refresh a key-bound canonical. The `=0` form follows the bundled 1.0.100 docs; no key-bound login was observed | `95fe83d36`, `71d265036` |
| GROK-05 | Grok | `grok mcp login` writes `mcp_credentials.json` into the discarded private home | Fixed: refused up front like `setup`; credential carrying deliberately not added | `9cf73df0f` |
| GROK-06 | Grok | `NATIVE_GROK_ORACLE` failed on 1.0.100 (`--system-prompt` split from `--system-prompt-override`, `plugin marketplace add --git-ref`, `list --format`) | Fixed: grammar and 86-path help corpus refreshed to 1.0.100 | `9b781864e` |
| CKX-WORKTREE-290 | Kimi | 2.9.0 `kimi -w` worktrees live under `$KIMI_CODE_HOME`, which is the reaped private home (data loss) | Fixed: `worktrees` linked into the base home; verified with the official binary (checkout and an uncommitted file survived removal of the private home) | `0613af9b9` |
| CKX-STOP-290 | Kimi | 2.9.0 calls Stop again on a continuation turn with `stop_hook_active: true` and discards the block, so the receiver burned the message's Stop ring and kept reporting "working" | Fixed: a Stop with `stop_hook_active == true` reports idle, exits 0 and leaves mail pending. The headless Stop regression of 2.9.0 is **documented, not fixed** (see Kimi) | `41ce230df` |
| CKX-MCP-290 | Kimi | 2.9.0 freezes the tool baseline 2 s after start; fleet MCP tools can be missing for the whole session | Fixed: the launch's private config gets `[mcp] startup_wait_ms = 5000` unless authored or `KIMI_MCP_STARTUP_WAIT_MS` is set | `9fb4059e1` |
| CKX-CONFIG-290 | Kimi | `[experimental.cli/desktop]`, `[mcp] startup_wait_ms`, `providers.<name>.display_name` rejected | Fixed: accepted; flat boolean `experimental.cli/desktop` refused; any experimental table needs 2.9.0 | `dc676e5f2` |
| CKX-ARGS-290 | Kimi | Hidden `-w/--worktree [name]` and `--worktree-base <ref>` not tabled; `kimi -w server` was refused as the service | Fixed: tabled at root scope, help snapshot restamped to 2.9.0; account-switch resume drops both options because 2.9.0 refuses `-w` with `-S` | `84e53ad40`, `c65b05df6` |
| CKX-RUNNER-290 | Kimi | Runner pin 2.8.1 | Fixed: 2.9.0, installer verifies against the CDN manifest | `0aef9d6fc` |
| CKX-SCOPES-290 | Kimi | Organization-managed policy scope (`/etc/kimi/code`) can silently disable fleet hooks and MCP | Fixed: `ckx doctor` reports an "Org policy" row and warns when a fleet hook event or `ckx`/`cxx-agent` is excluded; scope documented as native, OS-admin owned | `07a20d37f` |
| CKX-AUTH-290 | Kimi | `/workspace` business workspaces and revoked business membership | **Documented**: needs a refresh token the managed access-only projection does not hold; refresher classification of `REASON_BUSINESS_MEMBER_*` left unchanged, no provider payload captured | `7e59417ea` |
| CKX-AUDIT-290 | Kimi | Reviewed baseline moved to 2.9.0 | Fixed (docs, comments): baseline, print-mode hook sequence, two corrections | `b6f0cc316`, `9343d8502`, `65c760568` |
| CKX-MODEL-290 | Kimi | Model catalog and tiering | No change; open operator decisions carried forward | none |

Platform issues (Claude Code via `clx`). "Open" means no commit in this run; none is
verified on real hardware.

| ID | Platform | Finding | Result | Commit(s) |
| --- | --- | --- | --- | --- |
| MAC-01 | macOS | Claude Code stores its login in the login Keychain first and deletes `~/.claude/.credentials.json` on the first Keychain write, bypassing the clx canonical model | Fixed with a shim: every Claude process clx starts gets `~/.cxx/claude-keychain` first on `PATH`; its `security` stand-in refuses reads/writes of `Claude Code*-credentials*` and `Claude Code-write-check` items and execs `/usr/bin/security` for everything else. Follow-up pins `PATH` in the per-run `--settings` overlay, because a settings `env.PATH` would route past the shim (measured). `cxx emergency claude`, a raw `claude` and managed policy settings are not covered | `f28263a00`, `bde5eca32`, `e6eb1a84f` |
| MAC-02 | macOS | Enrolment failed and leaked a hashed Keychain item | Fixed with MAC-01 (`EnrollmentEnv`) | `f28263a00` |
| MAC-03 | macOS | Purge, logout and uninstall leave Keychain credentials | Fixed with MAC-01 (see the commit for the cleanup scope) | `f28263a00` |
| MAC-04 | macOS | LaunchAgent worker does not start after reboot without a GUI login | Open: LaunchDaemon / `@reboot` design needs a real host | none |
| MAC-05 | macOS | MDM plist silently overrides the channel-approval drop-in | Open | none |
| MAC-06 | macOS | Root-owned `cxx` gets no nightly schedule (`/etc/cron.d` does not exist) | Fixed: darwin keeps the schedule in the caller's crontab like FreeBSD | `87b1e0415` |
| MAC-07 | macOS | Installer: Rosetta shells pick the x64 build (needs AVX), CLT `python3` stub passes `command -v` | Fixed | `a6f98d3a6` |
| MAC-08 | macOS | CI never vets darwin | Fixed: `make darwin-check` in the wrappers workflow | `a47e2d242` |
| MAC-09 | macOS | Hosts need the fleet PKI root in the System keychain (VM `osx.eulie.de` fails TLS verification) | Open: no installer or docs change | none |
| FBSD-01 | FreeBSD | Installer route for an operator-provided Claude CLI | Open: operator decision between the `misc/claude-code` port and the Linuxulator | none |
| FBSD-02 | FreeBSD | Every clx cron tick ran npm and recorded `failed` | Fixed: `ErrClaudeExternallyManaged`; cron and `cxx update` record `skipped_external`; an operator-provided `claude` still launches. Covers PFS-03 | `0e0295372` |
| FBSD-03 | FreeBSD | Server version policy for Claude on FreeBSD | Open | none |
| FBSD-04 | FreeBSD, pfSense, macOS | `nativeBusy` used a `ps` format BSD `ps` misreads, so the housekeeping guard never saw a live session | Fixed: one `-o` per keyword plus `-ww`; output that does not parse fails the run instead of reading as idle | `5f7e22145` |
| FBSD-05..07 | FreeBSD | Background worker (05), skill fallback without managed MCP (06), `freebsd/arm64` publishing (07) | Open | none |
| FBSD-08 | FreeBSD | Linuxulator-managed mode | Deferred until a real-host trial | none |
| FBSD-09 | FreeBSD | csh/tcsh native-entry coverage | Open | none |
| PFS-01 | pfSense | Claude request got an unrelated preflight message | Fixed: the installer refuses Claude on pfSense and generic FreeBSD with the real reason before the token is claimed | `2e3d09849` |
| PFS-02 | pfSense | No server-side refusal of Claude for FreeBSD wrappers | Open | none |
| PFS-03 | pfSense | "No Claude build for this OS" was a plain error | Fixed by the FBSD-02 commit | `0e0295372` |
| PFS-04, PFS-05 | pfSense | Pilot gate pinned to 2.9.0 (2.9.1/2.9.2 published); crontab lost with "Use RAM Disks" | Open (Codex pilot context, needs a lab host) | none |
| PFS-06 | pfSense | Documentation drift (upstream issue states, Linuxulator) | Fixed: `docs/pfsense-codex-pilot.md` gains "Claude on pfSense: not available"; feasibility report corrected | `038615dbf` |
| PFS-07, PFS-08 | pfSense | `misc/claude-code` on a staged node24; Linuxulator on stock pfSense | Rejected / record only: reverse-engineered client, GPLv3 shim and curl User-Agent spoof, version lag below 2.1.332, no Linux ABI modules in the pfSense kernels | none |
| PFS-09, PFS-10 | pfSense | Prerequisites if Anthropic ships a FreeBSD build; Plus and arm64 not assessed | Tracking items, blocked upstream | none |

Merge commits into the integration branch: engines `b312a6eab` (Claude), `973c6d81e`
(Grok), `2acb84f99` (Kimi), `b1b825dc5` (Codex); main `0e1ddac80`; platforms
`bc6cee6c4` (hardening; conflict in `docs/interface-cdx.md`) and `1c314df5e`
(Keychain support). The engine merges conflicted in shared files
(`native-config-support.ts`, `NativeSettingsEditor.svelte`,
`docs/NATIVE_CONFIG_SCOPES.md`, `docs/auth-runner.md`, `runner/README.md`,
`runner/oauth_refresh.py`, `nativeargs/args.go` and similar); both sides were kept each
time.

## Per-engine results

### Codex

Sources (retrieved 2026-12-04):
- `rust-v0.174.0`: tag object `1aa9d8b4d3737552402b954ea6cd8a83e8307605`, commit
  `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`. `rust-v0.173.0`: commit
  `fcff6f6317b59220fa4a928b10c8f75cc706960d` (2026-12-02).
- `config.schema.json` SHA-256: 0.172 `52fb96b1…2bac`, 0.173 `707f6e03…ee7a`, 0.174
  `f12be375…8016`. Bundled `models.json` is identical in 0.172, 0.173 and 0.174
  (`d50b6749…3068`).
- 0.174.0 musl tarballs: amd64 `f724403204e9c42ce4d4f7d4a3de15b1d7aadb267cd0dd86e1f8d6e6da54aca1`,
  arm64 `0e9d1672dababe7ff0acdb78126d44faefaba7481805e7f1adad6f96e371275f`. Binary
  (amd64) `3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f`.
- Account catalog `~/.codex/models_cache.json` (read only): codex-cli 0.173.0, fetched
  2026-12-04T06:11Z.

Configuration: 0.173 adds `hooks.*.hooks[].onFailure` (an older host loads it and
fails open, so it is gated) and `features.daemon_updates` (no effect in user config,
refused). 0.173 removes `features.hosted_search_policy` and `tools.client_search_provider`;
0.174 removes `realtime.voice` and moves `skill_search` and
`command_sessions_world_state` to Removed. 0.174 adds six feature switches, Guardian V3
`shadow_*` and `housekeeper.batch_limit`, the object form of
`send_message_to_user_async`, `mcp_servers.*.http_headers_helper_env_vars` and
`tui.default_cloud_environments`. Removed keys keep validating because hosts on 0.172
and 0.173 still honour them; only the per-host render omits them. `tui.default_cloud_environments`
and the `/config` reasoning-summary choice are native write-backs that sync drops
(the same class as `[projects] trust_level`); documented, not implemented.

CLI: all option sets are unchanged except `--cloud` and `--env <ENV_ID>` on root,
`resume`, `fork` and `agents`, `--startup-oauth` on `app-server`, and a changed
`exec --remote` help text. `login` help and the device-code source are byte-identical.

Approval semantics (CODEX-04). Probed with the real 0.172.0 and 0.174.0 musl binaries
against a mock Responses server and a stub stdio MCP server, no credentials:
- 0.172 `exec` forced `approval_policy = never`; 0.174 uses the configured policy
  (fleet posture levels 0-3 = `on-request`) and rejects every approval request
  immediately, with a stderr WARNING.
- With `-c approval_policy="never"`, 0.174 behaves like 0.172 for escalations and for
  unannotated MCP tools. Read-only tools run everywhere.
- The reported "MCP regression" is therefore narrower than reported: unannotated MCP
  calls were already refused on 0.172; what changed is the policy, the messages, the
  warning and the policy saved with the thread.
- With `approvals_reviewer = auto_review`, both versions route to Guardian, and forcing
  `never` would skip it, so the override is not applied then.

Pending finding (not fixed, see Limits): the fleet MCP servers mark no tool read-only,
so headless `exec` at security levels 0-3 refuses them on 0.172 and 0.174 alike. The
comment in the broker (`agentportal/broker.go`) that its granular override makes MCP
approvals unattended is wrong: the override changes nothing for MCP on 0.174.

Models and effort: no add, remove or migration. The public models page now confirms
the GPT-5.6 Sol/Terra retirement (picker removal 2026-12-02, automatic switch from
2026-12-23), which removes last run's single-account caveat. GPT-6.1 Luna is still
absent from the bundled catalog, the account catalog and the public page and stays
`liveCatalogRequired`. The registry matches the catalogs in every effort and default.
**Tiering unchanged.**

### Claude Code

Sources (retrieved 2026-12-04): npm `@anthropic-ai/claude-code` 2.1.336
(2026-12-03), integrity
`sha512-Rx+r3Y1yiSDoJsmskktMZux6jWI6rSpCMfy1XF6090EgGFJAR/hREG7bA3nxgxjKiWhlxrLGZ1G7/SQgjrT+6Q==`;
`linux-x64` platform binary SHA-256
`5d3404165dbce2799e52375361a3704151c927cdb1c7d2b42ec7847aa21f26da` (identical to the
managed install on biest); `anthropics/claude-code` main
`310ef75bcc816862fb61543c309ac7a5ebdb15eb`; settings reference SHA-256
`3656b3e7…2354`. The binary digests are now pinned in the runner image build (CLX-07).

Configuration: `attributionProject` is newly documented (the binary has had it since
before 2.1.332); `allowedAdminConsoleOrgUUIDs` (2.1.336) and
`disableLocalMcpServers` are new internal keys; the second stays unknown, as do
`modelCatalogUrl`, `modelCatalogPublicKey` and `downloadsMirrorUrl`. Scope and enum
checks against the 254 documented keys found no drift. `Interrupt` is the new hook
event (2.1.335; not yet in `hooks.md`; fires only for the main conversation).

CLI: the new hidden root options and services are handled as in the ledger.
`--teleport`, `--remote-control` and `--rc` stay allowed (local, process-owned
sessions). 2.1.333 stream-json `keep_alive` lines are tolerated by
`runner/websearch.py`; the runner uses `--output-format json`.

Models and effort: the bundled native catalog differs between 2.1.332 and 2.1.336 by
one capability flag (`artifact_design_cards`); ids, default efforts, advisor ranks and
aliases are identical, and the registry matches. No deprecation since Opus 4.5
(2026-11-23); Sonnet 4.5 retired 2026-11-30 and already heals; Haiku 4.5 has no
notice. **Tiering unchanged.**

### Grok Build

Sources (retrieved 2026-12-04): npm `@xai-official/grok` 1.0.100 (2026-12-02); tarball
linux-x64 SHA-256 `9d2f27a4a5a4cfcd9f940ba9b126b29334b17738ae2391ffb2fab0eb832d2ce3`,
integrity
`sha512-ClTd5WhtpmPVEaLebxKGWZ+ChvEWYtrxerZcS0BoD2KYiZl2MWv6guseUMP4dd/KeJD8yuZZZc8hbjxrJp++bw==`;
decoded binary `0d124621fd4e6fa9267fb9983779c037d9df0a4b47b0acc23724c9cae5924cba`
(`grok 1.0.100 (a43f92cc35ed)`); bundled config reference 1.0.98 through 1.0.103
`6219d0a3ab4c1ba0090b12d015050309f49eae439c01ab556854271b81e5be51`. The help tree has
86 paths (84 in 1.0.92). `docs.x.ai` now redirects to `docs.grok.com`; links were moved.

Verification during research: the nine Grok settings suites passed with
`GROK_NATIVE_TEST_BIN` at 1.0.100 (355 passed) and the native-binary suites at 1.0.103
(153 passed). `TestGrokValueOptionHelpOracle` failed on 1.0.100 and 1.0.103
(GROK-06) and passes after the fix. Not adopted (alpha, 1.0.101-1.0.103) and
undocumented keys `login_dpop_upgrade` and `daemon_sandbox` stay unknown.

Models and effort: the model strings in 1.0.92, 1.0.100 and 1.0.103 are identical; no
authenticated subscription catalog was read, so the registry has no live counter-evidence
or confirmation. **Tiering unchanged.**

### Kimi Code

Sources (retrieved 2026-12-04): tag `@moonshot-ai/kimi-code@2.9.0`, commit
`914549ff404ade6c8ff5d55ad23c8d9c4fbf3e58`; CDN manifest 2.9.0 SHA-256
`934e7a7899e465d1bf908127b227768facd1722b7c8f6ff92cb840847d9ee2b6`, linux-x64
`1ff0f4d4f4b335de88739e0c5e83ea139f4da813cc76e784f7d764dad350b39f` (downloaded and
verified), linux-arm64 `756d39a48277665f0aa2ec09e424eab5147168624f6850ac839bfb298a4e3f70`.
All 34 `--help` bodies are byte-identical to 2.8.1; the changes are the hidden
worktree options, `[experimental]` per-client tables, `[mcp] startup_wait_ms`, the
organization-managed policy scope and the Stop/MCP/worktree behaviour above.

Exposure: hosts with `client_version_kimi=latest` and no lock resolve 2.9.0 on their
next `ckx update` or cron run, so CKX-WORKTREE-290, CKX-STOP-290 and CKX-MCP-290
affected unlocked hosts before the pin moved; they are fixed in the wrapper and server
that ship with this release.

**Headless Stop regression in 2.9.0 (documented, not fixed).** In `-p` mode 2.9.0
calls Stop and then exits before running the continuation turn. `TestKimiNativeHooksCanary`
with `CXX_KIMI_CANARY_BIN`: 2.9.0 passed 0/20, 2.8.1 passed 20/20 (same session, same
loopback provider). Six further `-p` runs with SessionStart, TurnStarted, Stop,
Interrupt and SessionEnd hooks: Stop ran in three (with `stop_hook_active` false),
SessionEnd in none, and no run executed a continuation turn. An interactive PTY run of
2.9.0 did deliver the blocking Stop as a continuation turn, and the next Stop carried
`stop_hook_active: true`, which CKX-STOP-290 handles. No cxx code is involved in the
`-p` behaviour; it is recorded in `docs/interface-ckx.md` as a 2.9.0 print-mode
limitation. Last run's canary on 2.8.1 was flaky (20/20 and 8/20), so the 20/20 is one
sample.

**Recommendation to the operator (decision pending):** set
`client_version_lock_kimi=2.8.1` until upstream fixes the headless Stop behaviour. A
lock contains the headless regression and the three exposure issues for unlocked
hosts; it also withholds the 2.9.0 fixes the fleet has no use for. The runner pin is
2.9.0 and is unaffected (it only probes `-p` output and uses `--agent-file`, which
emits the same event sequence on 2.8.1 and 2.9.0).

Models and effort: the six ids are unchanged, no deprecation. Open operator decisions,
unchanged: the fleet default effort is the inverse of the provider default for the K3.x
models and `kimi-for-coding`; `kimi-for-coding` context 262,144 in the fleet vs
1,048,576 upstream; managed OAuth catalog refresh replacing top-level model fields;
new: whether `dynamically_loaded_tools` belongs in the rendered capabilities.
**Tiering unchanged.**

## Platforms: Claude Code on macOS, FreeBSD and pfSense

Verdicts of the three research reports:
- **macOS: partly supported.** darwin builds, ships and runs. The one structural
  defect was the Keychain-first credential store (MAC-01..03), which the shim removes.
  The shim was not exercised against a real Claude binary on a Mac: the real-host list
  below is open.
- **FreeBSD: partly supported, Claude blocked upstream.** `cxx` is FreeBSD-ready, but
  Anthropic publishes no FreeBSD build and the npm package has been a launcher stub
  since 2.1.113. The only open routes are the third-party `misc/claude-code` port and
  the Linuxulator, both operator decisions (FBSD-01, FBSD-08). This run only made the
  failure clear and quiet (FBSD-02, PFS-01).
- **pfSense: blocked upstream, not recommended.** No FreeBSD build, and the pfSense CE
  kernel packages 2.8.1, 2.9.0 and 2.9.2 contain no `linux.ko`/`linux64.ko`, so the
  Linuxulator route is impossible on stock pfSense. Netgate's repositories carry no
  node, npm or bun. Upstream state checked with `gh` on 2026-12-04:
  `anthropics/claude-code#30640` closed COMPLETED 2026-04-10, `#51698` closed
  NOT_PLANNED 2026-06-30, `#81704` (FreeBSD native binary) and `#99331` (Linuxulator
  hang) open. Codex stays the only supported engine on the pfSense pilot.

Open items that need real hardware (from the platform reports):
- macOS: unlocked-Keychain migration with and without the shim; whether an SSH session
  of a GUI-logged-in user sees the unlocked Keychain; the shim against the real Bun
  binary (`security -i` stdin parsing, the write probe, `/login` in a shimmed session);
  hashed Keychain items on `osx.eulie.de`; MAC-04 LaunchDaemon and `@reboot`; arm64
  self-update and the Rosetta mapping; TCC (Full Disk Access for cron/launchd).
  `osx.eulie.de` runs cxx 0.9.174 and cannot update until MAC-09 (fleet PKI root in the
  System keychain) is resolved.
- FreeBSD: `misc/claude-code` under `clx` (launch, statusline, hooks, MCP receiver,
  `/login` round trip, account switch); the Linuxulator route on 14.4 outside a jail;
  `daemon(8)` worker restart; csh shims; the FBSD-04 fix on real BSD `ps`; arm64.
- pfSense: lab boot of `pfsense-ce`/`pfsense-plus` (archived on the NAS) for PFS-04
  (2.9.1/2.9.2 gate), PFS-05 (crontab with "Use RAM Disks") and the installer refusal
  on a real appliance.

## Runner pins (RUNNER-PINS)

**All four runner CLI pins changed**, one commit per engine: Codex 0.172.0 → 0.174.0
(`a90af9825`), Claude Code 2.1.332 → 2.1.336 (`099225407`, plus the digest check
`1645648ed`), Grok Build 1.0.92 → 1.0.100 (`0bbe1d85a`), Kimi Code 2.8.1 → 2.9.0
(`0aef9d6fc`).
- Codex login fixtures were re-recorded at exactly 0.174.0 (pre-auth, killed once the
  device code printed, no login completed; only the banner version differs from 0.172.0;
  the adapter is unchanged). 0.173.0 is recorded as the fallback pin with its digests.
- Claude login fixtures were re-recorded with the official 2.1.336 binary and are
  byte-identical to the 2.1.332 ones after the documented compact-link edit. The
  refresh request was re-derived from 2.1.336 and is unchanged;
  `CLAUDE_REFRESH_SHAPE_VERSION` moved with the pin. Web-search fixtures stay
  2.1.332 recordings.
- Grok and Kimi have no login fixtures (`UnavailableAdapter`).
- The runner image was not built in this run (see Not run). The version assertions in
  the Dockerfile and the installer checks (Grok: both arches, Kimi: CDN manifest) were
  exercised outside the image.

## Verification (integrated tree)

Interim run on the integration branch on 2026-12-04, before the last merges
(`bc6cee6c4`, `1c314df5e` and the CHANGELOG commit). The coordinating agent reruns
everything before landing; the final result belongs in the deploy notes.

| Check | Result |
| --- | --- |
| API `npx tsc --noEmit` and `npm run lint` | green |
| API `npx vitest run` | 10606 passed, 1 failed: `docs-env-var-truth` (GROK-04 documents `GROK_LOGIN_DPOP`/`GROK_LOGIN_DPOP_UPGRADE`); fixed in `71d265036` by adding both to the non-API allowlist |
| Go gofmt, `go vet` for linux, darwin and freebsd | green |
| Go `make test` and `make test-traced` | green |
| Runner `ruff check .` and `pytest` | clean / 373 passed (isolated venv, `PYTHONNOUSERSITE=1`) |
| Frontend `npm run check` | green |
| Targeted MySQL suites run by the implementers | `grok-owner` 19/19 (before the final placeholder/root-entry refinement), room chat 33, git-director and smart-queue |

Per-issue verification is in the commit bodies (native-binary probes, oracle runs with
`NATIVE_*_ORACLE`, mutation checks).

Not run: the runner image build (`podman build`) and in-image version probes for any
engine, the MySQL integration suites beyond the ones named above, the full Playwright
suite, any real-auth managed launch, any attended login, and the real-host items listed
under Platforms. The final full-suite rerun after the last merges is the coordinating
agent's.

## Limits and open points

- **Fleet MCP vs headless Codex `exec` (new, not fixed):** the fleet MCP servers mark no
  tool read-only. Headless `exec` at security levels 0-3 therefore refuses them on
  0.172 and 0.174 alike, and the broker's granular override does not change that. The
  comment in `wrappers/cxx/internal/agentportal/broker.go` about its unattended
  approval override is wrong. Fix options: annotate the fleet tools read-only where true,
  or decide the level policy for headless runs.
- **CDX-MCP-LAZY-172 / V1:** one real-auth managed launch on 0.174 plus a first `agent_*`
  call is still open, now combined with 0.173's `mcp_connection_sharing` default.
  Mitigation if it fails: render `features.mcp_connection_sharing = false` and/or
  `features.mcp_lazy_stdio_startup = false` for managed hosts.
- **Guardian V3 cap across root and profile files:** still unchecked across files.
- **Codex 0.174.0 age:** under a day old on 2026-12-04 and pinned in the runner; 0.173.0
  is the documented fallback. A 0.174.x point release is plausible. arm64 digest was
  hashed from a real download for the runner pin.
- **GPT-5.6 Sol/Terra:** hosts below the 0.166.0 floor lose them at 2026-12-23T20:00Z.
- **CLX-06 skipped:** `Interrupt` is not used by the receiver, account gate or
  sibling-turn marker. It needs a live session to measure the order against the next
  turn's hooks; the 10/15-minute staleness fallbacks stay.
- **Claude `CLAUDE_DEFAULT_MODEL`:** the fallback is `claude-sonnet-5`, while the native
  `sonnet` alias resolves to Sonnet 5.5. Operator question: is Sonnet 5 intended?
- **Claude cloud-flag guard (carried):** a subcommand-looking word can still end the
  root scan (the pre-existing `NativeSubcommandIndex` blind spot).
- **Claude skills over MCP (carried):** keep the `io.modelcontextprotocol/skills`
  extension off if the fleet MCP protocol is ever upgraded.
- **Kimi:** the headless Stop regression above; `client_version_lock_kimi=2.8.1` is the
  recommendation, the decision is the operator's. Business-workspace membership
  revocation is classified by the refresher as uncertain unless the body says
  `invalid_grant`/`invalid_client`; no provider payload has been captured. Fleet MCP
  readiness time on a cold managed start was not measured; 5 s is chosen with headroom.
- **Grok:** GROK-03's `keybindings` may be inert if the managed TUI is not on the daemon
  route; the DPoP `=0` opt-out follows the bundled docs and no key-bound login was
  observed; alpha features of 1.0.101-1.0.103 are not adopted.
- **macOS shim limits:** `cxx emergency claude`, a raw `claude` and managed policy
  settings (which outrank the overlay `PATH`) are not covered. MAC-04, MAC-05 and MAC-09
  are open.
- **FreeBSD and pfSense:** see the ledger; every open item needs the operator's route
  decision or a real host.
- **Operator tier overrides, version locks and authenticated account catalogs** were not
  read for any engine (production database or live auth).
- **Quota-stop workstream:** Codex 0.172 to 0.174 spend-limit and usage-limit texts are
  unchanged.

## Delivery and cleanup

- Integration branch `feedback-sweep-c087b4d4`, base `cfdd43eae`, merged with main
  `7cf57cea5` (nebula boot card). Ships as cxx 0.9.234 (`wrappers/Makefile`
  `VERSION ?= 0.9.234`, shared with the feedback sweep and the boot card). Not pushed
  and not deployed by this report; that is the coordinating agent's step.
- **Production Go changed:** yes (Codex `--execute` and `--cloud`, Claude refusals and
  macOS shim, Grok runtime and refusals, Kimi runtime, receiver and doctor, cron,
  housekeeping and installer paths). The wrapper `VERSION` is therefore part of the
  release.
- **Runner pins changed:** yes, all four engines (see Runner pins). Deploy rebuilds the
  runner image; nothing was built in this run.
- **Migrations:** none from engine maintenance.
- **Tiering unchanged** for all four engines.
- Likely conflict hotspots with parallel workstreams: `native-config-support.ts`,
  `codex-native-settings.ts`, `client-config.ts`, `model-registry/data.ts` and its
  generated outputs, `docs/interface-{cdx,clx,cgx,ckx}.md`,
  `docs/NATIVE_CONFIG_SCOPES.md`, `CHANGELOG.md`, `runner/Dockerfile`,
  `runner/README.md`, `docs/auth-runner.md`, `nativeargs/args.go`, and `public/admin`
  (rebuild after any multi-stream merge).
- Cleanup of the run's worktrees, branches and scratch data is recorded in the
  coordinating agent's session ledger, not in this repository.
