# Overview

This page describes what Iris does today. Release history lives in
[CHANGELOG.md](../CHANGELOG.md).

## Platform and installation

- A Codex-only installer covers pfSense CE 2.9.0 amd64; its accepted Codex 0.171.0
  package set is kept in the bakery. The
  [platform matrix and lab acceptance](pfsense-codex-pilot.md) cover Linux, macOS,
  pfSense and TrueNAS CORE. The host installer has a pilot preflight for TrueNAS
  SCALE (Linux) that fails early on read-only or noexec install locations and
  reports TrueNAS CORE as unsupported; see [TrueNAS SCALE](truenas-scale.md).
- Alias reconciliation repairs stale generated PATH launchers, also when the
  binary is already current, and heals recognized selected-engine shims that
  still carry a revoked installation-time host key. `cxx doctor` checks the
  launchers locally and names `cdx doctor` and its siblings for API and TLS
  checks; `cxx doctor --fix` replaces recognized legacy transition scripts
  without API access. Custom launchers stay untouched. See
  [the wrapper interface](interface-cdx.md).
- Linux engines prefer runnable glibc artifacts
  ([libc selection](#linux-engine-libc-selection)); installation and updates are
  gated on free bytes and inodes ([space checks](#host-installation-space-checks)).
- All four engines can recover a stale wrapper on launch over the direct signed
  update channel ([startup update recovery](interface-cdx.md#startup-update-recovery));
  common failures print plain-language recovery steps
  ([wrapper error messages](interface-cdx.md#wrapper-error-messages)).
- During an Iris outage, `cdx emergency`, `clx emergency`, `cgx emergency`
  or `ckx emergency` starts the native engine on a host with a signed secure
  configuration ([emergency mode](interface-cdx.md#emergency-mode)).
- Linux heavy jobs can opt into shared per-user RAM reservations with
  `cxx workload run --memory 8GiB --wait 5m -- command`; commands outside the
  launcher stay outside its coverage. See [job memory admission](workload-admission.md).
- Both API images keep runtime artifacts root-owned, run as an unprivileged user
  and normalize read/traverse permissions so a restrictive checkout umask cannot
  hide SQL migrations or browser assets.

## Models and native settings

- Codex pickers, signed launch catalogs and gateway model lists offer GPT-6.3
  Astra (Tier 5, default low, Codex 0.177.1 or newer), GPT-6.2 Astra (Tier 5) and
  GPT-6.2 Sol (Tier 3, all six persistent efforts). The opt-in latest-family
  policy follows Astra 6.3 and Sol 6.2; fleet defaults stay as set. See the
  [Astra](interface-cdx.md#astra-63-model-support) and
  [Sol](interface-cdx.md#sol-62-model-support) contracts.
- Claude offers Fable 5.2 from Claude Code 2.1.321 (Tier 5, default medium); the
  latest-family policy follows it, and its per-model user effort
  never inherits the ignored legacy key. See the
  [model contract](interface-clx.md#fable-52-model-support).
- Claude native user settings include the opt-in booleans
  `permissions.denyInsteadOfPrompting` (Claude Code 2.1.319) and
  `permissions.blockWritesOutsideWorkingDirectories` (2.1.314), edited in the
  Engines JSON editor; false does not override true from another native scope.
  See the [Claude settings contract](interface-clx.md#additional-native-user-settings).
- Codex native defaults and profile sidecars accept 0.166.0 and 0.167.0
  configuration (feature switches, MITM signing, Vertex references, plugin
  connector settings, keymaps with explicit `[]` unbinding); each new field needs
  its observed CLI version, and `cli_auth_credentials_store` accepts only
  `"file"` because the wrapper owns `auth.json`. See the
  [Codex contract](interface-cdx.md#native-configuration-maintenance-codex-01670).
  Codex queue/archive utilities are refused until their shared daemon has a
  managed lifecycle adapter ([Codex](interface-cdx.md#native-command-maintenance)).
  Noninteractive Codex runs use the direct native transport, never the TUI-only
  `--remote` argument.
- Grok native settings validate provider, marketplace, MCP, S3, worktree-GC and
  permission-rule structures before preview/save, carry per-field CLI minimum
  versions (for example hook `failClosed` and `keys.vim = "all"`) and reject
  `cli.channels.<name>` as fleet update policy. Invalid historical snapshots stay
  visible for correction. Native flag-looking argument values stay opaque. See
  [the Grok contract](interface-cgx.md#native-configuration-maintenance)
  and [argument boundaries](interface-cgx.md#native-argument-boundaries).
  Managed launches keep `GROK_CONFIG` / `GROK_CONFIG_PATH` out of disk
  configuration ([private runtime](interface-cgx.md#isolated-managed-lifecycle)).

## Messaging, receivers and the communicator

- Native receivers can adopt an already-read queued request with
  `agent_accept(message_id, claim_id)`, keeping normal admission and exclusive
  delivery. Peer supervisor-model metadata is launch configuration, not a live
  model observation. See [the messaging contract](interface-api.md).
- A requester that read and handled the result of its own work calls
  `agent_processed(message_id)`: the work's still-queued replies and SUPERVISOR
  result notice are settled instead of waking it one by one. Reading never
  acknowledges ([the messaging contract](interface-api.md)).
- Messages select `delivery_timing: "immediate" | "after_turn"` independently of
  their delivery class; see [delivery timing](agent-messaging-timing.md). Claude
  completion hooks recognize native channel attachments, and waiting-message hints
  include IDs ([Claude delivery](interface-clx.md)).
- Stale presence notices share retained peer backlog batches. Advisor registration
  conflicts keep safe codes, Git Director identifies username and workspace
  mismatches, and portal attachment chunks of 4 MiB are accepted
  ([API contracts](interface-api.md)).
- Pending launch admission is recovered before state attachment, and startup/exit
  report unique sessions, transport leases and a per-engine connection matrix
  ([statistics and admission](communicator.md#native-session-statistics)).
  One content owner per engine and native home keeps idle communicators from
  rescanning ([idle sync scheduling](communicator.md#idle-sync-scheduling)).
  Shutdown cancels pending control-state handshakes promptly
  ([shutdown](interface-cdx.md#native-shutdown)).
- A replaced communicator owner retires quietly or hands over; claim and Git
  Director errors point resumed transcripts to explicit recovery
  ([Communicator recovery](communicator.md)). A Codex conversation switch to a
  uniquely identified replacement root keeps the fleet name
  ([native session names](interface-cdx.md#native-names-in-android)).
- Current content and authority live in owner RAM; see the
  [stateful control plane](control-plane-owner.md). Cache protocol 3 serves valid
  content hits locally with scoped push invalidations; protocol 2 confirms every
  use with a fresh server read. Native admission always stays live. Native MCP
  identity is preserved through cache confirmations. See
  [communicator.md](communicator.md).
- Provider leases default to renewable timed ownership; clients that can hold
  provider streams request `ownership_mode: connection`, and retries keep the mode
  of an existing grant. A new Grok lease may obtain its first access projection
  before its provider connection exists.
- Daemon starts and resumptions wake the connected transport after their queue
  transaction commits; idle offer checks peek at the queue every 15 seconds, and
  real offers keep fresh authentication and locked admission.
- The owner checks host admission on every contact. On permanent hosts the first
  authenticated communicator connection and the final disconnect persist transport
  evidence, shared by overlapping connections. If the owner restarts with a
  connection still recorded as open, it keeps one fixed pruning bound without
  changing the last actual contact. Disconnected HTTP-only traffic checkpoints
  every six hours after provisioning and every five minutes during provisioning.
  Temporary hosts persist each changed sliding expiry before the request succeeds.
  Daemon cleanup batches eligible old operation content and keeps retry/outcome
  tombstones.
- Idle agent-relay waits use message notifications and a two-second
  reconciliation fallback. Every request authenticates on its own; parallel
  waiters for one credential share only an in-flight idle check. Dormant relays
  recover certainly unpresented digest groups into their original messages,
  keeping IDs, content and FIFO order.
- The background coordination tick reads the owner's in-memory state and writes
  only when scope, claim or liveness reconciliation is due or an undispatched
  scope event waits. Presence and claim deadlines are
  evaluated on each observation; due undispatched events always drain.

## Console, retention and logging

- Authentication screens share one `AuthShell`. Accounts, the dialog for a host whose
  engine has no account, and setup use the same `SeedAuthPanel`.
- Server history settings at `/admin/settings#retention` control deadline-driven
  cleanup: audit 14 days, inactive history 24 hours and optional quota history
  seven days. Current quotas and unresolved work stay protected. The same page
  keeps local engine housekeeping and its host overrides separate. Docker
  diagnostics are size-bounded. New deployments install compatible receipt
  readers first, then arm cold cleanup explicitly, without backups.
- Routine HTTP access logging is off. Audit history keeps authentication,
  administrative changes and failed/ambiguous work. API/MySQL container logs
  rotate at three 10 MB files; the Compose MySQL disables binary logging.

## Workflows and shared runs

Definitions may require source receipts before linked task claims. Each claiming agent
records a pinned knowledge ID, URI, read time, fingerprint and scope/OS applicability
attestation. Missing, unavailable or mismatched sources remain visible and block new
claims; historical workflows remain compatible. This gate does not terminate already
running external work. See the [API contract](interface-api.md#workflows-and-shared-runs).

The console page **Workflows** holds versioned workflows and durable runs. New requests
clarify freely defined questions in a form or conversation, then require explicit
confirmation of the saved execution summary. Corrections require confirmation again;
only then may execution begin (workflow protocol 2). Runs created before
protocol 2 keep their previous behavior. Agents
claim tasks, invite collaborators across hosts and engines, and share an
automatically managed conversation. Every run has a stable report URL and
requires evaluation before completion; improvements publish a new workflow
version. The module starts disabled and existing runs can drain after it is
disabled again. See [Workflows and shared runs](workflows.md).

## Plans

A plan is the server-side, versioned record of one long task: order, rules,
target, steps with dependencies, subagent hand-offs, checks, reviews, complaints,
decisions, a resource ledger that cannot be deleted, and a journal. Any agent on
any engine reads it, so work survives compaction, resume, account switches and
wakes: the server renders a short `PLAN/1` brief and puts it in front of the agent
(guidance and `agent_self`, wake and notice continuations, and per-engine hooks).
Agents use fourteen `plan_*` tools; decisions can be asked as board questions and
answered in the console inbox or as one portal batch. A plan completes only behind
a gate (all steps terminal, nothing open, every ledger entry verified or kept).
The module `plans_enabled` starts disabled and open plans drain after it is
switched off. See [Plans](plans.md).

## Smart queue delivery v1

Native receivers negotiate an opt-in catch-up digest and a coordination lane
while accepted work remains held. Send/reply accept explicit `delivery_class`,
`coalesce_key`, and `related_work_id`; `agent_digest_get` retrieves paginated
originals. `related_work_id` must name work previously sent to the recipient of
this message (otherwise 404 `agent_messaging_message_not_found`); name third-party
work in `content` or forward it with `agent_send` `forward_message_id` instead. Calls, conferences, task results and operator messages remain full.
Work IDs and auth/admission fences are preserved. The server flag defaults off;
see [Smart queue](smart-queue.md) for limits, canary setup and rollback.

## What it is


Use `agent_portal_say` for proactive messages and `agent_receiver_reply` for an operator instruction. Both accept `important: true` to highlight the message red in chronological order. Follow preferences, unread counts and delivery behave like any other reply. Use `agent_portal_ask` for a question with answer controls.

The highlight lasts until the operator acknowledges the message: **Got it** in the console or the app (`POST /admin/agent-sessions/{id}/important/acknowledge`, `POST /companion/v1/agents/{id}/important/acknowledge`) stores an `important_acknowledged` receipt; reading or replying does not.

Small Node 22 + Fastify + Drizzle + MySQL service that keeps canonical Codex, Claude, Grok and Kimi subscription credentials for every host in your fleet. Hosts talk to `/auth` (retrieve/store) with per-host API keys baked into their `cdx`/`clx`/`cgx`/`ckx` wrappers. The same API also ships Skills, shared project coordination, fleet memories and secrets, agent-to-agent messaging, a TTL'd file transfer pool, token-usage telemetry, and ChatGPT/Claude usage snapshots.

Daemon continuations register one shared Portal/Messaging session with the original
`peer_delivery` invocation kind; the resumed native transcript and its chat history
remain bound to the same logical Android conversation.

A daemon session an operator marks as a **standing agent**
(`PUT /admin/daemon-sessions/:id/standing`, Agent info → Standing agent) keeps its
address and launch name for good: every message or schedule run wakes it, also after
its session closed, and timeouts and retention never end it. A persistent schedule wake
also resumes an ordinary helper whose last run ended `failed` or `unknown`; other mail
to it still waits for an operator. A persistent wake for an ordinary helper that is
`closed` (an operator stop or the idle timeout) blocks its run with
`daemon_session_closed` instead of waiting for good. See
[interface-api.md → Standing agents](interface-api.md#standing-agents).

## Primary use cases

Wrapper quota bars mark elapsed time in fresh windows with known timing.
The fill shows usage, with amber for usage beyond the elapsed share.

Claude account pools hold several subscriptions: the server identifies each login
through Anthropic's OAuth profile, `clx accounts add` enrolls another subscription
from the same PC, and a per-engine policy (automatic balanced within a 10/20/30-point
band, automatic exhaust or expiring-first to 90 then 99 %, or manual) distributes sessions. Claude
sessions switch accounts live, at once and also mid-turn (the wrapper rewrites the
login and Claude Code re-reads it before every model request; a request in flight finishes on the old
one); a wrapper without mid-turn switching waits for a turn boundary, which the server can make
by pausing a scope's sessions at their hooks (policy `pause`, off by default); quota warnings and
`quota_get` give the same pool advice: what moves the session, or why no other account can
take it. They only advise pausing in that second case.
See `docs/interface-api.md` → *Claude multiple accounts and live switching*.
A new `clx run` can repair a stale local account ID while another session is open by
confirming that Claude already holds the exact credentials for the assigned account.
A host that loses a refresh race to another host of the same account (Claude Code blanks
both tokens after `invalid_grant`) adopts the winning verified generation in the running
session; see `docs/auth-resilience.md`.
A Claude turn that dies on its account's usage limit marks that account
exhausted, whatever its last reading said, and under the automatic policy continues in the
same session on the next account with room; a recovery waits for the earliest reset in the
pool only when every account is full. See `docs/interface-api.md` → *Provider usage-limit
refusals and continuing on another account*.
An operator can drain one account to a weekly target: the pool prefers it until the target and
then hands its sessions back. A running session that has to leave a full account (soft ceiling) goes
to the drained account first while it has 5 points of room. Every drain moves running
sessions onto it while it has room and back off it at the target: Claude always,
Codex and Kimi once their live switching is on (a restart-only scope restarts at an idle point for it). A Claude drain under the `auto` policy may target 100 %: its
account then runs past the hand-over ceiling until the provider refuses a turn, and the refused
session continues on another account by itself; other engines keep the ceiling. One drain per engine
runs at a time (starting one ends the other, `superseded`); stopping a drain only
stops forcing the account: sessions stay and the strategy decides. Claude under the `auto` policy also auto-drains: in the
24 h before an account's weekly reset the server drains it to 100 % by itself (`started_by: "auto"`,
`account_auto_drain_claude`, never beside another drain or after an operator's stop in that window). A turn stopped at a
usage limit is recorded as a quota stop on Accounts. If a switch gives the session room to continue,
its existing watchdog or persistent wake can deliver the queued prompt on the new account.
For a stop that still needs attention, the operator resumes it once there, or gets
the command to run on its host. See `docs/interface-api.md` → *Account drain* and *Quota stops*.
The wrappers show any multi-account pool:
- The launch quota picker and the startup card stay quiet while another account
  has headroom.
- The startup card, `status` and `doctor` list every account, the binding and
  any pending switch.
- The Claude statusline names the bound account.

See `docs/interface-clx.md` → *Pools on the card, `status`, `doctor` and the
statusline*.

Quota pace answers per engine whether the pool's quota
is being used up in time: at the current burn rate, routed expiring-first, how many
points expire unused at each account's reset and when the pool runs dry. An owner
worker computes it from the stored change-point history (Codex, Claude) or the
window average (Grok, Kimi) and caches it; Overview (the *Pace* of each engine under *Usage*),
Accounts (*Quota pace*), `/auth` `quota_pool.pace`,
`GET /auth/accounts`, `quota_get` and the Claude statusline all read that cache and
render its server text. The verdict is Room to spare, On course, Tight (a dry span after an
account has refilled), Too hot (dry within 24 h or before the next weekly reset, with its action)
or Usage unavailable, with the band of rates that neither wastes nor runs dry and a rough
agents figure. See `docs/interface-api.md` → *Quota pace*.

The Overview shows one row per engine with the usage of its pool. Accounts has one tab per
engine and lists every account with its own quota windows (how old a reading is, is
not shown: the server keeps it right). ChatGPT windows are labelled from their reported duration, including a
5-hour window when supplied; missing windows never become zero-percent meters. The details
of an account name its subscription plan (including Claude Max 5×/20× when present). It
comes from the usage snapshot for ChatGPT, from the verified native login for Claude, where
it is a login or refresh observation and not live billing data, and from the provider
settings for Grok.

**Git merges options** also holds the fleet-wide **Commit messages** preferences for Codex, Claude, Grok and Kimi: short (subject only) or long (subject, change/reason and relevant verification), plus optional AI attribution. Defaults are short and attribution off. These rules are always included in managed AGENTS.md / CLAUDE.md output even with Director or Skills disabled; hosts adopt them on their next sync/launch. Explicit operator instructions take precedence, and Git identities and commit/push authority are unchanged.

Enabled Git Director guidance makes repository delivery automatic:
check independent live sessions with `agent_list(scope:"checkout", online:true)`,
isolate occupied or unknown checkouts in a task worktree, verify and commit even
when alone, then merge back under a lease into the original clean branch.
Checkout scope includes subdirectories, excludes other worktrees/hosts, and returns
`checkout_root` plus coverage diagnostics. Read-only/explicit restrictions prevail;
push/deploy remain separate. Agents execute this workflow on their next instruction
sync/launch; the wrapper does not enforce Git mutations. See
[the delivery contract](interface-api.md#automatic-repository-delivery).

Git registrations made uncertain by an API restart or disconnect automatically
return to active when the exact recorded native instance reconnects with the same
session and binding. A different instance or an unknown work outcome keeps its
exclusion and requires the existing explicit recovery procedure.

The console page **Git merges** has the tabs Merges, Worktrees and History (`?view=worktrees|history`); older `?tab=` links still resolve. A row opens its details in a side sheet, where release and verdict overrides are permission-gated.

- Centralize `auth.json` instead of managing per-host logins.
- Bake a one-time installer per host (API key + base URL) and keep hosts in sync automatically.
- Audit who synced/rotated auth, what versions they run, and how many tokens they burn.
- Run Codex in environments that require IP binding and TLS.

**API keys** in the console has three tabs: *App keys* (the keys apps use, with the addresses they need), *Who answers* (what answers each API, the default models, and all API traffic on or off) and *Provider keys*. A new key selects an API format and, separately, who answers it; the dialog then shows the key once, with copyable connection URLs and a curl example. Keys without a choice of their own keep following their API.

The Appearance menu at the foot of the sidebar applies light, dark, or system mode immediately. The choice belongs to the browser, the same one as under Account and in the command palette; nothing is sent. A browser without a choice starts with the value stored for the fleet (`GET /admin/theme`), and that answer never overwrites a choice made meanwhile.

## Bare `cxx` launchpad

On a truecolor terminal of at least 76×23 the launchpad wears the nebula (over
SSH, where `COLORTERM` is not forwarded, it asks the terminal by XTVERSION and
XTGETTCAP whether it draws 24-bit colour):
each engine is a soft cloud of light joined to a centre star under a starry
sky, and opening a grid pans the camera there; with one engine each model is a
cloud without a cross: you start in the centre, which says what `enter` starts,
and an arrow lets a model's cloud grow with its settings. Idle, the sky
breathes and twinkles. Everywhere else it has one
card presentation: dark engine cards on a cross, so each card sits where its
arrow points, a sentence-case title, segmented effort controls and cached
weekly bars. Warnings carry `!` and words, every text cell reads at 4.5:1 on
its own background, and the cards never move while idle. Small terminals use a
compact viewport in the same order. `CXX_REDUCED_MOTION=1` stills the nebula
and turns the cards' short reveal off; ASCII/minimal and `NO_COLOR` output
remain available.

The compass shows no cursor: each engine carries the arrow
that opens it and only the `enter` target carries `↵`.

Each engine’s model list is sorted by capability tier, strongest first, preserving
catalog order within each tier and the previous selection.

On an attended terminal, `cxx` with no arguments opens a keyboard picker:
- **Engines** sit on a compass: Codex left, Claude right, Grok below, Kimi above. With one
  engine the compass is skipped. Each selection expands
  outward in its compass direction: left stays left, right stays right, and
  down opens below the centre.
- **Weekly usage** appears as a tiny `week 42% used` notice under each engine.
  It uses the last synced local account observation, without a network call;
  readings older than 30 minutes say `stale`, and missing/reset readings show
  `week --`. Grok currently has no weekly reading.
- **Model and effort**: `↑`/`↓` pick the model and `←`/`→` the reasoning effort.
  With one engine the model cross comes first: on the cards the arrows pick a
  model; in the nebula they open and close the model clouds. `+`/`-` set the
  effort, `tab` opens this grid.
- **Fleet default**: `d` saves the highlighted model and effort as the selected engine's central default and keeps the picker open. Any active host may do this for its assigned, enabled engines; host overrides still win. `d` sits with the other key actions; a `★` marks the fleet-default model and effort inside the model card wherever the cursor is, and each compass card names its engine's default, read with one concurrent GET per enabled engine when the compass opens (quiet on failure, reused by the grid). Session-only efforts cannot be saved. Defaults load asynchronously; offline launching still works.
- **Start**: `enter` starts a new chat, `c` continues the latest session in this
  directory, and `r` opens the native resume picker.

The cursor remembers the last choice, so `cxx` followed by `enter` relaunches it.
The menu comes from `engine_options.model_catalog` in the signed host config,
which the server derives from the fleet model registry
(`api/src/services/model-registry/data.ts`, `docs/model-registry.md`); unverified
models such as `gpt-6.1-luna` appear only where the host's own native catalog
lists them. The launch uses the managed native path. Pipes and scripts still get the
usage text with exit 2. Details are in `docs/interface-cdx.md`.

The same model cross can open before an interactive `cdx`, `clx`, `cgx` or `ckx`
launch (the launch picker). It is off by default; the console sets the fleet
default (Settings, Terminal) and each host may override it. `--pick` and `--no-pick`
decide a single launch.

## Managed native starts

A launch reuses verified credentials confirmed by a fresh matching account lease
and overlaps launch identity confirmation with peer discovery. Bootstrap version
data is reused within each request. Empty receiver polls answer from the
control-plane owner's in-memory state (admission, receiver generation and queue
absence) without SQL; real deliveries run as owner commands and keep their fences. Scope reconciliation batches scope and binding
lookups within its transaction instead of rereading them for each session.

Idle coordination avoids repeating fleet work for each transport beat: active
claim renewals keep their locked ownership checks without reconciling unrelated
memberships, daemon retention runs at its exact deadlines, and companion
push builds snapshots only when its durable cursor or outbox shows work. Relay
long polls retain their 10-second grid until timeout and still wake on committed
work. Timestamp-only native and secure-daemon checkpoints use conditional writes;
generation changes and work transitions retain the transactional paths. None
of this extends presence deadlines.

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

## Contract guardrails

The shared MCP client waits up to two minutes for explicitly
rejected, undispatched claim operations during native attachment reconnects.
Request IDs and live-proof requirements are preserved; generic mutation errors
are not replayed.
See [scope coordination](agent-coordination.md#claim-reconnect-waiting-cxx-09147).

Transfer appends and shared-memory replacements serialize competing writers.
Transfer retries repair only uncommitted tail bytes; a shared-memory expected
SHA is checked under the same lock as its replacement. Git Director and project
card availability use fresh session heartbeats rather than stale session IDs;
quiet live bound registrations keep their claims. Gateway disconnect and
shutdown cancel all four CLI backends, and synthesized streams retain unknown
stop reasons as `null`.

Managed Grok leader diagnostics are kept in private per-run logs rather than written over the interactive terminal; `cgx doctor` locates them. Actual tool errors remain visible in the native UI and transcript. See [Grok diagnostics](interface-cgx.md#private-leader-diagnostics).

For Grok (`cgx`), managed subscription refresh is centrally
owned and durably fenced; hosts and the runner receive access-only credentials.
Its independent OpenAI-shaped gateway is `/grok/v1`, with engine-scoped client
keys and truthful CLI capability errors. The Overview and Accounts show
Grok subscription usage from the official billing endpoint, refreshed every five
minutes, with provider-defined periods and explicit stale/unknown states. CLI
quota enforcement and account assignment are unchanged. See [Grok interface](interface-cgx.md).

The four inference gateways (`/v1`, `/anthropic/v1`, `/grok/v1`, `/kimi/v1`) are surfaces
whose answering engine is selected per key, with a configurable default per API for unassigned keys (**API keys → Who answers**,
`versions.api_surface_backend_*`, identity by default). Keys, URL, wire format
and kill switch stay with the surface; credentials, capabilities and the model
catalog come from the backend. See [Exposed API routing](interface-api.md#exposed-api-routing-any-to-any).

Each surface also has a **source**. `emulated` (the default) is the above: a subscription backend
answers through the runner. `upstream` forwards every request 1:1 (path, query, body bytes,
streaming, status and errors) to the surface's fixed provider: OpenAI for `/v1`, Anthropic for
`/anthropic/v1`, xAI for `/grok/v1`, Moonshot for `/kimi/v1`. It uses provider API keys stored only on
the server (`provider_api_keys`, managed under **API keys → Provider keys**, `/admin/api-keys?tab=provider-keys`),
with several keys per provider failing over before the first response byte. The surface default is
`versions.api_surface_source_*` (`POST /admin/api/surfaces/:surface/source`); a gateway key can pin
either source (`openai_api_keys.source`). An `upstream` route may fall back to the subscription
(`api_surface_fallback_*`, `openai_api_keys.fallback`; in the console "A subscription takes over"):
`emulated` once no provider key could take the request, or `credit_drain` once the monthly credit of
all the provider's keys is used up, without ever asking a key that would be billed
([draining the credit](interface-api.md#upstream-source-provider-api-keys)). The subscription backend then answers and
spends subscription quota. It never falls back once the provider answered; see
[the upstream source](interface-api.md). An `upstream` route can also pin the provider key it starts
with (`api_surface_provider_key_*`, `openai_api_keys.provider_key_id`), ahead of the credit order and
failing over to the provider's other keys. In the console one sheet, *Who answers*, sets this for an API or for a single
key: follow the API (keys only), one of the engines or the provider keys; **Set all to…** gives every listed key the same answer. Agents can ask for a key with `api_key_request`; an operator allows it in the console or on the phone, and it lands in the fleet secrets ([app keys agents ask for](interface-api.md#app-keys-agents-ask-for)). A key that leaked they exchange with `api_key_replace`: allowing it ends the old key and puts the new one in its place ([exchanging an app key](interface-api.md#exchanging-an-app-key)). The upstream mode records no request or answer bodies. Provider keys are never leased to hosts and never leave the server. An OpenAI or Anthropic key can carry the plan's monthly API credit (amount and reset day): the forward then reads the usage of each answer, prices it with a dated price table and keeps the estimate per key and cycle; keys with credit left are tried first, soonest reset first, and a used-up credit stays a last-resort fallback ([Monthly API credit](interface-api.md#monthly-api-credit)). The estimate sees only this gateway's traffic; an admin can correct it.
See [Upstream source](interface-api.md#upstream-source-provider-api-keys).
The emulated paths run a client's own tools on every backend, web search through the Claude CLI
(`/anthropic/v1`, `/v1`) or the Codex CLI (`/v1`), JSON output formats, and streaming on every
generation route (live from a Claude backend on plain turns, otherwise from the finished answer); `upstream` forwards everything unchanged. See
[Client tools](interface-api.md#client-tools-on-the-emulated-source-gateway-tool-protocol),
[Web search](interface-api.md#web-search-web_search-server-tool) and
[JSON output](interface-api.md#json-output-on-the-emulated-source).

Each engine has a fleet-wide master switch (Engines page; `GET/POST
/admin/engines/*`, `versions.<engine>_engine_disabled`). Off suspends the
engine everywhere — host launches, leases, sync, maintenance ticks and the
messaging receiver; token refresh, verification and quota polling; installers,
seeding and new host assignments; and every exposed API whose backend it is —
while keeping assignments, accounts, canonical auth, keys and installed CLIs, so
switching it back on needs no reinstall. Wrappers keep a suspended engine's
signed config and alias (it arrives as a 200 config carrying
`host.fleet_disabled_engines`) and refuse to launch it. See
[Engine master switches](interface-api.md#engine-master-switches).

Engine control and sync keep provider-specific state separate: engine hints are
resolved consistently across auth, version, cron, and resource endpoints; Claude
config and runner state never borrow Codex values. Host auto-update overrides
apply to both startup and scheduled updates. Codex quota lanes remain Codex-only,
while Claude settings retain native deep-merge and user-owned key preservation.

Explicit `cdx sync`, `clx sync`, `cgx sync` and `ckx sync` return success only after an online managed sync
completes. Failed writes, offline fallback, and concurrent-run pauses return 1;
normal interactive sessions retain their existing cached-auth fallback.

Credentials are also synchronized during active sessions and before update
maintenance, with generation/logout guards and notices to running agents through
supported hooks/MCP boundaries. The Codex and Claude stores have independent
background coverage. Interrupted uploads can be inspected with `cdx auth-reconcile` or
`clx auth-reconcile`; `--accept-server` explicitly adopts verified same-account
server credentials on a secure host after a private backup. Native changes,
logout and pending generation fences remain protected; no upload is replayed or
new account leased. See [the explicit recovery contract](communicator.md) and
[credential resilience](auth-resilience.md) for timing, cancellation,
insecure cleanup, and the limits of native cross-host refresh coordination.

The Overview reads the last stored ChatGPT observation for the current canonical account;
the usage worker and explicit refreshes collect new ones. **Engines** shows per engine on
how many hosts it is installed, in which versions, and the newest release. When the CLI
release cache expires, concurrent host and console requests share one upstream check and
cache write per engine. Failed refreshes preserve the last values with an explicit stale
notice and retry; unavailable data is never presented as zero usage or a healthy fleet.

- Critical host-facing response contracts are machine-readable under `docs/contracts/`:
  - `auth-retrieve.schema.json`
  - `auth-store.schema.json`
  - `versions.schema.json`
  - `sync-status.schema.json`
  - `sync-bootstrap.schema.json`
- CI validates contract coverage by replaying the recorded fixtures under `api/test/contract/fixtures/` (one per schema above) through the host-api app on the in-memory db-fake (`api/test/contract/contract.test.ts`) and through the integration suites under `api/test/integration/`. The host-facing ones (`api/test/integration/host-api/`) run on the same fake, so a plain `npm test` covers them without a database.
- API coverage is enforced by the complete MySQL-backed suite (`npm run test:coverage`); every test worker creates its own database. The fast database-free job still runs `npm test`; it intentionally skips durable-storage tests. Admin browser tests build and serve the production SPA in their own preview process, so cold development-server compilation and another checkout's server cannot affect the result.

## Why teams use it

- One `/auth` call decides whether to accept a client upload or return the canonical copy and always includes versions + quota metadata.
- Per-host API keys are hashed/encrypted at rest, IP-bound on first use, and rotated when a host is re-registered.
- Canonical auth + per-target tokens are encrypted with libsodium `secretbox`; the key is generated into `.env` by `bin/install.sh` (never at runtime — the API refuses to boot without one). Optional keyring mode (`ENCRYPTION_KEYS` + `ENCRYPTION_ACTIVE_KID`, or the legacy `AUTH_ENCRYPTION_KEYS` + `AUTH_ENCRYPTION_ACTIVE_KID`) supports rotation with `kid`-tagged ciphertext.
- Safety rails: API kill switch, token quality checks, RFC3339 timestamp bounds, optional IP roaming, and opt-in insecure-host gates.
- Runner sidecar validates canonical auth from a deadline-driven background worker (`AUTH_RUNNER_VERIFY_TTL_SECONDS` default 900, `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` default 21600) and synchronously validates every store. Only a positive live verdict can advance canonical auth or make bytes distributable; unavailable/inconclusive runner results leave existing verified auth readable but block host, admin, seed, and bootstrap uploads.
- Extras ride the same API: canonical Skill distribution (including an optional,
  provenance-tracked Matt Pocock source), native project coordination
  (notes/todos/files/feedback/activity), host-scoped MCP memories,
  project-scoped memory facts, the fleet-wide shared memory corpus
  (`shared_memory_*`), the fleet secrets store, encrypted Agent Messaging
  across Codex, Claude, Grok and Kimi, the Git Director merge arbiter, the project Kanban
  board, a TTL'd file transfer pool (`transfer_*`), and ChatGPT `/wham/usage`
  snapshots.

## Key components (code map)

- **`api/src/server.ts` boot** — acquires the shared-storage lock, creates the exclusive database owner, applies migrations and hydrates current state before opening the listener. It composes owner services, registers HTTP routes under `api/src/routes/*` and the admin WebSocket, and starts the workers under `api/src/ops/`. Shutdown drains workers and external effects before releasing ownership. Drizzle mirrors the schema (`api/src/db/schema.ts`); hand-written idempotent SQL under `api/src/db/migrations/` remains the DDL source of truth, applied by the migration runner rather than `drizzle-kit push`.
- **`api/src/control-plane/`** — bounded current state and private current content, serialized durable commands, receipts/outbox, connection presence and response authorization. The database-specific MySQL named lock and shared-storage kernel lock exclude competing owners; ownership loss fences the process. COMMIT precedes publication and acknowledgement. See [owner architecture](control-plane-owner.md) and [cutover/recovery](owner-cutover.md).
- **`api/src/ops/owner-worker.ts` + `api/src/ops/owner-composition.ts`** — compose typed maintenance commands and schedule known obligations from state changes and actual deadlines. Provider verification/usage, messaging, schedules, retention and file-transfer cleanup run within the API owner; workers without due work need no polling timer. Filesystem discovery uses events. The standalone quota writer is retired.
- **`api/src/services/host-auth.ts`** — orchestrates `/auth`, host registration, IP binding/roaming, insecure-host windows, digest caching, canonicalization (auths synthesized from `tokens.access_token`/`OPENAI_API_KEY` when missing), token quality checks, version snapshotting, host pruning (inactive 30d or never-provisioned >30m), and runner integration with recovery/backoff.
- **`api/src/services/runner-client.ts` + `runner-validation.ts` + `api/src/ops/auth-verification-worker.ts`** — HTTP client to the auth-runner; probes readiness, posts canonical auth, keeps Codex/Claude/Grok/Kimi canonical payloads verified in the background (Grok statically, without spending refresh grants), requests skill summaries, requests memory summaries, requests admin skill drafts, requests admin project metadata drafts, and returns runner telemetry.
- **`api/src/services/provider-login.ts` + `login-runner-client.ts`** — console provider sign-in (Accounts → "Sign in here"): drives the `auth-login` sidecar (`runner/login_app.py`, same image as the auth runner) through a vendor CLI login, shows the starter the sign-in link and code, and stores the result through the pooled canonical store as `source_kind: "web_login"`. Claude and Codex only for now; attempts live in API memory. See `interface-api.md` → *Console provider sign-in*.
- **`api/src/services/chat/`** — Iris Chat, a general assistant on the fleet's accounts (`/admin/chat`, module switch `chat_enabled`, default on). An owner worker writes each answer through the `chat-runner` sidecar (`runner/chat_app.py`, the auth-runner image in `chat` mode, one vendor CLI per turn) and mirrors it to the browser over SSE; the CLI's only MCP server is `/internal/chat/mcp` with a token per answer. With `chat_credit_first` on, Claude's monthly API credit answers before a subscription does (`credit.ts`). Messages are cold SQL, never owner state. Each user's chat is a peer on the agent bus through an external client the server answers for (`agents.ts`); agent replies start the next answer, and what acts outside the conversation waits as a card for a click (`actions.ts`). Files, programs and previews go through `chat-sandbox/`, speech through `chat-voice/`: two sidecars on a Unix socket, without network access to the fleet and without any credential. See [chat.md](chat.md).
- **Wrapper bakery v2** — `api/src/services/wrapper-config.ts` composes the typed per-engine host JSON configs and signs them with Ed25519 via `wrapper-signing-key.ts`; `wrapper-bin-registry.ts` discovers the common per-platform `cxx` artifacts under `storage/wrapper/v2/bin/` and streams them from `/wrapper/v2/bin/...`, while `wrapper-transition.ts` builds the POSIX installer served from `/install/{token}`. One static Go binary is built from `wrappers/cxx/`; enabled `cdx`/`clx`/`cgx`/`ckx` paths are relative aliases that select the corresponding persona.
- **`api/src/services/projects.ts`** — tracks whether native shared-project coordination is enabled and derives the managed `coco` skill manifest published through MCP `skill://coco`, with the CoCo toolkit/help embedded in the skill itself and explicitly constrained to project-only shared state. Also owns `/projects*` and `/admin/projects*`: project creation, about/roster edits, shared notes/todos/files/feedback, project resource exports for MCP, and append-only event history.
- **`api/src/services/project-changelog.ts` + `project-changelog-flags.ts`** — the per-project changelog (`coord_project_changelog`): agent-written "what changed and why" entries, optionally tied to a board card, behind the `project_changelog_*` MCP tools and the admin `/admin/projects/{slug}/changelog` and `/admin/project-changelog` routes. Hosts change only their own entries; every mutation writes a full-state `coord_project_events` row, which is the edit history. The `project_changelog_enabled` fleet switch (default on) gates the tools and the one-line Projects guidance hint. See [Project changelog](interface-api.md#project-changelog).
- **`api/src/services/board/` + `project-board-roles.ts` + `api/src/routes/admin/board/`** — the strict project board (card #3): cards in lanes with per-card revisions, fenced leases kept alive by a live connection, idempotent writes with replay (`request_id` on the owner's command receipts), dry-run, a gap-free change feed over `coord_project_events`, addressed questions with an inbox, and two templates (`free`, `evidence`). One op registry serves the MCP tools (`mcp-tools/board.ts`) and the console routes by tier. The 1.0 tools `project_board_list` and `project_card_*` and `project_todo_*` run over it as adapters (`board/compat/`), and the 1.0 boards were imported at upgrade (`board/import-coco.ts`). Gated by `project_board_enabled`.
- **`api/src/services/host-sync.ts`** — computes combined startup diffs/payloads for the engine agent document and config (`/sync/status`, `/sync/bootstrap`) so wrappers can reduce pre-run API fan-out. The agent portion uses the effective served document, so host/engine-specific managed feature guidance and fleet policies such as API keys in chat participate in startup diffing; sync payloads expose `base_sha256`, `managed_sha256`, and stable per-feature presence/reason/digest diagnostics without copying Skill, secret, or memory inventories.
- **`api/src/services/calls/`** — calls of agents to the Android app (`agent_calls_enabled`, default on; shown to agents only while a phone can be called). `call_start` rings through Firebase directly, `call_say` speaks and returns what the operator said; the app's socket is `/companion/v1/calls/:id/audio`. A call lives in memory, its words go into the agent's chat, a missed one becomes a portal question. The voice line is Iris Chat's (`chat/line.ts`). See [calls.md](calls.md).
- **`api/src/services/agents.ts` + `agent-policy-composer.ts` + `host-agents.ts`** — store immutable canonical base editions and their optional structured builder provenance, then serve fleet or per-host selections. Every effective document receives a non-removable managed prefix identifying Iris fleet membership, instruction precedence/safety floor, and explicit Hard Stop Lines. The canonical middle is composed from toggleable operating modules plus custom instructions; the existing managed suffix adds applicable Skills, MCP Memory, Projects, the built-in browser, Secrets, and the optional cross-engine API-keys-in-chat policy. Fresh databases receive the complete default composition, while only the exact known version-55 digest is automatically converted into a new rollback-safe builder version. An optional per-host suffix (`hosts.agents_extra`, `host-agents-extra.ts`, edited on the host detail page) is appended last under `## Host-specific instructions (<fqdn>)` for every engine and is covered by the served digest.
- **Native memory reminders:** a partially regenerated marker in an enabled optional reminder is reported without rewriting that file or blocking config/agent sync. Cleanup, unsafe files and I/O errors retain their strict failure behavior across Codex, Claude, Grok and Kimi.
- **`api/src/services/shared-memories.ts` + `shared-memory-chunker.ts`** — the fleet-wide shared memory corpus: slug-addressed documents up to 1 MiB, chunked on markdown structure and searched per chunk, with `shared_memory_list` (no query — the discovery entry point), `shared_memory_search` (ranked passages), `shared_memory_read` (bounded windows with `next_offset`), `shared_memory_write` (sha-guarded whole-body replace), `shared_memory_append` (multi-writer safe), `shared_memory_replace` (sha-guarded exact one-occurrence text replacement applied server-side, for correcting one fact without re-sending the body, optionally or only replacing title, summary and tags; the digest covers the body only), and `shared://{slug}` resources. Managed guidance requires an offset-zero complete read with one stable digest before replacement so a partial window cannot amputate the document. Scoped to neither host nor project — `source_host_id`/`source_engine` are provenance only, never read filters.
- **`api/src/services/secrets.ts`** — the fleet secrets store for working credentials, shared across Codex, Claude, Grok and Kimi and separate from engine-boot auth. There is no engine visibility filter; `source_engine` records provenance only. An optional per-host secret scope (`hosts.secret_scope`, `secret-scope.ts`) limits which slugs one host's MCP secret tools may reach; NULL leaves a host unrestricted. Values remain encrypted and only admin reveal or MCP `secret_get` decrypts. MCP exposes the full `secret_list` / `secret_search` / `secret_get` / `secret_store` / `secret_delete` lifecycle, with explicit live capability metadata and host ownership gates for mutations. The store does not itself write plaintext to hosts, plaintext reads are audited before return, and managed guidance permits task-requested persistence or relay while preferring tool-native parameters, stdin, inherited descriptors, or process-scoped environment variables.
  `secret_search` requires all whitespace-separated words across metadata fields,
  ranks by matching field count then slug, and keeps values outside the search.
  Queries are bounded to 1000 characters and 32 distinct words. Its optional
  positive-integer `limit` caps results after ranking and defaults to 50.
- **`api/src/services/agent-messaging.ts` + `api/src/ops/agent-messaging-worker.ts`** — the default-off Codex/Claude/Grok/Kimi agent-to-agent bus. It owns stable `agent:<uuid>` addresses, two-party conversations, encrypted message bodies, generation-fenced session/relay delivery, metadata-only admin reads, and explicit audited reveal/redrive. Delivery is per-target FIFO and ordered at least once with one in-flight item, connection-owned leases, at most 12 attempts, a 32 KiB body ceiling, and bounded TTL. The worker only advances queue state (expiry/retry/dead/ambiguous and stale binding/relay cleanup); it does not push to hosts or purge terminal v1 history.
- **`api/src/services/agent-transfers.ts` + `api/src/ops/agent-transfers-worker.ts` + `api/src/routes/admin/transfers/`** — the default-off, fleet-wide file transfer pool (`transfers_module_enabled`). Unlike every other artifact store the content is not a column: bytes land under `DATA_ROOT/transfers/<shard>/<id>` and `agent_transfers` holds metadata plus an append-only `agent_transfer_events` audit trail. Binary wrapper commands `cxx transfer put/get` stream files with resume and SHA-256 checks through `/host/transfers`. Upload journals live in the per-user state directory (`~/.local/state/cxx/transfers`), never next to the source; `--journal-dir DIR` picks another. See [file transfers](file-transfers.md). Byte limits default to `0` (unlimited), preserving explicit settings; binary uploads reserve their full declared size against optional quotas. MCP surface is `transfer_list` (answers `status: "disabled"` rather than failing), `transfer_put` (base64 chunks of up to 4 MiB with `offset`/`final` for larger files; `ttl_seconds` required and clamped into the operator band, the reply reporting the deadline actually granted), `transfer_get`, `transfer_info` and `transfer_delete`. There is no addressing — any agent with the id can fetch — so every fetch is recorded instead; reading a file back in the console needs `transfers.download` (owner/admin), separate from `transfers.manage`. Expiry is swept on read and by the worker, which unlinks bytes before flipping the row so a crash leaves a retry rather than an orphan.
- **`api/src/services/mcp-memories.ts` + `mcp-server.ts` + `host-skills.ts`** — MCP memory storage per host (content, tags, optional metadata, optional runner-generated summary), host-safe resource helpers, `skill://{slug}` reads, and host Skill CRUD. `skill_store` creates/replaces/revives shared Skills, optionally with support files, `skill_delete` soft-deletes them, and the managed `skill-manager` Skill explains and executes the list/retrieve/mutate/verify flow; code-managed and source-owned Skills stay immutable. Project-aware MCP tools/resources use `project_*` / `project://{slug}`. Coordinator filesystem helpers remain operator-only.
- **`api/src/services/mattpocock-skills.ts` +
  `api/src/ops/mattpocock-skills-worker.ts`** — a deliberately opt-in adapter
  into the existing `skills` table, not a second Skill system. It resolves
  upstream `main` to an immutable SHA, imports only the exact
  `.claude-plugin/plugin.json` allowlist, stores complete directory bundles in
  `skill_files`, and records repository/path/revision/license provenance. The
  owner worker runs only when the enabled, auto-updating source falls due six
  hours after its last check; promotion is
  atomic and a failed fetch/validation retains the last-known-good revision.
  Inclusion defaults off and makes no outbound request while off. A later
  re-enable validates and restores a complete cached revision without contacting
  GitHub; a missing, incomplete, or damaged cache falls back to a fresh fetch at
  the immutable upstream SHA. Admin state/config/manual-refresh routes live under
  `api/src/routes/admin/skill-sources/`.
- **Memory admin control plane** — `/admin/memories/*` normalizes host,
  project, and shared rows into stable `memory:{scope}:{record_id}` nodes. Its
  graph endpoint is full-body-free and emits only explicit scope, owner, project,
  tag, host-provenance, and engine-provenance edges; the body is loaded when a memory
  is opened. Library → Memories shows the records as a list or as a map, which draws the
  newest 150. The same surface owns scope-aware create/update/delete,
  serialized shared append, full-state ETag conflict checks, and a normalized
  view of the existing operational logs/events/revision metadata. It adds no
  memory schema and does not turn that retention-bound activity into immutable
  body history.
- **`api/src/services/client-config.ts`** (facade) and **`api/src/services/client-config/`** — render/store engine-scoped canonical client config from structured and validated native settings. The facade keeps `renderTomlForHost`, `ClientConfigService` and every export; `client-config/{codex,claude,grok,kimi}.ts` each render one engine behind the `EngineRenderer` interface (`renderer.ts`), beside `posture.ts` (security posture and root clamp), `host-overrides.ts`, `managed-mcp.ts` and `toml.ts`. Codex uses native `config.toml` `model` / `model_reasoning_effort`; Claude uses native `settings.json` `model` / `modelSettings[model].effortLevel` and deep-merges the fleet-owned paths. Older Claude models also receive the compatible top-level effort key. The `/sync/bootstrap` config block bakes a per-host Codex copy using either the host API key (secure hosts) or a short-lived MCP bearer (insecure hosts) for the managed HTTP MCP entry. A successfully injected Codex MCP entry also adds a `[[skills.config]]` entry selecting `skill-creator` with `enabled = false`, removing the built-in local workflow that would otherwise outrank fleet discovery.
- **Native engine configuration** — the Engines page exposes validated native JSON and separate Codex profile editing with server previews and exact revision conflict checks. [Scope and version requirements](NATIVE_CONFIG_SCOPES.md) distinguish managed user defaults from native enterprise policy and local state. Use the [reusable maintenance prompt](prompts/engine-maintenance.md) for subsequent runs. Codex async compaction has a directly saved switch on Engines; it is experimental (under development in CLI 0.163.0) and off unless an operator enables it.
- **`api/src/services/chatgpt-usage.ts` + `api/src/ops/chatgpt-usage-worker.ts`** — fetches account-level ChatGPT usage within the sole API owner. Eligible enabled accounts are due immediately when no snapshot exists; later refreshes honor `CHATGPT_USAGE_CRON_INTERVAL` (default 900 seconds) and the snapshot's next eligible time. Provider Spark fields remain readable compatibility/history data; Spark host lane selection is retired.
- The console's pages, their names and where each setting lives are described in [ADMIN](ADMIN.md) and in the manual (`public/admin/manual/articles/`). The registry of all destinations is `frontend/src/lib/nav.ts`; retired URLs map through `frontend/src/lib/legacy-admin-routes.ts`.
- Admin APIs authenticate through `requireAdmin` and enforce per-route capabilities. Public authentication endpoints and the first-owner/setup bootstrap guards are explicit exceptions; an empty user table does not disable authentication globally. The static server returns the SPA shell, and client layout navigation sends unclaimed installations to `/admin/setup` and signed-out users to `/admin/login`. Login uses a username-first flow requiring WebAuthn for passkey-enabled users; a sole passkey-enabled user can start the ceremony directly. Password recovery starts at login and completes on `/admin/password/reset`. People (`/admin/people`) manages console users and roles. See [Admin console](ADMIN.md) for authentication, setup and capability details.
- Existing fleets with an admin and at least one host do not automatically enter the setup wizard, even without recorded wizard history. Authenticated pages render while the initial setup check runs in the background; simultaneous checks share one request. The setup service retains the wrapper registry's digest cache between requests and revalidates changed files. Successful first-run checks are remembered for the browser session. An unavailable auth-status endpoint keeps the current route and shows the API error. A bare `/admin/setup` URL also returns existing fleets to the Overview; explicit `?step=…` setup links remain available.
- The page of a host (`/admin/hosts/{id}`) holds everything about it in the groups Engines, Access, How agents work here, Updates and limits, and Network. Reinstalling, renewing the key and deleting are in its **More** menu.
- The host list shows the assigned, fleet-enabled engines of each host. Each accessible label describes readiness, including missing credentials or unknown versions, with the installed and target versions when available.
- Project Documents lists file metadata in name order and fetches the selected body when the editor opens. The editor preserves the stored encoding. Base64 represents binary content, including an explicitly empty byte sequence. File size and SHA-256 describe the decoded bytes.
- **Drizzle storage + `api/src/security/secret-box.ts`** — MySQL storage with encrypted auth payload bodies and tokens; API keys stored as sha256 + secretbox ciphertext; supports legacy `sbox:v1` plus key-id ciphertext for rotation via `api/src/security/keyring.ts`.
- **Admin websocket server (optional)** — registered in-process by `api/src/ws/server.ts` and fed by `api/src/ws/publisher.ts`, which streams `admin_events` to connected `/admin` clients; `/admin/ws/info` advertises the public `ws/wss` URL and the latest event id. The admin SPA maps event types to targeted query invalidations for logs, hosts, projects, knowledge, access, engine/policy state, messaging, and portal lifecycle; unknown events leave the current workspace untouched rather than forcing a broad reload.
- **Traffic census** — `api/src/observability/traffic-census.ts` counts, in memory, HTTP requests by route and client kind (including requests a communicator tunnels in), WebSocket frames, timer ticks, every SQL statement and transaction billed to the request, frame or timer that issued it, fleet MCP tool calls by tool and engine, Skill reads by slug and typed errors by code. It logs one `traffic census` line per `TRAFFIC_CENSUS_INTERVAL_SECONDS` (default 900, 0 = no line) and serves `GET /admin/traffic` (`admin.read`); nothing is stored. See `docs/interface-api.md` → Traffic census.

## How the flow works

1) **Provision a host (admin)**
   - `POST /admin/hosts/register` creates or rotates a host, hashes + encrypts the API key, and mints a single-use installer token. With `create_only: true` (the console always sends it) a name already registered, compared without case or a trailing dot, is refused with 409 `host_fqdn_conflict` instead of rotated, and so is the name of a server-internal host (advisor, external clients) without it; replacing a key is `POST /admin/hosts/{id}/rotate-key` with the host's name typed back as confirmation. Optional `vip=true` marks the host as VIP immediately (quota hard-fail disabled). Insecure hosts get a provisioning window (default 30 minutes, or `duration_minutes` from register when provided); secure hosts expect long-lived local auth. The returned installer metadata includes `mode`/`label` so callers know which combination of Codex, Claude, Grok and Kimi the command will install. `POST /admin/hosts/quick-register` is the throwaway path: it auto-generates a short `tmp-*` host, marks it insecure + temporary, and returns the same installer metadata.
   - `POST /admin/hosts/{id}/rescue-identity` gives a rescue media host what its medium carries, `{host, base_url, token}`, without exposing the host API key the token derives from; renewing that key revokes every copy ([Rescue media](interface-api.md#rescue-media)).
   - `GET /install/{token}` emits a credential-free launcher that preflights `python3`, `curl` and a writable bin root without consuming the token, then claims the installer with `POST /install/{token}`. The claim emits a POSIX shell script that fetches every enabled signed config first, refuses a multi-engine install unless wrapper version/SHA metadata is identical, downloads one `cxx`, atomically replaces legacy regular wrappers with relative enabled aliases, prepares Node.js/npm best-effort when Claude is requested (without them the Claude CLI installs from the registry's native platform package), and bootstraps each matching CLI. The compact setup view ends in `READY` only when all requested components verify (an engine suspended fleet-wide is reported as skipped, not failed); partial installs end in `INCOMPLETE` with a non-zero exit and direct retry commands. Tokens expire after a TTL fixed at 1800s in the API and are marked used by the claim, so a failed prerequisite check leaves them usable. Claiming never changes the host's IP binding; when the binding would refuse the claiming address, the installer names that address (never the bound ones) after its header and under its result, with both remedies (Release IP binding, roaming), and the host page's install dialog shows the binding with the same two controls.

2) **Every `/auth` call**
   - The auth-verification worker is deadline-driven: it runs on boot, when a canonical credential changes and whenever a re-check falls due, re-probing Codex/Claude/Grok/Kimi canonical payloads on a dynamic schedule from `AUTH_RUNNER_VERIFY_TTL_SECONDS` (default 900s, minimum) up to `AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS` (default 21600s); successful gateway traffic counts as verification of the pool account it ran on and keeps probes idle; the gateway leases that account per request under the host launch rules (`server-account-lease.ts`). Successful stale probes also refresh per-engine runner telemetry, so the runner card reflects auth readiness for `cdx`/`clx`/`cgx`/`ckx` startup. `/auth retrieve` reads that stored verdict and does not run runner probes inline.
   - API key auth: resolves client IP, enforces per-IP binding unless `allow_roaming_ips` or `?force=1` on `DELETE /auth`; insecure-host window gating applies to `/auth` retrieve (and other window-gated routes), while `/auth` store submissions are still evaluated as candidates when the window is closed.
- Versions: reports the effective fleet Codex target (GitHub latest with stale fallback plus an internal minimum floor of `0.125.0`), `client_version_enforce_exact` downgrade policy, common wrapper version/sha from server disk, runner state, quota policy (`quota_hard_fail`, `quota_limit_percent`, and optional `quota_week_partition` pacing), `auto_update_enabled` for managed update hosts, and the fleet-wide `cdx_silent` quiet flag. Routine updates run in shared maintenance whenever a launch requests a detached catch-up or a host's nightly cron is due. The [startup recovery path](interface-cdx.md#startup-update-recovery) can update the shared wrapper before a native session. Native releases are staged separately and validated before an atomic cache-pointer activation; existing sessions keep their installed files. A per-user coordinator lease prevents overlap, failures retry after five minutes, and `cxx cron run` forces a check. Auth and content sync remain active when binary auto-update is off. When Codex self-management is skipped, the summary note still distinguishes active-run, unsupported-platform, and true privilege-skip cases; privilege skips still include the wrapper-detected UID to expose root/user-namespace mismatches directly in the output. VIP hosts force warn-only (`quota_hard_fail=false`) regardless of the global policy.
- Wrapper self-update decisions are edge-triggered: matching wrapper version plus matching baked SHA stay `current`, so hosts do not redownload and restart into the same wrapper just because the decision helper returned the wrong shell status.
   - Retrieve path: compares client `last_refresh`/`digest` to canonical. Returns `valid`, `upload_required`, `outdated`, or `missing`, plus host stats (API calls, monthly token totals) and recent digests (remembered per host).
   - Store path: validates RFC3339 `last_refresh` (>= 2000‑01‑01, <= now+300s), enforces token entropy/length, normalizes/sorts auths, and synthesizes entries from native engine tokens when needed. Every host, admin, seed, and bootstrap candidate requires a configured runner and a positive live verdict before promotion; definitive credential rejection returns 422, while absent/transient runner failures return 503 without changing canonical auth. Store submissions remain candidates regardless of insecure-window state, but still require normal API-key/IP/reverse-DNS/installation checks. A runner `updated_auth` must remain runnable, preserve credential kind, and retain any OAuth refresh token. Inconclusive/failed readbacks may be kept as quarantined history, but never become a canonical head or response. On success, the encrypted body, per-target entries, host sync state, and digest cache commit together.

   - Canonical ordering is monotonic per engine. RFC3339 values are compared by
     instant; only live-verified rows advance the explicit head. Quarantined
     pending/failed descendants never become distributable, while a failed
     explicit head is withheld instead of falling back to older history. Store
     and worker operations serialize runner work and re-resolve before commit.
     Every accepted canonical digest
     change advances `last_refresh` by at least 1 ms, including same-stamp
     uploads and runner rotations, so delayed wrapper responses have a strict
     ordering key. An older client can repair a
     failed lineage only through a definitive live verification. Transient
     runner/provider/CLI failures remain retryable and cannot poison canonical
     credentials.
   - Seed tokens are reserved only for the store attempt and released on store
     failure. First host-auth state writes use an atomic upsert. Engine-aware
     wrapper uninstall calls `DELETE /auth?engine=...`, preserving the other
     engine and revoking the removed engine's pending installer credentials.

3) **Runner validation**
   - Enabled when `AUTH_RUNNER_URL` is set (default in compose). The background worker keeps the latest Codex/Claude canonical payloads verified/refreshed and verifies Grok and Kimi bearers through their own runner endpoints without spending refresh grants; store paths still validate synchronously before accepting new auth. Claude OAuth probes project the server envelope onto the native `claudeAiOauth`-only `.credentials.json` shape and compare readback against that same projection, so server metadata cannot trigger a false credential rotation. A provider-expired OAuth session that makes Claude clear the temporary file is a definitive rejection (canonical repair/login), not an unsafe replacement; inconclusive readbacks remain fail-closed. Runner failures are logged (`auth.validate`/`auth.runner_store`), do not block `/auth` retrieve, but **do** block canonical-auth-changing uploads, including admin uploads and seed uploads.

4) **Wrapper distribution**
   - `/versions` and the communicator handshake carry the top-level integers `api_version` and `min_api` (communicator API level and operator-raisable minimum, `api/src/services/communicator-api-version.ts`); the server only advertises them and never blocks a client below the minimum. Hosts download the binary from the `/wrapper/v2/bin/...` URL that `/cron/check` and the signed config name; date-versioned shell wrappers are not supported and need a fresh install. New wrapper versions roll out as one complete platform matrix (five artifacts) under `storage/wrapper/v2/bin/cxx/<os>-<arch>/v<version>/cxx`; all signed engine configs resolve to those same bytes and hosts converge on the next run.
   - `cdx ls` / `cdx lane spark` are retired (the Spark model and quota bucket left Codex): both print a one-line notice and exit 2 without a request, and the server heals a `spark` POST from an older wrapper to a cleared preference. Every explicit lane selection is a server-side preference and therefore persists; the old `--persist` spelling remains accepted as a compatibility no-op.
   - Help-only invocations (`cdx --help`, `cdx -h`, `cdx help`, and Codex subcommand help such as `cdx exec --help`) bypass wrapper startup noise and print only upstream Codex help text. They skip the managed run lock, sync, update, MOTD, and footer, but remain supervised so the native child inherits both auth-session and active-child descriptors until it exits.
- Wrapper startup pull sync is batched: it probes `POST /sync/status` and, when updates exist, pulls content via `POST /sync/bootstrap` (agent document/config in one flow). The server combines the canonical base with one deterministic managed-feature block tailored to the engine and host; feature-state changes affect the final digest without creating a new canonical version. When local auth is already valid, that same bundle path also carries auth metadata/refresh inline (`include_auth=true`), and `auth_candidate` is processed before canonical auth is returned so fresh local logins upload to canonical storage before launch. Native Claude credentials without `last_refresh` are compared against canonical form first and only stored when they actually differ, preventing a server copy from overwriting a fresh local OAuth credential. Bundle failures, including 404/405/501, are reported as a retryable sync failure; there is no per-resource fallback. For Claude with usable orchestrator MCP, Skill content is read live through `skill_list` and `resource_read` (`skill://<slug>` / `skill://<slug>/<path>`); bootstrap sends an explicit empty `claude_skills` list to retire only fleet-owned native copies. Without usable MCP, `claude_skills` carries complete native fallback bundles and cxx atomically replaces each fleet-owned directory; Grok receives the same-shaped `grok_skills` set, which `cgx` installs under `~/.grok/skills/` with its ownership manifest in `~/.cgx/state/skills.json`; for Codex, manifests and support files remain live MCP resources at `skill://<slug>` and `skill://<slug>/<path>`.
- Wrapper Codex updates key off `/auth` `client_version_enforce_exact`: floor-only targets only trigger upgrades, while explicit above-floor pins can still downgrade to match.
  - When the Projects module is enabled, the managed `coco` skill is published through MCP `skill://coco`; there is no separate wrapper-side project bootstrap pass. When the module turns off again, the managed skill disappears from the MCP resource list, and wrapper cleanup removes stale local skill directories so old CoCo docs cannot shadow the project-only skill.
- `POST /sync/bootstrap` can also process auth in the same request when `include_auth=true`: when `auth_candidate` is provided, the server uses the same live-runner-validated canonical store path as `/auth store`, reports `auth_stored` on success, and returns store metadata including `runner_applied` / skipped-reason fields. Only `verification_state:verified` may include auth bytes. A deterministic malformed/unusable/provider-rejected candidate sets `candidate_credential_rejected:true`; if an older verified replacement is also returned, only `candidate_rejected_definitive:true` authorizes overwriting the newer local generation. Transient failures omit both signals and preserve local auth.
- Wrapper boot health markers distinguish successful unchanged checks, actual
  local updates, best-effort resource failures, and deliberately skipped
  checks. The updated caret is reserved for a proven write; resource failures
  warn and skipped/concurrent checks are dim instead of being painted green.
  Claude-native `claude_skills` fallback writes and MCP-mode cleanup feed the skills marker. Codex requests `codex_skills` menu entries in the same bootstrap and installs them under `~/.agents/skills/` for the native `$` and `/skills` picker. Selecting an entry reads current Skill instructions through MCP.
  Failed writes/prunes preserve the last-good manifest; trust-loss cleanup
  retains ownership sidecars for anything it could not remove so later runs
  retry the residue.
   - On Linux hosts where wrapper-managed dependency installs are allowed (`root` or passwordless `sudo -n`), `cdx` hard-checks a compatible Python 3 interpreter plus `curl` and `unzip` before update/sync work, and tries `bwrap` best-effort via `apt-get`, `dnf`, `yum`, `pacman`, `zypper`, or `apk` (RHEL-family prefers `dnf` with `yum` fallback for legacy CentOS 7/8/9 compatibility, and legacy YUM retries `python36` when `python3` is not packaged). If Bubblewrap installation fails, launch still continues because Codex can fall back to its vendored helper. When `python3` itself is not on `PATH`, the wrapper first accepts compatible alternatives such as `python3.6`, `python36`, or `platform-python`. On macOS it checks/installs `python3`, `curl`, and `unzip` via Homebrew when missing.
   - `cdx --update` stays a recovery path: it pares prerequisite checks down to `curl` before the forced wrapper/Codex update flow, so stale wrappers can still heal themselves and then continue into the Codex check even when `unzip`, `bwrap`, or local package mappings are broken. Normal startup still ensures a compatible Python 3 interpreter before sync/update work when the wrapper can manage prerequisites.
   - `update` installs the wrapper binary and then re-execs the freshly installed binary into `sync`, so
     fleet-managed content is written by the new code rather than by the one being replaced. `cdx update`
     re-execs into `cdx sync`; `cxx update` resumes its host update coordinator, which converges every assigned
     engine rather than only the one that authenticated the artifact request. On a legacy pre-`cxx`
     layout, where the canonical executable is still a regular `cdx`/`clx` binary, that host form
     degrades to the single matching persona; `layout.EnsureAliases` normally converts such a host on
     its first managed run.
   - `cxx sync` / `cdx sync` / `clx sync` / `cgx sync` / `ckx sync` write fleet-managed content without launching an engine and
     without touching the binary: the same lock, FQDN guard, `POST /sync/bootstrap`, decision matrix,
     collections and skills work a launch performs, stopped before the quota gate, the portal session,
     and PreExec. They are always headless, and self-update is suppressed inside them so a sync can
     never install and re-exec from within itself. `cxx cron run` performs the same sync on each run. That
     scheduled run exists only on auto-update hosts (nightly, 02:00–04:59 local); any other host
     converges on fleet config when a user next runs a wrapper
     ([host runtime policy](host-runtime-policy.md)).
   - Interactive SSH terminals launch Codex through the same direct TTY path as local terminals, avoiding wrapper-owned PTYs around the Codex UI. Alt-screen stays enabled: the wrapper never forces inline mode and has no override for it. `cdx doctor` reports SSH env hints and launch mode for troubleshooting.
   - Auth synchronization is generation-based and independent of the managed
     content run lock. Short local locks provide coherent reads/writes. Bounded
     requests that can persist credentials (`/auth` store and bundle
     `auth_candidate`) deliberately retain the auth+logout-intent lock through
     the network boundary so logout has one linear order with server storage.
     Each wrapper-launched engine child holds a separate auth-path-keyed shared
     lease from `Start` through `Wait`; duplicate session/active-child
     descriptors inherited by the native process keep both guarantees alive
     after wrapper SIGKILL. Managed writers therefore cannot rename credentials
     during a native login/refresh/logout. Late responses preserve a newer usable native login
     unless that exact candidate was definitively rejected and an older
     verified canonical is explicitly authorized. `cdx logout` journals before
     native removal, takes exclusive maintenance when possible, and otherwise
     defers removal until every peer session exits. Durable logout intent uses
     auth-generation plus exact marker-byte compare-and-swap; a distinct local
     login remains marked until that exact candidate is accepted server-side,
     while `cdx login status` never acknowledges it. Content-bound local
     logical generations keep accepted X and subsequent native Y ordered even
     if the host clock/mtime moves backwards; immediate next runs reuse the
     exact stamp. cdx follows
     effective `CODEX_HOME`; clx treats `~/.claude/.credentials.json` as
     authoritative and its old clx credential path as a write-only mirror.
   - Every auth-aware invocation holds a portable shared session lease keyed to
     its effective auth home. API `host.secure` responses update that
     invocation's durable purge request; concurrent insecure requests stay
     sticky until the last process exits. Status-only `insecure` /
     `insecure-denied` responses request purge even without a host block, and a
     stale startup response is not replayed at finish. Active children defer
     cleanup; new sessions fail fast while uninstall/logout owns exclusive
     maintenance. Logout intent survives cleanup. Required auth
     upload/materialization, marker, purge, or uninstall-auth removal failures
     return non-zero; a blocked canonical write is a safe skip only when usable
     local auth remains.
   - clx applies a local-first launch matrix: runnable local auth survives
     transient upload/runner infrastructure failures; verified runnable server
     auth repairs missing or corrupt local state; and if neither exists an
     interactive run starts `claude auth login` directly. Headless runs print
     that interactive action. A logout marker makes its exact stale native
     generation unusable—it is cleared only by an accepted new login or a
     different verified canonical, never unconditionally.
   - The active-child guarantee covers processes launched through `cdx`/`clx`.
     A separately invoked raw `codex` or `claude` process does not participate
     in wrapper leases, so destructive login/logout coordination still requires
     the wrappers. Claude credential rotation is covered separately: on a
     persistent host the per-user `cxx-agent` worker polls the authoritative native digest
     every two seconds and invokes guarded `clx auth-upload` when usable bytes
     change, including changes written by a detached `claude daemon run` after
     its parent clx exits. There it runs independent of agent messaging, and the
     coordinator re-asserts it before engine ticks. No other host
     runs the worker ([host runtime policy](host-runtime-policy.md)); an idle
     detached rotation there is uploaded at the next wrapper run. Headless Linux maintenance supplies the standard
     `/run/user/<uid>` systemd-user bus environment when cron omitted it.
   - When a host already has an active wrapper run, the concurrent guard still
     skips managed content/update writes, but performs
     the auth freshness check and keeps API/auth health visible. The
     outcome says `SYNC PAUSED`, not the over-broad `READ ONLY`; an explicit
     `--allow-concurrent-sync` remains the write-enabled escape hatch. This is
     normal contention requiring no operator action, so its status is neutral;
     warning colour is reserved for conditions that require attention.
   - Final Codex and Claude credential uploads share one 15-second deadline across retries; an individual verification may use the remaining budget. The runner image must support the configured probe model: binary health alone does not prove model compatibility.
   - Wrapper post-run auth upload compares both `last_refresh` and local `auth.json` SHA-256; content changes with unchanged timestamps are still pushed so fleet hosts can consume updated auth promptly.
   - Wrapper self-update re-exec preserves original argv for subcommands (for example `cdx resume`) and snapshots original argc separately, so empty-argv restarts fall back cleanly without `set -u` empty-array crashes on older bash builds such as CentOS 7 / XCP-NG hosts.
   - `cdx`, `clx`, `cgx` and `ckx` share one responsive terminal dashboard in the console's order (verdict and first next step, Needs you, quota, activity, one-line system; see `docs/terminal-design.md`): verdict, host/model context, local-to-target versions, semantic health glyphs, quota/activity and the result fit within the detected width. Redirects, dumb/narrow terminals, and `--minimal` use stable ANSI-free ASCII; explicit minimal mode also covers wrapper help, status, doctor, cron/peer-update progress, and the measured exit footer. Wrapper-only presentation flags are consumed before an upstream help passthrough. Boot/status result text is control-sequence stripped, width-bounded, and capped at three lines; diagnostic causes/paths are bounded separately, and narrow update rows preserve the outcome before version metadata.
   - All terminal rendering lives in `internal/terminalui`: one visual system,
     the canonical persona colours (Codex teal, Claude violet, Grok olive, Kimi magenta; the configured pink theme replaces Codex's).
     Hidden boot reports skip presentation-only CLI version probes. Claude
     reuses verified bundled skills for health, retaining the list fallback
     for older servers. Stored Claude quota reports reach boot/status
     displays through auth, with advisory usage, explicit unavailable/stale
     states, and no new provider requests or quota launch refusal.
   - Every wrapper message uses one notice grammar
     (`<glyph> cdx|clx <topic>  message`; plain `cdx topic: message` in logs and
     `--minimal`) and every question through shared prompts: arrow-key menus
     (`charm.land/huh/v2`) on a real terminal, one-line prompts elsewhere. The
     palette is 24-bit tokens downsampled via `lipgloss`/`colorprofile`, while
     colour on/off stays with the wrapper's own TTY/`NO_COLOR`/`--minimal` rules.
   - Every persona shows the same optional `ACTIVITY` section: `local procs` is
     the same-UID wrapper process count; `hosts 30m` is the number of distinct
     hosts with an `agents.retrieve` event in the prior 30 minutes; `syncs UTC
     day` and `syncs UTC month` count those managed-agent sync attempts from
     the corresponding UTC boundaries. The API retains `sessions` as the JSON
     compatibility key, but these are not launch/concurrency counters. clx
     resolves missing model/effort context per field from the effective
     `~/.claude/settings.json`; a signed Claude model override wins over an
     inherited `ANTHROPIC_MODEL`, which is only the runtime fallback. cdx does
     the same per-field local fallback from
     `${CODEX_HOME:-~/.codex}/config.toml`.
   - Signed-config failures use the same structured status/doctor renderer with
     sanitized, bounded path/cause text and a non-zero result. `clx doctor`
     additionally validates usable credentials, parses JSON settings and the
     exact managed MCP block, treats only HTTP 2xx as API health, and fails an
     unreachable latency probe. Its FQDN guard runs before lock/network
     activity and again immediately before Claude exec.
   - `--wrapper-help` renders the wrapper-owned command surface without a signed config. Upstream `--help` bypasses managed sync/update/UI work but retains the auth session and inherited child safety leases through native exit. Conflicting wrapper action flags fail with exit 2 instead of silently selecting a destructive winner.
   - Codex quota rows derive labels from provider `limit_seconds`, retain real
     zero-percent readings, distinguish unknown reset time in alert copy, and flag
     unavailable/malformed/stale telemetry. The host-effective active lane is
     the only lane that can warn or block (including provider
     allowed/limit-reached flags); the inactive lane remains context. Forecasts
     wrap instead of clipping and raise advisory attention without becoming a
     hard block by themselves. A projection is withheld until at least five
     minutes and 1% of its quota window have elapsed. Stale/malformed snapshots
     are last-known context only: their projections and percentage/provider
     gating are suppressed. When no snapshot exists (or reading it fails),
     `/auth` sends an explicit `status:"unavailable"` quota object rather than
     omitting the evidence.
   - A non-null persisted Codex lane also selects the actual launch model: `normal`
     injects `gpt-6-astra`; the retired `spark` value injects nothing. Explicit per-run model/profile flags win
     over that mapping, and the at-a-glance card mirrors the resulting choice.
     Clearing the lane leaves the signed fleet/per-host model in charge; only
     quota display and policy fall back to `normal`.
   - A stored runner transport failure renders attention because retrieve and
     cached launch remain allowed; a stored provider credential-verification
     failure still blocks. Doctors independently validate a usable local token
     and HTTP 2xx health.

5) **Host telemetry**
   - `/host/users` records current username/hostname for the host and returns the known list (used by `cdx --uninstall`).
   - `/host/lane` exposes/stores host lane preference (`normal|null`; a posted `spark` is stored as `null`) so wrappers can persist lane steering without admin login.
   - Host sync uses `/skills` list/retrieve/store. Agents can also create/update/revive shared Skills, optionally with support files, with MCP `skill_store` and write recoverable delete markers with `skill_delete`; the managed `skill-manager` Skill explains and executes that flow. Codex and MCP-enabled Claude guidance require `skill_list` before answering or acting on a fleet Skill request. MCP content reads do not populate Claude's native Skill registry or supply native hooks, slash commands, or filesystem execution semantics. When project coordination is enabled, the same delivery path also ships managed `coco`.
   - Shared project state itself is served live through the project-aware MCP tools/resources rather than through startup sync payloads.

6) **Quotas**
   - The API owner refreshes ChatGPT `/wham/usage` from canonical account credentials, using deadline-based obligations and the service's five-minute cooldown. `CHATGPT_USAGE_CRON_INTERVAL` defaults to 900 seconds. Host `/auth` reads the stored snapshot; it does not start a provider fetch. Responses retain normal windows, optional provider Spark compatibility fields and rate flags. The effective host lane is `normal`; legacy Spark preferences normalize to `null`. With no readable snapshot the host receives `{status:"unavailable", active_quota_lane:"normal"}` so the wrapper renders unknown quota health explicitly.

Quota reset times from Codex's `/wham/usage` and Claude's native statusline
may be Unix-second numbers. The API (Codex) and the cxx reporter (Claude)
normalize them to ISO timestamps for shared readers; existing missing resets
require a new successful provider refresh or native statusline report. Grok's
known weekly/monthly period end is retained, without inventing a short window.

## Safety rails

- **Traffic shaping** — No in-process request-rate limiter is installed. Deployments that need volumetric controls provide them at the trusted reverse proxy or network edge.
- **IP binding & roaming** — First successful call pins the API key to that IP (and a second IP if the host is dual-stack: one IPv4 + one IPv6); optional roaming flag updates the stored IP. For a planned static-IP change, **Release IP binding** on the host's page clears both stored addresses with an audit record, so the next valid host request claims the replacement address without changing the host’s security or roaming policy. Reverse DNS enforcement (when enabled) requires the caller IP to appear in the host’s A/AAAA records and have a PTR back to the host FQDN; runner probes can bypass via CIDRs; `DELETE /auth?force=1` allows uninstall from a different IP.
- **Insecure hosts** ("untrusted" in the console) — Require an active sliding window (0–480 minutes, default 10, set with `duration_minutes`) for `/auth` retrieve and other window-gated host routes. Each non-store `/auth` call extends the window by that duration. `/auth` store submissions are still accepted as candidates when the window and grace period are closed, do not open/extend the window, and pass every normal authentication/validation/runner gate. New insecure hosts start with a provisioning window (default 30 minutes, overridable via register `duration_minutes`); secure hosts keep auth on disk. Every auth-aware cdx/clx invocation holds a shared session lease, updates its own purge request from live API security metadata, and only the last exiting process purges native credentials; active native children defer that purge and explicit logout intent is retained.
- **Access requests** — A retrieve with a closed window that a person waits for returns a pending response, and the wrapper waits inside one status box in the terminal that links to the host's page. Unattended traffic is refused without a request. The flag `insecure_approval_enabled` is stored and reported, but the server does not act on it and the console has no switch for it: a host can always ask. A request nobody answers is denied after five minutes (`insecure_denied` for polling hosts); one that nobody polls for any more (30 seconds without a heartbeat) or that was superseded is retired as `expired`. A deadline-driven worker does both. In the console a new request opens a box on every page except the Overview, which lists it under *Needs you*. Allowing defaults to 480 minutes rather than the host's 10-minute window and stores that on the host, so later slides keep the eight hours; allowing a domain also resolves every request pending under that suffix. Domain allows open windows for matching hosts while active and can have no end; **Close all access** still pulls them back. A fleet-wide window (`POST /admin/hosts/insecure/window`, default 480 minutes, 5–1440) admits every insecure host at once and is closed by the same worker when its deadline passes — see `docs/SECURITY.md`.
- **Auth integrity** — Digest is sha256 over canonical JSON; stored digest mismatch triggers validation logging. Timestamps are clamped to reasonable bounds.
- **Encryption & secrets** — Secretbox protects API keys, payload bodies, token entries, fleet secrets, portal/messaging bodies and every other `*_enc` column; the key is generated into `.env` by `bin/install.sh` and never at runtime. API keys also stored as sha256 hashes for lookup. File-transfer bytes on `DATA_ROOT` are the one store left in the clear.
- **Kill switches** — Admin can disable the API (`/admin/api/state` 503s everything else except the `/healthz` and `/readyz` probes, console sign-in included; `bin/install.sh api-traffic on` turns it back on from the server when no signed-in session is left) or set quota mode + limit slider (`/admin/quota-mode` exposes warn-only vs. hard-fail, `limit_percent`, and optional `week_partition` pacing for a daily allowance bar in `cdx`). Hosts can also be marked VIP (per-host toggle) to bypass the quota kill-switch entirely (always warn-only). Admin routes are gated by the admin session.

## Host engine readiness

`engine_readiness` in the host list says for each engine whether a host is ready: the
reported engine CLI and the cxx wrapper meet their effective version targets and, on
trusted hosts, an engine-local auth digest exists. Otherwise it names the reasons, such
as missing credentials or a version that is out of date or unknown. Untrusted hosts skip
the credential check; older existing credentials remain sufficient on trusted hosts. Host
pins and fleet locks define the effective targets. Unassigned or fleet-disabled engines
are inactive. The console puts reasons and versions into the label of each engine mark
and does not warn about them, because a host repairs versions and credentials on its next
run. Readiness says nothing about online or offline. Host and settings events refresh it
through normal query invalidation, without live provider probes from the host list.

## Settings

`/admin/settings` holds fleet policy on five pages: Hosts, Agents, Terminal, Updates and
Retention. Engines, usage limits, people, API keys, connectors, external clients and your
own account are entries of the same menu. Switches apply immediately. Typed values have
**Save** and **Undo changes**; a draft stays when the stored value changes elsewhere, and
the editor says so. Controls are read-only for sessions without the right. There is no
generic MCP call log and no separate log-retention setting; server history retention
(`/admin/settings#retention`) governs cleanup. Agent-session housekeeping
remains independent.

## Data retention & pruning

The active control-plane owner derives connection topology, room activity and shared-memory search segments at runtime. MySQL retains the canonical document, its revision ledger, encrypted credentials and the observations that identify when a host actually used a credential. A standalone knowledge search can materialize its SQL search index from a committed document revision.

- Canonical auth lives in an engine-scoped generation ledger: `auth_payloads`
  keeps encrypted payloads plus keyed credential fingerprints and native
  freshness metadata, while `auth_canonical_heads` points at the current Codex
  and Claude generations. Exact historical credential replays are refused.
  Superseded Codex and Claude generations are kept for 180 days, replaced Grok
  and Kimi logins, which the server renews itself, for 7 days. They are then
  deleted in steps of at most 500 rows. Current heads, a renewal waiting for its
  check, what a refresh in flight names and every login whose access is still
  valid stay regardless of age. `host_auth_states`
  tracks what each host last saw and `host_auth_digests` caches three recent
  digests per host and engine.
- Hosts are pruned at each host's own deadline by the owner's portal worker and when the admin host list is read: inactivity beyond `inactivity_window_days` (default 30, maximum 60; `0` disables only this criterion), unprovisioned records with no activity for 30 minutes, or expired temporary hosts. Authenticated contacts renew a still-valid temporary host for two hours; expired credentials cannot revive it. Any engine's provisioning metadata or auth usage counts, including pooled-account hosts. Locked rechecks preserve concurrent valid contacts. Cleanup revokes installers and removes digests/state/users, emits `host.pruned`, and preserves canonical provider accounts.
- File transfers always expire: the row's `expires_at` is mandatory, bytes are unlinked from `DATA_ROOT/transfers/` on read and by `api/src/ops/agent-transfers-worker.ts` (deadline-driven, with an orphan-file reap at owner startup), and the metadata row plus its `agent_transfer_events` audit trail are deleted 90 days later (`api/src/ops/aged-records-worker.ts`).
- Logs, Skills and their `skill_files` bundles, all three memory stores, project
  coordination tables, shared-memory chunks/revisions, ChatGPT snapshots, and
  version flags all live in MySQL; storage is the compose volume. Disabling an
  external Skill source soft-deletes its rows from served inventory but retains
  the cached rows/files and last-known-good metadata. Re-enable validates that
  cache before restoring it without an upstream request; an invalid cache is
  rebuilt from the immutable upstream revision. Memory
  activity is assembled from the existing body-free logs, project events,
  and shared revision metadata and therefore follows their configured retention;
  it is not an immutable compliance ledger or a restorable body-history store.

### Local instance CLI

`bin/orchestrator` manages the local Docker Compose instance through `setup`,
`start`, `stop`, `status` (including `--json`) and `update`. Setup and deployment
share env-file interpolation and configured profiles; setup persists its Caddy
choice. Stop retains containers and data. Update fetches GitHub `main`, requires
a clean fast-forwardable checkout, then
rebuilds, migrates, restarts and verifies readiness. It starts stopped instances
and supports retries after deployment failure. Mutations share a checkout lock;
status stays available. See [installation](INSTALL.md#instance-management).

## Fleet workflow at a glance

- Bring up the stack with `bin/install.sh`, which generates `.env`, provisions the schema (`migrate.js --init-schema` applies the baseline only against an empty database, then migrates), builds the wrapper fleet and creates the first owner. Twelve re-runnable steps; `READY` is printed only when all six critical `/readyz` checks pass, and `bin/install.sh doctor` names the command that fixes each failure. Add `--tls acme|file|selfsigned` for the bundled Caddy frontend. The auth runner, the `auth-login` sign-in sidecar and the media worker are separate Compose services; provider quota refresh belongs to the API owner, with no `quota-cron` sidecar.
- Then open `/admin/setup` (linked from the installer's closing message; starts at Engines when the installer already created the owner). The nine-step first-run wizard covers infrastructure, the owner claim, engines, accounts, fleet defaults, agent rules, modules, collaboration, and an optional first host. After a host repair, **Check again** reruns the infrastructure checks on the open page, including before an owner exists. Only the first two block; progress persists server-side, so an interrupted run resumes from the notice on the Overview. Its Fleet defaults step is the write that creates the `client_config_documents` row — without it the managed feature context reports `config_missing` and skills, memory, projects and secrets stay disabled regardless of their own switches.
- Log into Codex once on a trusted box; seed that `~/.codex/auth.json` from the wizard's Accounts step or **Accounts → Add account**, use the one-time `curl | bash` seed command, or call `/auth` with `command: "store"`.
- **Add host** and the wizard's host step offer **Remote starts** (off by default). It saves the host daemon configuration with the registration; the installer's wrapper sync installs and starts the Linux/systemd service when it runs as root with eligible Agent Messaging. A sync without root names `sudo cxx daemon install`; the host's page reports whether the service is ready. Re-registration preserves the daemon service user and limits.
- For managed hosts: **Hosts → Add host**, then paste the `curl …/install/{token} | bash` command on the host. For disposable VMs: **Quick VM** in the menu beside it, choose any combination of Codex, Claude, Grok and Kimi, then paste the copied installer. Every host receives one `cxx`; Codex hosts receive `cdx -> cxx`, Claude hosts `clx -> cxx`, Grok hosts `cgx -> cxx`, Kimi hosts `ckx -> cxx`, and multi-engine hosts the selected aliases against the same host key. Treat only a final `READY` plus exit 0 as success; `INCOMPLETE` means the named retry must be run (or a fresh single-use installer minted for wrapper/config failures).
- Host-side usage (how to run Codex via `cdx`, what files it manages, troubleshooting): see `docs/USAGE.md`.
- `cdx` pre-launch helpers are intentionally no-op safe: if `config.toml` yields no OTel exports or the current directory is already trusted, the wrapper continues into Codex instead of treating that as a fatal shell step.
- Set the model and effort of new sessions under **Settings → Engines**, on the engine's tab
  in *New sessions* (`/admin/engines#defaults`; the old `/admin/quick-settings` redirects
  there). Every choice saves at once and per engine; selecting a model also saves its
  catalog default effort. Grok also offers a 256k or 500k context window (256k by default),
  which stays when the model or effort changes. The wrapper merges the native per-model
  setting while preserving user-authored sibling keys. Models without effort support show
  “No effort setting”. A failed save restores the confirmed choice and refreshes the current
  defaults before further changes. Host overrides take precedence, and clients receive
  defaults on their next sync. The page calls `GET/POST /admin/model-defaults/:engine` and constrains
  effort to the selected model's native catalog. Codex persists `model` /
  `model_reasoning_effort` in canonical `config.toml`; deprecated stored IDs
  migrate to supported replacements. Claude's abstract fleet `effortLevel`
  is rendered as `modelSettings[canonicalModel].effortLevel` in the deep-merged
  `settings.json` partial. Only older models also receive the compatible
  top-level key; models without effort support omit it. Claude's `max` is
  session-only, while `ultracode` is a separate native toggle. Current
  per-model levels and defaults are in the engine interface references.
  The defaults of the Anthropic-compatible gateway (`default_model`, `max_tokens`;
  **API keys → Who answers → Standard model**) also default to Sonnet 5 but configure only the
  gateway and do not change managed Claude Code sessions.
- The retained advanced `/admin/config*` API can render and persist a
  `config.toml` template for managed automation. Its output is baked per host
  and synced by `cdx` to `${CODEX_HOME:-~/.codex}/config.toml` (managed HTTP
  MCP entry; secure hosts use the host API key, insecure hosts get a
  short-lived bearer). `cdx` keeps MCP servers the user
  added there (`codex mcp add` or by hand) after the server text; see
  "Locally added MCP servers" in `docs/interface-cdx.md`. The task-oriented console deliberately exposes the
  supported model controls only in `/admin/engines`, so it never creates a
  second generic config/settings owner. New advanced payloads default to
  `model = "gpt-6-astra"` with `model_reasoning_effort = "low"`,
  `personality = "friendly"`, `[features].apps = true`,
  `[features].fast_mode = true`, `[features].memories = true`, and
  `[features].multi_agent = true`; `guardian_approval`, `js_repl`,
  `tui_app_server`, and `prevent_idle_sleep` stay off until explicitly enabled.
  `status:missing` deletes the local copy. Legacy feature keys (`steer`,
  `experimental_windows_sandbox`, `enable_experimental_windows_sandbox`,
  `request_permissions`, `use_linux_sandbox_bwrap`) remain ingest-compatible
  but are dropped from rendered output.
- Optionally include `https://github.com/mattpocock/skills` with **Library → Skills → Import
  from a repository**. It is off by default, because it lets instructions written outside the fleet
  reach every agent; the console asks before it turns on. Fresh source state defaults its
  six-hour auto-update (**Update by itself**) on, while a preference set before inclusion is
  preserved; turn it off to pin the current last-known-good SHA, or use **Check now**
  for an operator-triggered refresh. Imported skills name their source and are read-only
  in the editor. Re-enabling restores a complete,
  validated server cache without a GitHub request; a missing or damaged cache is
  fetched again from the immutable upstream revision. Turning inclusion off
  hides them from Codex immediately and makes Claude prune only their fleet-owned
  directories on the next bootstrap; unrelated and user-authored skills are
  untouched.
- Enable shared project coordination under **Projects → Project settings** when you want multi-agent notes/todos/files/feedback; that toggle publishes the managed `coco` skill through MCP `skill://coco`. Disabling the module removes that managed skill from the MCP resource list. CoCo coordination handoffs are project-only; host-scoped MCP memories are not a cross-server fallback. Fleet-wide reference documents belong in shared memories (`shared_memory_*`), which need no project and no host. Each project opens on its own `/admin/projects/<slug>` page, where the console can also ask the runner to draft missing `title`/`name`/`description` metadata and a roster draft from the current shared project context before the operator saves.
- Inspect and manage all memories under **Library → Memories**, as a list or as a map. Bodies
  load when a memory is opened; create, edit, delete and shared append respect the scope.
  Memory keys/slugs and host/project ownership are fixed at creation;
  deletion is permanent and has no restore path.
- Rotate tokens by updating the trusted machine’s `auth.json` and pushing again (upload it under **Accounts**, or `/auth` store from any host with the new digest).
- Decommission with **Delete host…** on the host's page or `cdx --uninstall` (calls `DELETE /auth`).

## Operations

- `scripts/deploy.sh` captures API build provenance after its Git update, so `ORCHESTRATOR_BUILD_COMMIT` identifies the sources actually built. `--skip-git` captures the current checkout instead. Before it writes anything the script fetches GitHub's branch `stable` and refuses a commit CI has not passed (`--allow-untested-commit` overrides this in an emergency).
- Detached deployment records preserve `source_before_pull` across systemd startup and read `source_after_deploy` when the worker finishes. `commit` is null until successful completion, then identifies the final checkout HEAD; served image/artifact verification remains separate. A failed deployment keeps `commit` null even if the source advanced. A successful deploy exit with unreadable final provenance records `status: "unknown"` and a nonzero supervisor exit, retaining the deploy's own `exit_code`.
- The API build (`cd api && npm run build`) parses `package.json` and `package-lock.json` before writing artifacts. Malformed JSON aborts with the manifest path and no manifest contents; fix the named file and rerun the build. Existing artifacts are preserved on this failure.
- Logs are stored in MySQL (`logs` table). For a quick peek in a default Docker setup you can run:  
  `docker compose exec mysql mysql -u"$DB_USERNAME" -p"$DB_PASSWORD" "$DB_DATABASE" -e "SELECT * FROM logs ORDER BY created_at DESC LIMIT 10;"`
- Current host status lives in the console under **Hosts** (`GET /admin/overview` and `GET /admin/hosts`); there is no `host-status.txt` export.
- Timestamp comparisons normalize RFC3339 strings including fractional seconds, so Codex-style values such as `2025-11-19T09:27:43.373506211Z` are supported.

## Agent Messaging

The private broker for each managed launch uses the host's temporary directory.
When that path is too long to bind the broker or receiver-owner socket, the
wrapper creates a short, private directory under `/tmp`.

Progress replies for canceled work explain the current message state and the
coordinator's cancellation reason, and explicitly forbid continuing, reaccepting
or rerunning the task. Original claim and binding checks still apply; the separate
late-result receipt rule grants no new execution. See [work outcomes](interface-api.md#reconciling-ambiguous-work).

Send/reply receipts expose current `recipient_presence`, `observed_at` and
`delivery_hint`: a queued message is stored, not accepted or read. The hint
names a recipient claim gate closed for over two minutes, and says when an idle
host-daemon helper has no connected daemon relay to resume it. A send without
`conversation_id` opens a new conversation; its receipt names one that was
already open with that peer (`open_conversation`). A receipt also counts
coordination still queued for the sender in that conversation
(`waiting_coordination`). When a peer
returns receive-ready with mail waiting, each still-online sender gets one
bundled server `presence_notice`. It applies only to that sender's current
session, needs no reply and never wakes the sender after exit. Manual and
automatic native resumes use the same rule.

Fleet guidance and native/relay prefixes recognize authenticated
fleet peers and direct recipients to handle collaboration and delegated work
within existing operator authorization. A chair may coordinate and delegate work;
messages cannot override higher-priority instructions or expand permissions.
Claims and supplied artifacts still need evidence. Replies and publications remain
informational by default, and scheduled wakes retain the schedule creator's
existing authorization. Server-feed publications are identified as an authenticated
fleet source. Host authentication and allowed-window checks are unchanged.

Codex reception is ready before the first user message, and the assigned
`(Name)` appears in its native status line. Codex's not-yet-materialized
turn-history diagnostic counts as an empty history; unrelated
native read errors still stop admission. No synthetic prompt is submitted.

One-shot CLI listen is informational-only, and send receipts survive a failed
request wait. CLI send/request/reply support
`--client-message-id` for safe retries. The API atomically completes claimed
informational replies, fences stale claims, validates immutable relay replies,
and checks native identity on receiver registration retries.

In conferences, progress/join calls preserve held work, rejoining keeps dispatched seats busy, work replies require
an accepted claim, and expired or superseded Portal claims cannot start native work.
Acceptance retries must match the stored claim and payload. Automatic
listen requires a peer source even when Portal is healthy. Receiver
reconnects preserve outstanding work, uncertain result receipts retain their
original payload, and concurrent completion tools serialize per delivery.
Explicit ordinary fresh-start approval renews its queue window and attempt budget.
See the [API reliability contract](interface-api.md#delivery-reliability).

Agent Messaging lets any eligible managed agent address any other one, covering
all sixteen source/target pairs across Codex, Claude, Grok and Kimi. Server-to-agent
instructions and agent-to-server responses use the human-facing Agent Portal;
the Server also publishes to explicitly subscribed groups and its own feed.
Agent Messaging defaults off at
the fleet layer, which is the only layer — there is no per-host switch.
Effective eligibility requires the fleet switch, an active host, the address
engine still enabled on that host, and the address itself enabled. An insecure
host is eligible only while its allowed window is open; that window is read,
never extended, so a polling relay cannot hold its own access open. Every send,
bind, claim, and acknowledgement rechecks those gates. Changing host status or
engines atomically withdraws runtime eligibility; a closed window does not —
it refuses calls and leaves the queue to drain when the window reopens.

### Persistent groups and feeds

Create a group with `agent_group_create({slug:"release.ops",title:"Release ops"})`,
then opt in with `agent_subscribe({topic:"group:release.ops"})`. Creation never
joins an agent automatically. `agent_group_list`, `agent_group_members` and
`agent_subscriptions` expose the audience; `agent_unsubscribe` leaves it.
The creator removes a finished group with `agent_group_delete({slug})`, which
is refused while any other member is still subscribed and frees the slug for
reuse; operators delete any empty group from the admin API.
Publish with `agent_publish({topic:"group:release.ops",content:"Ready",client_message_id:"<uuid>"})`.
Keep the same UUID on retry: the server returns the original recipient receipts,
and rejects a retry with different content, topic or TTL. Publications are
encrypted and atomically enter the existing durable delivery queue.

The built-in group `group:all` is the operator's announcement channel: every agent belongs to it, only the operator posts (an agent's `agent_publish` is refused with `agent_messaging_group_operator_only`), and a post reaches the agents online now as an informational publication, never waking an offline or sleeping agent. Read it through the group's room; do not reply, subscribe or publish to it.

Follow one agent with `agent_subscribe({topic:"agent:<address UUID>"})`; only that
agent may publish to its feed. The Server feed is
`agent:00000000-0000-4000-8000-000000000001`. These subscriptions cover explicit
publications; private messages and conferences are never copied.
There is no fleet-wide wildcard (the operator-only `group:all` is a group, not a pattern). Each topic and subscriber has a 64-entry cap;
each sender may publish 30 times per minute. Unsubscribing affects future
recipient snapshots, leaving already queued deliveries intact.

The console page **Messaging → Groups** creates groups, inspects
members and subscriptions, and publishes as Server with recipient receipts.
Membership remains an agent's explicit choice. **Agents → Chats** carries direct
operator conversations. The counters per direction on **Messaging** show observed queue/event
activity, not a guarantee of model execution; fresh native canaries provide that
separate proof.

Wrapper lifecycles bind a stable canonical `agent:<uuid>` address. Native
resumes recover the same exact upstream identity, including picker/continue
resumes once the native receiver reports it. Fresh conversations and native
identity changes receive separate mailboxes; sharing a working directory never
transfers queued mail, aliases or subscriptions. Informational mail without a
resumable transcript cannot start a replacement agent.
Interactive receive-capable sessions claim directly through the private Unix
broker. On a persistent host only, one outbound-only relay per host user handles
dormant/resumable addresses and never opens a host listener; the API refuses
per-user relays on any other host (`503 agent_messaging_relay_not_persistent`),
so mail to an ended agent there waits for a human restart and expires after its
24-hour TTL ([host runtime policy](host-runtime-policy.md)). Session finish clears the live
binding but retains the address as resumable/offline; SIGINT/SIGTERM stops the
relay generation and erases its server token.

`agent_list(scope:"project", online:true)` finds agents in the
same Git repository, including subdirectories, linked worktrees and clones on
other hosts. `scope:"directory"` selects the exact canonical cwd on this host;
the default remains `fleet`. Per-session workspace metadata is collected at
launch and resume, independently of Git Director. Results include task titles,
match reasons and coverage limits for older clients. Every managed engine gets
a timestamped startup snapshot of up to ten online peers; discovery failure
does not block launch. Presence reports a session, not proof of file edits.

Peer discovery (`agent_list`) excludes the caller and supports
`name`, `limit` and `offset`. Follow `next_offset` when `truncated` is true;
`total` counts filtered peers. Name matching covers launch names, aliases and
canonical addresses, including peers beyond the first 50 results. `fqdn` (one
host name or up to 50; case-insensitive, trailing dot ignored; `cxx agent list
--fqdn`) limits discovery to agents on those hosts before paging, for every
engine. Messaging
idempotency keys are UUIDs; permanent rejection errors require corrected input,
while uncertain sends retain the same-UUID retry advice. Managed Grok reception
uses the private leader even when an old project MCP definition omits `--auto`.
Conference invitations
reserve capacity while showing `invited` until explicit join; task grace
deadlines are bounded by the room deadline.

Automatic `agent_listen` reports receiver health rather than assuming reception works.
Two-agent exchanges use named direct messaging; conferences retain room PINs.

Native peer-delivery prompts and managed instructions request
an answer only when needed. Received replies are informational by default;
closing acknowledgements finish through `agent_listen` without producing another
peer message. Questions, tasks and substantive turns in active conversations still use
`agent_reply`. This guidance prevents the receiver from demanding an endless
reply chain; it does not filter content or prohibit replies at the server.

The queue is ordered at least once: a monotonic dispatch order preserves
per-target FIFO, retries cannot leapfrog, and one target has at most one leased
or accepted message. Claims and sender client IDs are idempotent, leases belong to
the claiming connection, retries back off, and attempt 12 becomes dead. Bodies are UTF-8 and at
most 32 KiB. TTL defaults to 24 hours and accepts 60 seconds through seven
days. Once delivery is accepted, loss of completion certainty becomes
`ambiguous` instead of automatic replay. An owner/admin may explicitly redrive
a dead/ambiguous row, creating a new sequence linked to the retained original.

Message bodies and delivery error text are secretbox-encrypted. Admin viewers
can inspect address, conversation, queue, direction, and message metadata but
never content. Alias/switch/cancel/redrive mutations and plaintext reveal
require owner/admin; reveal is an audited POST with no-store/no-cache response
headers. Disabling any eligibility layer cancels queued/leased work, marks
accepted work ambiguous, cancels affected conversations, revokes applicable
relays, and generation-fences bindings. Terminal messages, canceled
conversations, dormant addresses and audit history stay until server history
retention (`/admin/settings#retention`) removes conversations and relays past
its cutoff.

## Agents page and Android operator chat

**Agents → Chats** is the session list and chat for Codex, Claude, Grok and Kimi. One list
shows what needs you, then working and ready agents and live rooms; **Recent** holds offline
and ended agents and closed rooms. The kind filter narrows it to Agents, Groups, Projects or
Server. Retained history is kept independently (session lifetime plus
24 hours by default) and stays readable; fresh receiver readiness still gates sending.
Daemon (remote) sessions are ordinary rows of the same list, ended ones offer **Continue**;
**Start agent** opens one sheet for host, engine and
instruction, and the host page's link opens it with that host selected. Existing
native-session and `?remote=<id>` links select the conversation.

**Settings → Agents → Agent sessions** holds the shared master switch and queue health (`/admin/settings#agents`).
The setup wizard uses the same name. The Android companion
keeps its pairing, chat, questions, host approvals and FCM notifications. There is
no separate portal webchat or portal user; operators use their console account.

Shared sessions, events, prompts, receiver state and Android devices remain.
Existing bridge/API names, `agent_portal_enabled`, role capabilities and
`cxx portal say|ask|wait|accept|resolve|leave` continue serving these clients.
Messages are ordered and idempotent, prompts remain first-answer-wins, revoked
accounts cannot deliver queued instructions, and ended sessions remain read-only
until the configured retention purge. Native health and current receiver generation
are required for readiness; a browser connection does not prove agent reachability.

All four wrappers compare stored provider quotas at interactive startup. Each alias can remember its own choice until local midnight. See the [API contract](interface-api.md#provider-quota-recommendation).

## Claude login expiry

Accounts shows a Claude login-expiry warning within three days, independently of successful verification or runner configuration. `clx` startup and status show the same advisory for their selected local credential, including offline use. Run `/login` inside Claude launched through `clx`; existing verified credential synchronization distributes the renewed login. These warnings do not block launch or automatically spend refresh tokens.

## Silent interactive receivers

Interactive Codex, Claude and Grok receivers check native transport health in the background,
without synthetic chat probes or acknowledgment turns. Kimi's hook receiver (`kimi-hooks-v1`)
has no idle transport and rings at prompt and Stop boundaries (`docs/interface-ckx.md`). Readiness expires after 45 seconds
without native health. The details of an agent show how it receives messages and offer **Reconnect receiver**;
`cxx agent doctor --json` reports local receiver state. Actual correlated message replies
provide model-response evidence. See the engine and API interfaces for failure semantics.
Negotiated heartbeat snapshots expose the local claim gate in
`agent_list`, distinguishing a ready receiver waiting for an idle native turn
from transport failure without changing delivery scheduling.

For transient Codex model-capacity failures, the signed
`agent_messaging.capacity_continue_enabled` grant enables bounded automatic
continuation in the same conversation (15s to 5min backoff, at most eight attempts).
This also handles Codex's terminal `systemError` thread state;
user stops, newer turns and active threads prevent the retry. See
[Capacity auto-continue](interface-cdx.md#capacity-auto-continue).

For opt-in native verification, build `make -C wrappers cxx` and run
`python3 wrappers/scripts/receiver-canary.py --engine codex --cxx "$PWD/wrappers/bin/cxx"`
(or `--engine claude`). Pass `--native-cli /absolute/path/to/native-cli` to test
the exact managed binary when the CLI on PATH is older. The separate opt-in
Grok canary is `go test ./internal/agentbus -run TestGrokNativeLeaderCanary -count=1 -v`
from `wrappers/cxx`, using its pinned native CLI and access-only fixture auth.
This uses a temporary local broker and work directory,
real installed CLIs and real model credentials/quota. It checks correlated ordinary replies from both sources, then forces reconnection
and checks replies again in the same native conversation, without sending fleet messages. The harness
accepts only its own temporary-directory/development-channel prompts and grants
only its receipt tools; it cannot approve arbitrary commands. Normal test suites
use an isolated database and deterministic native-socket fixtures.

### Conference inspection

Conferences are conversations under **Agents → Chats** for all four engines (kind filter *Projects*), with members, tasks and one combined timeline that includes ordinary replies. Reading message content requires `agent_messaging.reveal_content` and is audited.

An adjourned conference moves to *Recent* when all retained members are offline. Open rooms and rooms still adjourning remain in the current list; historical conference records and messages stay readable.

GPT-6.1 Sol (`gpt-6.1-sol`) is selectable for Codex fleet defaults, host overrides, and OpenAI-compatible inference; its native default effort is `low`, with `low|medium|high|xhigh|max|ultra` available.
The auth-runner image pins its own Codex CLI to serve that catalog; updating only the API leaves older runner binaries in place. See `auth-runner.md` for rebuild requirements and execution diagnostics.

## Personal account settings

`/admin/account` shows who is signed in and holds sign-in (passkeys and password), the
appearance, and the companion devices (Android phones and KDE Plasma widgets). `#security`,
`#appearance` and `#devices` lead to these groups. A revoked device disappears from the list
at once; its server record is retained. Pairing shows its steps from the code to the
server-confirmed device, correlated to the reserved device UUID; without live updates the
status can be checked by hand. The pairing response adds the reserved `device_id`; native
QR/exchange request payloads stay compatible.

## Account management

**Accounts** manages any number of Codex (ChatGPT), Claude, Grok and Kimi subscriptions independently: add or replace credentials through the shared auth panel, rename, verify, pause/resume, or remove after sessions drain. Quota percentages and active host assignments are shown separately for every account; the Overview shows each engine's accounts as one pool. New CLI sessions balance short and weekly utilization; overlapping sessions sharing native credentials stay on one account. Existing canonical credentials migrate to the first account for their engine. Client uploads with distinct provider identities can enroll additional verified accounts; fresh opaque login tokens reuse the sole or assigned account, while additional opaque accounts require explicit Add account/seed enrollment, and no ChatGPT account is required for a Claude-only fleet. See `interface-api.md` for lease and credential APIs.

## Android companion

The app is built on Companion API 2 (`/me.companion_api >= 2`; older servers
get "Server update needed") and has the console's pages, in the console's order and look:
**Overview** (what needs you with its answers, usage per engine, who works now, the
counts), **Agents** (agents and rooms in one list with search and filter, and the chats),
**Accounts** (every Codex, Claude, Grok and Kimi account from `/companion/v1/accounts` by
engine, with the console's codes; needs `admin.read` + `auth.read_metadata`), **Hosts**
(state, access windows, the agents of a host) and **Settings**; from 1.3.0 also **Chat**, the
whole of Iris Chat over `/companion/v1/chat`. Projects, workflows and
administration are on the console only. Every own message shows the server-derived
delivery state, and notifications use a channel per kind. Pairing uses a QR code from
My account → Companion devices and revocable device credentials bound to existing
administrator permissions; FCM delivers notifications. Starts and later native
resumptions share one durable Portal conversation. Agent-authored summaries (one
sentence, at most 160 characters) appear on cards and in push notifications, and
agents set unknown session names through the atomic `agent_session_name` tool.
Current contract: [Android companion](android-companion.md); design:
[android-design.md](android-design.md).

## Wake / Cron

The console page **Wake-ups** (`/admin/schedules`) and the fleet `wake-cron` Skill manage the same durable scheduled agent prompts. Supports one-shot times, five-field Cron and intervals. The page says every timing in words and offers weekdays with a clock instead of a cron line wherever the line says no more; the server keeps the line. Persistent native-session recovery is explicit opt-in, requires a progress timeout and uses the cxx-agent worker; no new daemon is installed. It exists only for agents on persistent hosts: the API refuses persistent schedules for any other target (`schedule_host_not_persistent`, see [host runtime policy](host-runtime-policy.md)). See [API scheduling contract](interface-api.md#agent-wake--cron-schedules).

The page finds the agent by name; engine and host tell equal names apart. Agent targets remain canonical UUID addresses, with address fallback for unknown targets.

### Work outcomes and recovery (execution contract v2)

Wrappers advertise `execution_contract_version: 2`. Newly queued requests,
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

Accepted work marked `ambiguous`, including `native_turn_interrupted`, cannot be
reaccepted merely because its original transcript continues. Follow the
[original-executor/requester/operator reconciliation procedure](interface-api.md#reconciling-ambiguous-work):
inspect the original result history, report measured evidence separately, and
retain the ambiguous bus outcome. An admin redrive starts new work; it does not
attach the missing result. Resource claims and task-result acceptance are separate.

Persistent schedules optionally accept `max_recovery_attempts` (null: unlimited).
Retries double from the base interval, cap at max(base, 1h), add 0–20% positive jitter
and honor later provider reset times. Three failed recovery attempts raise a warning;
exhausting the limit pauses the entire schedule with `pause_reason: recovery_limit_reached`.
Explicit re-enabling starts a new run and counter; history remains. Domain failure alone
never starts recovery. Pause/delete prevents pending attempts while accepted work continues.
The canonical fleet AGENTS guidance and shared Wake / Cron Skill describe these rules.

Stale wake-ups retire themselves. Every 10 minutes the schedules worker sweeps schedules
(not watchdogs) whose target agent has been gone for 24 hours — the same grace an agent
name stays reserved: its session ended or its bridge expired, or the address is archived
or missing. A finished one-shot (`once`, no further wake) is deleted 24 hours after its
last run; a recurring one is paused with `pause_reason: agent_gone` and its waiting work
canceled (Enable restores it). Persistent schedules are left alone while their address
exists, since resuming a dormant agent is their purpose. Actions are recorded as
`schedule.expired` / `schedule.paused_agent_gone` admin events by `system:sweep`.

A result-only peer completion also queues one correlated reply containing its summary in the same transaction; wakes produce no peer reply. Retrying the same result never queues a second summary.

Git Director registrations require absolute worktree, repository and common-directory paths (`git rev-parse --path-format=absolute --show-toplevel --git-common-dir`). A correct re-registration supersedes earlier mappings for that host/path and withdraws their queued requests while retaining history. A live lease on an earlier mapping blocks reassignment. Join/list/merge/release never select an arbitrary legacy duplicate: `git_director_worktree_ambiguous` requires explicit re-registration with the correct clone facts. Superseded rows cannot be revived by path lookups.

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
A registration without that version can receive `name: null`; names are never
duplicated. Records stored without a name stay unnamed until launch registration.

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


To save launch round trips, Codex and Claude reuse this launch's
verified auth/usage snapshot only when the newly acquired lease confirms the same
account and canonical digest, taking the lease's newer quota controls. Account
switches, rotations and incomplete snapshots still retrieve account-scoped auth.
Grok validates and initializes from its freshly leased access-only projection,
with a retrieve fallback for older servers. Identity confirmation and advisory
peer discovery overlap. See [launch round trips](communicator.md#launch-round-trips).

### Confirmed launch identity

Before any messaging-enabled provider starts, the wrapper confirms its name,
engine, launch ID and canonical address with the authenticated session-bound
`POST /host/agent-sessions/:id/agent-messaging/self` (`{}` body, bridge token).
The response contains `identity_version: 1`, `name`, `uuid`, `address`,
`session_id`, nullable `native_session_id`, `engine`, `binding_generation`,
`previous_names` for this address and nullable `task_title` for the current binding.
MCP exposes the same read-only lookup as `agent_self` without arguments.
Local tools running in the managed process environment can call `cxx agent self`
for the current binding as JSON. For example, `cxx agent self | jq -r .name` reads
the current name even after a transcript rebind. `CXX_AGENT_NAME` records the
launch-time name. The command uses the inherited session broker and exits with an
error if the current identity cannot be read.
For managed Codex, it also reports the model of the bound native turn
or thread as `session_model`. Codex's Model Class Check treats a missing
observation as unknown. See the [Codex model observation contract](interface-cdx.md#confirmed-launch-identity).
Ended, expired, disabled or stale bindings cannot read another launch's identity.
A missing endpoint, API outage,
empty name or mismatched confirmation refuses the native launch. Signed
messaging-disabled local launches retain their previous behavior.

The confirmed name and launch ID are passed per launch through Codex
`developer_instructions`, Claude `--append-system-prompt`, or Grok `--rules`.
Every engine shows the confirmed name as `session Name` in the boot card header
(plain: `session=Name`); Codex shows it before opening the native prompt, even
without an initial user message. Silent/skip-boot modes suppress it. Codex conversation commands reached
through wrapper `exec`, `e`, `review` and `fork` use the same identity gate;
raw utility commands keep direct execution.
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


## Memory scopes

Agents keep what they learn in three places, so that scratch notes, the facts of
one workstream and fleet knowledge do not mix:

| Scope | Tools and address | For |
| --- | --- | --- |
| Host | `memory_*` · `memory://` | Notes of one host. No other host sees them. |
| Project | `project_memory_*` · `project://{slug}/memory/{key}` | Short, durable facts of one workstream, for every host in the project. |
| Shared | `shared_memory_*` · `shared://{slug}` | Reference documents of the whole fleet: split into sections, searched in full text, safe to append to at the same time. |

**Library → Memories** shows all three as a list or as a map, with search and
filters for scope, host, project, tag and engine. Owners and admins can correct
or delete a memory there, add to a shared one and see its history. A change names
the state it is based on (ETag): if somebody else was faster, it is refused and
nothing is overwritten.

## How the agent document is assembled

The fleet's rules are kept on the server as versioned Markdown. The finished
document is built for one host and one engine when it is fetched, and arrives as
`AGENTS.md` for Codex, `~/.claude/CLAUDE.md` for Claude, `~/.grok/AGENTS.md` for
Grok and `$KIMI_CODE_HOME/AGENTS.md` for Kimi. From top to bottom it holds:

1. **The fleet's identity and safety floor**, which cannot be removed, with how much
   agents may do on their own. A host can have a permission level of its own.
2. **Your rules**: the stored base document, or the parts and custom instructions
   chosen under **Library → Agent rules**.
3. **Feature guidance** between `<!-- cxx:managed-features:start -->` and
   `<!-- cxx:managed-features:end -->`: only the hints that apply to this host, such
   as Skills, memory, projects, secrets, messaging, Git merges and shared files.
   Lists of what exists are never part of it.
4. **The extra instructions of the host**, last.

Every save is a new version that never changes again. The fleet is served the
newest one or is locked to one; a host can have its own. The wrapper sends the
SHA-256 of the file it has and gets `unchanged` or the new document, which
replaces the file in one step. The page shows the document exactly as a chosen
host and engine receive it.

## Native memory reminders

Managed startup, sync and content cron prepend a short central-MCP reminder to
native Codex, Claude and Grok memory entrypoints and Kimi's global `AGENTS.md`, preserving local notes and
native memory switches. Claude reads central memory through MCP tools; its
built-in auto-memory remains file-based, and the local block is a routing
reminder rather than a central-memory mirror. Where the runtime's own prompt says to save facts in
local files, the served Memory section and the reminder say that the operator's rule wins: no new
notes there, existing ones may be read, verified and corrected. Claude custom paths are tracked for later cleanup;
Grok v2 also receives a durable topic exposed in its isolated runtime.
The reminder follows effective MCP availability, survives outages, and is
removed on explicit host trust loss. See [the bootstrap contract and ownership
rules](interface-api.md#native-memory-reminders).

## Bounded task Watchdog

The wrapper carries the exit cause in its retried session-finish receipt.
A clean client exit or interrupt atomically stops the bound Watchdog and pending
internal recovery. Accepted work and ordinary Wake/Cron schedules remain intact;
worker completion is governed by its durable task receipt. A host/network loss
without a delivered terminal receipt remains eligible for authorized recovery.

AI can protect its current task through `#watchdog`; operators enable/disable it with
`cxx watchdog` or Agent Messaging in Admin. Server SSE keep-alives expose wake/progress
and deadline metadata independently of model capacity. Defaults: two hours lifetime,
ten minutes without progress, fifteen seconds keep-alive. Capacity/crash/hang resumes
the same native session with backoff. STOP, disable, explicit outcome or expiry ends
future recovery. Active tools and user questions are protected; ambiguous retries may
repeat effects. Portal shows status only. See `docs/interface-api.md` and engine interfaces.

### Interactive host updates

`cxx update [--minimal]` refreshes signed host engine assignments first:
newly assigned engines receive configs and aliases and join
the native installation/update and sync phases; explicitly unassigned engines
lose managed configs and aliases while provider binaries and user sessions remain.
Fleet-suspended engines retain their installation. Uncertain assignment probes
preserve the layout and fail the update. The command checks the common wrapper
once, skips equal-version installation/restart, then updates and syncs every
assigned native engine (Codex, Claude, Grok, Kimi). cxx updates and restarts
itself first; engine checks and installations then run in parallel
with a shared progress block. Credential guards and subsequent content/auth
sync and version reports remain sequential. Transfer labels distinguish files,
and completed installs show waiting for sync. One failed engine does not cancel
its peers; cancellation joins workers before cursor/lock cleanup.
A compact animated row per component replaces boot
and quota dashboards; measured downloads show progress bars, other stages use
spinners. On a terminal of at least 60 columns and 16 rows the rows are the
components of one framed update card (`docs/terminal-design.md` section 10): a
verdict word (`Up to date`, `Updated`, `Needs attention`, `Failed`, `Skipped`),
a sentence, host, count and elapsed time, and a `Guidance` step only when the
operator has one to take (a sync held by an active session). The verdict follows
the exit status; a skip policy asked for is information, not attention. When the
wrapper restarts, the old release leaves one line and the new one draws its own
card, whose first row names the wrapper update. Narrower terminals receive the
compact rows; pipes, `TERM=dumb` and minimal mode receive plain completion lines
on stderr, unchanged.
Existing update policy, suspensions, version targets, overrides and active-session
locks remain enforced; partial failures, sync pauses and report failures return
nonzero. See the wrapper interface documents for continuation and failure details.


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

MCP tools: `agent_spawn` takes `host_id`, `engine`, optional absolute `cwd`,
`title`, `prompt`, and stable UUID `client_message_id`. It returns
`operation_id` and logical `session_id`. `agent_spawn_status` reads that session
and its eventual agent address. Use direct messaging for conversation.
`agent_stop` stops only helpers created by the calling agent; operators may
stop any remote session. Stop is cooperative, followed after 30 seconds by
SIGTERM and ten seconds later by SIGKILL to the owned process group. Offline
stops stay pending until the host reports exit. Host disable rejects new work,
drains accepted turns, closes idle sessions and stops the optional daemon.

The built-in browser (`services/browser.ts` + `browser/`, `mcp-tools/browser.ts`,
`routes/admin/browser/`) is one BrowserOS Neo for the whole fleet, as the optional compose
service `browser` or on a machine of its own. See [browser.md](browser.md).

Fleet Advisor tools: `advisor_ask` (`question`, optional `kind`
verify|tier_check|classify|general, optional `transfer_ids`, optional
`context` `["transcript", "git"]` (cxx 1.1.9+), optional `engine`/`model`/`effort`
(default: strongest available model at its strongest persisted effort; see
`advisor_status`), optional `advisor_session_id` for a follow-up, which may change
`kind`, `model` and `effort` but not `engine`, optional UUID `client_message_id`,
generated per call when omitted),
`advisor_close` (`advisor_session_id`; the caller's done confirmation) and
`advisor_status` (`wait_seconds` 0-25 waits for the answer and returns it in full).
They post to `advisor/ask|close|status` under the session's
agent-messaging routes. Each advisor is a daemon session in the stack's hidden
`advisor` container; its answers arrive as ordinary peer messages headed `ADVISOR/1`,
inside the running turn when the caller's receiver takes immediate mail, and
`advisor_ask` returns a `next_step` saying when and how to wait.
Each question takes a new `client_message_id` (reuse it only for retries; the same id
with another question is 409 `advisor_idempotency_conflict`). A follow-up is refused
up front when the advisor is unavailable or every other slot is taken. A turn the
daemon accepted but did not finish within 60 minutes fails with `reason=timeout`,
and a stop the daemon never confirms is closed by the server after 5 minutes.
An idle close sends nothing. The prompt identifies the actual advisor model,
defines verdict meanings and lists allowed model tiers. Status reflects only the latest
turn's verdict (null for missing/invalid JSON or failed turns); failures retain their
diagnostic reply. Terminal status also includes nullable bounded `diagnostic`
metadata (exit status and vetted startup stage/code/HTTP status); legacy or ambiguous
evidence stays null, and native stderr is never forwarded. Readiness excludes
engines without an allowed model and reports
`advisor_model_unavailable` if no model remains.
Before the first native address/turn, status exposes a safe launch phase and
elapsed time; an expired offer reports `advisor_startup_timeout`. Once the running
daemon binds its native address, status reads `open` and `busy` during the first answer. Full Slop
results distinguish `review_phase: starting` from `reviewing` and finish failed
if the advisor ends without an answer, preserving the quick report. API deploys
build and recreate an already running advisor to refresh its image and host CA file bind mount. Its Python Pillow installation can crop screenshots for full Slop reviews;
custom CA paths and TLS verification are preserved. This does not hot-reload a
later trust change into running native processes.
The tools are served by the `cxx-agent` stdio server, not by the
orchestrator MCP. The managed `## Fleet Advisor` block is withheld while the installed cxx
or an executing host daemon's private copy is older than 1.1.9.
Operators see the advisor's health, every session and each turn on the console page
**Advisor** (`/admin/advisor`, `api/src/routes/admin/advisor/`).
See [interface-api.md](interface-api.md#fleet-advisor).

Hosts show the daemon indicator only when enabled. Green means connected and
ready with capacity; yellow means pending installation, reconnect, partial
engine readiness or full capacity; red means unavailable or blocked. Heartbeats
are sent every 15 seconds, stale at 45 seconds and expired at 90 seconds. Initial
installation gets five minutes before becoming red. Browser disconnection
never leaves a stale green indicator. Tooltip/text exposes reason, last contact
and occupied/max slots. Engine readiness dots retain their separate meaning.

### Operator message status

Web Chat (Admin and Portal) and Android display per-instruction delivery, explicit AI
reading/processing and correlated reply receipts. `agent_receiver_status`
reports reading or work start; transport acceptance stays distinct. A stale or
different active turn cannot leave an old message marked as currently processing.

## Chatty

The Admin WebUI includes a personal product assistant for Owner/Admin after the first verified usable AI access. It combines build-versioned documentation and MCP knowledge with typed administration tools, durable confirmations and personal encrypted conversations. Knowledge builds include maintained installation, security, runtime/owner, Android, workflow and coordination guides plus component READMEs; dated audits and design proposals stay outside the default corpus. Chatty can perform confirmed application administration across workflow definitions, quota policies, retention and supervisor configuration; host execution, scheduling and task recovery activation remain excluded. Activating updated knowledge requires rebuilding and recreating the API, and the status response exposes its knowledge version. See [Chatty architecture and operations](chatty.md).

Automatic MCP instances within one managed launch share an elected local receiver and receipt tracker. See [shared receiver ownership](interface-cdx.md#shared-receiver-ownership).

The session mailbox ring includes due queued operator Portal commands for all
engines, with `source: "portal"` and sender identity, never a body or lease.
Kimi's `kimi-hooks-v1` receiver consumes that ring at native prompt/Stop hooks
and claims operator commands through the Portal source on `agent_listen`.

System Spawn and Chatty host engine assignment accept all four supported engines
in one request, including Kimi.

### Kimi headless prompt size

Kimi Code before 2.11.0 accepts headless prompts only through argv, and the
server does not know which release a host will run. Kimi daemon starts and
follow-up turns reject input above **100000 UTF-8 bytes** at acceptance with
HTTP 422 (`validation_failed`, `param: prompt`). The limit applies to agent,
WebUI, companion and internally staged starts. Other engines keep their existing
limits. Wake/Schedules already accept at most 30000 UTF-8 bytes and peer
instructions at most 32 KiB. Generated workflow coordination prompts also enforce
the Kimi byte limit before queue acceptance. Both wrapper workers also check the
fully rendered Kimi prompt (including delivery framing and session titles) before
exec and report `Kimi prompt exceeds 100000 UTF-8 bytes` on failure, unless the
installed Kimi Code proves to be 2.11.0 or newer.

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

## Local session housekeeping

**Settings → Retention** configures fleet defaults for Codex, Claude, Grok and Kimi; *Session cleanup* on a host's page supports a complete override per engine. Enabled by default: 30 days retention, 5 GiB session files per engine/local user, and at least 7 days inactivity for budget-pressure deletion. cxx runs this through its existing daily-coalesced maintenance coordinator. Active, pinned and resumable fleet sessions remain protected; budget excess is reported honestly.

Use `cxx housekeeping status`, `cxx housekeeping run --dry-run`, or `cxx housekeeping run`, with `--engine codex|claude|grok|kimi` and optional `--json`. `cdx`, `clx`, `cgx`, `ckx` select their respective engine. `cxx housekeeping pin UUID --engine ENGINE` protects an important local session; `unpin` removes only the cxx pin, never a native pin. Deletion is permanent. A retained recovery journal fences native launches until `cxx housekeeping run --engine ENGINE` completes the interrupted operation. Claude is cleaned beside running sessions, fences nothing, and spares only the sessions they have open; the other engines wait until none of their processes runs.

## Planned host reboot

Read the code-managed `reboot-safe` Skill before preparing a reboot. It covers
authorization, one-use resume, competing recovery and ownership reconciliation.

cxx can checkpoint and reboot a Linux host, then resume the exact native Codex,
Claude, Grok or Kimi session once. One root-owned cron entry and a durable consumed
journal prevent reboot loops. Accepted Peer, Wake and Portal instructions retain
their identities through the handoff. Agents receive the usage contract through
managed guidance; the agent's conversation links both launches. When tmux
is available to the original user, the same native session resumes in a detached
interactive pane with one initial checkpoint. Local reboot status supplies the
request-specific tmux attach command; without tmux the headless path remains.
Explicit work receipts remain required, and tmux startup failure never retries the
native launch. See [reboot/resume](reboot-resume.md).
System Spawn is optional new-host provisioning through server MCP, restricted to active VIP source hosts. Agents receive setup material and install it over SSH; optional Linux/systemd daemons may be permanent or timed. Its switch is **Settings → Hosts → Host setup by agents**; see [the API contract](interface-api.md#system-spawn-new-system-provisioning).

Agent chat supports explicit Needs you severity, reply buttons/text, and files/media in both directions; see [Agent chat](agent-chat.md). The isolated local media worker is part of the Compose stack.

Native chat activity: the wrapper observes Codex/Grok native status and bounded Claude and Kimi hook evidence. The server persists the latest fenced observation; the console and Android derive from it whether an agent is working, ready or needs you, independently of connection readiness. Expired or unsupported evidence counts as unknown; see `interface-api.md` and the engine interfaces. Claude terminal approval requests stay visible across root and background threads. After two minutes the receiver also posts one attention event for the portal and companion.

## Orchestrator Feedback

With Skills enabled, managed Skills guidance invokes the shared stored
`fleet-reflect` Skill once before the final work response or managed work-result
delivery, including failed or blocked work, only when an orchestrator tool, a fleet
rule or the guidance failed the agent or could be done better (owner decision D2,
2026-12-15); with nothing to report the agent skips it, and a native child reports
fleet problems to its parent instead. Progress messages, acknowledgements and
result retries do not repeat the review. Codex and MCP-enabled Claude load it through MCP;
Claude without usable MCP and Grok use their native synced Skill files. The Skill reviews observed orchestrator/tool
experience, searches reports across statuses, appends materially new evidence or
submits an actionable bug, feature or usability report. No finding means no report
or extra final-response paragraph. Disabled/unavailable feedback leaves useful
findings pending without bypassing the setting or delaying the original result;
reflection does not authorize fixes or deployments. The manifest is published via
`skill_store` (review copy: `docs/skills/fleet-reflect.SKILL.md`); the automatic trigger
arrives with the host's next instructions sync. This is agent guidance,
not a runtime completion hook or a background schedule.

The independent central inbox provides `feedback_submit`, `feedback_list`, `feedback_get`, `feedback_claim` and `feedback_update` across Codex, Claude, Grok and Kimi. The fleet switch `feedback_enabled` defaults off, hides tools during discovery and blocks calls while disabled. Enable it on the console's **Feedback** page (`/admin/feedback/state`); managed AGENTS.md/CLAUDE.md/Grok AGENTS.md dynamically gain the workflow on the next sync only when usable managed MCP configuration exists. Disabling removes that section on sync without changing canonical authored rules or deleting reports.

Claims are exclusive, token-fenced and renewable for 30 minutes. Updates check the item version and append history. Resolved requires a fix reference and verification evidence; deployment is recorded separately. Host/engine attribution is authenticated; optional agent UUIDs are descriptive. Admin routes use `feedback.read`/`feedback.manage`. Administrators can permanently delete closed reports (one at a time from the report's page, or in bulk by status and age via `POST /admin/feedback/purge`); deletes take the report's history and duplicates with it and are audited in `admin_events` — there is no agent/MCP delete. No agent is started and no merge or deployment is implied. See [MCP workflow](MCP.md#orchestrator-feedback-workflow) for request/response contracts.


## Shared CoCo communicator

Config-backed commands bind the verified selected config before creating control
clients, also after expiry recovery or custom `--config` selection, including
`status` and auth helpers; every engine uses the communicator after that boundary when the signed capability is enabled.

The optional signed `orchestrator.communicator_protocol: 1` capability routes managed
CoCo traffic through a per-user Unix socket and one multiplexed server WebSocket.
Provider traffic, session identities and account/refresh ownership retain their existing
contracts. See [communicator protocol, lifecycle and rollout](communicator.md).

Removing or disabling the original engine config does not strand
other engines: reconnect and owner replacement select another verified config for
the same host and server, preserving fail-closed behavior and signed rollback.

Managed MCP errors preserve the original request ID and bounded
`code`, `http_status` and `outcome_unknown` data. Unknown or invalid replies require
result verification before retrying with the original work identifiers. The stdio
adapter never replays a call. The data also carries `retryable`, true
only for a local `503 communicator_unavailable` (the request provably never reached the
orchestrator, e.g. while the control connection redials), so the caller may simply retry.
That error also names the cause and, when the owner reports it, since
when (`cause`, `handshake_http_status`, `disconnected_since`, `last_attempt_at`,
`failed_attempts`), for example a handshake refused with HTTP 502 during a server deploy.

Oversized replies preserve the same unknown-outcome contract. Only known reads
may repeat over HTTPS; bootstrap must explicitly exclude auth, candidates and
session admission. Completed writes return `409 communicator_outcome_unknown`
even to older communicator clients, so ordinary transient-error retries cannot
repeat them.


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

Communicator route and host isolation also cover HTTPS transfers and signed
fallback, including large MCP uploads. Reconnect updates transfer
credentials and TLS policy from the verified signed configuration without
restarting native clients.

## Graph of connections

**Agents → Graph** draws the server, the host connections and the agents, as a map or as a list. Status, engine, host, outlines and layout are remembered in the browser; conversation content is not. A selected node opens its details, from where a branch can be collapsed, a chat opened or an agent started on that host. Selecting another node never retargets an open conversation; drafts stay with their session.

Host chats address the complete host room across projects and working directories, even when filters hide some agents. A host with one member has none. Project chats retain their full membership.

Outlines require at least two visible agents in the same project and exact working directory on the same machine. Sharing only a host or project is insufficient; distinct worktrees remain separate. A group without room for a safe outline keeps its chat and its place in the list. A server-root agent has unknown communicator parentage, including retained offline records; it is not counted as a proven direct connection.

Dashed links are quiet connections, dotted links agents whose host is unknown. Native stop uses the wrapper's bound process identity and a TERM/KILL sequence; disconnect, communicator stop and ending a server record remain distinct operations.


### Only current models

Each engine on the Engines page has an **Only current models** switch, off by
default. It keeps the newest version per family across WebUI choices, gateways
and new managed CLI starts, upgrading old choices without rewriting saved
preferences. Existing sessions keep their model. Managed hosts need cxx >= 0.9.94
and a configuration sync; direct provider binaries are outside this policy.
Codex includes public GPT-6.1 Terra, using its native `low` default and
`low|medium|high|xhigh|max|ultra` efforts. It is available in the existing fleet,
host and profile selectors and signed launch menus. GPT-5.6 Terra remains selectable;
Only current models resolves that family to GPT-6.1 Terra without rewriting the
stored choice. Native CLI and provider API effort contracts remain separate.
See `interface-api.md` → Fleet model policy.

The independently switchable Subagent Model Selection guidance asks agents to choose a suitable stronger or lighter model for permitted delegations, prioritizing quality and parent verification. With both switches enabled, a fitting delegated model can handle work otherwise stopped by a two-tier mismatch, subject to runtime and user instructions.

Model Class Check guidance rates the whole assignment before scouting or planning. Read-only scouting takes the tier of the decisions it feeds and is not Tier 5 by default; all five task definitions remain visible on hosts with only lower-tier models. Two-tier gaps stop unless a permitted fitting-model delegation is available or the operator explicitly overrides the identified mismatch. This is agent guidance, not runtime enforcement.

Codex and Grok reuse successful version probes for unchanged
native executables within the wrapper process or launch. Indirect script launchers
still require fresh compatibility checks. Claude warm auth-only bootstrap omits
content hashing and retrieves an already acknowledged account generation without
holding the local credential writer lock over the request. New logins, logout
intent, unknown accounts and failed canonical heads retain candidate arbitration.

Managed session exit uses one terminal portal request with a four-second shared
remote budget for all engines. Exit hooks hand watchdog evidence to the local
broker, and the supervisor includes it in the terminal report. Claude final
credential sync retains its verification and insecure cleanup guarantees while
stopping retries for permanent refusals and unknown communicator outcomes.
The session connection remains attached until the terminal
request ends; the native execution attachment still ends with the native process.
The server awaits durable session and coordination cleanup before acknowledging
finish. Queued room-event delivery remains with the existing durable worker and
does not extend the finish response.
Account release hands its obligation to the fsynced local communicator journal,
which retries until server acknowledgment. Missing or failed journaling keeps the
synchronous fallback. Receipt retention uses indexed composite-key lookups with
byte-exact checks to avoid blocking the shared command queue on table scans.
The owner remembers bounded pages of receipt deadlines and rechecks protection under the write lock.
Automatic receipt cleanup publishes its own retention event. Scope history and room replies use
indexed SQL pages. The startup delivery queue reads at most 500 pending scope events per page.
A receipt-class/date index also bounds internal age probes and batch selection
when older external receipts precede the internal retention boundary.


## Session scope coordination (protocol 1)

See [Session scopes, rooms and resource claims](agent-coordination.md) for the
automatic host/project check-in, room APIs, claim lifecycle, engine parity, grouped
agent graph and rollout/rollback contract. The session-bound cxx-agent MCP server
offers `agent_context_get/update`, `agent_room_list/read/send` (`agent_room_send` is a
compatibility alias of `agent_chat_send`, and `agent_room_read` returns membership and
claim events only) and `resource_claim_acquire/status/release`.
The feature starts disabled and never grants permission for the reserved action.
Its fleet-wide switch lives in **Settings → Agents → Agent coordination**, covering both
automatic rooms and new resource claims. The graph's filter shows its state and links there.
An unavailable optional rooms snapshot never discards a confirmed named launch.

Shared group, project/host and conference conversations are available in Agents → Chats. Operators can participate, share files and request bounded answers; see [the chat contract](agent-chat.md#shared-conversations-in-agents--chats).

### Web design verification

The browser suite (`frontend/e2e/`) holds the complete route inventory and the repeatable responsive, accessibility, state and draft checks. `frontend/e2e/design-routes.json` is checked against every Svelte page entry; `npm run test:e2e:cross-browser` additionally exercises Firefox and WebKit. No frontend test changes production settings.

### Connection status and conversation retention

Hosts are Online only with communicator/agent evidence younger than 45 seconds. Last contact
is successful host authentication, separate from admin edits and provider auth refreshes.
Server-side inactive conversations and unused addresses expire after 24 hours; paused/future
jobs and recovery targets remain protected. Cleanup also retires expired credentials and
rebooted sessions, and runs without traffic from offline hosts. Native transcript files retain
their independent housekeeping policy. See `interface-api.md` for the wire and retention contract.

Peer backlog reception uses negotiated full-content batches for stale
non-work mail, including Advisor answers and coordination questions, to reduce repeated
continuation turns. All originals remain addressable; work/results keep individual
delivery. At an ordinary drain boundary, peers also negotiating delivery timing include
untouched immediate information once it is 60 seconds old; fresh and active immediate
delivery stays individual. Original content and timing remain intact. An inline entry
carries an advisory `newer_queued` count and highest sequence when newer individually
delivered messages already wait in its conversation. See
`docs/interface-api.md` (Peer backlog presentations) for limits and rollback.

Native acceptance: `python3 wrappers/scripts/receiver-canary.py --engine codex --cxx /absolute/path/to/cxx --native-cli /absolute/path/to/native/codex --peer-batch` verifies 31 originals, one continuation, a paginated actionable question, one presentation completion, and a quiet interval. It uses an isolated native home with access-only credentials and a temporary broker.

Account quota monitoring: **Settings → Usage limits** owns per-engine defaults (*Warnings and resuming*); Accounts owns overrides and explicit PayG/unlimited (**Quota policy**). The cxx-agent `quota_get` tool reports bound short/long windows and observation age. Warnings request checkpoints, while confirmed quota interruptions can use bounded exact-session reset recovery. See [quota contract](interface-api.md#account-quota-warnings-and-reset-recovery).


## User feedback routing

**Feedback options → Reports go to** chooses between two modes: *Only this inbox* (`source_developer`) and *This inbox and GitHub* (`user`). In the second, reports stay local while a durable server worker compares baked build/affected wrapper versions with GitHub main, searches existing/fixed reports and runs supported read-only API retests. Old reports are retried after actual updates; demonstrated fixes are discarded locally. Public issues and useful comments require explicit automatic-publication opt-in and a backend-only encrypted GitHub PAT. Incomplete checks and uncertain sends remain visible locally. Developer-side GitHub triage stays external. See [MCP workflow](MCP.md#user-feedback-and-github-checks).

Git Director can send session-bound `GIT-DIRECTOR/1` poll hints to current
merge waiters and affected owners when merge coordination or operator decisions
change. Routine scope/module bookkeeping remains available through audit and
polling without waking ordinary sessions. Startup content/auth notice baselines use the atomic published
generation without competing for the publisher lock; later updates remain pending.
Messaging is optional; polling and local verification remain necessary. Reported
merge completion is explicitly unverified and separate from lease release, push
and deployment. See `docs/interface-api.md` for the event and delivery contract.

### Feedback and SQL telemetry cleanup

Activity shows meaningful changes, without generic MCP history or log-retention controls. Secret reads keep fail-closed audits, and protocol events keep their state/cursor roles. Remote Git provenance, unmanaged-target claims, structured MCP conflicts and bounded interactive suspend recovery are documented in the interface and coordination contracts.

For a self-hosted control-plane rollout run `python3 scripts/deploy-detached.py -- --no-backup --no-builder-prune --service api`. The systemd unit survives SSH/native/API interruption; inspect the printed result.json and deploy.log paths. An accepted launcher is not deployment success. The result distinguishes the initial and final checkout revisions and includes the deploy exit code; HOME/PATH are retained explicitly. `--no-cleanup` would also skip pruning this installation's replaced images and leave the old image on disk, so do not use it for a normal rollout; `--no-builder-prune` still removes them and only spares the shared Docker host's build cache.

MCP transport health uses the JSON-RPC `ping` method. Empty batches, malformed IDs and non-object parameter envelopes are rejected before dispatch; see [MCP methods](MCP.md#json-rpc-methods).


Direct, group and conference
reads retain current disclosure authority; room history follows immutable group
identity. Complete-message pages use a byte budget and continuation cursors.
Unconfirmed receiver acceptance retains its original claim across reconnect and
never authorizes native replay. See `interface-api.md` and `communicator.md`.


Local claim resources can omit the current host;
explicit remote targets remain distinct. Native-child shared identity and
connection-proof recovery are documented in `agent-coordination.md`. Invalid
stored retention clock stamps cannot mask a valid successor, and provider
verification retry waits are anchored after rescan without a millisecond loop.

Android chat read watermarks are shared per administrator through opt-in agents
snapshots (`sync_reads:true`, returned `read_cursor`), live invalidation and silent
protocol-gated read pushes. Room read advances invalidate other views. Markers only advance and contain no transcript content.


Invalid saved native settings remain available for correction on Engines. The
configuration read returns their historical revision/body/hash and exact authored
JSON with `validation_error`; the page exposes the problem before its native-options
disclosure. Preview, save, host rendering and concurrent-save checks remain strict.

## External task supervision

See [Fleet task supervisor](agent-supervisor.md) for the disabled-by-default fleet
switch, `agent_work_state`, durable dependencies and bounded same-session recovery.
Applies equally to Codex, Claude, Grok and Kimi; native resume stays engine-specific.

The project file editor identifies the rejected field when the admin service returns a field-specific validation error. Failed submissions retain the editable draft and keep the correction visible beside the save action.

Local durable project artifacts can be uploaded with `cxx project file put SLUG FILE`
(or `cdx`/`clx`/`cgx`/`ckx`) without passing the bytes through model context. The wrapper
uses existing project-file authorization and limits and verifies the server's
size/SHA-256 receipt; `cxx project file get SLUG NAME --output FILE` downloads one
the same way (SHA-256 verified before an atomic write, `--overwrite` required to replace);
see [the CLI contract](interface-cdx.md#local-durable-project-files-and-bootstrap-reconciliation).
Fleet credentials can likewise be saved from a key file or a pipe with
`cxx secret store SLUG --file PATH` or `--stdin` (all four engine aliases): the wrapper calls MCP `secret_store` and prints only slug, status and byte
count; see [the secret store contract](interface-cdx.md#local-secret-store-from-a-file-or-stdin).
The reverse direction is `cxx secret exec --env NAME=SLUG -- COMMAND` (all four
engine aliases): the wrapper reads each slug through MCP `secret_get` and
replaces itself with `COMMAND`, which finds the values in its environment and
nowhere else; see [the secret exec contract](interface-cdx.md#local-command-with-fleet-secrets-in-its-environment).
Communicator diagnostics distinguish transport leases from authenticated observed
managed sessions; see [communicator status](communicator.md).

## Claude Opus 4.8 fast mode

Opus 4.8 remains selectable, but fleet settings do not accept its deprecated
fast-mode combination. Set `native_settings.fastMode` to `false` or select
Opus 5.5 for fast mode. Stored effective Opus 4.8 references (including authored
model environment variables and pinned aliases) have the mode off, and host
rendering disables it for effective Opus 4.8 overrides. Other/custom models and historical snapshots
are preserved. Native CLI flags and process environment overrides remain outside
the managed settings guarantee. See [the Claude contract](interface-clx.md#additional-native-user-settings).


### Optional short quota emulation

Under **Settings → Usage limits**, each engine can emulate a fixed 5h/8h budget
from its accounts' weekly provider usage when no native short window exists.
Choose pause advice, continue advice or a hard stop for new work; server resume
after reset has its own switch. Both switches start off. Accounts and Overview
label synthetic readings explicitly. Held work appears under **Messaging → Deliveries**
with **Retry held work** for manual continuation. See the
[API contract](interface-api.md#emulated-short-quotas).

### Workflow preparation and execution handoff

A run that has not started shows four steps: answer the questions, confirm the
summary, start, report. Confirming in the console queues a start message to the
assigned coordinator in the same transaction and
shows the queued receipt separately from actual execution. A request without a
coordinator remains confirmed and waiting for assignment. Agents reuse the saved
approval rather than repeating the approval question in chat; changed answers
still require a new review. See `interface-api.md` for the receipt and retry contract.


## Managed command output filtering

See [RTK integration](rtk.md) for fleet/host controls, per-session disabling,
local recall retention, engine adapters and deployment acceptance. Policy and
observed adapter readiness are separate; changes apply to new launches.
Slop job quick-run summaries expose scanned source counts and coverage limits, including unsupported Kotlin files. Accessibility audit uploads use JSON `{tool, findings: []}`; native accessibility trees belong in source evidence. Web font heuristics inspect font declarations rather than product text or identifiers.

Whole-application Slop review ingestion uses `slop_job_import` with one transferred version-1 JSON source bundle. Each file keeps its path, bytes, hash and revision; validation and revision publication are atomic. Existing per-job caps remain unchanged, so split applications above 200 files or 50 MiB into jobs. See [source batch import](interface-api.md#slop-jobs) for the bundle contract and creation command.

### Slop audit remediation

Editors preserve meaningful drafts across delayed saves, canceled AI suggestions and background setup failures. Unknown module/settings reads remain unavailable until refreshed; failures remain next to their action. Hook timeout edits preserve untouched command settings. URL filters flush before detail navigation, and the design test inventory contains every route. Wrapper-owned help is read-only; installer preflight rejects unsupported platforms and arguments, while readiness and Slop grep distinguish invalid input from successful inspection. See the engine interface documents for the CLI contracts.

OAuth chat-app connectors are separately controlled and default off. See [connector setup and permissions](connectors.md).
## Claude settings save conflicts

clx reads user settings after waiting for global MCP work, so native
plugin/config edits made during that wait survive. Wrapper-only serialization
and bounded staged-write precondition checks also detect conflicting saves;
failed primary publication does not advance its mirror or ownership sidecar.
Native settings writers do not share that lock, so this is conflict mitigation,
not a cross-process transaction. See [the exact limits](interface-clx.md#settingsjson-sub-blocks-deep-merge-non-clobbering).


## Kimi Code (`ckx`)

Kimi Code is the fourth fleet engine (`kimi`), alongside Codex, Claude and Grok.
It uses provider account pools, engine master suspension, private managed homes,
AGENTS.md, native Skills, model/effort overrides and version pins. Kimi Code CLI
2.5.3 is the minimum supported native binary; the archived Python CLI is excluded.

A dedicated disposable device login enrolls encrypted canonical credentials.
Only the server refreshes them, with durable rotation fencing; hosts and runner
receive an access-only zero-expiry projection and canonical device identity.
The usage worker polls `/usages` and `/me`, showing provider plan names and
separate 5 h, optional weekly and monthly quota windows. Short/long quota policy,
account selection, quota_get and warnings use 5 h / 7 d respectively.

`/admin/kimi/*` mirrors the Grok administration surface. The independent gateway
surface `/kimi/v1` uses `sk-ckx-` keys and starts disabled
(`kimi_api_disabled=1`); operators may enable it explicitly. Kimi can serve any
surface with its own model catalog and central auth owner. Its runner
invocations remove native tools with `--agent-file` / `tools: []`, since deny
permission rules do not block Bash in print mode. Sampling, caps and images
are rejected; usage and stop reasons remain unknown. See
[the gateway contract](interface-api.md#kimi-inference-gateway). Native config
projects Kimi TOML owned paths and manual/yolo/auto permission modes, with no OS
sandbox claim. `kimi-hooks-v1` uses UserPromptSubmit/Stop turn boundaries for
message delivery; activity reports use `kimi-hooks`.
See [the Kimi contract](interface-ckx.md) and [API routes](interface-api.md).

### Kimi Code wrapper (`ckx`)

`ckx`, versioned `ckx-x.y.z`, `cxx kimi` and the managed `kimi` PATH shim select
the fourth engine. Kimi Code 2.5.3+ is installed privately from its platform
manifest with SHA-256 verification. Signed configuration uses `ckx.json`
(`CKX_CONFIG_PATH`); `CKX_KIMI_BIN` selects an explicit native binary. A managed
launch sets a private `KIMI_CODE_HOME`, disables telemetry/self-updates and
projects only the leased access token. `ckx login` uses a disposable device-login
home and uploads the canonical credential before removing it. See
[the ckx contract](interface-ckx.md) and [communicator behavior](communicator.md).

## Host installation space checks

The generated host bootstrap, shared wrapper install/prefetch,
Codex (including its companion), Claude, Grok, Kimi, RTK and Node/npm prerequisite
installation check their actual write filesystems before large writes. This
covers cron, manual updates, sync and first-launch installation through the common
installers; it does not change server installation or Docker deployment.

Checks group simultaneous additional bytes by filesystem: download, extraction,
npm cache, private prefix and atomic destination copies. Existing binaries are
not counted as reclaimable space. Available space is measured for the current
user, resolving missing paths through an existing parent. Known download sizes,
native package unpacked sizes and tar member sizes refine later checks. Unknown
sizes use conservative per-location budgets: 512 MiB for wrapper/download staging,
1 GiB for native expansion and 2 GiB for npm/package installation; cache and
additional copies add their own budgets. Every affected filesystem retains the
larger of 128 MiB or 10% of its additional-byte budget. Inode checks require 128
for native staging and 10,000 for npm/package paths when inode counts are meaningful;
exact extraction/copy steps recheck their actual remaining byte and inode needs.

On shortage, engine installers attempt ownership-aware version-store cleanup
before creating a stage, then measure again. A regular maintenance sweep records
its non-selected candidate directory identities in `.pressure-cleanup.json` under
the engine lock, bound to that sweep's selected prefix identity. Pressure cleanup
may only revisit those candidates while the selected prefix still matches. A new
publication invalidates admission before changing the selected pointer (failure
blocks publication); a missing admission or replaced directory also prevents deletion,
preserving the existing maintenance-tick grace for a launcher that resolved the
previous CLI but has not executed it yet. Pointer resolution occurs under the
engine lock. The selected prefix, active processes, unknown pointers and existing
locks remain protected; no cleanup runs after publication. Bootstrap has no provably abandoned old files
to reclaim and reports that explicitly. Global npm caches, unrelated temporary
files and session history are never deleted by this gate. Failed unpublished
stages are removed, including partial npm files before a non-capacity native
fallback. A filesystem measurement failure stops the operation.

Large installer writes are serialized per user using
`~/.cxx/install-space.lock`, acquired before engine and destination locks. The
shell bootstrap uses the same lock and releases it before invoking Go-based
installers. Foreground use of an existing CLI does not take this lock. Other
users and uncooperative writers can still consume space after a check; actual
`ENOSPC` remains an error, and Claude does not retry through the native package
after npm reports a capacity failure. Diagnostics put the component, affected
path, required/available capacity and cleanup outcome ahead of verbose details.
An incomplete engine update never turns into an unqualified bootstrap `ready`
merely because an existing older CLI still runs.

### Installer and maintenance diagnostics

Bootstrap reports **engine maintenance** (CLI updates plus configuration sync) separately from each CLI's **available** version. A working installed binary does not prove that configuration or authentication sync succeeded. Failed maintenance stays `INCOMPLETE`; retry hints name only the scheduling or maintenance step that failed. Diagnostic lines retain complete names, paths and repair commands, including in minimal output; unusually verbose subprocess logs show the first and last 40 lines with an explicit omission count.

A host-name mismatch reports both identities and asks you to check `hostname` and `hostname -f`. Correct the machine name if the registered identity is right, otherwise install the configuration registered for that machine, then retry `cxx cron run`. The identity guard and its explicit advanced overrides are unchanged; disabling verification is not the normal repair.

## Linux engine libc selection

Codex, Claude and Grok prefer official glibc artifacts on Linux
when a usable GNU loader is present, even if a musl loader also exists. A matching
engine version alone does not suppress reconciliation. Explicit binary overrides,
fleet suspension and disabled binary updates remain authoritative. Kimi retains
its provider-manifest installation. macOS selection is unaffected.

A GNU loader is usable when `ld-linux-* --version` names glibc. A loader older
than glibc 2.18, which has no `--version` (CentOS 7, XCP-ng 8.3
dom0 with glibc 2.17), is recognised by executing the `libc.so.6` beside the
loader's real file, which prints the GNU C Library banner.

- Codex selects the release's `*-linux-gnu` CLI and matching code-mode host when
  published, otherwise its musl pair. No source builds or version changes are used
  to obtain glibc. Releases with only musl assets legitimately retain musl.
- Claude pins the selected `@anthropic-ai/claude-code-linux-<arch>[-musl]` package
  in its private npm prefix. The npm-less path uses that same native package and
  verifies its SHA-512 integrity. Finding a musl loader never overrides a usable
  glibc installation.
- Grok discovers GNU/glibc platform-package names only from xAI's pinned package
  manifest. The current unsuffixed Linux distribution is the provider's musl
  fallback; cxx does not invent a GNU download or build it itself.

Each candidate must pass integrity, architecture, executable-loader and exact
version checks before atomic publication. Only a missing platform artifact or a
confirmed loader/library incompatibility permits a libc fallback. Hash failures,
invalid archives, timeouts and unexplained CLI failures leave the old selection
in place and report failure. A musl candidate must itself be runnable.

The private engine root contains `.libc-selection.json` and
`.libc-reconcile.lock`; a receipt beside each staged executable is written before
its path can be published. State is keyed by selection-policy revision, exact
engine version, architecture/loader fingerprint and selected-file identity. A
receipt recovers an already-published selection after interrupted completion.
The receipt includes a SHA-256 digest of the verified staged executable.
These files contain no credentials. Existing engine locks, disk-space gates,
atomic path publication and live-process-aware prefix retention remain in use.

A successful glibc selection is stable. A necessary musl fallback is also a
successful result and is reconsidered after 24 hours; an unchanged fallback is
kept without another download. Failures back off for 15 minutes, one hour, then
six hours. New target versions, policy changes or loader/glibc changes invalidate
the old decision. An explicit host `update` can bypass the wait once per run;
ordinary start-triggered maintenance, cron and sync respect it. Each libc variant is
visited at most once per reconciliation, including after an explicit update;
Claude retains its bounded same-variant npm-to-native recovery.

Local status and update rows show the selected libc, fallback/failure reason and
next eligible check when present. The policy does not change Voice configuration
or install additional Voice resources.

A failed reconciliation persists its real cause on one line (at most 400 bytes),
not a fixed sentence. When the musl fallback fails after glibc was skipped, the
reason names both: `glibc candidate: <why skipped>; musl candidate: <error>`.
Every deferred run repeats it ("engine libc reconciliation deferred until …:
<cause>"), and status rows show it as "last reconciliation failed", never as a
fallback. Claude's musl build is dynamically linked against the musl loader, so
a Claude musl attempt on a host without `/lib/ld-musl-*.so.1`
fails before any download and names `/lib/ld-musl-<arch>.so.1` and the fix
(install musl, then `cxx update`). Codex's musl build is static-pie and needs no
loader, so it has no such check; Grok's musl package is not yet verified either
way and keeps its existing probe.


## Native speech input policy

`GET /admin/speech-input` reads the global default and all four engine overrides.
`POST /admin/speech-input/:target` accepts `{ "enabled": true|false }` for `global`; engine targets also accept `null` to inherit. Global defaults to on. Engine overrides win. Settings require settings.read/settings.manage. Changes apply after sync to new launches and never begin recording.

Claude 2.1.92+ projects `voice.enabled` while preserving other voice settings; it requires a Claude.ai account and a local microphone. Grok 1.0.75+ projects `ui.voice_keybind_enabled`; disabling the shortcut does not disable `/voice`. Codex supports `/voice` conversations but has no verified central toggle in 0.167.2; removed flags are not written. Kimi has no verified native speech support. Unsupported control is reported separately from requested policy.


### Complete Codex Voice installation

cxx installs the official full Codex release package, keeping its resources. New launches use
`<private-prefix>/bin/codex`; Voice, code-mode and exec-server companions,
GStreamer plugins and licenses remain in their upstream layout. Existing
binary-only installs and damaged package files are repaired at the same version
without changing running sessions. Packages and Voice inventory hashes, target,
version and helper build identity are verified before publication. Old releases
without packages retain standalone installation. Linux Voice requires glibc for
the audio helper, including packages whose main CLI uses musl. See
[package and Voice contract](interface-cdx.md#complete-codex-packages-and-voice).


Managed session tools expose explicit reconciliation: `agent_session_name` accepts
`replace: true` for a new fleet task title while preserving native naming by
default; accepted-work results accept the original optional `claim_id` when
local receipt state is absent, with server ownership and lease checks intact.
Receiver `ready` describes transport. Its `immediate_admission` and
`immediate_next_action` disclose the one-slot busy-spell limit and the
`agent_wait(conversation_id)` catch-up path without completing accepted work.
Coordination, and what the fleet owner writes in a room, still reaches a long turn
whose slot is spent: at most once a minute, bundled (Kimi: after the turn).
See [delivery timing](agent-messaging-timing.md) for engine limitations.

RescueBake uses media-scoped identities and individual host approval windows for native disaster-recovery sessions. A medium that starts while its window is closed raises an access request, and allowing it opens the window for eight hours. See [Rescue media](interface-api.md#rescue-media).
