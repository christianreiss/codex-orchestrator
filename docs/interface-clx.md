# `clx` Wrapper Interface

`cxx doctor` checks the local PATH commands without loading
signed config, contacting the API or starting background services. Its report
states that scope and points to the installed `cdx`/`clx`/`cgx`/`ckx doctor`
(all four when none is on PATH) for API reachability, TLS trust and sync, which
the engine-neutral check does not cover. Use
`cxx doctor --fix` to repair recognized legacy transition scripts when a stale
`cdx`, `clx`, `cgx` or `ckx` fails with HTTP 401 despite a current `cxx`.
Both historical `INSTALL_MODE=shim` and `INSTALL_CONTEXT=transition` formats
are recognized. Update, cron and startup alias reconciliation publish `cxx`
before migrating scripts, including when the binary is already current.
Repair replaces a recognized script only when its sibling `cxx` targets the
running installation; custom launchers and other installations are preserved.
The full engine doctor includes a Launchers row and suggests the local repair.
Run `cxx codex|claude|grok|kimi doctor` for full engine diagnostics.

The host installer preflight recognises TrueNAS SCALE / Community Edition (Linux with a `/data/manifest.json` carrying a `version` key) and verifies by an actual write-and-execute test that `BIN_DIR` and `~/.cxx` are writable and not on a read-only or `noexec` mount (`/usr` is read-only and `/home` is `noexec` there), failing early with the fix; it warns that cron and linger state does not survive a TrueNAS upgrade, and it reports TrueNAS CORE (FreeBSD) as unsupported. This is a pilot that has not been run on real TrueNAS hardware; see [TrueNAS SCALE](truenas-scale.md).

**Claude on FreeBSD and pfSense: not available.** Anthropic publishes no FreeBSD build of Claude Code: the npm package and the native release manifest list only darwin, linux, linux-musl and win32. The host installer preflight refuses a direct or peer Claude assignment on pfSense ("Claude Code is not available on pfSense": pfSense also ships no Linux emulation, so run `clx` on a Linux host or VM and manage the firewall over SSH) and on any other FreeBSD, before the launcher claims the single-use token. cxx therefore installs and updates no Claude CLI on a platform without an upstream package. The cron tick records `skipped_external` ("Claude update skipped (no Claude Code build for this platform …)") instead of failing every night. `cxx update` shows "skipped: no Claude Code build for this platform". A launch that finds no CLI names this instead of `clx cron run`. A `claude` the operator provides on PATH, or `CLX_CLAUDE_BIN`, still launches as it is, and cxx never replaces it.

