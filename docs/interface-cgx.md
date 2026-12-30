# cgx — Grok Build fleet wrapper

`cxx doctor` checks the local PATH commands without loading signed config,
contacting the API or starting background services. Its report states that
scope and points to the installed `cdx`/`clx`/`cgx`/`ckx doctor` (all four when
none is on PATH) for API reachability, TLS trust and sync. Run
`cxx codex|claude|grok|kimi doctor` for full engine diagnostics; it includes a
Launchers row and suggests the local repair.

A recognized transition script (`INSTALL_MODE=shim` or
`INSTALL_CONTEXT=transition`) embeds installation-time keys and fails with HTTP
401 after host key rotation. Update, cron and startup alias reconciliation
publish `cxx` first and replace such a script for the selected engine with a link
to the current artifact when the sibling `cxx` resolves to it; `cxx doctor --fix`
does the same repair by hand. Custom launchers and other installations are
preserved.

Host bootstrap and shared installers check disk space and inodes on every write
filesystem, try safe existing engine-store cleanup on shortage, then recheck.
Large writes share a per-user installer lock; existing CLI launches remain
available. Capacity failure keeps the previously selected CLI and reports the
path and required/available space. See
[budgets, cleanup boundaries and concurrency](OVERVIEW.md#host-installation-space-checks).

Linux `cgx workload run --memory 8GiB [--wait 5m] -- command` shares the same
cooperative per-user memory pool as `cxx`, `cdx` and `clx`. `workload status|hold|resume`
and explicit uncertain-reservation release operate locally without native startup.
See [job memory admission](workload-admission.md) for scope, reserve, cgroup and child-lifetime rules.

Native startup and exit separate unique managed sessions from transport leases,
show an engine by connection-type matrix and the Communicator owner origin/PID
with current client counts, from bounded local-only observations. Pending launch
admission recovers before required state attachment, retaining the original
identity and safe rejection diagnostics. See
[statistics and admission](communicator.md#native-session-statistics).

Shared communicator sync deadlines follow the same content-owner election as
execution. Each private Grok broker keeps its auth deadline, while only the
selected live content owner schedules shared home content. See
[idle sync scheduling](communicator.md#idle-sync-scheduling).

Shared HTTP calls refuse cross-origin authenticated redirects and oversized JSON
documents. Update downloads send host keys only to the exact orchestrator origin
and reject HTTPS downgrades. A broken explicit engine config makes host-wide
`cxx sync` fail while the other installed engines still run. See the
[shared HTTP contract](wrapper-v2-architecture.md#shared-http-trust-and-replay-cxx-09138).

## Sender-selected delivery timing

Informational messaging accepts `delivery_timing: immediate | after_turn` (default
`after_turn`). Grok uses the non-cancelling native interjection extension and a
correlated actor event for explicit immediate updates. It never substitutes
`sendNow: true`, cancellation, or an external parallel turn. If the original turn
ends in the race, Grok may queue its own sequential fallback. Admission is not
proof of consumption or reading. At the end of the turn the receiver finishes an
insertion that `updates.jsonl` shows was given to the model; without that record it
stays held, and ordinary mail waits behind it. See [the shared timing contract](agent-messaging-timing.md)
for capability, uncertainty, ordering and work-admission limits.

## Native agent transport selection

Managed `grok agent` requires an explicit supported transport. Omitted mode is
native headless mode and is refused before configuration or auth admission, just
like explicit `agent headless`. For an ACP stdio client use
`cxx native grok -- agent --no-leader stdio`; options and opaque option values are
preserved. The wrapper does not silently turn headless mode into stdio.

## Local content cache

Signed `communicator_cache_protocol: 3` serves valid content hits directly from
communicator RAM, without server confirmation. Public loaded Skills/config may
remain available offline; private Knowledge/project reads require a coherent
connection. Each new native launch still obtains live engine-specific
auth/account admission, and Grok's server stays the sole refresher. See the
[current communicator contract](communicator.md#local-content-ram-cache-protocol-3).

With `communicator_cache_protocol: 2` (or an owner that only offers it) every
selected content/Skill/auth read obtains a fresh
[server confirmation](communicator.md#server-confirmed-ram-cache-protocol-2);
a failed content confirmation blocks a new native launch. A client checks the
owner's cache capability before dispatch and, against an owner without it,
obtains the same proof directly over authenticated HTTPS. Missing receipts after
dispatch never trigger a second admission attempt.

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

Grok: compaction sends no signal and `SessionStart` carries no `source`, so every
`SessionStart` (`cxx agent native-session`) of a session with a plan role counts
as a resume: the brief is recorded with a new context epoch and rides the next
`cxx-agent` tool result. Grok has no poll hook: a later plan change arrives
through `agent_self` and the server's plan notices only. The hook prints nothing, because Grok's `SessionStart`
output contract has not been captured from a real session.

## Smart queue delivery v1

Native receivers negotiate an opt-in catch-up digest and a coordination lane
while accepted work remains held. Send/reply accept explicit `delivery_class`,
`coalesce_key`, and `related_work_id`. Read digest pages with `agent_digest_get`
and fetch any original marked `content_omitted` with `agent_message_get`. `related_work_id` must name work previously sent to the recipient of
this message (otherwise 404 `agent_messaging_message_not_found`); name third-party
work in `content` or forward it with `agent_send` `forward_message_id` instead. Calls, conferences, task results and operator messages remain full.
Work IDs and auth/admission fences are preserved. The server flag defaults off;
see [Smart queue](smart-queue.md) for limits, canary setup and rollback.

Operator access to agent sessions requires a console account or its paired
Android device (the console Agents page, `cxx portal` commands); session settings and
remote-session controls are in the console Agents page.

## Native shutdown

Cancellation interrupts control-state socket setup, including the HTTP upgrade
and initial snapshot, so native-control and account-worker joins do not wait for
the 15-second handshake deadline after native exit.
Remote session finalization retains its separate four-second retry budget; this
is not a promise that all shutdown work completes within four seconds.

Clean exits keep the session-level control attachment alive through the terminal
receipt, avoiding a connection-loss reconciliation before finalization. The
native-instance attachment still ends with the native process; the local broker
is closed and ordinary bridge requests are canceled before the receipt is sent.
The remaining session attachment closes after either success or failure.

Account release returns after the communicator's local release journal has been
durably written. The communicator retries until the server
acknowledges; shell return proves the durable handoff, not that remote release
has already completed. If journaling is unavailable or fails, the wrapper keeps
the synchronous release request and its five-second budget. Managed session
finalization still awaits its own terminal response.

Interactive exit first stops and joins the private leader, then finalizes the
managed session, releases the account lease and removes the private runtime.
These steps retain the leader's auth and claim protection until its native work
has stopped. The native leader itself takes about two seconds to exit after
SIGTERM or SIGINT; that delay is separate from the wrapper's remote finalization
budget.

Native launches and help forward SIGINT, SIGTERM and SIGHUP as catchable
signals, allowing ten seconds for cleanup before forced termination. Exit
status uses the shell convention `128 + signal`. Headless children, the Codex
app-server receiver and the Grok private leader own process groups whose
remaining members are terminated on completion. Interactive children retain
the terminal foreground group; forced escalation targets their direct child.
User stops finish as `user_stop`, while genuine crashes and an already reported
hang or capacity failure keep their own recovery classification.

## Per-host instructions

The managed `~/.grok/AGENTS.md` gets the same optional per-host suffix as Codex and Claude: text stored in `hosts.agents_extra` (admin `PUT /admin/hosts/{id}/agents-extra`, ≤ 32 KiB) is appended after the managed blocks under `## Host-specific instructions (<fqdn>)`. The served digest covers it, so the next content sync rewrites the file; hosts without it receive an unchanged document. API contract: [interface-api.md](interface-api.md).

## Fleet commit preferences

Managed AGENTS.md carries the fleet's short/long commit preference and AI attribution setting from the Git merges page, independently of Director, MCP and Skills activation. Defaults: a subject-only message and no automatic AI markers/co-authors. Long adds change/reason and relevant verification; attribution adds one `AI-Assisted-By: Grok` trailer after a blank line, also in short mode. Git author/committer and commit/push authorization remain unchanged; explicit operator instructions take precedence. The next content sync/launch refreshes the document hash; active sessions may retain previous guidance, and explicit blank generation mode suppresses managed rules. API contract: [Fleet commit preferences](interface-api.md#fleet-commit-preferences).

## Private leader diagnostics

Managed interactive starts write background leader stderr to a unique mode-0600
file under `~/.cgx/state/leader-logs/`, instead of sharing the native TUI
terminal. Each file holds at most 1 MiB; overflow starts a new chunk, and files
remain available after runtime cleanup. `cgx doctor` prints the directory;
startup failures and observed unexpected leader failures name the specific file.
Every leader exit with an error appends one `cgx:` line to its log: either
`exited unexpectedly` (reported on stderr) or `stopped with the session
(<cause>)` when cgx itself was ending the session (not reported as a leader
failure). When cgx ends a running native Grok without a signal (fatal auth
status, accepted portal stop) and Grok exits cleanly, stderr says `cgx: native
Grok stopped: <cause>`; `native Grok failed to start` is reserved for a failed
process start, and `agent portal cleanup failed` carries its error. The orphan
reaper removes logs nobody holds open after 3 days when empty and 14 days
otherwise (see Orphan reaper). Native tool results, foreground stderr, custom
leaders and headless output are unaffected. Treat a native tool's structured ACP
result, not trace text drawn over the terminal, as the evidence of what a tool
call did.

## Native names in Android

The automatic receiver reads Grok `sessions/*/<bound native ID>/summary.json` naming metadata (`title`, then `generated_title`), with a matching `info.id`; custom `GROK_HOME` is honored. Changes are sent as encrypted, idempotent `session_named` events on its 15-second heartbeat. Failed reports retry the original ID/payload and do not disable reception. The metadata reader does not derive titles from transcript text. On its first turn, before its first response (including question-only or do-not-act-yet turns), fleet guidance tells the AI to call the session-bound `agent_session_name` tool with a concise name in the operator’s language; its atomic set-if-missing mode preserves known native or AI names. Android displays the latest name above host and working directory; the API exposes it only with transcript permission.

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
login/logout retains the existing central auth protections; native Claude/Grok
install/update/upgrade is refused so the fleet pin cannot be bypassed, and
`clx update` / `cgx update` remains the managed update path.

Native and wrapper starts share account leases, auth lifecycle, session-bound
MCP tools and one local connection runtime. Interactive delivery uses Codex App
Server queues, Claude MCP Channels or Grok ACP. Tools-only headless runs and
unsupported/custom native endpoints never advertise an inbound receiver merely
because MCP is configured. Existing Engine/Fleet switches and native permissions
remain authoritative; queue admission and successful work results are separate.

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

`cgx` is the Grok persona of the shared signed `cxx` binary. Installations may
enable any nonempty subset of Codex, Claude, Grok, and Kimi. `cdx`, `clx`, `cgx`, and `ckx`
are relative aliases to the same binary; explicit invocation is `cxx grok …`.
The wrapper maintains engine-specific auth, config, versions, locks, and leases.
Grok uses the shared Skills, instruction, MCP, project, memory, secrets, and
messaging surfaces with `engine=grok` / `X-Engine: grok`.

Working secrets are shared across Codex, Claude, Grok and Kimi. `X-Engine` remains
part of the secret read audit and creation provenance, but never restricts
visibility.

## CLI surface

| Subcommand | Purpose |
|---|---|
| `run` (default) | One Grok session after the shared [startup update recovery](interface-cdx.md#startup-update-recovery) check: managed sync, `/auth` (with the insecure-host approval box when interactive), a leased subscription account, an isolated private runtime and leader. A held sync lock pauses content sync for this launch instead of refusing it. A missing native CLI is installed in the foreground first. See [wrapper error messages](interface-cdx.md#wrapper-error-messages) for recovery guidance. |
| `resume [UUID or title]` | `run --resume …`; native history lives in the shared sessions root. |
| `sync` / `auth-sync` | Converge `~/.grok/AGENTS.md`, owned `config.toml` paths, native skills under `~/.grok/skills`, host users and peer engine configs without launching. Exit 1 on a failed managed write or an unreachable server. |
| `status` / `--status` | Installation, version, API and subscription-auth health. Exit 1 when the result is red. An answered auth error (for example `grok_login_required`) keeps `api=ok`. |
| `doctor` / `--doctor` | The status card plus a doctor report: paths, native CLI vs fleet target, `config.toml` parse and owned keys, managed `AGENTS.md`, native skill drift, auth, `/auth` latency, disk, cron and session environment. Never reads or changes credentials; exit 1 on any failed check. |
| `login [retry]` | Native subscription device login in a throwaway home, uploaded to the central owner; `retry` re-sends a protected pending login within 24 hours. |
| `logout` | Erase the pending sign-in. |
| `accounts [list\|add\|use]` | Grok account pool: `list [--json]`, `add` (isolated device login enrolled with `enroll: true`), `use <id\|auto>` (every running interactive launch switches live while live switching is on, see [Several Grok subscriptions](#several-grok-subscriptions-and-live-switching); otherwise the next launch). See [Account pool commands](interface-cdx.md#account-pool-commands-cdx-cgx-ckx). |
| `update` / `--update` / `-U` | Wrapper self-update (downgrade- and loop-guarded), then the server's target Grok CLI, shell alias, observed-version report and content sync. The CLI is reinstalled only when its version differs from the target. Every self-update also reports its phases (`started`, `downloaded`, `verified`, `swapped`, or `failed` with a reason) to `POST /host/cxx-update/report`, best effort: a report that cannot be delivered never delays or fails the update, and builds before this change send none (the console shows its Update steps only for hosts that report). |
| `cron [install\|remove\|run]` / `--cron …` | Manage or run the host-wide `cxx cron` schedule. The coordinator's per-engine Grok tick runs the same maintenance as `update` without forcing a CLI reinstall, reports versions even when content sync fails, and prints one `cron: …` result line. |
| `uninstall` / `--uninstall` | Refuse a multi-user host without root or passwordless sudo; best-effort server delete; then remove fleet skills, owned config keys, the managed `AGENTS.md` (only if unchanged), the memory reminder, pending login, signed config and the private Grok installs. An already absent private install counts as removed. An active private executable, held installer lock, redirected store path or filesystem error is reported. Shared cxx aliases and cron are removed only on a confirmed server result. Native history and unwrapped credentials stay; see [What stays](USAGE.md#uninstall--decommission-a-host) of the user's settings. |
| `auth-upload-auto` | Accepted no-op for shared callers: managed Grok runtimes hold no canonical refresh token to upload. |
| `auth-reconcile` | Refused before configuration or network work: Grok credentials are server-owned; explicit local recovery is supported only by Codex and Claude. |
| `help` / `--wrapper-help` | Wrapper help. Native help (`cgx --help`, `cgx help`, `cgx mcp --help`) goes straight to the native CLI without a lease or sync. |

Both explicit updates and maintenance ticks report the actual installed Grok CLI
before requesting version-gated configuration, which also repairs a stale server
version after an external installation when updates are disabled; the offered
target is never reported as an installed version. The report retry runs before
sync. Report and content/auth failures remain independently
visible and fail the command; a failed report does not claim confirmed delivery.

Flags: `-W`/`--wrapper-version` (the shared version block with the signing-key line),
`--config FILE`, `--skip-boot`/`--silent`/`--no-banner`, `--minimal-output`,
`--allow-concurrent-sync` (write managed content even while another cgx lifecycle
holds the lock, like cdx), `-4`, `--debug`/`--verbose`, `--execute PROMPT`.
Launches refuse when the baked host FQDN does not match the hostname
(`GROK_ALLOW_FQDN_MISMATCH=1` overrides). A launch whose `/auth` host engine set differs from the
baked one requests background maintenance immediately, so an engine an operator
enabled or disabled is provisioned on this launch (cdx parity). Maintenance appends `alias grok='cgx'` to
existing `~/.bashrc`/`~/.zshrc`, as cdx and clx do for their engines. A
development build (version `dev`) queues no launch-time maintenance and never installs,
repoints or retires the shared `cxx-agent` worker unit automatically (cdx parity).

### Native argument boundaries

Managed native dispatch recognizes global options before subcommands, including
`--debug login` / `--debug-file FILE update`; authentication remains centrally
owned and install/update/upgrade remain fleet-managed. Command-looking option
values stay values. Dispatch, headless detection, identity rules, startup
preferences and workspace capture share required/optional value boundaries,
short/long aliases, attached/equal forms and `--`. In particular `-p`, `--single`
and `--print` take an optional prompt value (a following non-flag word or a bare
`-` is the prompt; a following flag such as `-p --always-approve` is a flag), `--system-prompt-file <PATH>` takes an opaque required value, and
`-r` / `--resume`, `--fork` and `-w` / `--worktree` have optional values. Comma-separated permission/tool lists take one argv value.
An explicit resume UUID may follow global options; a title, picker or fork does
not prove continuity with an existing native session. `--fork [ID_OR_TITLE]`,
`--fork-session` and a resume with `--worktree` (native forks the source into a
new session there) start with their own launch identity, never the source's. Native help and version
requests bypass signed config, account leasing, sync and private-runtime starts.

From Grok 1.0.91, consecutive positional words following an initial prompt
word remain prompt text. For example `grok explain logout` stays interactive.
An intervening option opens a new command boundary, so
`grok explain --debug logout` selects the managed logout command. When launch
arguments would dispatch differently, cxx checks the selected executable's
version before auth dispatch; a 1.0.89 host keeps its one-prompt grammar. If the
executable cannot report its version for an ambiguous invocation, the wrapper
requests an unambiguous prompt or command.

`--fork [ID_OR_TITLE]` exists from Grok 1.0.113. `grok --fork ID login` is the
managed login, `grok --fork ID worker start` is refused like `grok worker start`,
and `grok --fork login` forks the session named `login`. The wrapper reads the
flag this way on every host without a version check: 1.0.112 and older refuse
`--fork` as an unexpected argument whatever follows it, so no launch they accept
changes meaning.

The utility/service value grammar covers
agent-leader Cursor-worker settings, worker PID/controller fields, clone redirect
and branch, worktree list/GC and `salvage --out`, MCP
transport/scope/environment/header, session list limits and trace output. Aliases use their command scope: MCP `-s` is scope while
root `-s` remains session identity; export `-c` is clipboard while root `-c`
continues a session. Controller `--pool` and update `--version` require values;
worker/start `--pool` remains optional. Required values that look like `--help`,
`--version`, `--resume`, auth or service commands remain data, so they cannot
bypass signed config or the existing service refusal. Attached/equal forms and
`--` preserve these boundaries.

Worker options of `[leader] worker` and its `start|status|stop|controller`
commands: `--data-dir <DIR>` and `--mcp-tool-timeout <SERVER[/TOOL]=SECONDS>`
require a value, `--wait [<SECONDS>]` takes an optional one, and controller adds
required `--warm-idle <COUNT>`, so `--data-dir worker` stays a directory value.
`--system-prompt <PROMPT_OR_PATH>` (a file's text, or the value itself) and
`--system-prompt-override <PROMPT>` are separate options with one opaque value
each. `plugin marketplace add --git-ref <ref>` and `plugin marketplace list
--format <format>` require values only below those subcommands. The subcommand
tree includes `mcp enable|disable|doctor|list-tools|login`,
`plugin update|enable|disable|details|validate|tag`, `plugin marketplace update`,
`worktree db rebuild|stats|path`, `doctor fix` and `memory clear`. Native
login/logout grammar accepts root `--system-prompt <VALUE>` and the hidden root
booleans `--show-thinking` and `--stream-partial-output`.

The pinned native help corpora (`testdata/grok-1.0.70-help.json`, 84 paths,
`testdata/grok-1.0.100-help.json` and `testdata/grok-1.0.116-help.json`, 86 paths
each; 1.0.116 differs from 1.0.100 only in the root `--fork` option and the
`worktree rm --force` help text)
cover value declarations. The opt-in `NATIVE_GROK_ORACLE` check picks the newest
corpus not newer than the binary and probes only `--help`, without starting a
leader, worker, login or inference request. Hidden Cursor-compatibility root
options that native accepts and ignores (`--min-version <VERSION>`,
`--statsig-overrides <…>`) are not modelled.

Before central auth routing removes root session options, native login/logout
checks structural option names/value boundaries and the command's trailing
arguments. Unknown leading flags and unsupported logout arguments are refused,
so invalid native argv cannot clear a pending login. Supported global diagnostic
options are retained; a native version request never routes into auth cleanup.
The native CLI retains semantic config/provider validation.

Native `--add-dir DIR` keeps a required, opaque
value across dispatch, auth, identity and model-policy readers. Native worker
options retain their own required or optional boundaries, including
`--pool [NAME]`; option values named `login`, `worker` or flags stay data.

Public `worker`, `cursor-worker`, `agent serve`, `agent leader`, `agent headless` commands
and explicit external `--leader-socket` targets are refused before configuration/auth work. A persistent Cursor worker or an
existing external leader/relay cannot inherit this launch's private leased-account
broker, session identity and teardown. Native `--help` remains available;
normal managed sessions retain their wrapper-owned private leader. No public
worker registration or background service is enabled by this support boundary.

The same boundary covers:

- `leader worker …` ("Run the same commands as `grok worker`") is refused like
  `worker`. `leader list|info|kill`, a
  `leader --debug-file worker list` value and `leader worker --help` are unchanged.
- Native install/update/upgrade is refused whatever its options are. `update
  --version <VERSION>` installs that version natively; only a root `--version`
  before any subcommand (native prints it before parsing the rest, so
  `--version update` is a version request) or the `version` command passes
  through. The refusal applies to native entry and to `cgx run update …` /
  `cgx install` alike, before signed config, leasing or a native exec.
- `setup` (with or without `--json`) is refused: it fetches organization managed
  configuration with the leased account and installs it into the managed
  session's private home, which is discarded at exit. Organization managed
  configuration is host-owned (see [native config scopes](NATIVE_CONFIG_SCOPES.md));
  install it with vendor tooling outside managed sessions.
- `mcp login <NAME>` (Grok 1.0.94+) is refused for the same reason: it stores
  the MCP server's browser sign-in in `mcp_credentials.json`, which lives in the
  discarded private home and is never carried into or out of a managed session.
  The refusal runs before signed config or leasing for native entry and `cgx
  run`/`cgx mcp …`; `mcp login --help`, `mcp list-tools`, `mcp doctor` and an
  option value spelled `login` (`mcp add --env login …`) are unchanged. MCP
  OAuth started inside a session (`/mcps`) has the same pre-existing
  limitation, and the TUI hint "Please run: grok mcp login <name>" leads here;
  authenticate such servers with `headers` or `headers_helper`.
- Native sign-in requests are refused with `cgx login` guidance: hidden root
  `--force-login` ("show the login screen even when credentials are already
  available"), root `--oauth` (it only selects the native login method) and
  `agent --reauth` / `----reauthenticate`. Managed auth is server-owned and
  supplied through `cxx grok-auth`; a native login would write a second
  credential into the discarded private home. `grok login --oauth` keeps its
  existing route to `cgx login`, and option values spelled like these flags stay
  values.
- Only `run` argv is classified. `cgx --execute` words are a prompt passed
  through `--prompt-file`, so a prompt such as `worker start` or `setup` is not
  refused as a native command.

## Emergency mode

`cxx emergency grok [--] [native arguments]` (or `cgx emergency [--] [native arguments]`) execs the plain native `grok` with
no Iris involvement on secure hosts (verified `cgx.json` with
`host.secure=true`; otherwise exit 1). Gate and environment scrubbing match
[Codex emergency mode](interface-cdx.md#emergency-mode). Grok
credentials are server-owned and normally projected into a private leased
`GROK_HOME`, which emergency mode does not create, so it requires a native login:
`$GROK_HOME/auth.json` (default `~/.grok/auth.json`) must exist, else it exits 1
before launching. The binary comes from `CGX_GROK_BIN`, the read-only
`~/.cgx/state/grok-bin` cache, `$GROK_HOME/bin/grok`, then `grok` on `PATH`.

## Bare `cxx` launchpad

On an attended terminal, `cxx` with no arguments opens the engine/model/effort
picker described in `docs/interface-cdx.md` ("Bare `cxx` launchpad"), including
its card presentation,
`CXX_REDUCED_MOTION=1`, `NO_COLOR` and minimal output. Its launch is
`cgx run --model M --reasoning-effort E`, so the boot card stays, and `c` adds
`--continue`. Grok has no interactive session picker, because its bare `--resume`
takes the latest session, so `r` is not offered. `d` saves the selected Grok
model and reasoning effort as the central fleet default and stays in the
selector; the Grok context-window setting is preserved, any active
Grok-assigned host may save, and host overrides keep precedence. The weekly usage
notice shows `week --` for Grok in the compact layout and `usage not reported`
on its card: the wrapper has no weekly quota observation.

## Launch picker

The web console's launch-picker setting (fleet default, per-host override;
`cgx launch-picker` prints it), `--pick` and `--no-pick` open the Grok model
cross (model clouds in the nebula) before an interactive `cgx` launch; contract and bypass rules in
`docs/interface-cdx.md` ("Launch picker"). The choice starts as
`cgx run --model M --reasoning-effort E`, so the boot card stays.

## Native CLI and installation

The supported baseline is official Grok Build **1.0.50**. Linux and macOS on
amd64 and arm64 use exact-version official npm native packages
`@xai-official/grok-{linux-x64,linux-arm64,darwin-x64,darwin-arm64}`. The installer
verifies sha512 `dist.integrity` before extracting only `package/bin/grok.br` and
decoding Brotli. It does not run npm lifecycle scripts. A verified private CLI
lives below `~/.cxx/engines/grok`; the store keeps exactly the selected version,
and an older one is removed once no running process uses it.
Grok's native self-updater is disabled for managed processes.

Version 1.0.50 is the native settings floor (`ui.timestamps` requires it), not a
target. With no stored fleet target the server follows the latest released
Grok Build (`latest`: npm `@xai-official/grok`, same one-hour cache as Claude
Code). While no release is cached the floor is served. An exact fleet lock or
host pin still wins (`POST /admin/grok/version`; selecting Latest stores
`latest` and clears the lock). A stored fleet target, global lock or host pin
below the floor stays stored, but API snapshots and the wrapper installer
resolve the effective target to at least 1.0.50. The version settings page displays
this minimum. A launch with an already installed older binary fails before
config sync or account leasing and names `cgx update` (or a supported
`CGX_GROK_BIN`) as the remedy. Update policy and explicit binary overrides
remain respected; diagnostics such as native `--version` still work.

During a launch, the early settings compatibility check and final native launch
check reuse a successful version probe for direct ELF/Mach-O binaries while the executable's identity, size,
permissions and modification time remain unchanged. A replacement or newly
installed binary is probed again. The boot card uses the admitted version rather
than starting another native process; no version evidence survives the launch.
Script launchers retain both compatibility probes because their delegated binary
can change independently. Account admission, identity confirmation and private
leader readiness still run.

On API startup, the verified four-platform `cxx` matrix publishes the same
wrapper version, Linux checksum, and download URL for all four engines.
Runner health is recorded independently for Grok, so a failure in another
engine does not mark a healthy Grok runner unavailable.

`cgx update` checks for offered wrapper releases through the shared verified
binary updater.

During `cgx update` and scheduled maintenance, `/cron/check` can omit
the native target when it returns `no_update`. The wrapper retains a supported
installed version and uses its minimum only to repair a missing or unsupported
CLI. An explicit `update` needs a concrete target. A lower supported version
can be selected by an exact pin. A disabled update or an operator-supplied
binary path skips native installation. Linux may reconcile the libc variant of
the retained release.

`CGX_CONFIG_PATH` selects the signed wrapper JSON config. Native CLI configuration
uses `~/.grok/config.toml`: `[models].default` and
`[models].default_reasoning_effort`, `[model."<id>"].context_window`,
`[ui].permission_mode`, plus
`[mcp_servers.cgx]`. The subscription catalog (live `/v1/models`) defaults to
`grok-4.7` / `high`; `grok-4.7`, `grok-4.7-build-fast` and
`grok-4.6` support `low`, `medium`, `high`, `xhigh`, and `grok-4.5` supports `low`,
`medium`, `high`. All offer 256,000- and 500,000-token windows, with 256,000
as the provider default. This catalog describes native
supported IDs; subscription entitlement still depends on the provider. Codex
lane/profile settings and Claude artifact settings do not apply.

*New sessions* under **Engines → Grok** saves the context window immediately through
`/admin/model-defaults/grok`. The canonical `context_window` setting renders
only the effective model's native `context_window` field, after host model
overrides. The existing model catalog and all other native model fields remain
intact. The wrapper treats the dotted model ID as one key in `owned_paths`, so
switching the default model prunes only the unchanged, previously managed
window; user-authored sibling fields and subsequent local edits are preserved.
The default applies to new sessions after the next sync; `/context-window`
continues to select a session-local size. The native field is documented in
[xAI's settings reference](https://docs.grok.com/build/settings/reference#modelid);
a `context_window` override selects the default from `context_windows`.

The fleet security posture projects onto Grok the way it projects onto Claude:
the autonomy axis selects `[ui].permission_mode` (`default` for levels 0–2,
`auto` for Standard, `always-approve` at the top of the scale, capped while any
axis is restrictive), rendered as an owned path so a user-authored mode returns
when the posture stops claiming it. Grok's kernel sandbox (`[sandbox].profile`)
is deliberately not derived: its interplay with the isolated managed runtime is
unverified and Grok runs unsandboxed when a profile cannot be applied; the
enforcement report lists it under `not_enforced`.

## Native configuration maintenance

The config API accepts `settings.native_settings`, a JSON object with the native
`config.toml` table shape. The Grok validator preserves documented fields through
save, read, host rendering and wrapper sync. This includes tool settings,
subagents, plugins, goals, memory, native command/HTTP hooks, notification hooks,
and built-in or command status lines. Features are configured only when an
operator supplies them; support does not turn experimental features on.

The field/type registry matches Grok Build **1.0.116** (audited 2026-12-25);
version-specific fields are listed in the
[1.0.88](#grok-1088-user-settings) to [1.0.116](#grok-10116-settings)
sections below. The [public source reference](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md)
is supplemented by the matching bundled configuration, hooks and status-line guides and
[current settings reference](https://docs.grok.com/build/settings/reference).
The existing native floor remains Grok Build 1.0.50, including the
`ui.timestamps` setting. `pager.toml`, custom
`sandbox.toml` profiles and enterprise `requirements.toml` are separate files;
this interface edits the user `config.toml` partial only.

Unknown keys, wrong types/enums, deprecated per-model `reasoning_effort` and
`supports_reasoning_effort`, `ui.approval_mode`, `ui.ui_theme`, and
`ui.show_timestamps` produce a 422 with the offending setting path. The message
names the current replacement. The shell inheritance enum is `core|all|none`;
model notices require string `text`, optional string `label`, and
`severity=info|warning|critical`. Status lines require a `type`; command rows also
require a nonempty command, and built-in rows validate segment names and reject
command-only refresh timers. Native disabled aliases `off|none|hidden` are accepted.

Permission rules (`permission.rules`) require `action = "allow"|"deny"|"ask"`.
Optional `tool` accepts `any`, `bash`, `edit`, `read`, `grep`, `mcp`, `webfetch`,
`websearch`, `agent_message` or its native alias `agentmessage`; omission keeps
the native `any` default. Optional `pattern` is a string, and optional
`pattern_mode` is `glob` or `domain` (native default `glob`). Values are
case-sensitive. The existing native JSON editor supports adding, changing and
removing ordered rule arrays, owned as the exact `permission.rules` value.
Preview/store reject malformed rules and unknown rule fields with a 422 and
the rule index, including inside `version_overrides`; Grok would otherwise
skip invalid rules while exiting successfully, or ignore unknown fields.
Invalid stored snapshots remain readable with `validation_error` for explicit
correction; neither rules nor their historical body/hash are silently rewritten.
No permission defaults or modes are enabled automatically.

Sources: Grok Build `inspect --json` permission loaded/skipped diagnostics, the
[permission value types](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-config-types/src/permission.rs)
and [permissions guide](https://docs.grok.com/build/features/permissions).

The following fixed user tables are also validated, including applicable version
layers. Map names remain literal, including
dots; only documented maps admit arbitrary inner names. The existing JSON editor
can preview/save/change/remove these values. Unknown fields, wrong types and
values the native consumer would silently clamp receive indexed 422 errors;
stored invalid snapshots remain visible for correction.

| Native table | Validated contract |
| --- | --- |
| `auth_provider.<name>` | Nonblank `command`; optional string-array `args`, string `cwd`, nonnegative integer `token_ttl_secs`, integer `timeout_secs` 1–600. Omitted `args` uses the native shell; explicit `[]` uses direct exec. TTL 0–60 remains valid, but native warns and runs the helper before every turn. |
| `model_providers.<name>` | Optional string URL/key/auth-provider fields, string or string-array `env_key`, `api_backend=chat_completions|responses|messages`, string maps `extra_headers`, `query_params`, `env_http_headers`, optional inline `auth` as above, nonnegative integer `context_window`, positive integer `context_windows[]` and `max_request_bytes`. Missing fields stay inherited. |
| `marketplace.sources[]` | Required string `name`; string `git` or `path`, optional string `branch`. When both sources are present native chooses Git; branch applies only to Git. No repository is fetched during validation. |
| `model.<id>.reasoning_efforts[]` | Strings, tables, or a mixed array. Values are case-insensitive `none|minimal|low|medium|high|xhigh|max`; a table requires `value`, with optional strings `id`, `label`, `description` and optional boolean `default`. Native derives missing labels/IDs; no defaults are persisted. |
| `model.<id>.context_windows` | Positive safe integer token counts, including custom/BYOK windows such as 100000. The structured subscription model/context controls retain their existing allowlist. |
| `mcp_servers.<name>.setup` | Exactly one `fields[]` entry with string `id`, string `label`, `type=select`, optional boolean `required`, optional string `default`, and nonempty `options[]` of string `label`/`value` pairs. Optional `variables` (alias `values`, one spelling only) maps names to `{from, map}`: `from` names that field and `map` is a string map. User selections remain native-owned; no preferences or connections are fabricated. |
| `tools.zdr_video_output_s3` | Nonblank `bucket`, `endpoint`, `region` and `read_write` credential strings `access_key_id`/`secret_access_key`; optional `read_only` requires the same string fields, but native intentionally falls back to read-write credentials when either is blank. Optional string `key_prefix`; `expires_secs` at least 480 (native raises smaller values). |
| `worktree.auto_gc` | Optional booleans `enabled`, `dry_run`, `include_orphan_snapshots`, `include_rebuild`; `max_age_secs` 3600–7776000, `min_interval_secs`/`rebuild_min_interval_secs` 60–604800. `max_age_by_kind` accepts only `session|ab|pool|fork|manual|subagent`, each with age seconds in the same range, native unsigned integer strings, or case-insensitive `never`. |

Native unsigned integers are limited to JavaScript safe integers in this JSON
interface. No setting above is enabled or filled in by validation. Auth helpers,
MCP processes, marketplace downloads, GC and video/S3 operations are not executed.
Managed subscription auth, refresh ownership, endpoints and private leader remain
on their existing channels; conditional model/MCP overrides remain rejected.

Source contracts: official `xai-org/grok-build` commit
`2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8`, particularly
[`AuthProviderConfig`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-config-types/src/auth_provider.rs),
[`ModelProviderConfig`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/agent/model_providers.rs),
[`ReasoningEffortOption`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-sampling-types/src/types.rs),
[`McpSetupConfig` and resolution](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-config/src/mcp_server_config.rs),
[`S3 configuration`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-tools/src/implementations/grok_build/video_gen/mod.rs),
and [`worktree GC`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-fast-worktree/src/auto_gc.rs).
The string/mixed effort and context-window list forms need no version above the
1.0.50 floor. Validation does not establish external provider, MCP or storage
availability.

`memory.embedding`, `initial_injection`, `search`, `session` and `watcher`, plus
`memory_v2.automatic_dream_enabled`, `capture_enabled`,
`capture_status_enabled`, `file_writes_enabled`, `manual_dream_enabled` and
`rollout` no longer exist natively; input with those exact paths gets a 422 that
points to `memory.enabled`. Stored settings carry none of them, nor invalid
shell-inheritance values, status-line shapes, notices or built-in segments.
Unknown custom siblings stay visible as validation errors instead of being
silently removed. A stored `content`/`sha256` pair can still describe an older
body until the next normal save; host rendering and validation previews use the
current settings. The `model.<id>.6.api_key` registry path is rejected;
documented `model.<id>.api_key` is supported. `features.tool_search` is not
accepted: the web reference and the native consumer disagree (native inspect
reports an unknown field).

Accepted, among others: `keys.vim` (`off|nav`; `all` from 1.0.71),
diagnostics/error reporting, web UI endpoint, current opt-in feature switches,
memory daily token cap, model vision and boolean/integer compaction headers,
image/video endpoint credentials, command-hook argument arrays, and
program-status notification strings/tables. `compactions_remaining` integers are
0–255; `daily_token_cap` is at least 1,000,000. These settings remain absent
until an operator configures them. Literal model names do not affect
feature-version detection.

Fields with their first release: `features.send_feedback_tool`,
`ui.single_ctrl_c_quit`, `keys.vim = "all"` and the hook handler field
`failClosed` (1.0.71); `managed_mcps.allow_external_auth` and
`ui.multiline_default` (1.0.73); `features.request_compression`,
`features.resume_pagination`, `model.<id>.interjection_reply_nudge`,
`ui.at_picker_outside_workspace` and `workflows.runtime = "node"|"deno"`
(1.0.74); `features.daemon_feedback_drafts` (1.0.76); and
`ui.kitty_keyboard = "auto"|"query"` (1.0.77). All are booleans unless an enum is
shown. `send_feedback_tool`, `daemon_feedback_drafts` and `workflows.runtime`
act on the daemon route only, and `allow_external_auth` needs a non-xAI sign-in
that managed subscription sessions do not use; they are accepted but have no
effect elsewhere. Native hooks also read `fail_closed` and Claude's `onFailure`
on a handler; the TOML editor rejects both and names `failClosed`.
Still rejected on purpose: `experiments`, `cursor_worker.*` (including
`engine` and `any_repo`), and requirements-only keys such as `features.writeback`,
`features.image_edit`, `fail_closed`, `ui.disable_bypass_permissions_mode` and
`allow_hosted_models` (unknown in user `config.toml`).

Numeric values that Grok would otherwise silently clamp are validated too. New input receives HTTP 422 with the setting
path and inclusive range instead of saving a different effective value:

| Native setting | Accepted range |
| --- | --- |
| `memory_v2.batch_dream_max_run_secs` | 60–3600 |
| `memory_v2.batch_dream_max_calls_per_batch` | 2–16 |
| `memory_v2.batch_dream_max_batch_note_bytes` | 16384–262144 |
| `prompt_suggestions.max_output_tokens` | 16–256 |
| `long_reasoning_reminder.tokens` | integer 100–200000 |
| `long_reasoning_reminder.delay` | integer 0–10 |
| `models.subagent_rate_limit_max_attempts` | 0–64; above 32 requires 1.0.113 |
| `model.<id>.subagent_rate_limit_max_attempts` | 0–64; above 32 requires 1.0.113 |
| `model.<id>.auto_compact_threshold_percent` | integer 0–100 |

The same checks apply inside supported `version_overrides` layers. Native
number fields retain their documented numeric type; integer-only fields reject
fractions. No default is inserted and opaque custom model IDs remain unchanged.
Existing out-of-range snapshots are not rewritten: the config GET returns their
authored settings and stored body/hash with `validation_error`, so the
operator can correct them through the existing JSON editor and revision guard.
Preview and store reject the invalid value until corrected. Source: the
bundled `26-config-reference.md` listed above.

New input rejects ineffective `ui.simple_mode` and `memory_v2.compact_index_enabled`,
and directs retired Vim/density keys to `keys.vim` / `ui.tool_call_density`.

Native `experiments` patches remain outside this user-default editor: their
per-machine assignments and dismissal state are a separate rollout mechanism,
and their late model/update arms could bypass fleet ownership. `worker` and
`cursor_worker` settings are rejected explicitly because independent Cursor
worker services do not share the managed auth/session/receiver lifecycle.

New fields raise the required reported version only when configured: command
hook args/program status require 1.0.63, inherited worktree approvals 1.0.67,
Vim keys 1.0.68 (`all` 1.0.71), additions without a proven earlier introduction
1.0.70, and the fields listed above their first release (1.0.71–1.0.77).
False and empty values count. Version overrides are checked when applicable to
the observed host; a future layer does not block an older host that skips it.
Run `cgx update` or `cgx cron run` to install/report before retrying gated sync;
update and version-report routes remain available. No base installer floor changes.

Omit absent values; TOML has no `null`.

Native custom/BYOK `model.<id>.context_window` values accept any positive safe
integer token count, including 128,000. The subscription catalog's 256,000/500,000
allowlist applies only to its exact supported model IDs, not to opaque custom
names. Fleet model/context controls still select subscription models. Custom
definition siblings survive save, edit and withdrawal; invalid counts remain
visible through corrective admin reads and are rejected by preview/store.
Source: bundled `26-config-reference.md`, `model.<id>.context_window`.

Model and effort belong to the structured controls: native `models.default` and
`models.default_reasoning_effort` are rejected with the corresponding control
path. An explicit structured context window takes precedence over the selected
model's native window; otherwise that native value or the catalog default is
used during rendering. Native windows and `ui.permission_mode` are never copied
into persisted structured settings, so later native edits and deletions remain
effective. Host overrides and security posture take precedence; other per-model
fields survive. The subscription model catalog validates the effective default.
Native MCP definitions join the normal managed injection path, including
`bearer_token_file`, OAuth configuration and per-tool timeouts; fleet entries
replace conflicting names. The runtime's subscription auth provider, private
leader, update policy and disabled cross-engine MCP imports remain owned by the
fleet; incompatible native settings are rejected instead of silently ignored.

Native `version_overrides` accept validated version bounds and ordinary native
patches. Conditional model, posture and MCP changes are rejected because those
layers would bypass the corresponding fleet controls.

Native updater policy is fleet-owned. Besides `cli.auto_update = true`, root and
version-override layers reject `cli.channel`, custom `cli.channels.<name>`,
`cli.minimum_version`,
`cli.maximum_version`, `cli.npm_registry` and `cli.installer` (managed launches
never run the native updater) and `cli.required_minimum_version` /
`cli.required_maximum_version` (a bound outside the fleet target would make every
managed launch refuse to start). `compat.claude|codex|cursor.sessions` is
rejected as inert: the bundled compat guide documents it as staged with no
consumer. Stored settings carry none of these paths.

`features.zdr_access_enabled` does not exist from 1.0.64 on but still works on
the 1.0.50 baseline, so it stays accepted and stored. Host sync refuses it, naming the
observed version, for a host that reports 1.0.64 or newer when the key is at the
root or in a layer applicable to that version. Unreported hosts are not blocked
by this check. To keep it for older hosts, move it into a layer with
`maximum_version = "1.0.63"`, which newer hosts skip.

`owned_paths` remains a string array. Existing paths keep their dotted encoding;
ambiguous nested paths use `json:["model","grok-4.7","extra_headers","X.Team"]`.
This encoding requires **cxx 0.9.66**; host rendering rejects it for older or
unreported wrapper versions with an update-first message. Sync prunes only an
unchanged previously owned value and preserves user-authored siblings.

## Skills

Grok Build loads `~/.grok/skills/<name>/SKILL.md` natively, with the same
frontmatter Claude Code uses. `/sync/bootstrap` for `engine=grok` returns
`grok_skills`, the complete live set of shared and Grok-scoped Skills, and cgx
installs it exactly like clx installs native fallback `claude_skills`: every bundle is verified
against its advertised digest (including auxiliary files), staged and swapped in
atomically; ownership is recorded in `~/.cgx/state/skills.json`; only
manifest-owned directories are pruned, stripped or replaced; a directory the
manifest does not own is the user's and is never adopted; drift withholds the
digest so the next sync restores the bundle. Skill failures warn on the startup
card and never block a launch. The served Grok instructions point at the native
directory and at the `skill-manager` Skill for Skill management, so agents use
the orchestrator MCP Skill tools rather than native `/create-skill`. On hosts
that also run clx, Grok's Claude compatibility scan sees `~/.claude/skills` too;
both carry the same names, so Grok deduplicates them.

Explicit Grok host provisioning creates these fleet defaults when no Grok
client-config row exists, activating the managed MCP feature context. Concurrent
provisioning and config saves serialize before creating a row; an existing
operator-authored policy is preserved. Reading defaults remains read-only.

## Quota-aware provider choice

An interactive `cgx` start can keep its engine or choose
another eligible provider when its pool is under quota pressure. “Remember
today” applies only to later `cgx` starts on this computer, until local
midnight. A switch opens a fresh session after the source lease is released.
`cgx run --quota-choice-reset` clears the saved choices of all four aliases.
See the [selection and quota rules](interface-api.md#provider-quota-recommendation).

## Subscription usage in the dashboard

Overview and Accounts show the official Grok Build billing reading per account:
percentage used, provider-defined weekly/monthly period and reset, shared-pool
scope, and the reading time. The API worker polls `/v1/billing?format=credits`
on `cli-chat-proxy.grok.com` every five minutes via the existing fenced auth
owner. `grok_usage_snapshots` keeps the latest reading and attempt status. Paused,
removed, merged, and fleet-disabled accounts are not polled.

A failed request keeps the last reading and marks it stale; missing data stays
unknown, never 0%. Monthly or untyped periods are not labelled weekly. cgx
startup, status, and doctor print that stored reading when `grok_usage.resets_at`
is still in the future, as the same bar-and-reset row cdx and clx use
(`weekly  38%  ━━━━──────  reset 20 days`; plain output `quota | weekly=38% |
reset=20 days`). With a fresh reading and `grok_usage.starts_at`, the bar
also marks elapsed time and colors usage beyond it amber. A day or more is
shown in whole days. Under a day the row keeps hours and minutes. A missing
percent falls back to the text note (`weekly; resets in 20
days`) instead of printing 0%. A missing,
unparseable, or already passed reset keeps `Subscription quota usage is
unavailable.` This does not enable quota hard-fail, automatic purchasing, or
an extra provider call from the wrapper; the server balances the pool by this
reading (see below). An answer carrying `quota_pool` (more than one account)
also lists every account under the bar. The list uses the clx/cdx rows (see `docs/interface-clx.md` → *Pools on the card, `status`,
`doctor` and the statusline*). The bound account is the leased one, even when
the `/auth` answer predates the lease. A Grok launch that cannot switch live
(headless, `--no-leader`, live switching off) keeps any emulated-budget
"pause" suggestion, because its run stays on its account; Kimi keeps it
too. A server that computes quota pace adds a dim `Pace: <line>` under the account rows and `pace | verdict=… | <line>` in the minimal form (see `docs/interface-clx.md` → *Quota pace*). Grok pace always uses the window average (no stored history), so its confidence is low. The
provider-owned billing endpoint may change; source
contract: [official CLI billing handler](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/extensions/billing.rs).

## Several Grok subscriptions and live switching

The server balances Grok accounts by their billing reading and can move a
running interactive launch to another subscription. Live switching is on by
default. An operator turns it off with
`account_live_switch_grok` = `0` (`POST /admin/accounts/live-switch/grok`, `{live_switch: false}`);
an unset key reads as on, and a session still moves only when every lease of its scope states `switch_modes`.

- **Scope per launch.** An interactive launch under the wrapper's private
  leader leases with its own scope (`sha256("grok-rt:" + runtime dir)`),
  because its private home is its credential directory. Concurrent launches
  are therefore balanced and switched independently, also with the setting
  off. Headless, `--no-leader` and `--leader-socket` runs keep the home
  scope and switch at the next launch only. They advertise no switch mode.
- **Scoring.** `current_window.used_percent` scores as the pool's long
  window: a passed reset or a missing reading is unknown, never 0 %. Only a
  weekly period counts as the weekly window; a monthly one scores without
  that label. Accounts on one unified budget (`shared`) read the same share,
  so the policy finds no headroom by moving between them.
- **Target rule.** A switch goes only to an equal or higher plan (Free <
  Premium < SuperGrok < SuperGrok Heavy). An unknown plan, or one not read
  successfully within 24 hours, allows the move.
- **Write.** The launch can switch live; its lease states
  `switch_modes: ["live"]` only once the switch supervisor runs under the
  private leader (the acquire carries no modes, the running supervisor
  restates the lease with them, a failed statement is repeated by the
  heartbeat; a launch whose leader did not come up on the switcher's socket
  claims nothing). The launch acquires with `switch_modes_pending: true` and, against a server with `modes_restate`, states the modes with the
  side-effect-free `POST /auth/sessions/modes` instead of a repeat acquire, so
  no restatement refreshes or releases the Grok projection. The write is one atomic replacement of
  `auth.json` (temporary file, fsync, rename) with the runtime's memory
  moved only after it, so a failure leaves the old account whole; the
  leader adopts in place and no process restarts. At an all-idle
  leader roster (every resident session and subagent `idle` for 4 s, read
  over the leader's ACP socket), the wrapper takes native's
  `auth.json.lock` without blocking (at most 2 s), then the broker lock,
  checks that the roster is still idle and that the access token on disk is
  the one it confirmed, commits, and writes the target's access-only
  projection (`create_time` = now, mode 0600). The leader hot-swaps the whole
  credential, profile included, within its 1 s debounce. The server stays
  the single refresher; no refresh token reaches the host. The broker
  answers 503 while the binding names another account than the projection
  on disk, so native never pairs one account's profile with another's
  bearer. The readiness watch is stopped across the commit and restarted on
  the new binding.
- **Target proof (server).** The server renews the target's
  login before it moves the binding and refuses a target whose login is not
  proven; either answers 409 `account_switch_target_unavailable` with the
  request withdrawn (`withdrawn: target_unproven` or `target_unavailable`),
  which the supervisor drops (*Refused commits* below). Nothing moved, so
  the launch stays on its account and the credentials on disk stay as they
  are (interface-api.md → *Account switch safety*).
- **Adoption.** A written file is not the leader's hot-swap.
  The switch (and a repair) completes, clears the repair flag and runs its
  done step only when the leader confirms: the wrapper asks
  `_x.ai/auth/getBearerToken` on the leader's ACP socket (for up to 5 s, the
  watcher debounces 1 s), keeps only the sha256 of the answer and compares it
  with the written account's lineage (the digest on disk and the ones the
  broker issued since). Until then the repair flag stays and the supervisor
  asks again. The confirmation is reported with the proposed
  `POST /auth/sessions/adopted {engine: "grok", session_id, account_id,
  binding_generation, evidence: "principal"}`, once per binding; a server
  without the route (404 `Route not found`, or 405) is not asked again by the
  launch. The method name and reply shape are unverified against a released
  build (`docs/reports/multi-account-grok.md`, step 0 P12): a leader that
  refuses the method or answers in an unknown shape is not asked again, the
  switch completes on the write, a warning says that native
  adoption is unconfirmed, and no adoption is reported.
- **Refused commits.** A commit refused with 409
  `account_switch_target_unavailable` (also when the target's login is not
  proven right now: the server withdraws the request and says
  `withdrawn: target_unproven`), `account_switch_target_unproven` (the code
  of an explicit switch request refused for the same reason),
  `account_switch_stale`, `account_switch_unsupported_engine`, or with 401,
  drops the directive: the launch keeps its account and does not retry; an
  unchanged repeat of the same request (same `requested_at`) is not armed
  again for five minutes; a request issued again arms at once.
- **Repair.** A committed switch whose write did not land is retried at every
  gate and, after about five minutes, reported as `credential_write:
  unfinished`. Repair state is per launch; the shared repair flag of the home
  is not used.
- **A failed report is kept.** When the report of a quota
  refusal hits a short server outage (a 503, a restart), it is not lost: the
  launch's broker keeps it as one observation (`X-Cxx-Watchdog-Observation`,
  stored 0600 under `~/.cxx/receipts/<server>/watchdog-observations/`) and
  sends it again until the server acknowledges it; at exit Finish carries
  the newest unacknowledged one. A report whose account binding moved in
  between is dropped by a server without `failure_account_v1`, which charges
  the session's current account; a server with it gets the replay stamped with the binding the turn ran on (`observation_id`,
  `account_id`, `binding_generation`). Details: `docs/interface-clx.md` → *Failure reports survive a
  failed upload*.
- **Quota producer.** A root-session `StopFailure` with `error: rate_limit`
  whose text names used-up credits (`ran out of credits`, `out of credits`,
  `spending-limit`, `spending limit`, `usage limit`) sends `quota_limit:
  true`. Plain 429 throttling and 503/529 capacity (`at capacity`,
  `overloaded`) stay `capacity`. With live switching on, the server marks the
  account exhausted until its reset and moves the scope; a reading after the
  reset ends the marker. Either way the refusal is recorded as
  a quota stop (`agent_quota_stops`, proof `quota_limit`; **Accounts →
  Sessions stopped at a usage limit**). A live cgx session with its receiver attached can be continued from
  there once (`continue`, through the quota-switch watchdog); under the manual
  account policy with live switching on, the resume asks for the switch of the
  stopped launch's own scope (its provider lease), not of another launch on
  the same account. An ended session needs a resident daemon or `cgx resume
  <id>`. The exact wording is not yet captured from a real exhausted
  SuperGrok account.
- **Rejected login.** The Grok hook shares Claude's
  classifier, so a `StopFailure` with `error: authentication_failed` is sent
  as `failure: auth` to a server with `failure_account_v1` (`blocked`
  otherwise). No real Grok payload of this kind has been captured yet.
- **Notice.** The server sends ACCOUNT/1 to the agent sessions of the
  switched launch (`agent_sessions.provider_session_id`, shared with Kimi).
- **Identity.** A login without a Grok `user_id` is refused with 409
  `account_identity_missing` whenever the pool has an attributed account or
  the login is an enrolment next to an existing account. It is never filed
  under the sole account. `cgx login` does not keep such a login for
  `cgx login retry`. An operator naming the account explicitly, and a pool
  of unattributed legacy accounts, keep the earlier rules.
- **Not verified with real subscriptions.** The hot-swap, history replay
  across accounts, account-bound caches in the private home and the exhaustion
  wording are still unchecked with two real subscriptions; the check is in
  `docs/reports/multi-account-grok.md` (step 0).

## Startup and checks

`cgx` prints the shared startup card before the native UI, with the effective
model/effort, installed and target versions, API/auth health, measured
content-sync outcomes, and the server's fleet sync activity. Actual native
model and effort options override the displayed settings. Grok quota usage
shows the stored billing-period reset when that reset is still in the future,
and stays unavailable otherwise. MCP connectivity remains unknown until probed;
an MCP configuration does not prove a healthy connection. Concurrent content
sync remains visibly paused rather than reporting success.

`status` and `doctor` show the same installation/auth metadata without claiming
that they synchronized skills or config. `--minimal` remains a native option
and also selects compact wrapper output; `status --minimal` and
`doctor --minimal-output` request compact checks. Silent/`--skip-boot` launches
retain banner/footer suppression. The configured terminal theme is respected.

Visible interactive launches use native `--no-alt-screen` so the startup card
remains in terminal scrollback instead of being hidden by the native alternate
screen. Native `--minimal` is passed through unchanged, while `--fullscreen`
still selects the native fullscreen layout within the inline terminal.
Headless and silent launches retain their existing terminal policy. The exit
footer uses the final session/auth outcome after private-runtime cleanup.

## Fleet engine suspension

An engine switched off fleet-wide (the switch at the top of its tab on the Engines page; server contract in
[interface-api.md → Engine master switches](interface-api.md#engine-master-switches)) is
*suspended*, never removed:

- `/auth` answers `403 engine_disabled` with `scope:"fleet"`; the wrapper refuses to launch with
  `Grok is disabled fleet-wide by the administrator.` (exit non-zero) and never falls back to
  cached credentials for it. A host-level removal (`scope:"host"`, or no scope from an older
  server) keeps its old handling and says `Grok is disabled for this host by the administrator.`
- The signed config still arrives (200) with `host.fleet_disabled_engines`; the coordinator keeps
  the config and the `cgx` alias, skips this engine's maintenance tick (no CLI update, no managed
  sync, no peer install) and runs no receiver or relay for it. Local credentials and the installed
  CLI are left alone, so sessions already running run out on their own.
- With the server unreachable, a locally suspended config refuses with the fleet message. A Grok
  launch always needs a fresh access projection from the server, so it cannot start offline. When
  `/auth` answers 200 again (switched back on), the launch proceeds and requests immediate
  maintenance so the coordinator re-bakes the config instead of waiting for the next maintenance run.
- `status` / `doctor` report `suspended (fleet)`.
- `cgx` also honours the API kill switch (`versions.api_disabled`), refusing with
  `Auth API disabled by administrator.` like `cdx`/`clx`. The heartbeat of a lease it already holds
  keeps working but returns `refresh_state:"suspended"`: the server no longer refreshes the Grok
  grant, so a running session ends when its access token expires.


## Console sign-in (not available yet)

**Accounts → Add account → Sign in here** reports Grok as `available: false`, `reason:
"not_available_yet"`. A console login would also need exactly one refresher,
which a dedicated device login provides, but no attended console run of
`grok login --device-auth` has been observed yet; seeding stays the one-time
command or Upload. See `docs/interface-api.md` → *Console provider sign-in*
and the engine-parity delta in `AGENTS.md`.

## Subscription auth and canonical ownership

Only modern xAI subscription OAuth is supported. `grok login --device-auth`
creates a native scope map in `~/.grok/auth.json`. The selected scope is
`https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828`; its credential contains
`auth_mode: "oidc"`, `key`, `refresh_token`, `create_time`, `expires_at`,
`oidc_issuer`, and `oidc_client_id`, with provider identity/profile metadata.
The native root is a scope map: adding `last_refresh` at that root breaks it.
A secure host retains a failed, newly created login seed in
`~/.cgx/state/pending-login.json` (mode `0600`) for at most 24 hours;
`cgx login retry` retries that explicit upload. Acceptance, logout, and uninstall
erase it, and background maintenance never uploads it. Insecure hosts erase
failed login seeds and require another `cgx login`. These seeds are distinct
from canonical refresh credentials and managed access-only sessions.

Legacy `web_login` credentials and metered xAI API keys require replacement with
a modern subscription login.

xAI rotates the refresh token on every refresh, so a login can have exactly one
refresher. The canonical login must therefore be a dedicated one the
orchestrator alone refreshes: `cgx login` and the admin seed command both run
`grok login --device-auth` in a throwaway `GROK_HOME` and erase it after upload.
Uploading an operator's live `~/.grok/auth.json` (a pasted admin upload, or the
seed command with `GROK_SEED_AUTH_PATH`) leaves two refreshers on one chain:
whichever refreshes second receives `invalid_grant`, and if that is the server
the account enters `login_required` fleet-wide. Only upload a login nothing else
will use.

### Key-bound (DPoP) sign-in stays off

Grok Build (from 1.0.94) has key-bound sign-in (`features.login_dpop`,
`GROK_LOGIN_DPOP`): the login file keeps a proof key and "a login already tied
to a key keeps it". When the cell is unset, `grok login` asks the remote gate
`grok_build_login_dpop_sign_in`, so a provider-side flip could change the login
without a CLI update. The central owner refreshes with a plain refresh grant and
hosts receive access-only projections, so a key-bound login can be neither
renewed nor projected. Therefore:

- Every managed native process gets `GROK_LOGIN_DPOP=0` and
  `GROK_LOGIN_DPOP_UPGRADE=0` (the latter is the undocumented 1.0.96+ upgrade of
  an existing login) through the wrapper's native environment: `cgx login`,
  `cgx login retry`, `cgx accounts add`, managed runs, and help/version
  passthrough. An inherited value is overwritten. The admin seed script sets
  both for its dedicated login. The `=0` form follows the bundled docs
  (`GROK_ASK_LOCAL_READS=0`); no attended key-bound login has been observed.
- `cgx login` refuses a fresh login in which any field whose name contains
  `dpop` (any depth, any scope) has a non-empty value, or which has
  `token_type: "DPoP"`, before upload: "key-bound (DPoP) Grok logins are not
  supported by central refresh; run cgx login again". An empty placeholder
  (`null`, `""`, `false`, `{}`, `[]`) is not binding and stays accepted. The
  seed path with `GROK_SEED_AUTH_PATH` cannot be pinned by environment; there
  the server refusal is the guard.
- Every server write of a Grok canonical (host, admin and seed upload,
  enrolment, refresh successor) refuses the same marker in the selected scope
  or as a root entry of the scope map with `422` and that message.
- `projectGrokAuth` removes every `dpop`-named field at any depth, root entries
  included, so even a canonical stored before this refusal never sends
  proof-key material to a host or runner.
- The owner refuses to refresh a stored key-bound canonical before anything is
  sent: the account moves to `login_required` with error code
  `key_bound_login`, and a new `cgx login` replaces it.

`GROK_SIGN_IN_CHOOSER` is deliberately not pinned: off opens Cursor's link, and
its interplay with `--device-auth` is unverified.

The standalone seed script requires Python 3 before starting login. A detached
cleanup helper is ready before private credentials are created and waits until
login/upload users exit, including after the launching process is killed. The
`GROK_SEED_AUTH_PATH` override remains caller-owned and is never removed.

Linux private cleanup helpers wait on a matching process's
pidfd after the inherited directory lease is released. They rescan after exit
to protect surviving users and descendants, rather than scanning `/proc` every
100 ms for the lifetime of an orphan leader. Kernels without pidfds and other
platforms use a one-second conservative fallback. A process still using the
private home continues to prevent deletion; elapsed time never authorizes cleanup.

The encrypted canonical envelope contains `last_refresh`, the complete
`grok_auth` scope map, `grok_scope`, and a derived `auths` bearer entry for
`cli-chat-proxy.grok.com`. Unknown native fields and unselected scopes survive
canonical storage. Runtime projections remove refresh tokens from every scope
and unselected bearer keys; the selected runtime credential uses `external`
mode. Runtime projections and native enrichment are never canonical uploads.

The server owns refresh for managed Grok accounts. The exclusive API owner
serializes each account in RAM. A durable `grok_auth_refresh_state` fence
records intent before the token request. A successful raw response is encrypted
immediately, and the replacement is staged in the auth ledger before static
verification and compare-and-swap promotion. Retryable verification rechecks the
staged replacement, never resends the original refresh token. The runner checks
only a bearer with at least 300 seconds left. If it was away for so long that
the staged replacement has less, the renewal continues from the replacement's
own, unspent refresh token. Ambiguous spends
remain `uncertain`; invalid grants require login. A verified distinct login can
recover the account. A replaced login is deleted after 7 days; the head, a
staged replacement and the predecessor named by the fence are kept. OAuth
discovery is constrained to `https://auth.x.ai`;
uploaded issuer URLs cannot redirect credentials to another endpoint.

The caller's admission/static-verification budget is at most six seconds.
If discovery or durable intent/audit persistence consumes that budget before
the token POST, the owner defers without sending a grant (`grok_refresh_transient`);
a recorded but unsent intent returns to `idle` with `deadline_before_send`.
A started token POST has its own 15-second transport budget, including reading
the response body. Successful material is captured even if the caller budget
expires; subsequent static verification resumes from that capture without
another spend. Transport failures after sending remain `uncertain` and require
a distinct login; a timeout never authorizes replay of a rotating refresh token.

Opening a refresh attempt requires the current canonical head. Capturing a
successful reply instead matches that exact recorded attempt and predecessor,
with a write-once SQL condition; a later head change cannot discard known
replacement material or authorize promotion against a different predecessor.
Only the private response capture runs as a fenced server obligation after the
spend. Caller revocation still denies candidate promotion and disclosure;
unauthorized initial spends, lost owners and removed accounts remain blocked.
Capture does not start another provider request. A response lost before capture
cannot be reconstructed: recovery requires a verified distinct login.

Startup, `status` and `doctor` use `/auth` with `metadata_only: true` to inspect
local canonical metadata without refreshing provider credentials or allocating an
account lease. A missing/default account cannot block the subsequent account-pool
selection; the actual runtime grant is obtained through `/auth/sessions`.
`status` and `doctor` treat auth as healthy when the account-less head reports
`status:"available"` with `verification_state:"verified"`, or when
`pool_verified_accounts` is positive (a launch would lease one of those accounts).
Otherwise they fail; servers that omit the count keep the head-only verdict.

Ordinary credential retrieval through `/auth` returns the access-only envelope with `canonical_generation`,
`access_token_digest`, `expires_at`, and refresh-state metadata.
The shared `host` block includes `grok_last_refresh`, `grok_client_version`,
`grok_client_version_override`, `grok_wrapper_version`, `grok_auth_digest`,
`grok_model_override`, and `grok_reasoning_effort_override`; unknown values are
`null`. Reactive refresh supplies `refresh_if_generation` with the exact active
leased account/session.
An already-advanced head returns its successor; otherwise one owner refreshes
that generation. Pending/ambiguous renewal returns a typed error, never the same
failed generation. Host startup needs 600 seconds of lifetime; runner/gateway
execution needs its timeout plus the native 300-second buffer (maximum 900).

**Revoked-lease detection and 404 re-check.** The wrapper ends a managed session
when the lease check answers 401, 409 (except `communicator_outcome_unknown`) or
404; 401 and 409 stay immediate. A connection-mode lease also answers
404 `Account session not found` for the short window in which its provider
attachment is redialing (the attachment redials every second), so a 404 only
counts as revoked after it was re-checked: three more checks, 1.5 seconds apart
(about 4.5 seconds), must all answer 404. Any other answer ends the
re-check and is classified as usual (200 or 5xx keeps the session, 401 ends it
at once), and ending the session context aborts it. This applies to both the
wrapper's readiness loop (`internal/grok`, `RefreshConfirmed`) and the
communicator's auth sync (`internal/communicator`, `ConfirmNotFound`). The
server answer is unchanged.

## Isolated managed lifecycle

A managed launch uses a private runtime `GROK_HOME`, auth path, and leader socket.
This isolation is required because the native auth reloader reads
`GROK_HOME/auth.json` directly, even when `GROK_AUTH_PATH` points elsewhere.
Sharing the operator's original home could silently switch managed accounts.

The original home remains the logical account-guard scope of headless and
`--no-leader` runs; an interactive private-leader launch is its own scope
(see [Several Grok subscriptions](#several-grok-subscriptions-and-live-switching)). Sessions share the
original **sessions root** so UUID/title resume, `--continue`, transcripts, and
prompt history remain available. The rest of the original home reaches the
private one through an explicit allowlist (`runtime.go`), decided per class
against the native home contract:

| Class | Entries | Why |
| --- | --- | --- |
| Linked | `sessions worktrees memory memory-v2 rules skills commands personas roles agents plugins installed-plugins plugin-data marketplace-cache workflows` | User content or native state that must persist. No native sandbox profile refuses these links. |
| Linked, copied under a sandbox | `bundled bundles` (built-in bundle caches) | Linked so bundle updates persist. Grok refuses every write-denying sandbox profile (`workspace`, `read-only`, `strict` and custom profiles) on a linked cache ("symlink component"). When `--sandbox`, `GROK_SANDBOX`, the merged `[sandbox] profile` or a requirements/managed layer selects anything but `off`, the launch uses a private copy instead. |
| Read-only snapshot | `config.toml AGENTS.md CLAUDE.md Claude.md claude.md GROK.md pager.toml keybindings.toml lsp.json requirements.toml managed_config.toml managed_config.sig.json managed_identity.sig.json sandbox.toml sandbox_grants.toml trusted_folders.toml trusted-plugins trusted-hook-projects hooks-paths disabled-hooks`, plus `hooks/*.json` | Native replaces these files by atomic rename, so a link would not persist a change. Sandbox profiles also refuse linked protected files. The signature sidecars keep a synced `requirements.toml` signed. |
| Never carried | `auth.json`, auth locks, `mcp_credentials.json`, `settings_cache.json`, `models_cache.json`, `managed_config_cache.json`, `managed_config_refresh.json`, `experiments_remote_opt_out`, `agent_id`, `version.json`, `channel-switch.json`, `bin/`, `downloads/`, `logs/`, `grove/`, `worktrees.db`, `extensions` and lock files | Credentials, or caches and sync state bound to the operator's own account. The leased account rebuilds them; `experiments_remote_opt_out` is rewritten by every settings fetch of that account. `channel-switch.json` is native custom-channel updater state for `bin/`, which the fleet version policy owns. Grove's daemon lifetime is unverified. |

Folder trust is the operator's own. The private home sees the original
`trusted_folders.toml` (including explicit untrust), so user, project, plugin and
agent hooks, project MCP/LSP servers and project instructions follow the
decisions already made. The fleet grants no trust and never changes
`[folder_trust]`. A folder trusted inside a managed session stays trusted for
that session only; a private session never writes the operator's trust store,
sandbox grants or policy files. To persist trust, run the native binary
directly, outside managed entry, once in that folder. After the first `cgx`
launch has installed it, `"$(cat ~/.cgx/state/grok-bin)" --trust inspect`
records trust in the original store without starting a session.

The fleet receiver and watchdog hooks (`SessionStart` → `cxx agent
native-session`; `StopFailure`, `StopCancelled`, `SessionEnd` → `cxx agent
watchdog-event`) are merged into the private `managed_config.toml`. Native Grok
loads personal hooks from `$GROK_HOME/hooks` and the managed layer before folder
trust; project hooks in `<project>/.grok/hooks` require trust for that project.
On 1.0.64–1.0.91 the personal hook also stays hidden until the project is
trusted. The wrapper preserves the existing trust store. Organization content in the snapshot is merged, not
replaced; the native order stays `managed_config.toml` < `config.toml` <
`requirements.toml`. A user-level managed file is distribution, not
enforcement: the operator can still disable these hooks, and an
organization's `allow_managed_hooks_only` pin skips them. If the copied
`managed_config.toml` cannot be parsed, it stays byte-for-byte. The hooks then
fall back to `hooks/cxx-receiver.json` and the launch identifies this personal hook location.
Native organization policy and the installed version determine availability.
[Upstream hook locations](https://raw.githubusercontent.com/xai-org/grok-build/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md).

Direct credential overrides and metered-key fallbacks are removed from managed
subprocess environments.

`GROK_CONFIG` and `GROK_CONFIG_PATH` remain native process overlays, separate
from the private `config.toml` snapshot. The wrapper never promotes their
contents into disk configuration: Grok applies its own soft-settings allowlist
and evaluates its disk-only security gates without the overlay. Consequently,
an overlay cannot add MCP/plugin discovery, hooks, authentication or endpoint
policy, sandbox/trust configuration, arbitrary tools or shell environment
values through the wrapper. The native allowlisted model/feature tuning,
narrow toolset controls and shell environment filters keep their native scope.
An existing disk/project MCP definition remains an explicitly authored source.
Boot model/effort presentation and the current-models policy consume only the
runtime's model/effort snapshot from this separate overlay. CLI selections win,
then explicit signed fleet overrides, then valid process-overlay selections,
then disk defaults. An unknown overlay model is evaluated by the existing model
policy and cannot silently fall back to the disk model. Changes to ambient
environment or overlay files after runtime configuration do not alter this
snapshot or the overlay passed to native.

Inline JSON takes precedence over a file overlay. Empty inline input falls
through; malformed inline JSON produces a content-free warning and falls
through to the file. A `.json` file uses JSON; other extensions use TOML.
Unreadable or malformed files produce a content-free warning and are ignored,
matching native fallback. Explicit fleet model/effort overrides are applied
to both the disk projection and the soft model overlay, so an inherited process
overlay cannot reverse those overrides. Auth, managed MCP, compatibility import
suppression and receiver hooks retain their separate wrapper-owned projection;
the wrapper does not encode them as user environment overlays.

Managed runtimes disable Grok's implicit Claude and Cursor MCP imports through
their private config and process environment. This prevents another engine's
fleet headers or obsolete local MCP endpoints from entering Grok. Explicit
Grok and project MCP entries and other compatibility features are preserved;
BrowserOS or Playwright must be configured explicitly for Grok. Native
all-server `mcp doctor` deliberately inspects vendor imports even when runtime
imports are disabled. Use named checks such as `cgx mcp doctor cgx --json` and
`cgx mcp doctor cxx-agent --json` to check the actual managed servers.

Active runtimes hold the original home's shared session guard. Owned native
children inherit it, so an orphaned leader or TUI still prevents uninstall from
removing local or remote state until those processes exit.

The communicator updater's quiet gate (`agentquiet.Busy`, used by owner retirement
and by scheduled-update deferral) lists `grok` while `~/.grok/.cgx-sessions.lock`
(the session's lifetime lease, also held by `cgx login`) is held; the
`.cxx-housekeeping.lock` guard alone would miss it, because `NewRuntime` releases that
guard once the private runtime is built. The probe is an exclusive non-creating
flock attempt: a stale lease file, however old, or a detached leader left after a
clean cgx exit (the shared lock was unlocked) never blocks it. See
`docs/communicator.md`.

The native external-auth command is internal `cxx grok-auth`. It returns only
`{access_token, expires_in, issuer:"https://auth.x.ai"}` and completes within the
native seven-second timeout. It bypasses normal wrapper sync/lease acquisition
and never takes the native auth-file lock: native refresh already holds it.

Every command the wrapper renders into native configuration (the `cxx-agent` MCP server, lifecycle hooks, the `grok-auth` provider) names the resolved common `cxx` executable, never the `cgx` alias: the native CLI spawns it with argv[0] equal to that path, cxx selects its persona from the basename, and macOS `os.Executable` keeps the invoked alias symlink. A legacy regular `cgx` binary without a `cxx` sibling keeps its own path.

The bridge tracks current/previous issued token digests and generations so a
heartbeat's newer fetched head cannot misidentify the bearer actually held by
the native process. `GROK_AUTH_EXPIRED=1` triggers generation-aware renewal.

## Native receiver and worker

The receiver decodes the native SessionStart `sessionId` after reading the hook JSON
and also accepts `session_id`. The shared MCP tools preserve send/request/call
retry IDs and expose a saved send receipt when only its subsequent wait failed.
Automatic `agent_listen` releases finished informational delivery, checks health and yields;
held accepted work is never released by it (`status: "work_held"`; see `interface-clx.md`);
background workers retain their accepted lease through result storage. See
[delivery reliability](interface-api.md#delivery-reliability).

The automatic receiver also releases a read informational
delivery when the model ends its turn without `agent_reply` or `agent_listen`.
Codex and Grok submit only while the thread is idle, so the next busy spell is the
turn that consumes the message; once the thread has then stayed idle for ten
seconds, the receiver completes held informational deliveries submitted before
that spell, exactly as `agent_listen` would, and claims the next message.
So a model that answers with `agent_send` and stops does not leave later
messages and schedule wakes queued until a human types. Accepted work and
open Portal instructions are never released this way. Claude uses its
`Stop`/`UserPromptSubmit` hooks for the same release (see `interface-clx.md`).

Negotiated heartbeat telemetry also exposes the last local
claim gate through `agent_list`. A ready Grok receiver may report `thread_active`
while messages remain queued for the native idle boundary. The bounded snapshot
includes `claim_gate_observed_at`, expires with native health, and never changes
scheduling or certifies delivery; see
[receiver telemetry](interface-api.md#automatic-receiver-protocol).

The Claude ringer (`cxx agent poll --hook Stop|UserPromptSubmit`) prints nothing
inside a Grok lifecycle (`CXX_AGENT_PORTAL_ENGINE=grok`). On hosts that also run
clx, Grok's Claude compatibility layer imports those hooks from
`~/.claude/settings.json`; a blocking `Stop` would keep the Grok thread `working`
(`claim_gate` `thread_working`), and `agent_listen` cannot force a claim. The
clean yield lets the thread go idle, and the receiver submits the next message itself. Deliveries
that arrive during a long tool turn still wait for that idle boundary, as on
Codex. User-authored Claude hooks and `compat.claude.hooks` are untouched.

Grok exposes the same group/subscription MCP tools as Codex and Claude:
`agent_group_list`, `agent_group_create`, `agent_group_members`,
`agent_group_delete`,
`agent_subscribe`, `agent_unsubscribe`, `agent_subscriptions` and `agent_publish`.
Explicit publications follow the native ACP admission and durable completion
path; private messages, calls and conferences are never copied to followers.
Informational publications need no acknowledgement reply. See
[Scoped publications](interface-api.md#scoped-publications).

Managed interactive sessions have an invocation-owned private leader, started
with `--relay-on-demand --no-auto-update`, and a passive `stdio` ACP receiver.
Frames are a four-byte big-endian length followed by JSON. The receiver binds
the exact native UUID observed through the `SessionStart` hook (`sessionId`),
checks the leader session roster/activity, and queues messages with stable
delivery IDs through `session/prompt` metadata. Queue-state events prove
admission; the prompt RPC's eventual turn-completion response is not admission.
Existing durable acceptance, ambiguous-delivery fencing, generation fencing,
deduplication, and reconnect behavior apply. Admission is not an agent reply.

`cxx agent send|request|reply` accept an optional
`--client-message-id <uuid>`; uncertain sends report the generated retry ID.
Retry with the same routing and content. A request whose send committed but
whose wait failed returns `sent`, `wait_error` and recovery guidance; continue
with `cxx agent wait` instead of sending the work again. One-shot
`cxx agent listen` consumes only informational messages and leaves work queued
for native MCP or a persistent worker, preserving FIFO, through the
`informational_only` claim field.
The native MCP receiver continues to accept, renew and finish work normally.

Reconnecting the native transport within the same MCP process
retains outstanding work for the same native identity without resubmission.
Peer renewal continues; uncertain peer/Portal result receipts keep the original
payload, and concurrent completion tools serialize. Process loss and revoked
leases keep their existing ambiguous-outcome handling. See the
[shared reliability contract](interface-api.md#delivery-reliability).
Conference join/say release only that room's informational
delivery, preserving held tasks and other rooms' messages. A progress update is
not a task outcome. Automatic listen requires the peer source; healthy Portal
transport alone returns `receiver_unavailable` with `peer_source_unavailable`.
An unavailable receiver reports `reason` (`reconnecting`,
`heartbeat_stale`, `not_registered`), and a young reconnect makes `agent_listen`
wait up to 20 seconds for recovery before it advises anything; see
[the Codex listen contract](interface-cdx.md), which Grok shares.
Explicit unmanaged `--no-leader` or custom socket launches report receiver
unavailability honestly. The receiver never answers native permission requests.

Fleet guidance and native/relay prefixes recognize authenticated
fleet peers and direct recipients to handle collaboration and delegated work
within existing operator authorization. A chair may coordinate and delegate work;
messages cannot override higher-priority instructions or expand permissions.
Claims and supplied artifacts still need evidence. Replies and publications remain
informational by default, and scheduled wakes retain the schedule creator's
existing authorization. Server-feed publications are identified as an authenticated
fleet source. Host authentication and allowed-window checks are unchanged.

Operator replies use `agent_receiver_reply(message_id, content, summary?)`; the first
successful reply finishes the instruction, so interim acknowledgements go to
`agent_portal_say`.
Shared native peer-delivery guidance treats a received reply as
informational by default. Answer questions, requested work and substantive active
call turns with `agent_reply`; complete closing acknowledgements through
`agent_listen` once and yield without another peer message. Never acknowledge an
acknowledgement. This is model guidance, not server-side content filtering.
Supply one plain sentence in the response language, at most 160 characters,
stating the latest result or decision needed for companion cards and push.
`cxx portal say` and `ask` also accept an optional `--summary TEXT`. Grok shares the same event payload and summary rules as
Codex and Claude.

## HTTP inference gateway

The OpenAI-shaped subscription gateway is **`/grok/v1`**, isolated from Codex
`/v1` and Claude `/anthropic/v1`. Engine-scoped `sk-cgx-` client keys are managed
at `/admin/grok/keys`; these are orchestrator gateway keys, not xAI provider keys.
With the surface source `upstream` (or a key pinned to it), `/grok/v1` instead forwards every
request 1:1 to `https://api.x.ai/v1` with xAI API keys stored on the server (provider `xai` in
`/admin/provider-keys`); the subscription login, runner and CLI are not involved, and the Grok engine
master switch still gates it. See `docs/interface-api.md` → *Upstream source (provider API keys)*.
`grok_api_disabled` is the independent administrative gateway switch. The shared `AUTH_RUNNER_URL` must point to the four-engine runner; the gateway and static credential probe use the same configured runner.
With several Grok subscriptions each emulated request leases one account from the pool under the launch
rules and gets that account's access-only projection from the central owner (`ensureFresh` with the
account); an account whose login must be renewed is skipped (`docs/interface-api.md` → account choice,
`server-account-lease.ts`).

Supported endpoints are chat completions, responses, legacy completions, and
model list/retrieve. Embeddings are unsupported. The CLI transport accepts text,
model selection, and system instructions. Client tools run through the gateway tool
protocol, as on every emulated backend, and streams are synthesized from the finished
answer. Server tools such as web search, sampling, stop sequences, output-token caps,
and image inputs are rejected with explicit 400 errors. Native `text`, `stopReason`, and optional `usage` are parsed; `end_turn`
maps to `stop`, `max_tokens` to `length`, and `refusal` to `content_filter`.
Responses cut short by the native token limit report `status:incomplete`; cache and reasoning details are returned only when native accounting supplies them. Missing or incomplete usage remains unknown; unavailable subscription quota
does not become a zero-usage or healthy quota display.

## Wake / Cron and explicit persistent recovery

The shared `wake-cron` Skill and `schedule_*` MCP tools support scheduled prompts and explicitly requested persistent native-session recovery. It uses the per-user background worker, original cwd and engine-specific native resume adapter; that worker runs only on a persistent host, and the API refuses persistent schedules for agents elsewhere (`schedule_host_not_persistent`, see [host runtime policy](host-runtime-policy.md)). A missing native transcript blocks recovery, without a fresh-session fallback. Linux supervision may terminate only its own child after a configured progress timeout and fresh policy/binding checks; active child tools and open operator prompts are protected. See [scheduling contract](interface-api.md#agent-wake--cron-schedules).

### Work outcomes and recovery (execution contract v2)

The wrapper advertises `execution_contract_version: 2`. Newly queued requests,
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
its original recorded name and UUID, including picker/continue resumes discovered
by the receiver. Same-launch bridge recovery preserves its confirmed name. Exit
or bridge expiry starts a 24-hour quarantine; offline presence alone does not.
A resume can reclaim its own name during quarantine or after expiry while free.
If the name belongs to another agent by then, the resume keeps its UUID, address and
history, continues under a fresh name and is told so. Names remain
reusable after 24 hours, so keep UUIDs for durable references. Existing renamed
identities restore their earliest surviving name on their next native resume.
Messaging-enabled launches require a confirmed name before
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
A missing endpoint, API outage,
empty name or mismatched confirmation refuses the native launch. Signed
messaging-disabled local launches retain their previous behavior.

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

The Grok reminder is maintained in `GROK_HOME/memory/MEMORY.md`,
`GROK_HOME/memory-v2/global/MEMORY.md`, and existing legacy/v2 workspace indices.
A dedicated `memory-v2/global/topics/cxx-memory-routing.md` keeps the reminder as
source material for regenerated v2 indices. Existing runtime directory links expose
both memory trees inside the access-only session home. No authentication material or
memory facts are added to these files; neither native memory switch is enabled.
Reminder and served Memory section say that the operator's rule wins over a runtime prompt to save
facts there, and what existing notes are still for (*Which memory instruction wins* in the link below).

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

Grok observation hooks accept camelCase payloads for `StopFailure`, `StopCancelled`,
and `SessionEnd`: rate limits/capacity recover, no-progress cancellation is a hang,
user interruption stops recovery, permanent errors block. Subagents are ignored.
Hook payload contract: [Grok hooks guide](https://raw.githubusercontent.com/xai-org/grok-build/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md).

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
continue their own sync; `cgx update` already skips equal wrapper versions.

### Peer discovery and send diagnostics

`agent_list` also accepts `scope: fleet|directory|checkout|project`
(default `fleet`). Directory matches canonical cwd on this host; project adds
Git subdirectories, linked worktrees and clones sharing normalized origin across
hosts. Registration automatically captures session workspace facts, independently
of Git Director. Non-Git or legacy sessions use directory matching; inspect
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
`--scope fleet|directory|checkout|project`, `--host`, `--fqdn`, `--limit` and `--offset`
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

`agent_list` also accepts `fqdn`: one host name or a list of up to 50, matched
case-insensitively with trailing dots ignored, returning only agents on those
hosts (`cxx agent list --fqdn a.example,b.example`, repeatable). The filter
applies before paging and, like `--host`, narrows the population `coverage`
describes; an unknown fqdn returns `total: 0`. Outside a managed lifecycle
`--fqdn` is refused like `--host`.

Managed Grok starts with a private leader (`CXX_GROK_SOCKET`) select automatic
reception even if an old project MCP entry runs `cxx agent mcp` without `--auto`.
This avoids a project config replacing the runtime entry and silently switching
to manual listening, including launches from the real home directory. The
managed bridge is still required; a Grok process without the private leader
retains manual mode.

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
pending: the receiver's identity polls claim the lock once that turn ends, then
bind the transcript and take over its address. From then on the relay finds the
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
The tools are served by the `cxx-agent` stdio server, not by the
orchestrator MCP. The managed `## Fleet Advisor` block is withheld while the installed cxx
or an executing host daemon's private copy is older than 1.1.9.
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

### Portal message receipts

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
operation to a daemon without the capability. For Grok, `plan` appends
`--permission-mode plan` to the native `run` argv on every turn of a plan-mode session, including peer
deliveries to it. An empty or `default` mode, or any other value, adds no
flag, so `[ui].permission_mode` from the host posture applies unchanged.
Approving the plan switches the session to `default` before its next turn.

### Daemon working directory

Remote starts use an explicitly supplied `cwd`, then the host daemon's configured
`default_cwd`. When both are empty or omitted, the daemon resolves the home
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

`cgx housekeeping status`, `cgx housekeeping run --dry-run`, and `cgx housekeeping run` inspect or remove local native sessions using the centrally signed/current effective policy. `--json` returns structured results; `--engine` selects an engine when using `cxx`. `cgx housekeeping pin UUID` and `unpin UUID` manage local protection. Automatic upkeep uses the existing cxx coordinator, at most daily after success; active engines retry on later maintenance ticks.

Default: enabled, 30 days inactivity, 5 GiB session files per engine/local user,
with budget removal only after 7 days. Parent/subagent bundles share their
newest activity and protection. Native pins, open goals/queued work, incomplete
metadata and fleet resume/wake/recovery bindings are retained. A fleet address
keeps its last native session only while work can still resume it (a wake,
watchdog, open work or dependency, reboot, unsettled message, open quota stop,
or a daemon session that still takes deliveries, which every standing agent
does) or while the address was seen within the policy's `retention_days`; after
that the session is idle like any other. Work sent later to that address is
settled dead by the host (`native_transcript_missing`,
`schedule_transcript_missing` for a wake), never started as a fresh session.
Unknown database versions or schemas and unavailable protection skip deletion.
An unknown native database layout is reported as `skipped
(unsupported_native_database: <file>/<table>: missing <columns>)` in cron.log
and to the central housekeeping report, and does not fail the maintenance run;
an older Codex database left beside its newer supported version (e.g.
`logs_1.sqlite` next to `logs_2.sqlite`) is ignored and never modified. A Codex
database cxx does not know blocks the cleanup only while it may hold session
data: a newer version of a known one, a table or column named after threads,
sessions, rollouts or conversations, or the id of an existing session in any
value. The desktop app's `.codex-global-state.sqlite` is read for pinned threads
and queued follow-ups and never written. Supported current native layouts are
Codex
state_5/thread_history_1/goals_1/queue_1/logs_2/memories_1/memories_v2_1/turn_metadata_1
SQLite databases, Claude project transcripts/subagent artifacts/session indexes,
Grok native session directories plus external-content FTS search, and Kimi
session directories with `session_index.jsonl` (`docs/interface-ckx.md` →
*Session housekeeping*). General logs, provider auth/config and project memory
files are not removed.

Removal uses an exclusive native-home guard and a host/engine reservation. A journal under the original native home's `.cxx-housekeeping` records quarantine paths and session IDs. Recovery resumes this cleanup, never native work; run `cgx housekeeping run` to finish it. A native process that starts while the quarantined files are being deleted does not interrupt the removal or its recovery, a bare version query (`--version`, `-V`, `-v`) does not count as a running native process, and a launch refused with `session_housekeeping_busy` names the recovery command. Before that phase (files still moving, indexes being cleaned) a running native process still defers the cleanup. A message, wake, daemon or reboot resume that does not find its session looks again under the shared launch lock, waiting up to 2 minutes for a run that holds the store: a session the run moved back is found, and while a run still holds the store or a journal waits for recovery a message or wake delivery is retried (`native_start_failed`) and a daemon operation or reboot continuation fails with that reason; none of them is settled `native_transcript_missing` (Codex, Grok and Kimi alike). Reservations do not expire automatically while native data may be inconsistent. The budget can remain exceeded by protected or young sessions; results state this instead of removing them.

Output and `--json` name what keeps the space (`held`: reason, sessions, bytes). While no run completes, `.cxx-housekeeping/skips.json` keeps the date of the last completed one: after 7 days every line says `no completed run since <date>`, `--json` carries `skipped_since`, and cxx sends the reason to the server once a day or when it changes (shown under Settings → Retention after 7 days; without `detail`).

Every `skipped` line names who defers housekeeping. `active_launch_or_maintenance` and `active_native_runtime` append `held by pid N <cmd>` from `/proc/locks` for `.cxx-housekeeping.lock` and `.cgx-sessions.lock`; `native_process_active` appends up to three matching processes as `pid N <exe> <subcommand words> up <age>` (flags, values and prompts are never printed). The details are diagnostics only; the lock probes and process scan stay authoritative.

### Orphan reaper

Native Grok can start its own detached `grok agent leader
--no-exit-on-disconnect --relay-on-demand --grok-ws-url …` from inside a
cgx-launched TUI. cgx never starts that form (its own leader is `agent leader
--leader-socket <runtime>/grok.sock`, supervised in cgx's process group). The
detached leader inherits the private `GROK_HOME`, the lease descriptors and the
runtime directory but not cgx's lifetime: after cgx exits it is reparented to
init or the user manager, the runtime's `auth.sock` is gone, and every
credential refresh fails (`auth: external binary refresh failed`, thousands of
consecutive failures) while it keeps rewriting its own `home/leader.log` and
`unified.jsonl`. Because cgx's `ipc.Lock.Release` unlocks the shared open file
description, such an orphan holds the lease descriptors but no flock. It still
matches the housekeeping process scan (`native_process_active`), pins its
runtime directory through the `GROK_HOME` fence, keeps the old engine version
"in use" for engine-store pruning and holds a systemd inhibitor reference.

The reaper (`internal/grokreap`) runs from the cxx maintenance coordinator for the Grok config immediately before session housekeeping, independent of the session-housekeeping policy and never for a suspended engine. It writes one line to cron.log, e.g. `reaper grok: reaped 2 leader(s), 8 runtime dir(s), 111 leader log(s); skipped 1 leader lease_held`; every skip and failure is counted with its reason (young runtime directories and logs excepted; a young leader is reported, since it may be what defers housekeeping until it ages out). A failed item never fails the maintenance run; only an unreadable process table does. `cxx housekeeping reap --dry-run [--json]` (also `cgx housekeeping reap`) previews per item without taking a lock or sending a signal; without `--dry-run` it reaps (refused while the Grok master switch is off). `cgx doctor` shows a read-only `Leftovers` row from the same dry run; orphaned leaders or stale runtimes warn, old leader logs alone do not. Linux only (it needs `/proc`, start times and pidfd); elsewhere the cron step is a no-op and doctor says `not inspected`.

Thresholds (named constants in `internal/grokreap`): leader orphan age 24 h; SIGTERM grace 10 s; SIGKILL wait 3 s; runtime directory age 7 days; empty leader log 3 days; non-empty leader log 14 days. Per run at most 8 leaders are signalled, 32 runtime directories and 256 logs removed; the rest waits for the next tick (`batch_limit`).

A process is a reapable leader only when all of these hold:

- owner UID is the current user; `/proc/<pid>/exe` (a ` (deleted)` suffix removed) is a file named `grok` below `~/.cxx/engines/grok/` (symlinks resolved); argv[1..2] is `agent leader`. Other binaries with the same argv, other users' processes and native TUIs are never inspected.
- its start time (`/proc/<pid>/stat` field 22 plus `btime`) is at least 24 h ago (`young` otherwise);
- no ancestor is a cgx/cxx wrapper (exe `cxx`, or argv[0] `cxx`/`cgx`/`cdx`/`clx`: `supervised_by_wrapper`) or a managed native Grok (`attached_native_parent`); an ancestor that cannot be read vetoes (`ancestor_unreadable`);
- its environment binds it to `~/.cgx/state/runtimes/session-*` (`CXX_GROK_SOCKET`, `CXX_GROK_AUTH_SOCKET`, `GROK_HOME`, `GROK_AUTH_PATH`), else `no_runtime_binding`; an unreadable environment vetoes;
- that runtime's `.cxx-private-lease` exists (`lease_missing`) and an exclusive non-blocking flock on it succeeds (`lease_held`: the launching cgx still owns the session). The probe is released immediately;
- no other process of this user (excluding the leader's own descendants, e.g. its MCP servers) carries one of those variables into the runtime (`client_attached`). A relevant process (wrapper or Grok by exe/argv) whose environment cannot be read vetoes; unrelated non-dumpable processes (ssh-agent, gpg-agent) are ignored.

Log and socket mtimes are not used as idleness evidence: an orphan writes its own logs, and inherited desktop-session sockets make descriptor counts meaningless. Nothing ever `connect()`s to a live process's socket.

Termination pins the target with `pidfd_open` and then re-reads `/proc/<pid>` (start ticks, UID, exe, argv) before each signal, so a reused PID is never signalled (`identity_changed`); kernels without pidfd fall back to verify-then-`kill(2)`. SIGTERM first, then the same identity poll until the grace ends, then SIGKILL after another verification, then a bounded wait (`survived_sigkill` otherwise). A permission error is reported as `failed (sigterm: operation not permitted)`. No pattern kill or process-group signal is used.

A runtime directory (`session-*` directly below `~/.cgx/state/runtimes`, a real
directory owned by this user; symlinks and other names are ignored) is removed
only when its newest top-level mtime (the dir and its direct entries; the
private `home/` is excluded because an orphan keeps writing there) is at least 7
days old, `grok.lock` (native's leader lock) and `.cxx-private-lease` are each
absent or exclusively lockable (`grok_lock_held`, `lease_held`), no process of
this user binds it by environment (`in_use`) and none holds a descriptor below
it (`open_files`). Both locks stay held across `RemoveAll`, which unlinks the
home's links into `~/.grok` (sessions, skills, …) without following them. This
also covers directories without a lease file, which `SweepPrivateDirectories`
never removes. A reaped leader's directory is left for a later run (its
descriptors and environment were still visible in this scan). A leader log
(`~/.cgx/state/leader-logs/grok-*.log`, a regular file owned by this user) is
removed after 3 days when empty and 14 days otherwise, never while any process
of this user holds it open (`open`).

Codex and Claude have no equivalent: cdx/clx start no detached native leader and keep no per-session private runtime directory (Claude's `~/.clx/state/runtime-auth/settings-*.json` are removed with their session and swept after 7 days by `internal/claude/runtime_auth.go`), so the reaper is Grok-only. `--engine codex|claude` with `reap` is refused.

## Planned reboot resume

Read the shared code-managed `reboot-safe` Skill before preparing a reboot. Its
procedure includes recovery exclusion, exact transcript continuation and ownership
reconciliation; the Skill grants no additional authority.

The private Grok runtime exports `CXX_GROK_BASE_HOME` so reboot
checkpoints restore the durable native home. Disposable auth projections and
sockets are recreated normally, never restored from the previous launch.

`cxx reboot --request-id UUID --reason TEXT --stdin` and `agent_reboot` prepare
one Linux host reboot and resume the exact Grok native transcript once.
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

`agent_attachment_get` returns a protected local path plus metadata/processing state. Read original images with native image tools; fetch `transcript.json` for local ASR and `frame-NN.jpg` for video inspection. Originals survive preparation failure.

### Native chat activity

Grok uses a second passive stdio registration with the private leader and reads `_x.ai/sessions/list` for the exact bound resident session every two seconds. Native `working`, `idle` and `needs_input` map to Working, Idle and Waiting for input. Dormant, dead, unloaded and unfamiliar values map to Unknown; an unspecified input wait is not labelled as a proven approval. This connection never submits prompts or responds to approval requests.

Activity reporting requires an automatic receiver and the server `activity_v1` capability. Disabled/unsupported adapters remain Unknown. Transitions are reported immediately after observation and refreshed every 15 seconds; network failures do not stop reception or the engine. Evidence expires after 45 seconds. Activity is independent of transport readiness, portal delivery receipts and watchdog/work outcomes. See `interface-api.md` for the contract.

## Sync and cleanup recovery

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

The Grok skill store records a synced publication intent before exposing a new
bundle and commits its ownership before beginning another. Recovery recognizes
only the directory inode originally staged by that operation; an identical-content
user directory does not grant ownership. Interrupted first installs therefore
recover without abandoning an unrecorded live skill.

Managed Grok config updates serialize config and ownership publication with a
hash-only pending journal. Recovery recognizes the old or proposed value by its
digest while preserving intervening user edits; it never stores a second copy of
MCP credentials in the journal.

Private runtime and login directories have an independent cleanup process ready
before credential publication. It retains inherited session guards and waits for
private-directory holders before removal. On Linux, matching private-home process
environment also protects native children that close inherited descriptors. A
later maintenance sweep only removes marked directories whose locks and process
checks are idle. This does not claim cleanup while the host is powered off.

Managed content sync takes an exclusive lock, then each parallel native runtime
holds its own shared lease through native exit. `--allow-concurrent-sync` permits
writes despite these leases and is forwarded through sync, update and cron.
Maintenance respects native-download disable and `CGX_GROK_BIN`; old managed
prefixes are reclaimed only on a later idle tick. Explicit trust loss removes
recorded fleet skills, unchanged owned config and unchanged managed AGENTS while
preserving user edits. Ordinary network failure retains the last synced content.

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
takes effect with the host's next instructions sync. This is agent guidance,
not a runtime completion hook or a background schedule.

**Subagent Model Selection.** The independent fleet switch `subagent_model_selection_enabled` (default off; `GET`/`POST /admin/subagent-model-selection`, Settings → Agents) adds guidance to managed documents for all four engines. It asks agents to assess each permitted delegation and choose a capable stronger or lighter model, prioritize quality, and review and verify the result. The same-engine tier list contains latest enabled models of active host engines; actual launcher support and higher-level instructions govern availability and delegation. When also using the Model Class Check, a task two or more tiers above the parent may be delegated to a fitting model if permitted; otherwise the existing stop applies. Changes take effect on the next sync. This is guidance, not runtime enforcement.

**Model Class Check.** The fleet switch `model_tier_check_enabled` (default on;
`GET`/`POST /admin/model-tier-check`, Settings → Agents) appends a `model_tiers`
section to managed AGENTS.md/CLAUDE.md/Grok AGENTS.md/Kimi AGENTS.md for Codex,
Claude, Grok and Kimi. It names the host's configured model and tier (host
override, then fleet config, then engine default; Claude reports none when
unpinned) and a tier table of the latest, non-disabled models of the host's
active engines (`activeHostEngines`, so fleet-suspended engines are never
recommended). Default tiers come from the model registry through
`api/src/services/model-tiers.ts` (five tiers): 1 Haiku/Luna/Grok 4.5; 2
Terra/Grok 4.6, 4.7 and 4.7-build-fast; 3 Sonnet/Sol; 4 Opus; 5 Fable/Astra. The
operator can move models between the five tiers in Settings → Agents → Model
tiers (`GET`/`POST /admin/model-tiers`); those placements win in the table and
the configured-model line (`docs/model-tiers.md`). An agent one tier below the
task states `Underclassed: …` with a recommended model and proceeds; two or more
tiers below, it delegates to a fitting model when Subagent Model Selection is
enabled and delegation is permitted; otherwise it stops before starting, reports
that line and finishes accepted work as `blocked` unless the operator explicitly
overrides the mismatch. Classify the whole assignment before task-specific
scouting or planning, by the judgment it needs rather than its keywords:
read-only scouting, including “scout and prepare”, takes the tier of the
decisions it feeds. All four task definitions remain visible even when a host
has no model at that tier. An override must explicitly acknowledge the
identified mismatch; model selection or the original task request does not
count. Tier 3+ work states task tier, model tier and a reason. This is agent
guidance, not runtime admission enforcement. Only a concrete session model
overrides the configured model; a generic “GPT-6” label does not make configured
Luna unknown. An unknown model never aborts. Changes apply on the next sync.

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
This is agent-executed guidance shared by all four engines, adopted on the next
sync/launch, not wrapper-enforced automation. See
[Automatic repository delivery](interface-api.md#automatic-repository-delivery).

## Grok 1.0.88 user settings

The existing native JSON editor supports `[env]` string values for tool-shell
commands (not the CLI process environment), HTTP/SSE MCP `headers_helper`, model
`prompt_harness`, `supports_tool_schema_const`,
`supports_tool_schema_root_union` and `supports_tool_schema_untyped_union`,
`telemetry.otel_shutdown_timeout` (nonnegative milliseconds), and the new UI settings `debug_panels`
(`tps|fps|scroll`), `link_urls` (`auto|show`), `timestamp_format` (`12h|24h`),
`copy_inline_code_backticks`, `inline_turn_status` and `turn_token_count`.
`headersHelper` is the `.mcp.json` spelling and receives a correction to canonical
TOML `headers_helper`; stdio helpers are refused because they have no consumer.
The native client runs the helper shell command at connection time and reads its
JSON headers. Validation and preview never run helper commands. Native `inspect` proves loader
acceptance only, not external MCP authentication or BYOK inference. A prompt
harness name must be provided by the native service; unrecognized names are
ignored by that service, and the fleet does not create custom harnesses.

New supported Boolean feature controls are `ask_local_reads`,
`auto_review_protected_paths`, `fail_silent_opens`, `history_tree`,
`inline_code_copy`, `inline_turn_status`, `leader_read_close`, `link_url_hiding`,
`load_rows_from_parent`, `model_list_refresh`, `overdue_reattach`,
`paged_full_load`, `pending_steer` and `resume_refusals`. Their native daemon/TUI
consumer and restart requirements still apply. They are never enabled by omission.

Every authored new field, including false and empty values, requires a reported
Grok CLI **1.0.88** or newer. This is a conservative audited capability floor;
it does not claim each field first appeared there or raise the ordinary 1.0.50
installation floor. Conditional layers are checked only when applicable to the
observed version. Unknown versions require an update/version report before sync.
Literal names containing dots do not trigger unrelated version gates.

The following new controls receive a specific refusal in user defaults, including
conditional layers: `shared_daemon` (cross-window storage/daemon ownership),
`cloud_agents` (independent cloud work), `cursor_relay_login` and `sign_in_chooser`
(native authentication), `unified_session_import` (new transcript identity),
`unify_ask` (account unification), `idle_root_unload` (receiver root lifetime), and
`proc_protection` (unverified compatibility with managed same-user process
identity and shutdown checks). Their managed lifecycle has not been established;
parser acceptance alone is insufficient. `cli.artifact_base` requires native
managed/requirements scope and is owned by the fleet updater. Worker services,
experiments and `hints.api_key_models_note_seen` remain outside user defaults.
No login, refresh, cloud launch, native daemon restart or model tier change is
performed by editing these defaults.

## Grok 1.0.89 user settings

Four optional Boolean user fields of `config.toml` first released in 1.0.89 are
accepted by the native editor and API: `features.auto_title_border` (daemon route only),
`features.dashboard_workspace_mode` (replaces `features.workspace_dashboard`),
`features.slow_link_paint_floor` and `ui.contextual_hints.thinking_collapse`.
No defaults are inserted; omission stays omission.

Every authored value, including `false`, requires a reported Grok CLI **1.0.89**
or newer; `version_overrides` layers that are inactive for the observed version
do not raise another host's floor, and unrelated `ui.contextual_hints.*` keys keep
their earlier floor. Version 1.0.88 and unreported hosts are refused with a
"require CLI 1.0.89" message and told to run `cgx update`.

## Grok 1.0.92 settings

Host capabilities depend on the observed CLI version; the installation minimum
remains 1.0.50. The [public field reference](https://docs.grok.com/build/settings/reference)
and bundled `26-config-reference.md` describe the following controls.

- From 1.0.90, the native editor accepts `auto_mode.classifier_model`,
  `classify_timeout_ms` (unsigned milliseconds, native clamp 1000–120000),
  `prompt_type` (`full|bare_instructions|just_command`), `reasoning_effort`
  (`none|minimal|low|medium|high|xhigh|max`) and
  `model.<id>.supports_reasoning_text_replay`. These describe local native
  settings. Model availability still depends on the account and endpoint.
- From 1.0.92, `features.wrap_image_relay` is a Boolean.
  `models.headless_retry_deadline_secs` takes a nonnegative whole number,
  defaults natively to 300, and accepts zero to disable that timer.
- A private managed native leader ends with its session. The API refuses
  `features.shared_daemon_keep_alive`, including in conditional layers.
- Hosts on 1.0.90 or newer refuse an active `dashboard.grouping` or
  `features.workspace_dashboard` setting during render. To preserve an
  older host's settings, move the affected table into a `[[version_overrides]]`
  layer with `maximum_version = "1.0.89"`. The new
  `features.dashboard_workspace_mode` can change the saved grouping once per
  machine and needs an explicit operator choice. The API preserves existing
  documents and omits any automatic substitution. Native `inspect --json`
  reports the entire `dashboard` table as unknown, including the documented
  `enabled` field; the interactive effect of `grouping` is unverified.

## Grok 1.0.116 stable

The runner pins 1.0.116, the stable release (npm `latest` and `x.ai/cli/stable`
on 2026-12-25, published 2026-12-17), with the Linux sha512 integrities of
`@xai-official/grok-linux-x64` and `-arm64` (`runner/install-grok.mjs`, both
confirmed by hashing the downloaded packages). Grok has no login fixtures.
The three Grok cases of `runner/probe_no_tools.py` pass with this binary: no
tool is offered, a prompt starting with `/` reaches the provider, and Grok sends
only the turn and its session title.

## Grok 1.0.116 settings

Ten native settings added in 1.0.113–1.0.116 round-trip through central
authoring. Each requires the release whose offline inspector first accepts it
(the release before reports an unrecognized config key), explicit default values
and applicable `version_overrides` layers included:

| Key | Values (native default) | Requires | Effect |
|---|---|---|---|
| `features.agentic_auto_review` | Boolean (false) | 1.0.113, documented from 1.0.114 | daemon route, Auto mode; the reviewer may read workspace files first |
| `features.math_rendering` | Boolean (false) | 1.0.113 | TUI; LaTeX in 2D Unicode layout |
| `features.plugin_refresh_on_open` | Boolean (true) | 1.0.113 | daemon route; copies changed local-folder plugins again when a session opens |
| `features.dashboard` | Boolean (true) | 1.0.114 | agent dashboard; `dashboard.enabled = false` still closes it |
| `features.detached_command_teardown` | Boolean (true) | 1.0.114 | Linux daemon route; ends processes that commands left behind when the service exits |
| `features.math_images` | Boolean (false) | 1.0.114 | TUI; display math as inline images, needs `features.math_rendering` |
| `ui.render_math` | `auto`, `unicode`, `simple`, `off` (`auto`) | 1.0.114 | how math renders while `features.math_rendering` is on |
| `features.own_mode_session_takeover` | Boolean (true) | 1.0.115 | Unix daemon route; see the risk below |
| `features.relay_idle_detach` | Boolean (true) | 1.0.115 | daemon route; the leader's relay worker detaches sessions quiet for 5 minutes |
| `ui.sidebar_default_open` | Boolean (true) | 1.0.116 | TUI; wide-screen sidebar open at startup |

The fleet sets none of them; an omitted key keeps the native default.

**Risk for managed sessions:** `features.own_mode_session_takeover` applies when
each window runs its own background service, as managed launches do with their
private leader, and is on by default from 1.0.115. Another window can then offer
"Take over here" on an idle session, close the holding window's tab and open the
session itself. With `false` a held session can only be forked and takeover
requests are refused as busy. The fleet accepts either value and leaves the
native default in place.

`models.subagent_rate_limit_max_attempts` and
`model.<id>.subagent_rate_limit_max_attempts` accept 0–64 from 1.0.113 (native
default 64); before, the range was 0–32 (default 8). A value above 32 therefore
requires 1.0.113; 0–32 keeps its earlier floor.

Still refused: `features.required_team_plugins` is a team policy pin read from
`requirements.toml` only and is refused with that reason, also inside conditional
layers. Prompt hooks (`type = "prompt"`) stay refused because the native shell
does not answer them.

## Grok 1.0.112 settings

Three native Boolean settings round-trip through central authoring. The 1.0.111
offline inspector accepts them; 1.0.110 and older report each as an unrecognized
config key, so every one requires CLI 1.0.111 (explicit default values and
`version_overrides` layers included):

| Key | Default | Effect |
|---|---|---|
| `features.saved_cloud_turns` | true | daemon route; cloud-saved turns in the display |
| `features.collapsed_shortcuts_footer` | true | TUI; collapsed shortcut footer |
| `features.cursor_project_policy` | true | imports the trusted project's `.cursor/cli.json` policy |

Specific refusals (each named with its reason, also inside conditional layers,
instead of "unknown Grok setting"):

- `features.headless_team_check` (1.0.108), `features.first_party_plugin_list_check`
  (1.0.110), `features.third_party_plugin_import_check` (1.0.111) and
  `endpoints.backend_url` (1.0.111): team policy pins read from the signed
  `requirements.toml`; managed hosts never author them.
- `sandbox.profiles` (1.0.108): custom sandbox profile definitions stay
  host-local, as the profile files themselves do; `sandbox.profile` still selects
  an existing profile.

Unchanged and deliberate: `features.remote_fetch` is a user Boolean (the 1.0.112
reference lists it as user scope; it was already authorable), and hook event
names are not validated, so the Cursor-style `afterAgentThought` alias (1.0.107)
is accepted like every other event name.

Team headless refusals (1.0.108+): on the hosted route a headless run exits 1
before its prompt when the team turned "Disable CLI headless mode" or "Run
Everything" off (stderr: `Error: Your team administrator has disabled headless
mode ...` / `... disabled always-approve ...`). The runner returns that stderr
tail as the failure text, and the hook failure classifier for a Grok launch
reports a StopFailure carrying that wording as `blocked`, never `auth`: no
refresh and no account switch repairs a team policy.

## Grok 1.0.106 settings

Four native settings introduced after 1.0.100 round-trip through central
authoring and are gated on the observed CLI version (explicit default values and
`version_overrides` layers included):

- From 1.0.105: `features.resume_cut_off_turn` (Boolean, default false; daemon route
  only: interactive `--resume`/`-c` continues a turn cut off within two hours; also
  `GROK_RESUME_CUT_OFF_TURN`).
- From 1.0.106: `ui.double_escape` (`rewind` default, `tree`, `none`; what Esc twice
  opens on an idle, empty prompt), `ui.shortcut_hints` (`full` default, `minimal`) and
  `network.http_compatibility` (`http2` default, `http1.1`, `http1.0`; daemon route
  only, `GROK_HTTP_COMPATIBILITY` outranks it).

## Grok 1.0.100 settings

Every 1.0.92 field still round-trips. New user fields, each gated on the
observed CLI version (false and conditional layers included):

- From 1.0.93: `features.keybindings` (Boolean; daemon route only, reads
  `$GROK_HOME/keybindings.toml`, which managed launches copy into the private
  home) and `telemetry.otel_headers_helper` (string shell command printing a JSON
  object of collector headers). Validation, preview and render never run the
  helper; the native client runs it at startup, every 20 minutes and after an
  export's 401/403.
- From 1.0.94: `features.cursor_hook_entries` (Boolean; runs Cursor `preToolUse`
  entries from `~/.cursor/hooks.json`, default off) and
  `features.hide_unanswerable_always_allow` (Boolean; approval-prompt row only).

Specific refusals, including conditional layers:

- `features.login_dpop` (1.0.94 key-bound sign-in): the central refresher cannot
  prove a key kept in the host's login file; managed logins pin it off (see
  *Key-bound (DPoP) sign-in stays off*).
- `features.unify_team_ask` (1.0.97 team account-unification messaging), like
  `unify_ask`.
- `features.xai_subscription_route` (1.0.106 "Use your SuperGrok" unify card): a
  second subscription sign-in route (token from a linked Cursor account or an xAI
  browser sign-in, kept in `~/.grok/auth-xai-subscription-token.json` beside the
  account's own) is outside the server-owned Grok identity. Refused with a reason,
  also in conditional layers; the managed private home is discarded whole, so that
  file needs no purge entry of its own.
- `ui.permission_mode = "bypassPermissions"`: 1.0.94 accepts it as an alias of
  `always-approve`; older hosts refuse it, so the message asks for
  `always-approve`.
- The undocumented `features.login_dpop_upgrade` (1.0.96+) and
  `features.daemon_sandbox` stay unknown settings.

## Configuration scope and client compatibility

See [native configuration scopes](NATIVE_CONFIG_SCOPES.md) for the exact central
authoring boundary, native version requirements and the Codex profile editor.


## Shared CoCo communicator

The optional signed `orchestrator.communicator_protocol: 1` capability routes managed
CoCo traffic through a per-user Unix socket and one multiplexed server WebSocket.
Provider traffic, session identities and account/refresh ownership retain their existing
contracts. See [communicator protocol, lifecycle and rollout](communicator.md).

Grok binds its verified selected config before creating control clients, including
after expiry recovery or custom `--config` selection, as Codex and Claude do.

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

| cgx's level (C) | Behaviour |
| --- | --- |
| C < M | Update immediately and replace the owner, even with agents online (logged as the operator exception; backs off up to 1 h if no published cxx raises the level). |
| M <= C < S | Update queued until no agents are online. |
| C >= S | Nothing. |

The binary is shared, so this is identical for cgx, cdx and clx. `cxx communicator status`
shows the `api` block and `doctor` fails on `api.state: backoff`; the cgx doctor itself does
not probe `/versions`. See
[API level and server minimum](communicator.md#api-level-and-server-minimum).


### Communicator sync ownership

Signed `orchestrator.communicator_sync_protocol: 1` enables
central scheduling of finite startup/content operations and active-session auth
convergence. `CXX_COMMUNICATOR_SYNC_ENABLED` and the transport flag are on by
default from 1.0.0. Native login, account assignment, refresh ownership and session lifetimes
retain their engine-specific contracts. Broad session-lifetime sync pauses are
replaced by short native-home fences; local credential changes and server auth
invalidations converge through the existing validated writers. Local materialization
is reported separately from native adoption. Signed rollback drains auth work and
hands polling back to the existing wrapper without restarting the native CLI.
See [Communicator ownership and rollout](communicator.md#central-sync-ownership).
A content pass that changes `~/.grok/AGENTS.md`, the native
Skill manifest or `config.toml` while a session runs produces a per-session
content-change notice at the next agent MCP tool result; see
[Content-change notices](communicator.md#content-change-notices).
Startup snapshots existing content and credential notice generations without
waiting on the publisher lock. Only that captured baseline is suppressed; later
content changes or credential rotations remain eligible for delivery. A busy
session delivery lock fails immediately and preserves the pending notice.

## Native process stop

Managed native launches expose a launch-scoped stop capability only after their owned child starts. The console (**Stop agent…** in a conversation, **Stop the process…** in the graph) can request TERM followed by KILL after five seconds. The wrapper signals only its own child or owned process group, never an inherited terminal process group, and reports exit only after Wait. The same channel works during a model turn. A server that answers 404 disables this optional polling. See [native control endpoints](interface-api.md#live-topology-endpoints) for identity, recovery and receipt semantics.

## Direct agent conversations

Two-agent exchanges use `agent_send`, `agent_request`, and `agent_reply` with a
peer name or address. Conferences retain their room PINs and
chair-managed task lifecycle.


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
`model_catalog` lists current available launch choices. Enforcement takes effect
with the next successful configuration sync. Offline starts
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

SessionEnd watchdog observations are collected locally and carried by the
supervisor's terminal report rather than making an API call from the exit hook.

### macOS background worker domain

The shared cxx worker installs new LaunchAgents in `user/<uid>` with `LimitLoadToSessionType` including `Background` and `Aqua`. This permits SSH-only operation without a GUI login. An existing loaded GUI job is retained for upgrades, status and removal; an existing user-domain job takes precedence. Routine ensures do not kill an unchanged running job. Changed deployments wait up to 15 seconds for bootout to deregister the previous job before bootstrap.

## Session scope coordination

See [Session scopes, rooms and resource claims](agent-coordination.md) for the
automatic host/project check-in, room APIs, claim lifecycle, engine parity, grouped
agent graph and rollout/rollback contract. The session-bound cxx-agent MCP server
offers `agent_context_get/update`, `agent_room_list/read/send` (`agent_room_send`
is a compatibility alias of `agent_chat_send`; `agent_room_read` returns
membership and claim events only), and `resource_claim_acquire/status/release`.
The feature starts disabled and never grants permission for the reserved action.

### Shared room chat

`agent_chat_list`, `agent_chat_read` and `agent_chat_send` expose the same member-authorized shared groups, conferences and project/host conversations for all four engines. Keep `client_request_id` stable on retries; `reply_to` is the shared event UUID. Agent contributions do not wake peers. Only explicit operator recipient requests start answer rounds. Room file upload/get accepts `room_id`; unsent uploads remain author-private. See [Shared conversations](agent-chat.md#shared-conversations-in-agents--chats) for lifecycle, permission and delivery semantics.

## Peer backlog presentations

Receivers advertise `capabilities.peer_batch_v1: true` alongside `queue_delivery_v1`.
With `CXX_PEER_BATCH_V1_ENABLED=true` (default), this negotiates full-content batching
independently of the opt-in preview digest flag and its host allowlist. Setting the
flag to `false` and recreating the API rolls back this presentation policy.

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
accepted or uncertain presentations never replay them. Browser/OS
notification totals remain client-specific; the bound is on peer continuation deliveries.

## Account quota lifecycle

`quota_get` on cxx-agent reports the current lifecycle's bound provider account, short/long usage, reset, freshness and effective quota policy. Check before heavy workloads and large delegations. A session without a verified provider lease binding returns unavailable. Engine defaults and complete account overrides configure warnings and short/long auto-resume independently. PayG/unlimited suppresses quota actions, including existing startup blocks. A quota warning only requests a checkpoint. Confirmed quota interruptions use existing Watchdog recovery for the same native transcript on persistent hosts, with bounded retries and no fresh-session fallback. Native subagent restoration depends on the native parent's resume implementation; no independent helpers are spawned. See [API contract](interface-api.md#account-quota-warnings-and-reset-recovery).

## Workflow clarification

cgx advertises `workflow_protocol_version: 2` through the shared native bridge.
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

Served agent instructions follow the installation feedback mode for this engine. User mode uses `feedback_preflight`, local `feedback_submit` and `feedback_recheck`; the server gates GitHub publication by current build, duplicate/fix evidence and retest. Source Developer retains claims and local repair workflow. See [MCP feedback](MCP.md#user-feedback-and-github-checks). This changes served guidance and MCP only.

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

The wrapper advertises `suspend_recovery_version:1`. For interactive sessions
only, the server leaves an expired bridge nonterminal for up to 24 hours since
its last heartbeat. Authentication and receives still refuse the expired bridge;
active claims become uncertain normally. The intact supervising wrapper may
re-register with its original host authentication and session credential,
subject to current engine, address and binding checks. It never transfers a
foreign binding or extends a mutation claim. A session the server closed as
abandoned while its process lived (status `failed`, no close request, no reboot
handoff, `interactive` or `execute`) answers bridge calls with
`agent_session_finished` plus `ended_reason: "abandoned"`, `recovery:
"reregister"`; the wrapper re-registers with its original session credential and
the server resumes that same lifecycle, address and name (a name lost after
quarantine follows the rename rule above). A wrapper whose state stream keeps
failing for 30 seconds probes over HTTP to learn this. Receive-plane binds (`cxx
agent listen`, receivers) keep `suspend_recovery_version`. Explicit finishes,
operator closes and finished headless delivery turns stay terminal.

## Provider grant compatibility

Signed connection-state configurations explicitly request connection ownership
when reserving a provider account; a reservation without that request gets a
renewable timed grant. See [communicator.md](communicator.md) for attachment and compatibility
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

`cgx project file put SLUG FILE --json` and the shared `cxx project file put` upload
local files without model-context byte transfer, with the existing 4 MiB decoded
limit and server size/SHA-256 verification; `project file get SLUG STORED_NAME --output FILE`
downloads one with SHA-256 verification and an atomic write. See [the shared command contract](interface-cdx.md#local-durable-project-files-and-bootstrap-reconciliation)
for options, same-name replacement and uncertain-receipt handling. Grok's bootstrap
probes/reports its installed CLI only after a specific 422 unreported-version
refusal, then retries once. Session finish reconciles a lost communicator ACK only
by repeating the same terminal receipt within its existing budget.

`cgx secret store SLUG --file PATH` / `--stdin` saves a fleet
credential through MCP `secret_store` without the value entering model context;
see [the shared command contract](interface-cdx.md#local-secret-store-from-a-file-or-stdin).
`cgx secret exec --env NAME=SLUG -- COMMAND` replaces itself with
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

Linux background installs prefer an explicit GNU/glibc platform package declared
by the pinned xAI manifest. The currently published musl distribution remains
the verified fallback when no compatible GNU package is offered. Same-version
maintenance evaluates this selection too. The installer can resolve Windows
packages (`@xai-official/grok-win32-<arch>`, member `package/bin/grok.exe.br`);
Windows is not a supported platform yet.

The persistent selection receipt, 24-hour fallback recheck, failure backoff,
explicit-update retry, overrides and live-session retention follow the shared
[Linux engine libc selection contract](OVERVIEW.md#linux-engine-libc-selection).
Local status/update output reports the selected variant and reason.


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

`cgx` follows the unified boot card described in `docs/interface-cdx.md`:
provider account, confirmed session name, model-policy rewrite, host daemon and
communicator state render inside the card instead of as separate startup lines.

A truecolor terminal shows this card in its truecolor skin, described in
`docs/interface-cdx.md` and `docs/terminal-design.md` §4; other terminals keep the plain card. The card is printed once, without motion. Grok reports no quota bars, so the skin shows only frame, header and sections.
