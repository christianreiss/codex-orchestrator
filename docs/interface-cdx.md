# cdx Wrapper Interface (Source of Truth)

From CXX 0.9.188, the [pfSense CE Codex pilot](pfsense-codex-pilot.md) installs the FreeBSD CLI and companion under the invoking user’s private engine prefix. Native execution on the appliance requires a signed full-access posture. Codex 0.171.0 and its three dependency packages are pinned by SHA-256 and fetched from the signed host configuration’s Orchestrator URL.

From cxx 0.9.180, `cxx doctor` checks the local PATH commands without loading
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

From cxx 0.9.175, host bootstrap and shared installers check additional disk
space and inodes on every write filesystem, try safe existing engine-store
cleanup on shortage, then recheck. Large writes share a per-user installer lock;
existing CLI launches remain available. Capacity failure preserves an unpublished
update's previous selected CLI and reports the path and required/available space.
See [budgets, cleanup boundaries and concurrency](OVERVIEW.md#host-installation-space-checks).

From cxx 0.9.158, alias reconciliation replaces a recognized legacy transition
shim for the selected engine with a link to the current artifact when the sibling
`cxx` already resolves to that artifact. This removes embedded installation-time
keys that otherwise cause HTTP 401 after host key rotation. Custom launchers and
other installations are preserved. A host already blocked in the old shim needs
a one-time repair through its working `cxx` entrypoint.

Linux `cdx workload run --memory 8GiB [--wait 5m] -- command` shares the same
cooperative per-user memory pool as `cxx`, `clx` and `cgx`. `workload status|hold|resume`
and explicit uncertain-reservation release operate locally without native startup.
See [job memory admission](workload-admission.md) for scope, reserve, cgroup and child-lifetime rules.

From cxx 0.9.156, native startup/exit separates unique managed sessions from
transport leases and shows an engine by connection-type matrix. Pending launch
admission recovers before required state attachment, retaining the original
identity and safe rejection diagnostics. See [statistics and admission](communicator.md#native-session-statistics-cxx-09156).

From cxx 0.9.155, shared communicator sync deadlines follow the same content-owner
election as execution, preventing idle scans triggered by private Grok auth
states. Per-engine auth and watch recovery remain independent. See
[idle sync scheduling](communicator.md#idle-sync-scheduling-cxx-09155).

From cxx 0.9.138, shared HTTP calls refuse cross-origin authenticated redirects
and oversized JSON documents. Update downloads send host keys only to the exact
orchestrator origin and reject HTTPS downgrades. A broken explicit engine config
makes host-wide `cxx sync` fail while the other installed engines still run.
See the [shared HTTP contract](wrapper-v2-architecture.md#shared-http-trust-and-replay-cxx-09138).

From cxx 0.9.135, normal native-session startup and exit show Communicator owner
origin/PID and current client counts, using bounded local-only observations. See
[session statistics](communicator.md#native-session-statistics-cxx-09156) for count,
unknown, owner-replacement and silent-output semantics shared with clx/cgx.

## Sender-selected delivery timing (cxx 0.9.134)

Informational messaging accepts `delivery_timing: immediate | after_turn` (default
`after_turn`). Codex uses correlated, expected-turn-guarded native steering for
explicit immediate updates, never cancellation or a second turn scheduler.
Unknown submission is retained without replay. Capability is negotiated for the
loaded receiver; an installed update alone does not upgrade existing sessions.
See [the shared timing contract](agent-messaging-timing.md) for ordering, limits,
work-admission restrictions and truthful queued/capability receipts.

## Local content cache (cxx 0.9.128)

Signed protocol 3 serves valid content hits directly from communicator RAM,
without server confirmation. Public loaded Skills/config may remain available
offline; private Knowledge/project reads require a coherent connection. Each
new native launch still obtains live engine-specific auth/account admission.
Auth refresh ownership is unchanged, including Grok's central sole refresher.
Old busy owners retain their native processes and use protocol-2 compatibility.
See the [current communicator contract](communicator.md#local-content-ram-cache-cxx-09128-protocol-3).

The protocol-2 notes below apply to older wrappers/owners.

From cxx 0.9.122, signed `communicator_cache_protocol:2` enables the
[server-confirmed RAM cache](communicator.md#server-confirmed-ram-cache-cxx-09122-protocol-2).
Every selected read obtains a fresh server confirmation. New native launches
require successful content/auth checks and cannot use offline credentials or
skip those checks. Running native sessions continue; protocol-1 clients retain
the older behavior described below.

From cxx 0.9.123, a client checks the owner's cache capability before dispatch.
An old owner can retain active sessions while the client obtains the same fresh
proof directly over authenticated HTTPS. Missing receipts after dispatch never
trigger a second admission attempt; see the linked cache contract.

## Workflow protocol v1 (cxx 0.9.111)

The shared wrapper advertises `workflow_protocol_version: 1` and exposes the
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

## Smart queue delivery v1 (cxx 0.9.87)

Native receivers negotiate an opt-in catch-up digest and a coordination lane
while accepted work remains held. Send/reply accept explicit `delivery_class`,
`coalesce_key`, and `related_work_id`. Read digest pages with `agent_digest_get`
and fetch any original marked `content_omitted` with `agent_message_get`. `related_work_id` must name work previously sent to the recipient of
this message (otherwise 404 `agent_messaging_message_not_found`); name third-party
work in `content` or forward it with `agent_send` `forward_message_id` instead. Calls, conferences, task results and operator messages remain full.
Work IDs and auth/admission fences are preserved. The server flag defaults off;
see [Smart queue](smart-queue.md) for limits, canary setup and rollback.

The legacy `/go` magic-link webchat is removed. Active Clients and Android
continue using the existing session/receiver contracts and `cxx portal` commands;
operator access requires a dashboard account or its paired device. Session
settings and remote-session controls are available in Active Clients.

## BrowserOS availability

The Codex host BrowserOS toggle injects the loopback MCP server independently
of the orchestrator MCP switch, fleet URL and fleet bearer availability.

## Native shutdown

Within one wrapper process, boot, model compatibility and exit reporting reuse
a successful installed-version probe while the selected native executable's
identity, size, permissions and modification time remain unchanged. Replacement
or modification triggers a fresh probe. Script launchers and failed probes are
never cached; model minimum-version checks remain enforced before native launch.

From cxx 0.9.153, cancellation interrupts control-state socket setup, including
the HTTP upgrade and initial snapshot. Native-control and account-worker joins
therefore do not wait for the 15-second handshake deadline after native exit.
Remote session finalization retains its separate four-second retry budget; this
is not a promise that all shutdown work completes within four seconds.

Clean exits keep the session-level control attachment alive through the terminal
receipt, avoiding a connection-loss reconciliation before finalization. The
native-instance attachment still ends with the native process; the local broker
is closed and ordinary bridge requests are canceled before the receipt is sent.
The remaining session attachment closes after either success or failure.

From cxx 0.9.160, account release returns after the communicator's local release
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

Managed AGENTS.md carries the fleet's short/long commit preference and AI attribution setting from the Git Director page, independently of Director, MCP and Skills activation. Defaults: a subject-only message and no automatic AI markers/co-authors. Long adds change/reason and relevant verification; attribution adds one `AI-Assisted-By: Codex` trailer after a blank line, also in short mode. Git author/committer and commit/push authorization remain unchanged; explicit operator instructions take precedence. The next content sync/launch refreshes the document hash; active sessions may retain previous guidance, and explicit blank generation mode suppresses managed rules. API contract: [Fleet commit preferences](interface-api.md#fleet-commit-preferences).

## Native names in Android (cxx 0.9.32)

From cxx 0.9.152, native conversation switches also refresh the receiver binding.
When the bound root unloads, the receiver accepts only a single eligible replacement
on the same launch-private app-server socket. A heartbeat detecting a different
root closes the old receiver connection before naming, failure observation or
delivery; reconnection fences outstanding old work and pending portal replies
before registering the new native ID. The existing title reporter then restores
`(Name) task` in the current TUI. A still-loaded binding wins; incomplete rosters
and zero or multiple replacement roots are unavailable, never selected by cwd, transcript recency or
title. This changes no Claude or Grok native identity discovery rules.

From cxx 0.9.116, normal and managed-native Codex startup shows the confirmed
name after server confirmation and before starting the native input prompt,
including launches without an initial user message. From cxx 0.9.185 the boot
card is printed after that confirmation and carries it as `session Name`
(plain: `session=Name`) instead of a separate `cdx session: (Name) registered` line.
Silent/skip-boot launches retain their suppressed startup output. This startup
name is the assigned agent identity; the task title is set once a task is known.

From cxx 0.9.117, the receiver also sets `(Name)` in the native status line
before the first user message. Codex 0.163.0 reports `thread/turns/list` as
`-32600` with a thread-specific "not materialized yet" diagnostic until then;
that exact response is an empty history, so receiver setup and naming continue
without a synthetic prompt. Other read errors still stop receiver admission.

The automatic receiver reads Codex `session_index.jsonl` entries matching the bound native ID (`thread_name`); custom `CODEX_HOME` is honored. Changes are sent as encrypted, idempotent `session_named` events on its 15-second heartbeat. Failed reports retry the original ID/payload and do not disable reception. The metadata reader does not derive titles from transcript text. On its first turn, before its first response (including question-only or do-not-act-yet turns), fleet guidance tells the AI to call the session-bound `agent_session_name` tool with a concise name in the operator’s language; its atomic set-if-missing mode preserves known native or AI names. Android 0.4.6 displays the latest name above host and working directory; the API exposes it only with transcript permission. Update the API before wrappers/APK; older builds remain compatible.

## Managed native starts (cxx 0.9.24)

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
login/logout retains the existing central auth protections; native Claude/Grok/Kimi
install/update/upgrade is refused so the fleet pin cannot be bypassed, and
`clx update` / `cgx update` / `ckx update` remains the managed update path.

Native Codex utilities (`codex mcp …`, `completion`, `features`, `sandbox`,
`debug`, `plugin`; and `apply`, `cloud` on hosts still running Codex before
0.175) take the same raw path as `cdx mcp …`:
they run the vendor CLI under the auth-session leases without the managed
bundle sync, boot screen or background maintenance request, like Claude's
native commands. Only conversations (no subcommand or a prompt, `exec`/`e`,
`review`, `resume`, `fork`) enter the managed lifecycle. A run with
`CODEX_HOME` pointing at a scratch directory therefore gets no fleet content
there (only the usual project-trust stanza) unless it starts a conversation; a
conversation syncs the
full managed config (private, `0600`) because its MCP entry needs the bearer.

Native and wrapper starts share account leases, auth lifecycle, session-bound
MCP tools and one local connection runtime. Interactive delivery uses Codex App
Server queues, Claude MCP Channels, Grok ACP or Kimi hooks (`kimi-hooks-v1`, at
prompt/Stop boundaries). Tools-only headless runs and
unsupported/custom native endpoints never advertise an inbound receiver merely
because MCP is configured. Existing Engine/Fleet switches and native permissions
remain authoritative; queue admission and successful work results are separate.

Codex `exec`/`e` (including wrapper `--execute`) and `review` use the direct native
transport even when stdin/stdout are terminals. They retain managed identity,
account/auth leases and process supervision, but do not start a private TUI
app-server. Codex 0.171 also accepts `--remote`/`--remote-auth-token-env` on
`exec`, `exec resume`, `exec fork` and `exec review`; the wrapper refuses every
`--remote` before configuration/auth work (see below), so an exec never reaches an
unmanaged endpoint through argv. Interactive starts and TUI `resume`/`fork` retain
their private receiver. Claude and Grok transports are unchanged.

`cxx native-entry install` repairs entries from locally verified signed configs;
`cxx native-entry remove` removes managed entries and shell blocks for rollback.
Both refuse, and the automatic post-command reconciliation skips, a home
directory owned by another user (for example `sudo env HOME=/home/user cxx
daemon install`), so privileged maintenance never leaves root-owned entries or
shell files there. Uninstall run that way stops with the same error; run it as
the owning user.

Root in another user's home (cxx 0.9.224): when the effective user is root and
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
`cron install|remove` and the legacy-worker sweep from root's own home. Older
releases (0.9.79–0.9.82) could leave root-owned 0600 files in a user's home
this way. When the signed config or its signature is unreadable because it is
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
engine's entry after confirmed server removal, preserving other engines. No new
server endpoint or database migration is required.


Grok (`cgx`) is the third persona of the same `cxx` binary; its subscription
refresh ownership and native isolation differ. See [Grok interface](interface-cgx.md).


### Native command maintenance (cxx 0.9.66)

The native command catalog was checked against Codex CLI **0.164.0** on
2026-10-26 and the [official CLI reference](https://learn.chatgpt.com/docs/cli/reference).
`e` (exec) and `a` (apply) are reserved native aliases, including help passthrough,
so a matching fleet profile cannot shadow them. The removed `mcp-server` command
is no longer advertised as supported. Native command detection consumes current
root option values, including `--add-dir` and `--remote-auth-token-env`, before
classifying an auth command or headless run.

From cxx **0.9.137**, `migrate-nfs-db` is reserved as a native command,
including help and its required `--staging-dir` value. Executing it is refused
before auth/config work: it replaces configured SQLite databases in place and
requires every client on every host to stay stopped through cutover. A managed
cross-host quiescence protocol is not integrated. Use separately coordinated
native maintenance; this guard neither stops clients nor migrates databases.
The native shim also refuses `codex update` with `cdx update` guidance so the
native self-updater cannot bypass fleet pins; its help remains available.
`doctor` is recognized by native argument/model-policy readers without changing
`cdx doctor`'s existing wrapper ownership.

Native dispatch, identity additions, workspace capture, model/effort readers and
receiver config extraction share the same argument boundaries. Separate
`--image FILE…` / `-i FILE…` consumes all following non-option image paths,
including `-` and names such as `login`, `logout`, `exec` and `resume`. An attached value
(`--image=a.png` / `-ia.png`) ends that occurrence, matching the native parser.
Required values, optional values, aliases, equal/attached forms and `--` remain
native input; managed additions never split an image list. A native initial prompt
may precede a subcommand without hiding its auth/help boundary. Explicit resumed
UUIDs are read only from an actual resume command, including
`exec --model MODEL resume UUID` and its `e` alias. Shared options and image
values before a nested command retain their native cardinality.

From the 2026-10-28 maintenance run (Codex 0.165.0), the nested
`exec resume` / `exec fork` commands follow their own `-i/--image <FILE>`
declaration (`num_args = 1`): each occurrence takes exactly one path, so
`exec resume -i a.png UUID` resumes `UUID`. Root/TUI `resume`/`fork`, `exec`
before the nested command and every other command keep the shared `1..` list,
so `resume -i a.png UUID` and `exec -i a.png resume UUID` still read `UUID` (and
`resume`) as image paths, matching the native parser. The shared value table
also covers `queue --thread/--message`, `migrate-rollouts --thread`, and the
value options of the utility and refused commands (`sandbox`, `mcp add|login`,
`app-server`, `exec-server`, `cloud`, `plugin add`; `cloud` only exists
natively before 0.175); a unit test pins it to the
0.167.0 help corpus and the complete 74-scope 0.171.0 public help tree
(verified 2026-11-20; commit `ccf9be8cc458bd6b8336fe84d68d8893f2691a5e`, binary
SHA-256 `b76a027d6b210f9a8da7aaf321dd235c700f0ef7a794d4a5314b9af6c134f0f0`). The
0.169 tree added `exec-server --chatgpt-account-id`,
`exec-server forward --connect`, `app-server proxy --sock`, generator
`--out`/`--prettier`, and marketplace `--ref`/`--sparse` value boundaries; 0.171
adds `exec-server [forward] --tcp-upstream-proxy <HOST:PORT>` and the exec-scope
`--remote`/`--remote-auth-token-env` pair. Native
`--trust` stays a boolean; the wrapper never inserts it automatically. An opt-in
`NATIVE_CODEX_ORACLE` test compares it with a live binary. Readers do not interpret those utility commands' semantics; the
table only keeps their values (including command- or flag-shaped ones) opaque.

Direct public `app-server`, `exec-server`, `remote-control`, `agents` and `--remote`
invocations are refused before configuration/auth work: their independent or
external processes do not inherit the wrapper's private account/auth broker,
receiver and teardown lifecycle. Their native `--help` remains available. `--remote` is
refused wherever it appears (including `exec`, `exec resume|fork|review`), while an
option value that is merely spelled `--remote` stays data. Documented gap,
deliberately out of product: the in-TUI `/rc` and `/remote` commands configure an
unmanaged local daemon (`$CODEX_HOME/app-server-daemon`, device pairing) that no
argv guard can catch. This
does not affect the wrapper-owned private app-server used by normal managed
interactive launches; help acceptance alone is not remote lifecycle support.

Codex 0.174 Cloud chats (`--cloud`, with optional `--env <ENV_ID>`, on the root,
`resume` and `fork` scopes) are refused the same way, through `cdx` and the
native `codex` shim alike: a Cloud session runs on a Cloud target outside the
managed auth/session lifecycle, and native refuses the wrapper's own `-c`
overrides there ("--cloud cannot enforce the local config override …") as well
as its private `--remote` app-server. `--cloud --help` stays native, an option
value or prompt spelled `--cloud` stays data, and `--env` alone is not a key
(native already rejects it without `--cloud`; `mcp add --env` shares the
spelling). Use the Codex app or an unmanaged `codex` for Cloud chats. The
value-option help snapshot is restamped to 0.174.0
(`testdata/codex-0.174-value-options.json`); 0.171→0.174 only added
`--env <ENV_ID>` to the root, `resume`, `fork` and `agents` scopes.

From cxx 0.9.151, `queue`, `archive`, `unarchive` and `delete` are also
refused before signed config, auth, account leasing or session setup. Codex
0.166.0 routes all four through `start_app_server_for_session_command`, which
can start or reuse the independent shared daemon. The new `queue --resume`
additionally calls `ThreadResume`; neither that daemon nor its resumed thread
has the wrapper's managed broker/receiver ownership. This intentionally withdraws
these native utility entrypoints until a managed lifecycle adapter exists,
including plain queue/archive operations and explicit `--no-daemon` variants.
`help queue`, `queue --resume --help` and the other utilities' native help remain
available. A message such as `queue --message '--help'` is a value, not a help
request; `--message '--resume'` does not become a resume flag. Ordinary option,
image and prompt values named after these commands do not trigger this refusal.

The `agents` overview explicitly starts the native shared daemon when no remote
endpoint is supplied (Codex 0.163.0). Codex 0.167.0 adds `agents --no-daemon`,
which runs the overview against an embedded app server instead; that in-process
server equally bypasses the wrapper-owned private app-server, auth broker and
receiver. A disabled receiver or failed private receiver startup would otherwise
reach either path, so the public command is refused in every form (plain,
`--no-daemon`, `--remote`, and combinations) independently of receiver state;
`agents --help`, `agents --no-daemon --help` and `help agents` remain safe. Image paths and prompt/option values named `agents` remain data.
Ordinary native TUI daemon defaults and the existing receiver-failure fallback
are a separate baseline integration boundary: this command guard does not
establish full lifecycle ownership of every native daemon/default path.

Native login/logout rejects unknown options, missing structural values and
unsupported trailing auth arguments before managed auth work. Logout applies
this check again at its transaction entry, before any deferred intent journal:
an active peer must not turn a malformed native invocation into a future logout.
The retired `login --api-key [VALUE]` spelling is refused with `--with-api-key`
guidance before that lifecycle; simultaneous `--with-api-key` and
`--with-access-token` are also refused before managed cleanup can run.
The native CLI retains semantic config/provider validation; help still receives
the original argv and its parser errors directly without starting auth work.


## Session credential resilience

cxx 0.8.1 checks native changes every two seconds, uploads new usable generations,
and retrieves canonical state every 30 seconds during active sessions. Verified
store and retrieve responses use exact-generation/logout guards; changed or
removed native files win over in-flight responses. Failed generations retry
from five seconds to one minute, with newer generations handled immediately.
Final upload runs before optional native updates, and wrapper updates arbitrate
pending credentials before maintenance cleanup.

From cxx 0.9.222 the communicator's pending-auth marker means only "an upload
may have been offered" for Codex as well (`docs/communicator.md`). A pass sent an
auth store exactly when `SessionAuthSyncResult.Offered` is true; any other pass
reports `no_auth_candidate` and drops the marker, so a failed retrieve-only pass
(an unverified head, a transport error on the retrieve) no longer blocks every
later launch and post-run upload. A marker naming the current, usable generation
that the canonical-generation ledger records as server-known (the leftovers of
cxx 0.9.220) and a read-back that finds the server holding exactly the local
`auth.json`, verified, or adopts a verified newer head report `pending_resolved`
and settle too. An offered store with an unknown outcome still keeps the marker.

On a persistent host the background worker covers Codex and Claude, including
Codex-only hosts with messaging disabled. From cxx 0.9.82 other hosts run no
worker, so a native change after the last wrapper exits is uploaded at the next
wrapper run ([host runtime policy](host-runtime-policy.md)). Downloads require an active native-child lease and existing
usable credentials; custom `CODEX_HOME` is preserved in service/cron/MCP contexts.
The internal `auth-upload-auto` path respects logout intent and preserves an
unsaved candidate on failure. `auth-sync` starts no native CLI and cannot recreate purged
auth. Actual adoptions produce a per-session notice at the next agent MCP tool
result. See [credential resilience](auth-resilience.md) for delivery, cancellation,
insecure cleanup, native reload semantics, and the cross-host refresh boundary.
Fleet content changes (instructions, Skills, managed config) that a content
pass writes while a session runs produce a per-session content-change notice at
the same boundaries; see [Content-change notices](communicator.md#content-change-notices-cxx-0996).
Startup snapshots existing content and credential notice generations without
waiting on the publisher lock. Only that captured baseline is suppressed; later
content changes or credential rotations remain eligible for delivery. A busy
session delivery lock fails immediately and preserves the pending notice.

## Build + Publish
- `cdx` is the Codex persona of the static `cxx` Go binary built from `wrappers/cxx/cmd/cxx`; the installed `cdx` path is a relative `cdx -> cxx` symlink. During legacy self-update migration, a `cdx-<major>.<minor>.<patch>` filename selects the same persona.
- Build locally with `cd wrappers && make cxx`; `cd wrappers && make release` only stages the complete cross-platform matrix under `wrappers/bin/release`.
- Publish that staged matrix explicitly with `cd wrappers && make publish-release`; set `OUTROOT` for another stage root and `PUBLISH_ROOT` for a non-default served store. Publication validates the complete incoming matrix before its first served payload write.
- CI (`.github/workflows/wrappers.yml`, called by `ci.yml`) runs format, vet, staticcheck, the race-enabled suite and the cross-compile matrix as separate jobs. It publishes no binaries: every installation builds its own with its own signing key.
- New publication writes only `storage/wrapper/v2/bin/cxx/<os>-<arch>/v<version>/cxx`.

## Distribution surfaces

| Method | Path | Returns |
|---|---|---|
| GET | `/wrapper/v2/config[?sig=1]` | signed per-host config JSON (or detached signature) |
| GET | `/wrapper/v2/bin/cxx/<os>-<arch>/v<ver>/cxx` | the common binary; ETag = SHA256 |

Config, download, and cron-check calls send `X-Wrapper-Platform: <os>-<arch>`
(`linux-amd64`, `linux-arm64`, `darwin-arm64`, `darwin-amd64` or `freebsd-amd64`) so the
orchestrator can bake the matching `binary_url` / SHA256 for this host.

## Per-host config (typed, signed)

The orchestrator's `api/src/services/wrapper-config.ts` produces a JSON blob
matching `wrappers/schemas/host-config-v1.json` and signs it with Ed25519. The
installer writes the result to
`~/.config/codex-orchestrator/cdx.json` (and its detached signature next door).
On startup the Go binary verifies the signature against the public key embedded
at build time, then loads the config. The binary is single-key: it verifies with
that one embedded key and reads only `payload` and `signature` from the response.
When the orchestrator has several signing keys active, `signature`/`.sig` carry
the primary (oldest) key's signature, so adding a key changes nothing here — but
retiring the primary promotes the next key and this binary then rejects every
config it fetches unless it was rebuilt with the new key. Selecting a specific
key's signature (`signatures[]`, `?sig=1&kid=`) is a server capability `cxx` does
not use yet. See “Signing-key rotation” in `docs/wrapper-v2-architecture.md`.
The config:

```jsonc
{
  "schema_version": 1,
  "engine": "codex",
  "issued_at": "...",
  "expires_at": "...", // issued_at + 30 days; enforced on disk load only
  "orchestrator": {
    "base_url": "https://orch.example.com",
    "api_key": "sk-codex-...",
    "ca_bundle_path": null,
    "allow_insecure": false,
    "installation_id": "..."
  },
  "host": {
    "id": 42,
    "fqdn": "host01.example.com",
    "secure": true,
    "browseros_mcp_enabled": false,
    "engines": "codex,claude",
    "engines_list": ["codex", "claude"]
  },
  "engine_options": {
    "silent": false,
    "model_override": "gpt-6-astra",
    "reasoning_effort_override": "high",
    "admin_theme_hint": "auto",
    // the bare-cxx launchpad menu; absent in configs signed before 0.9.65
    "model_catalog": {
      "default_model": "gpt-6-astra",
      "models": [
        { "model": "gpt-6-astra", "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
          "session_efforts": [], "default_effort": "medium" }
      ],
      // additive (model registry): every known native CLI floor, also for
      // models omitted above for an old observed CLI
      "min_cli_versions": { "gpt-6.1-terra": "0.159.0" },
      // additive: unverified models, offered only where the host's own
      // native catalog lists them; older wrappers ignore the key
      "live_catalog_models": [
        { "model": "gpt-6.1-luna", "efforts": ["low", "medium", "high", "xhigh", "max"],
          "session_efforts": [], "default_effort": "medium" }
      ]
    }
  },
  "agent_messaging": {
    "enabled": false,
    "relay_poll_seconds": 25,
    "queued_ttl_seconds": 86400,
    "channel_preview_enabled": false,
    "capacity_continue_enabled": false,
    "listen_enabled": false
  },
  "wrapper": {
    "version": "0.8.4",
    "track": "stable",
    "auto_update": true,
    "binary_url": "https://orch.example.com/wrapper/v2/bin/cxx/linux-amd64/v0.8.4/cxx",
    "binary_sha256": "..."
  }
}
```

## Managed AGENTS.md feature guidance

The admin editor and version history store only canonical base Markdown. During
bundled startup sync (`/sync/bootstrap`), the server derives the effective
Codex/host feature state and composes the served document from three parts:
`<!-- cxx:managed-policy:start -->` … `<!-- cxx:managed-policy:end -->` always
prefixes it with Codex Orchestrator fleet identity, instruction precedence/safety
floor, and Hard Stop Lines; the canonical builder/raw base follows; then at most
one `<!-- cxx:managed-features:start -->` … `<!-- cxx:managed-features:end -->`
block carries host capability guidance. Existing orchestrator-owned blocks are
replaced so repeated renders are idempotent.

Per-host extra instructions (`hosts.agents_extra`, admin `PUT /admin/hosts/{id}/agents-extra`) are appended after the managed blocks under `## Host-specific instructions (<fqdn>)` for that one host. The served digest covers them, so a change reaches the host on its next sync exactly like a fleet edit; hosts without them receive an unchanged document.

The fleet-wide `agents_generation_mode` setting (`GET`/`POST
/admin/agents-generation-mode`) decides what the stored document contributes to
that middle, and nothing else: `managed` (default) re-composes the policy
modules plus custom instructions from the stored composition at serve time (so a
module text change reaches every host on its next retrieve without a re-save),
`manual` serves the stored document verbatim,
and `off` drops the generated modules and keeps only the operator's custom
instructions. No position suppresses the policy prefix or the feature block — a
host at `off` still receives the fleet rules and the live capability guidance,
so `off` means "stop generating prose", not "no AGENTS.md". The mode is applied
when a document is rendered, not when it is stored, so switching it changes what
every host receives on its next retrieve without creating a version, and
switching back restores the module selection exactly. A stored document with no
builder state was hand-written; nothing in it was generated, so `off` serves it
unchanged. `base_sha256` on the retrieve response always describes the base that
was actually rendered.

The block is concise guidance, not state replication. When applicable it makes
the orchestrator MCP authoritative for fleet Skills and requires `skill_list`
before consulting host-local copies for fleet-Skill work. Workflow, create,
update, and delete requests are routed through `skill://skill-manager`; other
manifests and support files use `skill_retrieve` and
`skill://<slug>/<path>`. Higher-level runtime requirements for built-in/system
Skills still take precedence. The same block routes durable memory through the
MCP `shared_memory_*`, `project_memory_*`, and host-local `memory_*` scopes. A
whole-body shared-memory replacement requires a complete read from offset 0
through `truncated:false`, with one stable `memory.sha256`; excerpts, previews,
chunks, and other partial reads must never be written back. The block points
enabled project coordination at `#coco` /
`project_*`, and advertises BrowserOS only when both the host toggle and
orchestrator MCP are active. It routes working credentials — API tokens,
database passwords, service accounts — at the fleet secrets store via
`secret_list` / `secret_search` / `secret_get` / `secret_store` /
`secret_delete`, ahead of asking the operator or reading env files, config files,
or shell history. Availability and write-capability questions require a read-only
`secret_list` probe; its status distinguishes disabled from enabled-but-empty.
The block prefers a tool-native secret parameter, then stdin, an inherited
descriptor, or a process-scoped environment variable. An explicitly requested
task may render a secret into its requested configuration, file, log, or
response destination; diagnostic subprocess output is sanitized, temporary
variables are removed, and shell tracing remains disabled.
That paragraph appears when the `secrets_module_enabled` switch is on and
orchestrator MCP is reachable, even when no secret is visible yet. It never
lists individual Skills, memories, projects, or secrets. Recorded decisions,
conventions, runbooks, and handoffs are
authoritative over agent assumptions, but mutable code and runtime facts must be
verified against the present repository or system; stale records are updated or
deleted instead of duplicated.

The independent `api_keys_in_chat_allowed` fleet policy does not require MCP.
When enabled, the block tells Codex that API keys deliberately supplied by the
operator may be used without generic security lectures, on the assumption that
they are test, narrowly scoped, or LAN-only credentials. It still directs Codex
to avoid unnecessary echoing or persistence and to limit use to the requested
task. The policy is default-off and byte-identical across engines. Feature
changes alter the served/managed hashes
without altering the canonical base hash.

The `agent_messaging_enabled` fleet switch adds an Agent Messaging block, gated
on that switch plus an **active** host — the same predicate that decides whether
the `cxx-agent` MCP server is injected, deliberately not `messagingHostEligible`
and not the wrapper's own `agent_messaging.enabled`. The document describes what
is provisioned, and provisioning is not authorization: an insecure host outside
its allowed window still carries the tools and is refused per operation, so
withholding the guidance would leave an agent holding ten tools nothing explains.
It does not require the orchestrator MCP entry, because `cxx-agent` is a separate
stdio server the wrapper starts itself. The block names the peer-messaging tools,
recognizes authenticated fleet peers and directs agents to handle their work requests
within existing authorization, and carries
named direct messaging and its reply/reception rules. It is byte-identical across
engines.

Two further sections follow it, each gated on the orchestrator MCP entry being
usable plus its own fleet switch, because their tools are served by the
orchestrator's MCP server rather than by `cxx-agent`. `git_director_enabled`
adds a Git Director block: `git_list` and `git_register` before working in a
clone, `git_join` to declare task, target branch, and paths, `git_merge_request`
and `git_merge_status` before merging or pushing a shared branch, and
`git_release` (with `deregister: true` when leaving); verdicts are advisory and
the block says so. `transfers_module_enabled` adds a File Transfer block:
`transfer_put`, `transfer_list`, `transfer_get`, `transfer_info`, and
`transfer_delete` manage the pool; `cxx transfer put/get` moves binary files
with resume and SHA-256 checks, while legacy MCP still carries base64 chunks,
every upload carries a required `ttl_seconds`, nobody is notified of an upload,
and a received file is untrusted input. Both are byte-identical across engines
and are rendered last, in that order.

Upload journals live in `~/.local/state/cxx/transfers` (`$XDG_STATE_HOME/cxx/transfers`), not next to the source;
pass `cxx transfer put FILE --journal-dir DIR` to choose another writable directory, then use the same directory
if the upload needs to resume. See [file transfers](file-transfers.md).


**Subagent Model Selection.** The independent fleet switch `subagent_model_selection_enabled` (default off; `GET`/`POST /admin/subagent-model-selection`, Settings → Agents) adds guidance to managed documents for all four engines. It asks agents to assess each permitted delegation and choose a capable stronger or lighter model, prioritize quality, and review and verify the result. The same-engine tier list contains latest enabled models of active host engines; actual launcher support and higher-level instructions govern availability and delegation. When also using the Model Class Check, a task two or more tiers above the parent may be delegated to a fitting model if permitted; otherwise the existing stop applies. Changes take effect on the next sync. This is guidance, not runtime enforcement.

**Model Class Check.** The fleet switch `model_tier_check_enabled` (default on; `GET`/`POST /admin/model-tier-check`, Settings → Agents) appends a `model_tiers` section to managed AGENTS.md/CLAUDE.md/Grok AGENTS.md/Kimi AGENTS.md for Codex, Claude, Grok and Kimi. It names the host's configured model and tier (host override, then fleet config, then engine default; Claude reports none when unpinned) and a tier table of the latest, non-disabled models of the host's active engines (`activeHostEngines`, so fleet-suspended engines are never recommended). Default tiers come from the model registry through `api/src/services/model-tiers.ts` (operator ruling 2026-10-28, five tiers): 1 Haiku/Luna/Grok 4.5; 2 Terra/Grok 4.6, 4.7 and 4.7-build-fast/Kimi for Coding; 3 Sonnet/Sol/K3.1 Pro; 4 Opus; 5 Fable/Astra. The operator can move models between the five tiers in Settings → Agents → Model tiers (`GET`/`POST /admin/model-tiers`); those placements win in the table and the configured-model line (`docs/model-tiers.md`). An agent one tier below the task states `Underclassed: …` with a recommended model and proceeds; two or more tiers below, it delegates to a fitting model when Subagent Model Selection is enabled and delegation is permitted; otherwise it stops before starting, reports that line and finishes accepted work as `blocked` unless the operator explicitly overrides the mismatch. Classify the whole assignment before task-specific scouting or planning, by the judgment it needs rather than its keywords: read-only scouting, including “scout and prepare”, takes the tier of the decisions it feeds. All five tier rows remain visible even when a host has no model at that tier. An override must explicitly acknowledge the identified mismatch; model selection or the original task request does not count. Tier 3+ work states task tier, model tier and a reason. This is agent guidance, not runtime admission enforcement. Codex reads `agent_self.session_model.id` before model-class checks and again after a model change. A missing observation means unknown, and the configured host model remains a default. Other engines continue to prefer a concrete session model over the configured model. An unknown model never aborts. Changes apply on the next sync.

## Profile files (cxx 0.9.6)

codex-cli 0.156.1 and newer refuse `--profile <name>` while `config.toml` holds
`[profiles.*]` ("failed to load configuration") and layer
`$CODEX_HOME/<name>.config.toml` on top of the base config instead (confirmed on
0.156.1, 0.157.0 and 0.158.0, 2026-09-29). For those hosts the server keeps
`[profiles.*]` out of the rendered `config.toml` and ships each fleet profile as a
`profiles: [{name, sha256, content}]` entry in the `config` block of `/sync/bootstrap` (see `docs/interface-api.md`). A host
counts as new when its last reported `client_version` is 0.156.1+ or unknown.

The wrapper writes each entry to `$CODEX_HOME/<name>.config.toml` only when its
digest differs, and records the names it wrote in
`$CODEX_HOME/.cxx-managed-profiles.json`. That manifest is the whole pruning
contract: a fleet profile dropped from the list is deleted, an empty list deletes
everything the fleet wrote, and a reply with no `profiles` key (older server, older
Codex) changes nothing. A file the fleet did not write is never removed, and one
already sitting under a fleet profile's name is left alone rather than
overwritten. Names outside `[A-Za-z0-9_-]{1,64}` are skipped on both sides.
`cdx <profile>` and `cdx profile <name>` resolve through the same files.

### `-c/--config` is legacy-only (codex-cli 0.175.0)

Codex 0.175.0 deprecates `-c/--config` and limits it to a frozen allowlist of
legacy keys (`codex-rs/utils/cli/src/legacy_fields.rs`, openai/codex PR #65357).
Any other key fails with `unknown configuration field ... for -c/--config`, even
without `--strict-config`. Every key the wrapper injects itself is on the list
(`approval_policy`, `developer_instructions`, `check_for_update_on_startup`,
`cli_auth_credentials_store`, `mcp_servers.*`, `features.cli_resume_account_check`,
`features.shell_tool|unified_exec|multi_agent|apply_patch_freeform`, `web_search`).
A user-typed `cdx -c some.other.key=…` is passed through untouched
(`nativeargs`, `agentportal/identity_args.go`) and, for the receiver, is also
copied onto the `codex app-server` command line (`internal/codex/receiver.go`), so
a non-legacy key now fails the launch after the lease and auth work. Put such
settings in the fleet's native config (console) or in a profile
`$CODEX_HOME/<name>.config.toml` and start it with `-p <name>`. The wrapper does
not pre-check the Codex version or the key.

## Locally added MCP servers (cxx 0.9.224)

Explicit host trust loss removes the fleet-owned MCP tables and their credentials from the active config. The wrapper uses the ownership manifest when available. Pre-manifest installations recognize both historical fleet server names, `cdx` and `codex-orchestrator`. Personal servers survive cleanup. An outage preserves the config.


`cdx` used to replace `config.toml` wholesale, so a server added with
`codex mcp add` or written by hand vanished on the next sync. It now writes the
server text byte for byte and appends the user's own `[mcp_servers.<name>]`
tables, re-encoded from the previous file under a comment that says so. The
same applies to every write of the served config: launch, `cdx sync` and the
cron content tick. This is the Codex counterpart of clx's
`~/.clx/state/managed-mcp.json`; Grok and Kimi already merge owned paths.

- **Ownership:** `$CODEX_HOME/.cxx-managed-mcp.json` lists the `mcp_servers`
  names in the server text of the last sync (fleet list, native settings, the
  managed `cdx` entry, BrowserOS). A name in that list or in the new server text
  is fleet-owned and is never copied from the old file, so a rotated or
  withdrawn credential cannot survive the merge, and a server the fleet stopped
  shipping (for example BrowserOS switched off for the host) disappears. On a
  name collision the fleet wins.
- **First sync after the upgrade** has no manifest and adopts nothing: it
  writes the server text alone exactly as before and records ownership. Servers
  added from then on are kept.
- **Only MCP servers** are carried over. Other keys Codex writes itself (for
  example `[projects."<path>"] trust_level`) still follow the server text;
  `cdx` re-adds the trust entry for the current directory at launch as before.
  Profiles stay in their `<name>.config.toml` sidecars.
- **Fail safe:** when the server text or the local file does not parse, or the
  merged file does not re-parse to exactly the server's managed entries and the
  user's entries, `cdx` writes the server text alone (the old behaviour) and
  logs a warning naming the reason. No backup file is written.
- **Concurrent writes:** the local file is re-read right before the rename; if
  Codex changed it meanwhile, the merge is redone from the new contents (up to
  three times).
- **Digest:** the manifest also stores the digest of the server text and of the
  merged file. While `config.toml` is exactly what the last merge wrote, the
  bundle request reports the server digest, so the reply stays `unchanged`.
  A local edit reports the file's own digest and the next sync merges again.
- `cdx uninstall` reduces `config.toml` to the user's own servers, or deletes it
  when there are none, and then removes the manifest.

## Skill delivery

With managed MCP enabled, startup, `cdx sync`, and the managed Cron content
sync install fleet entries under `~/.agents/skills/<slug>/`. Select a Skill
with `$<name>` or from `/skills`. A Fleet slug with dots uses a native name
with hyphens, for example `$fleet-example` loads `skill://fleet.example`.
Aliases get a suffix if their name would collide with another fleet entry.
Each entry contains a short `SKILL.md` and `agents/openai.yaml`, with the
Fleet Skill's implicit invocation policy.
A same-named unmanaged directory stays in place and the wrapper reports the
collision. The wrapper reconciles only its recorded entries on deletion,
MCP disablement, host trust loss, and uninstall.

The entry reads canonical content live from the managed MCP server.
`GET /skills?engine=codex` still tracks the canonical fleet fingerprint,
including changes to instructions or support files:

- `skill://<slug>` is the `SKILL.md` manifest.
- `skill://<slug>/<path>` is an exact auxiliary file in a source-owned bundle.
  This includes `LICENSE.mattpocock` for the optional Matt Pocock source.
- `resources/list` prefixes a Skill whose upstream frontmatter sets
  `disable-model-invocation: true` with `[Explicit user invocation only]`.
  Import does not turn an explicit-only Skill into an implicit trigger.
- Reading a bundled manifest adds a fleet note that maps relative paths onto
  `skill://<slug>/<path>` and says bundled scripts are reference text. Neither
  the importer nor the resource layer grants permission to execute them.
- Authenticated Codex agents may create, fully replace, revive, or soft-delete
  ordinary shared manifest-only Skills with MCP `skill_store` / `skill_delete`.
  Writes are last-writer-wins and always `engine:null`; managed/source-owned
  Skills remain immutable. The managed `skill-manager` Skill supplies both the
  Skill-management workflow answer and the list/retrieve/mutate/verify runbook,
  and Codex reads a successful mutation live.
- When the server successfully injects the managed orchestrator MCP into a
  Codex host config, it also appends a `[[skills.config]]` entry with
  `name = "skill-creator"` and `enabled = false`. This suppresses the
  higher-priority built-in local creator so it cannot answer before MCP
  discovery. The rule is omitted when managed MCP is disabled or unavailable,
  and it is never emitted for Claude.

The Matt Pocock source is off by default, so this surface does not imply it is
enabled on a deployment. Once an admin enables it, the source adapter publishes
only the exact upstream plugin allowlist after resolving `main` to an immutable,
fully validated SHA. Turning the source off removes those resources from Codex
immediately while retaining the server's cached last-known-good bundle; ordinary
fleet-authored and code-managed Skills are unaffected.

## Fleet model defaults

The rows below describe the fleet model registry
(`api/src/services/model-registry/data.ts`, [docs/model-registry.md](model-registry.md)),
the single source for these models; change the registry, then this description.

`/admin/engines` and `GET/POST /admin/model-defaults/codex` manage the default
Codex CLI model and its model-dependent persistent effort. The endpoint writes
Codex's native top-level `config.toml` keys, `model` and
`model_reasoning_effort`, into the canonical Codex config document; this matches
the official Codex config schema rather than introducing wrapper-only names.
The fleet starts on `gpt-6-astra` at `low` effort (operator decision 2026-10-28; the
native Codex 0.164.0 catalog still reports `medium` for it). Per-host and Engines
editor overrides win.

| Models | Persistent efforts | Default effort |
|---|---|---|
| `gpt-6.2-sol` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `low` |
| `gpt-6.1-sol` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `low` |
| `gpt-6.1-terra` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `low` |
| `gpt-6.1-luna` (unverified, live-catalog gated) | `low`, `medium`, `high`, `xhigh`, `max` | `medium` |
| `gpt-6.3-astra` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `low` |
| `gpt-6.2-astra` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `low` |
| `gpt-6-astra` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `low` |
| `gpt-6-sol` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` | `medium` |
| `gpt-6-luna` | `low`, `medium`, `high`, `xhigh`, `max` | `medium` |
| `gpt-5.6-luna` | `low`, `medium`, `high`, `xhigh`, `max` | `medium` |

GPT-5.6 Sol and GPT-5.6 Terra are deprecated (2026-11-28): the native codex-cli
0.172.0 account catalog (fetched 2026-11-27T21:38Z) gives both an `upgrade` block with a
named successor and `retirement_at: 2026-12-23T20:00:00Z` (`gpt-6.2-sol`,
`gpt-6.1-terra`). They left the catalog, pickers, signed launch catalog and tier data,
and stored selections heal to the successor, keeping a compatible effort (all six
efforts match) or else the successor's default. GPT-5.6 Luna carries no upgrade block and
stays. Provenance caveat: the date comes from one account's catalog and is not yet on
the public models page. `source=upstream` gateway forwards are not rewritten. A tier
placement in `versions.model_tier_overrides` for a removed id stays in the database but
no longer applies.

`gpt-5.4-mini` was retired upstream on 2026-08-31 and is no longer offered; a
stored override naming it heals to `gpt-6-luna`, the current documented
replacement. `gpt-5.4` heals to `gpt-6-sol`. Known retired selections preserve
a compatible effort; otherwise they use the successor's native default. `gpt-5.5`
was retired for ChatGPT sign-in at 2026-10-14T19:00:00Z and is no longer offered
(the bundled 0.165.0 catalog still lists it with an upgrade nudge, because API-key
sessions keep it). Stored selections heal to `gpt-6.1-sol`, preserving a valid
effort (otherwise using `low`). A catalog `upgrade` block alone is not a
deprecation: the GPT-5.6 rows carry one (to GPT-6 Sol/Luna) with no retirement
date and remain offered until official deprecation evidence exists.
This covers fleet settings, host overrides, profile sidecars, review/subagent
models, and memory extraction/consolidation models; unknown custom provider IDs
remain untouched. The eight current rows and their efforts were verified against
codex-cli 0.164.0's model cache on 2026-10-26 and the
[official model guidance](https://learn.chatgpt.com/docs/models).
`gpt-5.3-codex-spark` is retired: it left the catalog and
binary, a live `codex exec -m gpt-5.3-codex-spark` is rejected ("not supported
when using Codex with a ChatGPT account"), and its quota bucket is gone. A stored
override naming it heals to `gpt-6-astra`, preserving compatible effort or
using its native default (`medium`).

GPT-6.1 Terra is a public Codex model from CLI 0.159.0. Its 0.164.0 native
account catalog refreshed on 2026-10-26 at 18:39:04 UTC reports `visibility=list`,
no upgrade, default `low`, and `low|medium|high|xhigh|max|ultra`. This is the
subscription/native backend contract; the provider API's separate default and
effort list do not replace it. The earlier cache and bundled release omitted
Terra, so a missing earlier cache entry is not retirement evidence. Existing
GPT-5.6 Terra stays available; the opt-in latest-family policy resolves it to
GPT-6.1 Terra without rewriting stored selections. Fleet default remains Astra
at low. Native context metadata reports 500,000 default / 872,000 maximum;
Codex owns dynamic context selection, and the fleet adds no fixed context override.

### GPT-6.2 Sol and Astra client floor and per-host heal (2026-11-29)

`gpt-6.2-sol` and `gpt-6.2-astra` require Codex CLI **0.166.0** or newer (operator decision 2026-11-29, Astra for consistency with Sol; no retired id heals onto Astra today, and the fleet default `gpt-6-astra` has no floor;
the bundled codex-cli 0.172.0 catalog gives the 6.2 models
`minimal_client_version: "0.166.0"`). The floor travels in the signed launch
catalog (`model_catalog.min_cli_versions`), is checked by host-scoped saves and
strict host config delivery like GPT-6.1 Terra's, and drives the wrapper's
"unavailable, run cdx update" message. The launch menu of a host below 0.166.0
omits the model.

Retired ids heal per host, not fleet-wide: when a successor has a CLI floor above
the host's observed Codex, the per-host render skips that upgrade and keeps the
stored retired id. This is generic (any `upgradesFrom` whose successor carries
`minCliVersion`; today GPT-5.6 Sol → GPT-6.2 Sol at 0.166.0 and GPT-5.6 Terra →
GPT-6.1 Terra at 0.159.0) and covers the root model, every profile and profile
sidecar, the native model keys (`review_model`, `agents.default_subagent_model`,
`memories.*_model`), the per-host model override, and the configured model the
Model Class Check reports. Efforts stay as authored for a kept id. An unreported
Codex version counts as not proven, the same fail-closed reading as the strict
model check, so it keeps the retired id; the host heals on the first sync after
it reports 0.166.0 or newer. Host-blind normalization is unchanged: admin reads
and fleet saves still heal, and a saved document then stores the successor.

Consequences:

- Hosts on 0.162–0.165 keep `gpt-5.6-sol`, which the provider retires
  2026-12-23T20:00Z. They must run `cdx update` before then.
- An explicit `gpt-6.2-sol` (stored fleet model, profile or host override) and a
  latest-only policy that maps any Sol model to it remain strict: delivery to a
  host below 0.166.0 or with an unreported version fails with update guidance, as
  for GPT-6.1 Terra. A fleet save heals a stored `gpt-5.6-sol` into such an
  explicit `gpt-6.2-sol`.

### Sol 6.2 model support (2026-11-18)

The official [Codex model reference](https://learn.chatgpt.com/docs/models) names
`gpt-6.2-sol`. The native Codex 0.170.0 account catalog, whose fetched timestamp
was observed as 2026-11-18T08:30:12.965702112Z, reports `visibility=list`,
`supported_in_api=true`, no upgrade directive, native default `low` and persistent
`low|medium|high|xhigh|max|ultra`. The active Tier 3 entry reaches admin pickers,
`/v1/models`, signed launch menus and Model Class Check guidance through the
registry. CLI 0.170.0 demonstrates availability, not a verified minimum version;
no CLI floor or pin change is introduced.

GPT-6.1 Sol and GPT-6 Sol remain active with their own defaults. Only the opt-in
latest-family policy resolves older Sol selections (6.1, 6 and 5.6) to 6.2,
without rewriting storage. The fleet default remains GPT-6 Astra at `low`.
The public reference describes a 500,000-token default context while the native
catalog advertises 872,000 maximum; Codex retains context selection. The public
API reference and native catalog differ on audio input, so this change makes no
audio-capability claim. Catalog visibility does not prove every account's
entitlement or authenticated inference acceptance.

### Astra 6.3 model support (2026-12-12)

OpenAI [released GPT-6.3 Astra](https://openai.com/index/introducing-gpt-6-3-astra/)
on 2026-12-11. The Codex 0.177.3 live account catalog, read 2026-12-12, reports
`gpt-6.3-astra` with `visibility=list`, `supported_in_api=true` and no upgrade
directive. It is an active Tier 5 model in admin pickers, `/v1/models`, signed launch
catalogs and model-class guidance. Codex owns context selection (272,000 tokens by
default, 872,000 maximum); the fleet adds no fixed context override.

- **Client floor 0.177.1, measured.** The bundled catalog states
  `minimal_client_version: "0.177.0"`, but with a ChatGPT account the provider rejected
  the model from Codex 0.175.0 and 0.177.0 ("not supported when using Codex with a
  ChatGPT account") and answered 0.177.1 and 0.177.3. The floor works as for
  [GPT-6.2](#gpt-62-sol-and-astra-client-floor-and-per-host-heal-2026-11-29).
- **Runner.** The emulated gateway runs the runner's own Codex, so the pin moved to
  0.177.3 together with this entry.
- **Default effort `low`.** The bundled 0.177.3 catalog says `low`, the account catalog
  `medium`; the fleet follows the bundled one, as for GPT-6 Astra.
- **`persistent` is not a fleet effort.** The native catalog lists a seventh level,
  `persistent`, for turns of up to 24 hours. It is not accepted as a stored fleet,
  profile or host effort; users switch it on per session in Codex (`/persistent`
  where their version has it, or the native effort picker).
- **Latest-only.** With that policy on, GPT-6 and GPT-6.2 Astra selections resolve to
  6.3 without rewriting storage, keeping their effort. Delivery to a host below 0.177.1
  or with an unreported version then fails with update guidance until `cdx update`.
  With the policy off nothing moves; the fleet default stays GPT-6 Astra at `low`.

### Astra 6.2 model support (2026-11-18)

The official [Codex model reference](https://learn.chatgpt.com/docs/models) names
`gpt-6.2-astra`; the Codex 0.169.0 account catalog fetched at
2026-11-18T06:34:51Z reports `visibility=list`, `supported_in_api=true`, native
default `low` and `low|medium|high|xhigh|max|ultra`. It is a verified active
Tier 5 model, offered by admin pickers, `/v1/models`, signed launch catalogs
and model-class guidance. No minimum native CLI version is asserted from this
successful observation. The native catalog advertises text/image input and a
272,000-token default context; Codex owns context selection and the fleet adds
no fixed context override.

GPT-6 Astra remains listed upstream with no upgrade/retirement marker, so it
remains selectable. The fleet default stays `gpt-6-astra` at `low`; enabling
the existing latest-family policy resolves older Astra selections to
`gpt-6.2-astra` without rewriting their saved model. With that policy off,
explicit older selections remain effective. No account-wide entitlement or
authenticated inference guarantee follows from one account's catalog.

The GET response's `catalog` is the machine-readable source of truth for these
model/effort pairs. POST accepts strict
`{model, reasoning_effort?: string|null}`; omitted/null effort selects the
model's default and unsupported combinations return 422. Per-host
`model_override` / `reasoning_effort_override` still take precedence when the
server bakes effective `CODEX_HOME/config.toml`.

## CLI surface

| Subcommand | Purpose |
|---|---|
| `run` (default) | One Codex session; the full startup sequence runs first |
| `e [args...]` | Native non-interactive `exec` alias, with managed startup and confirmed registration |
| `review [args...]` | Native non-interactive code review, with managed startup and confirmed registration |
| `fork [session] [args...]` | Fork a native conversation (picker by default), with managed startup and confirmed registration |
| `status` / `--status` | Responsive local + remote `/auth` status summary on stdout. Returned canonical auth can seed/repair the local file but replaces a fresher usable local login only when that exact candidate was definitively rejected and the canonical is verified; an active local logout marker is always rendered as logged out and exits non-zero even when the fleet digest is otherwise valid. Unreadable config/marker state and failed health return a structured non-zero report, and redirects automatically use compact ASCII. |
| `doctor` / `--doctor` | Responsive self-diagnostic (config, paths, CLI, auth, reachability, latency, disk, cron) on stdout; an unreadable signed config is rendered as a blocked diagnostic instead of bypassing the terminal UI |
| `auth-upload` | Stabilize and POST the effective `CODEX_HOME/auth.json` to canonical store. A native file without `last_refresh` receives one content-bound logical generation reused by concurrent processes. If native Codex replaces the file during the request, upload retries once; a second replacement exits non-zero instead of claiming stale success. Only `valid`/`updated` acknowledges the exact candidate; a canonical-win `outdated` response exits non-zero without clearing logout intent or printing success. The authoritative response is applied only if the accepted local generation is still current. |
| `login` | Run upstream login, then upload every successful non-status result with usable auth, even when its bytes match the pre-login file. Logout intent is superseded only after the server accepts the exact auth + marker snapshot. |
| `login status` | Read-only upstream login probe. It never uploads credentials or acknowledges logout intent. |
| `logout` | Wrapper-owned, pre-journaled logout. With no peer session it holds exclusive session + active-child writer leases across native logout; with any peer it records intent and defers native removal until the final session exits. |
| `lane [normal\|clear] [--persist]` | Inspect the effective quota lane, set a persistent host preference, or clear it back to the inherited default (`/host/lane`). `--persist` is retained as a compatibility no-op; explicit selections always persist. A stored `normal` selects `gpt-6-astra`. The `spark` lane is retired (2026-09-29): `cdx lane spark` and `cdx ls` print a notice and exit 2 without a request, and a stored `spark` preference is cleared server-side (migration 0034) and launches no lane model. Clearing the preference preserves the signed fleet/per-host launch model while quota policy falls back to `normal`. An explicit per-run model/profile flag wins. |
| `accounts [list\|add\|use]` | ChatGPT account pool (2026-11-28): `list [--json]` shows pool, quota, policy and this scope's binding; `add` signs another ChatGPT account in through native `codex login` in an isolated `CODEX_HOME` and enrolls it; `use <id\|auto>` chooses the account for the next launch. See [Account pool commands](#account-pool-commands-cdx-cgx-ckx-2026-11-28). |
| `ls` | Retired shorthand for the retired `spark` lane: prints a notice, exits 2 |
| `profile <name>` | Forward `--profile <name>` to the upstream `codex` CLI |
| `<profile-name>` | Shorthand for `cdx profile <name>` when the profile exists — as `$CODEX_HOME/<name>.config.toml` (codex-cli >= 0.156.1) or, for an older Codex, as a `[profiles.<name>]` section of `config.toml` — and the token is not a wrapper-owned or reserved-Codex subcommand |
| `exec -- <cmd...>` | Run raw Codex arguments; conversation commands use managed startup and registration, while utility commands retain direct execution |
| `cxx agent ...` | Shared Agent Messaging control surface: `list` (alias `peers`, `--engine codex\|claude\|grok\|kimi`, `--online`), `send`, `request`, `wait`, `reply`, `message <id>`, `cancel`, `listen`, `poll --hook Stop\|UserPromptSubmit` (the Claude ringer hook), `status`, `service install\|remove\|start\|stop\|restart\|status`, `worker --foreground`, and `mcp [--auto]` (the stdio MCP server the managed `cxx-agent` entry launches). Message and reply content is accepted only on stdin. |
| `--help` / `-h` / `help` | Passed straight through to a supervised upstream `codex` child without running auth/sync/boot — handles `cdx --help`, `cdx help`, and `cdx <reserved-subcommand> --help`; it skips the managed run lock but the child inherits effective-home session + active-child descriptors until Codex exits; wrapper-only `--minimal`/`--minimal-output` is consumed rather than forwarded as an unsupported Codex flag |
| `--wrapper-help` | Render the wrapper-owned commands and flags without loading config; never intercepts tokens after `--` |
| `resume [<session>] [<prompt>]` | Reopen a previous Codex session through the normal startup lifecycle. With no session id, the upstream picker is shown; `--last` continues the most recent |
| `--resume[=<session>]` | Alias for the `resume` subcommand above — upstream `codex` has no `--resume` flag, so the wrapper re-spells it as `codex resume [session]`; a following option is not consumed as a session id |
| `execute` / `--execute "<prompt>"` | Headless one-shot via `codex exec`; the boot screen is suppressed but auth + resource sync still run. `--execute` is the spelling that carries the prompt; the bare `execute` token dispatches the same path with an empty prompt and its own trailing arguments appended. Adds `-c approval_policy="never"` (see [Headless approval for `--execute`](#headless-approval-for---execute-codex-0174)) |
| `cron [install\|remove\|run]` / `--cron [install\|remove\|run]` | Forward to the host-wide `cxx cron` coordinator. It owns one optional schedule (`# cxx-managed-cron`, system fallback `/etc/cron.d/cxx-managed` on Linux; FreeBSD and macOS always use the caller's crontab), removes both historical persona schedules, validates each signed config's host/engine membership, and runs each enabled engine tick exactly once. Config wrapper metadata may legitimately differ during rolling refresh and is not a coordinator gate. The first upgraded legacy cron tick migrates itself to the one shared schedule. Privileged system install/remove discovers every actual owner represented in the standard cron spools. A strictly validated spool filename remains authoritative when the static wrapper's Go `os/user` lookup cannot resolve an NSS/SSSD-only account; config-owner/sudo/current/root safeguards remain lookup-validated. The coordinator snapshots each crontab, removes only lines ending in an exact cxx/cdx/clx managed marker (keeping one nightly `# cxx-managed-cron` line of another account's own private install: not root, not the host-wide line's cron user, a `<bin> cron run --due` command whose binary is not the reconciling one and is a regular file owned by that account, and an existing config the line points at; legacy persona markers, 15-minute lines and anything unattributable are still removed), and restores every changed crontab if cross-user or legacy-system cleanup fails; install also removes its new system entry. The Codex tick reports the upstream CLI as a normalized semantic version even when `codex --version` prints a label such as `codex-cli 0.130.0`. Explicit minimal mode stays ASCII throughout. The tick's managed sync is content-only: it converges AGENTS.md, config.toml, native Skill entries and the skills fingerprint and never requests, receives, writes or uploads credentials, so an unattended host can never open an insecure-approval request nobody is there to answer (an unsent local login is still preserved through the ungated `/auth` store call before each update). |
| `--version` / `-V` / `--wrapper-version` / `-W` | Print version + commit + embedded pubkey status |
| `update` / `--update` | Self-update now (verifies SHA256 before swapping), then re-exec the freshly installed binary into `sync` so managed content is written by the new code rather than the one being replaced. `cdx update` re-execs into `cdx sync`; `cxx update` uses the host update coordinator described below; after a newer wrapper is installed, it resumes the native update and content-sync phases for every currently assigned engine. The restart uses one unit of restart depth and the second pass never re-enters `update`. If the exec itself fails, the new binary is installed but content is unsynced and the wrapper says so and exits 1 |
| `sync` | Write fleet-managed `AGENTS.md`, `config.toml`, native Skill entries, and the skills fingerprint without launching Codex and without touching the binary. Runs the same lock, FQDN guard, `POST /sync/bootstrap`, decision matrix, and skills probe an interactive run performs, then stops before the quota gate and the launch. Always headless: a host with no usable credential fails closed with the reason instead of opening a `codex login` wizard. Exit 0 only after online managed sync succeeds; exit 1 on a refused host, failed managed-file write/probe, offline fallback, or a concurrent-run pause (with the reason printed). Normal interactive cached-auth fallback is unchanged. Self-update is deliberately suppressed here, so a sync can never install and re-exec from inside itself. On an insecure host the run's own auth session still purges credentials on exit, exactly as `run` does |
| `uninstall` / `--uninstall` | Take the effective-`CODEX_HOME` exclusive auth-maintenance lease, remove Codex-local credentials and the fleet's content ([What stays](USAGE.md#uninstall--decommission-a-host)), and request engine-scoped server deletion. An authoritative response with another engine remaining removes only `cdx` and retains `cxx`, the other engines' aliases and the shared cron; confirmed last-engine removal deletes both aliases, `cxx`, and the cron. Offline, non-2xx, or malformed responses preserve every shared artifact. Refuses while another cdx auth session is active and on multi-user hosts without sudo. |

### Wrapper-only flags

Consumed by the wrapper and never forwarded to the upstream `codex` binary.
`cdx --wrapper-help` renders the same set; `wrapper-flag-surface.test.ts` pins
both against `parseFlags`, so a flag added to one is added to all three.

| Flag | Effect |
|---|---|
| `--minimal` / `--minimal-output` | Compact, ANSI-free ASCII wrapper output; also selected automatically on redirects, dumb/narrow terminals, and `NO_COLOR` |
| `--silent` | Suppress the boot screen and all non-error wrapper logging |
| `--quota-choice-reset` | Clear the local daily provider choice before an interactive run or resume |
| `--skip-boot` / `--no-banner` | Launch without the boot screen or exit footer; quota warnings still reach stderr |
| `--debug` / `--verbose` | Detailed wrapper diagnostics on stderr |
| `-4` / `--ipv4` | Force wrapper-managed network traffic (sync, update, download) through IPv4; exports `CODEX_FORCE_IPV4=1` |
| `--allow-concurrent-sync` | Perform managed writes without the single-instance run lock, instead of entering `SYNC PAUSED`. Visibly announced; see the startup sequence below |
| `--config <path>` | Load a specific signed wrapper configuration instead of the installed one. Used by the cron tick; an operator escape hatch otherwise |

Fresh-install binaries embed the installation-specific verification key via
the `PUBLIC_KEY_FILE` build path used by `bin/install.sh`; the tracked fallback
PEM is not edited. A config signed by another installation therefore fails the
same signature check as any other untrusted payload.

### Terminal presentation

From **cxx 0.8.0**, both personas use the same `internal/terminalui` renderer.
Codex retains its amber identity (pink when selected by the managed theme);
Claude uses violet. Layout, spacing, semantic state markers, help, diagnostics,
updates, and session results share one implementation. Engine-specific controls
remain engine-specific: Codex lanes/profiles do not appear in Claude help.

Interactive terminals at least 40 columns wide receive the responsive CDX card:
outcome and context first, versions and health next, then quota/activity and the
result. Status is never colour-only (`✓`, `!`, `×`, and update arrows remain
meaningful with `NO_COLOR`). Redirects, dumb/narrow terminals, and `--minimal`
use deterministic ASCII and include local-to-target versions. Dynamic API and
error text is control-sequence stripped and width-bounded. Boot/status result
text is capped at three rendered lines; narrow update rows retain the outcome
before less important version metadata. Explicit `--minimal`
applies consistently to wrapper help, status, doctor, cron/peer-update output,
startup, and the exit footer rather than depending on terminal auto-detection.
For upstream help passthrough, the wrapper consumes that presentation flag and
executes Codex with only its supported help argv.

From **cxx 0.9.0**, every wrapper message outside the framed screens uses one
grammar on every persona: `<glyph> <cdx|clx|cgx|ckx> <topic>  message`, with detail
lines hanging under the message. Topics are a fixed vocabulary (`auth`,
`quota`, `sync`, `update`, `session`, `config`, `usage`, `lane`, `status`,
`login`, `uninstall`, `auth-upload`, …). Glyphs are `✓` ok, `▲` attention,
`✗` failure, `›` neutral (`+ ! x >` without UTF-8). Redirects, logs and
`--minimal` keep the greppable plain form `cdx quota: message` on one physical
line per record (details indented two spaces), so paths and tokens survive
grep and copy/paste. The colour palette is authored as 24-bit design tokens and
downsampled to the terminal's advertised depth (truecolor, 256 or 16 colours);
whether colour is used at all is still decided only by TTY, `TERM`, `NO_COLOR`
and `--minimal`. `--version` output is identical for `cxx`, `cdx`, `clx`, `cgx` and `ckx`
and stays plain text.

Interactive questions (quota provider choice, “new session” confirmation,
Codex auth recovery) render as arrow-key menus on a real terminal (`↑/↓`,
`Enter`, `y`/`n` on confirms; `q`, `Esc` or `Ctrl-C` cancels) and leave one
`question → answer` receipt line in scrollback. Menu options with a
single-character key also take that key as a hotkey, selecting without `Enter`.
On an interactive terminal, the question shows one quota bar per eligible
provider. Enter keeps the invoking engine. Under `TERM=dumb` the choices
appear as plain text with the same keys. Without an interactive terminal a
launch can print a hint and continues on the requested engine. See
[Choosing a provider](#choosing-a-provider-when-quota-is-under-pressure)
for the shortcuts and how long each alias remembers a choice.

From cxx 0.9.185 the boot card is the only startup output on every engine
(cdx, clx, cgx, ckx). Facts that previously printed as loose lines around it
are fields of the card: the leased provider account joins the context line,
the confirmed session name sits in the header (`session Name`), a fleet
model-policy rewrite shows the launched model followed by
`(policy: old → new)`, and the host daemon and communicator appear as `daemon`
and `communicator` health dots plus one compact ACTIVITY line. A daemon or
communicator problem turns the card to ATTENTION with its line in the footer.
Plain output adds `account=`, `session=`, `policy_from=` and a
`communicator |` line. `--debug`/`--verbose` restores the captured systemctl
output and the communicator attachment matrix below the card; skip-boot and
headless launches keep the policy line on stderr and print daemon problems as a
`daemon` notice.

From **cxx 0.9.234**, on a truecolor terminal (inside tmux only with its
RGB/`Tc` feature, the launchpad's rule) the boot and status card wears the
launchpad's nebula skin on every engine: the frame glows from the engine
colour into the border and back along a diagonal, section rules start with
`▪` and fade out, the title is a spaced gradient, and quota bars are heat
graded (teal → green → yellow → orange → red) with eighth-block precision,
a bright `┃` pace marker, the stretch ahead of the pace tinted hot and the
forecast at reset as a faint `░` ghost up to the projected percentage (a red
`▸` at the end when it passes 100 %). Warnings carry a coloured `▌` stripe and
keep their `!`/`x` symbol. Visible widths, line counts and text are identical
to the plain card; 256/16 colours, tmux without RGB, `NO_COLOR`, ASCII, `dumb`,
redirects and `--minimal` keep the plain card. An interactive launch (not
`status`) whose stdin and stderr are terminals, with a card shorter than the
terminal, plays a ~250 ms warp-in: the
card appears on its own lines, lit by a diagonal sweep, and ends byte-identical
to the static card (cursor hidden meanwhile, `Ctrl-C` skips to the end and
still reaches the launcher). `CXX_REDUCED_MOTION=1`, `NO_COLOR` or `CI` turn
the warp-in off.

Suppressed boot screens skip the native CLI version subprocess used solely for
presentation. Auth, quota, config, skills, and update policy still run; visible
status/boot reports continue to inspect the installed version.

The context model/effort first reflects an explicit launch model/profile and
the signed/host overrides. Any field still absent falls back to the parsed
top-level `model` / `model_reasoning_effort` in effective `CODEX_HOME/config.toml`, so the
card does not hide the effective local default. `cdx doctor` parses real TOML
and inspects the parsed managed MCP table (`mcp_servers.cdx` or the legacy
`mcp_servers.codex-orchestrator`); matching text in malformed TOML is not green.

Quota rows derive their window labels from the provider's `limit_seconds`
(`5h`, `weekly`, or the corresponding day/hour/minute duration), preserve a
real `0%` reading, and make warning/block copy say `reset unknown` when the
provider supplies no reset.
Cached reset countdowns age from `fetched_at`, with an absolute `reset_at`
taking precedence. The API normalizes numeric Unix-second `reset_at` values
from `/wham/usage` to ISO timestamps before storage, retaining ISO-string
compatibility. Existing rows missing a reset acquire it on the next successful
provider refresh. A known expired or inconsistent window becomes dim
last-known context and cannot block from its stored percentage or ambiguous
provider flags; another current window can still enforce its limit. Forecast
burn rates use the observation time, while time-to-limit counts down from now.
Older responses without `fetched_at` retain their existing compatibility path;
malformed timestamps and clocks more than one minute in the future are untrusted.
Forecast text wraps onto a continuation line instead of being clipped. A
forecast that approaches or crosses the configured threshold raises an
advisory attention outcome but is not current exhaustion and never hard-blocks
by itself. Projection starts only after at least five minutes and 1% of that
quota window have elapsed. The active lane is the host preference
first and the response's
`active_quota_lane` second; only that lane's percentage or provider
`rate_allowed` / `rate_limit_reached` flags affect launch policy. The inactive
lane remains visible as context. Unavailable/error telemetry, malformed fetch
timestamps, and snapshots older than 30 minutes render as warnings. Those
untrusted readings are labelled as last-known context, suppress forecasts, and
cannot warn or block from their stored percentages or provider flags. A Codex
response with no readable snapshot carries `chatgpt.status="unavailable"`, so
absence is visible as unknown health instead of being treated as a green check.

A non-null persisted lane affects execution as well as quota selection and display:
`normal` prepends `--model gpt-6-astra`. Explicit `--model`/`-m` or `--profile`/`-p`
arguments suppress lane injection and are shown as the effective launch choice.
Clearing the stored lane preserves the signed fleet/per-host model; the
effective quota lane still falls back to `normal` for policy and display.

Health markers are evidence-based: a successful unchanged resource check is
green, an actual local write adds the updated marker, a failed best-effort
skills/config check warns, and an unperformed check is dim. Resource-sync
failure remains non-fatal but changes the overall result to attention.
Likewise, stored runner transport failure is attention because auth retrieve
and cached launch remain allowed; only an explicit stored credential-
verification failure blocks the launch.

When `/sync/bootstrap` supplies its compatibility `sessions` object, the
`ACTIVITY` section retains its compatibility labels: `local procs` is the same-UID
`cdx` wrapper process count. The owner server returns zero placeholders for
`hosts 30m`, `syncs UTC day`, and `syncs UTC month`: their `agents.retrieve`
telemetry was retired in migration 0092. These zeros do not mean the fleet is
inactive. Older servers may still return historical sync counts or omit the block.
Use connection-owned presence for current fleet activity.

Final credential uploads share a single 15-second deadline across retries. A
verification may use the remaining budget; there is no shorter per-attempt
deadline that cancels a healthy runner and queues duplicate uploads.

The post-run footer is measured rather than optimistic: real engine exit code,
duration, engine version, and auth-upload outcome drive its overall tone. A
successful engine process with a failed canonical credential upload is shown as
`EXIT 0 · AUTH FAILED`, not green. `--minimal` keeps this footer compact.

## Environment variables

Every `CDX_*` / `CLX_*` variable the `cdx` binary reads. The list is enforced
against the wrapper sources by
`api/test/unit/contract/wrapper-env-surface.test.ts`; a knob the binary reads
but this table omits fails the API suite.

| Variable | Effect |
|---|---|
| `CDX_CONFIG_PATH` | Absolute path of the signed host config, ahead of `$XDG_CONFIG_HOME/codex-orchestrator/cdx.json` and the `~/.config/...` default. The detached signature is still read from `<path>.sig` |
| `CDX_CODEX_BIN` | Absolute path of the upstream `codex` CLI, used ahead of the path cache and `PATH`. An inaccessible value is an error, not a fallback |
| `CDX_SKIP_BANNER` | `1` forces the compact ASCII boot screen even on a rich interactive terminal |
| `CDX_AUTH_SESSION_HANDOFF` | Internal, wrapper-set: the encoded session + purge-request leases handed to the re-exec'd binary after a self-update. It is consumed and unset on startup; operators do not set it |
| `CLX_CONFIG_PATH` | The shared config loader honours `clx`'s override wherever `cxx` reads or persists the signed `clx.json`, for example when the shared cron coordinator refreshes engine configs |

Other variables affecting a run are engine-level rather than wrapper-owned and
are documented where they apply: `CODEX_HOME`, `CODEX_ALLOW_FQDN_MISMATCH`,
`QUOTA_HARD_FAIL`, and the usual `NO_COLOR` / `TERM` /
`COLUMNS` presentation variables.

`CXX_BACKGROUND_MAINTENANCE=0` disables launch-triggered detached maintenance
only; scheduled and explicit cron still run.

The shared cron coordinator sets `CXX_CRON_COORDINATED` and
`CXX_CRON_ENGINE_ONLY` only on its own persona children to prevent recursive
coordination. They are internal protocol markers; operators must not set them.
`CODEX_WRAPPER_RESTART_DEPTH` is incremented by every self-update re-exec and
refused above 2 (exit 70). The `CXX_AGENT_PORTAL_*` and `CXX_AGENT_MESSAGING_*`
variables are set by the wrapper for its own portal broker, relay worker, and
native child — the child receives only the socket path, session id, and engine —
and inherited values are scrubbed at startup.

## Peer engine reconciliation

The host installer does not rely on runtime peer reconciliation for initial
provisioning. It fetches every requested signed config first, requires identical
wrapper version/SHA metadata, installs one `cxx` plus enabled relative aliases,
and verifies each requested CLI explicitly. It invokes `cxx cron install` and
`cxx cron run --minimal` once each, so multi-engine installs have one schedule
and one coordinated bootstrap. The final `READY` result is fail-closed across
all requested engines.

Peer reconciliation runs in shared maintenance, outside foreground startup and
exit. The coordinator fetches and verifies every signed engine config before
changing host membership or retiring disabled aliases/configs. It validates
host/engine identity while allowing per-config wrapper metadata to differ during
rolling refresh. Each enabled engine tick runs once, in the order Codex, Claude, Grok, Kimi, without
recursive peer cron. A failed engine tick does not prevent the other tick.

## Fleet engine suspension (cxx 0.9.16)

An engine switched off fleet-wide (Admin → Engines → Engine master switches; server contract in
[interface-api.md → Engine master switches](interface-api.md#engine-master-switches)) is
*suspended*, never removed:

- `/auth` answers `403 engine_disabled` with `scope:"fleet"`; the wrapper refuses to launch with
  `Codex is disabled fleet-wide by the administrator.` (exit non-zero) and never falls back to
  cached credentials for it. A host-level removal (`scope:"host"`, or no scope from an older
  server) keeps its old handling and says `Codex is disabled for this host by the administrator.`
- The signed config still arrives (200) with `host.fleet_disabled_engines`; the coordinator keeps
  the config and the `cdx` alias, skips this engine's maintenance tick (no CLI update, no managed
  sync, no peer install) and runs no receiver or relay for it. Local credentials and the installed
  CLI are left alone, so sessions already running run out on their own.
- With the server unreachable, a locally suspended config refuses with the fleet message. When
  `/auth` answers 200 again (switched back on), the launch proceeds and requests immediate
  maintenance so the coordinator re-bakes the config instead of waiting for the next maintenance run.
- `status` / `doctor` report `suspended (fleet)`.


## Background maintenance

Normal launches use the installed engine and queue a detached
`cxx cron run --due --minimal`. Auth and managed-content sync remain part of
launch. An explicit `--update` also updates native packages in the foreground.

### Startup update recovery

From cxx 0.9.203, `cdx`, `clx`, `cgx`, `ckx` and the equivalent `cxx` entry
points share one recovery check. When auto-update is enabled, a launch checks
before admission if its signed config is at least a day old or names a newer
wrapper. A launch with a current config also checks when the communicator
reports `communicator_unavailable` or `communicator_outcome_unknown` during
fresh cache admission.

The wrapper fetches the signed host config, sends `POST /cron/check` with
`probe: true` and downloads the artifact over direct HTTPS. Config and probe
must agree on the newer version and digest. The wrapper verifies and installs
the download atomically under the shared maintenance lock. cxx then restarts
the original command once with its original arguments. Routine native package
updates and peer provisioning run in maintenance.

Every released client needs a reachable update origin, verifiable TLS and a
valid host key to get its next release. For a private CA rotation, distribute the
new root through host provisioning before changing the chain served at the
existing origin. This also covers hosts running releases that predate foreground
recovery. Host approval and engine suspension are enforced during launch.

### Wrapper error messages

From cxx 0.9.204, `cxx`, `cdx`, `clx`, `cgx` and `ckx` show a plain-language
cause and the next action for common failures during launch, sync, update and
maintenance. The diagnostics cover TLS trust and certificate validity, DNS and
timeouts, host credentials and approval, disabled engines, provider account
availability, signed configuration, and local install failures.

If a host lacks the Orchestrator's root CA, the message says “TLS certificate
is not trusted on this host” and points to the verified CA or the server
certificate chain. An unconfirmed request with an unknown cause points to
`cxx communicator status` and asks the operator to verify any change before
repeating it. A diagnostic for the affected engine is available through
`cdx doctor`, `clx doctor`, `cgx doctor` or `ckx doctor`.

### Schedule and cooldowns

One nonblocking per-user lease serializes the full coordinator, including child
re-execs. From cxx 0.9.82 the shared schedule (`# cxx-managed-cron`,
`cxx cron run --due`) exists only when a non-suspended engine's signed config has
`wrapper.auto_update` (the host's effective setting), and then runs once nightly
at a stable host-derived minute between 02:00 and 04:59 local time; otherwise
every managed maintenance line is removed and maintenance runs only when the user
runs `cdx`/`clx`/`cgx`/`ckx`/`cxx` (the launch-time request above). Before 0.9.82 it ran
every 15 minutes on every host. See [host runtime policy](host-runtime-policy.md).
Successful maintenance cools down for 15 minutes; failures become eligible after
five minutes (on the next scheduled run or launch). A queued child that never starts becomes eligible after 30 seconds;
a crashed coordinator releases its kernel lease and follows the retry cooldown.
Clock corrections and malformed state cannot postpone work indefinitely.
`cxx cron run` explicitly bypasses cooldown, while `--due` respects it. From cxx 0.9.2, when the `/auth` host `engines_list` differs from the engine set baked into the local signed config (an operator enabled or disabled an engine), the launch queues `cxx cron run --minimal` instead, bypassing the success cooldown so the peer alias and CLI are provisioned or retired immediately; the coordinator rewrites the local config, which clears the drift. The 30-second queue de-dupe and the live lease still apply. Coordinated network/engine work has a 12-minute deadline; legacy schedule
helper commands are individually capped at 20 seconds, including during rollback. Schedule/service failures remain visible
and do not suppress the enabled engine ticks. Auto-update off skips binary
replacement and has no schedule; launch-time maintenance keeps content/auth sync.
From cxx 0.9.143 a development build (version `dev`, a plain `go build`) queues no
launch-time maintenance: the coordinator runs from the requesting binary and would
point the user's schedule and worker unit at it (feedback 3e2df8d1). The installed
release resumes on its next launch; `cxx cron run` remains an explicit choice.

Unattended Codex installs verified GitHub assets into a separate private prefix
under `~/.cxx/engines/codex`, including its matching code-mode companion, validates
them, then atomically publishes the CLI cache path. Running sessions retain their
old files; the superseded prefix is reclaimed by a later maintenance tick, which
sweeps `~/.cxx/engines/codex` down to the version the published CLI cache
selects and skips any prefix a direct native process still runs from. The fleet
keeps no old versions, so a downgrade redownloads the wanted release and an
uninstall removes the store outright. `CDX_CODEX_BIN` remains an
authoritative override. Claude follows the same activation contract using npm
and its own private prefixes. Pending local auth is guarded before sync; a failed
maintenance request never authorizes a credential purge.

`~/.cxx/maintenance.json` records start/finish, outcome, and next eligible time
without credentials or provider error text. Each coordinator run ends its output
with one `maintenance: ok` or `maintenance: failed (...)` line carrying exactly
the outcome it recorded there; the per-engine `cron: ok (...)` lines describe only
that engine's update tick. Detached output goes to private
`~/.cxx/cron.log`; launch-triggered work rotates a log of at least 4 MiB to `.1`.
Set `CXX_BACKGROUND_MAINTENANCE=0` to disable only launch-triggered jobs; scheduled
and explicit maintenance remain available. The background worker sets it on every
native child it starts for a relay delivery. Explicit `--config` and inherited
engine config/home overrides propagate to the detached child. `status`, `doctor`,
help, internal auth hooks, and maintenance commands do not enqueue another job.

Repair or inspect with `cxx cron install`, `cxx cron run --minimal`, and
`cat ~/.cxx/maintenance.json`; a background failure does not delay native launch.

## Auth generation, logout, and insecure cleanup

`CODEX_HOME` is honoured consistently for Codex-owned auth and configuration;
when it is unset the usual `~/.codex` directory is used. Every native
credential generation gets one stable content digest and `last_refresh`.
Wrapper processes normally hold the auth-file lock only for a short
read/write/CAS. The deliberate exception is a bounded request that can persist
an auth candidate (`/auth` store or `/sync/bootstrap` with `auth_candidate`):
the auth + logout-intent snapshot stays locked through that network boundary so
logout orders wholly before or after server persistence. Every wrapper-launched
Codex child holds a separate shared lease keyed to the effective `CODEX_HOME`
from `Start` through `Wait`; duplicate session + active-child descriptors are
inherited by the native child, including help, so the leases survive wrapper
SIGKILL until Codex itself exits. Destructive or unconditional writers take the
exclusive side before rename/remove/stabilization. An authoritative conditional
write may proceed alongside a native child because it still holds the auth-file
lock and compares the exact pre-request content generation immediately before
the atomic rename. A late startup, status, upload, or runner response is written
only when `auth.json` still matches that request generation. If two
verified canonical responses raced from the same generation, their
`last_refresh` instants converge monotonically: newer wins in either completion
order and older never rolls it back. Distinct payloads at the same instant are
ambiguous on older APIs: the first bytes are preserved, but the invocation
fails closed instead of silently choosing a digest. A bounded local digest
ledger distinguishes those wrapper-written canonical generations from a
native/local write; the native generation wins regardless of clock ordering.
It also binds the latest wrapper-stabilized local digest to logical
`last_refresh`: if the host clock or file mtime moves backwards after canonical
X, a new native Y is stamped strictly after X and remains stable/fresh for an
immediately started or offline process. A
newer usable login wins unless that exact candidate was definitively rejected
and the API explicitly serves an older `verification_state=verified` canonical.
Invalid local JSON is repairable even when its mtime is newer than canonical;
if an active child blocks required repair and no usable local auth remains, the
command fails closed instead of launching unauthenticated.

Canonical Codex auth follows native `AuthDotJson` selection. Explicit
`auth_mode:"apikey"` uses only top-level `OPENAI_API_KEY`; explicit `chatgpt`
or `chatgptAuthTokens` uses `tokens.access_token`. Without a mode, a present
top-level API key wins over ChatGPT tokens. The server persists one normalized
native mode and strips the opposite credential; unsupported modes fail closed.
Legacy nested/auths-only rows and rows verified under the old reversed
precedence are withheld until the background runner verifies and promotes their
normalized replacement. Offline freshness also inspects a selected ChatGPT
access JWT: a known-expired access token is launchable only when native Codex
has a refresh token, while opaque tokens remain bounded by the normal 24-hour
(or secure-host 7-day) cache window.

**Rejected refresh: no host report (intentional delta from `clx`).** From cxx
0.9.218 `clx` reports a canonical whose refresh the provider rejected
(`rejected_canonical`, see `docs/interface-clx.md`), because Claude Code leaves a
distinct on-disk state (both tokens blanked). Codex does not. Measured on
2026-11-28 with Codex 0.172.0 (`codex exec`, a private `CODEX_HOME`, an expired
synthetic access JWT and `CODEX_REFRESH_TOKEN_URL_OVERRIDE` pointing at a local
stub answering 401 `refresh_token_reused`): Codex posted the refresh four times,
printed "Your access token could not be refreshed because your refresh token was
already used. Please log out and sign in again.", and left `auth.json`
byte-identical (same SHA-256 before and after). Without a marker the wrapper
could only guess from exit text, which is not a contract, so `cdx` sends no
report. An idle Codex canonical with an expired access token is, like Claude's,
not probed (probing would spend the shared refresh token), so it keeps its last
`verified` verdict until a host uploads a new generation or an operator replaces
the credentials. Since 2026-11-29 the console shows such an account as "Login not
checked" (warning, never green) for every engine: `GET /admin/accounts` carries
`access_expires_at` and `login_health` for all engines.

Explicit `cdx logout` records a nonce-bearing intent marker next to `auth.json`
*before* starting the destructive native command. It takes exclusive session
maintenance and the active-child writer; if any peer session already selected
auth, native logout is skipped and removal is deferred to the last peer exit.
A marker-write failure never launches native logout, and a non-zero native exit
rolls back a new marker only when the original usable generation is unchanged;
partial removal keeps intent. Managed retrieve cannot rehydrate the governed
generation. A distinct later native login is preserved but does not implicitly
clear intent: only server acceptance of the exact auth generation plus the
exact marker bytes observed by the bounded store clears it. `cdx login status`
is read-only. A logout created while an upload is in flight therefore orders
after that store and cannot be erased by its late response.

All config-backed commands and managed runs take a portable shared session
lease keyed to effective `CODEX_HOME`. They remain concurrent. Each API
`host.secure` response updates only that invocation's durable purge request;
`insecure` and `insecure-denied` statuses are authoritative insecure
observations even when the response omits `host`. The latest observation is not
replaced by stale startup metadata during finalization. New shared acquisitions
fail immediately while uninstall/logout maintenance owns the exclusive side;
concurrent insecure requests stay sticky. The last exiting process alone can
obtain the exclusive cleanup lease and purge `auth.json`; an active Codex child
defers cleanup and the request remains for the next last exit. Final cleanup
also services deferred logout on secure hosts, but never deletes a distinct
usable login or clears its marker before server acceptance. The logout marker
survives insecure purge. Native child descriptor inheritance keeps cleanup
blocked even if the supervising wrapper is killed; no process relies on Linux
`/proc` or owner-PID metadata. A raw `codex` started outside cdx cannot
participate in these leases and is the explicit coordination boundary.

## Startup sequence

1. Load the signed config; refuse to proceed if the Ed25519 signature is invalid. `status`/`doctor` use the structured blocked report described above; other commands exit 2 with a concise sanitized error. A config past its `expires_at` (30 days after it was baked) is instead recovered in place: its signature is still valid, so the wrapper refetches with its own `orchestrator.base_url`/`api_key`, persists the replacement, reloads, and reports `signed config had expired; refreshed it from the orchestrator`. Expiry is checked only for the on-disk config, never for freshly fetched bytes, so a skewed host clock cannot refuse its own replacement. Immediately after the config loads (bounded to 150 ms), the wrapper reconciles its own `cdx -> cxx` alias and publishes `cxx` under its bare name into the PATH directory that holds the alias when `cxx` does not already resolve — a legacy transition install keeps the artifact off `PATH`, where the managed `cxx-agent` MCP command could not find it; an existing regular file of that name is never replaced. When `host.browseros_mcp_enabled=true`, the startup context shows a BrowserOS chip and synced `config.toml` contains the local BrowserOS HTTP MCP server entry.
2. `flock` on `$XDG_RUNTIME_DIR/cdx.lock` (or `/tmp/cdx-<uid>.lock`) to enforce single-instance per host, then run the FQDN guard before any sync (`CODEX_ALLOW_FQDN_MISMATCH=1` is the explicit override). If the lock is held, the wrapper enters sync-paused mode for managed AGENTS/config/skills writes and wrapper/engine updates, and surfaces neutral `SYNC PAUSED` on the boot screen without hiding API/auth/runner health. It is normal contention that needs no operator action; warning colour is reserved for actionable conditions. The pause explanation appears once in SYSTEM; a distinct result/error still receives the normal footer. Auth remains active but follows the full replacement gate: materialize only verified canonical auth, preserve a newer usable local generation, require definitive-rejection authority for an older verified repair, and compare-and-swap against the request generation plus active-child lease. An absent or structurally unusable native auth file suppresses its cached digest and candidate, forcing canonical repair even during a sync-paused run; only the server's insecure-host window policy may block that repair. The explicit `--allow-concurrent-sync` escape hatch allows normal managed writes without the run lock and is visibly announced. The `cdx` lock is independent from `clx.lock`; Codex and Claude sessions must not pause each other's managed sync.
3. Bundle sync (`POST /sync/bootstrap` with `include_auth=true`, `home`, `username`, AGENTS+config digests, and an optional `auth_candidate`) — auth + AGENTS + config in one round-trip. When a candidate is present, its auth/intent transaction remains locked across the bounded bundle request; an already committed same-generation logout omits it, while a distinct login clears old intent only after `auth_stored`/equivalent acceptance. Resource envelopes are unwrapped before local writes, so effective `CODEX_HOME/AGENTS.md` contains only the served `content` body and `CODEX_HOME/config.toml` the served body followed by the user's own MCP servers (see "Locally added MCP servers"). The `config` digest sent is the server text's digest while the file is unchanged since the last merge. There is no per-resource fallback: a 404/405/501 from the bundle endpoint is a visible, retryable sync failure like any other bundle error.
4. Pass the bundle response through the typed decision matrix (`internal/orchestrator/auth_decide.go`). Handles `valid`, `outdated`, `updated`, `unchanged`, `missing`, `upload_required`, `disabled`, `invalid`, `insecure` (opens the in-place approval-pending box, 5 s refresh), `insecure-denied`, `concurrent`, and `offline` (uses cached `auth.json` within 24 h, or 7 d on secure hosts). Approval polling only repaints an interactive, non-dumb stderr with a measured width of at least 40 columns; other contexts fail immediately with Admin → Host Detail guidance instead of hanging or emitting cursor controls. Honours `versions.api_disabled` and `installation_id` mismatch as hard stops. A server `verification_state=failed` (the background runner worker reached ChatGPT and the canonical token did not authenticate) overrides any green digest status: the launch is refused with a re-login message and the boot-screen auth marker turns red. Startup does not wait on live runner verification; `/auth` and `/sync/bootstrap` expose the stored verdict but include canonical credential bytes only when it is `verified`. Pending/failed runner readbacks remain server-side quarantine and cannot be materialized. When ChatGPT quota metadata is available, the boot screen uses provider-duration labels, explicit unknown resets, the host-effective active lane, provider allow/limit flags, snapshot freshness, and a wrapped burn-rate projection. Current quota state can warn/block only for the active lane; projections remain advisory.
4a. Interactive recovery: when credentials failed live verification, or are missing/upload-required with no usable recovery (including a definitively rejected candidate, and — from cxx 0.9.3 — no local `auth.json` at all), interactive `cdx run` prompts before launch, runs `codex login` on acceptance, uploads the resulting effective `CODEX_HOME/auth.json` through `/auth command=store`, and re-runs the startup auth check. Launch proceeds only after the server accepts and verifies the new credentials. Non-interactive runs (cron, `--execute`) fail closed instead of opening a login flow. An unsafe runner rotation (`runner_updated_auth_invalid`) is also a hard stop even when the old local bytes still look usable.
   Bootstrap `candidate_credential_rejected:true` marks the exact submitted
   generation unusable even when no replacement exists. It does not authorize
   an overwrite; only `candidate_rejected_definitive:true` together with
   verified canonical bytes can do that.
5. Skills probe (`GET /skills?engine=codex`) — fingerprints the response using the complete bundle digest, so a source-owned support-file change is visible even when `SKILL.md` is unchanged. A successful unchanged probe is green, a changed fingerprint gets the updated marker, and request/cache-write failures warn instead of being presented as healthy. The config marker applies the same checked/updated/failed/skipped contract to the combined AGENTS/config write. When managed MCP was injected, that config also disables the built-in `skill-creator` by exact name. Skills themselves are served via MCP `resource_read skill://<slug>` and support files via `resource_read skill://<slug>/<path>`. Under `~/.agents/skills`, only entries listed in the Codex ownership manifest are reconciled. The root and unmanaged Skill and prompt directories are preserved. (Until cxx 0.9.189 a per-version bash-era cleanup removed them on the first sync after every wrapper update.)
6. Queue background maintenance if due; continue with the installed engine.
   No wrapper download/re-exec, native installer, or peer update runs inline.
   Version target metadata in the boot summary remains informational. The final
   native argv adds `-c check_for_update_on_startup=false` after other overrides
   and before `--`, suppressing the native startup update check and popup.
6a. `cdx sync` (including post-update and cron sync) runs steps 2–5 and stops:
   no quota gate, PreExec, portal session, native CLI, or inline installer.
7. Snapshot the content-bound `auth.json` generation; acquire shared session +
   active-child leases; pass duplicate descriptors into upstream `codex`;
   start/wait while forwarding stdio and signals; release only after exit.
   `PreExec` repeats the FQDN guard immediately before launch.
8. Post-exit auth reconciliation: a changed usable generation is stabilized and
   POSTed to `/auth` store, while a removed/unusable generation records logout
   intent. Only `valid`/`updated` acknowledges that exact upload; `outdated`
   means canonical won and leaves any observed logout marker intact. The
   returned canonical payload is generation/marker guarded. Upload, required
   writeback, marker, or insecure-purge failure makes an otherwise successful
   wrapper invocation non-zero instead of hiding behind the Codex exit status.

### Emergency mode (cxx 0.9.141)

`cxx emergency codex [--] [native arguments]` is the escape hatch for a broken
Orchestrator or wrapper sync. It replaces the process with the plain native
`codex` and bypasses everything cxx adds: no network call, config or auth
sync, quota check, lease, auth session, communicator, receiver, skills or MCP
injection. cxx passes native arguments through and reads the `cdx-codex-bin`
path cache without writing to disk.

- **Invocation:** use `cdx emergency [--] [native arguments]` from cxx 0.9.184
  or `cxx emergency codex [--] [native arguments]`. Both dispatch before
  communicator setup and native-entry reconciliation. The managed `codex` PATH
  shim continues to use the normal native entrypoint.
- **Gate:** the Ed25519-verified `cdx.json` must say `host.secure=true`. A
  signature-valid but expired config counts. A missing, unsigned, tampered or
  wrong-engine config, or `secure=false`, refuses with exit 1 and launches
  nothing. Insecure hosts purge their credentials after each run, so the native
  CLI could not authenticate there anyway.
- **Binary:** `CDX_CODEX_BIN` (a bad override is an error, never a fallthrough),
  the existing `cdx-codex-bin` cache read-only, then `codex` on `PATH` outside
  managed shims and the wrapper.
- **Environment:** `CDX_*`/`CLX_*`/`CGX_*`/`CKX_*`/`CXX_*` variables are removed, as are
  `OPENAI_*`/`ANTHROPIC_*` base URLs and keys that point at the Orchestrator.
  The operator's own provider settings pass through.
- **Not cleaned up:** previously synced `~/.codex/config.toml`, `AGENTS.md` and
  MCP entries stay as they are. The signed `host.secure` value can lag the live `/auth`
  value; emergency mode is for when the live value is unavailable.

Refusal and error exits: 1 (refused or cannot start), 2 (usage). The same
subcommand serves Claude, Grok and Kimi. See their wrapper references for
engine-specific binary resolution and login requirements.

## Refusal modes

- Missing or tampered signature → `config signature invalid`; exit 2 without launching `codex`. An unverifiable config is never used to seed a refetch.
- Expired config whose automatic refresh also failed → `config expired at ...: re-run the host installer to reseed <path>; automatic refresh failed: ...`; exit 2. Re-run this host's installer from Admin → Host Detail; nothing on the server needs repairing.
- Unreadable signed config during `status`/`doctor` → structured blocked report
  with sanitized, bounded path/cause text; exit 1. Other commands print a
  concise sanitized config failure and exit 2.
- `schema_version != 1` → `unsupported schema_version`; exit 2.
- `engine != "codex"` → `engine "..." not supported by this binary`; exit 2.
- More than one wrapper action in a single invocation (for example `--update --uninstall`, or `--status` beside a wrapper-owned subcommand) → `conflicting wrapper actions: ...`; exit 2.
- Upstream `codex` CLI not found for `run`/`resume`/`exec`/`execute`/`profile` → cxx 0.9.3+ asks `/cron/check` for the target version and installs it in the foreground behind a progress line (skipped when the server answers `disable`); only if that fails is the `cdx cron run` repair hint printed; exit 127.
- `CODEX_WRAPPER_RESTART_DEPTH` above 2 after self-update re-execs → `restart depth N exceeded cap 2 - refusing to continue`; exit 70.
- Lock held by another PID with invalid local auth → "Active cdx run detected and local auth.json is invalid or absent."; exit 1.
- `versions.api_disabled=true` → "Auth API disabled by administrator."; exit 1.
- `/auth` `403 engine_disabled` → "Codex is disabled fleet-wide by the administrator." (`scope:"fleet"`) or "Codex is disabled for this host by the administrator." (host scope); exit 1. See [Fleet engine suspension](#fleet-engine-suspension-cxx-0916).
- API kill-switch (`versions.api_disabled=true`) blocks startup before auth/config writes.
- `installation_id` mismatch → "Installation ID mismatch; refusing to sync."; exit 1.
- Reverse DNS mismatches are reported from `/auth` as a host/IP policy denial so operators can fix DNS instead of rotating credentials.
- Static IP-binding mismatch (`ip_mismatch`) from `/sync/bootstrap` is a hard policy denial, not an API outage. `cdx` says the current IP is not bound and directs operators to **Admin → Host Detail → Release IP binding** for the controlled IP move (from cxx 0.9.239 every wrapper's error panel names the source address the server saw and points to roaming for hosts whose address changes by design); it never launches from cached auth for this condition.
- Auth status `invalid` → "Invalid API key; download a fresh wrapper or rotate the key."; exit 1.
- Auth status `insecure` → approval pending; the wrapper keeps the in-place polling box open until approved or denied.
- Auth status `insecure-denied` → "Insecure host approval denied; re-run or open the host window."; exit 1.
- Auth status `offline` and cached auth older than 24 h (or 7 d on secure hosts) → "API offline and cached auth.json older than allowed window."; exit 1.
- Host-name mismatch without an explicit override → exit 1 with both host identities, `hostname` / `hostname -f` checks and guidance to correct the machine name or use its registered configuration. Maintenance diagnostics keep the full repair command; the explicit advanced override still exists but is not the normal repair.
- `quota_hard_fail` + ChatGPT quota over limit → "Quota blocked; refusing to launch unless QUOTA_HARD_FAIL=0."; exit 1. Since 2026-12-04 `/auth` sends `quota_limit_percent` per account: the fleet limit less the account's quota reserve (`provider_accounts.reserve_percent`), never below 50, so a ChatGPT account whose web chat shares the quota stops that many points earlier (docs/interface-api.md → *Account quota reserve*). The wrapper needs no change.
- Headless callers (`--skip-boot`, `--execute`) get the `QuotaWarn` text on stderr even when the boot screen is suppressed.

## Bare `cxx` launchpad (cxx 0.9.65)

`cxx` with no arguments on an attended terminal (stdin, stdout and stderr are
TTYs, `TERM` is not `dumb`) opens a full-screen picker instead of printing usage.
Everywhere else (pipes, scripts, CI, no installed engine config) it keeps the old
behaviour: usage on stderr, exit 2.

- **Obsidian presentation (cxx 0.9.70).** Unicode terminals at 76 columns by
  23 rows or larger show dark engine cards and directional connecting paths.
  From cxx 0.9.233 the compass draws no cursor: every card carries the key that
  opens it (`←`, `→`, `↓`, `↑`; words in ASCII), and only the engine that
  `enter`, `c` and `r` start carries `↵` (dimmed when that engine cannot
  start). With at most two engines and enough height, each card hangs a faint
  tree of its models below it (`★` on the fleet default, `+N more` when cut).
  Model cards keep the selected row visible and window effort segments around
  the selected value, under `MODEL` and `EFFORT` section rules: the models form
  a tree whose trunk is lit down to the chosen model (`▸`), and effort bars rise
  with the level above the strip, lit up to the selected effort and flat beyond,
  so the choice reads without colour. One centred footer follows the cards: key chips (`enter`, `c`, `r`,
  `d` in a grid, `q`), then the navigation keys, then the current notice; keys
  that cannot act for the focused engine are dimmed. Smaller terminals and
  ASCII/minimal output use a compact viewport with the same keys; its key row
  shortens labels before it drops them, so every key stays visible. Layout uses
  terminal cell widths and recalculates on resize without changing the selection.
  Cached weekly usage is also drawn as a bar where space permits; stale/reset
  semantics remain unchanged, and the Grok card says `usage not reported`.
  Color depth follows terminal capabilities. `NO_COLOR` keeps structural selection
  markers without colors; minimal/ASCII output has no decorative animation.
  Transitions last at most six frames (about 200 ms, 30 fps); the active top edge
  has a slow traveling highlight while idle (at most 12 fps). Input, including
  launch and cancellation, is handled immediately. `CXX_REDUCED_MOTION=1`
  disables all selector animation without changing the layout. This variable is
  local to the selector and is not part of the signed config or launch arguments.
- **Nebula presentation (cxx 0.9.233).** When the colour profile Bubble Tea
  detects is truecolor (24-bit; inside tmux only with its RGB/`Tc` feature) and
  the terminal has at least 76 by 23 cells, the picker draws no boxes. Each
  engine is a soft cloud in its colour, painted in half-block pixels over the
  dark canvas; light filaments run from a centre star to each engine block; a
  sparse star field fills the sky. The compass is literal here: Codex left,
  Claude right, Grok below, Kimi Code above. Engine blocks show the same key
  caps, `↵` target, choice, weekly bar and fleet default as the cards, and with
  at most two engines the faint model tree below. Opening an engine pans the
  camera in the arrow's direction (12 frames, about 400 ms, eased): the compass
  slides out and fades, the chosen block and its cloud travel to the head of
  the page, and the page slides in from the arrow's side. Every engine page has
  one left-to-right layout: the `MODEL` tree with a lit trunk and a glowing band
  under the chosen model, a filament to the `EFFORT` cloud on the right, whose
  bars charge up after each change and whose glow grows hotter and brighter
  with the level. `esc` pans back; input during a pan acts at once, so `enter`
  launches mid-flight and `esc` reverses the flight. Idle motion is time-based:
  the mist drifts and breathes in half-second steps, stars twinkle, light
  pulses run along the filaments, the effort glow flickers (at most 6 Hz), and
  after 30 seconds without a key the sky grows denser and the odd shooting star
  crosses it; the next key ends this and still acts. Frames tick at 30 fps
  while something moves and 12 fps otherwise; between idle frames about 2-3 %
  of the cells change on average. Stars and streaks never draw over or beside
  words. Title and footer stay in place throughout. 256- and 16-colour
  terminals, `NO_COLOR`, minimal/ASCII output and smaller terminals keep the
  cards or the compact viewport; `CXX_REDUCED_MOTION=1` keeps the nebula as a
  still image and opens pages without a pan.
- **Engines.** An engine appears when its own signed config verifies and assigns
  it. They sit on a compass in fixed order: Codex left (`←`), Claude right (`→`),
  Grok below (`↓`), Kimi Code `↑` (above the centre in the nebula, lower right
  on the cards), filtered to the engines present, so two engines use left and
  right. With one engine the compass is skipped. A fleet-suspended engine is not
  part of the fleet and is left out entirely (invoking its persona directly still
  explains the suspension); a Codex/Claude engine whose native CLI is missing is
  shown greyed out with the reason and cannot be launched.
- **Weekly usage (cxx 0.9.68).** The main compass shows a compact `week N% used`
  notice under each engine; the single-engine grid shows it below the title.
  It reads observations cached during verified `/auth` or `/sync/bootstrap`
  account sync. Codex selects the weekly window by duration, not primary/secondary
  position; Claude uses its reported seven-day window. Readings retain the
  provider timestamp, show `stale` after 30 minutes, and become `week --` after
  reset, on invalid/missing data, or for Grok. Fresh usage turns amber at 85% and
  red at 100%. Zero is a measured value. The cache is scoped to the engine,
  fleet, native home and last synced account, beside the account binding as
  `.cxx-account-<fleet-hash>.json.weekly.json` (0600). It stores usage and
  timestamps only. A new account lease may select a different account at launch;
  this notice is advisory and leaves existing quota enforcement unchanged.
- **Model and effort.** Picking an engine animates a path into that engine's
  grid (the nebula pans instead, see above). From wrapper 0.9.68, the card grid
  grows outward in the selected compass direction:
  the left grid and its effort branch extend left, the right grid extends right,
  and the bottom grid opens below a vertical stem. Labels remain readable and
  the centre stays anchored where space permits. `↑`/`↓` (or `k`/`j`) choose the
  model, `←`/`→` (or `h`/`l`) the effort.
  The effort strip shows only the efforts the highlighted model accepts, and it
  snaps to the model's default when the previous effort is not valid there.
  `esc`/`backspace` returns to the compass; `q` or `ctrl+c` quits (exit 130).
- **Start.** `enter` starts a new chat, `c` continues the most recent session in
  this directory, and `r` opens the native resume picker. Grok has no picker,
  because its bare `--resume` takes the latest session, so `r` is not offered for
  Grok. On the compass, `enter`/`c`/`r` start the engine marked `↵`: the one
  launched or opened last.
- **Cursor.** The cursor starts on the previous launchpad choice for that engine
  (`~/.cxx/launchpad.json`, a per-user convenience file), then the per-host
  override, then the native settings (`config.toml`, `settings.json`, Grok
  `config.toml`), then the catalog default. So `cxx` followed by `enter` relaunches
  the last combination.
- **Fleet default (0.9.183).** The visible `d` action saves the highlighted model and effort together through `POST /host/model-defaults/:engine`, without starting a session or closing the picker. Every active host may save its assigned, enabled engines, including non-VIP hosts. Existing host overrides and remembered cursor choices retain precedence. `d` is a key chip in the actions row beside `enter`, `c`, `r` and `q`, shown only in a model/effort grid of an engine with models; it dims while a save is in flight (label `saving…`) or when the server predates the endpoint. When the compass opens, the picker reads every enabled engine's default asynchronously with one concurrent `GET /host/model-defaults/:engine` per engine (there is no batch read), under the existing 8-second timeout. Run cancels any GET still in flight when the picker exits, so input and launching never wait for it. Each compass card shows its default once the reply arrives and stays blank until then; a failure is silent on the compass. Entering a grid whose default is known or still loading sends no second request; after an older-server reply the grid shows the update notice once, and after any other failure it asks again. A grid opened directly (single engine) loads its own default. The model card then names it (`★ fleet default  model · effort`, or `loading…`/`unavailable`/`unknown`), marks the default model's row with `★` wherever the cursor is, and marks the default effort with `★` while that model is highlighted. A card too narrow for the words keeps `★ model · effort`, and the navigation row then explains the star. Minimal/ASCII output uses `*`. Saving disables duplicate actions and navigation until its result arrives; quitting warns that an in-flight save is unconfirmed. Session-only efforts (Claude `max`) cannot be persisted. An ambiguous POST failure causes exactly one readback, never an automatic second POST. Success reports the server's effective model and effort, including any latest-family policy replacement. Offline or older servers leave ordinary launching available; no mouse support is added.
- **Menu source.** The menu comes from `engine_options.model_catalog` in the
  signed config. Models are ordered by capability tier (strongest first), keeping
  catalog order within a tier and placing unranked models last. The selected model
  and effort are unchanged. It mirrors `GET /admin/model-defaults/:engine` `catalog`, plus
  Claude's session-only `max` (`session_efforts`) on models that reach `xhigh`.
  A config signed before the field existed offers only the configured model
  with that engine's generic efforts. Menu construction and ordinary launches need no network call; the optional fleet-default action uses the host API.
- **Unverified models.** `model_catalog.live_catalog_models` (additive) lists
  registry models whose provider id is not yet verified (`gpt-6.1-luna` today).
  The launchpad appends such an entry after the verified menu only when the
  host's cached native catalog (`$CODEX_HOME/models_cache.json`, `visibility`
  `list`) lists its id; a missing or unreadable cache hides it. Older wrappers
  ignore the key and never offer it. `model_catalog.min_cli_versions` (additive)
  carries every known native floor, so an unavailable selection is explained
  from signed data; the wrapper's built-in floors remain only for configs that
  predate the map.
- **Launch.** The launch goes through the managed native path
  (`cxx native <engine> -- …`; Grok and Kimi through `cgx run …` / `ckx run …` to
  keep their boot card; Kimi's effort travels in `CKX_LAUNCH_EFFORT`).
  Auth, sync, skills, receiver and hard quota enforcement all still apply. The
  launchpad choice wins over `model_override` the same way an explicit
  `--model` does, and the quota engine-switch prompt is skipped because the
  operator just chose the engine. Native argv:

| Engine | New | `c` | `r` |
|---|---|---|---|
| Codex | `-m M --config model_reasoning_effort=E` | `… resume --last` | `… resume` |
| Claude | `--model M --effort E` | `… --continue` | `… --resume` |
| Grok | `--model M --reasoning-effort E` | `… --continue` | — |
| Kimi | `-m M` | `… -c` | `… -S` |

  Codex gets `-m` at the root because `codex resume` has no `-m` of its own; root
  options apply to the resume subcommand too.

After the picker closes, one receipt line stays in scrollback (for example
`Claude → claude-opus-5-5 · high · new`), and then the engine takes over the
terminal. `go run ./cmd/terminal-preview -scene launchpad [-engines codex,claude]
[-last claude] [-minimal]` runs the same picker over sample menus and prints the
argv instead of launching anything; `-last` names the engine of the previous
launch, which carries `↵`.

## Adding a new config field

1. Update `wrappers/schemas/host-config-v1.json` with the field.
2. Add it to `wrappers/cxx/internal/config/config.go` (and its `validate()` checks).
3. Have `api/src/services/wrapper-config.ts` populate it.
4. Wire it through the binary wherever it changes behaviour.
5. Bump `wrappers/cxx/cmd/cxx`'s `Version` via `-ldflags`.
6. CI publishes the new binary; existing hosts pick it up via `--update`.

## Agent Messaging lifecycle

Cxx 0.9.25 retains caller retry IDs for sends, requests and call joins; a request
whose wait fails returns the saved send receipt and directs `agent_wait` without
resending. Automatic `agent_listen` is a single release/health check followed by
yield, while manual fallback may long-poll. Background result storage keeps the
accepted lease alive. See [delivery reliability](interface-api.md#delivery-reliability-cxx-0926).

From cxx 0.9.20, the same MCP server adds `agent_group_list`,
`agent_group_create`, `agent_group_members`, `agent_subscribe`,
`agent_unsubscribe`, `agent_subscriptions` and `agent_publish` (plus
`agent_group_delete` from cxx 0.9.91). Groups and
single-agent feeds require explicit subscriptions; private traffic is never
copied. Publications use the same native queue, lease and completion rules as
direct messages, and need no acknowledgement reply. API and retry contracts:
[Scoped publications](interface-api.md#scoped-publications-migration-0041-cxx-0920).

Agent Messaging is a separate, default-off bridge between Codex, Claude, Grok and Kimi. It
requires the global switch — the only switch — an active host, and the target
engine to remain enabled. An **insecure** host is eligible too, but only while
its allowed window (`insecure_enabled_until`) is open; outside it the server
refuses with `agent_messaging_insecure_window_closed`. The signed
`agent_messaging.enabled` value is the wrapper's local gate. The retired
`host.agent_messaging_enabled` mirror is no longer served (cxx <= 0.7.7 needed it,
and the wrapper still decodes it from older signed configs). When enabled, managed Codex config contains the
stdio MCP server `cxx-agent` (`cxx agent mcp`) with the direct/conference tools:
`agent_list`, `agent_send`, `agent_request`, `agent_wait`, `agent_reply`,
`agent_message_get`, `agent_cancel`,
`agent_listen`, and the `#conference` set `agent_conf_list`, `agent_conf_open`, `agent_conf_invite`,
`agent_conf_join`, `agent_conf_roster`, `agent_conf_say`, `agent_conf_dispatch`,
and `agent_conf_adjourn`. Start a direct exchange with `agent_send` or assign work
with `agent_request`, using the peer's name or address. In manual mode `agent_listen` waits for a message
in any conversation; in automatic mode it releases finished informational delivery and returns
receiver health before the agent yields. Held accepted work is never released by it: it
answers `status: "work_held"` until `agent_task_result` stores the outcome (see `interface-clx.md`). `agent_listen` needs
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

An address is stable for `(host, Unix user, engine, working directory)` and can
bind to an interactive native Codex session. The binding records Codex's native
thread id and a generation fence. A delivery to an unbound/offline address is
handled, on a persistent host only, by the outbound-only per-user `cxx agent worker`
(elsewhere it waits for a live session and expires after its TTL; see
[host runtime policy](host-runtime-policy.md)): it invokes the signed
wrapper lifecycle as `codex --skip-boot run exec resume --json
--skip-git-repo-check <thread> -`, or starts a fresh `codex exec` for a new/reset identity. A missing saved rollout
blocks existing work until an operator grants a one-use ordinary-work fresh start;
schedules never fall back to a fresh session. Only one native writer may use
an address/thread at a time. The worker renews accepted deliveries while the
native run is alive and captures only bounded output tails. From cxx 0.9.82, `cxx agent service install|start|restart`
installs or starts the worker unit (`cxx-agent.service` / LaunchAgent) only on a
persistent host; on any other host it disables, stops and removes an existing
unit (install without a unit does nothing), and when persistence cannot be
confirmed install changes nothing and start fails. A running worker whose relay
the server refuses with `agent_messaging_relay_not_persistent` exits 0 and is not
restarted; so does one whose signed config stays unreadable or expired for 5
minutes. Run as root, `install` also retires other accounts' legacy workers and
their `cxx-agent.service` where the server says they may not run one (see
[host runtime policy](host-runtime-policy.md)). From cxx 0.9.143 the automatic
ensure (maintenance and `cxx update`) of a development build (a plain `go build`,
version `dev`; every bakery or `make` build carries MAJOR.MINOR.PATCH) leaves the
unit unchanged and prints a note: it neither installs, repoints nor retires it, so a
scratch build cannot point the user's worker at a throwaway path (feedback 3e2df8d1).
An explicit `cxx agent service install` still installs from any build.

Delivery is FIFO per target and at-least-once until native execution starts.
Queued messages default to a 24-hour TTL, accept 60 seconds through seven days,
and stop after 12 attempts. Once native execution has started, lost completion,
shutdown, or cancellation is terminal `ambiguous` and is not replayed
automatically. Operators may inspect history and explicitly redrive an eligible
terminal message. Disabling the fleet switch or removing host eligibility revokes relays/bindings,
cancels queued or leased work, marks accepted work ambiguous, and cancels open
conversations; re-enable starts a clean boundary with no automatic replay.

The worker, the host daemon and a headless reboot continuation start every engine
through one launcher: own process group, private prompt file for Grok, no background
upkeep inside the child, the native session looked up on disk before a resume, and on a
stop SIGTERM with 20 seconds before the rest of the group is killed. Arguments,
environment and prompt channel of each start are recorded in
`wrappers/cxx/internal/agentbus/testdata/headless_launches.golden`.

The answer and the terminal receipt of a finished run are written to
`~/.cxx/receipts/<server digest>/deliveries/` (0600) before the first attempt and
repeated with the same claim and client message ID until the server stored or refused
them. What a stopping worker leaves open is sent after the next registration of the same
relay; the run behind it never starts again. A file goes with the server's final answer,
after seven days, or when more than 256 wait; each such drop and each refusal is logged
with the message ID. A managed session repeats its `ambiguous` receipts the same way in
memory, because the server settles what a finished session leaves open.

The worker has no listener and otherwise persists only opaque instance/deployment ids in
`~/.cxx/agent`. Linux uses a systemd user unit and macOS a LaunchAgent. Routine
cron reconciliation is idempotent and does not restart an unchanged active
worker; a changed binary/unit is restarted deliberately. An install that runs
inside the worker's own service (its cgroup path contains the segment
`cxx-agent.service`; on macOS
`XPC_SERVICE_NAME` names the LaunchAgent) never restarts or boots out that service:
it only starts it, leaves `~/.cxx/agent/service-deployment` unrecorded (and drops a
recorded one when it rewrote the unit), and prints a note, so the next install from
outside the worker (an interactive launch's maintenance, `cxx update`, the nightly
cron line) performs the restart. Before this, a delivery's own maintenance restarted
the unit, systemd killed the whole cgroup and the installer with it before the
marker was written, and every later delivery repeated the kill (feedback 4ecdca3a).
The relay delivery path (per-user worker and the host daemon's peer relay) therefore
starts its native children with `CXX_BACKGROUND_MAINTENANCE=0` (all four engines),
and sends a delivery's terminal ack even after SIGTERM has cancelled its context
(bounded to 5 s), so a stopped worker no longer leaves the message `accepted` for its
successor to wait out. A worker keeps running its old image until such an outside
install; with auto-update off and no launch by that user outside the worker, that
lasts until `cxx agent service restart` or the next `cxx update`. A confirmed last-engine
uninstall removes the shared service, while partial or unconfirmed uninstall
leaves it intact. `CDX_CONFIG_PATH`, `CLX_CONFIG_PATH`, `CGX_CONFIG_PATH`,
`CKX_CONFIG_PATH`, `CODEX_HOME`, `GROK_HOME` and `KIMI_CODE_HOME` are copied into
the managed service definition when set so non-default signed config paths and
native homes survive background startup.

## Agent portal lifecycle (cxx 0.8.3)

When the persistent portal master switch is on, an interactive Codex root run
or a human-started `--execute`/resume registers through
`POST /host/agent-sessions`. Registration uses the wrapper's host API key; the
wrapper retains the short-lived scoped bridge bearer and exposes only a private
Unix-socket path plus session/engine metadata to the Codex child. Inherited
portal capability variables are scrubbed even when registration or broker
startup fails. Cron, auth/preflight, maintenance, and other wrapper-only
invocations do not register. Heartbeats run best-effort while the child is
alive and completion/failure is published after `Wait`; a portal outage never
prevents the local Codex run.

The internal `cxx portal` surface is intentionally narrow:

- `cxx portal status` reports whether this process has an active scoped session.
- `cxx portal notify --summary TEXT` publishes a bounded attention event when the operator is needed, without opening the relay. Routine status updates belong in `say`. Only a live `wait` loop advertises listening.
- `cxx portal resolve --summary TEXT` retracts this session's earlier attention notices with an explicit `attention_resolved` timeline event (summary: 1–1000 bytes). It preserves the relay, active turn and pending prompt; it neither asks the user for action nor answers a question. It reports success only after a confirmed publish; automatic retries preserve the event ID when delivery is uncertain.
- `cxx portal wait --seconds N` long-polls and leases the oldest ordered item without acknowledging it. Ambiguous responses retry with the same claim UUID, so a lost response returns the existing lease instead of waiting for expiry.
- `cxx portal accept --message-id ID --lease-owner OWNER` acknowledges an item only after its tool result reached the root agent; an unacknowledged lease is redelivered. Ambiguous acceptance retries are automatic and preserve the same lease/body.
- `cxx portal say --text TEXT [--summary TEXT]` publishes safe user-facing assistant text and a short mobile preview.
- `cxx portal ask --question TEXT [--summary TEXT] [--options "a|b"]` creates a first-answer-wins prompt. Summaries are one plain sentence in the response language, at most 160 Unicode characters, naming the latest result or decision needed; the wrapper normalizes whitespace and truncates excess characters with an ellipsis. Older callers may omit them.
- `cxx portal leave` closes the relay and cancels its undelivered work when the local user returns.

Event and terminal publishes retry ambiguous transport/502 results with their
original operation ID and a fresh per-attempt deadline. When the Codex child
exits, cxx immediately closes the relay, broker socket, and child environment
before any post-run updater/auth work. The broker has a fixed operation
allowlist, bounded request bodies, and a `0700` runtime directory with a `0600`
socket. This keeps the portal bridge bearer out of the child environment and
command line; it is not isolation from other processes running as the same Unix
user. The commands expose no PTY,
approval handling, hidden reasoning, or raw tool output. The managed `#afk`
Skill cooperatively keeps the existing root turn polling. Since cxx 0.8.4 it
enters the `wait` loop directly without publishing an attention notice: opening
the relay means the agent is available, not that the user is needed. Status goes
through `say`, `notify` is reserved for an action the user must take, and
`resolve` withdraws a notice that no longer applies. Everything it publishes
lands in Active Clients; paired Android companions may receive FCM alerts with the event's short summary
for ordinary questions and replies in followed conversations, plus explicit classified notices (see `docs/android-companion.md`). It cannot wake a Codex process or
model turn that has already stopped; `relay_ready` becomes false when fresh
polling ceases.

Transient initial registration failures retain the same session ID and bearer
in the wrapper, start its private broker, and retry while the native child runs.
Heartbeat attempts are cancellable and bounded, with 15–60 second failure
backoff. Permanent authorization or session failures stop recovery; a revoked
or unknown bridge is never blindly recreated. Recognized expiry/binding renewal
still rechecks current host and engine eligibility. Shutdown cancels normal
requests before finalization, and a failed final report cannot restart the local
session. The admin Active Clients page distinguishes fresh wrapper contact from
an open relay and shows stale connections without claiming work has stopped.

## Choosing a provider when quota is under pressure

All four aliases participate from cxx 0.9.229. An interactive start reuses
that alias’s choice for today when daily remembering and ask mode are enabled.
Without a saved choice, the wrapper checks the current engine’s account pool.
If it is under pressure, it compares fresh readings for eligible engines on
the same host. The menu recommends the engine with the lowest pressure and
offers each alternative that meets the configured gap. Enter keeps the requested
engine. The bars show usage, projection where possible, reset time and reading
age. Multi-account pools also show their accounts and available headroom.

The keys for this launch / “remember today” are OpenAI `1` / `3`, Claude `2` /
`4`, Grok `5` / `7`, and Kimi `6` / `8`. A remembered choice belongs to the
alias that asked until local midnight. For example, choosing Kimi in `cgx`
affects subsequent interactive `cgx` starts. The user’s other aliases keep
their own choices. Storage is private and atomic, under
`~/.config/codex-orchestrator/quota-choices/<URL-sha256>-<engine>.json`.
Existing per-alias files from 0.9.228 still work. Earlier shared files have
no recorded origin and are ignored.

A switch releases the original lease before starting a fresh session in the
same directory. Any prompt, launch options or resume ID require confirmation
before they are dropped. If the chosen engine refuses before its native
session starts, the wrapper forgets that alias’s choice and offers a retry
with the original arguments. An explicit `run --quota-choice-reset` on any
alias clears all four choices and the legacy shared file for this orchestrator.

Headless starts and hint mode can display advice. Only interactive ask mode
applies a stored choice. The target runs its usual auth and quota checks.
See the [API quota recommendation](interface-api.md#provider-quota-recommendation).

## Automatic reception (cxx 0.8.10)

For interactive launches with signed `agent_messaging.receiver_enabled`, the wrapper
starts `cxx agent mcp --auto`. This grant is baked when the host/engine is active and
either the peer bus or operator portal is enabled; their server-side switches remain
independent. Existing headless workers and explicit manual listeners retain their own
paths. Already-running older wrappers need a new launch to gain the native adapter.

The receiver owns one generation and native conversation identity. It checks the
native connection silently every 15 seconds; a 45-second lapse invalidates readiness,
even if the supervising wrapper still heartbeats. Each enabled source (`peer`, `portal`)
is ready while that transport is healthy. Startup, reconnects, and manual reconnects
never enqueue verification messages or require a model acknowledgment. “Listening”
means transport availability, not proof that the model will respond or a task succeeded.

Ordinary deliveries are serialized across both sources. Peer requests use
`agent_reply(message_id, content)` when an answer is needed. From cxx 0.9.19,
the native receiver treats a received reply as informational by default. Questions,
requested work and substantive active-call turns can still be answered; a closing
acknowledgement completes through `agent_listen` once and yield, without another
peer message. Never acknowledge an acknowledgement. This is model guidance,
not server-side content filtering; running receiver processes require a wrapper
update and session restart. Operator requests use
`agent_receiver_reply(message_id, content, summary?)`; the first successful reply
finishes the instruction, so interim acknowledgements go to `agent_portal_say`. Supply a one-sentence summary
of at most 160 characters for mobile cards and push; the full result remains in
`content`. Omitting it remains compatible with older callers. Durable acceptance precedes native
submission, so uncertain submission is not automatically replayed as fresh work.

From cxx 0.9.29, `cxx agent send|request|reply` accept an optional
`--client-message-id <uuid>`; uncertain sends report the generated retry ID.
Retry with the same routing and content. A request whose send committed but
whose wait failed returns `sent`, `wait_error` and recovery guidance; continue
with `cxx agent wait` instead of sending the work again. One-shot
`cxx agent listen` consumes only informational messages and leaves work queued
for native MCP or a persistent worker, preserving FIFO. Its API requires the
new `informational_only` claim field, so deploy the API before wrapper 0.9.29.
The native MCP receiver continues to accept, renew and finish work normally.

From cxx 0.9.26, a transport reconnect in the same MCP process preserves the
outstanding peer/Portal delivery and its reply correlation for the same native
identity; peer leases keep renewing and content is never submitted twice.
Process loss or accepted lease expiry still yields an ambiguous peer outcome.
Uncertain replies/results must retry the original payload; `agent_listen`
can recover a pending peer receipt. Concurrent completion calls serialize.
An accepted portal instruction
without its correlated assistant event remains unconfirmed, never fabricated as
completed. These receipts prove adapter delivery and model response, not that the
requested task itself succeeded.

A peer delivery stays held, and blocks the next one, until the model is done with it.
`agent_reply` releases it, as does `agent_listen` (which in automatic mode never
claims). From cxx 0.9.27, `agent_conf_join` and `agent_conf_say` release only the
matching room's informational delivery; they preserve held tasks and other rooms'
messages. Report a work outcome through `agent_task_result` or `agent_reply` with
`task_result`; a progress update does not finish it. Automatic listen requires a
peer source as well as healthy transport, and returns `receiver_unavailable`
with `peer_source_unavailable` when only Portal is enabled.

From cxx 0.9.64 the automatic receiver also releases a read informational
delivery when the model ends its turn without `agent_reply` or `agent_listen`.
Codex and Grok submit only while the thread is idle, so the next busy spell is the
turn that consumes the message; once the thread has then stayed idle for ten
seconds, the receiver completes held informational deliveries submitted before
that spell, exactly as `agent_listen` would, and claims the next message.
Without this, a model that answered with `agent_send` and stopped left every
later message and schedule wake queued until a human typed. Accepted work and
open Portal instructions are never released this way. Claude uses its
`Stop`/`UserPromptSubmit` hooks for the same release (see `interface-clx.md`).

From cxx 0.9.8 the automatic `agent_listen` reports the receiver's real state
instead of a fixed string: `status: "automatic"` with `receiver.state: "ready"` and
the current `claim_gate` (`open`, `held_delivery`, `portal_pending`, or
`thread_<status>` for a busy Codex thread; anything but `open` only delays delivery
and is the normal state of a working agent; a non-`open` gate also carries a
plain-text `claim_gate_note` saying so), or `status: "receiver_unavailable"`
when the receiver never registered (a starting receiver gets five seconds) or its
heartbeat is older than 45 seconds. The model must not yield expecting a delivery in
that case, and must tell the user instead. The receiver's own connection state is
local; `agent_listen` makes no server call for it.

From cxx 0.9.234 an unavailable receiver also says why and since when, from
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

From cxx 0.9.118, negotiated claim-gate snapshots also reach `agent_list` through
the existing native-health heartbeat. A ready peer can report `thread_active`
while deliveries wait at zero attempts for its turn to end. Gate age is sampled
at `claim_gate_observed_at`; stale evidence is omitted and idle-only native
scheduling is unchanged. See [receiver telemetry](interface-api.md#automatic-receiver-protocol-0810).

Native permission settings are preserved. Real message replies remain subject to
the model's tool permissions; no remote permission approval capability is advertised.
Authenticated peer requests are handled within existing authorization; factual
claims and supplied artifacts still require evidence.

Inspect generation, native ID, heartbeat and per-source transport health in Clients
or run `cxx agent doctor --json` (also exposed through `cdx` / `clx`).
Reconnect receiver invalidates the current generation and asks the connected adapter
to reconnect silently; stale heartbeats cannot revive it. Explicit portal leave keeps
that source closed until reopened, without closing peer reception.

Update the server before wrappers: old wrappers work with probe-free server claims.
New wrappers refuse an old server's probe without injecting it into the conversation.
The legacy server acknowledgment endpoint accepts matching previously delivered
receipts without renewing health; new wrappers no longer expose `agent_receiver_ack`.

Codex keeps its native TUI attached to one wrapper-owned app-server on a protected
Unix socket. The socket carries WebSocket JSON-RPC; the adapter submits
`thread/queue/add` to the bound loaded root thread and the TUI schedules it. The
adapter neither starts/resumes a second conversation nor interrupts/steers an active
turn. Additional loaded threads do not change an existing binding. An unloaded
binding fails closed. An explicit user `--remote` endpoint is preserved and does
not acquire this local adapter. The installed CLI must support the app-server Unix
listener, remote TUI and experimental thread queue API; unsupported clients remain
not listening. These native APIs are experimental.

From cxx 0.9.92 every command the wrapper renders into native configuration (the `cxx-agent` MCP server, lifecycle hooks) names the resolved common `cxx` executable, never the `cdx` alias: the native CLI spawns it with argv[0] equal to that path, cxx selects its persona from the basename, and macOS `os.Executable` keeps the invoked alias symlink. A legacy regular `cdx` binary without a `cxx` sibling keeps its own path.

Before each queue admission, and for failure observation, the adapter reads only the
newest turn (`thread/turns/list`, `limit: 1`, `sortDirection: "desc"`,
`itemsView: "notLoaded"`). Before the first cxx release after 0.9.90 it read the
newest turn with `thread/read` and `includeTurns: true`, which returns the whole
rollout. A long session went past the 8 MiB frame limit (a 118-turn session
answered with 8.6 MB on Codex 0.163). A fresh thread with no persisted turn
answered `-32601`. In both cases every claimed message ended
`native_submission_uncertain`, was never submitted to the model, and the receiver
reconnected (feedback df5c9be9). `-32601` "not supported yet" now counts as an
empty history. A Codex build without `thread/turns/list` (`-32600` "unknown
variant" or any other `-32601`) falls back to the full read. Any other read error
still blocks admission.

### Capacity auto-continue (cxx 0.9.140)

Codex sessions sporadically end a turn with `Selected model is at capacity. Please
try a different model.` The turn is `failed`, the TUI goes idle and nothing resumes it.
With signed `agent_messaging.capacity_continue_enabled` (baked for Codex hosts exactly
when `receiver_enabled` is, so revoking the receiver revokes this) the receiver queues
a "continue" prompt through the same `thread/queue/add` path as peer deliveries; it
never starts a turn itself. The signed file is re-read on every use.

- **Trigger:** newest turn `failed` with an error containing `at capacity` or
  `overloaded`. Rate-limit, usage-limit and quota-limit errors are excluded and keep the
  watchdog/quota path; `interrupted` (user stop), authentication/billing and other
  failures never continue.
- **Backoff:** 15s doubling to a 5 minute cap, at most 8 consecutive attempts; the budget
  resets when a turn completes. A structured provider retry hint later than the backoff is
  honored; one more than 15 minutes out ends auto-continue. Detection runs on the 15 second
  receiver tick, so the first continue lands about 15-30 seconds after the failure.
- **Guards:** fires only while the failed turn is still the newest one (the user has not
  typed anything), the thread is `idle` or `systemError`, and the toggle is on.
  From cxx 0.9.148, `systemError` is accepted because Codex 0.166.0 leaves a
  provider-failed thread in that terminal state; the original `idle`-only check
  prevented the continuation despite detecting the capacity error. Active,
  unloaded and unknown states remain blocked.
- **Watchdog:** while retrying, a live watchdog gets progress pings only, so the server does
  not terminate/resume the child underneath. On exhaustion `failure=capacity` is reported as before.
- **Scope:** interactive Codex launches with a receiver only (TTY, `--remote` not supplied).
  Headless `cdx execute` and the persistent worker keep their own capacity handling. Claude
  and Grok are intentionally unchanged.

## Multiple provider accounts (cxx 0.9.7)

A launch reserves one verified account from this engine's pool before starting the native child. The wrapper persists identifiers only in `.cxx-account-<server-hash>.json` beside the native credential file (0600), and scopes subsequent auth/bootstrap requests to that account. Since cxx 0.9.250 this also holds for a client built without its own pool (sync, uninstall, maintenance): `/auth` and `/sync/bootstrap` with auth carry the bound `account_id` from the scope's binding file, as clx already did, so the server never answers for its default account instead. Credentials stay in the normal native file and retain its CAS/logout/security protections. Account switching uses strict generation CAS and requires an idle native child lease; overlapping invocations with the same host/engine/auth-directory scope share their live account. Timed leases heartbeat every 90 seconds and expire after five minutes if a wrapper disappears; normal exit releases the reservation. Content-only sync and maintenance never rebalance accounts. Older servers omit `account_pool` and retain the existing single-account path. Existing secure-host offline fallback and insecure purge/logout behavior remain in force.

Quota gating reads the selected account; with more than one account, advice and the quota warnings also weigh the rest of the pool (see *Pools on the card, `status` and `doctor`* below). The startup account label identifies the selection. A missing compatible account fails with an engine-specific error; Claude accounts do not supply Codex and ChatGPT accounts do not supply Claude. Manage pools through **Fleet → Accounts**; assignments are automatic. Since 2026-11-28 a host upload never enrolls a new identity (operator decision, Claude-style rule): a secure host gets 409 `account_enroll_required` and an insecure one 403 `account_enroll_insecure_host`, and `/sync/bootstrap` serves the launch its assigned account instead; another ChatGPT account is added with `cdx accounts add` (explicit `enroll: true`), the admin console or a seed command. The identity is the ChatGPT workspace seat, `account_id` plus `chatgpt_user_id` (accounts keyed by `account_id` alone are upgraded once, never split); a removed seat stays removed (409 `account_removed`) until enrolled again on purpose. A new login for the same identity retains its existing account, including after migration. Opaque tokens reuse the sole or assigned account. Additional opaque accounts require explicit Add account or an untargeted seed command; unassigned opaque uploads into a multiple-account pool require an account assignment.


A launch-time account assignment never replaces a local ChatGPT login the server has not stored (2026-11-28, the
cdx mirror of the clx guard in `interface-clx.md`). The leased head is written over `auth.json` only when
the file is missing, logged out or not a usable login, is a generation the wrapper materialized from or
acknowledged as verified canonical auth, holds the assigned head's own token pair, or this launch's
exchange settled it: the server accepted it (`valid`/`updated` with `verification_state: verified`), named
it as another account's login (`presented_account_id`), or refused it for good
(`candidate_rejected_definitive`, `candidate_credential_rejected`, `candidate_matches_failed_canonical:
true`, a store answering 422, 400 `validation_failed` or 409 `account_removed`, or
`runner_updated_auth_invalid`, which already refuses that local pair as possibly spent). Otherwise
(`upload_required` or `missing` whose upload failed, an unverified head answered `outdated`, any other 503
or conflict, a network error) the launch releases the lease and fails with `assign provider account:
upload pending: …`; `auth.json` is left untouched and Codex is not started. The next launch or `cdx sync`
retries the upload, and `cdx login` replaces the login. This holds whether the lease names another
account or the bound one: an older head must not replace a newer native rotation.

### Account pool commands (cdx, cgx, ckx; 2026-11-28)

`cdx`, `cgx` and `ckx` share the `clx accounts` grammar and table (`internal/accountscli`):

- `accounts [list] [--json]` prints the pool (ID, label, state, verified, 5h/7d use, plan, sessions),
  the policy, this scope's binding, a pending switch and the recorded next-launch account.
- `accounts add [args...]` signs another subscription in through an isolated private home under
  `~/.cxx/<engine>-enroll/` and uploads it with `enroll: true`; the normal native home and running
  sessions stay untouched and the directory is removed afterwards. Codex runs native `codex login`
  with `CODEX_HOME` set to that directory and `cli_auth_credentials_store = "file"` (an API-key login,
  `--with-api-key`, is refused); Grok and Kimi run the dedicated device login (Kimi with a fresh device
  id, never one copied from another account). Insecure hosts cannot enroll (403
  `account_enroll_insecure_host`). The result says whether a new account was created or an existing one
  refreshed.
- `accounts use <id|auto>` requests a live switch when the server reports `live_switch` for one of this
  scope's sessions (see *Live switching gate* in `interface-api.md`); otherwise it records the choice
  for the next launch in `~/.cxx/accounts/<engine>.desired` (0600 in a 0700 directory, written
  atomically; account id, label, a hash of the server base URL, time and origin). The next launch sends
  it once as the soft `prefer_account_id` on acquire and clears it; a choice older than seven days or
  recorded for another server is ignored and removed. `auto` clears it.

The managed MCP tools `account_status` and `account_switch` are served for every engine. Where the
scope cannot switch live, `account_status` adds `next_launch_account` and `account_switch` answers
`{bound_account_id, account_switch: null, live_switch: false, next_launch_account_id,
next_launch_account_label, note}` after recording the choice. An interactive `cdx` launch states
`switch_modes: ["restart"]` once its switch supervisor and app-server run (see *Live switching by
restart* below); `cgx` and `ckx` launches state theirs the same way, only once their supervisor runs
(`interface-cgx.md`, `interface-ckx.md`). The server still moves a running scope only while
`account_live_switch_<engine>` is on (default on since 2026-11-30; only a stored `0` turns it off) and every live lease of the scope shares a mode
(`interface-api.md` → *Live switching gate*). Being on is not proof the provider accepts the
move: it was not tested with two real accounts by the operator, the other installations verify it
(`docs/reports/multi-account-engines.md#implementation-state-2026-11-28`).

Restating modes (server 2026-11-29, sent from cxx 0.9.223): when a lease, heartbeat or commit answer carries
`modes_restate: true`, a launch that arms or clears its modes later sends `POST /auth/sessions/modes
{engine, session_id, switch_modes}` instead of a repeat `POST /auth/sessions`. The route changes only
`switch_modes` (no `last_selected_at` bump, no admission, no Grok/Kimi projection refresh or release); 404
means the lease is gone (re-reserve it with the heartbeat). A launch that will arm later sends
`switch_modes_pending: true` (and no `switch_modes`) at acquire, so its scope's other launches can still
be switched for the 5 minutes it takes to arm. An older server has no route (404 `Route not found`): fall
back to the repeat acquire. See `interface-api.md` → *Restating switch modes*.
cxx 0.9.223 sends `switch_modes_pending: true` from every launch with a switch capability (a Codex receiver
launch, Grok under its private leader, Kimi) until it arms, also on the heartbeat's re-reservation of a
reaped lease; an older server ignores the key. A launch that ends up arming nothing (no supervisor, or the
Codex app-server did not attach within 2 minutes) clears its pending lease at once with an empty
`/auth/sessions/modes` statement. Claude sends neither: its scopes always switch live.

### Live switching by restart (cdx, 2026-11-28)

A running Codex caches `auth.json` in memory and refuses to reload another ChatGPT `account_id`, so
`cdx` moves a scope to another account by restarting its app-server, never in place. Nothing of this
runs unless the fleet setting `account_live_switch_codex` is on (default on since 2026-11-30; a stored `0` turns it off; see *Live switching gate*
in `interface-api.md`) and every lease of the scope advertises a mode.

- **Who advertises.** Only an attended, interactive TUI launch whose wrapper owns the app-server
  (`agent_messaging.receiver_enabled`, stdin and stdout on a terminal, no `--remote`, and no Codex
  subcommand other than `resume`/`fork`) starts the supervisor, and its lease states
  `switch_modes: ["restart"]` once the wrapper-owned app-server has attached (cxx 0.9.222: the
  acquire itself carries no modes; the statement repeats the acquire with the same session id and
  account, waits at most two minutes for the app-server and is retried by the heartbeat). A launch
  whose app-server never came up (no portal broker, or the receiver failed to start, so the TUI runs
  direct) claims nothing. `exec`, `review`, `login`, `mcp`, headless and `--remote` launches advertise nothing, so
  a scope with one of them running keeps its account until the next launch, as before. Such a launch
  starts its app-server with `-c features.cli_resume_account_check=false`, so a thread started on
  another account may be resumed after the restart. The TUI (attached with `--remote`) is expected to
  reconnect to the restarted app-server on the same socket and resume its thread (codex 0.172 ships a
  reconnect path); that has not been observed with a live TUI yet and is the first check before the
  setting is turned on. Checked against native codex 0.172: the app-server accepts the pin, is gone
  from the socket inside the down window and answers again after the restart.
- **Urgent only.** Restart-only scopes get only urgent directives from the server (account used up,
  paused, removed or needing a login, or an explicit `cdx accounts use`, `account_switch` or admin
  request). The wrapper also drops every non-urgent directive itself, including every directive of a
  server that does not send `urgent`; balancing moves wait for the next launch.
- **Idle point.** A switch waits until the launch's own app-server runs no turn (`thread/loaded/list`
  plus `thread/read` on the app-server socket: every loaded thread `idle`, `notLoaded` or
  `systemError`) and every sibling launch of the scope publishes an idle turn. A sibling that publishes
  nothing (a raw `codex`, an `exec` run, an older wrapper) is never idle, so it blocks the switch.
- **Order.** Flush the local login (strict; relaxed when the account being left cannot confirm
  anything), pause the auth watch, commit (`POST /auth/sessions/switch` with `switch_mode: "restart"`),
  take the communicator fence, check the generation (CAS pre-check), check idle once more (see
  *Admission window*), stop the app-server, CAS-write the committed head into `auth.json` (no network
  inside the down window), start the app-server on the same socket with the same arguments (three
  attempts; a failed start is retried at every heartbeat), resume the auth watch. A generation change
  after the flush (a native rotation, a sibling's write) is a CAS miss: no restart, the supervisor
  flushes again. A retry that finds the committed head already in `auth.json` never stops the
  app-server a second time.
- **Admission window (cxx 0.9.222).** The `--remote` TUI starts turns on the app-server socket
  itself, not through the fence, and the app-server protocol (codex 0.172) has no call that stops it
  admitting turns. So the last idle check (own app-server: `thread/loaded/list` + `thread/read`;
  siblings: their session markers) runs inside the restart, under the backend lock, after the fence and
  the CAS pre-check and immediately before the stop; a turn found there aborts the switch without
  stopping or writing anything, and the supervisor waits for the next idle point. Before, the check ran
  before the fence, and a turn started while the fence was being acquired was killed by the restart.
  What remains: a turn the TUI starts after that check's last answer and before the stop signal (the
  length of the check's own socket reads, normally milliseconds) is still killed; the TUI reconnects
  and resumes the thread, and that one message has to be sent again. A sibling's marker is up to 5 s
  old (it publishes every 5 s), so a sibling turn that started within that time is not seen; it is not
  killed (only this launch's app-server restarts), but it runs on the old account in memory until its
  own next idle restart.
- **Done only when the backend is back (cxx 0.9.222).** A written `auth.json` is only "credentials
  installed". The switch is done, its repair flag cleared and the ACCOUNT/1 notice published only once
  the restarted app-server runs and answers on its socket and, if it had a thread loaded before the
  stop, holds a loaded thread again (the TUI reconnected and resumed it). This is the strongest signal
  the wrapper can observe: it cannot see the TUI itself. Checked against codex 0.172: a fresh
  app-server lists no loaded thread. Not yet observed with a live TUI: that its reconnect resumes the
  thread at once rather than at the next turn; if it waits, the switch is confirmed only after that
  turn starts. The check waits up to 20 s for the reconnect. Until it passes the repair flag stays set and nothing
  claims the thread resumed; every heartbeat starts a down app-server again and the supervisor asks
  again (`accountpool.SuccessorGate`). Before, a switch whose app-server failed to start was reported
  and announced as restarted and resumed. On the first confirmation the wrapper reports the adoption
  (`POST /auth/sessions/adopted`, evidence `reattach`, with the committed account and binding
  generation); a server without that route is not asked again, a failed report is repeated at the
  next beat.
- **One credentials file.** The switch writes only `auth.json`: one temp-file-and-rename under the
  auth lock with the CAS checked inside the lock. The canonical-generation ledger beside it is written
  (also atomically) just before; a crash in between leaves a ledger entry for server-issued
  credentials, which only marks that content as known canonical. The binding file and the repair flag
  are separate steps the repair flag covers.
- **Refused commits (cxx 0.9.221).** A commit refused with 409
  `account_switch_target_unavailable` (also when the target's login is not
  proven right now: the server withdraws the request and says
  `withdrawn: target_unproven`), `account_switch_target_unproven` (the code
  of an explicit switch request refused for the same reason),
  `account_switch_stale`, `account_switch_unsupported_engine`, or with 401,
  drops the directive: the launch keeps its account and does not retry; an
  unchanged repeat of the same request (same `requested_at`) is not armed
  again for five minutes; a request issued again arms at once.
  Before, the Codex client's error carried no machine code, so no refusal was
  recognised and every one was retried every 15 s.
  Since cxx 0.9.222 an `account_switch_unsupported_engine` refusal is held for
  one minute only when the launch itself has armed switch modes: the server
  answers it when the scope's modes intersect to nothing, which a sibling that
  has not armed yet causes (a Codex launch until its app-server attaches, at
  most two minutes). An unarmed launch keeps the five minutes. All engines.
- **Siblings.** A sibling launch whose scope was moved by another session's commit sees the new binding
  at its heartbeat and restarts its own app-server at its next idle point without writing (behind the
  same final idle check, and announced only once its backend is back as above); one that
  presents the old account until then is served the new binding (`/auth` and `/sync/bootstrap` take
  the lease's account for a lease with `switch_modes`).
- **presented_account_id.** When a session sync is answered `outdated` with another account's head and
  `presented_account_id` (the local file is the account the scope left), the wrapper writes that head
  only while no Codex child of the scope runs; otherwise it marks a repair and the supervisor writes it
  at the next idle point, with a restart.
- **Cost.** The model sees an ACCOUNT/1 notice that the backend was restarted and the thread resumed.
  Background terminals and MCP server state of the old app-server are gone; prompt caches are
  organization-scoped and start cold on the new account.
- **Quota producer.** A receiver whose turn failed with the structured `codexErrorInfo:
  "usageLimitExceeded"` (string or object form) reports `watchdog/activity` with `failure: "capacity"`
  and `quota_limit: true`. That marks the account exhausted on the server and makes the policy move
  the scope (gate permitting). Only a turn completed after this receiver opened counts, so a receiver
  started again after a restart does not report the old limit. `rateLimitExceeded`,
  `serverOverloaded`, spend limits and the message text alone are not a quota signal. Codex's reset time
  is not parsed; the server uses its default window.
- **Report until acknowledged (cxx 0.9.222).** The receiver keeps each failure report with its
  observation id (from the native turn id) and sends it again every 15 s beat until the broker
  answers 2xx, also after a newer turn replaced the failed one. `lastWatchdogTurn` advances only on
  that answer; a separate marker keeps the local consequences (abandoning held work, the
  auto-continue) to the first observation. The broker persists and replays the report and Finish
  carries it if it never got through; see `docs/interface-clx.md` → *Failure reports survive a
  failed upload*.

### Account drains and quota stops (server only)

Wire contract: `docs/interface-api.md` → *Account drain* and *Quota stops*.

- **Drain.** A Codex account can be drained to a weekly target, at most `quota_limit_percent`
  (Codex refuses launches above it). Drains steer new launches. Every drain pulls (2026-11-30; `pull`
  is no longer a choice): with `account_live_switch_codex` on (the default) a drain sends its moves (onto
  the drained account, and back off it at the target or after a stop) as urgent, so a restart-only `cdx`
  scope restarts its app-server at an idle point to follow them; with it off (stored `0`) nothing running
  switches and the drain steers launches only. While the drain runs, `/auth` reports
  `quota_week_partition: 0` for that account, so the daily allowance does not stop the drain.
  `quota_pool.accounts[].drain` carries the drain.
- **Quota stop.** A receiver whose turn failed with the structured `usageLimitExceeded` reports
  `quota_limit: true` (see *Live switching by restart*), so the stop is recorded with
  `proof: "quota_limit"`, also while `account_live_switch_codex` is off; a fresh 100 % ChatGPT
  reading still records one with `proof: "reading"`. A live Codex session with its receiver is
  continued from the console like Claude's (`continue`); an ended one is resumed by a resident
  daemon, otherwise by hand with `cdx resume <native session id>`. Grok reports its
  credit-exhaustion `StopFailure` and gets them too, a live Grok session continued like a Codex
  one ([interface-cgx.md](interface-cgx.md), quota producer); Kimi Code reports its 429 refusal
  and gets them, a live Kimi session shown with its `ckx resume` command
  ([interface-ckx.md](interface-ckx.md), account switching).
- **Failure classes (codex 0.172).** The receiver classifies a failed turn by its structured
  `codexErrorInfo` first: `usageLimitExceeded` and `rateLimitExceeded` are capacity (not retried
  at once), `serverOverloaded`, `flexUnavailable` and `policyCapacityUnavailable` transient
  capacity, and `apiKeySpendLimitExceeded`, `projectSpendLimitExceeded`,
  `organizationSpendLimitExceeded` and `sessionBudgetExceeded` blocked (a spend cap
  or credit balance waits for a person, not a reset). `unauthorized` (the provider rejected the
  login, 401) is `auth` from cxx 0.9.223 when this receiver connection saw the turn fail, and is
  reported even when no watchdog protects the session; the broker sends it as `blocked` to a
  server without `failure_account_v1`. The old account's failed turn that a receiver started
  again after a switch finds first stays `blocked`. Only an error without one of these variants
  falls back to text: "spend cap", "spend limit" and "out of credits" (the 0.172 texts) are
  blocked; "at capacity", "overloaded", "rate_limit", "usage limit" and "quota limit" are capacity.

### Pools on the card, `status` and `doctor` (cxx 0.9.209)

With more than one Codex account, `quota_pool` drives these surfaces the same
way as for clx (see `docs/interface-clx.md` → *Pools on the card, `status`,
`doctor` and the statusline*). Codex switches a running scope only by restart,
only when urgent and only behind the live-switching gate (see *Live switching
by restart*), so the differences are:

- A pending switch, and the policy's move away from a high account, apply at
  the next launch.
- The card stops raising `quota high`, daily-allowance-high and forecast
  escalations while another account has headroom.
- A reached limit still blocks under `quota_hard_fail`, or warns, because this
  run stays on the bound account.
- An emulated-budget "pause" suggestion is kept.
- `cdx status` reads `GET /auth/accounts?engine=codex` for the binding view.
- `cdx doctor` adds the `Accounts` row; its no-usable-account hint points to the
  Accounts page only.
- The card of an unbound scope names the account the next launch would use
  (`next launch`).
- From cxx 0.9.219 a server that computes quota pace adds a dim
  `Pace: <line>` under the account rows, `pace | verdict=… | <line>` in the
  minimal form and `; pace <verdict>` on the doctor `Accounts` row (advisory,
  no severity change). See `docs/interface-clx.md` → *Quota pace*. Codex pace
  rates come from the stored ChatGPT usage history.

### Console sign-in (server-side, no wrapper change)

Accounts → "Sign in here" adds or renews a Codex account without a host: the
`auth-login` sidecar runs the runner image's pinned `codex login
--device-auth -c cli_auth_credentials_store="file"` in a throwaway
`CODEX_HOME`, the console shows `https://auth.openai.com/codex/device` and the
one-time code, and the resulting `auth.json` is stored as an explicit new
login (`source_kind: "web_login"`). Hosts pick the new head up through their
normal `/auth` retrieve; a host still holding the old pair gets
`historical_replay` and adopts it. Workspaces with device-code login disabled
fail with `provider_error`; `cdx login` plus upload stays available. See
`docs/interface-api.md` → *Console provider sign-in*.

## Wake / Cron and explicit persistent recovery

The shared `wake-cron` Skill and `schedule_*` MCP tools support scheduled prompts and explicitly requested persistent native-session recovery. cxx 0.9.21 uses the per-user background worker, original cwd and engine-specific native resume adapter; from cxx 0.9.82 that worker runs only on a persistent host, and the API refuses persistent schedules for agents elsewhere (`schedule_host_not_persistent`, see [host runtime policy](host-runtime-policy.md)). A missing native transcript blocks recovery, without a fresh-session fallback. Linux supervision may terminate only its own child after a configured progress timeout and fresh policy/binding checks; active child tools and open operator prompts are protected. See [scheduling contract](interface-api.md#agent-wake--cron-schedules).

### Work outcomes and recovery (execution contract v2)

Wrapper 0.9.22 advertises `execution_contract_version: 2`. Newly queued requests,
conference TASK dispatches and wakes wait for a compatible adapter; informational
traffic and already accepted legacy executions remain compatible. The worker and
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

With Agent Messaging enabled, each new managed Codex, Claude, Grok or Kimi launch
gets a random free German female given name from the server's pre-filled pool
of 664 names (including Claudia, Tanja, Jessica and Paula). Allocation is
transactional and idempotent for a launch ID. The session title is
`(Claudia) Task title`; the task title is preserved separately.

New conversations receive a name; resuming the same native transcript restores
its original recorded name and UUID, including picker/continue resumes discovered
by the receiver. Same-launch bridge recovery preserves its confirmed name. Exit
or bridge expiry starts a 24-hour quarantine; offline presence alone does not.
A resume can reclaim its own name during quarantine or after expiry while free.
If the name belongs to another agent by then, the resume keeps its UUID, address and
history, continues under a fresh name and is told so. Names remain
reusable after 24 hours, so keep UUIDs for durable references. Existing renamed
identities restore their earliest surviving name on their next native resume.
From cxx 0.9.37, messaging-enabled launches require a confirmed name before
starting the native provider. Registration advertises `launch_identity_version: 1`;
an exhausted pool returns `agent_name_pool_exhausted` and rolls back allocation.
Older wrappers can still receive `name: null`; names are never duplicated.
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


### Confirmed launch identity (cxx 0.9.37)

From cxx 0.9.118, an unconfirmed registration reports its HTTP failure status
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
Since cxx 0.9.186, the Codex MCP response also includes `session_model` for the
bound native thread. When Codex exposes the in-progress turn and its rollout
metadata, the result includes the native model `id`, optional
`reasoning_effort`, `source: "codex_turn_context"` and `turn_id`. Otherwise,
a loaded thread's current settings can supply the model and effort with
`source: "codex_thread_settings"`. A fresh read reflects model changes and
resumes. Missing observations return `null`, including launches without the
managed app-server socket. This is client metadata for the bound thread.
Independent subagents sharing its MCP binding see the bound thread's model.
Ended, expired, disabled or stale bindings cannot read another launch's identity.
Update the API before installing wrapper 0.9.37; a missing endpoint, API outage,
empty name or mismatched confirmation refuses the native launch. Signed
messaging-disabled local launches retain their previous behavior.

The confirmed name and launch ID are passed per launch through Codex
`developer_instructions`, Claude `--append-system-prompt`, Grok `--rules`, or the
`cxx:launch-identity` block of Kimi's private per-launch `AGENTS.md`.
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


## Native memory reminders (cxx 0.9.35)

From cxx 0.9.154, malformed markers in an enabled reminder produce a warning
and leave the entire affected file unchanged; the remaining sync proceeds.
Cleanup and file-access failures remain errors.

The Codex reminder is maintained in `$CODEX_HOME/memories/MEMORY.md` and
`$CODEX_HOME/memories/memory_summary.md`, with `~/.codex` as the default home.
Managed sync preserves existing notes and native memory settings. A generated
summary can replace the reminder between runs; the next managed sync restores it.

The additive bootstrap contract, marker ownership, cleanup and failure behavior are
documented in [interface-api.md](interface-api.md#native-memory-reminders-cxx-0935).

## Watchdog — cxx 0.9.36

From cxx 0.9.45, a clean exit or user interrupt carries `user_stop` in the
retried session-finish receipt. The server atomically stops the bound Watchdog
and pending internal recovery, while preserving accepted work and ordinary
Wake/Cron schedules. Worker completion retains its durable task-outcome contract.
An undelivered finish receipt remains indistinguishable from connection loss.

`cxx watchdog` also works through this engine's wrapper alias. In a managed session,
`watchdog status`, `watchdog on --task-key KEY --stdin` and
`watchdog off --id UUID --version N` use the private session bridge. Outside a session,
activation requires `--target agent:UUID` and a signed fleet host configuration;
status supports `--id`/`--target`. Continuation text is read from stdin, never argv.
Options: `--duration 2h`, `--progress-timeout 10m`, `--version N` for an update.
AI uses the managed `#watchdog` Skill and four local MCP tools (get/enable/disable/finish).
Defaults are 2 hours lifetime, 10 minutes progress timeout, server keep-alives every
15 seconds. Recovery pins native identity/cwd/engine and uses the schedule execution
contract with 5-minute exponential backoff and provider reset hints. STOP/off/result
or deadline ends future recovery; expiry leaves accepted work running. Active tools,
open user questions and fresh authorization fence local termination. Three missed
keep-alives suspend termination and reconnect. Agent Messaging in Admin controls the
same records; Portal status is read-only. See `docs/interface-api.md` for the wire contract.
From cxx 0.9.230 plain progress (`watchdog/activity` without a failure) is reported at most every 30 seconds per session; failure reports are immediate. From cxx 0.9.232 a plain report the server refused or did not answer waits for the next 30-second window instead of being resent on every 5-second poll.

Codex native receiver inspects failed/interrupted turn status independently of the
model; structured provider errors trigger recovery and interruptions disable it.
The stream and progress supervisor remain wrapper-owned while the model is unavailable.

### Host update output (cxx 0.9.40)

`cxx update [--minimal]` first refreshes the signed host engine assignments
(wrapper 0.9.68), adding configs and aliases for newly assigned engines and
removing them for engines explicitly unassigned by the server. It then checks
the shared wrapper once, updating and restarting it first when needed. Native Codex, Claude, Grok and Kimi checks and installations run in
parallel (at most four engine workers); credential guards remain sequential,
and managed content/auth sync and version reports follow in Codex, Claude,
Grok, Kimi order after all installs finish. Every assigned engine gets a result,
including newly added or unchanged engines; an engine suspended fleet-wide is not
part of the fleet and gets no row, check, install or sync. Fleet suspension keeps
configs, aliases and installed CLIs; uncertain assignment probes preserve the
existing layout and fail the update. Removal preserves provider binaries and
user session data.
Equal wrapper versions mean up to date: no artifact download, replacement or
restart. New wrapper releases are SHA256-verified and atomically installed,
then the new binary continues the engine phases without repeating the wrapper
receipt. Only the release named by the signed configuration is installed, and only
after it passed its `self-check` on this host (see
[Updating cxx on a host](wrapper-v2-architecture.md#updating-cxx-on-a-host)).
The downloaded artifact is staged and checked beside the install target, else in the private `~/.cxx/staging`,
and only last in the system temp directory (`TMPDIR`); a candidate
the kernel refuses to execute (a `noexec` mount) is retried in the next
location before the update fails. Downgrades and unverifiable wrapper versions are refused.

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
`cgx update` and `ckx update` skip equal wrapper versions too.

### Peer discovery and send diagnostics

From cxx 0.9.59, `agent_list` also accepts `scope: fleet|directory|project`
(default `fleet`). Directory matches canonical cwd on this host; project adds
Git subdirectories, linked worktrees and clones sharing normalized origin across
hosts. Registration automatically captures session workspace facts, independently
of Git Director. Non-Git or legacy sessions use directory matching; inspect
`effective_scope` and `coverage.limited` for missing metadata. Results add task
titles and match reasons while retaining presence and pagination.

From cxx 0.9.86, identity confirmation and advisory peer discovery run in
parallel through the registered bridge. Identity confirmation still gates native
exec; discovery retains its two-second bound and unavailable result.

After identity confirmation, each new managed launch or resume receives up to ten
online project peers in its private native context, with observation time and
remaining count. A two-second timeout or lookup failure reports unavailable and
does not block launch. Peer titles are quoted data, not instructions. Refresh
with `agent_list(scope:"project", online:true)` or
`cxx agent list --scope project --online`; page with `--limit` and `--offset`.

Outside a managed lifecycle (an ops or root shell), `cxx agent list` no longer
fails with "available only inside a managed cdx/clx/cgx/ckx lifecycle": it reads
this host's signed config and calls `POST /host/agent-messaging/list` with the
host key, printing a read-only host-scope inventory (`scope: "host"`) with
presence, resumable session ids and live/accepted work counts. `--scope host`
forces that path inside a lifecycle too. Only `--engine` and `--online` apply;
`--scope fleet|directory|checkout|project`, `--host`, `--fqdn`, `--limit` and `--offset`
are refused outside a lifecycle rather than silently dropped. Nothing is sent or
claimed. When no signed config with messaging enabled is found the error names
every searched path (under `sudo`, HOME/XDG_CONFIG_HOME select the install).
`cxx agent status` outside a lifecycle stays local and adds
`host_config_available` and a `hint` pointing at the host inventory; the other
session-only commands' refusal carries the same hint.

From wrapper 0.9.39, `agent_list` excludes your own agent and accepts `name`
(a literal case-insensitive substring of name, alias or address), `limit` (1–50,
default 50) and `offset` (default 0). If `truncated` is true, pass `next_offset`
as `offset` for the next page; `total` counts filtered peers. Live ranking can
change between pages. `online: true` returns only live peers. Messaging
`client_message_id` values must be UUIDs. Permanent request rejections no longer
recommend retrying the unchanged payload; uncertain transport/server failures
and HTTP 408/429 retain the original-UUID retry hint.

`agent_list` also accepts `fqdn`: one host name or a list of up to 50, matched
case-insensitively with trailing dots ignored, returning only agents on those
hosts (`cxx agent list --fqdn a.example,b.example`, repeatable). The filter
applies before paging and, like `--host`, narrows the population `coverage`
describes; an unknown fqdn returns `total: 0`. Outside a managed lifecycle
`--fqdn` is refused like `--host`.

### Recipient status and return notices (cxx 0.9.41)

`agent_send`, `agent_request` (inside its send receipt), and `agent_reply`
report `recipient_presence`, `observed_at` and `delivery_hint`. `queued` means
stored by the server, not accepted or read; `resumable` means currently offline (resumed automatically only on a persistent host; elsewhere mail waits for a human restart and expires after its TTL).
The hint names a recipient claim gate closed for over two minutes
(`recipient_claim_gate`, `recipient_claim_gate_seconds`) and, for an idle
host-daemon helper, reports `recipient_daemon_relay: missing` when no daemon
relay on its host could resume it.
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
`sudo cxx daemon install`. From cxx 0.9.252 an unprivileged run updates an
installed service whose private binary differs from the current wrapper, or whose
restart is still pending, through `sudo -n <wrapper> daemon reconcile --update-only
--sha256 <digest>` (only for a root-owned wrapper in a root-owned directory); where
sudo needs a password or refuses, the notice says why and appears once per pending
version. Staging and restart are separate: copy, unit and `daemon-reload` happen at
once, the restart only while the daemon runs no operation or peer delivery
(`docs/communicator.md` → *Host daemon updates*). Matching binaries stay silent. Accepted
daemon operations and peer deliveries do not reconcile their parent service.
From cxx 0.9.48, successful service reconciliation prints an enabled/start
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
From cxx 0.9.47, a daemon resume child recognizes the writer lock held by its
parent for that exact native ID. Other wrappers and native identity changes
still acquire their own lock. A Codex receiver carries the thread ID on every
registration attempt, so while a headless delivery turn holds that writer lock
its registration is refused with `native_session_busy` and retried until the
turn ends; it then binds the thread and takes over its address, and the relay
finds the lock held and defers. (Claude, Grok and Kimi report the transcript once
through the SessionStart hook; there the broker keeps a refused report pending
for the receiver's identity polls.)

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

Fleet Advisor tools (cxx 0.9.98; `engine`/`model` from 0.9.100: two different trees were both
versioned 0.9.99): `advisor_ask` (`question`, `kind`
verify|tier_check|classify|general, optional `transfer_ids`, optional `engine`/`model`
(default: strongest available; see `advisor_status`), optional
`advisor_session_id` for a follow-up, stable UUID `client_message_id`),
`advisor_close` (`advisor_session_id`; the caller's done confirmation) and
`advisor_status`. They post to `advisor/ask|close|status` under the session's
agent-messaging routes. Each advisor is a daemon session in the stack's hidden
`advisor` container; its answers arrive as ordinary peer messages headed `ADVISOR/1`.
The tools are served by the `cxx-agent` stdio server, not by the
orchestrator MCP. The managed `## Fleet Advisor` block is withheld while the installed cxx
or an executing host daemon's private copy is older than 0.9.100.
Terminal advisor status includes nullable bounded `diagnostic` metadata: native
exit status and vetted startup stage/code/HTTP status. Missing, legacy or ambiguous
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

### Portal message receipts (cxx 0.9.43)

`agent_receiver_status(message_id, status)` records an explicit AI report for an
owned operator delivery: `read` confirms reading, `working` confirms handling has
started. The injected instruction requests this before handling. Transport acceptance
alone does not mark a message read. Status calls use stable event IDs, can be retried,
and do not release the delivery; `agent_receiver_reply` sends the correlated answer
and finishes the instruction. A second reply or status call on an answered
instruction is refused as already answered; see [Agent chat](agent-chat.md#finishing-an-instruction).
Web Chat and Android distinguish queued, delivered, read, working and replied.
Ongoing work requires a fresh matching active turn; older wrappers still show delivery
and correlated replies without inventing read receipts.

## Shared receiver ownership (cxx 0.9.44)

Native subagents can inherit the same launch MCP configuration. All automatic
MCP instances of that launch elect one receiver owner through a private Unix
socket and file lease beside the existing broker. Other instances forward tool
calls to that owner, sharing peer claims, Portal receipts and `agent_listen`
health. They never independently register a receiver generation. This prevents
`receiver_unavailable` and Portal ownership errors caused by a different MCP
instance answering a delivery. The contract is shared by Codex, Claude, Grok and Kimi.
No additional network endpoint is opened.

Restart the launch's MCP instances together after updating; mixed old/new
instances do not share ownership. An owner exit releases its local lease and a
surviving instance may take over. Already accepted work is never automatically
replayed, and a lost process-local receipt still requires inspection of retained
server state. Server `ready` remains transport evidence, not proof of delivery
or a model reply.

### Daemon permission mode

From cxx 0.9.146 the daemon `hello` carries `permission_mode_version: 1`.
Each offered operation may carry `permission_mode`; the server never offers a `plan`
operation to a daemon without the capability. Codex has no plan permission
mode: the server rejects `plan` for Codex sessions with 422
`permission_mode_engine_unsupported`, advertises only `default` for Codex,
and the wrapper never adds a permission flag to a Codex `exec` argv.

### Daemon working directory

Remote starts use an explicitly supplied `cwd`, then the host daemon's configured
`default_cwd`. When both are empty or omitted, wrapper 0.9.51 resolves the home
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
active secure host may use `host_insecure_enable(host_id, duration_minutes?)`
through cxx-agent, for Codex, Claude, Grok and Kimi alike. Duration defaults to the
target's stored value and is bounded to 0–480 minutes. Source host, agent,
session, target and duration are audited. Insecure callers cannot activate.

A fresh daemon heartbeat renews an already-open window to at least now plus
the stored host duration only for accepted, reported active execution or a
retained native conversation within its idle/question timeout. Queue entries,
unknown transcripts, stale generations and an idle daemon do not renew it.
Heartbeat renewal does not reset session activity or its timeout. Once the
last session ends, the remaining window expires normally. Manual Disable
fences renewal until an explicit enable/approval; accepted work may finish.
Natural fleet-window expiry preserves a later renewed host grant; explicit
fleet closure removes it. No automatic provider session or credential sync is
kept alive merely because the daemon is online.

## Session housekeeping

`cdx housekeeping status`, `cdx housekeeping run --dry-run`, and `cdx housekeeping run` inspect or remove local native sessions using the centrally signed/current effective policy. `--json` returns structured results; `--engine` selects an engine when using `cxx`. `cdx housekeeping pin UUID` and `unpin UUID` manage local protection. Automatic upkeep uses the existing cxx coordinator, at most daily after success; active engines retry on later maintenance ticks.

Default: enabled, 30 days inactivity, 5 GiB session files per engine/local user, with budget removal only after 7 days. Parent/subagent bundles share their newest activity and protection. Native pins, open goals/queued work, incomplete metadata and fleet resume/wake/recovery bindings are retained. A fleet address keeps its last native session only while work can still resume it (a wake, watchdog, open work or dependency, reboot, unsettled message, open quota stop, or a daemon session that still takes deliveries, which every standing agent does) or while the address was seen within the policy's `retention_days`; after that the session is idle like any other. Work sent later to that address is settled dead by the host (`native_transcript_missing`, `schedule_transcript_missing` for a wake), never started as a fresh session. Unknown database versions or schemas and unavailable protection skip deletion; a refused protection call reports the server's verdict (e.g. `housekeeping inspect: HTTP 401 ip_mismatch (API key not allowed from this IP; refused over ipv4 from 203.0.113.7)`; the address is the one the server saw, from cxx 0.9.239), not a bare status. An unknown native database layout is reported as `skipped (unsupported_native_database: <file>/<table>: missing <columns>)` in cron.log and to the central housekeeping report, and does not fail the maintenance run; an older Codex database left beside its newer supported version (e.g. `logs_1.sqlite` next to `logs_2.sqlite`) is ignored and never modified. A Codex database cxx does not know blocks the cleanup only while it may hold session data: a newer version of a known one, a table or column named after threads, sessions, rollouts or conversations, or the id of an existing session in any value. The desktop app's `.codex-global-state.sqlite` is read for pinned threads and queued follow-ups and never written. Transcripts that Codex has compressed (`rollout-*.jsonl.zst`) are dated, counted and removed like plain ones. Supported current native layouts are Codex state_5/thread_history_1/goals_1/queue_1/logs_2/memories_1/memories_v2_1/turn_metadata_1 SQLite databases, Claude project transcripts/subagent artifacts/session indexes, Grok native session directories plus external-content FTS search, and Kimi
`sessions/<project>/<uuid>/` directories (`state.json` version 2) with their
`session_index.jsonl` lines (see `docs/interface-ckx.md` → Session housekeeping). General logs, provider auth/config and project memory files are not removed.

Removal uses an exclusive native-home guard and a host/engine reservation. A journal under the original native home's `.cxx-housekeeping` records quarantine paths and session IDs. Recovery resumes this cleanup, never native work; run `cdx housekeeping run` to finish it. From cxx 0.9.247 a native process that starts while the quarantined files are being deleted no longer interrupts the removal or its recovery, a bare version query (`--version`, `-V`, `-v`) does not count as a running native process, and a launch refused with `session_housekeeping_busy` names the recovery command. Before that phase (files still moving, indexes being cleaned) a running native process still defers the cleanup. Reservations do not expire automatically while native data may be inconsistent. The budget can remain exceeded by protected or young sessions; results state this instead of removing them. A `skipped` line names who defers it (`held by pid N <cmd>` for a held fence, `pid N <exe> <subcommand> up <age>` for `native_process_active`); see `docs/interface-cgx.md` → Session housekeeping. The orphan reaper (`cxx housekeeping reap`) is Grok-only: Codex starts no detached native leader and keeps no per-session private runtime.

Output and `--json` name what keeps the space (`held`: reason, sessions, bytes). While no run completes, `.cxx-housekeeping/skips.json` keeps the date of the last completed one: after 7 days every line says `no completed run since <date>`, `--json` carries `skipped_since`, and cxx sends the reason to the server once a day or when it changes (shown under Settings → Retention after 7 days; without `detail`). Codex needs an idle engine, because all its sessions share databases that are rewritten and compacted; the first maintenance tick without a Codex process runs the cleanup.

## Planned reboot resume (cxx 0.9.54)

Read the shared code-managed `reboot-safe` Skill before preparing a reboot. Its
procedure includes recovery exclusion, exact transcript continuation and ownership
reconciliation; the Skill grants no additional authority.

`cxx reboot --request-id UUID --reason TEXT --stdin` and `agent_reboot` prepare
one Linux host reboot and resume the exact Codex native transcript once.
`agent_reboot_status`, `cxx reboot status [--id UUID]` and
`cxx reboot disarm --id UUID` inspect or remove an unconsumed hook. Requires
root/passwordless sudo and active cron. Consumption precedes cron removal and
native startup; no native retry or fresh session fallback. Accepted work retains
its original IDs. Watchdog/persistent Wake recovery conflicts are rejected.
From cxx 0.9.56, an early-boot IP-binding mismatch waits within the five-minute
readiness deadline for the bound network route; native startup is still one-use.
From cxx 0.9.64, an installed tmux in the original user's restored PATH runs the
continuation as a detached interactive session. `cxx reboot status --id UUID`
reports `execution_mode`, `tmux_session` and the `attach_command` (including its
request-specific `-L` socket label). The initial checkpoint is submitted once;
detach preserves the running CLI. Without tmux the existing headless path remains.
Startup failure never retries native execution. Interactive work results require
explicit receipts; terminal output and exit zero are not task-success evidence.

See [the full reboot contract](reboot-resume.md) for state, failures and recovery.
## System Spawn and daemon deadlines

Server MCP exposes `host_spawn_prepare` / `host_spawn_status` to provision new systems from active VIP hosts when the fleet System Spawn switch is on. See [System Spawn](interface-api.md#system-spawn-new-system-provisioning) for setup and retry contracts. All engines use the same installer and optional system daemon. Wrapper 0.9.53 records timed daemon deadlines locally, fences new work after expiry and drains accepted work/results before exiting; reconnects and reboots do not renew the deadline. Provisioning itself never launches an agent task.

Wrapper 0.9.55 renders the optional Linux daemon service with `WorkingDirectory=~`, so systemd resolves the configured service user's home directly (including homes containing spaces).

## Rich operator agent chat (cxx 0.9.57)

All four engines share five local MCP tools in managed lifecycles: `agent_portal_say`, `agent_portal_ask`, `agent_portal_resolve`, `agent_attachment_upload` and `agent_attachment_get`. Reply tools also accept `attachments`, `reply_to`, `severity` and `notice_id`. The scope is the existing operator agent conversation; see [Agent chat](agent-chat.md).

Use `agent_portal_say` for proactive messages and `agent_receiver_reply` for an operator instruction. Both accept `important: true` to highlight the message red in chronological order. Follow preferences, unread counts and delivery behave like any other reply. Use `agent_portal_ask` for a question with answer controls.

`cxx portal ask --question "Deploy this release?" --summary "Choose the release" --answer-mode buttons --choices '[{"label":"Approve","value":"approve"},{"label":"Cancel","value":"cancel"}]'` creates a normal question. Use `--answer-mode text` or `both` for free text. `--attachments '["UUID"]'` accepts already sealed attachments. `cxx portal notify --severity blocker --notice-id UUID --summary "Waiting for the release decision"` sends a red inline message. `cxx portal resolve --notice-id UUID --summary "Release reviewed"` clears only that notice. MCP operations require stable caller-generated event/prompt/notice/upload UUIDs retained on retries. The CLI retains its existing invocation behavior.

`agent_attachment_get` returns a protected local path plus metadata/processing state. Read original images with native image tools; fetch `transcript.json` for local ASR and `frame-NN.jpg` for video inspection. Originals survive preparation failure. Update the wrapper and start/resume a managed lifecycle to load the new tool catalog; existing running older wrappers continue with their old catalog.

### Native chat activity (cxx 0.9.60)

Codex uses a second passive app-server connection, reading the exact bound thread with `includeTurns:false` every two seconds. `idle` maps to Idle; `active` maps to Working, with `waitingOnApproval` and `waitingOnUserInput` mapping to Waiting. Unknown/unloaded states and failed reads map to Unknown. The observer never starts turns or responds to approval requests.

Activity reporting requires an automatic receiver and the server `activity_v1` capability. Disabled/unsupported adapters remain Unknown. Transitions are reported immediately after observation and refreshed every 15 seconds; network failures do not stop reception or the engine. Evidence expires after 45 seconds. Activity is independent of transport readiness, portal delivery receipts and watchdog/work outcomes. Upgrade the API first; see `interface-api.md` for the additive contract.

## Sync and cleanup recovery (cxx 0.9.61)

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

Concurrent content sync publishes AGENTS and config through unique temporary
files with fsync and rename. A live fleet-suspension refusal is retained in a
server/credential-scoped local observation until a later positive server response;
API outages cannot revive the suspended engine from an older signed config.

Daily quota rows use the observed weekly delta for the current UTC day and a
5-day or 7-day allowance, with the same advisory/hard-fail policy. Missing or stale
daily usage remains visibly unavailable; no zero-use reading is invented.

The vertical tick on a terminal quota bar marks the elapsed fraction of a
fresh window with a known duration and reset. The fill shows usage. Green
cells are within the elapsed share, amber cells are beyond it, and the whole
fill turns red at the bar's quota limit. Plain output reports `elapsed=…%`.
The daily tick measures elapsed time since UTC midnight.

## Orchestrator Feedback

With Skills enabled, managed Skills guidance automatically invokes the shared stored
`fleet-reflect` Skill once before each final work response or managed work-result
delivery, including failed or blocked work. Progress messages, acknowledgements and
result retries do not repeat the review. Codex and MCP-enabled Claude load it through MCP;
Claude without usable MCP, Grok and Kimi use their native synced Skill files. The Skill reviews observed orchestrator/tool
experience, searches reports across statuses, appends materially new evidence or
submits an actionable bug, feature or usability report. No finding means no report
or extra final-response paragraph. Disabled/unavailable feedback leaves useful
findings pending without bypassing the setting or delaying the original result;
reflection does not authorize fixes or deployments. The manifest is published via
`skill_store` (review copy: `docs/skills/fleet-reflect.SKILL.md`); the automatic trigger
requires the API change and the host's next instructions sync. This is agent guidance,
not a runtime completion hook or a background schedule.

The independent central inbox provides `feedback_submit`, `feedback_list`, `feedback_get`, `feedback_claim` and `feedback_update` across Codex, Claude, Grok and Kimi. The fleet switch `feedback_enabled` defaults off, hides tools during discovery and blocks calls while disabled. Enable it under Feedback in the WebUI (`/admin/feedback/state`); managed AGENTS.md/CLAUDE.md/Grok AGENTS.md/Kimi AGENTS.md dynamically gain the workflow on the next sync only when usable managed MCP configuration exists. Disabling removes that section on sync without changing canonical authored rules or deleting reports.

Claims are exclusive, token-fenced and renewable for 30 minutes. Updates check the item version and append history. Resolved requires a fix reference and verification evidence; deployment is recorded separately. Host/engine attribution is authenticated; optional agent UUIDs are descriptive. Admin routes use `feedback.read`/`feedback.manage`. No agent is started and no merge or deployment is implied. See [MCP workflow](MCP.md#orchestrator-feedback-workflow) for request/response contracts.

## Automatic repository delivery (cxx 0.9.62)

With Git Director enabled, agents check `git_list` then
`agent_list(scope:"checkout", online:true)` before edits. Checkout scope counts
other active sessions sharing the same host and Git root, including subdirectories
but excluding linked worktrees. Incomplete coverage or a mismatched `checkout_root`
is unknown occupancy. Occupied/unknown checkouts use a private task worktree;
verified task changes are always committed, then merged back under a Director
lease into the original clean branch. Failed or deferred integration retains the
result; ancestry proof gates cleanup and prevents duplicate merges on retry.
Read-only and explicit restrictions take precedence; push/deploy are separate.
This is agent-executed guidance shared by all four engines, adopted on the next
sync/launch, not wrapper-enforced automation. See
[Automatic repository delivery](interface-api.md#automatic-repository-delivery).

## Headless approval for `--execute` (Codex 0.174)

Through 0.173, `codex exec` forced `approval_policy = never` itself unless the
resolved reviewer was `auto_review` (`build_exec_config`, `exec/src/lib.rs`).
0.174.0 dropped that (#63515): exec now runs with the configured policy, which
the fleet posture sets to `on-request` at levels 0–3, and still answers every
approval request itself. Probed with the real 0.174.0 and 0.172.0 binaries, a
throwaway `CODEX_HOME`, a local mock Responses server and a stub stdio MCP
server (no credentials):

| Request in a headless exec | 0.172 | 0.174, configured `on-request` | 0.174 + `-c approval_policy="never"` |
| --- | --- | --- | --- |
| Sandbox escalation (`require_escalated`) | refused: "you cannot ask for escalated permissions if the approval policy is Never" | refused: "approval request failed" | same as 0.172 |
| MCP tool without read-only/non-destructive annotations | denied: "requires approval, but approval policy is never" | "cancelled: interactive approval is unavailable in exec mode" | same as 0.172 |
| MCP tool with `readOnlyHint` | runs | runs | runs |
| stderr | — | WARNING that exec rejects approval requests | — |

The wrapper's own `--execute` therefore adds `-c approval_policy="never"` after
`exec`, with or without a terminal and with or without an agent session, so
0.174 behaves as 0.172 did. It does not touch `sandbox_mode`, and no MCP tool
that needs approval runs under either policy. It is skipped when the caller
chose a policy (`-c approval_policy=…`, `-a`,
`--dangerously-bypass-approvals-and-sandbox`/`--yolo`,
`--approve-for-me`/`--not-so-yolo`) or when the effective reviewer is
`auto_review` (explicit `-c approvals_reviewer`, else the selected profile
sidecar, else root `config.toml`): like 0.172, Guardian then reviews requests
under the configured policy. When the override is added, the broker's
unattended granular policy is left out, so a launch carries one
`approval_policy`. A user-typed `cdx exec …` keeps native 0.174 behaviour, and
unattended peer deliveries keep the broker's granular policy (on 0.174 it also
refuses escalations and cancels approval-needing MCP calls).

0.174 saves an explicit `approval_policy` with the thread: a later
`codex exec resume` of a `--execute` thread inherits `never` (probed). Whether
an interactive `cdx resume` of such a thread inherits it was not verified; it
cannot widen the sandbox either way.

The fleet's own MCP servers (`cxx-agent`, the orchestrator `/mcp`) publish no
tool annotations, so their tools need approval and are refused in any headless
exec at posture levels 0–3, on 0.172 and 0.174 alike (probed with a stub
server). Per `mcp_permission_prompt_is_auto_approved` only level 4
(`danger-full-access` with `never`) runs them unprompted. Changing that is an
authorization decision (tool annotations or `default_tools_approval_mode`), not
part of this compatibility fix.

## Native configuration maintenance (Codex 0.175.0)

### Codex 0.175 scope update (2026-12-09)

The Engines native-settings editor now validates the published 0.175.0 schema
(`rust-v0.175.0`, commit `e238de1bcd1053af0d24da373a37391f5dd4df63`, SHA-256
`c6db7d663e2e77eccd378c0415e48b4c6de88ce8ac450654c04539313e57f8a6`) plus the same
three retained definitions as for 0.174 (`realtime.voice`,
`tools.client_search_provider`, `features.hosted_search_policy`). Bundled SHA-256
`921bebf584b2470d5088885f9f17a761186155ff12fde9f9a11a343859f28c28`. Upstream
0.175 removes nothing and the feature registry retires nothing.

New in 0.175, requiring an **observed** 0.175.0 host in root settings and every
profile sidecar (structured profile `features` included), even when false:

- the feature switches `pets` and `pets_creation` (stable, default on) and
  `mcp_refresh_reason_telemetry` (under development, default off);
- `tui.max_conversation_width` (integer 20–65535 terminal columns; unset uses the
  full width). The TUI only reads it, it never writes it back;
- `model_providers.<id>.usage_url`, the provider's current-user spend endpoint
  (typically `/v1/usage/me`), read with the provider's own credentials.

A 0.174 host, or one that reports no version, is refused at render/sync time
with "codex native settings require CLI 0.175.0 or newer". Provider and MCP
server IDs stay opaque, so an ID literally named `usage_url` does not gate.

One native load rule is checked at save and render (`ModelProviderInfo::validate`,
`codex-rs/model-provider-info`): `usage_url` must be HTTPS (or loopback HTTP)
without user information or a fragment, and is refused on a provider with
`requires_openai_auth = true`, `aws`, or the Amazon Bedrock / Google Cloud
Vertex AI identity (by ID or by `name`). With `gateway_oauth` using Bearer
`Authorization` delivery or `credential_export`, `usage_url` must also share
`base_url`'s scheme, host and port, as `model_catalog_url` already did
(`requires_gateway_origin`, `gateway_oauth.rs`). The built-in `openai` override
still accepts only `model_catalog_url`. Errors name the field, never the URL.

Upstream description-only changes without a fleet action: `approvals_reviewer`
now says eligible OpenAI sessions default to `auto_review`, and the Guardian V2
`async_classifier_conversation_token_limit` and `multi_agent_v2.disable_direct_message`
texts were reworded.

The opt-in oracle in `codex-native-175.test.ts` (`CODEX_NATIVE_TEST_BIN`) loads
the rendered root and profile through the real 0.175 loader and checks that it
refuses the same `usage_url` forms. Two rules 0.175 relaxed outside the
schema are version-gated rather than refused (CDX-6, resolved 2026-12-09):

- **Keybindings.** 0.175 accepts any single visible Unicode key (not a control,
  `White_Space`, `-` or a Format/Cf character; `KeybindingSpec::is_literal_character`
  in `codex-rs/config/src/tui_keymap.rs`) where 0.166 to 0.174 take printable ASCII
  only. The validator accepts the form; a binding valid only that way (`é`,
  `ctrl-с`, `界`) needs an observed 0.175.0 host, older or unreported hosts are
  refused at render. Controls, whitespace and Cf characters stay refused.
- **Guardian elastic budgets.** 0.175 dropped `max_section_entry_tokens <= 9000`
  (`EntryExceedsDeliveryLimit` in `codex-rs/guardian-context/src/budget.rs`). A cap
  above 9000 on a side whose `<side>_elastic_budgeting` is true now validates and
  needs an observed 0.175.0 host; the other elastic rules are unchanged.

The native oracles are version-aware: against a binary older than 0.175 they expect
those two forms to be refused, against 0.175 accepted.

Source: [versioned schema](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/core/config.schema.json),
[feature registry](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/features/src/lib.rs),
audited 2026-12-09.

## Native configuration maintenance (Codex 0.174.0)

### Codex 0.173 and 0.174 scope update (2026-12-04)

The Engines native-settings editor now validates the published 0.174.0 schema
(`rust-v0.174.0`, commit `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`, SHA-256
`f12be375858cf1f3ec0681e6a3ef3bb651c85169aeafabf4a465f5515e768016`) plus three
definitions upstream dropped: `realtime.voice` (removed in 0.174),
`tools.client_search_provider` and `features.hosted_search_policy` (both removed
in 0.173). Hosts on older releases still honour them, so stored values stay
valid; unlike earlier removals, upstream did not keep them in its schema. The
bundled file is therefore no longer byte-identical to upstream (SHA-256
`378f1f9e5040fb18da22e25d777a5c04edf316767e4d9c80d9a5557656866797`). How the
render treats these keys for newer hosts is described in the per-host omission
section below.

New fields require an **observed** host version, in root settings and in every
profile sidecar, even when false or empty. An older host or one that reports no
version is refused at render/sync time with the existing error.

- 0.173.0: `onFailure` (`continue` or `block`) on any hook handler,
  `hooks.<Event>[].hooks[].onFailure`. 0.172's handler config has no
  `deny_unknown_fields`, so it would load the key, ignore it and fail open.
- 0.174.0: the feature switches `code_mode_all_tools_schema`,
  `code_mode_mcp_result_dedup`, `compact_filesystem_context`,
  `defer_image_generation`, `statsig_gates` and `web_search_indexed_default`; the
  table form of `features.send_message_to_user_async` (`direct_only`,
  `root_agent`, `subagents`; the boolean form keeps its floor); Guardian V3
  `shadow_enabled`, `shadow_board_limit_mib` and `housekeeper.batch_limit`
  (`{ limit, mode = "tokens" | "messages" }`);
  `features.multi_agent_v2.expose_spawn_agent_service_tier`; and
  `mcp_servers.<name>.http_headers_helper_env_vars`.

One native load rule is checked at save and render: a nonempty
`http_headers_helper_env_vars` needs `url` and an absolute `http_headers_helper`
in the same entry, and every name must be nonempty without `=` or NUL
(`validate_http_headers_helper_grants`, `codex-rs/config/src/mcp_header_helper.rs`).
An empty list only clears an inherited grant and is always accepted.

Refused with a concrete reason in every scope (native root, native profile,
structured root and profile features), never gated:

- `features.daemon_updates` (0.173, stable, default on). `FeaturesToml::entries()`
  discards it from user `config.toml`; only admin-managed `requirements.toml` or
  MDM sets the app-server daemon's self-update policy, and that file stays
  native-owned.
- `features.guardian_native_action_framing`. It first appears in the 0.174 schema
  already at stage *removed* ("native MAv2 reviews frame the pending call
  automatically"), so no release honoured it. It joins the dropped feature keys.
- `tui.default_cloud_environments`. Like `tui.default_hosts`, it is keyed by
  project and local user and written by the TUI itself when a Codex Cloud
  environment is picked, and `--cloud` is refused under `cdx`.

Native write-back: when a Cloud environment is picked, the TUI writes
`tui.default_cloud_environments` into `config.toml`. Sync keeps only the user's
own `[mcp_servers.*]` tables, so the next sync drops it, like
`[projects] trust_level`. (Where 0.174's `/config` reasoning-summary choice is
persisted was not verified.) Defaults that changed upstream without a fleet action:
`mcp_connection_sharing` is on from 0.173; `concurrent_reasoning_summaries`,
`gateway_setup_wizard`, `gcp_setup_wizard` and `mcp_shared_repl_cwd` are on from
0.174; and `tui.collapse_turn_details` now defaults to `true`.

### Removed paths omitted per host (Codex 0.173.0 and 0.174.0)

Five paths stop having any effect, while older hosts still honour them. They
follow the 2026-11-29 `code_mode_host_grpc` decision: input stays accepted, the
fleet document keeps the value, and only the per-host render omits the path from
root settings, `native_settings` and every profile (structured `[profiles.*]`
tables and sidecars) for a host whose **observed** Codex has removed it. A table
emptied by the omission is dropped; the input is never mutated; literal map names
are never interpreted; an unreported version omits nothing.

| Path | Omitted from | Upstream state |
| --- | --- | --- |
| `features.hosted_search_policy` | 0.173.0 | deleted from the feature registry; only an "unknown feature key" warning |
| `tools.client_search_provider` | 0.173.0 | field deleted; ignored at load |
| `features.skill_search` | 0.174.0 | stage Removed (stable, default on through 0.173) |
| `features.command_sessions_world_state` | 0.174.0 | stage Removed |
| `realtime.voice` | 0.174.0 | read into an ignored `legacy_voice` field |

`cdx --strict-config` is passed through to Codex, and a 0.174.0 binary refuses
`features.hosted_search_policy` and `tools.client_search_provider` under it
("unknown configuration field"); the three 0.174 removals still load strictly.
Without the omission a strict launch on a 0.173+ host would fail at config load.
`skill_search = false` on a 0.173 host still renders, because 0.173 honours it.
No data migration.

Source: [versioned schema](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/config.schema.json),
[feature registry](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/features/src/lib.rs),
audited 2026-12-04. The opt-in oracle in `codex-native-174.test.ts`
(`CODEX_NATIVE_TEST_BIN`) loads the rendered root and profile, the helper-grant
cases and the retained keys through the real 0.174 loader.

## Native configuration maintenance (Codex 0.172.0)

### Codex 0.172 scope update (2026-11-28)

The Engines native-settings editor now validates the exact published 0.172.0
schema (`rust-v0.172.0`, commit `3d86e43b075adeba2193ec5c22ac92f55afd82e6`,
SHA-256 `52fb96b1ff79a51bf9ce31695a4a22d4e80f57591d91bad5747b657f4e612bac`,
106 root fields). The 0.171 to 0.172 diff only adds fields, so no data migration
is needed and every 0.171 path still validates. The `code_mode_host_grpc` feature
retirement from `codex features list` is tracked separately.

New fields require an **observed** 0.172.0 host, in root settings and in every
profile sidecar, even when false or empty. A 0.171 host or one that reports no
version is refused at render/sync time with the existing error; older fields keep
their earlier floors.

- `features.connector_tool_result_passthrough` and `features.realtime_frames_local`
  (both "under development" in 0.172).
- `apps.<app>.tools.<tool>.approvals_reviewer` (`user`, `auto_review`,
  `guardian_subagent`). The app-level and link-level `approvals_reviewer` are older
  and stay ungated.
- The Guardian V3 table fields `features.guardianv3.housekeeper`
  (`batch_timeout_ms`, `routing_instructions`), `reviewer`
  (`retrieval_instructions`), `max_instruction_tokens` and
  `message_board_in_memory`. Codex 0.171 fails to load any of them, even an empty
  `housekeeper` table. `enabled` and the boolean form keep the 0.165 floor.
- `tui.keymap.agents.next_group` and `previous_group`.
- `permissions.<profile>.credentials`. 0.171 ignores it, so even an empty table is
  gated: no older host can honour it, which is the same reasoning as the other
  paths that 0.171 ignores.

Two native load rules are enforced on root settings, each profile sidecar and
the merged render document. A saved document that violates them stays readable
with an editable `validation_error`, is never rewritten, and is not rendered for
hosts until corrected:

- **Guardian V3 instruction cap** (`resolve_guardian_v3_config`,
  `codex-rs/core/src/config/mod.rs`): when `max_instruction_tokens` is set, each of
  `housekeeper.routing_instructions` and `reviewer.retrieval_instructions` (checked
  in that order) is estimated as the UTF-8 byte length of the text after Rust
  `trim` (Unicode White_Space; a BOM is not trimmed), divided by 4 and rounded up.
  More tokens than the cap fails config load, whether Guardian V3 is enabled or
  not. With a cap of 0, only blank text passes. An omitted cap means uncapped, and
  the boolean form has no instructions. The cap and the text may come from
  different layers (structured features over native settings) and are checked once
  merged.
- **Credentials** (`CredentialPermissionsToml`): `config.toml` has no credential
  policy settings yet. Any key, or a value that is not a table, fails 0.172 config
  load ("there are no fields"), so only `credentials = {}` is accepted. The bundled
  schema leaves permission profiles open, so this rule is checked explicitly.

Source: [versioned schema](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/config.schema.json)
and [config resolver](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/config/mod.rs),
audited 2026-11-28. Both rules were confirmed by probing the 0.171.0 and 0.172.0
binaries with a throwaway home directory. The opt-in oracle in
`codex-native-172.test.ts` (`CODEX_NATIVE_TEST_BIN`) loads the same case table
and the rendered root and profile through the real 0.172 loader.

## Native configuration maintenance (Codex 0.171.0)

### Codex 0.171 scope update (2026-11-20)

The Engines native-settings editor now validates the exact published 0.171.0
schema (`rust-v0.171.0`, commit `ccf9be8cc458bd6b8336fe84d68d8893f2691a5e`,
SHA-256 `025625b51c9c7f51f87d89c5b5ec8a47acb6e4fe90737b95880fc1b3f9e52fdd`,
106 root fields; the 0.170.0 schema is SHA-256
`424ede5c2e3d9183a92d0a1c361139bf3664b2ee95d03d730063463fe865dec5`). Nothing
was removed from the schema between 0.169 and 0.171, so no data migration is
needed; the retired-feature rejections of 0.169 are unchanged.

New fields conditionally require an **observed** host version, in root settings
and in every profile sidecar, even when false or empty. A host reporting an
earlier or no version is refused at render/sync time; existing fields keep their
earlier floors.

- **0.170.0:** `features.multi_environment_mcp`, `otel.headers_helper`,
  `otel.headers_helper_refresh_interval_ms` and `nested_tool_names` in
  `features.guardianv2.sync_elastic_sections.<name>`.
- **0.171.0:** the root tables `code_mode` (`heartbeat_interval_s`), `responses`
  (`process_mode`) and `rollout_trace` (`max_bytes`, `max_payload_bytes`);
  `tui.status_line_provider` (`"default"` or `{ server, tool }`);
  `marketplaces.<name>.auto_update`; the keymap actions `composer.undo`,
  `composer.redo`, `global.choose_cloud_environment` and `pager.mark_markdown`;
  eight feature switches (`catalog_apps_instructions`, `file_backed_tool_audio`,
  `guardian_nested_approval_context`, `mcp_shared_repl_cwd`,
  `per_environment_context`, `restored_history_prewarm`, `safe_image_decoder`,
  `utc_environment_date`); `features.guardianv2.async_elastic_budgeting` and
  `async_elastic_sections` (including their `nested_tool_names`);
  `features.multi_agent_v2.interrupt_at_item_boundary`;
  `features.token_budget.context_window_as_tool_output`;
  `features.rollout_budget.limit_budget` and `reminder_at_context_start`; and
  `transparent_tcp` in `features.network_proxy` and
  `permissions.<profile>.network`.

`features.rollout_budget` follows `resolve_rollout_budget_config`
(`codex-rs/core/src/config/mod.rs`, `rust-v0.171.0`): the allowance is either
`limit_tokens` or the new `limit_budget`; setting both is rejected even while the
feature is disabled, an enabled budget needs one of them, and
`reminder_at_remaining_tokens` stays required. `otel.headers_helper` names a
command that the native host runs; validation and rendering never execute it.
Parser probes establish syntax/config-load compatibility only.

Guardian elastic budgets follow `resolve_elastic_budget` (core config) and
`ElasticBudgetConfig` (`codex-rs/guardian-context/src/budget.rs`). Native Codex
checks a side only while `features.guardianv2.sync_elastic_budgeting` or
`async_elastic_budgeting` is `true`; Guardian's own `enabled` does not matter,
and a disabled or omitted switch keeps any section map. An enabled side needs a
nonempty `<side>_elastic_sections` whose keys are the 14 native sections
(`transcript_messages`, `transcript_tools`, `transcript_selected_exec_results`,
`root_conversation_messages`, `retained_user_instructions`, `trusted_user_answers`,
`sender_user_messages`, `planned_action`, `previous_reviews`, `trusted_tools`,
`trusted_skills`, `transcript_images`, `node_repl_evidence`, `permission_context`)
or their eight native aliases, each section at most once. Minimum and entry cap
must be nonzero, the entry cap at most the minimum and 9000, and an optional
`max_total_section_tokens` at least the minimum. Only the sync-only
`transcript_selected_exec_results` may carry `nested_tool_names`, and there they
must be nonempty and nonblank; on every other section, async included, only `[]`
passes once budgeting is on. The section minimums must sum to exactly 128000,
counting native defaults for omitted sections (`transcript_messages` 5000,
`transcript_tools` 1000, `transcript_selected_exec_results` 0, every other 900).
The sync rules are identical in 0.170 and 0.171. Root settings, each profile
sidecar and the merged render document are checked; a saved budget that violates
them stays readable with an editable `validation_error`, is never rewritten, and
is not rendered for hosts until corrected. Source:
[budget rules](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/guardian-context/src/budget.rs),
confirmed by throwaway-home probes of the 0.170.0 and 0.171.0 binaries.

Source: [versioned schema](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/config.schema.json),
audited 2026-11-20. The configuration reference moved to
`https://learn.chatgpt.com/docs/config-file/config-reference`; it lags the schema
for the newest keys, so the schema stays authoritative.

## Native configuration maintenance (Codex 0.169.0)

The previous 0.169.0 audit validated the exact published 0.169.0 schema
(`rust-v0.169.0`, commit `d32063f96c2dff1dc96af839b3952abb6acfeda4`,
SHA-256 `f515f420927460250181097af8dc72b80a6be4f01f4324a0efef816e46cc9c86`).
The 103 root fields and complete nested definitions are retained; existing
settings keep their earlier version requirements.

New 0.168 controls require 0.168 only when authored, including explicit false,
empty maps and profile-only values: OSC 777 notifications, sidebar width (1–99),
pane/host keybindings, `tools.client_search_provider` (`standalone|search_mcp`),
Guardian synchronous elastic budgeting/section limits and the nine new feature
switches. New 0.169 controls require 0.169: completed-turn collapse, sidebar tab
keybindings, Gateway OAuth device authorization, gateway credential export and
five feature switches. `incremental_tools_legacy` and
`incremental_tools_legacy_gcp` use a conservative 0.169 floor because they appeared
briefly in 0.167 patch releases, disappeared in 0.168, then returned in 0.169.
No optional mode is enabled by adding support.

Gateway `credential_export` is an alternative to the OAuth settings object,
with a required string `command`, optional string `args` array and positive
integer `timeout_ms` (native default 30000). The same shape serves existing AWS
credential export. Validation and rendering never run the referenced command;
the executable and any referenced resources must exist on the native host.
`tui.default_hosts` is deliberately rejected as a host-local project/host
selection preference; author it locally rather than distribute the same local
selection across fleet machines. It is not endpoint or credential provisioning.
Enterprise requirements, project trust and independent remote-service lifecycle
remain under their existing authorities.

New authoring rejects deprecated `features.multi_agent`, removed
`features.plugin_discovery_prefetch` and removed `auto_review` prompt fields
`experimental_policy_template`/`extra_policy`. Stored normalization and migration
0132 remove only those exact structured/native root/profile paths, retaining
siblings, literal dotted map names, other engines and historical body/hash
snapshots. A saved `multi_agent=false` becomes `agents.enabled=false` only when
no explicit successor exists, retaining the opt-out instead of restoring the
legacy default-on behavior. Structured feature precedence is preserved.
Retiring `multi_agent` never switches on the distinct
`multi_agent_v2` mode. Existing explicit values of that mode are preserved.

Source: [versioned schema](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/core/config.schema.json)
and real 0.169.0 `features list`/rendered-config probes, audited 2026-11-17.
Parser probes establish syntax/config-load compatibility, not authenticated
inference, endpoint reachability or execution of credential helpers.

## Native configuration maintenance (Codex 0.167.0)

The previous 0.167.0 audit established the root/profile baseline from the
published 0.167.0 schema (release `rust-v0.167.0`, commit
`086ccc833bc9cf01024ad2dd6af7dbd421b6bf9a`, audited 2026-11-06, SHA-256
`66ed795352d32f2464778acd2e332b7fafe644246d540cdceec4663c56cfbc16`).
`codex features list` at that audit added seven keys and removed none. The
current 0.169 retirements above supersede that historical feature status. The following additions conditionally require an **observed**
native CLI 0.167.0; existing settings keep their earlier floors. Explicit false,
empty maps or profile-only values count as configured; provider, plugin and
connector IDs stay opaque, so map names containing these words are not gated.

- Features: `apps_early_resource_discovery`, `code_mode_host_output_truncation`,
  `incremental_exec_tools`, `interrupt_on_cancel`, `tui_extensions_statusline`
  (all under development) and `suppress_model_change_announcements`,
  `gcp_setup_wizard` (stable). All default to false; none is enabled by this update.
- `otel.log_sse_deltas` (native default true; false keeps errors, completion
  events and metrics).
- Custom provider `capabilities.cyber_access_programs` (whether the provider
  accepts explicit `access_programs.cyber` selections; grants no access) and
  `gateway_oauth.credentials_store` (`keyring`, the native default, or `file`).
  Native 0.166.0 refuses to load a config containing
  `gateway_oauth.credentials_store`; the other additions are ignored there.
- `plugins.<id>.apps.<connector>`: connector-wide app settings with the native
  `AppConfig` fields. Explicit top-level `apps` entries still win natively.

Built-in providers keep the existing restrictions: `openai` accepts only
`model_catalog_url`, and `gcp`, `amazon-bedrock` and `amazon-bedrock-runtime`
reject `capabilities` and `gateway_oauth`. Use a custom provider ID for both.

Custom `gateway_oauth` definitions also follow the native cross-field rules,
not just the JSON schema. They require `base_url`; gateway, OAuth and device
endpoints use HTTPS (loopback HTTP is allowed), without credentials or fragments.
OAuth needs a nonempty `client_id` and a nonzero optional `redirect_port`.
Credential-export commands remain opaque, nonempty absolute paths or bare
executable names; validation never executes them. AWS gateway authentication
cannot be combined with gateway OAuth.

Default Authorization/Bearer delivery conflicts with provider authentication
(`requires_openai_auth`, `env_key`, `experimental_bearer_token`, command auth or
Google Cloud). Choose a custom header or cookie accepted by the gateway instead.
Custom header names and schemes/cookie names must be HTTP tokens; reserved auth,
routing and internal headers are excluded. Delivery cannot duplicate a provider
`http_headers`/`env_http_headers` entry (case-insensitive). Default delivery and
every credential-export source require `model_catalog_url`, when present, to
share the gateway's scheme, host and port; secondary OAuth delivery retains the
native ability to use a separate provider catalog.

These checks cover root settings and each self-contained profile sidecar. Invalid
historical JSON is retained with an editable `validation_error`; no endpoint is
guessed and no credential definition is silently deleted. Existing valid values
and literal provider IDs roundtrip unchanged. Source, fetched 2026-11-17:
[native gateway rules](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/model-provider-info/src/gateway_oauth.rs),
[endpoint rules](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/http-client/src/lib.rs).

**CLI auth storage is wrapper-owned.** `cli_auth_credentials_store` (not new in
0.167) may only be omitted or set to `"file"` in root native settings and profile
sidecars. The wrapper leases, refreshes, uploads and purges `CODEX_HOME/auth.json`;
`keyring`, `auto` or `ephemeral` would move credentials where fleet auth sync and
the insecure-host purge cannot see them. Authoring returns a 422 naming the field;
stored documents that already carry another value are healed on read by dropping
only that key, so the native file default applies again.

`mcp_oauth_credentials_store` and provider `gateway_oauth.credentials_store`
remain user-selectable. Their `file` modes store OAuth tokens **in plaintext**
under `CODEX_HOME` (the gateway store is `$CODEX_HOME/secrets/gateway_oauth.json`).
The insecure-host cleanup removes only `auth.json` (with its wrapper lock and
intent files); these OAuth files are not purged.
Prefer the keyring default on shared or insecure hosts.

Sources: [versioned schema](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/core/config.schema.json),
`codex features list` and config-load probes of the 0.166.0 and 0.167.0 binaries
with a throwaway `CODEX_HOME`.

## Native configuration maintenance (Codex 0.166.0)

New native and structured root/profile authoring rejects
`features.code_mode_tool_description_first` (removed by the native feature registry)
and `features.guardianv2.async_classifier_mode` (schema-compatible but ignored;
asynchronous classification always uses conversations), including explicit false.
Stored normalization and migration 0121 remove only these exact feature paths,
preserving Guardian siblings, literal map names and historical TOML/hash snapshots.
See the [versioned native feature registry](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/features/src/lib.rs).

### 2026-11-29: `features.code_mode_host_grpc` omitted per host (Codex 0.172.0+)

Codex 0.172.0 moves `code_mode_host_grpc` from stable (default on) to removed:
`codex features list` reports `removed false` whatever the configured value, and
an explicit `true`/`false` in root or profile `config.toml` loads silently and
does nothing. 0.163.0–0.171.x still honour it (verified with the 0.171.0 binary:
an explicit `false` turns the default `true` off). Operator decision 2026-11-29:
the retirement applies only to hosts on 0.172 or newer; 0.163–0.171 hosts keep
their explicit opt-out.

The key stays a normal 0.163-gated feature: root and profile input, structured
and native, is accepted (the 0.172.0 schema still types it as a boolean), and
stored values are kept on read. Only the per-host render changes: for a host
whose **observed** Codex is 0.172.0 or newer, `features.code_mode_host_grpc` is
omitted from root `features`, `native_settings.features` and every profile
(structured `[profiles.*]` tables and sidecars); a table that only held it is
dropped. Below 0.172.0 it renders unchanged. An unreported version is not proof
of 0.172, so nothing is omitted, and the existing 0.163 gate refuses that render
with update guidance, as before. The table of removed paths is
`CODEX_REMOVED_PATH_VERSIONS` (defined in `api/src/services/client-config/codex.ts`,
re-exported by `api/src/services/client-config.ts`); the 0.173 and
0.174 removals use it too (see the Codex 0.174.0 section).

The version-blind retirement drafted on 2026-11-28 (input rejection, stored-read
strip, data migration 0157) was withdrawn before it reached main: because fleet
documents are shared, it would have removed the opt-out from 0.163–0.171 hosts
too, and a data migration cannot be undone by a later per-host gate.

The previous 0.166.0 audit established the root/profile baseline from the
published 0.166.0 schema (audited 2026-11-01, SHA-256
`211bec2282459fcd70e4905af948721177b6ec7a03e0df84cd8b7c131006a6ca`).
The following additions conditionally require an **observed** native CLI 0.166.0;
existing settings keep their earlier floors. Explicit false, empty or profile-only
values count as configured; arbitrary map names containing these words do not.

- Features: `critical_path_timing`, `guardian_native_multi_agent_history`,
  `mcp_connection_sharing`, `omit_skill_descriptions`, `plugin_discovery_prefetch`
  (retired by 0.169, see above),
  `simplified_selection_hints`, `skill_catalog_deltas`, `untrusted_as_tool_output`.
- `features.rollout_budget.enforce_limit`, `memories.consolidation_service_tier`
  and `tui.keymap.global.select_transcript` (native example `ctrl-s`).
- Provider `project_id`, `location`, `credential_file` and the built-in OpenAI
  `model_catalog_url` override. Built-in GCP accepts project/location and an absolute
  host ADC path alongside its existing endpoint/auth/header overrides. The native
  provider identity `Google Cloud Vertex AI` also requires an absolute ADC path.
- MITM actions `aws_sigv4` and `body_secret_substitution`, including actions with
  only one of these operations. They require `mitm.version = 2`; each hook may
  select at most one signing action and one body substitution action, including
  repeated references. Referenced operations enforce native port/body limits,
  signing identifiers, secret-source shape and marker constraints. Body bindings
  use 1–32 non-overlapping ASCII markers of 16–256 bytes. Body limits may be zero
  and cannot exceed 16 MiB. Native defaults remain 443 and 8 MiB when omitted.

`model_providers.openai` accepts **only** a `model_catalog_url`: HTTPS on
`chatgpt.com`, `chat.openai.com`, `chatgpt-staging.com` or subdomains of the first
and third hosts, without user information. Other OpenAI provider fields are
rejected because native Codex would ignore them; custom provider IDs retain their
own catalog routing. The reserved `ollama` and `lmstudio` IDs remain rejected.
This updates the older 0.165 provider restrictions below. Existing host overrides,
posture, managed MCP and the fleet updater retain their existing ownership.

All `tui.keymap.<context>.<action>` values are checked against the native
`KeybindingsSpec` grammar before preview/render/store, including profile sidecars.
Use a string such as `ctrl-s`, a two-stroke chord such as `ctrl-x ctrl-s` or
`leader s`, or an array of alternative strings. `[]` explicitly unbinds an action.
`ctrl+s`, unknown keys, duplicate modifiers, modifiers after the key and chords
longer than two strokes return a field-scoped 422. Native aliases, ASCII case,
Unicode whitespace and function-key parsing are accepted without rewriting the
authored value. New `select_transcript = []` still requires observed CLI 0.166.0;
older actions retain their existing version floor. Runtime dispatch precedence
and binding conflicts remain native-owned.

The editor authors references to files and environment names; validation never
opens ADC/secret files, reads secret environment variables or distributes those
files. Native proxy startup must still resolve the references, validate actual
secret values and enforce request-time origin/framing constraints. Parser and
schema checks do not prove a live alternate-provider or proxy operation.
No optional feature is enabled by this support update.

Sources: [versioned schema](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/core/config.schema.json),
[provider loader](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/model-provider-info/src/lib.rs),
[keybinding parser](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/config/src/tui_keymap.rs),
[MITM declarations](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/config/src/permissions_toml.rs),
[signing validation](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/network-proxy/src/aws_sigv4.rs),
[body substitution](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/network-proxy/src/secret_substitution.rs).

## Native configuration maintenance (Codex 0.165.0)

Audited on 2026-10-28 against release `rust-v0.165.0`, commit
`360319d8dee62d87e2d59fc0c21805d79519cfed`. The vendored
[schema](https://raw.githubusercontent.com/openai/codex/rust-v0.165.0/codex-rs/core/config.schema.json)
is byte-identical to the hosted official schema, SHA-256
`bc14a890a74c7f9a4eb83d772550fe8813c7f389f44c1f18499f0ce24a8e4a60`.
Root keys and removed/deprecated feature switches are unchanged from 0.164.0
(`codex features list` on 0.165.0, diffed against `CODEX_RETIRED_FEATURE_KEYS`).
The Engines JSON and profile editors accept the new feature switches
`guardianv3` (boolean or `{ enabled }`), `guardian_recorded_items`,
`tui_multi_backend` (all under development, default off) and
`prediction_preserve_parent_tools` (stable, default on), plus
`auto_review.timeout_ms` (Guardian review budget; native default 90,000, `0`
waits without a deadline). Configuring any of them, including false/0, or
selecting the new built-in Vertex provider with `model_provider = "gcp"` raises
the host native floor to 0.165.0 at root or profile level. The fleet enables
none of them implicitly and manages no GCP credentials; Vertex authentication
remains host-local (gcloud or a provider `auth` command), like Amazon Bedrock.

Built-in model providers follow the native loader rules, which stop every launch
at config load when violated. They are enforced on input, on profile sidecars and
on the final render-equivalent document:

- `model_providers.openai`, `.ollama` and `.lmstudio` are reserved and cannot be
  overridden, not even with an empty table. Use a custom ID such as
  `openai-custom` and select it with `model_provider`. IDs are exact-case; legacy
  `ollama-chat` and every other custom ID keep their native meaning.
- `model_providers.amazon-bedrock` and `.amazon-bedrock-runtime` may change only
  `base_url`, `auth`, `http_headers` and `aws` (`profile`, `region`,
  `credential_export`, `auth_refresh`).
- `model_providers.gcp` may change only `base_url`, `auth` and `http_headers`.
- `aws` is accepted only on the two Bedrock IDs.

As natively, a field set to its default (`name = ""`, `wire_api = "responses"`
or a false capability flag) is not an override. Errors name the field, never its
value. The `model_providers.gcp` map key itself is not version-gated: map names
stay opaque, and its 0.165.0 field limits apply for every client version because
the fleet targets the latest stable release. On 0.164.0 such an entry was an
ordinary custom provider; one with other fields now fails validation instead of
breaking 0.165 hosts at load. A saved document that violates these rules stays
readable in the admin editor with a `validation_error` and blocks host rendering
for that engine until it is corrected; it is not rewritten or dropped (no
migration). Other provider runtime rules (credential source conflicts, AWS
command constraints) remain native checks.

The parser regression ran the rendered root and profile documents through the
managed 0.165.0 binary in a disposable `CODEX_HOME` (`features list` and
`--profile <name> mcp list`) without login, inference or session changes; the reserved-ID,
Bedrock, GCP and `aws` cases above reproduce the native accept/reject results.

## Native configuration maintenance (Codex 0.164.0)

Audited on 2026-10-26 against release `rust-v0.164.0`, commit
`6aaac694803004a63c6f393d153c96d22521a6b9`. The vendored schema was then
[the 0.164.0 schema](https://raw.githubusercontent.com/openai/codex/rust-v0.164.0/codex-rs/core/config.schema.json),
SHA-256 `ea611ee3f12a6df314b3e49585015ec6e2ebc7c3f072ccbf63c21306a4cdb5dc`.
The existing Engines JSON editor and profile editor support the new TUI presets
and `open_presets` binding, model-request hooks, remote-plugin provisioning
metadata, EMA OAuth authentication methods and IdP secrets, MITM v2 fields,
and current feature switches including structured `runtime_agent_instances`.
No optional feature or native default is enabled implicitly.

`runtime_agent_instances` remains an upstream declaration/experimental surface,
not a claim of integrated fleet authentication. The 0.164.0 source's
[`RuntimeAuthProvider`](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/runtime-agent-instance/src/auth.rs)
is an OpenAI-client adapter (Bearer plus `x-openai-agent-assertion`, or
`Authorization: AgentAssertion`), explicitly excluded from third-party endpoints.
It is separate from the orchestrator's paired MCP session/bridge headers. The
released core/app-server source does not demonstrate a consumer of that adapter;
this audit proves configuration preservation and parsing, not provider runtime
auth operation, registration or entitlement. No fleet auth setting is changed.

The API also enforces native rules that the emitted JSON schema only describes:
preset slots are single digits and input is limited to 8,000 UTF-8 bytes;
MCP OAuth settings require streamable HTTP. Every configured client secret must
be nonempty and have a nonempty client ID, including ordinary OAuth without EMA.
Token authentication methods additionally require `auth="ema_auth"` and a secret;
IdP token methods require a secret. EMA requires a local (`environment_id="local"`,
also the native default) host-owned HTTP connection, without alternate HTTP
credential fields. Confidential EMA also requires a nonempty
`oauth.authorization_server_issuer`; that issuer field is exclusive to EMA.
These checks mirror the native parse and connection validators in
[0.164 `mcp_types.rs`](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/config/src/mcp_types.rs)
and [`mcp_ema.rs`](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/config/src/mcp_ema.rs).
Preserving and parsing valid configuration does not prove trusted IdP provenance,
provider registration, endpoint reachability or successful token exchange; those
remain native runtime checks. The same OAuth checks apply to legacy structured
MCP entries before preview/store, even without `native_settings`. No login or
connection is made during authoring.
MITM actions and hooks are validated against their native schema and the
[0.164 hook validator](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/network-proxy/src/mitm_hook.rs).
This includes exact nonempty hosts, HTTP/HTTPS schemes, nonzero ports, nonempty
methods and path matchers, native `literal:`/`pattern:` glob syntax, query/header
constraints and the reserved body matcher. Header injection in hook-selected actions rejects User-Agent,
invalid placeholders and ambiguous secret sources; secret files must be absolute
for their native host. `version=2` remains required for scoped ports/schemes or
credential placeholders. Extension methods and empty header-value matcher arrays
retain their native meaning rather than being restricted to a fixed allowlist.
Validation identifies fields without echoing values and never resolves a secret.
An actual env/file secret, its final header value, proxy reachability and request
matching remain native runtime checks. Parsing is not proof of a successful proxy
or credential substitution. Auth state, managed MCP and host security posture
retain their existing owners.

Only configured new fields raise the host native floor to 0.164.0, including
false/empty values and profile extensions. Literal plugin, MCP, action, hook and
permission-profile names are opaque. Existing fields retain their earlier floors;
admin previews and update/report routes remain available before host upgrades.
Migration `0109` removes exactly the now-removed `realtime_conversation`,
`stable_environment_tools` and `worktrees` feature flags from every saved Codex
root/profile structured/native settings object. Other engines, sibling settings,
profile order, literal dotted names and historical body/hash snapshots survive.
New authoring rejects those flags; the next revision-checked save updates body
and hash together. The native parser was exercised with disposable homes, without
login, inference or active-session changes.

## Native configuration maintenance (Codex 0.163.0)

### Async compaction (experimental, default off)

Engines → Codex exposes an **Async compaction** switch that saves immediately
through the existing config preview/store endpoints and revision guard. The
fleet renders **no implicit value**: Codex rust-v0.163.0 registers
`async_compaction` as `Stage::UnderDevelopment` with `default_enabled: false`
([`codex-rs/features/src/lib.rs`](https://raw.githubusercontent.com/openai/codex/rust-v0.163.0/codex-rs/features/src/lib.rs),
`FeatureSpec { id: Feature::AsyncCompaction, key: "async_compaction", … }`;
`codex features list` on 0.163.0 reports `async_compaction  under development  false`).
Missing configuration therefore keeps the native default (off) on every client
version. (A short-lived 2026-10-16 build rendered an implicit `true` for 0.163.0+
clients; that default was withdrawn the same day without touching stored values.)
Explicit native or structured values still require 0.163.0, including an explicit false.

The switch writes the canonical `native_settings.features.async_compaction`
value, retaining object thresholds and independent settings; an existing legacy
structured override is folded into that native value. Explicit false stays off.
Threshold-only objects retain native semantics (they do not enable the feature).
Explicit true (or `{ enabled = true, … }`) is rendered exactly as stored.
Removing the whole option restores the native default (off). Profile sidecars
inherit the root value unless they contain an explicit override; no default is
injected into individual profiles. Existing sessions are not restarted by the switch.

### Audited configuration surface

`POST /admin/config/render` and `/admin/config/store` accept the optional
`settings.native_settings` JSON object. It uses the official native config
schema, currently vendored from the 0.165.0 release as documented above.
The preceding 0.163.0 audit established the retained authoring architecture.
The JSON schema covers native root settings and nested settings including agents,
apps, hooks, browser/desktop controls, history, service tiers, providers, MCP
transport/tool configuration, and structured feature options. Schema-defined
constraints apply; permissive upstream objects remain permissive. Experimental
features require a native version that supports them and remain opt-in,
including async compaction (see above).

The editor supports the 0.163 additions: environment-context time, async
compaction options, new code-mode/credential/connector/output/subagent feature
switches, `multi_agent_v2.disable_native_tools` and `preserve_fork_prefix`, plugin
`_default.enabled`, the global leader key, clearing selection after copy,
Windows `allow_mxc`, government-cloud notice visibility and expanded realtime
voices. The schema reference in the editor identifies 0.165.0. These options remain supported alongside 0.164.0 and 0.165.0 additions; the current
async-compaction default remains native and opt-in as described above.

The API rejects invalid types, unknown schema properties, unsafe object keys,
and removed/deprecated native keys with HTTP 422 and a field path. It does not
include setting values in errors. JSON null has no TOML representation: omit
the affected native key. An absent/null `native_settings` clears the extension.
The rendered TOML preserves arrays, nested tables and literal names. Settings
persist with the existing config document and survive model-default updates.

Structured controls override native values; empty defaults do not erase them.
New root and profile `features` input is validated before legacy normalization,
including when `native_settings` is absent. Unknown names, invalid types and
invalid nested options fail preview/store with a field path. Boolean-like
strings and numbers are normalized only when reading historical stored data.
Known structured feature values may be `null` to withdraw that override (and
use any native fallback); a null/empty features object clears all structured
feature overrides. Unknown feature names remain invalid even with null values.
Nested nulls are invalid, as are null feature values inside `native_settings`.
The merged render document is validated again. Native values stay in the native object
when stored; editing or deleting them never competes with an older structured
copy. `model` and `model_reasoning_effort` belong to the existing structured
model controls and are rejected inside native settings with an actionable error.
Host model overrides, security posture and managed MCP definitions win at serve
time. Posture clears `default_permissions` so native permission-profile selection
cannot replace the host sandbox, and derives the approval reviewer. Custom MCP
servers keep fields such as `env`, `cwd`, OAuth and per-tool policy.

Each entry in `settings.profiles` may carry `native_settings`, with the same
validation, to populate its modern `<name>.config.toml` sidecar. Host-owned
posture, model, managed MCP and skill policy overrides also apply to these layers. The retired
`profile`/`profiles` keys cannot be reintroduced through native settings.

Legacy structured `on-failure` migrates to `on-request`; posture also stops
emitting `on-failure`. Root `personality` is no longer emitted. Removed and
deprecated feature switches are dropped when reading historical structured
settings; new structured input rejects them. Legacy boolean web-search and hook
aliases migrate to canonical settings. Native authoring requires canonical keys.
Codex 0.163 removed `shell_zsh_fork`: new structured or native input is rejected,
including profiles. Idempotent migration `0071` removes only that exact feature
from saved root/profile structured and native settings before strict validation.
Sibling settings, literal dotted map keys, other engines and profile order remain
intact. Historical `adminFetch.content` and its digest remain the saved snapshot;
current preview and host delivery regenerate from migrated settings. The next
normal revision-checked save updates the body and digest together.

This config surface does not manage `requirements.toml`, MDM settings or cloud
Agent Security policy. Those admin-enforced requirements are separate from
`config.toml`, with different precedence and platform/cloud applicability. Their
allowlists, enforced hooks and app-only feature policies are not accepted as
native user settings; consult the [official requirements reference](https://learn.chatgpt.com/docs/config-file/config-reference#requirementstoml).

## Configuration scope and client compatibility

See [native configuration scopes](NATIVE_CONFIG_SCOPES.md) for the exact central
authoring boundary, native version requirements and the Codex profile editor.


## Shared CoCo communicator (cxx 0.9.72)

The optional signed `orchestrator.communicator_protocol: 1` capability routes managed
CoCo traffic through a per-user Unix socket and one multiplexed server WebSocket.
Provider traffic, session identities and account/refresh ownership retain their existing
contracts. See [communicator protocol, lifecycle and rollout](communicator.md).

From cxx 0.9.78, the verified config is bound before command dispatch, including
after expiry recovery or custom `--config` selection. Commands outside the native
lifecycle, such as `status` and auth helpers, therefore also use the communicator.

From cxx 0.9.74, managed MCP errors preserve the original request ID and bounded
`code`, `http_status` and `outcome_unknown` data. Unknown or invalid replies require
result verification before retrying with the original work identifiers. The stdio
adapter never replays a call. A local `503 communicator_unavailable` supplies
`retryable: true` when the request provably never reached the control channel.
From cxx 0.9.220 that error also names the cause and, when the owner reports it, since
when (`cause`, `handshake_http_status`, `disconnected_since`, `last_attempt_at`,
`failed_attempts`; for example a handshake refused with HTTP 502 during a server
deploy), from validated values and fixed wording only (`docs/communicator.md`).
For approved idempotent content reads, the adapter also supplies a retry hint
after a gateway failure. Retry an individual read if it was part of a batch.

Every request carries `X-Cxx-Api` (the binary's integer protocol level,
independent of the release number). When the server declares `api_version` (S) and
`min_api` (M), the communicator's updater acts on them; absent fields change nothing:

| cdx's level (C) | Behaviour |
| --- | --- |
| C < M | Update immediately and replace the owner, even with agents online (logged as the operator exception; backs off up to 1 h if no published cxx raises the level). |
| M <= C < S | Update queued until no agents are online. |
| C >= S | Nothing. |

`cxx communicator status` shows the `api` block; `doctor` fails on `api.state: backoff`, and
the cdx doctor's API row shows the declared levels from `/versions`. See
[API level and server minimum](communicator.md#api-level-and-server-minimum-pending-release).


### Communicator sync ownership

From cxx 0.9.73, signed `orchestrator.communicator_sync_protocol: 1` enables
central scheduling of finite startup/content operations and active-session auth
convergence. Enable `CXX_COMMUNICATOR_SYNC_ENABLED` alongside the existing transport
flag. Native login, account assignment, refresh ownership and session lifetimes
retain their engine-specific contracts. Broad session-lifetime sync pauses are
replaced by short native-home fences; local credential changes and server auth
invalidations converge through the existing validated writers. Local materialization
is reported separately from native adoption. Signed rollback drains auth work and
hands polling back to the existing wrapper without restarting the native CLI.
An interrupted auth upload is reconciled by readback without replay. A strictly newer
verified canonical for the same account may replace only the exact observed native
generation through the session writer; concurrent login, rotation and logout win.
Equal, older or unverified heads remain unresolved. Successful recovery reports
adoption and then clears the matching pending marker, never an upload acknowledgement.

See [Communicator ownership and rollout](communicator.md#central-sync-ownership-cxx-0973).

### Explicit interrupted-upload recovery

`cdx auth-reconcile` inspects the bound account and pending/local generations without upload, startup sync or a new provider lease. `cdx auth-reconcile --accept-server` deliberately adopts verified same-account server credentials on a secure host after saving an exact private local backup. Native changes, logout, active children and changed marker bytes remain protected. Inactive expired session IDs are omitted for account-scoped readback; unverified, absent or changed bindings stay fenced. The result is server adoption, never an acknowledgement of the interrupted upload. See [the recovery contract](communicator.md) for limitations and backup handling.

## Native process stop (cxx 0.9.85)

Managed native launches expose a launch-scoped stop capability only after their owned child starts. Live Topology can request TERM followed by KILL after five seconds. The wrapper signals only its own child or owned process group, never an inherited terminal process group, and reports exit only after Wait. The same channel works during a model turn. Old servers disable this optional polling with 404; old wrappers offer no native capability. See [native control endpoints](interface-api.md#live-topology-endpoints) for identity, recovery and receipt semantics.


## Current model policy

Engines → **Current models → Only current models** is an independent switch for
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
`model_catalog` lists current available launch choices. Enforcement requires
cxx 0.9.94 or newer and the next successful configuration sync. Offline starts
use the last valid signed configuration. Running sessions, their native model
changes and direct provider binaries outside managed entrypoints are unchanged.

Managed portal shutdown closes the local broker, then sends the terminal report
with one four-second remote budget shared by retries. The terminal report also
closes the relay; there is no preceding close-heartbeat request. An explicit
`agent_session_finished` response means the session already ended remotely and
needs no warning. Other conflicts and transport failures remain errors. Error
codes are read from both top-level and nested API envelopes.

### macOS background worker domain (cxx 0.9.102)

The shared cxx worker installs new LaunchAgents in `user/<uid>` with `LimitLoadToSessionType` including `Background` and `Aqua`. This permits SSH-only operation without a GUI login. An existing loaded GUI job is retained for upgrades, status and removal; an existing user-domain job takes precedence. Routine ensures do not kill an unchanged running job. Changed deployments wait up to 15 seconds for bootout to deregister the previous job before bootstrap.

## Session scope coordination (protocol 1)

See [Session scopes, rooms and resource claims](agent-coordination.md) for the
automatic host/project check-in, room APIs, claim lifecycle, engine parity, grouped
agent graph, migration 0078 and rollout/rollback contract. cxx 0.9.103 introduces
`agent_context_get/update`, `agent_room_list/read/send` (since 2026-11-20 `agent_room_send` is a compatibility alias of `agent_chat_send` and `agent_room_read` returns membership and claim events only), and
`resource_claim_acquire/status/release` on the session-bound cxx-agent MCP server.
The feature starts disabled and never grants permission for the reserved action.

### Shared room chat (cxx 0.9.104)

`agent_chat_list`, `agent_chat_read` and `agent_chat_send` expose the same member-authorized shared groups, conferences and project/host conversations for all four engines. Keep `client_request_id` stable on retries; `reply_to` is the shared event UUID. Agent contributions do not wake peers. Only explicit operator recipient requests start answer rounds. Room file upload/get accepts `room_id`; unsent uploads remain author-private. See [Shared conversations](agent-chat.md#shared-conversations-in-agents--chats) for lifecycle, permission and delivery semantics.

## Peer backlog presentations (cxx 0.9.110)

Receivers advertise `capabilities.peer_batch_v1: true` alongside `queue_delivery_v1`.
With `CXX_PEER_BATCH_V1_ENABLED=true` (default), this negotiates full-content batching
independently of the opt-in preview digest flag and its host allowlist. Older receivers
retain their previous behavior. Set the new flag to `false` and recreate the API to
roll back this presentation policy.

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
Unpresented canceled/expired presentations or policy rollback restore eligible originals;
accepted or uncertain presentations never replay them. A receiver already running an
older wrapper must reconnect with cxx 0.9.110 to negotiate this behavior. Browser/OS
notification totals remain client-specific; the bound is on peer continuation deliveries.

## Account quota lifecycle (cxx 0.9.112)

`quota_get` on cxx-agent reports the current lifecycle's bound provider account, short/long usage, reset, freshness and effective quota policy. Check before heavy workloads and large delegations. Start a new managed lifecycle through the updated wrapper to supply the verified provider lease binding; older sessions return unavailable. Engine defaults and complete account overrides configure warnings and short/long auto-resume independently. PayG/unlimited suppresses quota actions, including existing startup blocks. A quota warning only requests a checkpoint. Confirmed quota interruptions use existing Watchdog recovery for the same native transcript on persistent hosts, with bounded retries and no fresh-session fallback. Native subagent restoration depends on the native parent's resume implementation; no independent helpers are spawned. See [API contract](interface-api.md#account-quota-warnings-and-reset-recovery-cxx-09112).

## Workflow clarification (cxx 0.9.114)

cdx advertises `workflow_protocol_version: 2` through the shared native bridge.
New runs remain pending for freely defined input questions and optional follow-ups.
The coordinator presents a saved summary, records explicit user approval of its
revision (or observes web approval), then starts execution. Answer changes invalidate
approval; recovery never bypasses it. Existing protocol-1 agents may still finish
historical runs with `preparation: null`. See [workflow contracts](workflows.md).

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
from cxx 0.9.234 `cxx agent listen` then says that the automatic receiver is active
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

## cxx 0.9.124 coordination and suspend recovery

All engines expose `agent_git_remote` and support `remote` FQDN/service resources as documented in [scope coordination](agent-coordination.md). The host BrowserOS toggle injects its local `http://127.0.0.1:9000/mcp` entry independently of fleet credentials for Codex, Claude, Grok and Kimi.

A new wrapper advertises `suspend_recovery_version:1`. For interactive sessions only, the server leaves an expired bridge nonterminal for up to 24 hours since its last heartbeat. Authentication and receives still refuse the expired bridge; active claims become uncertain normally. The intact supervising wrapper may re-register with its original host authentication and session credential, subject to current engine, address and binding checks. It never transfers a foreign binding or extends a mutation claim. A session the server closed as abandoned while its process lived (status `failed`, no close request, no reboot handoff, `interactive` or `execute`) answers bridge calls with `agent_session_finished` plus `ended_reason: "abandoned"`, `recovery: "reregister"`; from cxx 0.9.166 the wrapper re-registers with its original session credential and the server resumes that same lifecycle, address and name (a name lost after quarantine follows the rename rule above). A wrapper whose state stream keeps failing for 30 seconds probes over HTTP to learn this. Receive-plane binds (`cxx agent listen`, receivers) no longer drop `suspend_recovery_version`. Explicit finishes, operator closes and finished headless delivery turns stay terminal.
## Provider grant compatibility (cxx 0.9.127)

Signed connection-state configurations explicitly request connection ownership
when reserving a provider account. Legacy configurations retain renewable timed
grants. See [communicator.md](communicator.md) for attachment and compatibility
rules shared by all four engines.

### Native identity for fleet MCP

Managed Codex configuration allowlists `CXX_AGENT_PORTAL_SOCKET` through the fleet `cdx` MCP entry’s `env_vars`. The `cxx-agent` entry receives its private socket through launch overrides. Codex filters inherited subprocess environments, so relying on inheritance loses the native session identity and causes `git_director_owner_required`. The broker supplies the session credentials; bridge tokens stay out of model configuration. Existing launches need their fleet MCP adapter reloaded with the broker socket, or a normal managed session restart, to adopt the corrected environment.

With cxx 0.9.131, native claim/Git continuation follows the completed exact-transcript proof in `interface-api.md` (Explicit native lock continuation). Connection claims have no TTL; unknown outcomes cannot be renewed, Git merge grants are absolute, and resumed Git registrations require new merge permission.


### Communication acceptance reconciliation (cxx 0.9.133)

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

### GPT-6.1 Luna (unverified, live-catalog gated)

Registered 2026-10-29 on an operator report. The id `gpt-6.1-luna` follows the
6.1 Sol/Terra pattern but is not yet verified: the codex-cli 0.165.0 account
catalog fetched 2026-10-29T06:47Z and the 0.165.0 binary do not list it. Efforts
and default copy GPT-6 Luna; no CLI floor is claimed. Until verified it is
accepted for explicit fleet, host and profile authoring, but it is not a
latest-family target (latest-only keeps `gpt-6-luna`), not in `/v1/models`, not
in the Model Class Check table, and launchpads offer it only where the host's own
native catalog lists it. Verification is one registry edit (drop
`liveCatalogRequired`); that promotion makes latest-only fleets resolve
`gpt-6-luna`/`gpt-5.6-luna` to it, as GPT-6.1 Terra did for its family.

### GPT-6.1 Terra native availability

`gpt-6.1-terra` requires Codex CLI **0.159.0** or newer ([OpenAI models reference](https://learn.chatgpt.com/docs/models), checked 2026-10-26). Native catalog entries optionally carry `min_cli_version`; absent fields remain compatible and introduce no minimum for other/custom IDs. This requirement is separate from gateway API capabilities, runner pins and the fleet-wide Codex 0.125.0 floor.

Fleet authoring remains possible before host provisioning. Strict host config delivery checks effective root/profile models after host overrides and latest-family mapping against the reported installed version. Explicit Terra overrides reject old or unreported versions with upgrade guidance. Signed bootstrap/config baking remains available and omits incompatible catalog choices while preserving the configured selection. Older wrappers do not provide the new explicit-argv guard and should be upgraded for that coverage.

cxx 0.9.137 checks the actual installed native version for launchpad and managed Codex model/profile selections, including older signed catalogs without the optional field. An unavailable configured/default selection stays visible and cannot silently fall back. Installation, update, cron version reporting, sync-only recovery, help and diagnostics remain available. Model changes inside an already running native TUI remain owned by Codex.

## External task supervision (cxx 0.9.139)

Peer `supervisor_model` metadata is labeled `supervisor_model_scope: "launch_configuration"`;
it does not track native `/model` switches (Codex, Claude, Grok and Kimi).

`agent_accept(message_id, claim_id)` adopts an already-read, authorized queued
peer request/task through the current native receiver during an operator turn.
Keep the claim UUID unchanged on retry. It preserves FIFO and all admission
checks, refuses schedules and other in-flight deliveries, and never launches a
second executor. Adoption is not completion: finish with an explicit task result.
When the target is not claimable, the tool names the blocker the server reports
(`deliveries/claim` → `blocked`) and the step that clears it: a held
informational delivery of this session needs `agent_listen` once, held work
needs its `agent_task_result`, earlier queued work comes first; only those,
retry backoff and an armed reboot handoff are retried with the same
`message_id` and `claim_id`. Terminal reasons (expired, canceled, wrong kind,
already accepted) say so instead. An older server sends no reason and the
generic "not currently claimable" text stays.

See [Fleet task supervisor](agent-supervisor.md) for the disabled-by-default fleet
switch, `agent_work_state`, durable dependencies and bounded same-session recovery.
Applies equally to Codex, Claude, Grok and Kimi; native resume stays engine-specific.

### Resource claim reconnect waiting (cxx 0.9.147)

The shared MCP client waits up to two minutes (acquire: within its 25-second
call budget) for the broker's explicit pre-dispatch
`503 native_attachment_unavailable` rejection of claim operations, retaining
request IDs and respecting cancellation. From cxx 0.9.234 an acquire still refused
at the deadline returns `retryable: true`, `not_sent: true` and its
`client_request_id`, not `claim_outcome_unknown`. No generic mutation replay
is added. Existing MCP processes require an updated client to adopt the change.
See [claim reconnect waiting](agent-coordination.md#claim-reconnect-waiting-cxx-09147).

### Local durable project files and bootstrap reconciliation

`cxx project file put SLUG FILE --json` (also `cdx project file put`) reads a regular
local file directly, uploads through the existing host-authenticated MCP
`project_file_upsert`, and checks the returned decoded size and SHA-256. Output
contains metadata only. `--stored-name`, `--description`, `--mime-type` and
`--engine codex|claude|grok|kimi` are optional. The 4 MiB decoded project-file limit
applies; the same stored name is replaced. An uncertain receipt requires inspecting
`project_files` before a retry; the command never automatically repeats an overwrite.

`cxx project file get SLUG STORED_NAME --output FILE [--overwrite] [--engine ...] [--json]`
(also `cdx`/`clx`/`cgx`/`ckx project file get`) is the download counterpart: it reads
the file through the existing MCP `project_file_read` (one whole-body read, no
`offset`/`limit`, because a windowed read slices a text body by bytes and can cut a
multi-byte character), decodes it by `content_encoding` (`base64` or `utf8`), and
verifies the decoded size and the server's `content_sha256` before anything is
published. The bytes are written to a temporary file in the target directory, synced,
and moved into place (hard link without `--overwrite`, so a file that appeared in the
meantime is never replaced; rename with it). An existing `FILE` is refused unless
`--overwrite` (same rule as `cxx transfer get`); on any mismatch nothing is written.
Output (`--json` or text) is metadata only: project, stored name, absolute output
path, size and SHA-256. It is read-only on the server, so a failed attempt can simply
be repeated.

### Local secret store from a file or stdin (cxx 0.9.210)

`cxx secret store SLUG --file PATH` or `COMMAND | cxx secret store SLUG --stdin`
(also `cdx`/`clx`/`cgx`/`ckx secret store`) saves a fleet credential without its
value passing through model context: the wrapper reads a regular file or stdin and
calls the existing host-authenticated MCP `secret_store`, so the same ownership rules
apply (create a new slug, rotate only one this host created). `--name`,
`--description`, repeatable `--tag`, `--engine codex|claude|grok|kimi` and `--json`
are optional; an omitted field is not sent, so a rotation keeps the stored name,
description and tags. The value is sent byte for byte, including a trailing newline
(pipe with `printf '%s'`, not `echo`). It must be non-empty valid UTF-8 of at most
1 MiB, checked before any network use: binary material such as a DER key is
base64-encoded first, because JSON would silently replace invalid bytes. Output and
`--json` carry only slug, name, status (`created`, `rotated` or `unchanged`), byte
count and `owned_by_you`; there is no value digest, for the reason the store keeps
none (a digest of a chosen password is offline-crackable). Server diagnostics are
bounded and any echo of the value is redacted. Because storing an identical value
again reports `unchanged`, an uncertain outcome may be retried with the same command.

### Local command with fleet secrets in its environment (cxx 0.9.220)

`cxx secret exec --env NAME=SLUG [--env NAME=SLUG]... -- COMMAND [ARGS...]` (also
`cdx`/`clx`/`cgx`/`ckx secret exec`) runs a local command with fleet credentials in
its environment without any value passing through model context. The wrapper reads
each slug through the existing host-authenticated MCP `secret_get`, so the same
module switch and visibility apply and every read writes the same `secret.read`
audit row, once per distinct slug however many names use it. It then replaces its
own process with `COMMAND` (`execve`, no shell and no child): the command keeps the
process ID, the standard streams and the rest of the environment, so its exit
status is its own and signals reach it directly, including an uncatchable kill
from a harness timeout. The wrapper prints nothing on success, and a value is never
written to stdout, stderr, a file or an argument.

- `NAME` must match `[A-Za-z_][A-Za-z0-9_]*` and may be given once. A secret is a
  single value: there is no field selector, and because slugs may contain dots,
  `--env KEY=ops.release.key` names the slug `ops.release.key`.
- A `NAME` already present in the environment, even empty, is refused before
  anything is read. `--overwrite-env` replaces it; the command then sees exactly one
  entry for that name.
- Order of work: parse, resolve `COMMAND` on `PATH`, check the names, read every
  secret, then start. A failed or malformed read of any slug starts nothing, so the
  command never runs with part of its environment, and a mistyped command costs no
  audited read.
- Diagnostics go to stderr with the prefix `cxx secret exec:` and carry only fixed
  wording plus the server's structured error code and message. Reply text that is
  not understood is never quoted, because it may be the text that holds the value.
- Exit status is `COMMAND`'s own once it started. Otherwise 125 means nothing was
  started (usage, configuration, a refused name, a failed read), 126 that `COMMAND`
  exists but cannot be executed (including an environment the kernel rejects as too
  large: Linux caps one variable at 128 KiB), and 127 that it was not found.
- Values with a NUL byte are refused, since an environment string ends there.
  There is no stdin delivery; a command that reads a credential from stdin takes it
  from the variable (`sh -c 'printf %s "$KEY" | gpg --import'`, written by the
  caller, who never sees the value).
- `--engine codex|claude|grok|kimi` selects the signed host configuration, as for
  `secret store`. Windows cannot replace a process and reports that with status 125.

The command, and anything it starts, can read and print its environment: the value
stays out of model context only as long as the command does not echo it. Shell
tracing (`set -x`) and `env` dumps in the command remain the caller's to avoid.

A `/sync/bootstrap` 422 that specifically reports an unreported CLI version triggers
one installed-native-version probe, `/cron/report`, and one identical bootstrap
retry. Healthy hidden boots retain their probe-free path. Unresolved validation
refusals retain the server explanation and do not become an offline launch fallback.
Idempotent session `/finish` receipts may retry a communicator unknown-outcome once
within the existing shutdown budget; native execution and other writes are not replayed.


## Optional emulated short quota (cxx 0.9.150)

Providers → Usage limits offers an engine-specific emulation switch, 5h/8h fixed
windows, pause/continue advice or hard stop, and a separate server-resume switch.
Both switches default off. The budget is the proportional share of weekly allowance
per provider account across hosts, only when native short quota is absent. No
weekly evidence means unavailable; stale data permits work. Native windows retain
priority. The wrapper labels synthetic rows `emulated 5h`/`emulated 8h` and retains
server observation freshness. Hard stop is enforced by server admission, including
VIP hosts, while current turns finish. Server resume offers only held follow-up
work in the original native session, using the existing receiver/relay. With resume
off use Retry held work in delivery history. See the
[API contract](interface-api.md#emulated-short-quotas-cxx-09150) for settings,
failure behavior and exact-session safeguards.


## Managed command output filtering

See [RTK integration](rtk.md) for fleet/host controls, per-session disabling,
local recall retention, engine adapters and deployment acceptance. Policy and
observed adapter readiness are separate; changes apply to new launches.


## Safe command discovery and operation feedback (cxx 0.9.172)

Wrapper-owned command help (`-h`/`--help`, including nested command groups) returns success before configuration, authentication, service or privilege checks. Argument-free actions reject unexpected positional arguments; a help request never authorizes an uninstall, logout or portal relay closure. Native engine help retains its existing passthrough grammar. Housekeeping pin/unpin rejects the unsupported `--dry-run` combination before changing protection and returns structured receipts with `--json`; suspended Grok reaping also preserves JSON output. Empty model catalogs remain visible as unavailable, and compact launchers retain the active recovery notice.

## Installer and maintenance error reporting (cxx 0.9.175)

The installer distinguishes **engine maintenance** (CLI updates and configuration sync) from native CLI **availability**. An available CLI may accompany `INCOMPLETE` maintenance. Host-name failures identify the machine and configured host, explain how to check/correct the identity, and preserve full repair commands in minimal or redirected logs. The host identity guard still blocks mismatched hosts. See [installer diagnostics](OVERVIEW.md#installer-and-maintenance-diagnostics-cxx-09175) for recovery and conditional retry hints.

Persona links (cxx 0.9.222): after an engine change the assignment refresh adds the `cdx`/`clx`/`cgx`/`ckx` links of newly assigned engines and removes those of retired ones (only links that resolve to this cxx) in every directory that holds them; an unwritable directory is reported as a "Persona links" doctor warning with the repair commands. See [communicator.md → Persona links](communicator.md#persona-links-cxx-09222).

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

From cxx 0.9.177:

Codex background installation prefers the official GNU CLI and code-mode-host
release assets when available and runnable, falling back to the musl pair.
Same-version musl installations are eligible for replacement.

The persistent selection receipt, 24-hour fallback recheck, failure backoff,
explicit-update retry, overrides and live-session retention follow the shared
[Linux engine libc selection contract](OVERVIEW.md#linux-engine-libc-selection).
Local status/update output reports the selected variant and reason.


## Native speech input policy

`GET /admin/speech-input` reads the global default and all four engine overrides.
`POST /admin/speech-input/:target` accepts `{ "enabled": true|false }` for `global`; engine targets also accept `null` to inherit. Global defaults to on. Engine overrides win. Settings require settings.read/settings.manage. Changes apply after sync to new launches and never begin recording.

Claude 2.1.92+ projects `voice.enabled` while preserving other voice settings; it requires a Claude.ai account and a local microphone. Grok 1.0.75+ projects `ui.voice_keybind_enabled`; disabling the shortcut does not disable `/voice`. Codex supports `/voice` conversations but has no verified central toggle in 0.167.2; removed flags are not written. Kimi has no verified native speech support. Unsupported control is reported separately from requested policy.


## Complete Codex packages and Voice (cxx 0.9.181+)

The managed background installer selects the exact official
`codex-package-<target>.tar.gz` from the requested release, preserving
`bin/codex`, its code-mode/exec-server companions, `codex-package.json`,
`codex-path/` and `codex-resources/voice/` (including libraries, plugins and
licenses). New launches use the physical `bin/codex` path: flattening the
archive or copying the Voice helper beside a standalone CLI does not satisfy
Codex's package detection. GNU package preference and musl fallback use the
existing libc selection policy. When a release publishes packages, missing
platform packages fail closed rather than falling back to stripped binaries.
Releases with no full packages retain the standalone installer. Explicit
`CDX_CODEX_BIN` overrides are never replaced. The installer can resolve Windows
packages (`*-pc-windows-msvc`, `bin/codex.exe` layout); Windows is not a
supported platform yet.

Before publication, the installer verifies the GitHub release asset SHA-256,
package version/target/layout, Voice manifest identity and every listed file
hash. Archive extraction rejects links, special files, duplicate members and
unsafe paths, with a 2 GiB expansion and 4096-entry limit. Space checks reserve
the complete expansion plus archive with existing cleanup-first behavior.
The CLI version, code-mode host execution and Voice helper build identity
are probed, followed by the bounded same-build control handshake and native
GStreamer/plugin initialization. The helper is closed and reaped; no transport
or audio-device request is sent, so installation never starts a microphone or
contacts the Voice backend.
GitHub's digest protects transport integrity; it is not an independent
attestation of a compromised release.

A local package file-size inventory and required Voice files participate in
maintenance health checks. Old binary-only installs and missing/truncated
resources trigger fresh staging even at the identical Codex version. The
cache changes only after verification; failed stages are removed and existing
sessions retain their old prefix until normal protected cleanup can reclaim it.
Health checks do not rehash all binaries on every sync and do not prove device
access or backend connectivity.

Linux Voice requires a usable glibc runtime. An official musl CLI package can
include a GNU Voice helper; a pure musl host can still use the CLI, but the
installer skips the GNU helper execution probe there. Audio devices and a
working Voice backend remain runtime prerequisites. `/voice` (or F8) starts
Voice and `/voice settings` selects a voice; installation and sync never begin
recording. The existing global speech policy does not add a native Codex
Voice disable flag.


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
proven idle boundary, `unsupported` means no negotiated native insertion, and
`after_turn_only` describes Kimi's hook lane. Check `immediate_next_action`.
During active work, `agent_wait(conversation_id)` reads known-conversation
coordination without finishing the accepted task. Otherwise yield at a natural
safe boundary, retaining the original work claim. An MCP tool boundary, listen,
or reconnect does not reset the immediate-delivery budget.