Host bootstrap and shared installers check additional disk
space and inodes on every write filesystem, try safe existing engine-store
cleanup on shortage, then recheck. Large writes share a per-user installer lock;
existing CLI launches remain available. Capacity failure preserves an unpublished
update's previous selected CLI and reports the path and required/available space.
See [budgets, cleanup boundaries and concurrency](OVERVIEW.md#host-installation-space-checks).

Alias reconciliation replaces a recognized legacy transition
shim for the selected engine with a link to the current artifact when the sibling
`cxx` already resolves to that artifact. This removes embedded installation-time
keys that otherwise cause HTTP 401 after host key rotation. Custom launchers and
other installations are preserved. A host already blocked in the old shim needs
a one-time repair through its working `cxx` entrypoint.

Linux `clx workload run --memory 8GiB [--wait 5m] -- command` shares the same
cooperative per-user memory pool as `cxx`, `cdx` and `cgx`. `workload status|hold|resume`
and explicit uncertain-reservation release operate locally without native startup.
See [job memory admission](workload-admission.md) for scope, reserve, cgroup and child-lifetime rules.

Native startup/exit separates unique managed sessions from
transport leases and shows an engine by connection-type matrix. Pending launch
admission recovers before required state attachment, retaining the original
identity and safe rejection diagnostics. See [statistics and admission](communicator.md#native-session-statistics).

Shared communicator sync deadlines follow the same content-owner
election as execution, preventing idle scans triggered by private Grok auth
states. Per-engine auth and watch recovery remain independent. See
[idle sync scheduling](communicator.md#idle-sync-scheduling).

Shared HTTP calls refuse cross-origin authenticated redirects
and oversized JSON documents. Update downloads send host keys only to the exact
orchestrator origin and reject HTTPS downgrades. A broken explicit engine config
makes host-wide `cxx sync` fail while the other installed engines still run.
See the [shared HTTP contract](wrapper-v2-architecture.md#shared-http-trust-and-replay-cxx-09138).

Normal native-session startup and exit show Communicator owner
origin/PID and current client counts, using bounded local-only observations. See
[session statistics](communicator.md#native-session-statistics) for count,
unknown, owner-replacement and silent-output semantics shared with cdx/cgx.

## Sender-selected delivery timing

Informational messaging accepts `delivery_timing: immediate | after_turn` (default
`after_turn`). Deferred Claude delivery requires observed native root idle proof;
an immediate channel insertion requires active proof and never cancels work.
The broker orders synchronous lifecycle-hook updates against the final channel
write using exact native identity, binding, epoch and sequence. Unknown callback
outcomes, including their actual timing, remain unknown and are never replayed.
See [the shared timing contract](agent-messaging-timing.md) for hook assumptions,
receiver updates, budgets, ordering and work-admission restrictions.

## Local content cache

Signed protocol 3 serves valid content hits directly from communicator RAM,
without server confirmation. Public loaded Skills/config may remain available
offline; private Knowledge/project reads require a coherent connection. Each
new native launch still obtains live engine-specific auth/account admission.
Auth refresh ownership is unchanged, including Grok's central sole refresher.
See the [current communicator contract](communicator.md#local-content-ram-cache-protocol-3).

The server picks the protocol from the host's reported wrapper version
(`wrapper-config.ts`): 3 from cxx 0.9.128, 2 (the
[server-confirmed RAM cache](communicator.md#server-confirmed-ram-cache-protocol-2),
a fresh server confirmation for every read) from 0.9.122, otherwise 1. A client
checks the owner's cache capability before dispatch: an older owner still busy
with native sessions keeps them, and the client obtains the same fresh proof
directly over authenticated HTTPS. Missing receipts after dispatch never trigger
a second admission attempt.

## Workflow protocol

The shared wrapper advertises `workflow_protocol_version: 2` and exposes the
session-bound `agent_workflow_*` tools on `cxx-agent` for all four engines.
Catalog reads remain on the central MCP. The managed `workflows` and `invite`
Skills explain task claims, autonomous invitations, evaluation and report links.
Read `agent_self` and `agent_workflow_run_current` after resume before continuing
work. A claim is tied to the current session binding; expiry requires
reconciliation and never authorizes an automatic retry or fresh transcript.

Each mutation uses a stable `client_request_id`; retry an uncertain acknowledgement
with the same UUID and body. Completing a workflow does not replace the separate
accepted-work `agent_task_result`. See [Workflows and shared runs](workflows.md)
for states, collaboration, module draining and recovery.

## Plan brief re-injection

The server renders one `PLAN/1` brief (card #2, `api/src/services/plans/reinject.ts`);
this wrapper only delivers it. A session that announces `plan_notice_version: 1`
(`wrappers/cxx/internal/agentportal/capabilities.json`) receives `plan_brief_digest`
in its `agent-messaging/self` response and `plan_brief` plus the digest in its
`agent-messaging/mailbox` response, only while `plans_enabled` is on and its address
holds an open plan role. cxx stores the text per session in
`~/.cache/codex-orchestrator/plan-notices/<session>/` (`internal/plannotice`) and
appends it once per digest to the next `cxx-agent` tool result; `agent_self`, which
already shows `plan.brief`, acknowledges it instead. The digest leaves out the
brief's `Last:` journal line, so progress lines do not re-inject it. Server-built
continuations and the `ACCOUNT/1` notice carry the brief as well, independent of
the wrapper. `cxx doctor` names the delivery class in its `Plans` row.

Claude: the plugin's `SessionStart` hook (`cxx agent native-session`) asks the
broker for the brief (`receiver/native` with `"plan": true`; the broker reads
`agent-messaging/self` within 1.5 s and answers without it on any failure). For
`source` `compact`, `resume`, `clear` and a `startup` with a plan role the hook
prints `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":…}}`
and acknowledges the brief, so the next prompt does not repeat it. Without a plan
role stdout stays empty. A plan change rides the next `UserPromptSubmit`
`additionalContext` (systemMessage "Plan brief re-injected") or `cxx-agent` tool
result; a `Stop` hook records it but never blocks for it. The live account switch
publishes no local brief: the session keeps its context and `ACCOUNT/1` carries it.

## Approved native plans

Attended Claude launches (the receiver plugin) register `PostToolUse` with matcher
`ExitPlanMode`: `cxx agent plan-approved`. It asks the broker
(`receiver/plan-approval`), which reads
`agent-messaging/plan-approval-note` within 1.5 s, and prints the returned
sentence as `hookSpecificOutput.additionalContext`. Nothing is printed for a
subagent, a null note (Plans off), an older server or any failure; the hook never
blocks. The sentence is conditional: an orchestrator plan only for work likely to
outlast one context window or shared between several agents, or when the
requester asks. Headless and daemon launches get no hook (the daemon's approval
turn carries the rule). Measured: `PostToolUse` runs after a normal approval and
its `additionalContext` reaches the model (Claude Code 2.1.273 and 2.1.348); a
rejected plan runs no `PostToolUse` (2.1.348). The approval option that clears the
context (listed only with `showClearContextOnPlanAccept`) runs none either
(2.1.348), and the managed `## Plans` guidance then carries the rule alone.

## Smart queue delivery v1

Native receivers negotiate an opt-in catch-up digest and a coordination lane
while accepted work remains held. Send/reply accept explicit `delivery_class`,
`coalesce_key`, and `related_work_id`. Read digest pages with `agent_digest_get`
and fetch any original marked `content_omitted` with `agent_message_get`. `related_work_id` must name work previously sent to the recipient of
this message (otherwise 404 `agent_messaging_message_not_found`); name third-party
work in `content` or forward it with `agent_send` `forward_message_id` instead. Calls, conferences, task results and operator messages remain full.
Work IDs and auth/admission fences are preserved. The server flag defaults off;
see [Smart queue](smart-queue.md) for limits, canary setup and rollback.

The console Agents page and Android use the existing session/receiver contracts and
`cxx portal` commands;
operator access requires a console account or its paired device. Session
settings and remote-session controls are available in the console Agents page.

## Native shutdown

Cancellation interrupts control-state socket setup, including
the HTTP upgrade and initial snapshot. Native-control and account-worker joins
therefore do not wait for the 15-second handshake deadline after native exit.
Remote session finalization retains its separate four-second retry budget; this
is not a promise that all shutdown work completes within four seconds.

Clean exits keep the session-level control attachment alive through the terminal
receipt, avoiding a connection-loss reconciliation before finalization. The
native-instance attachment still ends with the native process; the local broker
is closed and ordinary bridge requests are canceled before the receipt is sent.
The remaining session attachment closes after either success or failure.

Account release returns after the communicator's local release
journal has been durably written. The communicator retries until the server
acknowledges; shell return proves the durable handoff, not that remote release
has already completed. If journaling is unavailable or fails, the wrapper keeps
the synchronous release request and its five-second budget. Managed session
finalization still awaits its own terminal response.

Native launches and help forward SIGINT, SIGTERM and SIGHUP as catchable
signals, allowing ten seconds for cleanup before forced termination. Exit
status uses the shell convention `128 + signal`. Headless children, the Codex
app-server receiver and the Grok private leader own process groups whose
remaining members are terminated on completion. Interactive children retain
the terminal foreground group; forced escalation targets their direct child.
User stops finish as `user_stop`, while genuine crashes and an already reported
hang or capacity failure keep their own recovery classification.

## Fleet commit preferences

Managed CLAUDE.md carries the fleet's short/long commit preference and AI attribution setting from the Git merges page, independently of Director, MCP and Skills activation. Defaults: a subject-only message and no automatic AI markers/co-authors. Long adds change/reason and relevant verification; attribution adds one `AI-Assisted-By: Claude` trailer after a blank line, also in short mode. Git author/committer and commit/push authorization remain unchanged; explicit operator instructions take precedence. The next content sync/launch refreshes the document hash; active sessions may retain previous guidance, and explicit blank generation mode suppresses managed rules. API contract: [Fleet commit preferences](interface-api.md#fleet-commit-preferences).

## Native names in Android

The automatic receiver reads Claude `custom-title` records matching the bound native ID in that session’s project JSONL; custom `CLAUDE_CONFIG_DIR` is honored. Changes are sent as encrypted, idempotent `session_named` events on its 15-second heartbeat. Failed reports retry the original ID/payload and do not disable reception. The metadata reader does not derive titles from transcript text. On its first turn, before its first response (including question-only or do-not-act-yet turns), fleet guidance tells the AI to call the session-bound `agent_session_name` tool with a concise name in the operator’s language; its atomic set-if-missing mode preserves known native or AI names. Android displays the latest name above host and working directory; the API exposes it only with transcript permission.

## Managed native starts

Fleet installation, update/sync and successful managed launches prepare the native
`codex`, `claude`, `grok` and `kimi` command names for assigned engines. Per-user scripts
under `~/.cxx/native-bin` invoke `cxx native <engine> -- <native arguments>`;
managed Bash, Zsh and Fish PATH blocks activate them in new shells. Bash login
shells (`su -l`, ssh) get the same guarded block in the login file bash reads
(the first existing `~/.bash_profile`, `~/.bash_login`, `~/.profile`; `~/.profile`
is created only when none exists) and in an existing `~/.profile`; the PATH
test keeps a profile that also sources `~/.bashrc` from duplicating the entry.
`native-entry status` reports that file as `login_profile` and whether it holds
the block as `login_profile_active`. Existing
shell aliases/functions and cached commands can take precedence: open a new
shell and inspect `cxx native-entry status`. Provider binaries are not replaced.

Native arguments use the provider grammar: `status`, `--config`, `-p` and other
options are not interpreted as wrapper commands or profile shorthand. Use
`cdx`, `clx`, `cgx` or explicit `cxx <engine>` for wrapper operations. Provider
login/logout retains the existing central auth protections (a native `claude login`
or `claude logout` runs as `claude auth login`/`auth logout`, see the `auth ...` row
below); native Claude/Grok
install/update/upgrade is refused so the fleet pin cannot be bypassed, and
`clx update` / `cgx update` remains the managed update path.

Native and wrapper starts share account leases, auth lifecycle, session-bound
MCP tools and one local connection runtime. Interactive delivery uses Codex App
Server queues, Claude MCP Channels or Grok ACP. Tools-only headless runs and
unsupported/custom native endpoints never advertise an inbound receiver merely
because MCP is configured. Existing Engine/Fleet switches and native permissions
remain authoritative; queue admission and successful work results are separate.

A Claude Desktop Code-tab or Agent SDK session that connects only to the content
MCP is not a managed native lifecycle. It can use the content tools but has no
session-bound `agent_self`, `agent_session_name`, `quota_get` or connection-owned
Git registration. `git_director_owner_required` explains this boundary and directs
the operator to start the task with `cxx native claude` (or `clx`) in a terminal.
Naming or content-MCP access cannot establish native connection proof.

`cxx native-entry install` repairs entries from locally verified signed configs;
`cxx native-entry remove` removes managed entries and shell blocks for rollback.
Both refuse, and the automatic post-command reconciliation skips, a home
directory owned by another user (for example `sudo env HOME=/home/user cxx
daemon install`), so privileged maintenance never leaves root-owned entries or
shell files there. Uninstall run that way stops with the same error; run it as
the owning user.
Any other failure of that post-command reconciliation (for example an
unmanaged file in `~/.cxx/native-bin`) is printed as a warning and leaves the
command's exit status unchanged; `cxx native-entry install` reports it as an
error.

Root in another user's home: when the effective user is root and
`HOME` belongs to another uid, the persona runs (`cdx`/`clx`/`cgx`/`ckx`,
`cxx <engine>`, `cxx native <engine>`, including the cron engine ticks),
`cxx sync`, `cxx update` and the mutating `cxx agent service` actions
(`install|start|restart|stop|remove`, which write the user unit and
`~/.cxx/agent/service-deployment`) stop with "HOME (…) belongs to uid N; run as that
user or use sudo -H" before writing anything; only help and version output
remain. `cxx cron run` in that situation writes no maintenance state, configs or
engine content into the home and only reconciles the schedule, which rewrites a
legacy line to run as the home's owner (on FreeBSD and macOS, whose schedule lives in the
caller's crontab, it only refuses). Root paths that handle other accounts on
purpose are unchanged: `daemon` (including `sudo env HOME=… cxx daemon
install`), `agent service status`, `communicator`, `reboot`, `native-entry`,
`cron install|remove` and the legacy-worker sweep from root's own home. When the signed config or its signature is unreadable because it is
owned by root inside the user's own config directory, the wrapper repairs it
itself: through non-interactive `sudo -n` it runs one `find … -xdev -user 0
-exec chown -h <uid>:<gid> {} +` over the wrapper-owned paths under `HOME` only
(the config directory, `~/.cxx`, `~/.clx`, `~/.ckx`, `~/.claude`,
`~/.claude.json`, `~/.codex`, `~/.grok`, `~/.kimi-code`,
`~/.cache/codex-orchestrator`, and `CODEX_HOME`/`CLAUDE_CONFIG_DIR`/`GROK_HOME`/
`KIMI_CODE_HOME` when they lie inside `HOME`), never following symlinks,
skipping symlinked or out-of-home roots and changing only entries owned by
uid 0, then loads the config exactly once more. This runs for the managed
commands that load through the persona path (launches, sync, housekeeping,
project, secret and transfer commands); background readers such as the status
line never call sudo. Without sudo, or when sudo refuses, the error names the
copy-paste repair, `sudo chown -hR "$USER:" <paths>`, instead of "check the
permissions". Shell startup files and `~/.npm` are not repaired automatically.
Normal later sync/update prepares them again. Uninstall removes only the selected
engine's entry after confirmed server removal, preserving other engines.


Grok (`cgx`) and Kimi (`ckx`) are further personas of the same `cxx` binary;
their subscription refresh ownership and native isolation differ. See
[Grok interface](interface-cgx.md) and [Kimi interface](interface-ckx.md).


Source-of-truth contract for the `clx` wrapper (Claude Code fleet wrapper).
Mirrors `docs/interface-cdx.md` with engine-specific deltas called out explicitly.

### Anthropic profile and federation credential sources

Claude Code ranks Anthropic profile and workload-identity-federation sources above
the subscription OAuth login ([authentication precedence](https://code.claude.com/docs/en/authentication.md),
[WIF reference](https://platform.claude.com/docs/en/manage-claude/wif-reference.md)).
`runtimeAuthOverrideEnv` therefore also lists `ANTHROPIC_PROFILE`,
`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`,
`ANTHROPIC_WORKSPACE_ID` and `ANTHROPIC_SERVICE_ACCOUNT_ID`, next to
`ANTHROPIC_IDENTITY_TOKEN*`. Inherited copies are removed from the child environment
and the per-run `--settings` overlay blanks them (`""`), so a value in user/project
settings `env` cannot win either. There is no exemption beyond the existing ones:
the launch path always builds the filtered env and the overlay, in OAuth and API-key
mode, for `login` / `auth login` and with `--bare` (still rewritten to `--safe-mode`
for OAuth launches); only `ANTHROPIC_API_KEY` stays mode-dependent.

Without the overlay, a named profile whose file exists, or the rule-plus-organization
pair (workspace and service-account IDs only modify it), switches `auth status` to a
`Profile:` source; with it the fleet login wins.
`TestNativeOracleProfileSelectorsLoseToFleetLogin` (gated on `NATIVE_CLAUDE_ORACLE`)
checks this, including negative controls, against a native binary.

**Known gap, not implemented: profile files.** A profile named `default` (or the one
named in `<config_dir>/active_config`) with auth mode `oidc_federation` under
`~/.config/anthropic/configs/` still outranks the stored login; blanking the selectors
does not change that. Setting `ANTHROPIC_CONFIG_DIR` to an empty directory restores the login in
that probe, but the wrapper does not do it: the authentication docs say Claude's
Console keyless `/login` writes its `user_oauth` profile into that directory, an
in-session `/login` cannot be exempted by argument inspection, and a settings-`env`
value is expected (not tested) to reach Bash-tool, hook and MCP subprocesses, moving
`ant` CLI/SDK configuration with it. An inherited `ANTHROPIC_CONFIG_DIR` that points at
a foreign profile directory is part of the same gap; both the env filter and the
overlay leave it alone (pinned by a unit test). Removing such a profile (`ant auth
logout` or deleting the file from `configs/`) is a host operator action.

### Native command maintenance

The native dispatch and flag grammar follow the
[official CLI reference](https://code.claude.com/docs/en/cli-reference).
`purge` is forwarded as a native maintenance command; it retains its native
confirmation and `--dry-run` behavior. Recognized native maintenance commands
run under the existing auth leases and settings overlay without interactive
session identity arguments. Login/logout still use the auth journal. Native
install/update commands remain fleet-owned, including when preceded by options.

Required values (including advisor, prompt-file, subagent-prompt and turn-limit
flags), optional values, and variadic lists are parsed separately. The root
value tables follow Claude Code 2.1.336 (re-checked against the 2.1.346 help on
2026-12-13: only the boolean `--allow-account-switch` is new), including the hidden required-value
options `--launch-model-request <request>` and `--instruction-dirs <json>`. A command name
inside a prompt, channel list or resume value stays a value; auth settings are
inserted before the actual native subcommand (including `accept-program [path]`, which only edits Claude Code's local allowlist of moved or newly installed programs and is forwarded verbatim). Model/effort and help detection use
the same consumption rules. A launch using `--append-system-prompt-file` reads
that file and combines its text with the session identity in one native append
argument, avoiding the native conflict between file and inline forms.

`--restricted` (a boolean, passed through unchanged) removes the built-in tools
that run commands or code and WebFetch unless `--tools` names them, and ignores
the user, project and local settings files; managed settings and `--settings`
still apply. The fleet's runtime overlay comes in through `--settings`, so
managed authentication, the auto-compact window, the session cleanup period and
the account-dialog switch stay in force. What clx merges into
`~/.claude/settings.json` does not: the fleet `statusLine` (so
`cxx claude-quota-statusline` reports no usage from that session), fleet
permissions and every `native_settings` value. MCP servers from
`~/.claude.json` still load unless `--strict-mcp-config` is added. Hooks of a
`--plugin-dir` plugin, the receiver plugin's way in, still run; hooks from user
settings do not (measured on 2.1.358 with `SessionStart`, `UserPromptSubmit` and
`Stop`).

**Service integration boundary:** managed starts explicitly refuse `daemon`,
`remote-control` (including `rc`, `remote`, `bridge` and native `sync` aliases),
and `self-hosted-runner`, while native `--help` remains available.
This includes `--bg`/`--background`, `gateway`,
`respawn`, `attach` and the dispatch-capable `agents` view. Background starts
return before their workers stop, so the launching process cannot own their
temporary auth/settings overlay, account lease or native identity. Attaching to
an existing worker does not transfer those ownership contracts. The explicitly
read-only `agents --json` listing remains available, optionally with `--all`
and `--cwd PATH`; unsupported agent-view options receive the lifecycle refusal.
Plain native `--help` documents the background flags. `--bg`/`--background`
combined with help still receive the refusal because native background
preprocessing can precede ordinary help parsing.
The root flags that create or feed an Anthropic-hosted cloud
session are refused the same way: `--cloud [description|session_id|url]`, its
hidden deprecated alias `--remote [...]` and `--environment <environment_id>`
(self-hosted pool), in separate and `--name=value` forms and after other root
options. Such a session outlives the process and runs in Anthropic's
environment, so the managed settings overlay, account lease and session
identity cannot govern it. Only root arguments before a real subcommand are
scanned (`plugin tag --remote origin` is unaffected), option values and
everything after `--` stay opaque, and native `--help` remains available.
`--teleport [session]`, `--remote-control [name]` and `--rc` stay allowed: they
run a local, process-owned session. The `cxx native claude` entry uses the same
guard.
Three more escapes are refused the same way. `--routine <name>` / `--routine=<name>` starts a
background session through the native `--bg` path, so it is scanned like
`--bg` (anywhere before `--`, values stay opaque, help does not bypass it).
The hidden commands `remote-control-only-plugins` (the long-lived
plugin server behind `remote-control --only-plugins`) and
`self-hosted-agent-proxy` (runs a pinned proxy in place of the process) join
the refused services; their `--help` stays available. `--desktop` opens Claude Desktop and, with `--continue`/`--resume`, hands
the session to it, outside the overlay, account lease and session identity:
it is refused at the root like the cloud flags, with native `--help` still
available because native handles `--desktop` in the launch action, after help.
Open Claude Desktop directly instead.
Command-looking and flag-looking option values remain opaque, including
`--cwd --json` (a directory value, not permission to open the agent view). Claude rejects
`--settings` before Remote Control because it cannot carry those settings into
its child sessions; daemon and self-hosted-runner use a separate early parser.
Supporting these services therefore requires a separate persistent auth/session
lifecycle, not just another forwarded command name.


## At a glance

| | `cdx` (Codex) | `clx` (Claude) |
|---|---|---|
| Wrapper binary | `cdx -> cxx` Codex persona; legacy `cdx-<major>.<minor>.<patch>` is compatible | `clx -> cxx` Claude persona; legacy `clx-<major>.<minor>.<patch>` is compatible |
| Built by | `cd wrappers && make cxx` | same common build |
| CLI under the hood | `codex` (Rust) | `claude` or `claude-code` (Node, `@anthropic-ai/claude-code`) |
| Auth file | effective `CODEX_HOME/auth.json` (default `~/.codex/auth.json`) | `~/.claude/.credentials.json` |
| Config file | effective `CODEX_HOME/config.toml` (default `~/.codex/config.toml`) | `~/.claude/settings.json` (JSON) |
| Agents document | `AGENTS.md` | `CLAUDE.md` |
| API key prefix | `sk-codex-` | `sk-claude-` |
| Admin API endpoints | `/v1/*` + `/admin/openai/*` | `/anthropic/v1/*` + `/admin/claude/*` |
| Engine in config | `engine: "codex"` | `engine: "claude"` |

## Build + Publish

- `clx` is the Claude persona of the static `cxx` Go binary built from `wrappers/cxx/cmd/cxx`; the installed `clx` path is a relative `clx -> cxx` symlink. During legacy self-update migration, a `clx-<major>.<minor>.<patch>` filename selects the same persona.
- The source version is `VERSION` in `wrappers/Makefile`.
- Build locally with `cd wrappers && make cxx`; `cd wrappers && make release` only stages the complete cross-platform matrix under `wrappers/bin/release`.
- Publish that staged matrix explicitly with `cd wrappers && make publish-release`; set `OUTROOT` for another stage root and `PUBLISH_ROOT` for a non-default served store. Publication validates the complete incoming matrix before its first served payload write.
- New publication writes only `storage/wrapper/v2/bin/cxx/<os>-<arch>/v<version>/cxx`.

Claude settings and MCP merges preserve unreadable or non-object user files and report the failure instead of replacing them. Fleet partials must also be JSON objects. Missing or stale settings mirrors are repaired even when the primary settings already match. Normal interactive cached-auth fallback remains available; an explicit `sync` still exits nonzero when it could not complete.

## CLI surface

| Subcommand | Purpose |
|---|---|
| `run` (default) | One Claude session; runs the full startup sequence first |
| `status` / `--status` | Responsive local config + `/auth` round-trip (API and auth health) on stdout. Returned canonical credentials can seed/repair the local file but replace a fresher usable local login only when that exact candidate was definitively rejected and the canonical is verified; unreadable config/marker state and failed health return a structured non-zero report. |
| `doctor` / `--doctor` | Responsive self-diagnostic (config, paths, CLI, usable credentials, parsed settings/MCP state, HTTP reachability, latency, disk, cron) on stdout; an unreadable signed config is rendered as a blocked diagnostic instead of bypassing the terminal UI |
| `login` (also `auth login`) | Sign in with Claude's own `auth login` inside the wrapper's auth journal, then upload the new credentials. Listed first in `--wrapper-help`; every wrapper hint names `clx login`. |
| `auth-upload` | Stabilize and POST native `~/.claude/.credentials.json`; apply the authoritative response only if that native generation is still current |
| `auth ...` | Passed through to upstream Claude under the active-child/session leases. `auth login` uploads the resulting generation and applies guarded canonical writeback; `auth logout` journals durable intent before destructive native mutation; `auth status` remains read-only passthrough. The top-level `login`/`logout` aliases follow the same rules and are sent to Claude as `auth login`/`auth logout` (leading options kept), from `clx` and from a native `claude` start alike: since Claude Code 2.1.345 the bare word is no longer a command (with a terminal it starts a session with that word as the prompt, without one the CLI only points to `claude auth login`). `claude -p -- login` sends the word as a prompt. So does any `-p`/`--print` before `--` that is an option of its own (`claude -p login`, `claude login -p`, `claude -p auth status`): Claude Code then registers no commands and every word is the prompt, unless an argument is a `cc://` or `cc+unix://` connect URL; clx classifies such a start the same way, as a prompt and never as `auth`/`login`, an installer or a maintenance command (cxx 1.0.0). |
| `accounts [list\|add\|use]` | Claude account pool: `list [--json]` shows pool, quota, policy and this scope's binding; `add` signs another subscription in through `claude auth login` in an isolated private config dir and enrolls it (`enroll: true`) without touching `~/.claude`; `use <id\|auto>` requests a live switch of this scope (see *Mid-turn switch*), or, with no leased session running, records the account for the next launch. See *Multiple provider accounts*. |
| `exec -- <cmd...>` | Bypass startup sync; run a single Claude command |
| `cxx agent ...` | Shared Agent Messaging control surface: `list` (alias `peers`, `--engine codex\|claude\|grok\|kimi`, `--online`), `send`, `request`, `wait`, `reply`, `message <id>`, `cancel`, `listen`, `poll --hook Stop\|UserPromptSubmit` (the Claude ringer hook), `status`, `service install\|remove\|start\|stop\|restart\|status`, `worker --foreground`, and `mcp [--auto]` (the stdio MCP server the managed `cxx-agent` entry launches). Message and reply content is accepted only on stdin. |
| `--continue` / `-c` | Passed straight through to the upstream `claude` binary |
| `resume [<session>] [<prompt>]` | Reopen a previous Claude session through the normal startup lifecycle. With no session id, the upstream picker is shown |
| `--resume[=<session>]` / `-r` | Alias for the `resume` subcommand above — the session is optional, and a following option is never consumed as its value |
| `execute` / `--execute "<prompt>"` | Headless one-shot via `claude -p`; the boot screen is suppressed but auth + resource sync still run. `--execute` is the spelling that carries the prompt; the bare `execute` token dispatches the same path with an empty prompt and its own trailing arguments appended |
| `--dangerously-skip-permissions` | Passed straight through to the upstream `claude` binary for this run only; lights an explicit warning badge (`warning` row in `--minimal`) without misreporting the launch as failed. Not persisted — the fleet-managed `permissions.defaultMode` in `settings.json` is unaffected. A durable bypass is selected by security posture (autonomy 4 with every axis at 3+), not by `/admin/claude/config`, which posture overrides for Claude. Note that upstream refuses this flag entirely under root/sudo, so it cannot make a root session permissive |
| `--help` / `-h` / `help` | Passed straight through to the upstream `claude` binary without running auth/sync/boot. It skips the managed run lock but keeps a neutral auth session plus the native-auth active-child lease until the help child exits, so another insecure invocation's final purge cannot be stranded. A bare leading `help` token is normalized to `--help` first, because upstream `claude help` treats `help` as a prompt and opens an interactive session instead of printing help. Wrapper-only `--minimal`/`--minimal-output` is consumed rather than forwarded as an unsupported Claude flag. |
| `--wrapper-help` | Render the wrapper-owned commands and flags without loading config; never intercepts tokens after `--` |
| `cron [install\|remove\|run]` / `--cron [install\|remove\|run]` | Forward to the host-wide `cxx cron` coordinator. It owns one schedule (`# cxx-managed-cron`, system fallback `/etc/cron.d/cxx-managed` on Linux; FreeBSD and macOS always use the caller's crontab), removes historical persona schedules, validates each signed config's host/engine membership, and runs each enabled engine tick exactly once. Config wrapper metadata may differ during rolling refresh and is not a coordinator gate. The first upgraded legacy cron tick migrates itself to the shared schedule. Privileged system install/remove discovers every actual owner represented in the standard cron spools. A strictly validated spool filename remains authoritative when the static wrapper's Go `os/user` lookup cannot resolve an NSS/SSSD-only account; config-owner/sudo/current/root safeguards remain lookup-validated. The coordinator snapshots each crontab, removes only lines ending in an exact cxx/cdx/clx managed marker (keeping one nightly `# cxx-managed-cron` line of another account's own private install: not root, not the host-wide line's cron user, a `<bin> cron run --due` command whose binary is not the reconciling one and is a regular file owned by that account, and an existing config the line points at; legacy persona markers, 15-minute lines and anything unattributable are still removed), and restores every changed crontab if cross-user or legacy-system cleanup fails; install also removes its new system entry. Explicit minimal mode stays ASCII throughout. The tick's managed sync is content-only: it converges CLAUDE.md, settings, MCP servers, collections and Skill fallback/cleanup and never requests, receives, writes or uploads credentials, so an unattended host can never open an insecure-approval request nobody is there to answer, and a credential-scoped refusal can no longer strip managed content on a tick (an unsent local login is still preserved through the ungated `/auth` store call before each update). |
| `--version` / `-V` / `--wrapper-version` / `-W` | Print version + commit + embedded pubkey status |
| `cxx claude-quota-statusline` | The fleet-owned Claude Code `statusLine` command. Claude Code runs it on every statusline render with its status JSON on stdin; it prints a usable statusline and, throttled, reports the payload's own `rate_limits` utilization for the 5-hour and 7-day windows to the orchestrator. This is the fleet's primary source of Claude quota data (push-first; the server reads an account itself only after a window reset, with the canonical access token and never a refresh). Managed settings inject it by default (see the `statusLine` note under Settings.json sub-blocks). |
| `update` / `--update` | Self-update now (verifies SHA256 before swapping), then re-exec the freshly installed binary into `sync` so managed content is written by the new code rather than the one being replaced. This command's auth session is finalized before the exec, because the claude re-exec carries no session handoff. `clx update` re-execs into `clx sync`; `cxx update` uses the host update coordinator described below; after a newer wrapper is installed, it resumes the native update and content-sync phases for every currently assigned engine. If the exec itself fails, the new binary is installed but content is unsynced and the wrapper says so and exits 1 Every self-update also reports its phases (`started`, `downloaded`, `verified`, `swapped`, or `failed` with a reason) to `POST /host/cxx-update/report`, best effort: a report that cannot be delivered never delays or fails the update, and builds before this change send none (the console shows its Update steps only for hosts that report). |
| `sync` | Write fleet-managed `CLAUDE.md`, `settings.json` (deep merge), `~/.claude.json` MCP servers, `~/.claude/{agents,commands,output-styles}/`, and native Skill fallback directories when MCP is unavailable, without launching Claude and without touching the binary. Runs the same lock, FQDN guard, `POST /sync/bootstrap`, decision matrix, collections, and skills work an interactive run performs, then stops before the portal session and the launch. Always headless. Exit 0 only after online managed sync succeeds; exit 1 for failed managed-file writes/probes, offline fallback, concurrent-run pauses, or a refused host — including a host with no usable Claude credential, which exits 1 even though `bootstrap` already wrote the managed content, keeping parity with `run`. Trust-loss teardown (`stripManagedSettings`/`stripClaudeCollections`/`stripClaudeSkills`) still runs on an explicit server refusal. Self-update is deliberately suppressed here |
| `uninstall` / `--uninstall` | Take the native-auth exclusive maintenance lease, remove Claude-local credentials and the fleet's content ([What stays](USAGE.md#uninstall--decommission-a-host)), and request engine-scoped server deletion. An authoritative response with Codex remaining removes only `clx` and retains `cxx`, `cdx`, and the shared cron; confirmed last-engine removal deletes both aliases, `cxx`, and the cron. Offline, non-2xx, or malformed responses preserve every shared artifact. Once local cleanup ran, the lease files `~/.claude/.clx-auth-sessions.lock` and `.clx-auth-active-child.lock` go too, and `.cxx-memory-routing.lock` when no routing manifest remains; `~/.clx` is not recreated. Refuses while another clx auth session is active, on a known multi-user host without sudo, or when user lookup fails without root/passwordless-sudo fallback. |

### Wrapper-only flags

Consumed by the wrapper and never forwarded to the upstream `claude` binary.
`clx --wrapper-help` renders the same set; `wrapper-flag-surface.test.ts` pins
both against `parseFlags`, so a flag added to one is added to all three.

| Flag | Effect |
|---|---|
| `--minimal` / `--minimal-output` | Compact, ANSI-free ASCII wrapper output; also selected automatically on redirects, dumb/narrow terminals, and `NO_COLOR` |
| `--silent` | Suppress the boot screen and all non-error wrapper logging |
| `--quota-choice-reset` | Clear the local daily provider choice before an interactive run or resume |
| `--skip-boot` / `--no-banner` | Launch without the boot screen or exit footer |
| `--debug` / `--verbose` | Detailed wrapper diagnostics on stderr |
| `-4` / `--ipv4` | Force wrapper-managed network traffic (sync, update, download) through IPv4; exports `CLAUDE_FORCE_IPV4=1` |
| `--allow-concurrent-sync` | Perform managed writes without the single-instance run lock, instead of entering `SYNC PAUSED`. Visibly announced; see the startup sequence below |
| `--config <path>` | Load a specific signed wrapper configuration instead of the installed one. Used by the cron tick; an operator escape hatch otherwise |

Fresh-install binaries embed the installation-specific verification key via
the `PUBLIC_KEY_FILE` build path used by `bin/install.sh`; the tracked fallback
PEM is not edited. Claude and Codex aliases therefore share the same unique
installation trust root and reject configs signed by another installation.

No `lane`/`profile` subcommands — Claude has neither in this orchestrator.

`internal/terminalui` owns every persona's layout, spacing,
semantic states, help, diagnostics, updates, and exit results. Claude's violet
accent identifies the engine within the same visual system as Codex.

Interactive terminals at least 40 columns wide use the same responsive outcome,
context, version, and semantic-health card as cdx, with a violet CLX identity.
Redirects, dumb/narrow terminals, and `--minimal` use deterministic ANSI-free
ASCII with local-to-target versions. The measured exit footer uses the real
process exit, duration, Claude version, and auth-upload result; an auth failure
cannot hide under a green exit-zero headline. Dynamic values are terminal-
control stripped and width-bounded. Boot/status result text is capped at three
rendered lines on a terminal; a file the result asks the user to repair is
printed whole after the card as `Path: …` (`path | …` in the compact form).
The compact status form is one record per
physical line: redirects and `--minimal` never wrap a record, and only a dumb
terminal display wraps it with indented continuation lines. Narrow update rows
retain the outcome before version
metadata. Explicit `--minimal` applies consistently to wrapper help, status,
doctor, cron/peer-update output, startup, and the exit footer. For upstream help
passthrough, the wrapper consumes that presentation flag before executing
Claude's supported help argv.

Colour follows the same rules as cdx: every coloured line paints the dark card
canvas behind itself and reads the same on white and black terminals, and the
terminal is never asked for its background colour.

Wrapper messages and interactive questions follow the shared
notice and prompt grammar described in
[interface-cdx.md → Terminal presentation](interface-cdx.md#terminal-presentation)
(`! clx quota  …` on a terminal, `clx quota: …` in logs and `--minimal`). The
quota provider question appears before the clx boot screen, as in cdx.

Hidden boot screens omit the native version subprocess used only for the
display; visible boot/status reports still inspect the installed Claude CLI.
Warm auth-only launches omit managed-content digest scans. When local credentials
already carry a canonical digest and an account binding, bootstrap retrieves
that account's latest head without resubmitting the same candidate or holding
the local auth writer lock over the request. New native credentials, unknown
account bindings and pending logout acknowledgements retain serialized candidate
arbitration. A failed server head triggers one candidate exchange to distinguish
it from a runnable local login; canonical replacement still requires verification
and generation CAS. If that candidate exchange fails or returns no authoritative
auth verdict, the original failed-head verdict remains binding; an outage cannot
re-enable those local credentials without proof they differ from the failed head.
A verified `claude_skills` bootstrap bundle also supplies the local skills sync
result, including owned-directory retirement in MCP mode, avoiding a second list
request. This result does not prove that a running Claude session can call MCP.
Older servers that omit that bundle continue through the list endpoint; bundle failures remain visible failures.

Claude quota rows consume the stored `claude_usage` snapshot returned alongside
auth. Only reported percentages produce rows (including a real `0%`); missing
reports show unavailable health. The original report timestamp determines
freshness, so fetching auth cannot make old telemetry look fresh. Reports older
than 30 minutes, invalid timestamps, and expired windows are last-known context
and do not produce forecasts. Fresh usage and forecasts are **advisory**; Claude
has no quota-based launch refusal. Codex's active-lane quota gate is unchanged.
Quota warnings still reach stderr when the boot screen is suppressed.
Fresh 5-hour and 7-day quota bars mark elapsed time and color usage beyond
that share amber.

Health markers are evidence-based: a successful unchanged resource check is
green, an actual local write adds the updated marker, a failed best-effort
skills/config check warns, and an unperformed check is dim. Resource-sync
failure remains non-fatal but changes the overall result to attention. In a
concurrent launch, neutral `SYNC PAUSED` replaces the misleading read-only
headline; normal contention needs no operator action and warning colour is
reserved for actionable conditions. Managed content/update writes pause, auth
freshness remains active, and the API/auth health markers stay visible. The pause explanation appears
once in System; a distinct result/error still receives the normal footer.

The context line shows the Claude launch model and effort. An explicit native
`--model VALUE` / `--model=VALUE` wins over the signed
`claude_model_override`, then inherited `ANTHROPIC_MODEL`, then response/local
settings. Claude has no `-m` model alias. Native `--effort` (separate or equals
form) overrides settings, while a valid inherited `CLAUDE_CODE_EFFORT_LEVEL`
follows the native CLI's higher priority; `auto`/`unset` removes the explicit
effort hint. A native `--` protects subsequent prompt text from flag parsing.
These are launch selections; provider or organization limits may adjust them
after native startup.
Any missing field falls back independently to `model` and the selected canonical
model’s `modelSettings[model].effortLevel` in `~/.claude/settings.json`. Older
models may fall back to the legacy top-level `effortLevel`; Mythos 5.2, Fable 5.2,
Opus 5.5/5.6, Sonnet 5.5/5.6 and Haiku 5.5 ignore that user key. The family aliases
`opus`, `sonnet`, `haiku` and `fable` ignore it too: they read the entry of the newest
model of their family (Opus 5.6, Sonnet 5.6, Haiku 5.5, Fable 5.2) and then an entry
under the alias itself. An effort-only value is still shown. When
`/sync/bootstrap` supplies its compatibility `sessions` object, the Activity
section matches cdx: `local procs` is the same-UID `clx` wrapper process count,
`hosts 30m` is distinct hosts with an `agents.retrieve` event in the prior 30
minutes, and `syncs UTC day` / `syncs UTC month` are event totals from those UTC
boundaries. They are not launch/concurrency counts; older servers omit the
section without a misleading zero-only block.

`clx doctor` parses `settings.json` and `.claude.json` rather than accepting
matching text, requires the exact non-empty `mcpServers.clx` object, and rejects
credential files with no usable Claude token. Only an HTTP 2xx API response is
healthy; unreachable requests also fail the latency row instead of displaying
a green dash.

The wrapper strips any inherited `CLAUDE_CONFIG_DIR` so a foreign account cannot
override the verified native credential, but it does not re-export the variable
or put it into its temporary auth settings overlay. Claude's normal
`~/.claude` location remains authoritative for credentials and interactive
state, preventing an otherwise valid synchronized login from reopening the
first-run theme or login flow.

Normal startup uses the installed Claude CLI and leaves routine upgrades to
maintenance. If the CLI is missing, the outer launch command performs the
supported foreground installation before retrying launch; installation failure
returns exit 127 with the repair command. The inner lifecycle does not run
installers. A launch can queue detached maintenance after acquiring its auth
session; a changed host engine set bypasses its cooldown. Explicit `clx --update`
and `cxx cron run` remain visible maintenance commands. Session exit does not
install binaries.

The shared background coordinator checks both enabled engines, honors the
fleet/host auto-update policy, verifies wrapper SHA256, and stages Claude with
`npm install --prefix <private-stage> --global=false <selected-platform-package>@<target>`
on Linux (the main `@anthropic-ai/claude-code` package remains the macOS path).
When the disk has too little free space for npm (3 GiB plus reserve, for the stage and
npm's cache) but enough for the native package (1.5 GiB plus reserve), cxx 1.1.24 and
later install the native package directly, as on hosts without npm.
The native installer can resolve the Windows packages
(`@anthropic-ai/claude-code-win32-<arch>`, member `package/claude.exe`); Windows
is not a supported platform yet.
It validates the runnable version before atomically publishing its cached CLI
path. The prefix it supersedes under `~/.cxx/engines/claude` survives the
install itself, so a running session keeps its original files; a later
maintenance tick reclaims it. The fleet keeps exactly one version on disk: every
tick sweeps `~/.cxx/engines/claude` down to the prefix the published CLI cache
selects, skipping any prefix a live process still runs from and retrying it on
the next tick. An up- or downgrade is therefore always a fresh download, never a
switch back to a retained copy, and uninstall removes the store outright. Every clx-launched Claude process suppresses native automatic updates; private
managed installations also disable Claude's manual self-update path. `CLX_CLAUDE_BIN` remains authoritative and skips
managed replacement. Failed staging leaves the current executable selected.
No unattended prerequisite package-manager or global npm mutation runs.

See [shared background maintenance](interface-cdx.md#background-maintenance)
for cadence, cooldowns and logs, and [startup update recovery](interface-cdx.md#startup-update-recovery)
for the signed update check before a Claude launch.
See [wrapper error messages](interface-cdx.md#wrapper-error-messages) for common launch, sync and update failures.

### Emergency mode

`cxx emergency claude [--] [native arguments]` runs the plain native `claude`
with no Iris involvement on secure hosts (verified `clx.json` with
`host.secure=true`; otherwise exit 1). Behaviour, gate and environment scrubbing
match [Codex emergency mode](interface-cdx.md#emergency-mode). Claude
specifics: the binary comes from `CLX_CLAUDE_BIN`, the read-only
`~/.clx/state/claude-bin` cache (which also covers the pinned private copy under
`~/.cxx/engines/claude`), then `claude`/`claude-code` on `PATH`. The `--settings`
overlay, `modelpolicy` rewriting and `DISABLE_AUTOUPDATER` injection are not
applied, and `~/.claude` (including `CLAUDE.md` and `settings.json`) is left as
last synced. `clx emergency [--] [native arguments]` is
equivalent to `cxx emergency claude` with the same arguments.

## Environment variables

Every `CLX_*` / `CDX_*` variable the `clx` binary reads. The list is enforced
against the wrapper sources by
`api/test/unit/contract/wrapper-env-surface.test.ts`; a knob the binary reads
but this table omits fails the API suite.

| Variable | Effect |
|---|---|
| `CLX_CONFIG_PATH` | Absolute path of the signed host config, ahead of `$XDG_CONFIG_HOME/codex-orchestrator/clx.json` and the `~/.config/...` default. The detached signature is still read from `<path>.sig` |
| `CLX_CLAUDE_BIN` | Absolute path of the upstream `claude` CLI, used ahead of the path cache and the `claude` / `claude-code` `PATH` lookup. An inaccessible value is an error, not a fallback |
| `CLX_SKIP_BANNER` | `1` forces the compact ASCII boot screen even on a rich interactive terminal |
| `CDX_CONFIG_PATH` | The shared config loader honours `cdx`'s override wherever `cxx` reads or persists the signed `cdx.json`, for example when the shared cron coordinator refreshes engine configs |

There is no install-directory override: Claude installs and upgrades use
private versioned npm prefixes under `~/.cxx/engines/claude`. Other variables affecting a run are
engine-level rather than wrapper-owned: `CLAUDE_ALLOW_FQDN_MISMATCH`,
`CLAUDE_FORCE_IPV4` / `CODEX_FORCE_IPV4`, `ANTHROPIC_MODEL` (runtime model
fallback), the inherited `CLAUDE_CONFIG_DIR` the wrapper strips,
and the usual `NO_COLOR` / `TERM` / `COLUMNS`
presentation variables.

`CXX_BACKGROUND_MAINTENANCE=0` disables launch-triggered detached maintenance
only; scheduled and explicit cron still run. The relay delivery path (background
worker and daemon peer relay) sets it on every native child it starts
(see `docs/interface-cdx.md`).

The shared cron coordinator sets `CXX_CRON_COORDINATED` and
`CXX_CRON_ENGINE_ONLY` only on its own persona children to prevent recursive
coordination. They are internal protocol markers; operators must not set them.
`CLAUDE_WRAPPER_RESTART_DEPTH` is incremented by every self-update re-exec and
refused above 2 (exit 70). The `CXX_AGENT_PORTAL_*` and `CXX_AGENT_MESSAGING_*`
variables are set by the wrapper for its own portal broker, relay worker, and
native child — the child receives only the socket path, session id, and engine —
and inherited values are scrubbed at startup.

## Bare `cxx` launchpad

`d` saves the selected model and persistent effort as the central Claude fleet default and stays in the selector. Session-only `max` is refused. Any active Claude-assigned host may save; host overrides retain precedence. See `docs/interface-cdx.md` for save states and offline behavior.

The shared picker uses the compass cross with dark cards, segmented effort
controls and responsive small-terminal layouts at every colour depth. The same `CXX_REDUCED_MOTION=1`, `NO_COLOR` and
minimal-output behavior applies to all engines; see the presentation contract
in `docs/interface-cdx.md`.

On an attended terminal, `cxx` with no arguments opens the engine/model/effort
picker described in `docs/interface-cdx.md` ("Bare `cxx` launchpad"). Its grid expands in the chosen compass direction; Claude normally
occupies the right slot. On a Claude-only host the launchpad opens on the model
cross instead: Fable on top, Opus right, Sonnet left, Haiku at the bottom, placed
by the signed catalog's tiers (while the catalog lists Mythos, Mythos takes Fable's
place unless the start model is a Fable, and its nebula cloud is a storm;
`docs/terminal-design.md` §8); `+` and `-`
set the selected model's effort there. For Claude
it launches `--model M --effort E`, and for `c`/`r` it adds `--continue` or
`--resume` (the native picker). `max` is offered as a session-only effort on
all Claude models with adaptive effort, including Opus 4.6 and Sonnet 4.6. It
is never persisted as `effortLevel` in `settings.json`. The launch uses the managed native path, so the boot, sync,
auth and receiver lifecycle is the same as for `clx`.
The main picker also shows cached seven-day usage for the last synced Claude
account, with stale/missing readings identified and no provider call.

## Launch picker

The web console's launch-picker setting (fleet default, per-host override;
`clx launch-picker` prints it), `--pick` and `--no-pick` open the Claude
model cross (Fable or Mythos, Opus, Sonnet, Haiku by the signed tiers; model clouds in the
nebula, where you start in the centre and an arrow opens a model) before an interactive
`clx` launch; contract and bypass rules in `docs/interface-cdx.md` ("Launch
picker"). The choice starts as `--model M --effort E`, like the launchpad.

## Per-host config (typed, signed)

Same schema as cdx (`wrappers/schemas/host-config-v1.json`), with
`engine: "claude"` and a Claude-shaped `engine_options` block:

```jsonc
{
  "schema_version": 1,
  "engine": "claude",
  "engine_options": {
    "silent": false,
    "claude_model_override": "claude-sonnet-5",
    // fleet auto-compact choice; absent = left to the user
    "claude_auto_compact": { "modelSettings": { "claude-opus-5-5": { "autoCompactWindow": "auto" } /* …every offered model */ } },
    // turn Claude Code's account-move dialog off; absent = Claude Code asks
    "claude_skip_account_dialog": true,
    "admin_theme_hint": "auto",
    // bare-cxx launchpad menu; session_efforts carries the
    // session-only "max" on effort-capable models, including Opus/Sonnet 4.6
    "model_catalog": { "default_model": "claude-sonnet-5", "models": [ /* … */ ] }
  },
  "agent_messaging": {
    "enabled": false,
    "relay_poll_seconds": 25,
    "queued_ttl_seconds": 86400,
    "channel_preview_enabled": false,
    "listen_enabled": false
  }
  // orchestrator / host / wrapper blocks are identical to cdx; host includes
  // engines / engines_list for the cron coordinator's engine membership.
}
```

## Peer engine reconciliation

For initial Claude-only or dual-engine provisioning, the host installer first
tries to ensure Node.js and npm, preferring the OS Node package plus a managed
pinned Corepack npm 10.9.2 shim over the often much larger OS npm dependency
tree. This step is best-effort: when the OS cannot supply them (e.g. XCP-ng 8.3
dom0, a CentOS 7 base with no Node.js >= 22) it warns and continues, and the
managed install fetches the pinned native CLI from the npm registry's
`@anthropic-ai/claude-code-<os>-<arch>[-musl]` package instead, verified against
the registry's sha512 `dist.integrity` (`npm_config_registry` selects a mirror).
It then invokes the common `cxx cron install` and `cxx cron run --minimal`
coordinator once each; `READY` is printed only after the shared wrapper,
schedule, and every requested CLI verify.

Peer engines are reconciled by maintenance, not by a launch. The coordinator
(`cxx cron run`, also behind `clx sync`) reads the host `engines_list`, fetches
the signed config of every other enabled engine from
`/wrapper/v2/config?engine=<engine>`, verifies its detached signature and
host/engine identity, writes `<persona>.json{,.sig}` and converges the same
`cxx` binary plus the relative persona aliases. A stale peer config target does
not block reconciliation. An engine no longer assigned is cleaned up locally
(alias, config and managed native state; for Codex also `/opt/codex` when
writable and the npm-global `codex-cli` package when detected) without deleting the host row; the
shared schedule stays in place for the remaining engines. A launch whose `/auth`
answer shows a changed engine set or fleet switch only requests immediate
maintenance (`provisioning in background`). `clx --cron run` forwards to the
common coordinator unless it is already an engine-only child. The coordinator
verifies signed config host/engine membership and runs each enabled engine once
without recursion; it does not compare possibly stale per-config wrapper targets.

## Fleet engine suspension

An engine switched off fleet-wide (the switch at the top of its tab on the Engines page; server contract in
[interface-api.md → Engine master switches](interface-api.md#engine-master-switches)) is
*suspended*, never removed:

- `/auth` answers `403 engine_disabled` with `scope:"fleet"`; the wrapper refuses to launch with
  `Claude is disabled fleet-wide by the administrator.` (exit non-zero) and never falls back to
  cached credentials for it. A host-level removal (`scope:"host"`, or no scope from an older
  server) keeps its old handling and says `Claude is disabled for this host by the administrator.`
- The signed config still arrives (200) with `host.fleet_disabled_engines`; the coordinator keeps
  the config and the `clx` alias, skips this engine's maintenance tick (no CLI update, no managed
  sync, no peer install) and runs no receiver or relay for it. Local credentials and the installed
  CLI are left alone, so sessions already running run out on their own.
- With the server unreachable, a locally suspended config refuses with the fleet message. A launch
  that the server refused for the suspension also leaves a marker in `~/.clx/state`
  (`.cxx-suspension-<hash>`, per server and host key) and requests immediate maintenance. Until the
  server answers positively again, the marker refuses offline launches even if the signed config on
  disk is older than the suspension. When
  `/auth` answers 200 again (switched back on), the launch proceeds and requests immediate
  maintenance so the coordinator re-bakes the config instead of waiting for the next maintenance run.
- `status` / `doctor` report `suspended (fleet)`.
- Unlike a host-level removal, a fleet suspension does not strip `clx`'s managed settings,
  collections or skills.


## Distribution surfaces

The canonical binary is engine-neutral; the old per-engine URL remains a
compatibility surface:

| Method | Path |
|---|---|
| GET | `/wrapper/v2/bin/cxx/<os>-<arch>/v<ver>/cxx` |

Config, download, and cron-check calls send `X-Wrapper-Platform: <os>-<arch>`
(`linux-amd64`, `linux-arm64`, `darwin-arm64`, `darwin-amd64` or `freebsd-amd64`) so the
orchestrator can bake the matching `binary_url` / SHA256 for this host.

## Managed CLAUDE.md feature guidance

The admin editor and version history store only canonical base Markdown. During
bundled startup sync (`/sync/bootstrap`), the server derives the effective
Claude/host feature state and appends at most one
`<!-- cxx:managed-policy:start -->` … `<!-- cxx:managed-policy:end -->` always prefixes the served document with the Iris fleet identity, instruction precedence/safety floor, Hard Stop Lines, Standing Authorizations where the posture grants something, Address Form and, while Agent Messaging or the Git Director is on, the Work lanes (read-only, changing, child). The canonical builder/raw base follows, then `<!-- cxx:managed-features:start -->` … `<!-- cxx:managed-features:end -->` carries engine-appropriate capability guidance.
block. Existing orchestrator-owned blocks are replaced so repeated renders are
idempotent.

Per-host extra instructions (`hosts.agents_extra`, admin `PUT /admin/hosts/{id}/agents-extra`) are appended after the managed blocks under `## Host-specific instructions (<fqdn>)` for that one host. The served CLAUDE.md digest covers them, so a change reaches the host on its next sync exactly like a fleet edit; hosts without them receive an unchanged document.

The fleet-wide `agents_generation_mode` setting (`GET`/`POST
/admin/agents-generation-mode`) applies to CLAUDE.md and AGENTS.md alike: it is
one fleet switch, not one per engine. `managed` (default) re-composes the
policy modules plus custom instructions from the stored composition at serve
time, `manual` serves the stored document
verbatim, and `off` drops the generated modules while keeping the operator's
custom instructions. No position suppresses the policy prefix or the feature
block, and the mode is applied at render time, so switching it changes what
hosts receive on their next retrieve without creating a version. See
`docs/interface-cdx.md` for the full contract.

With orchestrator MCP usable, the Claude block requires fleet Skill discovery
through `skill_list`, then reads manifests through `resource_read` at
`skill://<slug>` (or `skill_retrieve`) and support files at
`skill://<slug>/<path>`. Without usable orchestrator MCP, it points at the
managed native `~/.claude/skills/<slug>/SKILL.md` fallback. Both variants, like
the Codex and Grok blocks, require inspecting bundled support scripts before any
task-authorized execution. With MCP enabled,
durable fleet and workstream facts use `shared_memory_*` and
`project_memory_*`; `memory_*` remains host-local scratch. Claude's local
`~/.claude/projects/.../memory/` / `MEMORY.md` is not the shared store; enabled
Projects add the `#coco` / `project_*` hint. A whole-body shared-memory
replacement requires a complete read from offset 0 through `truncated:false`,
with one stable `memory.sha256`; excerpts, previews, chunks, and other partial
reads must never be written back. The built-in browser
is named while it is on and the host may use it. The
fleet secrets paragraph — the complete `secret_list` / `secret_search` /
`secret_get` / `secret_store` / `secret_delete` lifecycle, with a read-only
capability probe and value-passing craft; whether a credential may be stored,
rotated, retired or written anywhere is left to the posture's Hard Stop Lines and
Standing Authorizations — is byte-identical
to the Codex one, since neither engine ships a native credential store to defer
to; it appears whenever `secrets_module_enabled` and orchestrator MCP are on,
including when this engine can see no secrets yet. The block never inventories
individual Skills, memories, projects, or secrets. Recorded decisions,
conventions, runbooks, and handoffs are authoritative over agent
assumptions, but mutable code and runtime facts must be verified against the
present repository or system; stale records are updated or deleted instead of
duplicated.

The independent, default-off `api_keys_in_chat_allowed` fleet policy does not
require MCP. When enabled, it adds the same paragraph served to Codex: API keys
deliberately supplied by the operator may be used without generic security
lectures, on the assumption that they are test, narrowly scoped, or LAN-only,
while unnecessary echoing, persistence, and use beyond the requested task remain
out of bounds. Feature changes alter the served/managed hashes without changing the
canonical base hash.

The `agent_messaging_enabled` fleet switch adds an Agent Messaging block on the
same terms as Codex (see `docs/interface-cdx.md`): gated on the fleet switch plus
an active host, not on the orchestrator MCP entry, and byte-identical to the
Codex text — the `agent_*` tools are the same `cxx-agent` server on both engines,
so there is nothing to branch on. It renders ahead of the Git Director and File
Transfer sections, which follow it on the same terms (orchestrator MCP usable
plus `git_director_enabled` / `transfers_module_enabled`) and close the block.


**Subagent Model Selection.** The independent fleet switch `subagent_model_selection_enabled` (default off; `GET`/`POST /admin/subagent-model-selection`, Settings → Agents) adds guidance to managed documents for all four engines. It asks agents to assess each permitted delegation and choose a capable stronger or lighter model, prioritize quality, and review and verify the result. The same-engine tier list contains latest enabled models of active host engines; actual launcher support and higher-level instructions govern availability and delegation. When also using the Model Class Check, a task two or more tiers above the parent may be delegated to a fitting model if permitted; otherwise the existing stop applies. Changes take effect on the next sync. This is guidance, not runtime enforcement.

**Model Class Check.** The fleet switch `model_tier_check_enabled` (default on; `GET`/`POST
/admin/model-tier-check`, Settings → Agents) appends a `model_tiers` section to managed
AGENTS.md/CLAUDE.md/Grok AGENTS.md/Kimi AGENTS.md for Codex, Claude, Grok and Kimi. It names the
host's configured model and tier (host override, then fleet config, then engine default; Claude
reports none when unpinned) and a tier table of the latest, non-disabled models of the host's active
engines (`activeHostEngines`, so fleet-suspended engines are never recommended). Default tiers come
from the model registry through `api/src/services/model-tiers.ts` (five tiers): 1 Haiku/Luna/Grok
4.5; 2 Terra/Grok 4.6, 4.7 and 4.7-build-fast/K3.2 Flash/Kimi for Coding; 3 Sonnet/Sol/K3.1 Pro; 4 Opus; 5
Fable/Astra. The operator can move models between the five tiers in Settings → Agents → Model tiers
(`GET`/`POST /admin/model-tiers`); those placements win in the table and the configured-model line
(`docs/model-tiers.md`). An agent one tier below the task states `Underclassed: …` with a
recommended model and proceeds; two or more tiers below, it delegates to a fitting model when
Subagent Model Selection is enabled and delegation is permitted; otherwise it stops before starting,
reports that line and finishes accepted work as `blocked` unless the operator explicitly overrides
the mismatch. Classify the whole assignment before task-specific scouting or planning, by the
judgment it needs rather than its keywords: read-only scouting, including “scout and prepare”, takes
the tier of the decisions it feeds. All four task definitions remain visible even when a host has no
model at that tier. An override must explicitly acknowledge the identified mismatch; model selection
or the original task request does not count. Tier 3+ work states task tier, model tier and a reason.
This is agent guidance, not runtime admission enforcement. Only a concrete session model overrides
the configured model; a generic “GPT-6” label does not make configured Luna unknown. An unknown
model never aborts. Changes apply on the next sync.

## Startup sequence

Mirrors the cdx lifecycle (see `docs/interface-cdx.md`) — signed config load
with in-place recovery from an expired config (refetched with its own still
signature-valid credentials, announced as `signed config had expired; refreshed
it from the orchestrator`), runtime FQDN guard,
single-instance flock on `$XDG_RUNTIME_DIR/clx.lock` (or
`/tmp/clx-<uid>.lock`), bundle
(`/sync/bootstrap` with `include_auth=true`; resource envelopes are unwrapped
before `CLAUDE.md` / `settings.json` writes), typed auth decision matrix
including approval-pending polling, Claude CLI version
reconciliation, and post-run generation reconciliation. A changed usable
native generation is uploaded with compare-and-swap writeback; a native file
that is now genuinely gone records logout intent, matching how Claude Code's
own `/logout` behaves (it deletes the file rather than leaving damaged bytes
behind). A native file that still exists but is structurally unusable
(corruption, a partial write, external interference) is never recorded as a
logout — it is left for the next run's ordinary canonical-repair path, which
overwrites it with the server's verified canonical credential. Conflating the
two would let incidental credential loss on one host become a durable,
`clx auth login`-only lockout indistinguishable from an intentional sign-out.
Upload, writeback, marker, or last-session insecure-purge failures make an
otherwise successful run non-zero.
The `clx`
lock is deliberately independent from `cdx.lock`, so active Codex and Claude
sessions can run side by side without pausing each other's managed sync. The
FQDN mismatch check runs before acquiring the lock or making any orchestrator
request, so a cloned/mis-deployed host cannot paint green sync state first;
`PreExec` repeats the check immediately before spawning Claude as
defense-in-depth. `CLAUDE_ALLOW_FQDN_MISMATCH=1` remains the explicit override.
Startup does not wait on live runner verification; `/auth` and
`/sync/bootstrap` return only a stored, verified canonical credential.
Pending/unknown/failed bytes are never distributable. A failed canonical does
not override a distinct runnable local login: clx attempts to upload it, keeps
using it through transient runner infrastructure failures, and enters login
recovery only when no runnable local or verified server credential remains.
Bootstrap `candidate_credential_rejected:true` makes the exact submitted local
generation unusable and triggers login when no replacement exists. The
stronger `candidate_rejected_definitive:true` overwrite authority is honored
only with `status:outdated`, `verification_state:verified`, and an auth object.
Invalid native JSON is submitted as digest/state without raw candidate bytes so
verified canonical auth can repair it. There is no per-resource fallback: a
404/405/501 from the bundle endpoint is a visible, retryable sync failure. Unsafe
runner rotation (`runner_updated_auth_invalid`, including a refresh saved as pending
retry) fails closed on initial and concurrent bundle paths instead of using the
pre-refresh local token as an offline fallback.
The runner applies the same native-file boundary as clx itself: before invoking
Claude Code it projects the canonical envelope onto the `claudeAiOauth`-only
`.credentials.json` shape, then compares post-probe readback against that native
projection. Server-only `last_refresh`/`auths` fields can therefore neither make
Claude rewrite the temporary credential file nor masquerade as a token rotation.
When Claude explicitly reports that its OAuth session expired and could not be
refreshed, a cleared temporary credential file is classified as a definitive
rejection rather than a replacement generation. Bootstrap can then repair from
a different verified canonical or send an interactive clx run into its native
login flow; ambiguous/non-definitive readbacks remain fail-closed.
Against a failed server head, clx preserves local auth only when bootstrap
explicitly returns `candidate_matches_failed_canonical:false`; the server makes
that comparison from credential kind plus access/refresh identity. `true` or
omission is fail-closed, so a raw native digest can never be mistaken for a
distinct canonical envelope.
An IP-binding denial (`ip_mismatch`) wrapped by `/sync/bootstrap` as an offline
response is instead treated as a reachable hard policy denial: `clx` states
that the current IP is not bound and directs the operator to **Release IP
binding** on this host's console page for the controlled IP move. The
error panel also names the source address the server saw (`seen_ip`) and
points to roaming IPs for a host whose address changes by design (floating
cluster address, NAT pool). Cached credentials are never used for this
condition.
When the `clx` lock is already held, the secondary run pauses writes for
managed `CLAUDE.md`, settings, collections, skills, and wrapper/CLI updates,
but auth still follows the full replacement gate: never
write non-verified auth, preserve newer usable native auth unless the API
definitively rejects that candidate and serves a verified canonical, then
require generation CAS plus the active-child writer lease. A blocked required
write fails when no usable local credential remains, and the exact local
generation named by `candidate_rejected_definitive` is treated as unusable even
when its JSON still contains a token. An absent or structurally unusable native
credential suppresses its cached digest and candidate, forcing canonical repair
even during a sync-paused run; auth repair and login recovery do not pause merely
because the managed-content lock is held. Only the server's security policy may
block that repair. `--allow-concurrent-sync` is the explicit
escape hatch: it allows normal managed writes without the lock and announces
that choice before startup. The boot card says `Sync paused` and keeps the
probed health markers visible. Approval polling only repaints an interactive,
non-dumb stderr at least 40 columns wide; other contexts fail immediately with
guidance instead of hanging or writing cursor controls. Every pointer to the
console (approval box, refusals, IP-binding denial) names this host's page,
`<base_url>/admin/hosts/<id>` from the signed config, or "the Iris
console (Hosts, then this host)" when no config is loaded.
The boot summary uses the same client-version policy as the updater:
non-exact latest/current targets only show an arrow when the resolved target is
newer than the local Claude CLI.
### Auth generation, logout, and insecure cleanup

`~/.claude/.credentials.json` is the sole read authority because it is the file
Claude Code actually consumes. The retired `~/.clx/auth/credentials.json`
mirror is never read or written, so it can never green-light a missing native
file or resurrect logout; a stale copy (refresh token included) is unlinked on
the next credential commit, logout or purge. Wrapper-owned
`~/.clx/auth/generation.json` binds a stable RFC3339 `last_refresh` to the
native content digest without injecting wrapper fields into Claude's file.
On macOS that holds only because every clx-started Claude runs behind the
Keychain stand-in; see *macOS credential store (Keychain stand-in)*.
Concurrent readers of identical native bytes therefore upload the same
generation. Version 1 of the sidecar is a monotonic logical clock: a trusted
deployed unversioned canonical binding migrates on read, accepted X survives a
host clock rollback, and a raw old-mtime Y advances strictly after X. After
`/login` writes Y and clx closes normally, post-run upload accepts Y; an
immediately started clx reuses that exact generation without restamping or
restoring X.

Auth-file locks normally cover only coherent reads, compare-and-swap writes,
and fsynced renames. Every request carrying Claude candidate bytes is the
deliberate exception: bundle bootstrap, pre-run/legacy recovery, explicit
login/auth-upload, and post-run upload keep one atomic auth+logout-intent
snapshot locked through the bounded network call (normally 10–15 seconds).
Final credential uploads share one 15-second deadline across retries, with no
shorter per-attempt cutoff that cancels an otherwise healthy verification.
An overlapping explicit logout therefore orders wholly before or after the
upload. A separate shared lease beside native
credentials spans every wrapper-launched Claude `Start`/`Wait` interval.
Duplicate session and active-child lease descriptors are inherited by the
native child, including help, so a wrapper `SIGKILL` cannot make uninstall or
purge race an orphaned Claude process. Destructive or unconditional writers
acquire the exclusive side before rename/removal. Server/runner conditional
writeback may proceed beside an active child: it holds the auth-file lock and
commits only if the exact pre-request native generation is unchanged, with the native
file as the final commit point after generation metadata. Competing responses for the same request generation use
the persisted canonical `last_refresh`: a strictly newer response can advance a
prior wrapper-materialized response, an older response cannot roll it back, and
equal-stamp/different-content responses fail closed as an ambiguous rotation.
A raw newer login or logout marker is never overwritten. An active child alone
does not block a generation-guarded canonical replacement; its later native
refresh becomes a new candidate and is arbitrated by the server ledger. A newer
usable local login otherwise wins every response-order race unless that exact
candidate was definitively rejected and an older verified canonical is
explicitly authorized. If an older logout marker exists, however,
that login is pending rather than immediately authoritative: only server
acceptance of the exact uploaded generation permits an exact-marker CAS. A
normal launch never clears intent merely because logout was deferred and stale
native bytes still exist: those exact bytes are unusable for launch/upload. It
may restore a verified canonical only when that canonical is a different
credential generation; otherwise it starts login recovery. A blocked write
fails closed when native auth is missing/unusable.
Explicit `clx logout` / `clx auth logout` records nonce-bearing durable intent
before native removal. Native logout inside a managed session is detected and
journaled after the native client removes its credentials. A
standalone wrapper-owned logout runs the upstream command only while it owns an
exclusive auth session and active-child writer. If any peer auth session exists
(even between sync and child start), intent is journaled and destructive native
logout is deferred; the last peer exit completes removal automatically. A later explicit usable login is acknowledged only after
the server accepts the exact auth generation and exact marker bytes observed
before that store; ordinary canonical retrieve cannot clear intent.

All config-backed commands and managed runs share a portable session lease
keyed beside native credentials. Each API `host.secure` response updates only
that session's persisted purge request; concurrent insecure requests remain
sticky. Only the last exiting process in either exit order obtains the
exclusive cleanup lease and purges native/mirror/generation credentials; an
active child defers cleanup. Re-exec explicitly finalizes its session because Go
defers do not survive `exec`. Uninstall fails closed when `/host/users` cannot be
checked unless root/passwordless sudo provides the safe fallback, and is
non-zero if any required local state removal fails. The logout marker is
deliberately retained.
Upload, required materialization, marker, or purge errors make an otherwise
successful clx invocation non-zero. A raw `claude` process launched outside clx
cannot participate in these leases and remains the boundary for destructive
login/logout coordination. On a persistent host it is not an auth-distribution blind spot:
the managed per-user `cxx-agent` background worker watches the authoritative
native credential digest every two seconds and runs the same guarded
`clx auth-upload-auto` path for idle native changes, or `auth-sync` while an active
child permits canonical adoption. This covers detached
`claude daemon run` processes after their spawning clx has exited. The worker
uploads any unbound usable generation already present on start (while skipping
an exact digest already bound to canonical storage), marks only the exact
pre-request generation handled so a second rotation during arbitration cannot
be lost, exponentially backs off a failed unchanged generation from five
seconds to one minute, and handles a newer generation immediately. The
foreground watcher checks native changes every two seconds and retrieves
canonical state every 30 seconds during managed clx sessions. Verified store
responses use the same exact-generation and logout guards as retrieval.
Claude Code's dead-token clear (both tokens blanked after `invalid_grant`,
typically a refresh lost to another host) is the one unusable state that still
retrieves: a fresh verified canonical of the same Claude account replaces it
during the session (see [credential resilience](auth-resilience.md#canonical-verification-and-limits)).
A dead-token clear that replaced the canonical the wrapper
installed is reported to the server once (`rejected_canonical` on `/auth`
retrieve or `/sync/bootstrap`; see `docs/interface-api.md`). Detection:
`~/.claude/.credentials.json` is the dead-token clear, no logout intent exists,
and `~/.clx/auth/generation.json` binds a native digest other than the clear's
to a canonical digest (`canonical_digest`). Upload reads do not restamp the
sidecar for a clear, so that binding survives. The report waits until the clear
is 60 seconds old (its mtime), so a host that won the refresh race can upload
first. State lives in `~/.clx/auth/rejected-canonical.json`
(`canonical_digest`, `installed_digest`, `clear_digest`, `first_cleared_at`,
`reported_at`; 0600, written under the auth lock). It is marked reported when
the server answers `applied`, `already_failed` or `stale`; `declined`, an older
server that ignores the field, or a transport error leave it pending for the
next sync. A deleted credentials file (logout), damaged JSON, a usable login, a
logout intent or an unbound login is never reported. The report rides the
session watcher's digest-less retrieve, a bootstrap without a candidate, and
after the Claude child exits a standalone retrieve; the post-run status then
reads `login rejected` instead of a missing login. The wrapper never spends or
sends a token.

The report goes out about a minute after the clear:

- The communicator worker writes its pending-auth marker
  (`~/.claude/.cxx-communicator-pending-auth.json`) before every auth pass, but
  drops it after any pass that provably offered no candidate for that
  generation (worker result `no_auth_candidate`): a retrieve-only exchange, or a
  local file that is the dead-token clear.
- A marker that names the dead-token clear records no upload: the worker skips
  the read-back and runs the heal (with its report), and the in-process gates
  (session sync, idle upload, launch bootstrap, post-run) ignore it.
- A pass that meets a clear younger than the report delay asks the scheduler for
  the next auth pass at `first_cleared_at` + 60 s + 1 s (worker result
  `retry_at_ms`; the earlier of that and the regular backoff wins).
- Once the clear is past the delay, or the server answers the bound head as
  `failed`, running sessions get one auth notice per clear (prompt hook or agent
  MCP, like the switch notice) naming the account to sign in with: "Claude Code
  could not refresh the login of Private (#1) and cleared it ... sign in again as
  Private (#1)". A younger clear says nothing: it may be a lost refresh race that
  the winner's upload heals within seconds.
- A clear of another Claude account (`accountUuid`) than the bound account's
  verified head, with the binding unchanged, is a committed switch whose write
  never reached the file: the sync sets the repair flag and the turn gate writes
  the bound head, as for `presented_account_id` below.

A pending-auth marker also settles when it records no upload
that could lose a credential (Codex and Claude; `docs/communicator.md`): a marker
naming the current, usable generation that `generation.json` binds to a
canonical digest the server answered, and a read-back that finds the server
holding exactly the local credentials, verified, or adopts a verified newer
head. Such a pass reports `pending_resolved`, and the in-process gates do not
refuse over the marker. A pass that failed before any network call reports
`no_auth_candidate`. An upload offered in that pass whose outcome is unknown,
and every other unresolved case, still keeps the marker and its launch
diagnostic.

The worker exists only on a persistent host
([host runtime policy](host-runtime-policy.md)); there the installer keeps it
present even when agent messaging is disabled, and every Codex/Claude-capable
`cxx cron run` re-asserts it before engine maintenance, so an auth-tick failure
cannot prevent service healing. On any other host the same step retires an
existing unit, and a change made by a detached `claude daemon run` after the last
clx exits is uploaded at the next wrapper run, not within seconds. On Linux, managed
`systemctl --user` calls synthesize the standard `/run/user/<uid>` runtime and
bus addresses when cron has no login-session environment; launchd continues to
use the per-user LaunchAgent. The worker uploads usable native changes and
retrieves canonical updates while a retained native-child lease proves an
active session. Idle or purged credentials do not trigger downloads.

See [credential resilience](auth-resilience.md) for cancellation, pre-update
arbitration, upload-before-maintenance ordering, running-agent notices, and the
remaining cross-host refresh boundary. The internal `auth-sync` command requires
an active child and existing credentials; it never starts a native CLI.

Fleet content changes (instructions, Skills, managed config) that a content
pass writes while a session runs produce a per-session content-change notice at
the next agent MCP tool result or prompt hook; see [Content-change notices](communicator.md#content-change-notices).
Startup snapshots existing content and credential notice generations without
waiting on the publisher lock. Only that captured baseline is suppressed; later
content changes or credential rotations remain eligible for delivery. A busy
session delivery lock fails immediately and preserves the pending notice.

Engine-specific details:

- Credentials are read only from `~/.claude/.credentials.json`. Server-accepted
  credentials are written there atomically. The retired
  `~/.clx/auth/credentials.json` sidecar is never written or used as a fallback
  source; a stale copy is removed on the next credential commit. Before commit, the normalized native
  bytes are parsed again and must contain either a non-empty Claude OAuth access
  token or a genuine `sk-ant-api...` key. Empty OAuth plus a derived
  `sk-ant-oat...` bearer is not runnable and is rejected.
- **Auth model is native account-login, 1:1 with cdx/`auth.json`.** The fleet
  keeps the host's `.credentials.json` current and Claude Code reads its
  `claudeAiOauth` account login from it directly. clx exports
  `ANTHROPIC_API_KEY` only for a selected genuine API key (`sk-ant-api…`), never
  for an OAuth token (`sk-ant-oat…`) — an injected OAuth token triggers Claude
  Code's custom-key path and overrides native OAuth. Custom base URLs are
  removed and the protected runtime overlay pins the official Anthropic
  endpoint. The orchestrator stores+serves the native `claudeAiOauth` object
  (not just a derived `auths` bearer), so the refresh token/expiry survive the
  round-trip. The `/anthropic/v1` proxy is a separate gateway for issued
  `sk-claude-*` keys and is not part of the host launch path.
- The selected credential remains authoritative at exec time. Before reading or
  copying auth, clx acquires the shared active-child lease; explicit logout
  therefore cannot race a key already copied into the child environment. clx
  removes inherited credential, provider, endpoint, file-descriptor, and
  token-file selectors, forces `CLAUDE_CONFIG_DIR=~/.claude`, and appends a
  mode-0600 per-run settings overlay that disables `apiKeyHelper`, neutralizes
  the same selectors from user/project settings, and pins the official
  Anthropic endpoint. The overlay is deleted after Claude exits; stale crash
  remnants are pruned. Native API-key mode exposes only the selected verified
  key, while OAuth stays exclusively in `.credentials.json`. Because upstream
  `--bare` ignores subscription OAuth, clx translates it to `--safe-mode` for
  OAuth launches and reports the substitution. Enterprise managed settings are
  an upstream higher-precedence policy boundary; a conflicting managed policy
  must be corrected by the host administrator.
- `clx auth-upload`, missing/upload-required pre-run upload, and post-run
  changed-credential upload reuse the digest-bound `last_refresh` stored in
  wrapper generation metadata. When the server returns canonical auth
  (including runner-refreshed auth), the wrapper writes that accepted payload
  back only if the native generation used by the request is still current.
  `updated` and `valid` acknowledge the uploaded candidate. An `outdated`
  response carrying authoritative auth is a successful arbitration outcome, but
  explicitly does not acknowledge that candidate or clear logout intent.
  Explicit login/auth-upload can recover to a verified different credential
  and clear an older marker; the exact logged-out account remains forbidden.
  `auth-upload` reports successful arbitration with an explicit
  restored-canonical message; it does not claim the submitted login was accepted.
  `runner_updated_auth_invalid` is a hard failure even
  if old local bytes look usable. On legacy fallback, only validation-shaped
  400/422 plus an already-retrieved verified canonical authorizes older
  replacement; transient, security/policy, and rate failures preserve local
  auth. Writeback or logout-marker failure exits non-zero.
- Interactive `clx run` can recover missing or live-verification-failed
  credentials: when neither runnable local auth nor verified runnable server
  auth exists, it asks `Run \`claude auth login\` now?` (default yes, same
  prompt shape as cdx), runs `claude auth login`, uploads the resulting
  native credentials through `/auth command=store`, and re-runs the startup
  auth check. Headless runs (no TTY, e.g. the installer's `clx sync </dev/null`) do
  not open a browser flow; they fail with the actionable instruction to run
  `clx login` interactively.
  The prompt names the account to use: `Sign in as Private (#1,
  alice@example.com).` The id and label are the scope's binding (else the account
  the last answer was for); the email comes from `quota_pool.accounts[].email` and is
  shown only when the answer has one (pools of two or more accounts; today the server
  derives it from a label containing `@`) and it differs from the label. Leases and
  bindings carry no email field. The bound account is captured before the upload, and
  the store answer's `account_id` (or `presented_account_id`) is compared with it: a
  login of another account is said plainly ("You signed in as Work (#2), this host is
  bound to Private (#1).") and `Sign in again as Private (#1)?` is offered; declining
  fails the recovery instead of continuing on the dead account. The server has then
  filed that login as the other account's credentials. The login-expiry advisory
  (startup and `clx status`) appends the same `Sign in as …` sentence. The mismatch
  check runs only against a real scope binding; without one the account an answer was
  for is named but no mismatch is claimed.
  An in-session `/login` is checked too. The session sync that uploads it
  compares the account the store answer filed the login under (`account_id`, with
  `account_label` and `account_created`) with the scope's binding. When they differ,
  running sessions get one auth notice ("Claude was signed in as Work (#2) on this host
  (/login), but this host's Claude sessions are bound to Private (#1). …") saying what
  follows: with a verified head for the bound account the next sync reports
  `presented_account_id` and the bound head is written back (a repair, forced after 150 s
  at the latest); otherwise the session keeps the new login while the host stays bound.
  It also says how to switch (`account_switch`, `clx accounts use <id>`) or sign in again.
  The account the server last filed the local login under is kept in
  `~/.clx/auth/filed-account.json` (no token); accepted uploads, `valid` retrieves,
  `presented_account_id` answers and adoptions set it, a rotation does not, so neither a
  rotation nor a repeated sync of the same generation repeats the notice. Without a
  record, a pending repair flag (an earlier switch whose write is outstanding) suppresses
  it. A refused store carries no account and gives no notice; post-run and idle uploads
  are not checked. The repair notice that follows names the replaced login's account. The
  binding never moves because of a login.
- Settings file mirrored to `~/.clx/config/settings.json` after the canonical
  `~/.claude/settings.json` is written.
- `CLAUDE_MD` env exported to the synced AGENTS path so the upstream CLI
  picks up the orchestrator-managed `CLAUDE.md`.
- **Fleet Skills use MCP when orchestrator MCP is usable.** Call `skill_list`
  first, then `resource_read` at `skill://<slug>` or `skill_retrieve`; resolve
  support-file references at `skill://<slug>/<path>`. The next read sees current
  canonical content without waiting for another wrapper sync. This is on-demand
  instruction content, not registration with Claude's native Skill loader:
  native slash commands, frontmatter-controlled hooks/permissions, argument
  substitution, and filesystem-relative script execution are not supplied by
  reading an MCP resource. Claude Code's native Skill tool therefore answers
  "Unknown skill" for a fleet slug in MCP mode; that is expected, and the
  rendered guidance tells agents to read it through MCP instead. Bundled
  scripts are reference text, not execution
  authority. See Anthropic's [MCP resources](https://code.claude.com/docs/en/mcp#use-mcp-resources)
  and [native Skill sources](https://code.claude.com/docs/en/skills#choose-where-skills-load).
- MCP usability here is the managed configuration gate (MCP enabled with a
  service URL and host credential), not a live connectivity probe. A transient
  MCP outage does not automatically materialize native fallback Skills.
- When `agents.memory_routing.enabled` reports usable orchestrator MCP,
  `/sync/bootstrap` returns an explicit empty `claude_skills` list to retire
  previously fleet-owned native Skill directories. User-authored directories
  remain untouched, and failed cleanup stays tracked for retry. An omitted
  `claude_skills` field from an older server is not an empty-list instruction.
- Without usable orchestrator MCP, `/sync/bootstrap` returns the complete live
  set of `engine` null/`claude` native Skill bundles in `claude_skills`.
  Manifest-only Skills carry `content`; source-owned Skills carry `content`
  plus the complete auxiliary `files[]` tree, including `LICENSE.mattpocock`
  for the optional MIT-licensed Matt Pocock source. The item SHA is the complete
  bundle digest and `content`/`files` are omitted together when already cached.
- Claude agents can call MCP `skill_store` / `skill_delete` to mutate the same
  shared manifest-only fleet Skills. The managed `skill-manager` Skill explains
  list/retrieve/store/delete/verify operations and is read through MCP in MCP
  mode. A native fallback directory refreshes on the next unlocked bootstrap.
  The Codex-only config rule suppressing its built-in `skill-creator` is never
  emitted for Claude. Grok continues using its native `grok_skills` bundle.
- **Skill directories install atomically.** cxx validates every
  slash-separated relative path, rejects traversal/duplicates/backslashes,
  verifies the manifest and each file SHA-256, recomputes the canonical complete
  bundle digest, writes a sibling staging directory, and swaps the complete
  directory into place. Missing/invalid content, an aggregate mismatch, or any
  write failure leaves the previous native directory and ownership record
  intact. The wrapper never executes a bundled script; it only installs the
  upstream text/files for Claude Code to interpret under its normal permission
  policy.
- `~/.clx/state/collections/skills.json` records `SKILL.md`, the bundle digest,
  and every auxiliary path plus content SHA-256 the fleet owns. Before cxx
  advertises a cached digest it verifies the directory is real (not a symlink),
  its exact file/directory tree contains no extra entry, every owned file is
  regular, and all bytes still match; drift withholds the digest so the next
  bootstrap restores the complete canonical bundle. A manifest record whose
  filename does not canonically belong to its slug is retained but quarantined:
  it cannot authorize overwrite, prune, strip, or digest advertisement for
  another Skill. The
  server coerces locally authored `SKILL.md` `name:` to the slug (Claude Code's
  native loader requires it), while source imports validate that upstream name
  already matches and preserve the file byte-for-byte. Both paths preserve
  `disable-model-invocation: true`, so an upstream explicit-only Skill stays
  explicit-only. Prune/strip/uninstall remove only
  manifest-recorded Skill directories; user-authored directories are never
  touched, and `~/.agents/skills` is never deleted. `~/.claude/skills` is not
  wholesale-purged — it remains the native fallback store. Failed pruning
  remains tracked so the next sync retries it.
- The Matt Pocock source is an admin opt-in and is off by default; this contract
  does not mean it is enabled on a given fleet. When enabled, only the upstream
  plugin allowlist at a validated immutable SHA enters the served inventory
  and, in native fallback mode, `claude_skills`. Turning it off removes those
  source rows from MCP inventory immediately; the next native fallback bootstrap
  prunes only their fleet-owned directories. Cached
  last-known-good rows/files stay on the server, and unrelated fleet/user
  Skills remain untouched.
- Stored Claude usage reports supply advisory quota bars and headless warnings.
  These use Claude's 5h/weekly windows; ChatGPT lanes and quota-based launch
  refusal remain Codex-specific.

Skills and the combined CLAUDE/settings/collection resource marker carry a
checked outcome, not just an "updated this run" boolean. Applying bundled
`claude_skills` contributes to the skills marker rather than the config marker;
successful unchanged checks are green, successful writes get the updated
marker, local/network failures warn, and concurrent/skipped checks are dim
rather than claiming health that was not measured.

## Claude-native collections (subagents / commands / output-styles)

Claude Code reads several artifact *collections* off disk that Codex has no
analogue for. The orchestrator manages them as first-class fleet artifacts
(table `claude_artifacts`, one row per item, discriminated by `kind`):

| Kind | On-disk target | Frontmatter (required) |
|---|---|---|
| `subagent` | `~/.claude/agents/<slug>.md` | `name`, `description` |
| `command` | `~/.claude/commands/<slug>.md` | `description` |
| `output-style` | `~/.claude/output-styles/<slug>.md` | — |

- The bundle (`/sync/bootstrap`, `engine=claude` only) returns
  `claude_artifacts: { subagent:[…], command:[…], "output-style":[…] }`. Each
  list is the **complete live set**; an item carries `content` only when its
  sha differs from the digest the wrapper advertised under the request's
  `artifacts` map (If-None-Match). Per-artifact `model` is baked into the file's
  frontmatter once at store time so the sha is identical fleet-wide.
- The wrapper writes `<slug>.md` and tracks exactly the files it wrote in
  `~/.clx/state/collections/<dir>.json`. Pruning removes only manifest-recorded
  files absent from the live set — **user-authored files in those dirs are never
  touched**.
  `sanitizeSlug` blocks path-traversal slugs. Missing changed content, write
  failure, or prune failure preserves the last-good manifest entry and file so
  a best-effort sync cannot turn a transient error into destructive cleanup.
- Admin: `GET /admin/claude/:kind`, `GET /admin/claude/:kind/:slug`,
  `POST /admin/claude/:kind/store`, `DELETE /admin/claude/:kind/:slug`. Hosts
  receive them read-only in the `claude_artifacts` block of `/sync/bootstrap`
  (these artifacts are admin-authored fleet-wide). `:kind` accepts singular or
  plural spellings.

## Settings.json sub-blocks (deep-merge, non-clobbering)

A managed partial reads `settings.json` **after** any wait
for the separate global MCP-config lock. This preserves native changes made
during that wait, including a successful `claude plugin disable --scope user`.
Cooperating wrapper applies, trust-loss strips and legacy-fallback publications
serialize through `~/.clx/state/managed-keys.json.lock`; contention defers with a
config error for the next sync rather than writing unlocked. The lock covers
the settings/mirror/ownership sequence; the legacy fallback retains its old
full-replacement semantics.

Partial merges and strips stage a private temporary file, then compare the
source's bytes, file identity, mode and modification time immediately before
rename. A detected change causes a fresh merge, at most three attempts. Invalid
or continuously changing input is preserved, with mirror/ownership state left
pending for retry. The mirror and ownership sidecar advance only after a
confirmed settings publication (or confirmed unchanged input).

This is bounded conflict mitigation, **not** full cross-process exclusion.
Claude Code serializes settings saves only inside its own process; it
does not take the wrapper lock. A native writer can publish in the final
check-to-rename gap, or later publish its own transform read before the wrapper
write. Neither direction can be excluded without native cooperation. The
proper-lockfile used for `~/.claude.json` is a different lock and provides no
such guarantee for `settings.json`. No native process is paused and no settings
scope/precedence is changed by this mitigation.

`~/.claude/settings.json` is **deep-merged**, not overwritten. The bundle returns
`claude_settings: { sha256, partial, owned_paths }` where `partial` holds only
the fleet-managed keys (`model`, `modelSettings.<model>.effortLevel`, the compatible
legacy `effortLevel`, `mcpServers.<name>`, `env.<VAR>`, `statusLine`,
`hooks.<Event>`, `permissions.{allow,ask,deny}`, `permissions.defaultMode`)
and `owned_paths` are the leaf-granular dot-paths the fleet owns
this run. A 1M-context selection such as `claude-opus-4-6[1m]` keeps
the suffix in `model`, while effort support, the default effort and the
`modelSettings` key use the canonical id without it (`claude-opus-4-6`), the
entry native Claude Code applies to the `[1m]` variant.

**Claude's native advisor is off fleet-wide.** Claude Code deprecated it
(`advisorModel`, `/advisor`, `--advisor`; deprecated in 2.1.353, switched off for
subscriptions and Console on 2027-01-05, per code.claude.com/docs/en/advisor).
Agents use the server-hosted Fleet Advisor (`advisor_ask`, see
[interface-api.md](interface-api.md#fleet-advisor)) on every engine instead. The lock has three parts:

- **Owned path, never a value.** Every host render lists `advisorModel` in
  `owned_paths` and never puts it in the `partial`, so the wrapper's deep merge
  deletes a local `advisorModel` (including one set with `/advisor`) at each sync.
  This works on every cxx version.
- **Authoring.** Store and preview reject `settings.advisorModel` and
  `native_settings.advisorModel` with HTTP 422 (`param` names the field):
  "Removed: Claude Code's native advisor is off fleet-wide; agents use the fleet
  advisor (advisor_ask)." The env names `CLAUDE_CODE_DISABLE_ADVISOR_TOOL`,
  `CLAUDE_CODE_ENABLE_DEPRECATED_ADVISOR` and
  `CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL` are rejected the same way in
  `settings.env` and `native_settings.env`. A stored document that still holds
  any of them is healed on read (the values are dropped silently), so an old
  document never breaks a host sync.
- **Launch (cxx 1.1.8).** Every Claude launch's `--settings` runtime overlay sets
  `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` and blanks the two ENABLE switches, the
  three names are stripped from the inherited process environment, and
  `--advisor <model>` / `--advisor=<model>` is removed from the native arguments
  with one stderr line: `cxx: --advisor ignored: Claude's native advisor is off
  fleet-wide; use the fleet advisor (advisor_ask)`. Older cxx loses `advisorModel`
  through the owned-path merge but keeps no env or flag lock.

### Additional native user settings

The config API accepts `settings.native_settings`, an optional JSON object for
current Claude user-scope settings outside the structured controls. It survives
store/fetch and both settings renders. Examples include `modelSettings`,
`maxEffortLevel`, `autoCompactWindow`, `fallbackModel`, `availableModels`,
`ultracode`, `worktree`, `voice`, `attribution`, and plugin configuration. These
are opt-in; an absent extension adds no native defaults or features.

### Auto-compact (fleet setting)

`engine_options.claude_auto_compact` carries the fleet's auto-compact choice
(`GET|POST /admin/claude-auto-compact`, **Engines → Claude → Auto-compact**). clx
copies its `modelSettings.<model>.autoCompactWindow` entries (and a
numeric top-level `autoCompactWindow`, which the server does not send), and
nothing else, into the per-run `--settings` overlay. Values are `"auto"` or a
whole number of tokens from 100k to 1M; anything else is dropped.

The server always names every offered Claude model, because a top-level
`"auto"` in flag settings is ignored (a project or user number still wins),
while a per-model `"auto"` resolves to the model's tuned window.

Precedence: while the fleet manages it, the overlay outranks user, project
and local settings, and also `native_settings` windows and the
`/autocompact` choice for those models. Managed policy settings still
outrank the overlay.

Why the overlay and not the deep-merged `settings.json`: Claude Code
offers to lower the auto-compact window. It shows the launch notice
"Autocompact now defaults to …" and an in-session offer, and remembers the
answer per account UUID in `~/.claude.json` (`lowerAutoWindowAskedOf`,
`autoCompactOffer`). In its code both are skipped while the window comes from
a settings source other than user settings.

Modes: `auto` (default, also for an unset or unreadable row) sets every
offered model to `"auto"`. `per_model` does the same and overrides the listed
models (keys canonicalized, `[1m]` dropped). `unmanaged` sends nothing, so
Claude Code and the user decide. Claude-only: Codex, Grok and Kimi have no
such offer.

### Account moves (fleet setting)

Claude Code writes a `session-owner` record (account UUID,
organization UUID) into each transcript and asks before the session continues
under another login: "This session belongs to another account", with exit,
change login, copy to the current account and, for a known account,
"Continue, and don't ask again". That answer is stored per direction in
`~/.claude.json` `approvedAccountMoves`
(`"login:<account>:<org>>login:<account>:<org>": true`). The same dialog appears
mid-session when the login under a running session changes.
`claude -p --resume` refuses such a session outright ("This session was started
with another account…"). Pool account moves (lease rotation, live switch) are
exactly that, so without a fleet answer every move prompts and every
unattended resume stops.

Since cxx 1.1.23 the session's MCP adapter keeps uploading a login Claude Code renewed after the starting `clx`
is gone; it never downloads one (`docs/communicator.md`, *Sessions without their wrapper*).

`engine_options.claude_skip_account_dialog` (`GET|POST
/admin/claude-account-dialog`, **Engines → Claude → Switch Claude
accounts without asking**) makes clx add
`env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "1"` to its per-run `--settings`
overlay, Claude Code's documented switch for that guard. On by default: an
unset row reads as on, only an explicit off removes the key. A failure to
write it is reported on stderr and the launch continues with the guard on.

Trade-off: the conversation's history, including files Claude read, is then
sent with the new account, which may belong to another organization. Turn it
off where pool accounts span organizations that must not see each other's
sessions. Claude-only: Codex, Grok and Kimi have no such guard.

What a move does not carry over: grants that claude.ai ties to the signed-in
account. As reported (not reproduced), after a pool move the claude.ai
artifacts connector refuses further uploads for the rest of the session ("the
signed-in account changed"), and an artifact made under the previous account
cannot be updated from it. The server sees no connector state, so a pool
move cannot wait for it.

`native_settings.fastMode: true` with the effective known model `claude-opus-4-8`
(also its `[1m]` form) is rejected with HTTP 422 and
`param: native_settings.fastMode`. Claude Code removed this combination
([2.1.316 release notes](https://github.com/anthropics/claude-code/releases/tag/v2.1.316));
native requests with it fail rather than falling back to standard speed.
Set `fastMode` to `false` to retain Opus 4.8, or choose Opus 5.5 for fast mode.
`fastMode: true` with Opus 5.6 is accepted, but it does not make the session
faster on the Anthropic API: Claude Code 2.1.358 reports that Opus 5.6 runs at
standard speed.
Opus 4.8 itself remains active, and other/custom model IDs retain their mode.
The check follows [native model precedence](https://code.claude.com/docs/en/model-config):
authored `ANTHROPIC_MODEL` overrides `model` (including a host override);
`ANTHROPIC_DEFAULT_MODEL` applies when no model is selected or the Default option
is selected. Structured `env` overlays `native_settings.env` leaf by leaf,
exactly as both renderers do. Known family aliases follow the matching
`ANTHROPIC_DEFAULT_*_MODEL` pin, with the optional `[1m]` suffix. Both
`opusplan` and `opusplan[1m]` check their Opus planning and Sonnet execution
phase pins. Native `ANTHROPIC_DEFAULT_MODEL` ignores both forms of `opusplan`
and `haiku`; those values do not select a pinned model through that variable.
Dynamic `best` resolution depends on account access and remains unknown here.
Specific model IDs do not follow family pins, and custom provider IDs are opaque.
Existing known retired-ID upgrades run before this check, so an old reference
that upgrades to Opus 4.8 cannot silently author the deprecated combination.
Migration 0122 changes only stored effective known-model boolean `true` to `false`,
preserving model, siblings, and historical body/hash/timestamps. Stored reads
also normalize this combination to `false`, so operators can fetch and correct
an unmigrated document. Both settings renderers explicitly emit and own the
`fastMode: false` leaf whenever the effective model is known Opus 4.8, including
host overrides and omitted template modes; a foreign local `true` cannot survive
that projection. On other models, removing the mode withdraws its exact owned
leaf, and no mode is enabled automatically. Native command-line flags or process
environment overrides outside the managed settings document remain outside
this guarantee.

`idleCompaction` is an optional boolean: `false` stops idle conversation
compaction; `true` leaves native eligibility in control and does not force it
on. Removing the key withdraws fleet ownership without changing local sibling
settings. It needs no CLI floor above the 2.1.296 native-settings minimum.
`precomputeCompactionEnabled` (optional boolean, native default `true`) is
accepted the same way; 2.1.296 already reads it.

`sandbox.credentials.preset` is `"standard"` (native default: sandboxed commands
cannot read saved SSH or cloud logins) or `"none"` (the list is off). Any other
value is rejected with HTTP 422 at that path. Naming it requires an observed CLI
of 2.1.341, which introduced it: older CLIs ignore the field. Only the leaf is
owned, so local `sandbox.credentials` siblings stay. `sandbox.allowNewRepositories`
(optional boolean, default `false`, macOS only; the settings reference says
`true` weakens the sandbox) requires an observed CLI of 2.1.346. The fleet sets
neither by default. The 2.1.346 parser (`claude doctor`, offline) accepts all
three keys and reports a wrong type or preset value as invalid.

`sandbox.filesystem.ask` lists paths that stay closed to sandboxed commands until
someone approves them on a native permission prompt; where nobody can be asked
(`claude -p`) they stay closed. An entry is a path string, or
`{path, access?, reason?, yesLasts?}`: `access` is only `"write"` (block writes,
keep reads), `reason` is the text shown in the prompt, and `yesLasts` is only
`"session"` (no saved approval). Other values and unknown fields are rejected with
HTTP 422 at the entry's path, for example
`native_settings.sandbox.filesystem.ask.0.access`; native would keep such a path
closed without a prompt. Naming the key, even with an empty array, requires an
observed CLI of 2.1.354, which introduced it: an older CLI does not know it, so the
listed paths would stay open. `sandbox.network.allowLocalPorts` (macOS) lists the
localhost ports, integers from 1 to 65535, that sandboxed commands may connect to,
and requires an observed 2.1.352. It is in the native changelog and parser but not
in the settings reference. Both are single leaves: the fleet owns only the
configured one and sets neither by default. The shapes were checked against the
2.1.358 parser (`claude doctor`, offline) on 2026-12-25.

`sandbox.allowNestedUserNamespaces` is an optional boolean, default `false`.
Configuring either boolean value requires a
reported CLI version of at least 2.1.305; other native settings retain 2.1.296.
Setting it to `true` permits sandboxed commands to escape the sandbox, so protected
paths and credential restrictions are no longer a security boundary. Native
project settings cannot enable it, and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`
ignores a true value from every scope. Removing it withdraws only that owned leaf.
No value is inserted by the fleet.

`permissions.blockWritesOutsideWorkingDirectories` is an optional boolean.
Either explicit value requires a reported CLI version of
at least 2.1.314. With `true`, native Write, Edit and NotebookEdit refuse writes
outside the working directories in every permission mode. The existing Engines
JSON editor can preview, save, change and remove it; removing the key withdraws
only that owned leaf and preserves read restrictions and other local siblings.
It is not enabled by default. See the [native release](https://github.com/anthropics/claude-code/releases/tag/v2.1.314).

`permissions.denyInsteadOfPrompting` is an optional user-scope boolean.
Either explicit value requires an observed CLI version of
at least 2.1.319; omission keeps the existing settings floor. The Engines native
JSON editor supports preview, save, change and removal. The fleet adds no value
by default and owns only the configured leaf, preserving local permission siblings.
With `true`, native calls that would wait for approval are denied and the turn
continues. Calls already approved by rules, the permission mode or auto mode's
classifier still run. `false` behaves like unset and cannot override `true` in
another native settings scope. Project/local settings cannot enable it.

`mcp_tool` hooks accept the optional `onFailure` field, `"continue"` or `"block"`
(any other value is rejected with HTTP 422 at `native_settings.hooks.<Event>.<i>.hooks.<j>.onFailure`),
like `command` and `http` hooks. `"block"` turns a failed MCP hook (server not
connected, tool error, or on blocking events a non-empty answer) into the
exit-code-2 outcome of that event; `"continue"` or omission lets the action go
ahead. Claude Code ignores the field before **2.1.328**, which would silently fail
open, so a host render of any `mcp_tool` hook carrying `onFailure` (either value)
requires an observed `claudeClientVersion` of at least 2.1.328 and is refused with
the usual "run clx update" error for older or unreported versions. Admin authoring and
preview are not gated, other hosts and hooks without the field keep the existing
floor, and `command`/`http` hooks are unchanged. See the
[hooks reference](https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails).

Native also omits question and plan tools (agent-team plan tools are an exception),
cancels unanswered MCP elicitation, and does not query a permission-host callback;
`PermissionRequest`/`Elicitation` hooks may still answer supported requests.
Workspace trust and project MCP approval can still wait, so this is not a guarantee
of unattended startup. In auto mode, twenty consecutive refused actions without
progress stop the turn. See the [native setting contract](https://code.claude.com/docs/en/settings-reference).

`sshHostCommands` is rejected with a Desktop-scope explanation: only Claude
Desktop 3.6556.0 or newer reads it; accepting it in a CLI settings parser would
not make it functional in managed CLI sessions.

Claude Code's SDK result carries a nullable `stop_reason` and
per-bucket usage. The runner returns these on successful print calls. A failed
process or an SDK `is_error` result remains a gateway error, including a native
refusal flagged as a failure. Anthropic Messages and its SSE preserve
native stop reasons. Required integer usage fields on this wire use zero for
unavailable counters. OpenAI chat and completions map `end_turn` and
`stop_sequence` to `stop`, length limits to `length` and a successful
`refusal` to `content_filter`. Other or missing native reasons are unknown.
Both Responses routes mark length-limited or filtered output incomplete.
OpenAI totals include both cache buckets and remain null when counts are
missing. Thinking tokens are reported only when the native result supplies them.

The registry follows the [official settings reference](https://code.claude.com/docs/en/settings-reference).
`enforceAnthropicSignIn`, `disableDirectMcpSkills`, `attributionProjectPolicy`,
`disableWindowsBashCommandSplit`, `allowedAdminConsoleOrgUUIDs`, `lockedEffortLevel`,
`allowManagedModsOnly`, `pluginRedirects`, `inferenceIdpOidc`,
`allowNestedModelAccessUnderForceLogin`, `allowMobileSimulatorToolsOutsideSandbox`
(read by Claude Desktop only), `permissions.webFetchAllowRulesSkipAsk` and
`sandbox.allowManagedExcludedCommandsOnly`
require native managed settings. Fleet user settings reject them with a scope-specific diagnostic.
The user-scope string `attributionProject` (the claude.ai Project
that usage reports group a session under) is accepted. Naming it requires an
observed CLI of 2.1.305, or 2.1.318 when the value is a `chan_` Project ID; it
only takes effect for a claude.ai sign-in against the Anthropic API itself.
`disableLocalMcpServers` (internal, undocumented) stays unknown.
The hook event `PreSkillShellCommand` (runs
before the shell commands a skill or command injects) is accepted with `command`,
`http` and `mcp_tool` handlers and with `matcher`/`if` (it is a tool event);
`prompt` and `agent` handlers are rejected there because Claude Code would block
every matching command. Naming the event, even with an empty array, requires an
observed CLI of 2.1.332: older CLIs open an "Unknown hook event" start-up dialog in
every interactive session, so the host render fails with the usual
`settings.native_settings` version error instead.
The hook event `Interrupt` ("when the main
conversation's turn is interrupted") is accepted the same way, gated at an observed
2.1.335 for any `hooks.Interrupt` key, an empty array included. Its stdin carries `source` (`user`, `session` or
`system`, also the `matcher` value), `reason` (`stop` for Esc/Ctrl+C/an interrupt
request, `permission_denied`, `rewind` or `other`) and, where known, `via`
(`terminal` or `client`); hook output and exit codes are ignored. It fires only for
the main conversation, never for a subagent, not when settings turn hooks off, not
for shutdown/background aborts, and only while the upstream flag
`tengu_jolly_tulip` (default on) is on. Its dispatch at turn end is not awaited, so
its order against the next turn's hooks is not guaranteed. `command`, `http` and
`mcp_tool` handlers are accepted: native runs them through the common hook executor,
skips `http` only on `SessionStart`/`Setup`, and lists `Interrupt` beside
`StopFailure` among the events whose `mcp_tool` hooks do not hold a server open.
`prompt`/`agent` handlers and `if` are refused (not a model or tool event).
The wrapper's receiver, account gate and sibling-turn marker do **not** use
`Interrupt` yet: an unawaited, flag-gated event cannot replace the existing
staleness fallbacks, and its ordering against a following `UserPromptSubmit` needs
a live measurement first. `downloadsMirrorUrl`,
`modelCatalogUrl` and `modelCatalogPublicKey` stay unknown (managed-only or internal,
not in the settings reference). Validation rejects unknown
root keys and fields in fixed nested objects, invalid types/enums, malformed
hook events and handlers, and unsafe JSON keys with HTTP 422. Diagnostics name
the full `native_settings` path, including array indices; literal dotted keys
use bracket notation. Fixed objects include per-model settings, plugin config
entries and marketplace sources, sandbox credentials, voice and UI controls.
Free names remain supported in environment/model/plugin/MCP/violation maps;
plugin option names and MCP tool input payloads remain application-defined.
Unknown fixed fields are rejected even where the native parser would strip or
preserve them without a consumer. Validation does not execute hooks, resolve
external files, install plugins, or prove that an external service is reachable.

The optional `autoMode` object supports `environment`, `allow`, `soft_deny`, and
`hard_deny` arrays of prose strings plus `classifyAllShell`. The literal
`"$defaults"` marker stays at its authored position: it retains native built-in
rules there; omitting it replaces those rules for that list. No marker or list
is inserted by the orchestrator. `permissions.disableAutoMode` accepts the
same `"disable"` value as the documented top-level setting.

Deprecated keys `includeCoAuthoredBy`, `disableArtifact`, `voiceEnabled`,
`keybindingFlavor`, `taskOutputMaxChars`, `ignorePatterns`,
`permissionExplainerEnabled`, `teammateDefaultModel`, and `subagentStatusLine` are rejected with
replacement/removal guidance. `model` and top-level `effortLevel` belong in the
existing model controls. `apiKeyHelper`, `customHeadersHelper`, `autoUpdatesChannel` and
`minimumVersion` cannot be set here because managed authentication and fleet
version selection own them (`customHeadersHelper`, new in 2.1.341, would run a
command that adds headers to every model request, a gateway concern of the
managed launch): managed launches disable native updates and refuse
native install/update, so `minimumVersion` would have no effect. Idempotent
migration 0115 removes stored `native_settings.minimumVersion` values without
touching siblings or historical body/hash snapshots.
Claude Code no longer has `subagentStatusLine`: native subagent rows always use their
default appearance, even if an old file still loads the inert key. New authoring
is rejected with that explanation. Idempotent migration 0133 and stored-read
normalization remove only `native_settings.subagentStatusLine`, preserving other
settings, literal map names and historical body/hash snapshots. No command is
executed and no replacement UI setting is enabled.
`skipAutoPermissionPrompt` does nothing since Claude Code 2.1.353. New authoring is
rejected with that reason, and stored-read normalization drops it; a host still on
an older CLI may show the one-time auto mode notice again.
`disableRemotePreviewScripts` is a Desktop managed policy read on the Desktop
machine. CLI user defaults reject it with an explicit scope diagnosis, including
the fact that setting it on a connected SSH/WSL target has no effect.
`desktopMcpServersListScope` is a Desktop managed policy (Claude Desktop v6.28899.2+) and is
rejected the same way.
Managed-only policy keys return an actionable scope error; putting them in user
settings would not apply them. Global preferences that belong in `~/.claude.json`
(such as `showNotificationPreviews`) are also rejected by this user-settings field.

Explicit structured values and host posture override the same native fields;
native siblings survive. In particular, a native `permissions.defaultMode`
applies when no structured/posture value is set, including the root-user bypass
clamp. Native permission rules still use the wrapper's existing union/removal
semantics, and managed receiver hooks are added to configured native hooks.

The wrapper owns only configured native leaves, including per-model settings;
it preserves user-authored siblings and removes only stale fleet paths. Arrays
and explicit empty objects are single values. A literal dot in a map key uses the lossless ownership form
`json:["modelSettings","vendor.model","effortLevel"]`. That form requires
cxx **0.9.66**; older hosts receive an explicit upgrade requirement instead of
silently writing the wrong property. Ordinary dotted ownership paths remain
compatible. Migration from an old whole-object owner removes the stale object
before applying its replacement leaves.

### Fable 5.2 model support

The fleet registry, API catalog, model/effort pickers, signed launch catalog and
optional latest-family policy include `claude-fable-5-2`. Claude Code requires
**2.1.321** or later. Native persistent efforts are `low`, `medium`, `high` and
`xhigh`, default **medium**; `max` remains session-only. The API's default `high`
is a different contract. Settings render effort under
`modelSettings.claude-fable-5-2.effortLevel`, including a `[1m]` selection, without
writing the ignored legacy user `effortLevel`. The launchpad also ignores that
legacy key when reading Fable 5.2 preferences. Explicit
per-model preferences and active older Fable models retain their own behavior.

Fable 5.2 has a 1,000,000-token context and 128,000-token output limit. Tier 5
follows the provider's demanding-reasoning and long-horizon positioning; no existing model
is reclassified. Fable 5 and 5.1 remain active and explicitly selectable; only
an enabled latest-family policy maps them to 5.2. Mythos 5.2 and 5.1 are account-gated: they are offered only while a CVP-verified Claude account is enabled ([Mythos for CVP-verified accounts](#mythos-for-cvp-verified-accounts)).

Fast mode remains opt-in: on Fable 5.2 native consent must be given while using
that model. An authored `fastMode: true` alone does not establish consent or
activate the provider's fast service. The fleet does not synthesize consent.

Sources: [native model configuration](https://code.claude.com/docs/en/model-config),
[Fable 5.2 specifications](https://platform.claude.com/docs/en/models/fable-5-2/overview),
[model lifecycle](https://platform.claude.com/docs/en/about-claude/model-deprecations),
and [native fast mode](https://code.claude.com/docs/en/fast-mode).

### Opus 4.5 deprecation

Opus 4.5 (`claude-opus-4-5-20251101` and the undated `claude-opus-4-5`) was deprecated
2026-11-23 with retirement 2027-01-22 and the recommended replacement `claude-opus-5-5`
(platform.claude.com model-deprecations; this is a Claude API notice). It left the
catalog, pickers, gateway listing and tier data; stored selections, profiles and
`modelSettings` keys heal to `claude-opus-5-5`. Opus 4.5 had no CLI effort control, so
Opus 5.5's default (`medium`) applies unless a compatible effort is stored.
`source=upstream` gateway forwards are not rewritten. A tier placement in
`versions.model_tier_overrides` for a removed id stays in the database but no longer applies.

### Model catalog maintenance

The public picker and inference gateway include Haiku 5.5 and the still-active
Opus 4.6; selecting Opus 4.6 does not upgrade it to 4.8. Haiku 5.5 has a 1M context window and 128k output
limit; use Claude Code 2.1.293 or later. The runner's current exact CLI pins
are documented in [the runner contract](auth-runner.md). Mythos models are offered only while a CVP-verified Claude account is enabled
([Mythos for CVP-verified accounts](#mythos-for-cvp-verified-accounts)); plan/provider entitlements are
still checked upstream.

Known retired or deprecated IDs migrate on store and render, including the now
deprecated Sonnet 4.5 (replacement: Sonnet 5.6; Opus 4.5 heals to Opus 5.6). This also covers native
`modelSettings`, fallback/allowlist models, picker entries, model
remappings, model environment variables (also `CLAUDE_CODE_WEB_SEARCH_MODEL` and
`CLAUDE_CODE_AUTO_MODE_MODEL`), and hook models. Explicit current
per-model settings win when an old entry migrates onto the same model. Unknown
custom deployment IDs remain intact.

Every retired or deprecated Sonnet ID (Sonnet 3, 3.5, 3.7, 4
including `claude-sonnet-4-0` and `claude-sonnet-4-20250514`, and 4.5) migrates
to `claude-sonnet-5-5`, the "Recommended replacement" on the
[deprecations page](https://platform.claude.com/docs/en/about-claude/model-deprecations).
This applies to fleet and host model values, native model
fields, the signed per-host `claude_model_override`, latest-family replacements
and the `/anthropic/v1` gateway. Sonnet 5 and Sonnet 5.5 accept the same
persistent efforts, so a stored effort is kept; a migrated value without one
runs at Sonnet 5.5's CLI default (`medium`, filled in for host overrides). An already stored `claude-sonnet-5`
is active and stays unchanged: earlier migrations cannot be told apart from a
deliberate choice. No database migration is needed because legacy values
normalize on store and render. The API-key auth probe uses active Haiku
4.5 with a small output budget and no thinking; OAuth probes continue through the native CLI.

Sources: [Claude Code models and effort](https://code.claude.com/docs/en/model-config),
[model lifecycle](https://platform.claude.com/docs/en/about-claude/model-deprecations),
and the installed Claude Code first-party model catalog. API and CLI effort
are separate contracts: Opus 4.5 has no CLI effort control, and Sonnet 5.5's CLI
default is `medium` even though its API default is `high`.

### Claude model CLI minimums

[Model configuration](https://code.claude.com/docs/en/model-config) documents per-model Claude Code floors: Fable 5.2 **2.1.321**, Fable 5.1 **2.1.257**,
Opus 5.5 **2.1.280**, Sonnet 5.5 **2.1.284**, Haiku 5.5 **2.1.293**, Opus 5.6 and Sonnet 5.6 **2.1.354**; older
CLIs do not support these models. No minimum is invented for other catalog
models, tier aliases (`sonnet`, `opus`, ...) or custom provider IDs. A retired
ID that migrates to one of these models inherits its floor; `[1m]` does not
change the model.

- **Catalog.** `GET /admin/model-defaults/claude` entries carry
  `min_cli_version`. A host's signed launch catalog omits entries whose floor
  exceeds its reported `claude_client_version` (an unreported version counts as
  too old). Fleet defaults stay authorable before any host reports.
- **Host override and delivery.** An incompatible `claude_model_override` is
  rejected with HTTP 422 and upgrade guidance; clearing is always allowed.
  Host config/settings delivery checks the effective root model (host override,
  else fleet model, after latest-family mapping) against the reported version
  and fails with the same guidance until the host updates; on the sync bundle
  that fails the whole response. The signed wrapper config
  (`/wrapper/v2/config`), `clx update` and `clx cron run` stay available. The
  installed version is recorded only by `POST /cron/report` (update or cron
  run), not by sync, so recovery is: update or cron run, then sync.
- **Wrapper (cxx).** The launchpad probes the installed Claude binary and marks
  incompatible choices unavailable instead of falling back to another model.
  A root Claude launch (including `cxx native claude` and `clx run`) resolves the
  model as native would — `--model`, then the host override exported as
  `ANTHROPIC_MODEL`, then an inherited `ANTHROPIC_MODEL`, then `settings.json`
  or `--settings` `model` — and, when that model has a floor, refuses with exit
  2 before touching auth, settings or the session guard. The check probes the
  binary that would actually run, so a `CLX_CLAUDE_BIN` override is gated too.
  Native subcommands (`update`, `install`, `doctor`, `auth`, `mcp`, ...) and
  help/version are never gated. The wrapper keeps the four pre-registry floors
  built in for older signed catalogs; newer floors, including Fable 5.2, travel only through the signed
  `model_catalog.min_cli_versions` map (also when filtered out of the menu). An
  `ANTHROPIC_MODEL` inside the settings `env` block is not considered.

### Structured settings

- `/admin/engines` and `GET/POST /admin/model-defaults/claude` own the fleet
  `model` / `effortLevel` pair. POST accepts strict
  `{model, reasoning_effort?: string|null}` but translates that common API field
  to Claude Code's native `modelSettings[canonicalModel].effortLevel` on disk.
  The top-level user key is ignored by Opus 5.5 and later models. For older
  models that still honor it, the renderer also emits the legacy key to preserve
  compatibility with pinned older native CLIs. The wrapper removes obsolete
  fleet-owned effort paths when the selected model changes, retaining other
  model settings and user-authored siblings. Fable 5.1, Fable 5, Opus 5,
  Opus 4.8, and Sonnet 5 persist `low|medium|high|xhigh` and default to `high`; Opus 5.5/5.6,
  Sonnet 5.5/5.6, and Haiku 5.5 persist the same set and default to `medium`; Opus 4.7
  persists the same set and defaults to `xhigh`; Opus 4.6 and Sonnet 4.6 persist
  `low|medium|high` and default to `high`; Opus 4.5 and Haiku 4.5 have no CLI effort
  control, so selecting either omits managed effort. This follows Claude Code's documented
  persistence model: `low`, `medium`, `high`, and `xhigh` can live in
  `settings.json`, while `max` is session-only and is deliberately excluded.
  `max` remains a supported session-only choice on Opus 4.6 and Sonnet 4.6 even
  though their persistent ceiling is `high`. Native `modelSettings` validates
  each known model against that same persistent catalog; `ultracode` remains
  a separate boolean setting, never a persisted effort string.
  These are Claude Code CLI defaults. The Anthropic-compatible proxy's
  `/admin/claude/settings` `default_model` / `max_tokens` are separate.

- `permissions.defaultMode` is the startup permission mode every managed Claude
  host runs in. It is **always** emitted: when the fleet settings pin no value it
  defaults to `auto` (Claude Code auto-approves tool calls with its background
  safety checks). Accepted values are `default`, `manual`, `acceptEdits`,
  `plan`, `auto`, `dontAsk`, `bypassPermissions`; anything else falls back to the
  `auto` default. This is deliberately NOT the same list as the `claude
  --permission-mode` flag, which differs in both directions: the flag's choices
  omit `default` and include `manual`, while the settings schema accepts
  `acceptEdits`, `auto`, `bypassPermissions`, `default`, `dontAsk` and `plan` and
  rewrites `manual` to `default`. So in settings.json `manual` is an accepted
  *alias*, and `default` is the canonical stored spelling — the opposite of the
  flag's vocabulary.
  Claude Code ignores a top-level `permissionMode` key, so the wrapper writes the
  nested `permissions.defaultMode` form (a plain scalar leaf — it rides the
  generic dotted merge, not the allow/ask/deny union special-case).

  Two things override the fleet template here. **Security posture wins**: on the
  serve path a host's resolved posture always sets the Claude permission mode, so
  the `/admin/claude/config` dropdown only decides what a caller with no posture
  would get. And **a root host is never served `bypassPermissions`**: Claude Code
  refuses to start as root in that mode —

  ```
  --dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons
  ```

  — with no supported override, the check being skipped only inside a sandbox it
  recognises. Serving it would not produce a permissive agent but one that cannot
  launch, and on the relay path that failure is silent: the peer dies before it
  can report and its delivery goes terminally `ambiguous`, which reads exactly
  like a peer that declined to answer. So the bake substitutes `auto`, which is
  what upstream recommends in place of a bypass. The substitution is keyed on the
  username the wrapper syncs; `clx doctor`'s `Perms` row states it host-side,
  where the uid is known rather than asserted, and the posture console names the
  affected hosts. To get a real bypass, run the agent as a non-root user.

- `advisorModel` is always owned and never given a value: Claude's native advisor
  is off fleet-wide, so each sync removes a local `advisorModel` (see the advisor
  contract under `settings.json` deep merge above). The structured field no longer
  exists and authoring rejects it with a 422.

- The server renders the partial **only** from the Claude-engine `client_config`
  (or per-host `claude_model_override`) — it never falls back to the Codex config.
  On a greenfield database, the model-defaults GET reports Sonnet 5 at `high`
  but remains read-only; until an operator saves, a host receives neither key and
  inherits Claude Code's own defaults. The first POST creates the canonical row
  and subsequent syncs explicitly bake both keys. The Codex `model` (for example
  `gpt-6-astra`) and `model_reasoning_effort` must never leak into
  `settings.json`.
- **`mcpServers.<name>` is the one exception to the settings.json destination:**
  Claude Code reads user-scope MCP servers from the **top level of
  `~/.claude.json`**, not from `settings.json`. The wrapper splits the
  `mcpServers.*` owned paths out of the partial and merges them into
  `~/.claude.json` (managed names tracked in `~/.clx/state/managed-mcp.json`;
  user-authored servers and all other `.claude.json` keys survive; an
  unparseable file is never overwritten). The read-modify-rename runs under
  Claude Code's own config lock, the `~/.claude.json.lock` directory that
  native `saveConfigWithLock` and `claude mcp add/remove` take. A lock whose
  mtime is at most 10 s old is never stolen. After a 3 s retry budget the
  wrapper skips that round instead of writing unlocked: no file write, no
  sidecar update, and the next sync retries. A lock older than 10 s is taken
  over the same way native does it. The trust-loss strip and the
  `hasCompletedOnboarding` seed use the same lock. See
  [Claude global config lock](NATIVE_CONFIG_SCOPES.md#claude-global-config-lock-claudejson).
  Because the split removes
  `mcpServers.*` from the settings.json owned set, the stale-path cleanup
  removes the inert block older wrapper versions wrote there.
- The wrapper merges `partial` over the user's file, preserving every key the
  fleet does not own. It persists `owned_paths` to `~/.clx/state/managed-keys.json`;
  paths in the sidecar but no longer owned are removed next run (that is how a
  retired hook / env var gets cleaned up). The server stays stateless.
- `permissions.{allow,ask,deny}` arrays union the user's rules with the fleet's
  (previously-injected fleet rules are stripped first, then re-added — no
  duplicates). All other owned paths are leaf set/delete so user siblings survive.
  Beyond the admin-entered rules, the server derives its own `permissions.allow`
  entries from the configured MCP server names, so curating fleet state is never
  the action that interrupts the user: for every enabled `mcpServers` entry the
  fleet renders (managed and operator-supplied alike)
  `mcp__<server>__{shared_memory_write,shared_memory_append,shared_memory_replace,shared_memory_delete,project_memory_upsert,project_memory_delete,project_update,project_archive,project_unarchive,project_feedback_update,transfer_put,transfer_delete}`,
  and, when the bus is provisioned, `mcp__plugin_cxx-receiver_cxx-agent__<tool>`
  for every Agent Messaging tool. That plugin-scoped server name is not a typo:
  on Claude the messaging server is provided by the wrapper's own `cxx-receiver`
  plugin (see below), and Claude Code keys a plugin-provided server as
  `plugin:<plugin>:<server>`, normalising `:` to `_` in the tool identifier.
  The orchestrator's own reads (`mcp__clx__<tool>` for `PREAPPROVED_READ_TOOLS`,
  `api/src/services/mcp-tools/read-only.ts`; not `secret_get` and `fs_*`) are
  allowed on the `clx` server only. For plan mode see *Plan mode and MCP tools*.
  `Bash(clx:*)` and `Bash(cxx:*)` are always added: the wrapper's own CLI is how
  an agent inspects the fleet it is running inside, and the fleet documentation
  tells it to.
- `statusLine` defaults to `{ "type": "command", "command": "cxx claude-quota-statusline" }`
  when no admin statusLine is configured. An
  admin-configured statusLine always wins and, when present,
  suppresses this default — which also takes that host's Claude quota telemetry
  offline, since the statusline command is the only source of it.
  The reporter accepts both Unix-second numbers and ISO strings for each
  window's `resets_at`,
  normalizing valid resets to UTC ISO strings before `/claude/usage/report`.
  Invalid or absent resets retain the percentage with an unknown reset;
  existing stored reports gain resets only after a new native statusline report.
  The reporter also decodes the report response and keeps the
  server's pool pace token for the statusline (see *Quota pace* under *Pools on
  the card, `status`, `doctor` and the statusline*).
- The bundle also carries the wholesale `config` body. The wrapper writes it over
  `settings.json` only when an answer has no `claude_settings` (the legacy fallback
  above); otherwise it applies the merge.
- On an explicit server refusal (`disabled` / `invalid` / `insecure-denied`) the
  wrapper surgically strips fleet-owned settings keys and collection files so a
  host that lost trust no longer carries fleet hooks/permissions/subagents. It
  never strips on a transient `offline` status. A failed removal does not erase
  its ownership proof: the relevant settings/MCP sidecar or collection/skill
  manifest entry remains until cleanup succeeds, allowing the next run to retry.
- Per-host model: `host.claude_model_override` flows into the rendered partial's
  `model` key. The signed wrapper config exports this value as
  `ANTHROPIC_MODEL` after inheriting the environment, so the signed override
  wins; an existing `ANTHROPIC_MODEL` is only the fallback when the signed
  override is absent. Subagent-level model lives in each file's frontmatter.

## Plan mode and MCP tools

In plan mode Claude Code asks before every MCP tool whose `tools/list` entry
lacks `annotations.readOnlyHint: true` ("Cannot call … while in plan mode").
`permissions.allow`, a `PreToolUse` hook that allows, and a session that was in
auto or bypass mode before do not change that (measured with 2.1.357). So:

- Both servers mark their reads: `READ_ONLY_TOOLS`
  (`api/src/services/mcp-tools/read-only.ts`) for the orchestrator MCP and
  `readOnlyTools` (`wrappers/cxx/internal/agentbus/mcp_catalog.go`) for
  `cxx-agent`, from cxx 1.1.18. A new tool that only reads belongs in its list.
- A few `cxx-agent` tools write only the session's own record, speak to its
  operator or talk to other agents (`sessionTools` in `wrappers/cxx/internal/agentportal/session_tools.go`:
  `agent_session_name`, `agent_work_state`, `agent_context_update`,
  `agent_listen`, `agent_processed`, `agent_receiver_status`,
  `agent_receiver_reply`, `agent_portal_say`, `agent_portal_ask`,
  `agent_portal_resolve`, `agent_attachment_get`; from cxx 1.1.19 also
  `agent_send`, `agent_reply`, `agent_chat_send`, `agent_room_send` and
  `agent_conf_say`). They are not marked read-only;
  the `cxx-receiver` plugin's `PermissionRequest` hook answers for exactly these.
  A `permissions.deny` rule still wins.
- Every other write still asks in plan mode: handing out work (`agent_request`,
  `agent_conf_dispatch`, `agent_spawn`), claims, Git Director and memory. The
  text of an `agent_send` can still ask a peer to act; no tool rule prevents that.

## Adding fields

Follow the same pattern as cdx under `wrappers/cxx/`. Shared config and layout
belong in common packages; Claude-only behavior stays under the Claude persona
packages. There is one build artifact, while the signed config and runtime
behavior remain engine-specific.

## Agent Messaging lifecycle

cxx retains caller retry IDs for sends, requests and call joins; a request
whose wait fails returns the saved send receipt and directs `agent_wait` without
resending. Automatic `agent_listen` is a single release/health check followed by
yield, while manual fallback may long-poll. Background result storage keeps the
accepted lease alive. See [delivery reliability](interface-api.md#delivery-reliability).

The same plugin-scoped MCP server serves `agent_group_list`,
`agent_group_create`, `agent_group_members`, `agent_group_delete`,
`agent_subscribe`, `agent_unsubscribe`, `agent_subscriptions` and
`agent_publish`; their native
permission allowlist is derived from `AGENT_MESSAGING_TOOLS`, which lists every
tool `cxx agent mcp` serves (including `agent_accept`, `agent_git_remote` and the
`agent_workflow_*` tools) and is held equal to the wrapper catalogue by
`api/test/unit/contract/cxx-agent-tool-catalog.test.ts`. Explicit
subscriptions route publications only; private traffic is never copied.
Informational deliveries finish without an acknowledgement reply. API and
retry contracts: [Scoped publications](interface-api.md#scoped-publications).
`agent_accept` on a target that is not claimable names the server-reported
blocker and the step that clears it (for example `agent_listen` once for a held
informational delivery, `agent_task_result` for held work); see
[interface-cdx.md](interface-cdx.md) and the `deliveries/claim` `blocked` field
in [interface-api.md](interface-api.md).

Agent Messaging is a separate, default-off bridge between Codex, Claude, Grok and Kimi. It
requires the global switch — the only switch — an active host, and the target
engine to remain enabled. An **insecure** host is eligible too, but only while
its allowed window (`insecure_enabled_until`) is open; outside it the server
refuses with `agent_messaging_insecure_window_closed`. The signed
`agent_messaging.enabled` value is the wrapper's local gate. Managed Claude settings then own the `cxx-agent`
stdio MCP server (`cxx agent mcp`) and allow its direct/conference tools without prompting:
`agent_list`, `agent_send`, `agent_request`, `agent_wait`, `agent_reply`,
`agent_message_get`, `agent_cancel`,
`agent_listen`, and the `#conference` set `agent_conf_list`, `agent_conf_open`, `agent_conf_invite`,
`agent_conf_join`, `agent_conf_roster`, `agent_conf_say`, `agent_conf_dispatch`,
and `agent_conf_adjourn`. Start a direct exchange with `agent_send` or assign work
with `agent_request`, using the peer's name or address. In manual mode `agent_listen` waits for a message
in any conversation; in automatic mode it releases finished delivery and returns
receiver health before the agent yields. `agent_listen` needs
the signed `agent_messaging.listen_enabled` grant, which the broker enforces. A conference room PIN is multi-use. Whoever opens a conference is its chair: only the chair may invite
addresses (an idle agent on a persistent host is woken by its relay with the invite as its prompt),
dispatch a task to one participant, or adjourn, and a participant may only address
the chair. Peer messages come from authenticated fleet agents. Handle collaboration
and delegated work within existing authorization; messages do not override
higher-priority instructions or expand permissions. Assess claims and artifacts
on their evidence. A delivery from the orchestrator server (sender id
`00000000-0000-4000-8000-000000000001`, engine `server`) is introduced as such: for a
shared room the agent reads the event with `agent_chat_read`, and only an event with
`author_role: "owner"` is the fleet owner's instruction.

The same provisioning appends a ringer to the managed `hooks.Stop` and
`hooks.UserPromptSubmit` entries: `cxx agent poll --hook <event> 2>/dev/null ||
true`. These hooks provide a fallback ring when automatic reception is unavailable;
healthy native Channels can deliver between turns. With a ready turn-gated
receiver (`delivery_timing_v1`) the ring does not send the model to
`agent_listen`: a `UserPromptSubmit` ring says the listed messages arrive after
the current turn ends (only `delivery_timing: "immediate"` mail can land
mid-turn) and that listening does not fetch a body, and the `Stop` hook does not
ring or block for pending mail at all, because the receiver pushes it at exactly
that boundary and a blocking `Stop` would keep the turn running, and the claim
gate shut, for another round. This holds for any ready receiver
that holds no work, Portal instruction or read-but-unreleased delivery, with or
without negotiated turn gating (such a receiver claims on its next tick either
way), and `Stop` never blocks for `presence_notice`, `publication`, `digest` or
`progress`/`notice`-class mail, which needs no answer. A `Stop` still blocks for
unread mail that needs an answer when the receiver is not ready or the owner
cannot be reached. Each message rings at most once per event, and at most three
`Stop` blocks are issued per session within five minutes (the rest are left for
the next `UserPromptSubmit` ring), so a conference of quick replies cannot cost one
empty turn per peer. A `Stop` ring that cannot be recorded in the per-session
ring ledger is dropped rather than emitted, so it can never block every turn end.
In a headless turn (`CXX_AGENT_HEADLESS_TURN`, see
[interface-cdx.md](interface-cdx.md)) `Stop` never blocks: the last message of that turn
is the answer its caller stores, and an answer to the ring would replace a finished
result. The mail stays queued for a turn of its own or for the next `UserPromptSubmit`
ring.
The command prints nothing
when there is nothing to report or the
orchestrator is unreachable, and `|| true` keeps a wrapper too old to know
`agent poll` from blocking every turn. Operator-configured hooks for the same
events are preserved and the ring is appended. Codex has no hook surface and
gets no equivalent. The ring is a silent no-op inside a Grok
lifecycle (`CXX_AGENT_PORTAL_ENGINE=grok`), where Grok's Claude compatibility
layer can import these hooks; see `interface-cgx.md`.

An address is stable for `(host, Unix user, engine, working directory)` and can
bind to a native Claude session with a generation-fenced upstream session id.
On a persistent host only ([host runtime policy](host-runtime-policy.md); elsewhere
mail to an offline address waits for a live session and expires after its TTL), the
outbound-only per-user worker resumes an offline address with
`claude --skip-boot resume <session> -- -p --output-format stream-json --verbose`, or starts a fresh
print-mode run for a new/reset identity (`claude --skip-boot run -- -p …`). The native
options stand behind `--` because clx reserves `--verbose` for itself before it; without
it Claude refuses `-p --output-format stream-json` and exits 1 (fixed in cxx 1.1.13). A missing saved conversation blocks
existing work until an operator grants a one-use ordinary-work fresh start;
schedules never fall back to a fresh session. Only one native writer may use an address/session at a time. Accepted
work is renewed while the child runs and only bounded output tails are retained. `cxx agent service install|start|restart`
installs or starts the worker unit (`cxx-agent.service` / LaunchAgent) only on a
persistent host; on any other host it disables, stops and removes an existing
unit (install without a unit does nothing), and when persistence cannot be
confirmed install changes nothing and start fails. A running worker whose relay
the server refuses with `agent_messaging_relay_not_persistent` exits 0 and is not
restarted; so does one whose signed config stays unreadable or expired for 5
minutes. Run as root, `install` also retires other accounts' legacy workers and
their `cxx-agent.service` where the server says they may not run one (see
[host runtime policy](host-runtime-policy.md)). A development
build (version `dev`) neither queues launch-time maintenance nor lets the automatic
ensure install, repoint or retire the unit; it prints a note instead, and an explicit
`cxx agent service install` still works (as in cdx).

Delivery is FIFO per target and at-least-once until native execution starts.
Queued messages default to a 24-hour TTL, accept 60 seconds through seven days,
and stop after 12 attempts. Once native execution has started, lost completion,
shutdown, or cancellation is terminal `ambiguous` and is not replayed
automatically. Operators may inspect history and explicitly redrive an eligible
terminal message. Disabling the fleet switch or removing host eligibility revokes relays/bindings,
cancels queued or leased work, marks accepted work ambiguous, and cancels open
conversations; re-enable starts a clean boundary with no automatic replay.

Managed interactive launches use the native Channel adapter through
`cxx agent mcp --auto` under the signed `receiver_enabled` gate. It advertises
only `claude/channel`, starts after MCP `notifications/initialized`, and proves
both MCP pipes with a matched silent ping before registering readiness. It
correlates replies to accepted deliveries without exposing a permission-grant
capability. Ordinary stdio tools provide manual fallback when automatic reception is
unavailable.

The shared service has no listener and persists only opaque
instance/deployment ids in `~/.cxx/agent`. Routine cron reconciliation does not
restart an unchanged active worker; binary/unit changes restart it deliberately.
A confirmed last-engine uninstall removes the service, while partial or
unconfirmed uninstall leaves it intact. Managed units preserve non-default
`CDX_CONFIG_PATH` and `CLX_CONFIG_PATH` values.

## Agent portal lifecycle

Claude has parity with Codex for the agent portal (the console Agents page and the paired
Android app). When the persistent
master switch is on, interactive and human-started execute/resume root sessions
register with the host API key before launch. The wrapper retains the
short-lived bridge bearer and gives the Claude child only a private Unix-socket
path plus session/engine metadata; inherited portal capability variables are
scrubbed. Cron, auth/preflight, maintenance, and wrapper-only operations are
excluded. Heartbeats and the terminal completed/failed transition are
best-effort and cannot block a local Claude run.

The shared `cxx portal status|notify|resolve|wait|accept|say|ask|leave` helper is the
sole relay surface. `notify` requests operator attention without opening the relay;
routine status updates belong in `say`. `resolve --summary TEXT` explicitly
retracts this session's earlier attention notices with an `attention_resolved`
timeline event (summary: 1–1000 bytes), preserving the relay, active turn and
pending prompt. It does not answer a question and reports success only after a
confirmed publish; uncertain delivery retries keep the event ID. Only a
live `wait` loop advertises listening. `wait`
leases the oldest message without acknowledging it; `accept` commits receipt
after the message reaches the root agent, so an unacknowledged lease is safely
redelivered. Ambiguous claims reuse one claim UUID, and claim/event/accept/
terminal retries get fresh bounded deadlines without changing their idempotency
identity. `say` and `ask` publish only explicit user-facing content. The
private socket uses a fixed operation allowlist and bounded bodies, but remains
inside the same-Unix-user trust boundary; there is no PTY injection, remote
approval path, hidden reasoning stream, or portal-bearer exposure. The managed
`#afk` Skill cooperatively drives this loop; it enters the `wait`
loop directly without publishing an attention notice (opening the relay means
the agent is available, not that the user is needed), uses `say` for status,
reserves `notify` for an action the user must take, and withdraws a stale notice
with `resolve`. Attention and lifecycle notices are
recorded in the portal, which the operator reads in the console Agents page. Paired Android companions may also receive FCM alerts with the event's short summary
for ordinary questions and replies in followed conversations, plus explicit classified notices (see `docs/android-companion.md`). It cannot wake a
Claude process or model turn that has already stopped, and `relay_ready` ages
false when active polling ceases. The relay, socket capability, and environment
are torn down immediately when the Claude child exits, before post-run updater
or auth work begins.

Transient initial registration failures retain the same session ID and bearer
in the wrapper, start its private broker, and retry while the native child runs.
Heartbeat attempts are cancellable and bounded, with 15–60 second failure
backoff. Permanent authorization or session failures stop recovery; a revoked
or unknown bridge is never blindly recreated. Recognized expiry/binding renewal
still rechecks current host and engine eligibility. Shutdown cancels normal
requests before finalization, and a failed final report cannot restart the local
session. The console Agents page distinguishes fresh wrapper contact from
an open relay and shows stale connections without claiming work has stopped.

## Choosing a provider when quota is under pressure

All four aliases participate. An interactive start reuses
that alias’s choice for today when daily remembering and ask mode are enabled.
Without a saved choice, the wrapper checks the current engine’s account pool.
If it is under pressure, it compares fresh readings for eligible engines on
the same host. The menu recommends the engine with the lowest pressure and
offers each alternative that meets the configured gap. Enter takes the recommended
engine, which is preselected; `q` cancels. The bars show usage, projection where possible, reset time and reading
age. Multi-account pools also show their accounts and available headroom.

The keys for this launch / “remember today” are OpenAI `1` / `3`, Claude `2` /
`4`, Grok `5` / `7`, and Kimi `6` / `8`. A remembered choice belongs to the
alias that asked until local midnight. For example, choosing Kimi in `cgx`
affects subsequent interactive `cgx` starts. The user’s other aliases keep
their own choices. Storage is private and atomic, under
`~/.config/codex-orchestrator/quota-choices/<URL-sha256>-<engine>.json`.
An older shared file without a recorded origin is ignored.

A switch releases the original lease before starting a fresh session in the
same directory. Any prompt, launch options or resume ID require confirmation
before they are dropped. If the chosen engine refuses before its native
session starts, the wrapper forgets that alias’s choice and offers a retry
with the original arguments. An explicit `run --quota-choice-reset` on any
alias clears all four choices and the legacy shared file for this orchestrator.

Headless starts and hint mode can display advice. Only interactive ask mode
applies a stored choice. The target runs its usual auth and quota checks.
See the [API quota recommendation](interface-api.md#provider-quota-recommendation).

## Login expiry warning

Startup and `clx status` assess the selected local credential after synchronization, including offline use. Claude OAuth logins within 72 hours of `refreshTokenExpiresAt` display the remaining days (rounded upward), UTC expiry, and `Run /login in Claude launched through clx.` Expired logins display `Claude login expired`. The advisory does not change launch eligibility or exit codes; startup writes it to stderr even with `--skip-boot`, preserving child stdout. Status includes it in its normal output. Missing/malformed expiry or API-key credentials produce no warning. Access expiry more than 72 hours beyond refresh expiry suppresses the warning, matching Claude Code. Renewing through the existing login/upload flow clears the warning once the renewed local credential is selected; the console clears it once it becomes canonical. No extra refresh attempt is made.

## Automatic reception

For interactive launches with signed `agent_messaging.receiver_enabled`, the wrapper
starts `cxx agent mcp --auto`. This grant is baked when the host/engine is active and
either the peer bus or operator portal is enabled; their server-side switches remain
independent. Headless workers and explicit manual listeners keep their own
paths.

The receiver owns one generation and native conversation identity. It checks the
native connection silently every 15 seconds; a 45-second lapse invalidates readiness,
even if the supervising wrapper still heartbeats. Each enabled source (`peer`, `portal`)
is ready while that transport is healthy. Startup, reconnects, and manual reconnects
never enqueue verification messages or require a model acknowledgment. “Listening”
means transport availability, not proof that the model will respond or a task succeeded.

Negotiated heartbeat telemetry exposes the last local claim gate
through `agent_list`, including held deliveries or a pending portal reply. It is
a bounded snapshot with `claim_gate_observed_at`, separate from transport readiness;
stale evidence is omitted. See
[receiver telemetry](interface-api.md#automatic-receiver-protocol).

Ordinary deliveries are serialized across both sources. Peer requests use
`agent_reply(message_id, content)` when an answer is needed. The native
receiver treats a received reply as informational by default. Questions,
requested work and substantive active-call turns can still be answered; a closing
acknowledgement completes through `agent_listen` once and yield, without another
peer message. Never acknowledge an acknowledgement. This is model guidance,
not server-side content filtering. Operator requests use
`agent_receiver_reply(message_id, content, summary?)`; the first successful reply
finishes the instruction, so interim acknowledgements go to `agent_portal_say`. Supply one plain sentence in
the response language, at most 160 characters, naming the latest result or needed
decision for mobile cards and push. `cxx portal say` and `ask` also accept
`--summary TEXT` (optional). Durable acceptance precedes native
submission, so uncertain submission is not automatically replayed as fresh work.

`cxx agent send|request|reply` accept an optional
`--client-message-id <uuid>`; uncertain sends report the generated retry ID.
Retry with the same routing and content. A request whose send committed but
whose wait failed returns `sent`, `wait_error` and recovery guidance; continue
with `cxx agent wait` instead of sending the work again. One-shot
`cxx agent listen` consumes only informational messages and leaves work queued
for native MCP or a persistent worker, preserving FIFO (claim field
`informational_only`). The native MCP receiver continues to accept, renew and finish work normally.

A transport reconnect in the same MCP process preserves the
outstanding peer/Portal delivery and its reply correlation for the same native
identity; peer leases keep renewing and content is never submitted twice.
Process loss or accepted lease expiry still yields an ambiguous peer outcome.
Uncertain replies/results must retry the original payload; `agent_listen`
can recover a pending peer receipt. Concurrent completion calls serialize.
An actual SessionStart identity change, including `/clear`, retires the old
delivery ownership before binding the new conversation; it never replays old work.
An accepted portal instruction
without its correlated assistant event remains unconfirmed, never fabricated as
completed. These receipts prove adapter delivery and model response, not that the
requested task itself succeeded.

A peer delivery stays held, and blocks the next one, until the model is done with it.
`agent_reply` releases it, as does `agent_listen` (which in automatic mode never
claims) for informational deliveries. `agent_listen` never finishes accepted
work, because the server would store `unknown` and end the claim while the work
could still be running. It releases only informational deliveries (and replays an explicit
result whose storage receipt was lost) and, while work is still held, answers
`status: "work_held"` with `held_work` message IDs and makes no claim, in automatic
and manual mode alike. The turn-end ring likewise stops pointing at `agent_listen`
when pending mail waits behind held work or a Portal instruction, and names the
result tools instead.

`agent_conf_join` and `agent_conf_say` release only the matching room's informational delivery; they preserve held tasks and other rooms'
messages. Report a work outcome through `agent_task_result` or `agent_reply` with
`task_result`; a progress update does not finish it.

The `Stop` and `UserPromptSubmit` ringer hooks also end the
turn for the receiver. They read `transcript_path` from the hook payload, ask the
launch's receiver owner (`receiver-owner.sock` beside the broker socket) what it
holds, and complete every held **informational** delivery whose channel tag was
dequeued into the conversation as a `user` entry. This also
recognizes Claude Code's `attachment` / `queued_command` records with
`origin.kind: "channel"`, used when a message is absorbed during a running turn.
Only the opening channel tag's exact message ID counts. Child transcript entries,
quoted tool results, queue-operation records (including removal), and API request
blobs do not prove consumption. A notification Claude Code has only queued is
left for the next turn. Without this release, the server's
one-in-flight-per-address rule would queue every later message, schedule wakes
included, until a human typed. Accepted work and an
open Portal instruction are never released this way; the hook rings once
(`decision: block` on Stop) naming them and the tool that finishes them. The
ring about accepted work also says what does not exist: no call
keeps the work held and reopens reception (`agent_listen` does not release work,
a progress reply keeps it held), so a result must not be reported early just to
receive. It names the read-only way to hear a peer
meanwhile, `agent_message_get` for a message ID a ring lists or `agent_wait` on a
conversation the session already knows (a peer's new message can open another
one); neither acknowledges, so the message is still delivered later.
Where coordination reception is negotiated (`coordination_reception`, see
[smart queue](smart-queue.md)) a ready receiver does not ring about held work at
all; if that receiver is not ready, the ring names the receiver as the cause
instead of the held work. After a
release on a ready receiver the hook does not ring pending mail, because the
receiver now pushes it, waking an idle session. The owner's held report also
carries `delivery_after_turn`; when set, a `Stop` with nothing read still held
skips the pending ring too (see the ringer paragraph above), while a read
delivery whose release failed still rings once with a single `agent_listen`.
An owner from an older wrapper, a
missing transcript, or any owner error leaves the hook's previous behaviour
unchanged. A later `agent_reply` to a released message still works: the server
accepts claim-less replies to completed informational messages. Codex and Grok
get the same release from their receiver, which watches the native thread go busy
and settle idle after a submission (see `interface-cdx.md`).

The ringer includes each pending `message_id` for read-only inspection with
`agent_message_get`, which reads a listed operator Portal message as well
(`source: "portal"`) and leaves it queued. If the owner holds an earlier delivery that the transcript
does not confirm as consumed, the prompt hint names that outstanding ID and
reports the uncertainty instead of promising delivery after this turn. Stop
still yields so a native queued message can drain; the hint never acknowledges
an unseen message or finishes work.

Automatic listen requires a
peer source as well as healthy transport, and returns `receiver_unavailable`
with `peer_source_unavailable` when only Portal is enabled.

The automatic `agent_listen` reports the receiver's real state:
`status: "automatic"` with `receiver.state: "ready"` and
the current `claim_gate` (`open`, `held_delivery`, `portal_pending`, or
`thread_<status>` for a busy Codex thread; anything but `open` only delays delivery
and is the normal state of a working agent; a non-`open` gate also carries a
plain-text `claim_gate_note` saying so). On a turn-gated Claude receiver
(`delivery_timing_v1`) its message states that `agent_listen` never returns a
body, that queued messages arrive after the current turn ends unless sent
`immediate`, and that calling it again in the same turn fetches nothing; a
`delivery_pending` answer likewise says the delivery may appear only after the
turn. It returns `status: "receiver_unavailable"` instead
when the receiver never registered (a starting receiver gets five seconds) or its
heartbeat is older than 45 seconds. The model must not yield expecting a delivery in
that case, and must tell the user instead. The receiver's own connection state is
local; `agent_listen` makes no server call for it.

An unavailable receiver also says why and since when, from
the MCP process's own state: `receiver.reason` is `reconnecting` (it was ready and
its connection dropped), `heartbeat_stale` (connected, but no successful health
cycle for 45 seconds) or `not_registered` (never ready in this process), next to
`peer_source_unavailable`. A receiver that was ready before also reports
`last_ready_at`, `unavailable_seconds`, `reconnect_attempts` and `last_error` (an
API code, `http_<status>`, `timeout` or `connection_lost`, never raw transport
text). The server's `heartbeat_at` is not used: with a connection-owned receiver it
is the registration instant, not liveness. When such an outage is younger than two
minutes, `agent_listen` keeps waiting up to 20 seconds from the start of the call
(below the 35-second tool timeout) and answers `automatic` if the receiver comes
back, as after an API restart. If it is still reconnecting, the message says that
queued messages stay queued on the server, that the model must not yield expecting a
delivery, should tell the user and call `agent_listen` once more at the next natural
break, and must not use `cxx agent listen` yet. Only an older or unknown outage gets
the manual-path advice below.

Native permission settings are preserved. Real message replies remain subject to
the model's tool permissions; no remote permission approval capability is advertised.
Authenticated peer requests are handled within existing authorization; factual
claims and supplied artifacts still require evidence.

Inspect generation, native ID, heartbeat and per-source transport health in **Agent info**
or run `cxx agent doctor --json` (also exposed through `cdx` / `clx`). For
Claude, that output also carries `receiver.channel_policy` (`approved` /
`fallback` / absent): the MCP pipe and SessionStart hook behind `receiver.state
== "ready"` say nothing about whether Claude Code's channel gate actually
approved `cxx-receiver` for push delivery, and a fallback launch (org policy,
no write permission for the managed-settings drop-in) looks identical to an
approved one on every other signal while silently dropping inbound messages.
`clx` records which branch a launch took beside the per-launch plugin
directory it builds; doctor reads that marker back rather than guessing from
transport health alone.
Reconnect receiver invalidates the current generation and asks the connected adapter
to reconnect silently; stale heartbeats cannot revive it. Explicit portal leave keeps
that source closed until reopened, without closing peer reception.

The server acknowledgment endpoint still accepts matching previously delivered
receipts without renewing health; the wrapper does not expose `agent_receiver_ack`.

A Claude session that has not yet received any prompt still claims
deliveries. The turn proof of a new epoch starts `unknown`, so a SessionStart with `source` `startup`, `resume` or `clear` now arms an idle boundary
(`compact` never does: it can fire inside a running turn, and a SessionStart after a
turn was observed never arms). The broker applies it as a later lifecycle event, not at
SessionStart itself: the receiver's activity observer pins the first sequence it sees to
`unknown` and the server accepts an idle proof only on top of a stored epoch, so the
observer's first poll (`observer: true`) sees the unknown bootstrap and its next poll
sees `idle`. The readiness probe's own poll neither advances nor consumes it. The
`native-session` hook reports the SessionStart to the broker after binding the identity,
because the parallel activity hook is refused until that identity exists. After an MCP
subprocess restart at a never-used prompt the new observer pins the cached idle and the
session reports `unknown` and still receives (see below).

Reception recovers by itself whatever was gone and for how long.
Only a fresh `active` turn proof (a native hook within the last 10 minutes) holds
back default-timed deliveries; `unknown` and stale `active` deliver, because Claude
Code queues channel notifications natively and presents them in order. A
reconnect, an observer restart or an Esc interrupt can leave the proof
`unknown`/`active` with no `Stop` to come, so none of them blocks delivery. A
native state feed outage keeps the turn epoch instead of minting a new one,
`immediate` does not require an observed `working` turn, and an informational
delivery whose turn-end release was lost is settled after 15 minutes without
fresh turn activity. That fallback uses the same transcript proof
as the `Stop` hook: a delivery dequeued into the bound transcript completes, one
that never reached the conversation ends `ambiguous` (`native_channel_unconfirmed`)
instead of being counted as read. Hooks that fire inside a subagent (input carries
`agent_id`) are ignored for turn activity: a background agent keeps firing tool
hooks after the root `Stop`, which would otherwise mark idle prompts as active
turns.

Claude keeps its native TUI and receives `notifications/claude/channel`. A temporary
per-launch plugin named `cxx-receiver` adds a SessionStart identity hook without
replacing user hooks or settings; it handles new sessions, continue/resume pickers
and `/clear`. A changed native identity invalidates the connection. The private
broker directory owns and removes the plugin. That plugin also *provides* the
`cxx-agent` MCP server (`.mcp.json` inside the plugin), which is why no user-scope
`cxx-agent` entry is rendered for Claude: Claude Code registers a channel only for a
plugin-provided server whose plugin is approved in managed settings, and a bare
`server:` entry has no allowlist path at all. The wrapper therefore adds
`--plugin-dir <broker>/cxx-receiver` and `--channels plugin:cxx-receiver@inline`.

Every command the wrapper renders into native configuration (the `cxx-agent` MCP server, lifecycle hooks) names the resolved common `cxx` executable, never the `clx` alias: the native CLI spawns it with argv[0] equal to that path, cxx selects its persona from the basename, and macOS `os.Executable` keeps the invoked alias symlink. A legacy regular `clx` binary without a `cxx` sibling keeps its own path.

The approval is a managed-settings **drop-in**, written by the wrapper at
`/etc/claude-code/managed-settings.d/50-cxx-channels.json` (`…/ClaudeCode/…` on
macOS), directly or through non-interactive `sudo`; drop-ins compose, so an
organization's own `managed-settings.json` is never read back or rewritten. It sets
`channelsEnabled: true` and lists `cxx-receiver@inline` in `allowedChannelPlugins`.
With the drop-in in place Claude's development-channels confirmation never appears.
Without it — no write permission, or an organization policy that already speaks
about `channelsEnabled` / `allowedChannelPlugins`, which the wrapper deliberately
leaves alone — the wrapper falls back to
`--dangerously-load-development-channels plugin:cxx-receiver@inline` and the
confirmation returns, rather than registering a channel the gate would silently
skip. The wrapper still does not answer the confirmation. Set `CLX_CHANNEL_POLICY_DIR`
to point the drop-in somewhere else. `clx --uninstall` removes the drop-in, with
non-interactive `sudo` where needed; if it cannot, it names the file and the command
that removes it and goes on. All users of the host share the file: the next clx launch
of another user writes it again.

Because the server is plugin-provided, its tools are named
`mcp__plugin_cxx-receiver_cxx-agent__<tool>`; the managed permission allowlist uses
that form. Headless and piped Claude launches attach the same plugin without the
receiver (`agent mcp`, no `--auto`, no channel), since the plugin is the only
source of the messaging tools on Claude. MCP ping replies keep transport health
independent of long-running model/tool calls. The Channels API remains a research
preview.

Claude Code's startup notice about channels looks a `plugin:` entry up in
`~/.claude/plugins/installed_plugins.json` only, where a `--plugin-dir` plugin
never appears, and printed `plugin:cxx-receiver@inline · plugin not installed`
under a channel that had registered. Every receiver launch therefore makes sure
that file holds a `cxx-receiver@inline` record. It is written once, keeps every
other entry, and names an `installPath` that does not exist, because nothing is
loaded from it. A registry of another version or shape is left alone, a write
error never fails the launch, and `clx --uninstall` removes the record. Checked
on Claude Code 2.1.348.

## Multiple provider accounts

A launch reserves one verified account from this engine's pool before starting the native child. The
wrapper persists identifiers only in `.cxx-account-<server-hash>.json` beside the native credential
file (0600), and scopes subsequent auth/bootstrap requests to that account. Credentials stay in the
normal native file and retain its CAS/logout/security protections. Launch-time account changes use
strict generation CAS and require an idle native child lease (live switching below is the only
exception); overlapping invocations with the same host/engine/auth-directory scope share their live
account. Timed leases heartbeat every 90 seconds and expire after five minutes if a wrapper
disappears; connection-owned leases follow the communicator connection; normal exit releases the
reservation. The server removes one that has had neither its provider attachment nor a heartbeat for
five minutes, but only when its holder has sent a heartbeat before: that is the switch supervisor,
which also re-reserves a lease it finds missing. A lease whose holder never sent a heartbeat stays
until release. The re-reservation asks for a connection-owned lease, a launch whose attachment keeps
being refused heartbeats every 30 refusals so that it re-reserves without a supervisor too, and a
re-reserved lease takes the generation the server answers with, also a lower one. Content-only sync
and maintenance never rebalance accounts. A server answer without `account_pool` keeps the
single-account path. Existing secure-host offline fallback and insecure purge/logout behavior remain
in force.

Quota gating reads the selected account; with more than one account, advice and the quota warnings also weigh the rest of the pool (see *Pools on the card, `status`, `doctor` and the statusline* below). The startup account label identifies the selection. A missing compatible account fails with an engine-specific error; Claude accounts do not supply Codex and ChatGPT accounts do not supply Claude. Manage pools on the console's **Accounts** page; assignments are automatic. OAuth login sessions are not separate provider accounts. Fresh opaque Claude OAuth tokens reuse the sole account or their session/host assignment; known access/refresh lineage also identifies previous credentials. With multiple accounts and no assignment, use Replace credentials on the intended account. Use Add account or an untargeted seed command to explicitly enroll another opaque account.

**Banked resets** (`internal/claudequota/banked.go`). While a clx session runs, the wrapper reads
the bound account's banked usage-limit resets two minutes after launch and then hourly: `GET
https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` with the session's own access
token (skipped when it expires within a minute; never refreshed here), `anthropic-beta:
oauth-2025-04-20` and `User-Agent: claude-cli/<local Claude Code version> (external, cli)` (2.1.333
when the version cannot be read), 10 s timeout. A host-wide claim file
`~/.clx/state/banked-resets-<account>.json` keeps it to one read per account and hour across
sessions. Only the fields the server reads are forwarded, every grant `id` replaced by
`sha256:<hex>` (`GrantKey`, test vector shared with the server; `next_grant_id`, `arm` and
`blocking` are dropped), to `POST /claude/banked-resets/report` with the scope's
`account_id`/`session_id` (`docs/interface-api.md` → *Banked resets (Claude)*). Failures are logged
at debug level; a failed attempt (fetch, report, no usable token, account repair pending) frees the
claim after 10 minutes and the session tries again then, a successful one keeps the hour. An owner
that refuses the report path locally (`403 communicator route forbidden`) makes the report go over
direct HTTPS (`docs/communicator.md` → managed routes). `clx status` adds the pool line from `GET
/auth/accounts` `banked_resets` ("Banked resets: 3 on 2 accounts · first expires: Bay in 8 d 20 h",
plus the pace's recommendation).
clx also sends `observed_at`, the UTC time when it started the provider read. The server orders reports from different hosts by this timestamp at millisecond precision. The first accepted report wins a tie. A report without it uses server receipt time. The server ignores a malformed timestamp, a report older than one hour, or a clock more than five minutes ahead. A smaller positive skew is clamped to receipt time. An incomplete list cannot remove stored grants. The hourly read cadence is unchanged.


Headless runs (`-p`, including every worker and daemon turn) draw no statusline. Their `--output-format stream-json` stdout carries `rate_limit_event` lines (`rate_limit_info.unifiedWindows.five_hour|seven_day` with `utilization` as a fraction and `resetsAt` in Unix seconds; a `rejected` status marks its window full); the wrapper that supervises the native process reads them from non-terminal stdout and reports them after the run ends through the same state file, throttle and `POST /claude/usage/report` as the statusline, with `source: "headless"`. A direct `clx -p` run reports only when it asks for `stream-json`.

Claude statusline reports inherit `CXX_PROVIDER_ACCOUNT_ID` and `CXX_PROVIDER_SESSION_ID` from their native child, and take the account from the scope's binding file when one exists. Usage snapshots and the report throttle are account-scoped. The report is news only for a later window or a higher reading of the same window: sessions on one account render readings of different age, and a lower reading of the same window waits for the five-minute interval instead of reporting at once. One session per account reports at a time (a non-blocking lock beside the state file), and a report that does not reach the server is not retried for a minute. The server files a report by the reporting host's live lease, not by the number it carries (`docs/interface-api.md` → `POST /claude/usage/report`): a report for an account the session no longer holds, or from a host without a lease on that account, is answered `200 {status:"ignored"}` and stored nowhere.


### Console sign-in (server-side, no wrapper change)

**Accounts → Add account → Sign in here** adds or renews a Claude account without a host: the
`auth-login` sidecar runs the runner image's pinned `claude auth login
--claudeai [--email …]` in a throwaway `CLAUDE_CONFIG_DIR`, the console shows
the `https://claude.ai/oauth/authorize` link, the operator pastes the code the
sign-in page shows, and the resulting `claudeAiOauth` is stored as an explicit
new login (`source_kind: "web_login"`) through the same identity matching as
`clx accounts add`: a renewal that signs into another subscription is refused
with `account_identity_mismatch` and changes nothing. Leasing hosts converge
through their normal sync. See `docs/interface-api.md` → *Console provider
sign-in*.

### Several Claude subscriptions and live switching

The server identifies every Claude login through Anthropic's OAuth profile (account and organization
UUID; see `docs/interface-api.md` → *Claude multiple accounts and live switching*), so a second
subscription becomes a second account instead of overwriting the first.

- First login on a PC: `clx login` → account 1. Every further subscription: `clx accounts add`, which runs
  `claude auth login` in a private `CLAUDE_CONFIG_DIR` under `~/.cxx/` (0700, not `/tmp`), uploads with
  `enroll: true`, prints whether a new account was created or an existing one refreshed, and removes the
  directory. `~/.claude` and running sessions stay untouched. Insecure hosts cannot enroll (403
  `account_enroll_insecure_host`).
- The distribution policy (automatic balanced/exhaust/reset_aware or manual) is server-side, per engine, and edited on
  the Accounts page.
- **Live switch.** The unit is the scope (host, user, native credential directory): every session sharing
  `~/.claude/.credentials.json` moves together. A pending switch arrives in acquire/heartbeat/`/auth`
  responses; a communicator `account_switch` frame triggers an immediate heartbeat. The
  switch is flushed, committed and written at once, mid-turn (see *Mid-turn switch* below); what follows
  in this bullet is the fallback path. The wrapper waits for a
  turn boundary: the receiver hooks report no running turn (a `UserPromptSubmit` waits while the switch is
  written), no sibling launch reports one, and every transcript of the scope written in the last 15 minutes
  has ended its turn and been quiet for 20 s, so launches without a receiver are covered. With the policy's `pause` on, the server can make that moment instead of waiting for it (see *Pause, switch, resume* below). It then flushes a pending rotation of the old account, commits with `POST /auth/sessions/switch`
  (generation-fenced), writes the new account's credentials through `WriteSwitchedAccountIfCurrent`
  (strict CAS, active child allowed, logout intent respected). The wrapper does not write `oauthAccount`
  in `~/.claude.json`; Claude Code refetches the profile itself. Claude Code reloads credentials when the file's mtime changes, so the next prompt runs on the new account
  without a restart; the transcript is kept, the organization-scoped prompt cache is rebuilt once. The
  agent receives an auth notice naming the new account.
- **Sibling turns.** Every launch with receiver hooks publishes its own turn in its session
  marker (`turn`: `busy` or `idle`, written inside the hook, so a starting turn is published before its
  first request). A switch waits while any live sibling says `busy` and looks again with its own turn gate
  held, immediately before the write. A sibling that publishes nothing (no receiver hooks) is unknown, never idle; for it the transcript check above is all there is. Every hook of
  a running turn confirms the marker (at most every 30 s). A `busy` no hook confirmed for 15 minutes is
  unknown again: an interrupted turn fires no `Stop`, and one such session must not hold the scope for good.
- **Commit and write are two steps.** A repair flag `.cxx-account-<server-hash>.repair` beside
  the binding file is set before the commit and cleared by the write, so it outlives the process and is
  seen by every wrapper of the scope. Whatever goes wrong in between ends the same way: a supervisor of the
  scope writes the bound account's credentials at a turn boundary.
  - The answer to the commit was lost: the directive is still pending, the wrapper repeats the commit and
    the server answers with the same credentials (`replayed`).
  - The write did not happen (CAS miss, logout intent, a turn that would not end): the wrapper keeps the
    committed binding and retries with sync paused, up to 20 times every 15 s. Then it tells the server
    (`credential_write: "unfinished"`, one audit row), resumes sync and tries again at every 60 s poll for
    as long as the flag is set.
  - The process died between commit and write: a sibling adopts the new binding from its heartbeat, sets
    the flag and, after the 10 s settle, checks instead of assuming that the dead process wrote. Without a
    sibling, the next launch writes the leased account's head as every launch does and clears the flag.
  - The check is one session sync. The server answers for the account the scope is bound to; when the
    local file is a login it holds for another account it says so (`presented_account_id`) and sends the
    bound account's head. That head is authoritative whatever the two `last_refresh` values are. A
    background sync (auth watcher, communicator, `clx auth-sync`) that meets this answer never writes next
    to a running session: it sets the flag and reports the mismatch. With no live session marker and no
    active native child it writes the head itself, fenced on the exact file the server recognised.
  - An upload of the old account's rotation is filed under that login's own account and its answer looks
    like any other, so a flush that uploaded asks once more before it counts as confirmed.
  - A scope without a binding is not judged this way: the answer then is for the server's default
    account, and the previous `last_refresh` rule applies to it.
- **Leaving an unusable account.** When the directive says `bound_account_usable: false` the
  account being left is paused, being removed or no longer verified, and its head can confirm nothing. The
  flush then also passes when the server already knows the local file, accepted its upload, or refused it
  for good: 422, 400 `validation_failed`, or 409 `account_removed` (an account being removed takes no login
  from a host without a lease on it, which is every host once the commit moved the scope). Any other
  conflict, 503 (including `account_identity_unavailable`) or a network error still fails and is retried:
  the upload may yet succeed.
  Against a server that does not send the field the flush stays strict.
- **Leaving a dead account.** A dead-token clear holds nothing to upload, so it always counts
  as flushed, strict or relaxed, whatever the heal answered (a head that is expired, unverified or
  unreachable); otherwise a scope whose login Claude Code cleared could never switch away. The
  switched write is fenced on the clear's own generation, so a native login that lands meanwhile still wins.
- **Refused commits (all engines).** A commit refused with 409 `account_switch_stale`,
  `account_switch_target_unavailable` (also when the target's login is not proven right now: the server
  withdraws the request and says `withdrawn: target_unproven`), `account_switch_target_unproven` (the code of an
  explicit switch request refused for the same reason) or `account_switch_unsupported_engine`, or with 401, drops the
  directive: the session stays on its current account and the supervisor does not retry. A heartbeat that
  repeats exactly the same request (account, binding generation and `requested_at`) does not arm it again for
  five minutes; a request the server issues again (new `requested_at`, e.g. once the target is proven) or a
  new binding generation arms at once. Codex, Grok and Kimi commit through the Codex client, whose error carries
  the machine code too.
- **Native adoption report.** When an acquire, commit or binding answer
  carries `adoption_report: true`, the wrapper calls `POST /auth/sessions/adopted`
  `{engine, session_id, account_id, binding_generation}` once the native CLI runs on that binding's
  credentials: after it wrote them following a commit and the CLI took them (Claude: at the next request
  after the switch; restart adapters: after the restarted backend came up), and once at launch. It is
  idempotent; 409 `account_switch_stale` means the report names a binding the scope does not have (drop it,
  the next directive or heartbeat tells the current one). The server's quota and login continuations after a
  switch wait for this report; without it the lease's continuation waits 2 minutes after the move or, for
  Claude, for a statusline reading filed under the new account (interface-api.md → *Native adoption*,
  *Continuation gates*).
- **Stamped failures and `auth`.** When the watchdog snapshot carries
  `failure_account_v1: true`, the wrapper stamps every failure activity report
  with the `account_id` and `binding_generation` of the run that failed (each only when positive), so a late
  refusal from the account a scope just left never marks the account it moved to. `failure: auth` reports a
  provider-rejected login ("Login expired", 401); it is never recovered by a restart. Producers: the Claude
  `StopFailure` hook's `error: authentication_failed` (Claude Code: "login required — run /login"; the Grok
  hook shares the classifier) and Codex's `unauthorized` turn error. Kimi has no captured auth error class
  yet and reports none. The broker learns the flag from the SSE watchdog frames, or, on a launch that runs
  on the communicator's state stream (whose view does not carry it), from one read-only
  `agent-messaging/watchdog/get` before its first report. Without it every report stays unstamped
  and `auth` is sent as `blocked`, on the report and as Finish `watchdog_failure`. Kimi (`kimi-hooks-v1`) has no idle delivery,
  so its quota continuations stay manual (interface-api.md → *Login rejections and stamped failures*).
- **Failure observations.** The registration answer and the watchdog
  snapshot carry `watchdog_observation_v1: true`. With it the broker sends `observation_id`, `account_id`
  and `binding_generation` upstream on every failure report and keeps replaying an unacknowledged one: the
  server dedupes by (session, `observation_id`) for 24 hours (at most 32 ids per session), so a replay has
  no second effect. A stamped report is attributed to the account it names when that is the lease's current
  binding at that generation, or its `previous_account_id` at an older one (for 24 hours after the switch),
  so "refusal, 503, switch, replay" marks the refused account and never the new one; a replay after a
  switch therefore need not be dropped. Finish applies `watchdog_observation` the same way, before the
  session ends, without arming a continuation (interface-api.md → *Failure observations*).
- **Account identity.** Acquire and commit answers carry `account_email` beside
  `account_label`, directives carry `account_email` of the target, and binding answers carry
  `bound_account_label` / `bound_account_email`, so a sign-in prompt can name the account without
  `quota_pool.accounts[]` (null when the server knows no e-mail).
- `clx accounts use <id|auto>`, the agent tools `account_status` / `account_switch` (fleet Skill
  `#account-switch`) and the Accounts page request switches. Codex, Grok and Kimi report
  `account_switch_unsupported_engine` while their live-switch setting is off or their scope advertises no
  `switch_modes` (a launch without a running switch supervisor), and keep the launch-time selection; `cdx|cgx|ckx accounts
  use` then records the next-launch account ([Account pool commands](interface-cdx.md#account-pool-commands-cdx-cgx-ckx)).
- The statusline reads the account from the binding file, so usage after a switch is reported for the new
  account; reports for an account the session no longer holds are ignored by the server. The payload
  after a switch can still be the previous account's last response until the session's next request; the
  server ignores a reading whose reset time belongs to another account and not to the bound one, without a
  time limit while the bound account has a running window on record and for 30 minutes after the switch
  otherwise. Within one window the server keeps the highest percentage any session reported in the last
  60 minutes, so an idle session's older figure does not lower the account's reading.
- The binding file belongs to the scope's live sessions. Every `/auth` and `/sync/bootstrap`
  request carries it, also from clients without a lease such as maintenance. A response to a request
  without a lease never rebinds the file while a session marker of the scope is live; only a committed
  switch or a generation-fenced adoption moves it. Communicator auth watches registered before a switch
  send the current binding, because the server resolves a leased request from its session.
- cxx also sends the binding on the typed startup bundle when it requests auth. A launch can join an active scope when its local account ID is stale or
  missing. If the server assigns a different ID, the wrapper compares the verified lease with
  Claude's native credential pair and checks that the file generation still matches the one read
  before assignment. On a match it records the binding without rewriting the native file. A
  concurrent native edit or explicit logout still fails the launch.
- **A launch is never refused for a moved binding.** When native sessions run and the lease
  names another account than the local binding (the server binding moved, or the local account can no
  longer take work), the launch does not fail. The server's binding is authoritative: the launch records it in the binding file, leaves
  `~/.claude/.credentials.json` to the running sessions and sets an **urgent** repair flag. Its switch
  supervisor starts at once and completes the repair at a forced boundary (below), which also holds this
  launch's own first prompt, so the new session's first request normally already runs on the bound
  account. The file is not written at launch because other sessions may be in a model request on it.
- **Binding file fence.** A process without a lease (maintenance, a lease-less launch, an old
  communicator) re-reads the binding file before every `/auth` request and before every save, and never
  writes its own older account over a binding that changed since it read the file.
- **A launch never replaces a login the server has not stored.** The account assigned at
  launch is written over `~/.claude/.credentials.json`. Before that write the wrapper checks the file it
  read: a usable login with no server confirmation in `generation.json` (Claude Code rotated or replaced
  the pair after the last write or acknowledged upload) that is not the assigned head's own credential
  pair is replaced only when this launch's exchange settled it. Settled means the server accepted it
  (`valid`/`updated` with `verification_state: verified`), named it as another account's login
  (`presented_account_id`), or refused it for good: `candidate_rejected_definitive`,
  `candidate_credential_rejected`, `candidate_matches_failed_canonical: true`, or a store answering 422,
  400 `validation_failed` or 409 `account_removed`. These are the cases of a live switch's relaxed flush.
  A store answering `runner_updated_auth_invalid` counts as settled too: the launch already refuses that
  local pair as possibly spent.
  Otherwise (`upload_required` or `missing` whose upload failed or was not attempted, an unverified head
  answered `outdated` without credentials, any other 503 or conflict, a network error) the launch
  releases the lease and fails with `assign provider account: upload pending: …`; the native file is left
  untouched and Claude is not started. The next launch or `clx sync` retries the upload, and
  `clx login` replaces the login. This holds whether the lease names another account or the bound
  one: an older head must not replace a newer rotation.
  A missing, cleared or logged-out file, a file the wrapper materialized or whose upload was
  acknowledged, and a file holding the assigned pair are written as before. `cdx` applies the same
  guard to `auth.json` (see `interface-cdx.md` → *Multiple provider accounts*); Grok and Kimi refresh
  centrally and hold no refreshable login to lose.

### Mythos for CVP-verified accounts

Anthropic serves `claude-mythos-5-2` and `claude-mythos-5-1` only to
organizations verified in its [Cyber Verification Program](https://support.claude.com/en/articles/14604842-cyber-verification-program)
(CVP). Verification is per organization; on Pro, Max, Ultra and Team it applies by itself
after approval (on Team to every member). Anthropic exposes no field for it, but its Models
API lists Mythos only to a verified organization, so the server reads each account's model
list once per login or token (access token only, never a refresh) and sets `cvp_verified`
itself (`docs/interface-api.md` → *Claude model list: automatic CVP detection*). Without
such a reading the operator marks the account in the console (Accounts → "Mythos access…",
`PATCH /admin/accounts/:id` `{ "cvp_verified": true }`, Claude only, audited as
`provider_account.cvp_changed`); while a reading stands a contrary value is 409
`cvp_detected`. Each Mythos model shares the underlying model, limits and
price with its Fable counterpart; Claude Code 2.1.347 or later carries the ids.

- **Offer.** Mythos is offered while at least one enabled Claude account carries the flag
  (pickers, fleet and host defaults, the signed launch catalog, the Model Class Check's Tier 5
  row after Fable, the Fleet Advisor and `/anthropic/v1`). The Fleet Advisor takes Mythos only
  when asked for it, never as its default. While no flagged account is enabled, a stored
  Mythos default or host override is rendered as `claude-fable-5-2` (a `[1m]` suffix kept)
  and is not rewritten, so it returns when the gate opens; the console warns. Hook models in
  `native_settings` and the model env keys, in `native_settings.env` and in the structured
  `env` block that overlays it, fall back the same way, including
  `CLAUDE_CODE_WEB_SEARCH_MODEL` and `CLAUDE_CODE_AUTO_MODE_MODEL`. On the
  launchpad's one-engine model cross a launchable Mythos takes Fable's place (cxx
  1.1.12; `docs/terminal-design.md` §8).
- **Reporting the model.** `clx` (cxx 1.1.10) sends the launch model (`--model`/`-m`, else
  the fleet override, else the catalog default, as given) on `POST /auth/sessions`, and the
  model the session uses now on every lease heartbeat. The account gate hook records it in
  the lease's gate directory (`model.json`): `SessionStart` carries `model`, Claude Code's
  `PostModelSwitch` carries `to_model` (`/model`, the picker, automatic fallback), and the
  statusline writes `model.id` when it changes. A change sends a heartbeat at once.
  `PostModelSwitch` is registered only when `claude --version` reports 2.1.263 or later:
  older CLIs drop a plugin's whole `hooks.json` on an unknown event name. Subagent models
  are not tracked. An older wrapper reports nothing; the server then uses the launch-time
  `supervisor_model`, and without one the scope has no requirement.
- **Switching.** A scope (every session sharing one `~/.claude`) needs Mythos while any of
  its live leases reports a Mythos model. Such a scope moves only to a CVP-verified account,
  on every path: policy moves, drains, quota-continue, rollback, and an explicit
  `clx accounts use`, `account_switch` or console switch (409
  `account_switch_target_unavailable`). Without such a target the scope stays on its
  account and runs into the normal quota stop and auto-continue; a drain of that account
  cannot finish and says why. Its other, non-Mythos sessions stay with it.
- **Landing.** A Mythos launch in a new scope gets a verified account. One that joins a
  live scope bound to an unverified account asks the server to move the scope (switch
  reason `model`); the acquire answers `model_access: { required: "mythos", satisfied:
  false, switch_requested: true }`, and `clx` prints `clx auth: moving this scope to a
  Mythos-capable (CVP) account before launch…`, polls the heartbeat every 2 s for up to
  120 s until the server reports the scope bound to a verified account with no switch
  pending, then starts Claude. On timeout it releases the lease and exits 1. With no
  verified account able to take the session, or a hard `account_id` pointing at an
  unverified one, the acquire answers 409 `mythos_account_unavailable` and `clx` exits 1
  without falling back to another model. A `/model` change to Mythos mid-session makes the
  server request the same `model` switch; until it lands, the provider refuses the
  requests.

### Continuing a quota-failed turn on another account

Claude only: this builds on the live switch, which no other engine has. Codex, Grok and Kimi Code keep
their recovery unchanged (their servers ignore the marker, and the hook sends them nothing new).
Wire contract: `docs/interface-api.md` → *Provider usage-limit refusals and continuing on another account*.

The statusline reading that feeds the pool is the last successful response (say 93 %), so it alone
would keep a scope on an exhausted account and make the quota recovery wait for that account's reset
even when another has room. Therefore:

1. **The refusal is fed back.** The `StopFailure` hook reports `quota_limit: true` and the printed reset
   (see *Watchdog*). The server marks the account exhausted until that reset, scores it 100 and requests
   a switch for its scopes at once. New launches skip it.
2. **The scope switches.** The switch can commit while a request is in flight (see *Mid-turn switch*).
   That request can still return a quota refusal on the previous account.
3. **The turn continues.** After the commit the server delivers one message through the channel
   receiver into the same native session: "The previous turn failed on a provider quota limit and now
   continues on account <label> (#<id>). Continue where you left off; check quota_get before heavy
   work; do not invent new work. …". The session is not terminated and no `ACCOUNT/1 switched` notice
   precedes it.

Conditions for step 3: account policy `auto`, another usable account with room, a session with an
attached channel receiver (not a `peer_delivery` worker), no watchdog or persistent wake already
running for the agent. It is dropped when a new turn began after the failure (you typed, or a message
arrived), when you stop the session, or after two hours. A session on a host without a resident daemon
is served as long as its receiver is attached.

An existing watchdog or persistent wake keeps responsibility for its own recovery. If Claude displays
“Automatic continue stopped” after a login change, the server can deliver that recovery prompt to the
same native session on the new account. Its receiver rechecks the account binding and available quota
when claiming and accepting the prompt. A supervisor watchdog normally makes its first attempt after
about five minutes.

When no account has room, a recovery waits for the earliest reset in the pool instead of the reset of
the account the turn failed on. Which setting decides what:

| Decision | Setting |
| --- | --- |
| Continue on another account now | Account policy mode `auto` (**Accounts → How work is shared**) |
| Wait for a reset and resume then | Quota policy `short_auto_resume` / `long_auto_resume` |

Without `quota_limit` the server writes no marker: a turn whose account already reads 100 % still
continues elsewhere, one whose reading lags waits for its own account's reset. A watchdog's next
attempt is never before `retry_not_before`.

### Account drains and quota stops (server only)

No wrapper change; wire contract in `docs/interface-api.md` → *Account drain* and *Quota stops*.

- **Drain.** An operator drains a Claude account to a weekly target (Accounts → "Drain…"). New
  launches prefer it, scopes on it stay, and a scope that has to leave a full account (soft ceiling)
  goes to it first and scopes of other accounts move onto it, both while it has 5 points of room
  below its target (switch reason `drain`, shown as a plain string by the wrapper). At the target its scopes go
  back through the normal live switch. Under the `auto` policy the server also starts a drain to
  100 % by itself in the 24 h before an account's weekly reset (`started_by: "auto"`, *Auto-drain* in
  `docs/interface-api.md`). `quota_pool.accounts[].drain` carries the drain, and the
  recommendation tells an agent on it to keep working.
- **Quota stop.** A turn that fails with `quota_limit: true` (or a fresh 100 % reading) is
  recorded as a quota stop. The operator can resume it once: a live session with its channel
  receiver gets the same continuation as above, prefixed "An operator asked to resume this
  session.", after the switch or the reset. Under the `manual` policy the switch is requested
  as well. An ended session on a resident-daemon host is resumed from its transcript; otherwise
  the console shows `clx resume <native session id>`. The resume passes the quota policy's
  auto-resume switches, nothing else.

### Pause, switch, resume

Claude only. The turn boundary a live switch waits for (above) needs every session of the scope to
be between turns at the same moment, which busy scopes rarely reach on their own. With the policy's
`pause` on, the server asks the sessions to hold themselves for the
switch. Server contract: `docs/interface-api.md` → *Pause rounds*.

**What a session can be held at.** Claude Code runs a hook before every model request of its agent
loop and waits for it:

| Question | Answer |
| --- | --- |
| Does the next model request wait for a held `UserPromptSubmit`, `PostToolBatch`, `SubagentStart`, `Stop`? | Yes. The model answered with tokens the hook only produced after its delay. |
| Does `PostToolBatch` fire after every tool round? | Yes: after one tool, after a parallel batch (once), and after a tool call that was rejected. |
| Do subagents fire the same hooks? | Yes, with `agent_id` and `agent_type`; `SubagentStart` precedes the subagent's first request. |
| What happens to a hook past its `timeout`? | It is killed and the action proceeds. |
| Does an explicit `timeout` above 30 hold `UserPromptSubmit`? | Yes (35 s held with `timeout: 60`). |
| How does a turn continue after a Stop hook answers `block`? | With another model request and no `UserPromptSubmit`. A held `Stop` delays it. |
| Does a finished background task start its turn through `UserPromptSubmit`? | Yes. |
| Does Esc fire a hook? | Only the native `Interrupt` event (see the settings-registry paragraph on `Interrupt` above), which the wrapper does not register. The transcript gets a user entry `[Request interrupted by user]`. |
| Does a rewritten `.credentials.json` reach the next request of a running turn? | Yes. See *Mid-turn switch* below. |

An interactive session also runs a side request one or two seconds after each `Stop` (prompt
suggestion; it fires `SubagentStop` without `SubagentStart`). Side requests have no hook and are not
held; they finish on the token they started with.

**The gate.** Every Claude launch with the wrapper's plugin, headless ones included, runs
`cxx agent account-gate` on `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolBatch`,
`PreCompact`, `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure` and `SessionEnd` (`timeout` 330).
The hook uses no network and no broker. It works on files in one directory per lease,
`.cxx-account-<server-hash>.sessions/<lease>.gate/`, which it finds through `CXX_ACCOUNT_GATE_DIR`;
without that variable it does nothing.

- One phase file per thread (the hook's `session_id` plus `agent_id`, so a nested session cannot
  overwrite its parent): `model` (a request may be in flight), `tool` (the model answered, its tools
  run), `idle` (the turn ended) and `held` (a hook waits in the gate).
- While the wrapper's pause file is there, the hooks that can be followed by a model request wait:
  `UserPromptSubmit`, `PostToolBatch`, `PreCompact`, `SubagentStart`, `Stop` and `SubagentStop`.
  Tools that are already running finish undisturbed. A hook that arrives during a pause goes
  straight to `held` and never shows `model` on the way in, so a session that reported `paused`
  does not take that back while its tools finish. A hold ends when the wrapper removes the file,
  at the file's local deadline, when the wrapper that wrote it is gone, and after 300 s at the latest.
- `cxx agent poll --hook Stop` tells the gate when it answers `block`, so a turn that continues is
  recorded as `model` and not as ended.
- A `model` phase no hook has touched for 10 minutes does not count, and neither does one whose
  transcript ends with the interrupt entry: an interrupted turn must not block every round.

**The round, from the session's side.**

1. The first hook of a launch proves that it is gated. The wrapper reports `capable` once with
   `POST /auth/sessions/pause`, and again when a heartbeat says the lease lost the flag (the server
   re-reserved it). A server without the route (404 `Route not found`, or 405) is not asked again
   by that launch; a 404 for a lease the server does not know is.
2. The server's pause arrives in the snapshot of the lease's provider stream
   (`pause: {round, deadline, ready}`). The wrapper measures the time left on the server's clock,
   writes the pause file with a local deadline and watches its own phase files. When no thread is in
   `model` it reports `paused`. If a thread goes on after that, it reports `running`.
3. The switch supervisor flushes the old account's credentials as soon as its session is asked to
   pause. A flush that fails is reported as `failed` at once, so nobody is held for the whole budget.
4. When the stream says `ready` and the gates of every live session of the scope agree, the
   supervisor treats that as a turn boundary: flush (skipped when the credentials file has not
   changed since step 3), commit with `pause_round`, write. A commit or flush error ends the round
   with `failed`; a commit another session of the scope won is not reported.
5. After the write the supervisor reports `done`, the server clears the pause on every lease, and
   each wrapper removes its pause file. The held hooks return and the next request of every session
   runs on the new account.

**What does not change.** The commit is generation-fenced and repeatable, the credential write is a
strict CAS, and the repair flag covers a commit whose write is outstanding. A pause only changes when
the quiet moment occurs.

**Committed but not written.** Inside a round the sessions are mid-turn, so a write that misses
leaves a busy scope behind. The wait for a turn that started between commit and write ends after
60 s and counts as an attempt. While the
scope is busy and the repair flag has been set for five minutes or longer, the wrapper repeats
`credential_write: "unfinished"` at every poll; the server then pauses the scope for the write. The
age matters: the flag is also set before every commit and on every adopted sibling switch and
normally clears within seconds, so a young flag on a busy scope says nothing. In a ready round
without a directive the repair check ends the round whatever it finds: `done` when the file already
belongs to the bound account or once it has written it, `failed` when it cannot check.

### Mid-turn switch

Claude only. Quota is used while a turn runs, not while sessions sit idle. A switch off an account near
its ceiling that waits for a turn boundary therefore mostly comes after the provider refused the turn,
and that includes a scope-wide gap between model requests. So a committed switch is written at once,
whatever the sessions of the scope are doing. Nobody is held, and no pause file is written.

**Why this works.** Before every model request Claude Code runs its OAuth refresh check, which compares
the credentials file's mtime with the last one it saw and drops its cached credentials when it changed.
So every request issued after a rewrite (temporary file plus rename) uses the new token, in the main
thread, in subagents and in every process sharing the directory, while a request already in flight
finishes on the old token and is not repeated. Earlier turns' thinking blocks go to the other account
just as at a turn boundary.

**The write.** The same strict generation CAS as at a turn boundary, without the own turn gate. A rotation
of the old account that landed first is flushed and the write repeated. A refresh of the old account that
was already in flight can still save its tokens over the new file afterwards. The background session sync
then uploads that login under its own account and sets the repair flag, because the file no longer holds
the bound account's login, and the repair is written mid-turn the same way. Repairs do not wait for a
quiet scope either. The wrapper does not take Claude Code's internal `.oauth_refresh.lock`, which is not a
documented interface.

**Fallback.** The turn-boundary path above, with the forced boundary below, runs instead

- when `CXX_CLAUDE_SWITCH_AT=turn` is set for the launch,
- for 10 minutes after three mid-turn writes in a row did not go through (a CAS lost to rotations, a write
  error), so a scope whose file keeps changing is held at its hooks,
- and while the server has begun a pause round for the scope: the switch waits until the round is ready and
  then runs in it (commit with `pause_round`, then `done`).

**What this makes harmless.** Two edge cases need no guard, because a request in flight
keeps its token and every request issued after the rewrite reads the new file:

- A subagent `model` phase that no hook has touched for 10 minutes does not count (`accountgate`
  `modelStale`), also when its request is in fact still running. That straggler finishes on the old
  account and its next request uses the new one.
- On the turn-boundary fallback the writer holds its own turn gate and looks at its siblings once more
  right before the write. A sibling whose prompt is admitted while the file is being written is not
  excluded. Its requests read the new file.

**Native adoption report.** The write completes the switch (notice, repair flag) as above;
whether Claude Code actually runs on the new file is reported separately with the proposed
`POST /auth/sessions/adopted {engine: "claude", session_id, account_id, binding_generation, evidence}`, so
the server can let a continuation wait for it. Claude Code hands nothing account-specific to hooks or to
the statusline (`rate_limits` are the last response's windows, not an identity), so the strongest signal
the wrapper observes is a request boundary after the rewrite: a gate hook of this launch recorded a thread
in the `model` phase (`UserPromptSubmit`, `PostToolBatch`, `PreCompact`, `SubagentStart`, a blocked
`Stop`) later than the credentials file's mtime. That request's OAuth check rereads the file, so the
evidence is `reload`. `PreToolUse` and an ending `Stop` can follow a request sent before the write and do
not count. The file must still be the bound account's: the pair the switch wrote, or a change at least 10 s
old with the repair flag clear (a late refresh of the account left raises it). A launch without gate hooks
reports nothing, and an idle session reports nothing until its next prompt: a server that lets a
continuation wait for the report must bound that wait. The report is sent once per binding, only while the scope is still bound to that account
and generation, and also by a sibling launch that adopted the binding from its heartbeat. A server without
the route (404 `Route not found`, or 405) is not asked again by the process; a refusal is not retried, other
failures up to four times.

**When it happens.** The switch runs when the server issues the directive, so the server's policy
decides how far before the provider's limit that is (`docs/interface-api.md` → *Distribution policy*):
at the policy ceiling a move is immediate whatever the dwell, and so is a move
from an account at or above `soft_ceiling` to one below it (every strategy, `balanced` included). Other
moves wait for `min_dwell_minutes` (`balanced` by its band).

### Forced boundaries, lease-less launches and the next-launch account

Claude only. A forced boundary is the fallback of the mid-turn switch above, for scopes whose busy
sessions never leave a common gap and are not pause-capable on the server.

**When a switch is forced.** A pending switch stops waiting for a natural gap when it is

- urgent (the server's `urgent`: an explicit operator, host or agent request, or the bound account is
  unusable or at its hand-over ceiling; also `bound_account_usable: false`) and pending for 150 s,
- urgent and already pending when this launch took its lease (its native child has not run yet),
- any other switch pending for 20 minutes (balancing moves cost nothing to wait for, but must converge),
- or the repair flag says the credentials file lags a committed binding: urgent (set by a launch or a
  join that adopted a moved binding) at once, otherwise after 150 s.

The age counts from when this process first saw the directive, or from the server's `requested_at` when
that is earlier, so a launch joining a scope whose switch has waited for an hour does not start the clock
again.

**The forced boundary.** One switch supervisor of the scope takes `force.lock` in the scope's marker
directory and writes its own pause file into the hook gate of every live managed launch of the scope
(its own and lease-less ones included): a pause round driven by the wrapper, not by the server, so no
`pause_capable` flag is needed. The hooks hold every thread at its next `UserPromptSubmit`,
`PostToolBatch`, `SubagentStart`, `PreCompact`, `Stop` or `SubagentStop`, exactly as in a server round.
When no gated thread is in a model request the scope counts as idle: flush, commit, write, and the pause
files are removed. A round waits 90 s, later rounds 240 s, with 10 s of free running in between; the hold
never exceeds 295 s, hooks stop waiting when the wrapper that wrote the file is gone, and a pause round of
the server (or another wrapper's) wins and the forced round yields. A round that reached the boundary
but whose switch did not go through (a flush or commit error) doubles the pause before the next one, up
to 10 minutes. Subagent transcripts and the transcript heuristic play no part once a switch is forced.

**Who is not waited for once a switch is forced.**

- A session without a gate (started without the plugin). It cannot be
  held. (A gate hook with an empty `CXX_ACCOUNT_GATE_DIR` and no session uses the scope's shared gate
  `.cxx-account-<server-hash>.sessions/scope.gate/`, which forced boundaries hold once a hook ran there.) An in-flight request finishes on the token it started with, Claude Code reloads the credentials file when its mtime changes before its next
  request, the write is a strict generation CAS so a native rotation that landed first wins and is
  flushed, and the repair flag brings back a file that a later rotation of the old account overwrote.
- A gated thread whose model request outlasts the rounds: after 10 minutes of forcing the scope is taken
  as it is at the end of a round. The held threads stay held; a request still in flight finishes on its
  token as above.

**Lease-less launches.** A managed Claude launch that got no provider lease (server unreachable at
launch, pool off or with one account) gets a session marker (`"leaseless": true`) and a hook gate
too, so a forced boundary holds it. It is not offered to the server as a session (`accounts use` and the
switch routes skip it). Every 2 minutes it checks `GET /auth/accounts`; once the pool has two or more
accounts it joins with a lease under the same ID (no credential write: an adopted binding becomes an
urgent repair) and starts its own switch supervisor. Its agent tools `account_status` / `account_switch`
answer before the join too: through a leased session of the scope when one runs, otherwise from the
pool listing and as a next-launch choice.

**`clx accounts use` without a running session.** It records the account for the next launch
(`~/.cxx/accounts/claude.desired`, as `cdx|cgx|ckx accounts use` do). The next launch sends it as `prefer_account_id`, also next to lease-less running
sessions (instead of their account as a strict `account_id`), and adopts whatever the server binds. When
another lease pins the scope, the launch asks for a live switch to the chosen account (reason `host`,
urgent), which is then forced at once.

**Status.** The statusline names the binding file's account and, while a repair is pending, the account
the credentials still hold: `#9 Cod (still #1, switching)`. `clx status` and `clx doctor` show a pending
repair with its age ("credentials file still on #1, bound #9 (repair pending for 4m12s; forced at the
next hook of every session)"); doctor warns when it is older than 5 minutes. The repair flag is JSON
(`since`, `from_account_id`, `bound_account_id`, `urgent`); a flag holding only its time still reads.

**Who is not paused.** A launch without the plugin (agent messaging off) and a timed lease have no
gate or no stream. Their scope gets no server round and waits for a turn boundary; the Accounts page
names the session.

### Pools on the card, `status`, `doctor` and the statusline

With more than one account, `quota_pool` (on `/auth` and on the
`/sync/bootstrap` auth block that a launch reuses) drives these surfaces. A
single account shows only its own bars.

- **Startup card and `clx status`.** The Quota section keeps the bars of the
  account in use. Below them it lists every account: `●` (ASCII `*`) marks the
  bound account and `→` (`>`) the target of a pending switch. Each row shows 5h
  and 7d usage or `no reading`, plus a state: `in use`, `switching here`,
  `next launch`, `paused`, `unverified`, `budget blocked`, `at limit`, or
  `reported <age> ago`. The minimal form prints one
  `account | id=… | label=… | 5h=…% | 7d=…% | bound=true | switch_target=true | <state>`
  line per account.
  - The `5h` and `7d` cells are padded to the widest value in the pool, so the
    `7d` column and the state line up whatever the 5h cell shows (`-`, `0%`,
    `100%`).
  - No prose note follows the rows: they already show binding, target and limits. Account
    count, policy, binding generation, a pending switch's timing and the
    server's routine pool message are left to `accounts list`. Only two
    things remain under the rows: a pending credentials repair
    ("Account pool: credentials file not yet on #N …") and a `pause`
    recommendation, meaning the whole pool is full, printed as the server
    sends it. The orange quota warning does not repeat the pool message
    either; a local "pause" suggestion is dropped while another account
    has room. No CLI answer, agent tool note or help text says
    a switch waits for a "turn boundary".
  - `status` also reads `GET /auth/accounts` with the scope's live session, so
    its rows mark a pending switch target. A failed read keeps the `/auth`
    answer's pool.
- **No false alarms while the pool has headroom.**
  - A high reading or forecast on the bound account does not raise
    `quota high`, "needs attention" or the forecast escalation. The forecast
    stays visible in dim text.
  - A freshly bound account without any report shows "No usage reported yet
    for the bound account." instead of a telemetry warning.
  - Stale, invalid or expired reports still warn.
  - With a live switch (Claude), an emulated-budget "pause" suggestion is
    dropped. Codex, Grok and Kimi keep it, because their run stays on its
    account.
  - If no account has headroom, the single-account warnings apply.
- **`clx doctor`.** An `Accounts` row appears for a multi-account pool. It
  shows: account count, usable count, policy, bound account and generation,
  pending switch, and compact usage (`#1 87%, #8 no reading`). Severity:
  - FAIL: no usable account. The hint is to verify or re-enable an account on
    the Accounts page, or `clx accounts add`.
  - WARN: the bound account is paused, unverified or removed.
  - WARN: every account is at its limit (a `pause` recommendation, or the bound
    account at the ceiling with no headroom elsewhere).
  - OK otherwise, including one high account in a pool that still has
    headroom.
- **Statusline.** With more than one account, the statusline appends the bound
  account, e.g. `#8 firstname.lastname@acme…` (labels are cut at 24
  characters). Its source is the binding file
  `.cxx-account-<server-hash>.json`, which stores two display-only keys,
  `account_label` and `pool_size`, beside `account_id`:
  - They are refreshed from every verified `/auth` and `/sync/bootstrap`
    answer and from lease and switch results. A process that has not seen a
    pooled answer keeps the file's `pool_size`. A switch or adoption counts as
    proof of at least two accounts.
  - Only `account_id` carries authority. A writer that drops the two keys
    only hides the segment until the next answer.
- `clx accounts` messages are English, like the rest of the CLI.

#### Quota pace

The server's quota pace (`docs/interface-api.md` → *Quota pace*) adds
`quota_pool.pace` `{verdict, headline, line, statusline, computed_at}` and
`accounts[].pace` (the account's cell text) to pooled answers. The wrapper only
renders these strings; it computes nothing. An answer without them shows no
pace. Like the pool rows, pace appears only for a
pool of more than one account.

- **Card and `status`.** A dim `Pace: <line>` follows the account rows, e.g.
  `Pace: Room to spare: 52 points expire unused at 0.67/h; 1.1-2.7/h uses them`.
  The minimal form adds `pace | verdict=room | <line>`. `status` falls back to
  the `/auth` answer's pace when `GET /auth/accounts` carries none.
- **`clx doctor`.** The `Accounts` row appends `; pace <verdict>`. Pace is
  advisory and never changes the row's severity.
- **`clx accounts list`.** A `PACE` column after `7D` shows `accounts[].pace`
  (`on pace`, `ahead +5`, `behind -12`, `expires 48`, `not counted`) or `–`.
  After the Recommendation line it prints `Pace (<verdict>): <line>`. `--json`
  passes the raw response through.
- **Statusline.** The `/claude/usage/report` response carries
  `pace: {statusline, computed_at}`. The reporter stores it as `pace` and
  `pace_at` in its report state file, and the statusline appends the token
  (e.g. `pool room +0.4/h`) while `pace_at` is at most 30 minutes old. A
  response without pace keeps the previous token, which ages out on its own
  timestamp. No extra request is made and the 800 ms budget is unchanged; the
  token lags by at most one report.
- When an answer carries no `headroom`, the card's pool ceiling follows the
  server's `policyCeiling`: the hard ceiling under automatic exhaust **and**
  reset_aware.

## Wake / Cron and explicit persistent recovery

The shared `wake-cron` Skill and `schedule_*` MCP tools support scheduled prompts and explicitly requested persistent native-session recovery. Recovery uses the per-user background worker, original cwd and engine-specific native resume adapter; that worker runs only on a persistent host, and the API refuses persistent schedules for agents elsewhere (`schedule_host_not_persistent`, see [host runtime policy](host-runtime-policy.md)). A missing native transcript blocks recovery, without a fresh-session fallback. Linux supervision may terminate only its own child after a configured progress timeout and fresh policy/binding checks; active child tools and open operator prompts are protected. See [scheduling contract](interface-api.md#agent-wake--cron-schedules).

### Work outcomes and recovery (execution contract v2)

The wrapper advertises `execution_contract_version: 2`. Newly queued requests,
conference TASK dispatches and wakes wait for a compatible adapter; informational
traffic and already accepted executions remain compatible. The worker and
live/listen adapters confirm durable acceptance before exposing work. Missing native
transcripts stop ordinary jobs too: replacement requires an explicit operator request,
then `agent_fresh_start_approve(message_id, version, reason)` with the MCP operator bearer
and an authenticated host, or the signed-in admin fresh-start action. A normal host or bridge
credential cannot discover or invoke the approval tool. MCP records `operator:host:<id>`
as the actor, while the admin action identifies the signed-in administrator. Grants are bound to the message and target binding, consumed once on acceptance,
and forbidden for schedules. Ordinary ambiguous executions are never automatically rerun.

`agent_task_result(message_id, task_result)` completes accepted work; `agent_reply` may
include the same result and completes work atomically with the reply. A claimed reply
with `delivery_class: progress` and no `task_result` is a non-terminal status update:
the work stays `accepted` and held, so later progress and the real result still succeed
(the wrapper sends `progress` even without negotiated `queue_delivery_v1`). An explicit
`coordination` reply without a result is refused before sending on held work (session API
returns 422). Send the question with `agent_send` to the requester using the same
`conversation_id` and `delivery_class: coordination`. Other result-less replies finish as `unknown`. A result contains
`status` (`succeeded|failed|blocked|unknown`), `summary` (4096 UTF-8 bytes maximum) and
optional `evidence` (up to 20 `{description, reference}` objects). Bodies are encrypted;
metadata lists only the status. Per-claim writes are idempotent; a different result conflicts.
Both tools' receipts echo the recorded outcome as top-level `task_result` (`status`, `summary`,
`stored_at`); a reply's `message.task_result_status` is the reply row's and stays null. A later
`agent_task_result` for work this process already finished returns `already_recorded` for the same
result and `agent_task_result_conflict` for a different one (see `interface-api.md`).
Canceling a request tells the session working on it during its turn (`WORK-CANCELED/1`). A reply
after that fails with `conversation_canceled:` and says who canceled, when and why, that the reply
was neither stored nor delivered, and which outcome is recorded.
Native background final output is one JSON object with `content` and `task_result`.
Missing/invalid reports, listening and successful process exit never imply task success.
These are agent-reported outcomes, not independent verification.

Persistent schedules optionally accept `max_recovery_attempts` (null: unlimited).
Retries double from the base interval, cap at max(base, 1h), add 0–20% positive jitter
and honor later provider reset times. Three failed recovery attempts raise a warning;
exhausting the limit pauses the entire schedule with `pause_reason: recovery_limit_reached`.
Explicit re-enabling starts a new run and counter; history remains. Domain failure alone
never starts recovery. Pause/delete prevents pending attempts while accepted work continues.
The canonical fleet AGENTS guidance and shared Wake / Cron Skill describe these rules.

A result-only peer completion also queues one correlated reply containing its summary in the same transaction; wakes produce no peer reply. Retrying the same result never queues a second summary.

Account launch reservations retry transient HTTP 502/503/504 responses up to four times (1, 2, 4, 8 seconds), using the same session ID and preserving the account used by active local processes. Other failures still abort launch.

Git Director requires absolute directory facts. Re-register the correct clone when `git_director_worktree_ambiguous` is returned; a live lease on an old mapping must be released before reassignment. This contract is shared across all engines.

Fresh native conversations receive a new messaging address even in the same
working directory. Exact transcript resumes retain their mailbox, including
picker/continue resumes after the native identity report. A native identity
change switches mailboxes; old mail and subscriptions remain on the old address.
Informational mail without native continuity cannot spawn a replacement agent.

## German launch names and translation

With Agent Messaging enabled, each new managed Codex, Claude, Grok or Kimi
launch gets a random free German female given name from the server's pre-filled
pool of 664 names (including Claudia, Tanja, Jessica and Paula). A new launch
avoids names that look or sound like one another agent holds (Rosalie and
Rosalia) as long as a distinct name is free. Allocation is transactional and
idempotent for a launch ID. The session title is `(Claudia) Task title`; the
task title is preserved separately.

New conversations receive a name; resuming the same native transcript restores
its current recorded name (the address's newest name lease) and UUID, including
picker/continue resumes discovered by the receiver. Same-launch bridge recovery
preserves its confirmed name. Exit, bridge expiry or abandonment of a
disconnected session starts a 24-hour quarantine.
A resume can reclaim its own name during quarantine or after expiry while free.
A resume that takes its address over from a detached lifecycle of the same
transcript (closed terminal, finished relay turn; never a live attached holder)
takes that lifecycle's name with it and ends its name lease. A holder counts as
detached only after 60 seconds without an attachment (and at least 60 seconds
after an API owner start), so a blip or communicator restart never loses it.
While a host-daemon delivery turn (`peer_delivery`) or a detached holder inside
that grace holds the transcript, registration returns HTTP 409
`agent_messaging_address_busy` with `holder_invocation_kind` and
`holder_detached`; an operator resume prints a waiting line and
retries every 2 seconds for up to 3 minutes. A live attached holder refuses at once.
If the name outlived its quarantine and now belongs to another identity, the
resume keeps its UUID, address and history and continues under a fresh name.
Registration reports `name_status: "renamed"` and `renamed_from`; the wrapper
prints one line and the launch identity context tells the agent to call
`agent_session_name` again and to tell its peers and operator that the old
name is now the new one (same UUID). The next resume keeps the replacement.
Same-launch recovery adopts a server-side rename the same way instead of
failing. Names remain reusable after 24 hours, so keep UUIDs for durable
references. `clx --resume ID --fork-session` starts a new identity and leaves
ID's address and name alone (Codex forks and Grok `--fork-session` already did).
Messaging-enabled launches require a confirmed name before
starting the native provider. Registration advertises `launch_identity_version: 1`;
an exhausted pool returns `agent_name_pool_exhausted` and rolls back allocation.
A registration without that capability can still receive `name: null`; names are never duplicated.
Legacy records remain unnamed until launch registration.

`cxx agent translate Claudia` prints the canonical UUID;
`cxx agent translate <uuid>` (also `agent:<uuid>`) prints the current/latest
name. Add `--json` for name, UUID, address, launch ID, active/ended status and
quarantine timestamps. Outside a managed launch it uses the installed signed
host configuration without registering a launch. Inside one it uses the
private session broker. MCP exposes `agent_translate` with `{value: string}`.
Names are case-insensitive; German umlauts accept their `ae`/`oe`/`ue` spellings.

Message/request recipients and conference invitation recipients accept names
directly. Accepted messages and invitations persist the resolved UUID and
historical names, including receipt retries after reuse. An expired unassigned
name returns `agent_name_not_found`; UUID lookup still returns its latest
historical assignment. Manual aliases cannot claim pool names; pre-existing
alias collisions keep the affected name out of allocation.


### Confirmed launch identity

An unconfirmed registration reports its HTTP failure status
instead of implying that the server returned an unnamed registration. Server
response bodies are excluded from this diagnostic; the identity gate is unchanged.
The one exception is a 4xx refusal whose code is on the wrapper's known list
(`agent_messaging_address_busy`, `agent_messaging_binding_stale`, ...): the refusal then names the server's
`message` next to the code, for example `registration unavailable (HTTP 409:
...); native launch refused (agent_messaging_address_busy)`.
The message is reduced to one printable line of at most 200 characters and is
dropped if it contains a URL; unknown codes stay `api_rejected` and 5xx bodies
stay hidden. Exit status and refusal are unchanged.

Before any messaging-enabled provider starts, the wrapper confirms its name,
engine, launch ID and canonical address with the authenticated session-bound
`POST /host/agent-sessions/:id/agent-messaging/self` (`{}` body, bridge token).
The response contains `identity_version: 1`, `name`, `uuid`, `address`,
`session_id`, nullable `native_session_id`, `engine`, `binding_generation`,
`previous_names` for this address and nullable `task_title` for the current binding.
MCP exposes the same read-only lookup as `agent_self` without arguments.
Ended, expired, disabled or stale bindings cannot read another launch's identity.
A missing endpoint, API outage, empty name or mismatched confirmation refuses
the native launch. Signed messaging-disabled local launches need no confirmation.

The confirmed name and launch ID are passed per launch through Codex
`developer_instructions`, Claude `--append-system-prompt`, or Grok `--rules`.
Existing developer/append instructions are preserved; shared AGENTS/config files
never contain a launch identity. Claude resumes use `--system-prompt-snapshot off`
so the prior launch's stored identity is not replayed as the current system prompt.
The context does not state the agent address. It is fixed before the provider
starts, and a later native binding (a picker/continue resume, `/clear`, or another
reported native identity) can rebind the launch to another address while keeping
the launch name and launch ID, so `agent_self` is the only source of the address.
The agent is instructed to read `agent_self` at startup and after resume/recovery.
Delivery of context does not prove that a model obeys instructions.

Server and Android session labels remain `(Name) Task title`. With automatic
reception, naming synchronization also updates the exactly bound native title
through Codex `thread/name/set`, Grok `_x.ai/session/rename`, or Claude's
append-only `custom-title` metadata. Claude new launches also use `--name`.
Historical names for the same address are removed from existing prefixes on resume;
the bare task title remains separate. Naming errors retry without disabling message
reception. Headless or receiver-disabled launches retain server/Android labels
and model context, without a guarantee of native title synchronization.


## Native memory reminders

Malformed markers in an enabled reminder produce a warning
and leave the entire affected file unchanged; the remaining sync proceeds.
Cleanup and file-access failures remain errors.

The Claude reminder is maintained in existing `~/.claude/projects/*/memory/MEMORY.md`
indices and the active project's native index, deriving the canonical Git working-copy
root across subdirectories and linked worktrees. Long project keys use Claude's native
200-character prefix and signed-32-bit UTF-16 hash suffix. User `autoMemoryDirectory`,
trusted repository/local selectors, explicit `--settings` JSON/file and managed policy
selectors are respected (policy wins), including `--setting-sources` exclusions.
Project `.claude/settings.json` is read from the session working directory, with
no parent-directory fallback. On POSIX, canonical local settings come from the
main repository root's `.claude/settings.local.json` when owned by the running
user and the repository root is not that user's home. Existing cwd-local settings
merge beneath that canonical local file for native compatibility. The default memory index
stays shared with the main checkout. Tracked or symlinked local settings, and
files remembered by native `localSettingsSeenGitTracked`, are repository-supplied;
untracked nonsymlink local settings are operator-owned. Repository-supplied
selectors require an existing native workspace-trust receipt; settings must
select an absolute or `~/` path.
Memory selectors follow native option grammar: option values
and prompt text after `--` cannot masquerade as `--settings` or
`--setting-sources`. With `permissions.blockReadsOutsideWorkingDirectories`
true in any enabled settings source, a repository-selected memory directory
does not receive a reminder or trigger an index scan; previously owned reminder
blocks are removed through the ownership manifest, preserving local notes.
Explicit CLI, user and managed-policy directory selections remain supported.
The wrapper already strips `CLAUDE_CONFIG_DIR`, so its inherited project-directory-name
selector does not redirect a managed launch. Owned custom locations remain
tracked for cleanup after a setting changes. Native auto-memory switches
are unchanged. Claude can search and read central memories using MCP, but its built-in auto-memory remains file-based; no native
MCP storage backend is configured. The managed index block is only a routing
reminder, not a local copy of central knowledge. See Anthropic's
[auto-memory documentation](https://code.claude.com/docs/en/memory#auto-memory).

While its auto memory is on, Claude Code's system prompt has a `# Memory` section that tells the
model to write facts to the project's memory directory "directly with the Write tool", and the first
message carries `MEMORY.md` as background context. The served Memory section and the reminder
say that the operator's rule wins over that prompt; what stays allowed is in
[interface-api.md](interface-api.md#native-memory-reminders) → *Which memory instruction wins*.

### Switching Claude's own memory off

`autoMemoryEnabled: false` in `settings.json` removes the prompt section and the loaded
`MEMORY.md`, and with it the reminder. The files stay on disk. Measured on 2.1.358 (2026-12-29)
against a local mock API, with `--print` and in a terminal session: without the key, or with
`true`, both parts are sent; with `false` neither is. `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` has the
same effect. A project's `.claude/settings.json` and `--settings` each beat the user's file in both
directions, so a repository can switch the memory on again.

The switch is **Engines → Claude → Claude's own memory** (`GET|POST /admin/claude-own-memory`,
`versions` row `claude_own_memory`, `api/src/services/claude-session-switches.ts`). It is on unless
somebody turns it off, because `false` also stops loading the notes a user already has. Off, the
rendered `settings.json` carries `autoMemoryEnabled: false` as an owned path: clx merges it into each
user's `~/.claude/settings.json` and removes it with the next sync after the switch is back on. On,
the fleet sends nothing and a user's own `autoMemoryEnabled` is left alone. There is no such value for
one host or one user. Until 2026-12-30 it was a native setting; migration 0244 took a stored `false`
over, new input with the key in `native_settings` is refused with the name of the switch.

### Claude's feedback questions

Claude Code asks now and then "How is Claude doing this session?", with a variant right after a
conversation was compacted, and may follow up with "Can Anthropic look at your session transcript to
help us improve Claude Code?" ([session quality surveys](https://code.claude.com/docs/en/data-usage)).
The rating alone sends no conversation; the transcript is uploaded only after a yes.

**Engines → Claude → Feedback questions from Claude** (`GET|POST /admin/claude-feedback-survey`,
`versions` row `claude_feedback_survey`) decides for the fleet and is off by default. Off, the rendered
`settings.json` carries `env.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY = "1"`, Claude Code's documented
switch, as an owned path of its own; other variables of the user stay. It wins over the same name under
Environment variables. On, the fleet sends nothing.

What is known: the documentation says that the variable disables the surveys. In the readable code of
2.1.110 both the session survey and the one after compacting check it; `feedbackSurveyRate` is read only
by the first, so it is not enough. 2.1.358 ships no readable code, and because the question appears at
random its absence was not measured there. `DISABLE_TELEMETRY` and
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` would silence it too but also take away feature flags and
Remote Control, so the fleet does not use them.

The additive bootstrap contract, marker ownership, cleanup and failure behavior are
documented in [interface-api.md](interface-api.md#native-memory-reminders).

## Watchdog

A clean exit or user interrupt carries `user_stop` in the
retried session-finish receipt. The server atomically stops the bound Watchdog
and pending internal recovery, while preserving accepted work and ordinary
Wake/Cron schedules. Worker completion retains its durable task-outcome contract.
An undelivered finish receipt remains indistinguishable from connection loss.

`cxx watchdog` also works through this engine's wrapper alias. In a managed session,
`watchdog status`, `watchdog on --task-key KEY --stdin` and
`watchdog off --id UUID --version N` use the private session bridge. Outside a session,
activation requires `--target agent:UUID` and a signed fleet host configuration;
status supports `--id`/`--target`. The host key reaches only agents of its own host, and an
untrusted host only inside its access window: another host's target is refused
(`watchdog_other_host`), another host's watchdog id answers `watchdog_not_found`. Continuation text is read from stdin, never argv.
Options: `--duration 2h`, `--progress-timeout 10m`, `--version N` for an update.
AI uses the managed `#watchdog` Skill and four local MCP tools (get/enable/disable/finish).
Defaults are 2 hours lifetime, 10 minutes progress timeout, server keep-alives every
15 seconds. Recovery pins native identity/cwd/engine and uses the schedule execution
contract with 5-minute exponential backoff and provider reset hints. STOP/off/result
or deadline ends future recovery; expiry leaves accepted work running. Active tools,
open user questions and fresh authorization fence local termination. Three missed
keep-alives suspend termination and reconnect. Agent Messaging in Admin controls the
same records; Portal status is read-only. See `docs/interface-api.md` for the wire contract.
Plain progress (`watchdog/activity` without a failure) is reported at most every 30 seconds per session; failure reports are immediate. A plain report the server refused or did not answer waits for the next 30-second window instead of being resent on every 5-second poll.

Claude native observation hooks forward root `StopFailure` and explicit `SessionEnd`
through the private bridge. Capacity/overload is retriable; permanent provider errors
block; hooks return no decision and never change permission policy.

The `StopFailure` hook tells a usage limit of the account from a
transient shortage, for Claude only (`CXX_AGENT_PORTAL_ENGINE=claude`; Grok sends
`StopFailure` through the same command without this classification):

- A usage limit is `error: "rate_limit"`, or wording such as "usage limit", "You've hit
  your limit", "hit your session / 5-hour / weekly / Opus limit", "quota limit", "rate
  limit"; "usage limit" and "hit your … limit" without a telling error kind are
  `capacity`. "overloaded" and "at capacity"
  stay a transient shortage, and an organisation's "spend limit" stays a billing matter.
- A usage limit is reported with `quota_limit: true`. Nothing of the provider's wording
  leaves the hook.
- The reset Claude Code prints becomes `retry_not_before` when it can be placed exactly:
  "resets 3pm (Europe/Berlin)", "resets 3:30pm (…)", "resets at 3pm (…)", "resets Nov 28,
  3pm (…)", "resets Jan 2, 2027, 9am (…)" and "usage limit reached|<epoch
  seconds>". A clock time without a date is its next occurrence. A reset without a named
  IANA zone, with an unknown zone, in the past, or more than 31 days ahead is left out;
  nothing is guessed. Of several resets in one message the latest is sent.

What the server does with it is described under *Continuing a quota-failed turn on another
account* above.
Hook payload contract: [Claude hooks reference](https://code.claude.com/docs/en/hooks).

**Failure reports survive a failed upload (all engines).** The hook is a
short-lived process that posts once, so the long-lived supervisor keeps the report until
the server has it:

- Every failure report to the private broker carries the header
  `X-Cxx-Watchdog-Observation: <32 hex>`, the observation id of one failed native turn.
  A hook derives it from its payload (engine, native session id, event, payload digest
  and the transcript's length); the Codex receiver from engine, native session id and
  native turn id. Retries keep it. The header never travels upstream: the activity schema
  is `.strict()` and would refuse an unknown field.
- The broker (the long-lived supervisor) persists the observation before it forwards
  anything: `~/.cxx/receipts/<server digest>/watchdog-observations/<session digest>/<id>.json`,
  mode 0600, next to the provider-release receipts. It holds the classification,
  `quota_limit`, `retry_not_before`, native session id, the account id and binding
  generation the launch ran on when the report arrived, and timestamps. No token, prompt
  or provider wording.
- An unacknowledged observation is replayed with the same body (1 s, doubling to 60 s)
  until a 2xx; only then is it removed. A repeated report of an id already acknowledged
  is answered 200 without a second upload. A 4xx other than 408/409/425/429 settles it.
- Without `failure_account_v1` a replay goes out only while the launch is still on the
  recorded account and binding generation, because the report would then be attributed
  to the session's *current* account; after a switch such an observation is dropped.
  With the flag the replay is stamped with the recorded binding and attributed to that
  account.
- At exit the supervisor replays once more (2 s budget) and Finish carries the newest
  unacknowledged observation as `watchdog_observation` (`observation_id`, `engine`,
  `native_session_id`, `failure`, `quota_limit`, `retry_not_before`, `account_id`,
  `binding_generation`, `observed_at`) beside `watchdog_failure`. After a successful
  Finish the session's spool is removed; records older than 24 h are swept, at most 32 per
  session are kept. Provider work is never replayed, only the report.

The server advertises `watchdog_observation_v1: true` in the registration answer and
the watchdog snapshot (`failure_account_v1` in the snapshot only). The broker sends
`observation_id` upstream only with `watchdog_observation_v1`, `account_id` and
`binding_generation` only with `failure_account_v1`, and Finish `watchdog_observation`
(also with `last_progress_at` and `termination_unconfirmed`) only with
`watchdog_observation_v1`. A server that refuses these fields after advertising them
(400/422) gets the unstamped report once and no new field again from that session. Activity dedupes by `(session id, observation_id)`, Finish applies a carried
`watchdog_observation` through the same path before the session ends, and a refusal
stamped with the account a scope just left is still recorded against that account
(*Failure observations* above, interface-api.md → *Failure observations*). With that
capability the rule that drops a replay after a switch does not apply; a stamped
replay is attributed to the account it names.

### Host update output

`cxx update [--minimal]` first refreshes the signed host engine assignments,
adding configs and aliases for newly assigned engines and
removing them for engines explicitly unassigned by the server. It then checks
the shared wrapper once, updating and restarting it first when needed. Native Codex, Claude, Grok and Kimi checks and installations run in
parallel (at most four engine workers); credential guards remain sequential,
and managed content/auth sync and version reports follow in Codex, Claude,
Grok, Kimi order after all installs finish. Every assigned engine gets a result,
including newly added, unchanged or suspended engines. Fleet suspension keeps
configs, aliases and installed CLIs; uncertain assignment probes preserve the
existing layout and fail the update. Removal preserves provider binaries and
user session data.
Equal wrapper versions mean up to date: no artifact download, replacement or
restart. New wrapper releases are SHA256-verified and atomically installed,
then the new binary continues the engine phases without repeating the wrapper
receipt. Downgrades and unverifiable wrapper versions are refused.

Update runs use compact engine-colored rows instead of startup dashboards:
animated checks and installation stages, plus download bars with actual byte
counts and percentages when the server supplies a length. Unknown lengths and
npm installation use indeterminate animation. Parallel engines share one
fixed progress block: transfer labels distinguish the CLI and companion,
finished installs show waiting for sync, and completed rows remain visible.
Each component leaves one final result; only the shared renderer writes while
the block is active. Cancellation stops and joins workers before restoring
the cursor, and an engine failure leaves the other workers running. Narrow
terminals fit the row; pipes, `TERM=dumb` and `--minimal` emit
plain completion lines without cursor controls. Output goes to stderr.

On a terminal of at least 60 columns and 16 rows (UTF-8 or ASCII, with colour or
`NO_COLOR`) the rows are the `Components` of one framed update card (`docs/terminal-design.md`
section 10, TD-15): `CXX  /  UPDATE` with a verdict word (`Up to date`, `Updated`,
`Needs attention`, `Failed`, `Skipped`; `Updating` while it runs), a sentence, a facts
line (host, component count, elapsed time), one row per component and, only when the
operator has a step to take (a sync held by an active session), a numbered `Guidance`
section. The verdict is computed from the same rows that decide the exit status; a skip
the operator asked for is information (a muted `·`), never attention. The card is
repainted in place, hides the cursor once and settles into one still card;
`CXX_REDUCED_MOTION=1` keeps it still (no elapsed time until it settles). Narrower or
lower terminals keep the compact rows, with one label column wide enough for `Kimi Code`;
pipes, `TERM=dumb` and `--minimal` print them exactly as before. When the wrapper
restarts into a new release, the old release erases its card and leaves one muted line
(`· cxx update  wrapper 1.1.4 → 1.1.6 updated · restarting`) and hands its version to the
new one in `CXX_UPDATE_WRAPPER_FROM` (a hand-off marker like `CXX_UPDATE_WRAPPER_DONE`,
never inherited by other processes); the new release draws its own card, whose first row
names the update (`1.1.4 → 1.1.6  updated · restarted`). Without the version it draws the
engines only.

Fleet/host binary-update policy, fleet engine suspensions, version targets and
explicit native binary overrides are retained. Existing native sessions keep
their staged executable. Managed sync respects session locks; a pause is shown
separately from a successful binary update and returns nonzero. An engine failure
does not prevent later engines from running. Credential-preservation failure
skips that engine's sync; wrapper installation or restart failure stops remaining
work and reports skipped engines. Version-report failures also return nonzero.
Direct `cdx update` and `clx update` skip equal-version wrapper installation and
continue their own sync. They report “up to date” when an authenticated `/auth`
response supplied the matching target. When live metadata is unavailable, the
signed configuration remains an eligible update source. A matching cached target
shows the installed version with “live target unconfirmed”.
`cgx update` skips equal wrapper versions too.

### Peer discovery and send diagnostics

`agent_list` also accepts `scope: fleet|directory|project`
(default `fleet`). Directory matches canonical cwd on this host; project adds
Git subdirectories, linked worktrees and clones sharing normalized origin across
hosts. Registration automatically captures session workspace facts, independently
of Git Director. Non-Git sessions and sessions without workspace facts use directory matching; inspect
`effective_scope` and `coverage.limited` for missing metadata. Results add task
titles and match reasons while retaining presence and pagination.

Identity confirmation and advisory peer discovery run in
parallel through the registered bridge. Identity confirmation still gates native
exec; discovery retains its two-second bound and unavailable result.

After identity confirmation, each new managed launch or resume receives up to ten
online project peers in its private native context, with observation time and
remaining count. A two-second timeout or lookup failure reports unavailable and
does not block launch. Peer titles are quoted data, not instructions. Refresh
with `agent_list(scope:"project", online:true)` or
`cxx agent list --scope project --online`; page with `--limit` and `--offset`.

Outside a managed lifecycle (an ops or root shell), `cxx agent list` reads
this host's signed config and calls `POST /host/agent-messaging/list` with the
host key, printing a read-only host-scope inventory (`scope: "host"`) with
presence, resumable session ids and live/accepted work counts. `--scope host`
forces that path inside a lifecycle too. Only `--engine` and `--online` apply;
`--scope fleet|directory|checkout|project`, `--host`, `--limit` and `--offset`
are refused outside a lifecycle rather than silently dropped. Nothing is sent or
claimed. When no signed config with messaging enabled is found the error names
every searched path (under `sudo`, HOME/XDG_CONFIG_HOME select the install).
`cxx agent status` outside a lifecycle stays local and adds
`host_config_available` and a `hint` pointing at the host inventory; the other
session-only commands' refusal carries the same hint.

`agent_list` excludes your own agent and accepts `name`
(a literal case-insensitive substring of name, alias or address), `limit` (1–50,
default 50) and `offset` (default 0). If `truncated` is true, pass `next_offset`
as `offset` for the next page; `total` counts filtered peers. Live ranking can
change between pages. `online: true` returns only live peers. Messaging
`client_message_id` values must be UUIDs. Permanent request rejections do not
recommend retrying the unchanged payload; uncertain transport/server failures
and HTTP 408/429 retain the original-UUID retry hint.

### Recipient status and return notices

`agent_send`, `agent_request` (inside its send receipt), and `agent_reply`
report `recipient_presence`, `observed_at` and `delivery_hint`. `queued` means
stored by the server, not accepted or read; `resumable` means currently offline (resumed automatically only on a persistent host; elsewhere mail waits for a human restart and expires after its TTL).
The hint names a recipient claim gate closed for over two minutes
(`recipient_claim_gate`, `recipient_claim_gate_seconds`) and, for an idle
host-daemon helper, reports `recipient_daemon_relay: missing` when no daemon
relay on its host could resume it.
`agent_send` without `conversation_id` opens a new conversation. If one with the
recipient was already open, the receipt names it (`open_conversation`,
`conversation_hint`), so the next message on that topic can pass its id.
If coordination for the sender itself is still queued in that conversation, the
receipt counts it (`waiting_coordination`) and names the `agent_wait` call that
reads it.
When a recipient becomes receive-ready again, manual or automatic, still-online
senders with waiting mail receive one bundled `presence_notice` from Server.
The notice belongs to the sender's current session and never wakes a later one.
It is informational: finish with `agent_listen` once, without a reply.


## Optional host execution daemon

Hosts opt in under Remote-Sessions; the default is disabled. Linux/systemd is
required. `cxx daemon install|status|start|stop|uninstall|run` manages a separate
`cxx-daemon.service`; its account defaults to root and may be an existing user.
Installation requires root. `cxx update`, wrapper sync/cron and managed
Codex/Claude/Grok/Kimi launches reconcile an enabled service before native execution;
unprivileged runs report `sudo cxx daemon install` when the system unit is absent.
Installing the unit, or changing its account, stays an explicit
`sudo cxx daemon install`. An unprivileged run updates an
installed service whose private binary differs from the current wrapper, or whose
restart is still pending, through `sudo -n <wrapper> daemon reconcile --update-only
--sha256 <digest>` (only for a root-owned wrapper in a root-owned directory); where
sudo needs a password or refuses, the notice says why and appears once per pending
version. Staging and restart are separate: copy, unit and `daemon-reload` happen at
once, the restart only while the daemon runs no operation or peer delivery
(`docs/communicator.md` → *Host daemon updates*). Matching binaries stay silent. Accepted
daemon operations and peer deliveries do not reconcile their parent service.
Successful service reconciliation prints an enabled/start
confirmation; this confirms systemd startup, while connection health is shown
in `cxx daemon status` and the WebUI. The daemon WebSocket uses the same IPv4
preference and CA trust as relay HTTP calls, with a cancellable 35-second
connection/handshake timeout.
Agent Messaging uses the fleet switch and the current host access policy; the
retired per-host messaging flag is ignored. The account must have usable
managed engine configs and installed provider CLIs. Existing `cxx-agent`
message/auth workers remain separate. No incoming host port is opened.

The daemon authenticates an outbound WebSocket using the existing host key and
uses generation fencing and a private local journal. Starts are durable and
idempotent; losing an acceptance or result response never authorizes a second
execution. After ambiguous process loss the result is unknown, not success.
Eight remote turns may work concurrently by default; additional starts wait
at most ten minutes. Only one turn writes a native transcript at once. Idle
sessions close after 60 minutes, pending questions after 24 hours; host
settings override both. Heartbeats do not count as activity. Explicit resume
requires the same existing native transcript. Automatic recovery is separate.
A daemon resume child recognizes the writer lock held by its
parent for that exact native ID. Other wrappers and native identity changes
still acquire their own lock. A transcript reported by the SessionStart hook
(for example one picked in the resume picker) while a headless delivery turn
still holds its writer lock is refused with `native_session_busy` but kept
pending. The Claude picker displays a warning identifying the occupied
conversation. A prompt or tool call in that picker rechecks the local writer
lock. While another session holds the lock, Claude rejects the prompt or denies
the tool call and explains how to continue. The current holder can keep working,
and picking a different transcript clears the conflict. Once the writer is
free, the next prompt, tool call or receiver identity poll can claim it. The
receiver then binds the transcript and takes over its address. The relay finds the
lock held and defers (`native_session_busy`) instead of resuming the transcript
headlessly beside the open session.

MCP tools: `agent_spawn` takes `host_id`, `engine`, optional absolute `cwd`,
`title`, `prompt`, and stable UUID `client_message_id`. It returns
`operation_id`, logical `session_id`, operation `status`, the fixed
`offer_expires_at` and the current `wait` snapshot. `agent_spawn_status`
reads the session, its eventual agent address, and each operation's deadline,
wait stage and occupied/maximum slots. See the [daemon API fields](interface-api.md#optional-host-execution-daemon). Use existing messaging/calls for conversation.
`agent_stop` stops only helpers created by the calling agent; operators may
stop any remote session. Stop is cooperative, followed after 30 seconds by
SIGTERM and ten seconds later by SIGKILL to the owned process group. Offline
stops stay pending until the host reports exit. Host disable rejects new work,
drains accepted turns, closes idle sessions and stops the optional daemon.

Fleet Advisor tools: `advisor_ask` (`question`, optional `kind`
verify|tier_check|classify|general, optional `transfer_ids`, optional
`context` `["transcript", "git"]` (cxx 1.1.9+: the cxx-agent uploads a redacted
excerpt of this session's transcript and a git snapshot of its working directory as
transfers; a bundle it cannot build is named in `context_errors` and never fails
the ask), optional `engine`/`model`/`effort` (default: strongest available model at
its strongest persisted effort; see `advisor_status`), optional
`advisor_session_id` for a follow-up, which may change `kind`, `model` and `effort`
but not `engine`, optional UUID `client_message_id`, generated per call when
omitted and reused only to retry the same question),
`advisor_close` (`advisor_session_id`; the caller's done confirmation) and
`advisor_status` (`wait_seconds` 0-25 with an `advisor_session_id` waits for the
answer and returns it in full). They post to `advisor/ask|close|status` under the session's
agent-messaging routes. Each advisor is a daemon session in the stack's hidden
`advisor` container; its answers arrive as ordinary peer messages headed `ADVISOR/1`,
inside the running turn when the receiver takes immediate mail. The `advisor_ask`
result's `next_step` says which applies and how to wait. An idle close is silent; a
turn not answered within 60 minutes fails with `reason=timeout`.
The tools are served by the `cxx-agent` stdio server (in Claude Code
`mcp__plugin_cxx-receiver_cxx-agent__advisor_*`), not by the orchestrator MCP. The managed `## Fleet Advisor` block is withheld while the installed cxx
or an executing host daemon's private copy is older than 1.1.9.
Terminal advisor status includes nullable bounded `diagnostic` metadata: native
exit status and vetted startup stage/code/HTTP status. Missing or ambiguous
evidence stays null; raw stderr is never forwarded and no verdict is fabricated.
Known registration conflict codes distinguish exhausted launch names, busy native
bindings, stale bindings, session conflicts and housekeeping contention. Unknown
codes remain `api_rejected`; no automatic retry or fresh identity is implied.
See [interface-api.md](interface-api.md#fleet-advisor).

Hosts show the daemon indicator only when enabled. Green means connected and
ready with capacity; yellow means pending installation, reconnect, partial
engine readiness or full capacity; red means unavailable or blocked. Heartbeats
are sent every 15 seconds, stale at 45 seconds and expired at 90 seconds. Initial
installation gets five minutes before becoming red. Browser disconnection
never leaves a stale green indicator. Tooltip/text exposes reason, last contact
and occupied/max slots. Engine readiness dots retain their separate meaning.

### Portal message receipts

`agent_receiver_status(message_id, status)` records an explicit AI report for an
owned operator delivery: `read` confirms reading, `working` confirms handling has
started. The injected instruction requests this before handling. Transport acceptance
alone does not mark a message read. Status calls use stable event IDs, can be retried,
and do not release the delivery; `agent_receiver_reply` sends the correlated answer
and finishes the instruction. A second reply or status call on an answered
instruction is refused as already answered; see [Agent chat](agent-chat.md#finishing-an-instruction).
Web Chat and Android distinguish queued, delivered, read, working and replied.
Ongoing work requires a fresh matching active turn; without a status report the chat
shows delivery and correlated replies without inventing read receipts.

## Shared receiver ownership

Native subagents can inherit the same launch MCP configuration. All automatic
MCP instances of that launch elect one receiver owner through a private Unix
socket and file lease beside the existing broker. Other instances forward tool
calls to that owner, sharing peer claims, Portal receipts and `agent_listen`
health. They never independently register a receiver generation. This prevents
`receiver_unavailable` and Portal ownership errors caused by a different MCP
instance answering a delivery. The contract is shared by Codex, Claude, Grok and Kimi.
No additional network endpoint is opened.

An owner exit releases its local lease and a
surviving instance may take over. Already accepted work is never automatically
replayed, and a lost process-local receipt still requires inspection of retained
server state. Server `ready` remains transport evidence, not proof of delivery
or a model reply.

### Daemon permission mode

The daemon `hello` carries `permission_mode_version: 1`.
Each offered operation may carry `permission_mode`; the server never offers a `plan`
operation to a daemon without the capability. For Claude, `plan` appends
`--permission-mode plan` to the native `run -p` / `resume` argv on every turn
of a plan-mode session (including peer deliveries to it). An empty or
`default` mode, or any other value, adds no flag, so the host's posture
(`settings.json` `permissions.defaultMode`) applies unchanged. Approving the
plan switches the session to `default` before its next turn.

### Daemon working directory

Remote starts use an explicitly supplied `cwd`, then the host daemon's configured
`default_cwd`. When both are empty or omitted, the wrapper resolves the home
of the daemon service user on that host. The systemd service also starts in that
user's home. Explicit paths must remain absolute and exist on the remote host;
an invalid explicit path fails rather than falling back. Registration retains
the resolved native working directory for subsequent resumptions. This applies
to WebUI, companion and agent starts for Codex, Claude, Grok and Kimi.

### Persistent daemon on insecure hosts

The daemon stays connected outside an insecure access window and reports
`access: {allowed, reason, secure, enabled_until}` separately from transport
health. A connected, locked daemon is yellow (Online · Zugriff gesperrt).
Only status, heartbeat, stop and existing acceptance/result receipts are
allowed outside the window; new starts, offers, acceptance and resume require
an open window. Provider credential distribution retains its existing gate.

WebUI uses the existing host-window activation. Authenticated agents on any
active secure host without a secret scope may grant a window with
`host_insecure_enable(host_id, reason, duration_minutes?)` through cxx-agent, for
Codex, Claude, Grok and Kimi alike, and end their own grant early with
`host_insecure_revoke(grant_id)`. Insecure and scoped callers cannot grant, and a
server-internal host is never a target.

- **Deadline:** the later of the current deadline and now + duration, so
  repeated calls never stack past 480 minutes and a grant never shortens a
  window. Duration defaults to the target's stored value, bounded to 0–480.
- **Stored duration:** a grant never changes the host's stored
  `insecure_window_minutes`. While the window is open, the host's own traffic
  still slides it by that stored value, as for any open window.
- **Zero:** grants nothing and writes nothing (not even the Disable fence);
  it returns the current deadline with `grant_id: null`.
- **One grant per agent and host:** repeating extends it under the same
  `grant_id`.
- **Revoke:** the window falls back to the later of what stood before the
  first agent grant on the open window and the other agents' live grants, and
  closes (restoring a Disable fence) when neither is left. A window that was
  already open before the grant keeps at least now + its stored duration, the
  slide host traffic would have given it, so a revoke is never a Disable.
  Any operator act on
  the window after the grant (approval, enable, extend, domain allow, fleet
  window, re-registration) supersedes it: revoking then leaves the window
  alone. Only the granting agent may revoke; another agent's `grant_id` is
  404 `insecure_grant_not_found`. Idempotent.
- **Audit:** source host, agent, session, target, duration, reason, grant id
  and the deadlines before and after (`admin.host.insecure_enable`,
  `admin.host.insecure_revoke`).

A daemon heartbeat never renews an open window. What slides an open window
is the host's own traffic, admitted through the insecure-window check, which
moves it to at least now plus the stored host duration. Work the daemon
accepted while the window was open may finish after it closes, and a
retained native conversation keeps its idle/question timeout, but neither
starts a new turn once the window is closed (`daemon_insecure_window_closed`).
Manual Disable stops the sliding until an explicit enable/approval; accepted
work may finish.
Natural fleet-window expiry preserves a later renewed host grant; explicit
fleet closure removes it. No automatic provider session or credential sync is
kept alive merely because the daemon is online.

## Session housekeeping

Managed Claude uses `~/.claude` for both native launches and housekeeping. An inherited `CLAUDE_CONFIG_DIR` does not redirect either path; cxx strips this foreign-account selector before starting Claude.

`clx housekeeping status`, `clx housekeeping run --dry-run`, and `clx housekeeping run` inspect or remove local native sessions using the centrally signed/current effective policy. `--json` returns structured results; `--engine` selects an engine when using `cxx`. `clx housekeeping pin UUID` and `unpin UUID` manage local protection. Automatic upkeep uses the existing cxx coordinator, at most daily after success; active engines retry on later maintenance ticks.

Default: enabled, 30 days inactivity, 5 GiB session files per engine/local user, with budget removal
only after 7 days. Parent/subagent bundles share their newest activity and protection. Native pins,
open goals/queued work, incomplete metadata and fleet resume/wake/recovery bindings are retained. A
fleet address keeps its last native session only while work can still resume it (a wake, watchdog,
open work or dependency, reboot, unsettled message, open quota stop, or a daemon session that still
takes deliveries, which every standing agent does) or while the address was seen within the policy's
`retention_days`; after that the session is idle like any other. Work sent later to that address is
settled dead by the host (`native_transcript_missing`, `schedule_transcript_missing` for a wake),
never started as a fresh session. Unknown database versions or schemas and unavailable protection
skip deletion. An unknown native database layout is reported as `skipped
(unsupported_native_database: <file>/<table>: missing <columns>)` in cron.log and to the central
housekeeping report, and does not fail the maintenance run; an older Codex database left beside its
newer supported version (e.g. `logs_1.sqlite` next to `logs_2.sqlite`) is ignored and never
modified. A Codex database cxx does not know blocks the cleanup only while it may hold session data:
a newer version of a known one, a table or column named after threads, sessions, rollouts or
conversations, or the id of an existing session in any value. The desktop app's
`.codex-global-state.sqlite` is read for pinned threads and queued follow-ups and never written.
Supported current native layouts are Codex
state_5/thread_history_1/goals_1/queue_1/logs_2/memories_1/memories_v2_1/turn_metadata_1 SQLite
databases, Claude project transcripts/subagent artifacts/session indexes together with what Claude
Code names after a session (`file-history/<id>`, `session-env/<id>`, `tasks/<id>`,
`debug/<id>.txt`, and from older versions `todos/<id>-agent-*.json`; cxx 0.9.254 and later; a session whose such file, transcript or file in its folder below `projects/` is a link or not a regular file is kept as `unsafe_native_artifact` while the others are cleaned, and one of these folders that is itself a link is left alone with everything in it; a session id in several project folders is one session: its copies are kept or deleted together, these shared files and its prompt-history entries go when the session goes, their bytes count once, and results count it as one deleted session), Grok native session
directories plus external-content FTS search, and Kimi session directories with
`session_index.jsonl` (`docs/interface-ckx.md` → *Session housekeeping*). General logs, provider
auth/config and project memory files are not removed.

Claude housekeeping runs beside open sessions, so a workstation where some `clx` is always active is cleaned too. A running process protects the session it has open, read from Claude's own registry `~/.claude/sessions/<pid>.json` (which follows `/resume` and `/clear`) and from `--resume`/`--session-id` in its arguments, however old that session is. Sessions of Claude background jobs (`~/.claude/jobs`) stay as well. When a running process cannot be matched to a session, the run waits up to 15 seconds and then skips (`native_session_unidentified: pid N claude`). Processes can only be matched on Linux; on macOS and BSD any running Claude process still defers the run.

The run moves the selected sessions to `.cxx-housekeeping/quarantine`, waits 20 seconds and looks again: a session that was opened, written to or newly protected meanwhile moves back unchanged, and everything moves back when the server cannot be asked again, the policy changed or an unidentified process appeared. Only then are the rest and their prompt-history entries deleted; `history.jsonl` is rewritten under the lock Claude itself uses, and a project's `sessions-index.json` only when it names a deleted session and is still the file that was read; otherwise the record stays and the next run removes the entries. Where a process wrote a new transcript in the old place, both survive: the original stays in quarantine and `.cxx-housekeeping/recovered/<token>-<session>.json` names it. `.cxx-housekeeping/aside.json` records the run. If it is interrupted, the next maintenance tick or `clx housekeeping run` puts the sessions back, or completes a deletion that had already begun; uninstall and a switched-off policy put them back too, and so does a launch or delivery that resumes one of them while no run holds `.cxx-housekeeping/pins.lock` (a run holds it for its whole life), so it does not wait out its bound. Claude runs neither refuse launches nor reserve the engine on the server. A launch through clx that resumes a session (`--resume`, `-r`, `--session-id`) holds that session's fence `.cxx-housekeeping/resume/<id>.lock` shared for its life and first waits while the session is set aside or being deleted (at most 2 minutes in all, then it goes ahead as before; `--continue` names no session and is not fenced). A fence that cannot be taken, for example because `.cxx-housekeeping` is a symlink or not writable, never refuses the launch: it goes ahead without the fence and prints one warning. The last launch to let go of a fence removes its file. Before it moves anything, the run leaves out a session whose fence a launch already holds, because that launch may have looked for the record before it existed and would not wait. After its last look the run takes the fence of each session it deletes exclusively, keeps a session whose fence a launch already holds, and holds the rest until the deletion ended, so such a resume waits instead of finding a half-deleted session (since cxx 0.9.254). Message and wake deliveries, daemon operations and reboot continuations that resume a Claude session take the same fence before they look for its transcript, and hold it until the native process ends: a session set aside meanwhile is waited for and found once it moves back, and a session still set aside when the 2-minute wait ends is not taken for a missing one: a message or wake delivery is retried (`native_start_failed`), a daemon operation fails with that reason, and a reboot continuation fails like any other start failure. Only a session really deleted is `native_transcript_missing` (cxx 0.9.254). The budget can remain exceeded by protected or young sessions; results state this instead of removing them.

Claude Code deletes transcripts on its own once they are older than `cleanupPeriodDays` (30 days by
default) and knows nothing of pins, fleet bindings or wakes. clx therefore sets `cleanupPeriodDays:
3650` in its per-run `--settings` overlay while fleet housekeeping actually cleans this Claude home:
the signed `session_housekeeping.enabled` is on and a housekeeping run completed within the last 7
days (`.cxx-housekeeping/state.json`). Enabled alone is not enough: on macOS and BSD any running
Claude defers housekeeping, and a host without maintenance runs never runs it. Until a run
completes, while runs stall for a week, and with the policy off, nothing is set and Claude Code's
own cleanup or the user's value applies. Protected sessions have no age bound, so only a value that
never fires keeps them; Claude Code rejects 0 and itself suggests 3650 to keep transcripts for a
long time. As flag settings, the overlay outranks user, project and local settings and a
`native_settings.cleanupPeriodDays`; managed policy settings still outrank it. Claude Code's sweep
is not limited to transcripts (its own messages name plugin copies, for example); whatever else it
prunes stays while housekeeping runs, because housekeeping removes only sessions. Not covered: `cxx
emergency claude`, a `claude` started outside clx and the Claude desktop app; each still sweeps
after its own `cleanupPeriodDays`.

Output and `--json` name what keeps the space (`held`: reason, sessions, bytes). While no run completes, `.cxx-housekeeping/skips.json` keeps the date of the last completed one: after 7 days every line says `no completed run since <date>`, `--json` carries `skipped_since`, and cxx sends the reason to the server once a day or when it changes (shown under Settings → Retention after 7 days; without `detail`). A `skipped` line names who defers it. The orphan reaper (`cxx housekeeping reap`) is Grok-only: Claude starts no detached native leader, and its per-launch `runtime-auth` settings are removed with the session and swept after 7 days.

## Planned reboot resume

Read the shared code-managed `reboot-safe` Skill before preparing a reboot. Its
procedure includes recovery exclusion, exact transcript continuation and ownership
reconciliation; the Skill grants no additional authority.

`cxx reboot --request-id UUID --reason TEXT --stdin` and `agent_reboot` prepare
one Linux host reboot and resume the exact Claude native transcript once.
`agent_reboot_status`, `cxx reboot status [--id UUID]` and
`cxx reboot disarm --id UUID` inspect or remove an unconsumed hook. Requires
root/passwordless sudo and active cron. Consumption precedes cron removal and
native startup; no native retry or fresh session fallback. Accepted work retains
its original IDs. Watchdog/persistent Wake recovery conflicts are rejected.
An early-boot IP-binding mismatch waits within the five-minute
readiness deadline for the bound network route; native startup is still one-use.
An installed tmux in the original user's restored PATH runs the
continuation as a detached interactive session. `cxx reboot status --id UUID`
reports `execution_mode`, `tmux_session` and the `attach_command` (including its
request-specific `-L` socket label). The initial checkpoint is submitted once;
detach preserves the running CLI. Without tmux the continuation runs headless.
Startup failure never retries native execution. Interactive work results require
explicit receipts; terminal output and exit zero are not task-success evidence.

See [the full reboot contract](reboot-resume.md) for state, failures and recovery.
## System Spawn and daemon deadlines

Server MCP exposes `host_spawn_prepare` / `host_spawn_status` to provision new systems from active VIP hosts when the fleet System Spawn switch is on. See [System Spawn](interface-api.md#system-spawn-new-system-provisioning) for setup and retry contracts. All engines use the same installer and optional system daemon. The wrapper records timed daemon deadlines locally, fences new work after expiry and drains accepted work/results before exiting; reconnects and reboots do not renew the deadline. Provisioning itself never launches an agent task.

The wrapper renders the optional Linux daemon service with `WorkingDirectory=~`, so systemd resolves the configured service user's home directly (including homes containing spaces).

## Rich operator agent chat

All four engines share five local MCP tools in managed lifecycles: `agent_portal_say`, `agent_portal_ask`, `agent_portal_resolve`, `agent_attachment_upload` and `agent_attachment_get`. Reply tools also accept `attachments`, `reply_to`, `severity` and `notice_id`. The scope is the existing operator agent conversation; see [Agent chat](agent-chat.md).

Use `agent_portal_say` for proactive messages and `agent_receiver_reply` for an operator instruction. Both accept `important: true` to highlight the message red in chronological order. Follow preferences, unread counts and delivery behave like any other reply. Use `agent_portal_ask` for a question with answer controls.

`cxx portal ask --question "Deploy this release?" --summary "Choose the release" --answer-mode buttons --choices '[{"label":"Approve","value":"approve"},{"label":"Cancel","value":"cancel"}]'` creates a normal question. Use `--answer-mode text` or `both` for free text. `--attachments '["UUID"]'` accepts already sealed attachments. `cxx portal notify --severity blocker --notice-id UUID --summary "Waiting for the release decision"` sends a red inline message. `cxx portal resolve --notice-id UUID --summary "Release reviewed"` clears only that notice. MCP operations require stable caller-generated event/prompt/notice/upload UUIDs retained on retries.

`agent_attachment_get` returns a protected local path plus metadata/processing state. Read original images with native image tools; fetch `transcript.json` for local ASR and `frame-NN.jpg` for video inspection. Originals survive preparation failure. A running lifecycle keeps the tool catalog it started with.

### Native chat activity

Claude installs observation-only command hooks in the existing temporary receiver plugin, preserving user hooks. Prompt/tool events report Working; permission requests and explicit questions report Waiting; Stop/StopFailure report Idle; session changes/end reset to Unknown. Hooks send only session/event/tool-name metadata to the private local broker, with a 500 ms deadline and no network or hook decision. Stop is not emitted on every interruption and other Stop hooks may continue a turn; no hook observation is renewed by wrapper contact. After 45 seconds without new native evidence, even an apparently working or idle conversation is reported as Unknown. This is bounded evidence, not exhaustive runtime introspection. A turn is often silent for longer (a long tool, long thinking, a foreground subagent), so the server keeps showing Working for up to 15 minutes of silence when the last evidence was Working (`interface-api.md`, `quiet_turn`). From cxx 1.1.25 an interrupt (Esc), which fires no hook, is read from the root transcript: after every root hook the broker looks only at what is appended later, for Claude Code's own interrupt marker, and reports Idle. It keeps nothing of the text and changes neither the turn proof nor the account-switch gate.

Claude terminal approvals stay visible while the request is pending, including approvals in background subagents. The broker tracks thread and tool-use IDs locally (`PermissionRequest` names no tool, so it takes the ID from the thread's preceding `PreToolUse`). Tool completion, denial, the thread stopping, a new root prompt (root waits only) or the tool's result in the thread's transcript clears its request. The transcript check covers what fires no hook: a rejected root prompt, Claude Code's own block of an unattended root prompt, and a subagent stopped at its prompt; the broker reads the hook's `transcript_path` (subagents: `<session>/subagents/agent-<agent_id>.jsonl`) from the request's offset, matches only the tool ID and keeps nothing. Child activity never advances root-turn delivery or account-switch proofs. After two minutes and ten seconds of uninterrupted waiting, the receiver sends one portal attention event eligible for companion push. The alert names the terminal action and carries no tool arguments. The portal drops it from current attention when the wait ends.

Activity reporting requires an automatic receiver and the server `activity_v1` capability. Disabled/unsupported adapters remain Unknown. Transitions are reported immediately after observation and refreshed every 15 seconds; network failures do not stop reception or the engine. Evidence expires after 45 seconds. Activity is independent of transport readiness, portal delivery receipts and watchdog/work outcomes. See `interface-api.md` for the contract.

## Sync and cleanup recovery

Missing config partials preserve existing Claude settings, MCP definitions and
both ownership manifests. An explicitly supplied empty object remains an
authoritative update. Fallback mode keeps manual fleet tools but does not register
an automatic receiver or claim automatically delivered work.

Housekeeping launch guards are inherited by native children, including help and
Codex's app-server, so wrapper SIGKILL does not free an active child's fence.
Process scans preserve executable paths containing spaces and recognize native
shell/env/node launchers. Activity is checked again after reservation and during
recovery. Raw unwrapped CLIs do not honor the flock; process scans reduce the race
but cannot atomically prevent a new unwrapped launch.

Version-2 cleanup journals mark the indexing boundary durably. If an interrupted
move finds a changed original before indexing, recovery restores missing originals
without replacing reappeared files, keeps conflicting copies in quarantine with
a recovery receipt, and releases the launch fence. Once indexing may have begun,
ambiguous state stays fenced for manual recovery; transcripts are not blindly
overwritten or discarded.

Skill directory replacement uses atomic directory exchange on Linux and macOS,
with synced staged content. A filesystem without exchange support returns an
error while preserving the existing directory; it does not use a two-rename gap.

Claude skill publication also retains a synced ownership intent across process
crashes. The next sync or trust-loss cleanup recovers only the recorded directory
identity; identical bytes in an unrelated directory never grant fleet ownership.
Apply and cleanup share a process lock, and ownership is committed before another
bundle can replace the pending intent.

## Orchestrator Feedback

With Skills enabled, managed Skills guidance invokes the shared stored
`fleet-reflect` Skill once before the final work response or managed work-result
delivery, including failed or blocked work, only when an orchestrator tool, a fleet
rule or the guidance failed the agent or could be done better (owner decision D2,
2026-12-15); with nothing to report the agent skips it, and a native child reports
fleet problems to its parent instead. Progress messages, acknowledgements and
result retries do not repeat the review. Codex and MCP-enabled Claude load it through MCP;
Claude without usable MCP, Grok and Kimi use their native synced Skill files. The Skill reviews observed orchestrator/tool
experience, searches reports across statuses, appends materially new evidence or
submits an actionable bug, feature or usability report. No finding means no report
or extra final-response paragraph. Disabled/unavailable feedback leaves useful
findings pending without bypassing the setting or delaying the original result;
reflection does not authorize fixes or deployments. The manifest is published via
`skill_store` (review copy: `docs/skills/fleet-reflect.SKILL.md`); the automatic trigger
reaches a host with its next instructions sync. This is agent guidance,
not a runtime completion hook or a background schedule.

The independent central inbox provides `feedback_submit`, `feedback_list`, `feedback_get`, `feedback_claim` and `feedback_update` across Codex, Claude, Grok and Kimi. The fleet switch `feedback_enabled` defaults off, hides tools during discovery and blocks calls while disabled. Enable it on the console's **Feedback** page (`/admin/feedback/state`); managed AGENTS.md/CLAUDE.md/Grok AGENTS.md/Kimi AGENTS.md dynamically gain the workflow on the next sync only when usable managed MCP configuration exists. Disabling removes that section on sync without changing canonical authored rules or deleting reports.

Claims are exclusive, token-fenced and renewable for 30 minutes. Updates check the item version and append history. Resolved requires a fix reference and verification evidence; deployment is recorded separately. Host/engine attribution is authenticated; optional agent UUIDs are descriptive. Admin routes use `feedback.read`/`feedback.manage`. No agent is started and no merge or deployment is implied. See [MCP workflow](MCP.md#orchestrator-feedback-workflow) for request/response contracts.

## Automatic repository delivery

With Git Director enabled, agents check `git_list` then
`agent_list(scope:"checkout", online:true)` before edits. Checkout scope counts
other active sessions sharing the same host and Git root, including subdirectories
but excluding linked worktrees. Incomplete coverage or a mismatched `checkout_root`
is unknown occupancy. Occupied/unknown checkouts use a private task worktree;
verified task changes are always committed, then merged back under a Director
lease into the original clean branch. Failed or deferred integration retains the
result; ancestry proof gates cleanup and prevents duplicate merges on retry.
Read-only and explicit restrictions take precedence; push/deploy are separate.
This is agent-executed guidance shared by all four engines, delivered by sync,
not wrapper-enforced automation. See
[Automatic repository delivery](interface-api.md#automatic-repository-delivery).

## Configuration scope and client compatibility

See [native configuration scopes](NATIVE_CONFIG_SCOPES.md) for the exact central
authoring boundary, native version requirements and the Codex profile editor.


## Shared CoCo communicator

The optional signed `orchestrator.communicator_protocol: 1` capability routes managed
CoCo traffic through a per-user Unix socket and one multiplexed server WebSocket.
Provider traffic, session identities and account/refresh ownership retain their existing
contracts. See [communicator protocol, lifecycle and rollout](communicator.md).

The verified config is bound before command dispatch, including
after expiry recovery or custom `--config` selection. Commands outside the native
lifecycle, such as `status` and auth helpers, therefore also use the communicator.

Managed MCP errors preserve the original request ID and bounded
`code`, `http_status` and `outcome_unknown` data. Unknown or invalid replies require
result verification before retrying with the original work identifiers. The stdio
adapter never replays a call. A local `503 communicator_unavailable` supplies
`retryable: true` when the request provably never reached the control channel.
That error also names the cause and, when the owner reports it, since
when (`cause`, `handshake_http_status`, `disconnected_since`, `last_attempt_at`,
`failed_attempts`; for example a handshake refused with HTTP 502 during a server
deploy), from validated values and fixed wording only (`docs/communicator.md`).
For approved idempotent content reads, the adapter also supplies a retry hint
after a gateway failure. Retry an individual read if it was part of a batch.

Every request carries `X-Cxx-Api` (the binary's integer protocol level,
independent of the release number). When the server declares `api_version` (S) and
`min_api` (M), the communicator's updater acts on them; absent fields change nothing:

| clx's level (C) | Behaviour |
| --- | --- |
| C < M | Update immediately and replace the owner, even with agents online (logged as the operator exception; backs off up to 1 h if no published cxx raises the level). |
| M <= C < S | Update queued until no agents are online. |
| C >= S | Nothing. |

`cxx communicator status` shows the `api` block; `doctor` fails on `api.state: backoff`, and
the clx doctor's API row shows the declared levels from `/versions`. See
[API level and server minimum](communicator.md#api-level-and-server-minimum).


### Communicator sync ownership

Signed `orchestrator.communicator_sync_protocol: 1` enables
central scheduling of finite startup/content operations and active-session auth
convergence. `CXX_COMMUNICATOR_SYNC_ENABLED` and the transport flag are on by
default from 1.0.0. Native login, account assignment, refresh ownership and session lifetimes
retain their engine-specific contracts. Broad session-lifetime sync pauses are
replaced by short native-home fences; local credential changes and server auth
invalidations converge through the existing validated writers. Local materialization
is reported separately from native adoption. Turning the signed capability off drains
auth work and hands polling back to the wrapper without restarting the native CLI.
An interrupted auth upload is reconciled by readback without replay. A strictly newer
verified canonical for the same account may replace only the exact observed native
generation through the session writer; concurrent login, rotation and logout win.
Equal, older or unverified heads remain unresolved. Successful recovery reports
adoption and then clears the matching pending marker, never an upload acknowledgement.

See [Communicator ownership and rollout](communicator.md#central-sync-ownership).

### Explicit interrupted-upload recovery

`clx auth-reconcile` inspects the bound account and pending/local generations without upload, startup sync or a new provider lease. `clx auth-reconcile --accept-server` deliberately adopts verified same-account server credentials on a secure host after saving an exact private local backup. Native changes, logout, active children and changed marker bytes remain protected. Inactive expired session IDs are omitted for account-scoped readback; unverified, absent or changed bindings stay fenced. The result is server adoption, never an acknowledgement of the interrupted upload. See [the recovery contract](communicator.md) for limitations and backup handling.

## Native process stop

Managed native launches expose a launch-scoped stop capability only after their owned child starts. The console (**Stop agent…** in a conversation, **Stop the process…** in the graph) can request TERM followed by KILL after five seconds. The wrapper signals only its own child or owned process group, never an inherited terminal process group, and reports exit only after Wait. The same channel works during a model turn. A server answering 404 disables this optional polling. See [native control endpoints](interface-api.md#live-topology-endpoints) for identity, recovery and receipt semantics.


## Current model policy

**Engines → Only current models** is an independent switch for
each engine, off by default. It keeps the highest numeric version of each family
in the maintained fleet catalog. Codex Sol, Astra, Luna and Terra remain separate;
Claude Fable, Opus, Sonnet and Haiku remain separate; Grok standard and Build Fast
remain separate variants. A family stays available even when another family has
a newer generation.

WebUI model choices, gateway catalogs and signed launchpad menus use the same
policy. New managed CLI starts and inference requests upgrade old known IDs to
their family successor, including defaults, host overrides, profiles and explicit
model arguments. Saved preferences are not migrated; disabling the switch exposes
them again. Unsupported effort falls back to the successor's default; valid
session-only effort remains available. Unknown model IDs are refused when enabled.
Manual model disables apply to successors; no older-generation fallback is used.

The signed `engine_options.model_policy` contains `engine`, `latest_only`,
`latest_models`, `replacements` and optional `disabled_models`; the accompanying
`model_catalog` lists current available launch choices. Enforcement starts with
the next successful configuration sync. Offline starts
use the last valid signed configuration. Running sessions, their native model
changes and direct provider binaries outside managed entrypoints are unchanged.

## Binary file transfer

The shared `cxx transfer put FILE` / `get ID --output FILE` commands use this
engine via its alias or `--engine`. Bytes stream through the orchestrator with
`--resume`, SHA-256 verification and optional limits defaulting to unlimited.
Upload journals live in `~/.local/state/cxx/transfers` (`$XDG_STATE_HOME/cxx/transfers`), not next to the source;
use `put --journal-dir DIR` to choose another writable directory and pass the same directory when resuming.
See [file-transfers.md](file-transfers.md) for CLI, HTTP, journal and rollout contracts.

Managed portal shutdown closes the local broker, then sends the terminal report
with one four-second remote budget shared by retries. The terminal report also
closes the relay; there is no preceding close-heartbeat request. An explicit
`agent_session_finished` response means the session already ended remotely and
needs no warning. Other conflicts and transport failures remain errors. Error
codes are read from both top-level and nested API envelopes.

SessionEnd watchdog observations are collected by the private local broker and
included in the supervisor's terminal report, without a hook-time API call.
Final credential upload retains its 15-second overall verification budget and
transient retry policy, but never replays a permanent 4xx refusal (except 429) or
`communicator_outcome_unknown`. An unknown outcome remains a failed sync, not a
successful upload. Individual upload failures are debug diagnostics; normal
output reports one concise final status. Last-session insecure cleanup still
runs on every outcome.

### macOS background worker domain

The shared cxx worker installs new LaunchAgents in `user/<uid>` with `LimitLoadToSessionType` including `Background` and `Aqua`. This permits SSH-only operation without a GUI login. An already loaded GUI job is kept for updates, status and removal; an existing user-domain job takes precedence. Routine ensures do not kill an unchanged running job. Changed deployments wait up to 15 seconds for bootout to deregister the previous job before bootstrap.

### macOS credential store (Keychain stand-in)

Pinned to Claude Code 2.1.336 (`claudekeychain.VerifiedClaudeVersion`, darwin-arm64 and darwin-x64 bundles).

On macOS Claude Code keeps its OAuth login in the login Keychain and uses `~/.claude/.credentials.json` only as a fallback. Reads try the Keychain first. The first successful Keychain write deletes the file. clx syncs, refreshes, switches, reports rejected refreshes for, and purges only the file. With an unlocked Keychain (any GUI login, or `security unlock-keychain`), one token refresh would therefore move the host's login out of the fleet model. The host would then refresh privately, and refresh-token rotation would kill the canonical for every other host.

Claude Code reaches the Keychain only by spawning the bare command `security`, resolved on `PATH` (`find-generic-password`, `add-generic-password`, `delete-generic-password`, `security -i` with commands on stdin, `show-keychain-info`). It never uses an absolute path. Every Claude process clx starts has `~/.cxx/claude-keychain` first on `PATH`. That covers interactive runs, `--execute`, `cxx native claude`, receiver and worker sessions, help passthrough, `clx login`/`logout`, `accounts add` enrolment and the version probe. The directory is mode 0700. Its `security` is a `/bin/sh` stand-in (0700), rewritten atomically before each launch when its content or mode differs. It never prints its arguments or input.

- **Lookups and deletions** (`find-generic-password`, `delete-generic-password`) of a service that starts with `Claude Code` and contains `-credentials` exit 44, which means "no such item". That covers the default and `-custom-oauth` items, the `CLAUDE_CONFIG_DIR` hash suffix and the `-overflow-a`/`-b` slots. The `Claude Code-write-check` probe is treated the same way.
- **Writes** to those items exit 1, whether through argv or `security -i`. Claude Code treats a non-36 write failure as permanent: it writes `.credentials.json` (0600) and removes no Keychain copy, because its read found none. This is Claude Code's documented fallback for a Keychain that rejects writes.
- **Everything else** runs `/usr/bin/security` unchanged, including `show-keychain-info` (exit 36 still means locked). In `-i` mode the input is replayed byte for byte, except NUL bytes. The bare `Claude Code` Console API-key item and `Claude Code-device-keys` pass through, because Claude Code has no file fallback for them and would fail instead. Agents' own Bash-tool `security` calls inherit the stand-in and behave identically, except for these Claude Code credential items.
- **Settings cannot move `PATH` past it.** Claude Code applies a settings `env.PATH` to its own process: a user, project or local `env.PATH` changes where its later bare-name spawns resolve. On darwin clx therefore also pins `env.PATH` in the per-run `--settings` overlay to the final launch `PATH`, with the stand-in first and RTK's directory included. Flag settings outrank user, project and local settings, so a `PATH` from those sources is replaced on macOS; set it in the shell instead. Managed policy settings still outrank the overlay, and an organisation `env.PATH` there is not covered.
- **Not covered.** `cxx emergency claude` deliberately runs the native CLI without any wrapper environment, and a `claude` started outside clx is not covered either. On a Mac with an unlocked Keychain either can still move the login into the Keychain. The next purge, logout or uninstall removes that item. `accounts add` gets the stand-in on `PATH` but no overlay, because it runs `claude auth login` with a private `CLAUDE_CONFIG_DIR`.
- **Fail closed.** If the stand-in cannot be written (for example `~/.cxx` is read-only, or `~/.cxx/claude-keychain` is not a directory owned by the user), clx refuses to start Claude rather than let the lookup reach the Keychain. The version probe then reports `unknown`.
- Linux, FreeBSD and Windows are unaffected: the stand-in is neither written nor put on `PATH`.

**Items already in the Keychain** stay there, but clx-started Claude cannot see them: the stand-in
answers "not found". They come from a Claude started outside clx or without the stand-in, or from an
enrolment's hashed item. On darwin, an insecure-host purge, a recorded logout (`clx logout`,
deferred logout, or an interactive `/logout` that removed the login) and `clx --uninstall` or the
fleet "destroy engine" each delete them. Each runs `/usr/bin/security delete-generic-password -s
<service>` (by absolute path, without `-a`, until exit 44) for `Claude Code-credentials` and `Claude
Code-custom-oauth-credentials`, both with their `-overflow-a`/`-b` slots, and for `Claude
Code-write-check`. Values are never read. An absent item is success. An item that cannot be deleted
(exit 36/51 on a locked Keychain over SSH) is reported by service name once the files are gone: as a
failed purge or logout, as an uninstall error, or as destroy residue `macOS keychain`. Hashed items
of old enrolments cannot be enumerated (their random login directories are gone), so they are not
covered. Uninstall and destroy also remove `~/.cxx/claude-keychain`.

**Pin maintenance.** `TestClaudeKeychainProtocolCanary` (`internal/claude`, opt-in `CLX_KEYCHAIN_CANARY=1`) downloads both darwin builds of the verified version, checks their sha512 integrity, never executes them, and asserts the protocol needles. Those are the PATH-resolved `security` calls, the service-name constructor and suffixes, exit codes 44, 36 and {37,50}, and the absence of an absolute `/usr/bin/security` spawn. Re-run it whenever the fleet's Claude Code pin moves, then update `VerifiedClaudeVersion` and this section. `CLX_KEYCHAIN_CANARY_BINARY=<path>` scans an already extracted binary.

**Rejected alternatives.**
- *Reading or writing the Keychain item from clx* would mean depending on Claude Code's undocumented, versioned overflow and sealing format, and it would fail where Claude itself falls back (locked Keychain). Reading the item would also put secret values in clx's hands.
- *`CLAUDE_SECURESTORAGE_CONFIG_DIR`* only moves the plaintext path and the service suffix; it does not disable the Keychain.
- *`CLAUDE_CODE_OAUTH_TOKEN` / setup tokens* have no refresh and sit outside the canonical model.
- Claude Code has no setting or environment variable that turns the Keychain off.

## Session scope coordination (protocol 1)

See [Session scopes, rooms and resource claims](agent-coordination.md) for the
automatic host/project check-in, room APIs, claim lifecycle, engine parity, grouped
agent graph, migration 0078 and rollout/rollback contract. The session-bound cxx-agent
MCP server serves `agent_context_get/update`, `agent_room_list/read/send` (`agent_room_send` is a compatibility alias of `agent_chat_send` and `agent_room_read` returns membership and claim events only), and
`resource_claim_acquire/status/release`.
The feature starts disabled and never grants permission for the reserved action.

### Shared room chat

`agent_chat_list`, `agent_chat_read` and `agent_chat_send` expose the same member-authorized shared groups, conferences and project/host conversations for all four engines. Keep `client_request_id` stable on retries; `reply_to` is the shared event UUID. Agent contributions do not wake peers. Only explicit operator recipient requests start answer rounds. Room file upload/get accepts `room_id`; unsent uploads remain author-private. See [Shared conversations](agent-chat.md#shared-conversations-in-agents--chats) for lifecycle, permission and delivery semantics.

## Peer backlog presentations

Receivers advertise `capabilities.peer_batch_v1: true` alongside `queue_delivery_v1`.
With `CXX_PEER_BATCH_V1_ENABLED=true` (default), this negotiates full-content batching
independently of the opt-in preview digest flag and its host allowlist. A receiver
without the capability gets individual deliveries. Setting the flag to `false` (API
recreate) turns this presentation policy off.

When at least two untouched non-work messages wait and the oldest is at least 60 seconds
old, the receiver claims one `kind: digest` presentation with
`content.presentation: peer_batch_v1`. It owns the complete waiting backlog and initially carries up to 20 complete originals
within 12,000 UTF-8 JSON bytes, including sender, original message/conversation/reply IDs,
creation time, delivery class and full content. Follow each non-null `next_after` with `agent_digest_get`
in the same turn. Its pages hold up to 12,000 bytes of UTF-8 JSON text. Fetch each entry marked
`content_omitted` by calling `agent_message_get` with its `id` to read the entire original.
Grouping preserves each status and full answer. Reading a message leaves its
acknowledgement state intact. Advisor answers
are coordination and participate with every answer/turn intact. `advisor_status`,
`agent_wait` and message reads remain read-only.

Each inline entry also carries `newer_queued`: `null`, or `{count, highest_sequence}` when
the same conversation already holds newer queued, unexpired messages to this receiver that
are not part of the presentation (work requests, structured results, replies to work,
attempted or fresh immediate deliveries keep individual delivery). Read those (`agent_wait`
on the conversation or `agent_message_get`) before acting on the older entry. The field is
advisory and a snapshot taken when the presentation was built; it changes no acceptance or
completion semantics, and originals read later through `agent_digest_get` pages do not carry it.

Questions and coordination in a batch still require handling. Reply to the original
message ID, never the presentation. Call `agent_listen` once after handling all entries;
it releases only the presentation and leaves accepted work held. Work requests, wakes,
tasks, and replies to work (progress or results) retain individual delivery. Coordination
priority and FIFO position use the earliest original at that priority's dispatch order. Retained originals
are `batched` then `digested` on presentation acceptance, with no fabricated completion
or delivery attempts; `agent_message_get` and `agent_digest_get` retain full audit access.
Unpresented canceled/expired presentations or turning the policy off restore eligible originals;
accepted or uncertain presentations never replay them. Browser/OS
notification totals remain client-specific; the bound is on peer continuation deliveries.

## Account quota lifecycle

`quota_get` on cxx-agent reports the current lifecycle's bound provider account, short/long usage,
reset, freshness and effective quota policy. Check before heavy workloads and large delegations. A
session without a verified provider lease binding returns unavailable. Engine defaults and complete
account overrides configure warnings and short/long auto-resume independently. PayG/unlimited
suppresses quota actions, including existing startup blocks. A quota warning only requests a
checkpoint. Confirmed quota interruptions use existing Watchdog recovery for the same native
transcript on persistent hosts, with bounded retries and no fresh-session fallback. Native subagent
restoration depends on the native parent's resume implementation; no independent helpers are
spawned. With several Claude accounts under the automatic distribution policy a quota-failed turn
continues on another account first (see *Continuing a quota-failed turn on another account*). See
[API contract](interface-api.md#account-quota-warnings-and-reset-recovery).

Quota reserve: an account may keep a share of its quota for the operator's own use, such as claude.ai, which shares the subscription with Claude Code (`provider_accounts.reserve_percent`, 0-50). The server adds it to the account's pool score, so launches, live switches and drains move off the account that many points earlier, and `/auth` sends `quota_limit_percent` per account (the fleet limit less the reserve, never below 50). clx does not hard-stop on that limit; it reads it for warnings only. `quota_get` reports the raw windows; the wrapper's pool view (`clx accounts`, doctor, quota advice) still shows the pool `score`, which includes the reserve, and its doctor compares that score with the account's lowered limit, so with a reserve it reports "at its limit" early (a known display delta). See [API contract](interface-api.md#account-quota-reserve).

## Workflow clarification

clx advertises `workflow_protocol_version: 2` through the shared native bridge.
New runs remain pending for freely defined input questions and optional follow-ups.
The coordinator presents a saved summary, records explicit user approval of its
revision (or observes web approval), then starts execution. Answer changes invalidate
approval; recovery never bypasses it. Runs started under protocol 1 may still finish
with `preparation: null`. See [workflow contracts](workflows.md).

## Receiver recovery and peer startup diagnostics

When `agent_listen` reports `receiver_unavailable` for an outage older than two
minutes or of unknown age, its response names `cxx agent listen --seconds 0` as the
manual path for queued informational messages in the same managed lifecycle. A
younger reconnect gets no manual-path advice: queued messages wait on the server,
and the model calls `agent_listen` again at the next natural break. The manual path
completes informational deliveries only; it cannot accept work or repair automatic
reception. Preserve original message IDs, do not resend queued messages, and
restore automatic reception before opening or joining calls. While the automatic
receiver is attached the server refuses the manual bind with `receiver_owned`;
`cxx agent listen` then says that the automatic receiver is active
and that `agent_listen` is the way to receive (still exit status 1, since nothing
was read).

Failed relay native launches preserve a bounded startup diagnostic in the relay
log: `registration`, `connection`, or `identity`, an enumerated error code and,
when available, the HTTP status. A private temporary file carries these fields
from the wrapper; its capability is removed before provider execution and the
relay removes the file after the child ends. Raw stderr, prompts, tokens and
private tool results are never forwarded as diagnostics. Other failures retain
the generic native-exit message. These diagnostics do not change ambiguous
outcomes, transcript checks, or the prohibition on automatic fresh starts.


### User feedback guidance

Served agent instructions follow the installation feedback mode for this engine. User mode uses `feedback_preflight`, local `feedback_submit` and `feedback_recheck`; the server gates GitHub publication by current build, duplicate/fix evidence and retest. Source Developer retains claims and local repair workflow. See [MCP feedback](MCP.md#user-feedback-and-github-checks). This changes served guidance and MCP only; the native wrapper requires no binary change.

### Git Director state notices

The server delivers `GIT-DIRECTOR/1` recheck notices to exactly bound current
merge waiters and affected owners for lease, conflict and operator changes.
Routine registration/scope/module bookkeeping stays in audit, WebSocket and poll
views; it does not broadcast to ordinary native sessions. Do not acknowledge them or
interpret them as work authorization, a lease, revocation of other grants, or
verified merge proof. Recheck `git_list`/`git_merge_status` and local Git state;
keep polling even without notices. Notices target the current saved session and
binding only; reconnect/rebind requires a fresh snapshot. Merge completion may be
reported with `git_release(request_id: "<request>", worktree_path: "<path>", outcome: "merged", target_head_sha: "<sha>")`, labelled
`agent_reported` rather than server-verified. Full contract: [Git Director](interface-api.md).

## Coordination and suspend recovery

All engines expose `agent_git_remote` and support `remote` FQDN/service resources as documented in [scope coordination](agent-coordination.md).

The wrapper advertises `suspend_recovery_version:1`. For interactive sessions only, the server
leaves an expired bridge nonterminal for up to 24 hours since its last heartbeat. Authentication and
receives still refuse the expired bridge; active claims become uncertain normally. The intact
supervising wrapper may re-register with its original host authentication and session credential,
subject to current engine, address and binding checks. It never transfers a foreign binding or
extends a mutation claim. A session the server closed as abandoned while its process lived (status
`failed`, no close request, no reboot handoff, `interactive` or `execute`) answers bridge calls with
`agent_session_finished` plus `ended_reason: "abandoned"`, `recovery: "reregister"`; the wrapper
then re-registers with its original session credential and the server resumes that same lifecycle,
address and name (a name lost after quarantine follows the rename rule above). A wrapper whose state
stream keeps failing for 30 seconds probes over HTTP to learn this. Receive-plane binds (`cxx agent
listen`, receivers) carry `suspend_recovery_version` too. Explicit finishes, operator closes and
finished headless delivery turns stay terminal.
## Provider grant compatibility

Signed connection-state configurations explicitly request connection ownership
when reserving a provider account. Configurations without connection state keep
renewable timed grants. See [communicator.md](communicator.md) for attachment and compatibility
rules shared by all four engines.

Native claim/Git continuation follows the completed exact-transcript proof in `interface-api.md` (Explicit native lock continuation). Connection claims have no TTL while their session is connected (released after 5 minutes offline, with `release_reason` and a `CLAIM/1` notice); unknown outcomes cannot be renewed, Git merge grants are absolute, and resumed Git registrations require new merge permission.


### Communication acceptance reconciliation

If the server may have accepted a delivery but its acknowledgement response is
lost, the receiver retains the original message and claim identity across an
in-process reconnect. It retries only that acknowledgement; native submission
starts once acceptance is confirmed. `agent_listen` reports `delivery_pending`
while acceptance remains unconfirmed and does not complete unseen work. A lost
MCP process or uncertain native submission never authorizes replay: the durable
server outcome remains unknown/ambiguous until reconciled.

Read pages may be shorter than the requested count due to their complete-item
byte budget; continue the returned cursor. Publication errors preserve generated
idempotency UUIDs so an uncertain send can be inspected or retried with that same
UUID instead of creating a second publication.

## External task supervision

See [Fleet task supervisor](agent-supervisor.md) for the disabled-by-default fleet
switch, `agent_work_state`, durable dependencies and bounded same-session recovery.
Applies equally to Codex, Claude, Grok and Kimi; native resume stays engine-specific.

### Resource claim reconnect waiting

The shared MCP client waits up to 20 seconds (cxx 0.9.255; before: two
minutes) for the broker's explicit pre-dispatch
`503 native_attachment_unavailable` rejection of claim operations, retaining
request IDs and respecting cancellation. An acquire, status or release still
refused at the deadline returns `retryable: true`, `not_sent: true` (acquire
also its `client_request_id`), not `claim_outcome_unknown`. When the server
refuses the session itself (an ineligible host, a closed insecure window), the
broker returns that refusal at once with `not_sent: true`. There is no generic
mutation replay.
See [claim reconnect waiting](agent-coordination.md#claim-reconnect-waiting-cxx-09147).

### Local project file uploads and bootstrap version recovery

`clx project file put SLUG FILE --json` and the shared `cxx project file put` upload
local files without model-context byte transfer, with the existing 4 MiB decoded
limit and server size/SHA-256 verification; `project file get SLUG STORED_NAME --output FILE`
downloads one with SHA-256 verification and an atomic write. See [the shared command contract](interface-cdx.md#local-durable-project-files-and-bootstrap-reconciliation)
for options, same-name replacement and uncertain-receipt handling. Claude's
bootstrap likewise probes/reports its installed CLI version only after a specific
422 unreported-version refusal, then retries once. A remaining validation refusal
stays a policy error. Session finish reconciles a lost communicator ACK only by
repeating the same terminal receipt within its existing budget.

`clx secret store SLUG --file PATH` / `--stdin` saves a fleet
credential through MCP `secret_store` without the value entering model context;
see [the shared command contract](interface-cdx.md#local-secret-store-from-a-file-or-stdin).
`clx secret exec --env NAME=SLUG -- COMMAND` replaces itself with
`COMMAND`, with the named fleet secrets read through MCP `secret_get` into that
command's environment only; see [the shared command contract](interface-cdx.md#local-command-with-fleet-secrets-in-its-environment).


## Optional emulated short quota

**Settings → Usage limits** offers an engine-specific emulation switch, 5h/8h fixed
windows, pause/continue advice or hard stop, and a separate server-resume switch.
Both switches default off. The budget is the proportional share of weekly allowance
per provider account across hosts, only when native short quota is absent. No
weekly evidence means unavailable; stale data permits work. Native windows retain
priority. The wrapper labels synthetic rows `emulated 5h`/`emulated 8h` and retains
server observation freshness. Hard stop is enforced by server admission, including
VIP hosts, while current turns finish. Server resume offers only held follow-up
work in the original native session, using the existing receiver/relay. With resume
off use Retry held work in delivery history. See the
[API contract](interface-api.md#emulated-short-quotas) for settings,
failure behavior and exact-session safeguards.


## Managed command output filtering

See [RTK integration](rtk.md) for fleet/host controls, per-session disabling,
local recall retention, engine adapters and deployment acceptance. Policy and
observed adapter readiness are separate; changes apply to new launches.


## Safe command discovery and operation feedback

Wrapper-owned command help (`-h`/`--help`, including nested command groups) returns success before configuration, authentication, service or privilege checks. Argument-free actions reject unexpected positional arguments; a help request never authorizes an uninstall, logout or portal relay closure. Native engine help retains its existing passthrough grammar. Housekeeping pin/unpin rejects the unsupported `--dry-run` combination before changing protection and returns structured receipts with `--json`; suspended Grok reaping also preserves JSON output. Empty model catalogs remain visible as unavailable, and compact launchers retain the active recovery notice.

## Installer and maintenance error reporting

The installer distinguishes **engine maintenance** (CLI updates and configuration sync) from native CLI **availability**. An available CLI may accompany `INCOMPLETE` maintenance. Host-name failures identify the machine and configured host, explain how to check/correct the identity, and preserve full repair commands in minimal or redirected logs. The host identity guard still blocks mismatched hosts. See [installer diagnostics](OVERVIEW.md#installer-and-maintenance-diagnostics) for recovery and conditional retry hints.

Persona links: after an engine change the assignment refresh adds the `cdx`/`clx`/`cgx`/`ckx` links of newly assigned engines and removes those of retired ones (only links that resolve to this cxx) in every directory that holds them; an unwritable directory is reported as a "Persona links" doctor warning with the repair commands. See [communicator.md → Persona links](communicator.md#persona-links).

## Fourth-engine contract: Kimi Code

Kimi (`ENGINE_KIMI`, `ckx`) participates in the same fleet assignment, master
switch, accounts, signed cxx configuration, sync, MCP, Skills, memory, secrets,
portal, daemon, Wake and reboot surfaces. Native transport and auth remain
engine-specific: `kimi-hooks-v1` has no idle push; the server alone refreshes
OAuth and hosts use access-only private `KIMI_CODE_HOME` projections. Headless
prompts are limited to 100000 UTF-8 bytes. Kimi headless plan starts are
explicitly rejected because `-p` cannot combine with `--plan`.
`/kimi/v1` is opt-in (off by default); native stream-json exposes neither token
usage nor stop reason. See [the ckx contract](interface-ckx.md) for the hook
lifecycle, launch identity, scoped credential and inference-only gateway agent.

## Linux libc preference

Linux background installs pin the explicit libc-specific native npm package,
using glibc first on GNU-capable hosts. The npm-less path selects the same
package. Existing musl installations can migrate without a version change.

The persistent selection receipt, 24-hour fallback recheck, failure backoff,
explicit-update retry, overrides and live-session retention follow the shared
[Linux engine libc selection contract](OVERVIEW.md#linux-engine-libc-selection).
Local status/update output reports the selected variant and reason.

A musl attempt on a host without a musl loader
(`/lib/ld-musl-*.so.1`) fails before the ~400 MB musl package is downloaded
and names the missing loader and the fix (install musl, then `cxx update`).
The persisted failure reason is the real error, prefixed by why glibc was
skipped.


## Native speech input policy

`GET /admin/speech-input` reads the global default and all four engine overrides.
`POST /admin/speech-input/:target` accepts `{ "enabled": true|false }` for `global`; engine targets also accept `null` to inherit. Global defaults to on. Engine overrides win. Settings require settings.read/settings.manage. Changes apply after sync to new launches and never begin recording.

Claude 2.1.92+ projects `voice.enabled` while preserving other voice settings; it requires a Claude.ai account and a local microphone. Grok 1.0.75+ projects `ui.voice_keybind_enabled`; disabling the shortcut does not disable `/voice`. Codex supports `/voice` conversations but has no verified central toggle in 0.167.2; removed flags are not written. Kimi has no verified native speech support. Unsupported control is reported separately from requested policy.


### Explicit task-title and result reconciliation

`agent_session_name(name, replace?)` preserves an existing title by default.
For a new task after `/clear` or a continuation, `replace: true` explicitly
replaces the fleet task title. It does not rename the agent identity or overwrite
an operator's native session name; subsequent native title changes still sync.

`agent_reply` and `agent_task_result` accept an optional `claim_id` containing
the **original accepted delivery claim**. The elected receiver injects it only
from the matching `message_id`; an explicitly conflicting claim is rejected.
When local receipt state is absent, the explicit original claim can reconcile a
result through normal server ownership, binding and lease checks. It neither
accepts new work nor renews or reconstructs a lost lease. `agent_task_result`
retries the same result tuple; explicit terminal replies use a stable
message/claim reconciliation identity. This does not recover the random reply
identity from a different, lost local tracker; reconcile that stored work result
with `agent_task_result`. Lost responses never trigger work replay.

Receiver health distinguishes transport `ready` from `immediate_admission`:
`available` means budget remains (other native and receipt gates still apply),
`budget_exhausted` means the conservative busy-spell slot is spent or awaits a
proven idle boundary, `coordination_only` means the slot is spent and only
[later coordination](agent-messaging-timing.md#later-coordination-of-a-busy-turn) can
still be inserted, `unsupported` means no negotiated native insertion, and
`after_turn_only` describes Kimi's hook lane. Check `immediate_next_action`.
During active work, `agent_wait(conversation_id)` reads known-conversation
coordination without finishing the accepted task. Otherwise yield at a natural
safe boundary, retaining the original work claim. An MCP tool boundary, listen,
or reconnect does not reset the immediate-delivery budget. The inserted delivery
says so itself (`busy_turn_hint`).

## Boot card contents

`clx` follows the unified boot card described in `docs/interface-cdx.md`:
provider account, confirmed session name, model-policy rewrite, host daemon and
communicator state render inside the card instead of as separate startup lines.

A truecolor terminal shows this card in its truecolor skin, described in
`docs/interface-cdx.md` and `docs/terminal-design.md` §4; other terminals keep the plain card. The card is printed once, without motion. The forecast ghost in the 5-hour and weekly bars comes from the statusline projection that already prints `~N% at reset`.
