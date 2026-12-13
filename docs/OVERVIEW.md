# Overview

CXX 0.9.188 adds a Codex installer for pfSense CE 2.9.0 amd64. Its accepted Codex 0.171.0 package set is retained in the Orchestrator bakery. The [platform matrix and lab acceptance](pfsense-codex-pilot.md) cover Linux, macOS, pfSense and TrueNAS CORE. The host installer also has a pilot preflight for TrueNAS SCALE (Linux) that fails early on read-only or noexec install locations and reports TrueNAS CORE as unsupported; see [TrueNAS SCALE](truenas-scale.md).

GPT-6.3 Astra is available in Codex model/effort pickers, signed launch catalogs and
gateway model lists at Tier 5, default low, for hosts on Codex 0.177.1 or newer. The
opt-in latest-family policy follows 6.3; the fleet default remains.
See [the verified model contract](interface-cdx.md#astra-63-model-support-2026-12-12).

GPT-6.2 Sol is available in Codex pickers, gateway model lists and signed launch
menus at Tier 3, with native default low and all six persistent efforts. The
opt-in latest-family policy follows Sol 6.2; older Sol models and existing fleet
defaults remain. See [the verified Sol contract](interface-cdx.md#sol-62-model-support-2026-11-18).

GPT-6.2 Astra is available in Codex model/effort pickers, signed launch catalogs
and gateway model lists, with native default low and Tier 5. The opt-in
latest-family policy followed 6.2 until GPT-6.3 Astra; existing defaults and active
GPT-6 Astra remain.
See [the verified model contract](interface-cdx.md#astra-62-model-support-2026-11-18).

cxx 0.9.180 repairs stale generated PATH launchers during alias reconciliation,
including updates with an already-current binary. `cxx doctor` diagnoses this
locally (launchers only; it names `cdx doctor` and its siblings for API and TLS
checks); `cxx doctor --fix` replaces recognized legacy transition scripts without
API access. Custom launchers and other installations stay untouched. See
[the wrapper interface](interface-cdx.md).

cxx 0.9.177 prefers runnable glibc engine artifacts on Linux, including replacement
of same-version musl installations. Verified musl fallbacks converge without
reinstallation loops. See [Linux engine libc selection](#linux-engine-libc-selection).

cxx 0.9.175 gates host installation and updates on available bytes and inodes,
tries safe owned-artifact cleanup on shortage, then rechecks before proceeding.
See [host installation space checks](#host-installation-space-checks).

cxx 0.9.174 makes scope-history coverage explicit and points to the matching
unified chat reader without mixing cursors. All engines receive guidance for
[shared VM reservations](agent-coordination.md#shared-lab-vms) and incomplete
project discovery; claims do not fence uncooperative SSH/libvirt commands.

Fable 5.2 is available in Claude model/effort pickers and signed catalogs from
Claude Code 2.1.321, with native default medium and Tier 5. Older active Fable
models remain selectable; the optional latest-family policy and advisor alias
follow 5.2. cxx 0.9.173 reads its per-model user effort without inheriting the
ignored legacy key. [Model contract and sources](interface-clx.md#fable-52-model-support-2026-11-10).

Grok native JSON settings validate the fixed provider, marketplace, MCP setup,
S3 and worktree-GC structures, and accept native mixed reasoning-effort menus
and custom context-window lists. Invalid input is rejected before preview/save;
historical invalid snapshots remain correctable. Validation runs no external
consumer. See [native configuration contracts](interface-cgx.md#native-configuration-maintenance-2026-10-26).

Current native receivers can explicitly adopt an already-read queued peer
request/task with `agent_accept(message_id, claim_id)`, preserving normal
admission and exclusive delivery ownership. See [the messaging contract](interface-api.md).
Peer supervisor-model metadata is labeled as launch configuration, not a live
model observation after interactive model switches.

cxx 0.9.161 repairs Claude receiver queues blocked by messages absorbed during a
turn: completion hooks recognize native channel attachments as well as user
entries. Waiting-message hints include IDs and report unconfirmed earlier
deliveries. See [Claude delivery and turn-end release](interface-clx.md).

Legacy transition launchers can retain revoked installation-time host keys even
while cron updates the current binary. cxx 0.9.158 heals recognized selected-engine
shims beside an already published matching `cxx`; see [wrapper migration](interface-cdx.md).

Linux heavy jobs can opt into shared per-user RAM reservations with
`cxx workload run --memory 8GiB --wait 5m -- command`. This cooperative launcher
preserves native sessions; commands outside it remain outside its coverage.
See [job memory admission](workload-admission.md) for accounting, holds and crash recovery.

Codex noninteractive execution uses the direct native transport even when invoked
from a terminal, avoiding the TUI-only `--remote` argument while retaining managed
identity, auth leases and process supervision. See [native entrypoints](interface-cdx.md).

All four engines can recover a stale wrapper on launch over the direct signed
update channel. See [startup update recovery](interface-cdx.md#startup-update-recovery).
Common failures include plain-language recovery instructions in the terminal.
See [wrapper error messages](interface-cdx.md#wrapper-error-messages).

During an Orchestrator outage, run `cdx emergency`, `clx emergency`, `cgx emergency`
or `ckx emergency` to start the native engine on a host with a signed secure
configuration. See [emergency mode](interface-cdx.md#emergency-mode-cxx-09141).

The feedback fixes retain safe advisor registration conflict codes, identify Git
Director username and workspace mismatches, and accept supported 4 MiB portal
attachment chunks without a validator stack overflow. Stale presence notices
now share retained peer backlog batches; active-turn and work-result delivery
boundaries remain unchanged. See [API contracts](interface-api.md).

cxx 0.9.156 recovers pending launch admission before required state attachment,
preserves safe registration rejection diagnostics, and replaces ambiguous client
counts with unique sessions, transport leases and a per-engine connection matrix.
See [statistics and admission](communicator.md#native-session-statistics-cxx-09156).

cxx 0.9.155 fixes idle communicator CPU caused by inconsistent content-owner
selection between sync timers and execution. Private Grok auth deadlines remain
independent; shared Codex, Claude and Grok contexts stop rescanning when no work
is due. See [idle sync scheduling](communicator.md#idle-sync-scheduling-cxx-09155).

cxx 0.9.153 cancels pending control-state handshakes promptly during shutdown
for all engines. Advisor admission tolerates unrelated version metadata writes.
Wrapper deployment verifies immutable history before API quiescence and reuses
only unchanged verified payloads during cutover; changed files remain fully
checked. See [shutdown](interface-cdx.md#native-shutdown),
[Advisor](interface-api.md#fleet-advisor) and
[wrapper publication](wrapper-v2-architecture.md).

Grok permission-rule validation rejects malformed or unknown rule fields before
preview/save, including conditional layers, instead of accepting rules the CLI
would skip. Optional fields retain native defaults and invalid historical
snapshots remain visible for correction; see [the Grok contract](interface-cgx.md#native-configuration-maintenance-2026-10-26).

Grok native user defaults are audited against Build 1.0.77: fields added in
1.0.71–1.0.77 (feedback tools, Ctrl-C and multiline UI, request compression,
workflow runtime, kitty keyboard, hook `failClosed`, `keys.vim = "all"`) carry
per-field CLI minimum versions, and `cli.channels.<name>` is rejected as fleet
update policy. The auth runner pins Codex 0.167.0, Claude Code 2.1.322 and Grok
Build 1.0.77.

Codex native defaults and profile sidecars support 0.167.0 configuration: seven
new feature switches, SSE delta logging, provider cyber-access capability and gateway
OAuth storage, and plugin connector settings. These require an observed 0.167.0 CLI;
`cli_auth_credentials_store` accepts only `"file"` because the wrapper owns `auth.json`.
See [the Codex contract](interface-cdx.md#native-configuration-maintenance-codex-01670).

Codex native defaults and profile sidecars support 0.166.0 configuration, including
scoped MITM signing/body substitution, Vertex project/ADC references and the
first-party OpenAI model-catalog URL. Exact new fields require an observed 0.166.0
CLI; existing settings retain their older floors. Optional switches keep their native defaults. Native keymap
authoring validates keys, modifiers and chords while preserving authored spelling
and explicit `[]` unbinding at root and profile scope. See [the Codex contract](interface-cdx.md#native-configuration-maintenance-codex-01660).

cxx 0.9.151 completes command-scoped Grok Build 1.0.70 argument boundaries and
keeps native flag-looking values opaque. Codex 0.166.0 queue/archive utilities
are refused until their shared daemon has a managed lifecycle adapter; native
help stays available. See the [Codex](interface-cdx.md#native-command-maintenance-cxx-0966)
and [Grok](interface-cgx.md#native-argument-boundaries-grok-build-1070) contracts.

Claude native user settings include the opt-in
`permissions.denyInsteadOfPrompting` boolean for sessions without someone to
answer approval prompts. Preview, save, change and removal use the existing
Engines JSON editor; both boolean values require observed Claude Code 2.1.319.
It stays unset by default, and false does not override true from another native
settings scope. See the [Claude settings contract](interface-clx.md#additional-native-user-settings).

Claude native user settings include the opt-in
`permissions.blockWritesOutsideWorkingDirectories` boolean. The existing Engines
JSON editor supports preview, save and removal; configured values require a
reported Claude Code 2.1.314 or newer, while other settings retain their existing
version requirements. See the [Claude settings contract](interface-clx.md#additional-native-user-settings).
Grok process overlays retain their native soft-settings boundary. Managed
launches keep `GROK_CONFIG` / `GROK_CONFIG_PATH` out of disk configuration,
leaving discovery and trust filtering to Grok while preserving explicit fleet
model/effort overrides. See the [private runtime contract](interface-cgx.md#isolated-managed-lifecycle).

The 2026-10-27 WebUI review improves touch controls,
narrow-screen navigation and reading, filter recovery and truthful account counts.
It records rendered coverage separately from remaining manual accessibility and
operator acceptance work.

cxx 0.9.138 hardens shared HTTP trust, retries, JSON limits, destruction, locks,
host sync and the IPv4 proxy across the three engine paths.

Grok native user defaults are audited against Build 1.0.70. The existing Engines
JSON editor supports current Vim, hook, terminal-status, model/media and feature
settings, with conditional native-version checks. Migration 0110 repairs retired
controls without replacing saved body/hash snapshots. Native experiments and
independent Cursor-worker services keep separate ownership; see the
[Grok configuration contract](interface-cgx.md#native-configuration-maintenance-2026-10-26).

cxx 0.9.136 explains quiet retirement and coordinated recovery for replaced
Communicator owners instead of recommending an unconditional kill. Claim and Git
Director errors point resumed exact transcripts to explicit recovery while keeping
ownership fences intact. See [Communicator recovery](communicator.md) and
[the API contract](interface-api.md).

cxx 0.9.135 includes local Communicator start/exit statistics for all native
engines: owner startup/reuse, PID and current client count, with bounded probes
and explicit unknown/unavailable states. See the
[statistics contract](communicator.md#native-session-statistics-cxx-09156).

Agent messages can select `delivery_timing: "immediate" | "after_turn"` independently
of their delivery class. The default waits for a native turn boundary; immediate
informational updates use supported non-cancelling input paths while current work
continues. Work requests still wait for normal admission. See
[delivery timing](agent-messaging-timing.md) for capability, ordering and receipt limits.

Authentication screens share one branded `AuthShell` for sign-in, recovery, CLI
approval and setup. Provider connection in Accounts, host dialogs and setup uses
the same `SeedAuthPanel`: select the engine once, then upload credentials or
generate a one-time command. Provider-specific ownership instructions remain
visible, errors stay with the task, and file selection supports keyboard access.

The 2026-10-25 [stateful redesign](control-plane-owner.md) keeps current content and
authority in owner RAM, separates volatile observations from durable writes,
and removes SQL-based retention protection discovery. cxx 0.9.128 protocol 3
serves valid content hits locally and uses scoped push invalidations. Native
admission stays live; idle communicators do not poll daemon policy. WebUI
invalidates affected query families rather than refreshing every view on a
bookkeeping revision. See [communicator.md](communicator.md) for compatibility.

cxx 0.9.152 follows a uniquely identified Codex replacement root after a native
conversation switch. It fences old work before re-registering and restores the
fleet name in the current TUI; ambiguous roots remain unavailable. See
[native session names](interface-cdx.md#native-names-in-android-cxx-0932).

cxx 0.9.130 preserves paired native MCP identity through cache confirmations
and negotiates older-owner support before dispatch. Native-attributed reads
retain fresh identity checks; host-only content retains local reuse. Agent
translation and workflow-current reads use the authoritative owner RAM path.

cxx 0.9.132 repairs receiver source transitions, replaced local directory
watches and fenced-handoff timer scheduling. Native MCP expiry repair does not
replay an operation with an uncertain dispatch outcome. Server subscriptions
rebuild only for relevant state changes while retaining live revocation and
deadline checks; queued commands retain their captured identity and payload.

Server history settings at `/admin/settings#retention` control actual deadline-driven cleanup: audit 14 days, inactive history 24 hours and optional quota history seven days. Current quotas and unresolved work remain protected. The same page keeps local engine housekeeping separate, including all existing host overrides. Docker diagnostics are size-bounded rather than age-bounded. New deployments first install compatible receipt readers, then explicitly arm cold cleanup without creating backups.

Routine HTTP access logging is disabled. Audit history retains authentication,
administrative changes and failed/ambiguous work; successful version reports and
delivery copies are omitted because their current facts live in host/message
records. API/MySQL container logs rotate at three 10 MB files. The single-server
Compose MySQL disables binary logging; Bareos owns database and storage recovery.

cxx 0.9.127 explicitly negotiates provider connection ownership for signed
configurations requiring a live attachment. Legacy configurations retain timed
grants; system accounts with non-directory homes are skipped during old user-unit
cleanup. Sliding insecure-host windows no longer invalidate their own cache
confirmations.

Managed launch bootstrap accepts the empty state-stream field emitted by cxx
0.9.125 ordinary requests. A newly acquired Grok account lease may obtain its
initial access projection before its provider connection exists; later reactive
renewals retain connection checks. Owner-state reads share deeply immutable JSON
metadata and defensively copy Dates and binary values.

Provider leases default to renewable timed ownership for older wrappers. Clients
that can establish provider streams explicitly request `ownership_mode: connection`;
retries preserve the ownership mode of an existing grant.

Both API images keep runtime artifacts root-owned and run as an unprivileged
user. Their runtime stage normalizes read/traverse permissions so a restrictive
checkout umask cannot hide SQL migrations or browser assets. It grants no write
access to the application user.

The communicator's cache protocol 2 (cxx 0.9.122+) stores managed content and
verified, explicitly expiring OAuth bytes in bounded RAM. Every use is confirmed
by a fresh server read; push preloads changes but grants no freshness lease.
New protocol-2 launches fail closed on missing content/auth confirmation, while
running native processes continue. See [communicator.md](communicator.md) for
scope, expiry, compatibility and failure handling.

From cxx 0.9.123, a client encountering an older busy owner obtains the same
verified proof directly over authenticated HTTPS before application dispatch.
Existing owner sessions continue; dispatched admission is never replayed.

Daemon starts and resumptions wake the connected transport after their queue
transaction commits. Idle offer checks use a small queue peek every 15 seconds;
actual offers retain fresh authentication and locked admission.

The owner checks host admission on every contact. On permanent hosts, the first authenticated
Communicator connection and the final disconnect persist transport evidence. Overlapping connections
share it. An uninterrupted connection needs no timed database write. If the owner restarts with a
connection still recorded as open, it preserves one fixed pruning bound without changing the last
actual contact. Disconnected HTTP-only traffic checkpoints every six hours after provisioning and
every five minutes during provisioning. Temporary hosts persist each changed sliding expiry before
the request succeeds. The legacy SQL path keeps its 30-second contact checkpoint. Daemon cleanup batches eligible old
operation content and preserves retry/outcome tombstones. Retired rows do not
trigger repeated cleanup writes.

Idle agent-relay delivery waits use message notifications and a two-second
reconciliation fallback, avoiding a full database claim check every 400 ms.
Every new request authenticates independently. Parallel waiters for one credential
share only an in-flight idle check on a common two-second timer; settled answers
are discarded. Nonempty queues retain independent authenticated, fenced claims
and the daemon keeps its configured execution parallelism. Dormant relays
recover certainly unpresented digest groups into their original messages, keeping
IDs, content and FIFO order plus the canceled root tombstone. Active leases,
uncertain presentations and a newly rebound live session are protected.

The background coordination tick compares one fresh database input snapshot
against the snapshot of its last successful reconciliation. Stable idle ticks
avoid the locked reconciliation transaction. Presence and claim deadlines are
evaluated on each observation; due undispatched events always drain.

## Workflows and shared runs

Definitions may require source receipts before linked task claims. Each claiming agent
records a pinned knowledge ID, URI, read time, fingerprint and scope/OS applicability
attestation. Missing, unavailable or mismatched sources remain visible and block new
claims; historical workflows remain compatible. This gate does not terminate already
running external work. See the [API contract](interface-api.md#workflows-and-shared-runs).

The Coordination hub includes versioned workflows and durable runs. New requests
clarify freely defined questions in a form or conversation, then require explicit
confirmation of the saved execution summary. Corrections require confirmation again;
only then may execution begin (cxx 0.9.114, workflow protocol 2). Historical runs
retain their previous behavior. Agents
claim tasks, invite collaborators across hosts and engines, and share an
automatically managed conversation. Every run has a stable report URL and
requires evaluation before completion; improvements publish a new workflow
version. The module starts disabled and existing runs can drain after it is
disabled again. See [Workflows and shared runs](workflows.md).

## Smart queue delivery v1 (cxx 0.9.87)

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

Small Node 22 + Fastify + Drizzle + MySQL service that keeps canonical Codex, Claude, Grok and Kimi subscription credentials for every host in your fleet. Hosts talk to `/auth` (retrieve/store) with per-host API keys baked into their `cdx`/`clx`/`cgx`/`ckx` wrappers. The same API also ships Skills, shared project coordination, fleet memories and secrets, agent-to-agent messaging, a TTL'd file transfer pool, token-usage telemetry, and ChatGPT/Claude usage snapshots.

Daemon continuations register one shared Portal/Messaging session with the original
`peer_delivery` invocation kind; the resumed native transcript and its chat history
remain bound to the same logical Android conversation.

A daemon session an operator marks as a **standing agent**
(`PUT /admin/daemon-sessions/:id/standing`, Agent info → Standing agent) keeps its
address and launch name for good: every message or schedule run wakes it, also after
its session closed, and timeouts and retention never end it. A persistent schedule wake
also resumes an ordinary helper whose last run ended `failed` or `unknown`; other mail
to it still waits for an operator. See
[interface-api.md → Standing agents](interface-api.md#standing-agents).

## Primary use cases

Wrapper quota bars mark elapsed time in fresh windows with known timing.
The fill shows usage, with amber for usage beyond the elapsed share.

Claude account pools hold several subscriptions: the server identifies each login
through Anthropic's OAuth profile, `clx accounts add` enrolls another subscription
from the same PC, and a per-engine policy (automatic balanced within a 10/20/30-point
band, automatic exhaust or expiring-first to 90 then 99 %, or manual) distributes sessions. Claude
sessions switch accounts live, from cxx 0.9.222 at once and also mid-turn (the wrapper rewrites the
login and Claude Code re-reads it before every model request; a request in flight finishes on the old
one); older wrappers wait for a turn boundary, which the server can make
by pausing a scope's sessions at their hooks (policy `pause`, off by default; cxx 0.9.216); quota warnings and
`quota_get` name the other accounts and only advise pausing when the whole pool is at
its limit. See `docs/interface-api.md` → *Claude multiple accounts and live switching*.
A new `clx run` can repair a stale local account ID while another session is open by
confirming that Claude already holds the exact credentials for the assigned account.
A host that loses a refresh race to another host of the same account (Claude Code blanks
both tokens after `invalid_grant`) adopts the winning verified generation in the running
session from cxx 0.9.215; see `docs/auth-resilience.md`.
A Claude turn that dies on its account's usage limit (cxx 0.9.213) marks that account
exhausted, whatever its last reading said, and under the automatic policy continues in the
same session on the next account with room; a recovery waits for the earliest reset in the
pool only when every account is full. See `docs/interface-api.md` → *Provider usage-limit
refusals and continuing on another account*.
An operator can drain one account to a weekly target: the pool prefers it until the target and
then hands its sessions back. A running session that has to leave a full account (soft ceiling) goes
to the drained account first while it has 5 points of room (since 2026-12-11). Every drain (since 2026-11-30; `pull` is no longer a choice) moves running
sessions onto it while it has room and back off it at the target or when it is stopped: Claude always,
Codex and Kimi once their live switching is on (a restart-only scope restarts at an idle point for it). A Claude drain under the `auto` policy may target 100 %: its
account then runs past the hand-over ceiling until the provider refuses a turn, and the refused
session continues on another account by itself; other engines keep the ceiling. One drain per engine
runs at a time (starting one ends the other, `superseded`); stopping a drain hands its
sessions back without waiting for the dwell. Claude under the `auto` policy also auto-drains: in the
24 h before an account's weekly reset the server drains it to 100 % by itself (`started_by: "auto"`,
`account_auto_drain_claude`, never beside another drain or after an operator's stop in that window). A turn stopped at a
usage limit is recorded as a quota stop on Accounts. If a switch gives the session room to continue,
its existing watchdog or persistent wake can deliver the queued prompt on the new account.
For a stop that still needs attention, the operator resumes it once there, or gets
the command to run on its host. See `docs/interface-api.md` → *Account drain* and *Quota stops*.
From cxx 0.9.209 the wrappers show any multi-account pool:
- The launch quota picker and the startup card stay quiet while another account
  has headroom.
- The startup card, `status` and `doctor` list every account, the binding and
  any pending switch.
- The Claude statusline names the bound account.

See `docs/interface-clx.md` → *Pools on the card, `status`, `doctor` and the
statusline*.

Quota pace (2026-11-28, cxx 0.9.219) answers per engine whether the pool's quota
is being used up in time: at the current burn rate, routed expiring-first, how many
points expire unused at each account's reset and when the pool runs dry. An owner
worker computes it from the stored change-point history (Codex, Claude) or the
window average (Grok, Kimi) and caches it; Overview → Provider (*Quota pace*),
Accounts (*Quota pace* panel and per-account captions), `/auth` `quota_pool.pace`,
`GET /auth/accounts`, `quota_get` and the Claude statusline all read that cache and
render its server text. The verdict is Room to spare, On course, Too hot or Usage
unavailable, with the band of rates that neither wastes nor runs dry and a rough
agents figure. See `docs/interface-api.md` → *Quota pace*.

Dashboard provider accounts use a shared card and quota-meter layout for ChatGPT,
Claude and Grok, with three columns on desktop, two on tablets and one on mobile.
Each card shows its last observation and marks retained stale readings. ChatGPT
windows are labelled from their reported duration, including a 5-hour window
when supplied; missing windows never become zero-percent meters.
Beside the quota bars, each account shows its reported subscription plan (including
Claude Max 5×/20× when present), its source and observation time. ChatGPT uses the
account's usage snapshot, Claude uses metadata from its verified native login,
and Grok uses provider settings. Missing/unrecognized plans say “Plan unavailable”;
observations older than ten minutes or retained after a failed poll say “Last known
plan”. Claude login metadata is a login/refresh observation, not live billing data.

The Git Director page also holds fleet-wide **Commit messages** preferences for Codex, Claude, Grok and Kimi: short (subject only) or long (subject, change/reason and relevant verification), plus optional AI attribution. Defaults are short and attribution off. These rules are always included in managed AGENTS.md / CLAUDE.md output even with Director or Skills disabled; hosts adopt them on their next sync/launch. Explicit operator instructions take precedence, and Git identities and commit/push authority are unchanged.

From cxx 0.9.62, enabled Git Director guidance makes repository delivery automatic:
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

Git Director opens on Settings with compact service and commit controls and a selectable engine preview. Activity, Merge requests and History are separate searchable tabs (`?tab=settings|activity|merges|history`). Worktree and request details open in a side panel, full-screen on mobile; release and verdict overrides remain permission-gated in details.

- Centralize `auth.json` instead of managing per-host logins.
- Bake a one-time installer per host (API key + base URL) and keep hosts in sync automatically.
- Audit who synced/rotated auth, what versions they run, and how many tokens they burn.
- Run Codex in environments that require IP binding and TLS.

API Access opens with compact, copyable endpoints and per-API keys. New keys select an API format and a separate answering engine; the wider creation dialog reveals the key with copyable connection URLs and a curl example. Existing keys without an assignment keep following the endpoint default. Configuration holds routing, backend defaults, and the global API control; existing settings anchors open the matching section automatically.

The header Appearance menu applies light, dark, or system mode immediately and saves it through `/admin/theme`, matching Appearance settings. Failed header saves restore the previous choice and report the error; startup hydration cannot overwrite a newer user choice.

## Bare `cxx` launchpad (cxx 0.9.65)

From cxx 0.9.70 the Obsidian presentation adds dark engine cards, directional
light transitions, segmented effort controls and cached weekly bars. Small
terminals use a compact viewport. `CXX_REDUCED_MOTION=1` keeps the interface
still; ASCII/minimal and `NO_COLOR` output remain available.

From cxx 0.9.233 the compass shows no cursor: each engine carries the arrow
that opens it and only the `enter` target carries `↵`. Truecolor terminals of
at least 76×23 show the nebula presentation: borderless engine clouds around a
centre star, a faint model tree below each engine, and a camera pan in the
arrow's direction into the engine's page, where the model tree and the effort
bars sit side by side. Other terminals keep the cards, which gained the same
key caps, model tree and effort bars.

Each engine’s model list is sorted by capability tier, strongest first, preserving
catalog order within each tier and the previous selection.

On an attended terminal, `cxx` with no arguments opens a keyboard picker:
- **Engines** sit on a compass: Codex left, Claude right, Grok below. With one
  engine the compass is skipped. From wrapper 0.9.68, each selection expands
  outward in its compass direction: left stays left, right stays right, and
  down opens below the centre.
- **Weekly usage** appears as a tiny `week 42% used` notice under each engine.
  It uses the last synced local account observation, without a network call;
  readings older than 30 minutes say `stale`, and missing/reset readings show
  `week --`. Grok currently has no weekly reading.
- **Model and effort**: `↑`/`↓` pick the model and `←`/`→` the reasoning effort.
- **Fleet default (0.9.183)**: `d` saves the highlighted model and effort as the selected engine's central default and keeps the picker open. Any active host may do this for its assigned, enabled engines; host overrides still win. `d` sits with the other key actions; a `★` marks the fleet-default model and effort inside the model card wherever the cursor is, and each compass card names its engine's default, read with one concurrent GET per enabled engine when the compass opens (quiet on failure, reused by the grid). Session-only efforts cannot be saved. Defaults load asynchronously; offline launching still works. Deploy the server endpoint before distributing the wrapper.
- **Start**: `enter` starts a new chat, `c` continues the latest session in this
  directory, and `r` opens the native resume picker.

The cursor remembers the last choice, so `cxx` followed by `enter` relaunches it.
The menu comes from `engine_options.model_catalog` in the signed host config,
which the server derives from the fleet model registry
(`api/src/services/model-registry/data.ts`, `docs/model-registry.md`); unverified
models such as `gpt-6.1-luna` appear only where the host's own native catalog
lists them. The launch uses the managed native path. Pipes and scripts still get the
usage text with exit 2. Details are in `docs/interface-cdx.md`.

## Managed native starts (cxx 0.9.24)

cxx 0.9.86 reuses verified credentials confirmed by a fresh matching account lease
and overlaps launch identity confirmation with peer discovery. Bootstrap version
data is reused within each request. Empty receiver polls answer from the
control-plane owner's in-memory state (admission, receiver generation and queue
absence) without SQL; real deliveries run as owner commands and keep their fences. Scope reconciliation batches scope and binding
lookups within its transaction instead of rereading them for each session.

Idle coordination avoids repeating fleet work for each transport beat: active
claim renewals keep their locked ownership checks without reconciling unrelated
memberships, daemon retention runs on one shared 60-second sweep, and companion
push builds snapshots only when its durable cursor or outbox shows work. Relay
long polls retain their 10-second grid until timeout and still wake on committed
work. Timestamp-only native and secure-daemon checkpoints use conditional writes;
generation changes and work transitions retain the transactional paths. These
reductions work with existing wrappers and do not extend presence deadlines.

Fleet installation, update/sync and successful managed launches prepare the native
`codex`, `claude` and `grok` command names for assigned engines. Per-user scripts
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

## Contract guardrails

From cxx 0.9.147 the shared MCP client waits up to two minutes for explicitly
rejected, undispatched claim operations during native attachment reconnects.
Request IDs and live-proof requirements are preserved; generic mutation errors
are not replayed. Already running MCP clients require an updated client process.
See [scope coordination](agent-coordination.md#claim-reconnect-waiting-cxx-09147).

Transfer appends and shared-memory replacements serialize competing writers.
Transfer retries repair only uncommitted tail bytes; a shared-memory expected
SHA is checked under the same lock as its replacement. Git Director and project
card availability use fresh session heartbeats rather than stale session IDs;
quiet live bound registrations keep their claims. Gateway disconnect and
shutdown cancel all four CLI backends, and synthesized streams retain unknown
stop reasons as `null`.

Managed Grok leader diagnostics are kept in private per-run logs rather than written over the interactive terminal; `cgx doctor` locates them. Actual tool errors remain visible in the native UI and transcript. See [Grok diagnostics](interface-cgx.md#private-leader-diagnostics-cxx-0931).

Grok (`cgx`) is the third engine. Managed Grok subscription refresh is centrally
owned and durably fenced; hosts and the runner receive access-only credentials.
Its independent OpenAI-shaped gateway is `/grok/v1`, with engine-scoped client
keys and truthful CLI capability errors. Dashboard and Accounts show per-account
Grok subscription usage from the official billing endpoint, refreshed every five
minutes, with provider-defined periods and explicit stale/unknown states. CLI
quota enforcement and account assignment are unchanged. See [Grok interface](interface-cgx.md).

The four inference gateways (`/v1`, `/anthropic/v1`, `/grok/v1`, `/kimi/v1`) are surfaces
whose answering engine is selected per key, with a configurable endpoint default for unassigned keys (API Access → Configuration → Routing & availability,
`versions.api_surface_backend_*`, identity by default). Keys, URL, wire format
and kill switch stay with the surface; credentials, capabilities and the model
catalog come from the backend. See [Exposed API routing](interface-api.md#exposed-api-routing-any-to-any).

Each surface also has a **source**. `emulated` (the default) is the above: a subscription backend
answers through the runner. `upstream` forwards every request 1:1 (path, query, body bytes,
streaming, status and errors) to the surface's fixed provider: OpenAI for `/v1`, Anthropic for
`/anthropic/v1`, xAI for `/grok/v1`, Moonshot for `/kimi/v1`. It uses provider API keys stored only on
the server (`provider_api_keys`, managed on the per-provider tabs of **Access → API keys** or `/admin/provider-keys`),
with several keys per provider failing over before the first response byte. The surface default is
`versions.api_surface_source_*` (`POST /admin/api/surfaces/:surface/source`); a gateway key can pin
either source (`openai_api_keys.source`). An `upstream` route may carry the fallback `emulated`
(`api_surface_fallback_*`, `openai_api_keys.fallback`; the console calls it "Provider API key, then
subscription"): when no provider key could take the request, the subscription backend answers and
spends subscription quota. It never falls back once the provider answered; see
[the upstream source](interface-api.md). An `upstream` route can also pin the provider key it starts
with (`api_surface_provider_key_*`, `openai_api_keys.provider_key_id`), ahead of the credit order and
failing over to the provider's other keys; the console's **Change backend** menu on the Routing tab
and on every gateway key switches between the API default, a subscription engine and the provider keys. The upstream mode records no request or answer bodies. Provider keys are never leased to hosts and never leave the server. An OpenAI or Anthropic key can carry the plan's monthly API credit (amount and reset day): the forward then reads the usage of each answer, prices it with a dated price table and keeps the estimate per key and cycle; keys with credit left are tried first, soonest reset first, and a used-up credit stays a last-resort fallback ([Monthly API credit](interface-api.md#monthly-api-credit)). The estimate sees only this gateway's traffic; an admin can correct it.
See [Upstream source](interface-api.md#upstream-source-provider-api-keys).
The emulated `/anthropic/v1` path refuses client tools, with one exception: a request whose only
tool is Anthropic's `web_search` server tool runs on the Claude backend as a CLI WebSearch turn
(domains and `max_uses` enforced by the runner) and answers with `server_tool_use` /
`web_search_tool_result` blocks; `upstream` forwards it unchanged. See
[Web search](interface-api.md#web-search-web_search-server-tool).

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

Explicit `cdx sync`, `clx sync`, and `cgx sync` return success only after an online managed sync
completes. Failed writes, offline fallback, and concurrent-run pauses return 1;
normal interactive sessions retain their existing cached-auth fallback.

cxx 0.8.1 also synchronizes credentials during active sessions and before update
maintenance, with generation/logout guards and notices to running agents through
supported hooks/MCP boundaries. Both engine stores have independent background
coverage. Interrupted uploads can be inspected with `cdx auth-reconcile` or
`clx auth-reconcile`; `--accept-server` explicitly adopts verified same-account
server credentials on a secure host after a private backup. Native changes,
logout and pending generation fences remain protected; no upload is replayed or
new account leased. See [the explicit recovery contract](communicator.md) and
[credential resilience](auth-resilience.md) for timing, cancellation,
insecure cleanup, and the limits of native cross-host refresh coordination.

The admin Overview displays reported engine coverage, provider usage, and
per-engine verification history. Opening the page reads the last stored ChatGPT
observation for the current canonical account. The usage worker and explicit
refreshes collect new observations. When the CLI release cache expires, concurrent
host and dashboard requests share one upstream check and cache write per engine.
Failed refreshes preserve the last snapshot
with an explicit stale notice and retry; unavailable data is never presented as
zero usage or a healthy fleet. Engines provides section links and draft-aware
model defaults: remote changes update pristine forms, while unsaved edits stay
visible with a choice to load the latest values or discard the draft.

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
- Runner sidecar validates canonical auth from a background worker (default every 5m, TTL 15m) and synchronously validates every store. Only a positive live verdict can advance canonical auth or make bytes distributable; unavailable/inconclusive runner results leave existing verified auth readable but block host, admin, seed, and bootstrap uploads.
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
- **Wrapper bakery v2** — `api/src/services/wrapper-config.ts` composes the typed per-engine host JSON configs and signs them with Ed25519 via `wrapper-signing-key.ts`; `wrapper-bin-registry.ts` discovers the common per-platform `cxx` artifacts under `storage/wrapper/v2/bin/` and streams them from `/wrapper/v2/bin/...`, while `wrapper-transition.ts` builds the POSIX installer served from `/install/{token}`. One static Go binary is built from `wrappers/cxx/`; enabled `cdx`/`clx`/`cgx` paths are relative aliases that select the corresponding persona.
- **`api/src/services/projects.ts`** — tracks whether native shared-project coordination is enabled and derives the managed `coco` skill manifest published through MCP `skill://coco`, with the CoCo toolkit/help embedded in the skill itself and explicitly constrained to project-only shared state. Also owns `/projects*` and `/admin/projects*`: project creation, about/roster edits, shared notes/todos/files/feedback, project resource exports for MCP, and append-only event history.
- **`api/src/services/project-changelog.ts` + `project-changelog-flags.ts`** — the per-project changelog (`coord_project_changelog`): agent-written "what changed and why" entries, optionally tied to a board card, behind the `project_changelog_*` MCP tools and the admin `/admin/projects/{slug}/changelog` and `/admin/project-changelog` routes. Hosts change only their own entries; every mutation writes a full-state `coord_project_events` row, which is the edit history. The `project_changelog_enabled` fleet switch (default on) gates the tools and the one-line Projects guidance hint. See [Project changelog](interface-api.md#project-changelog).
- **`api/src/services/project-board.ts` + `project-board-roles.ts` + `api/src/routes/admin/project-board/`** — cards as the unit of coordinated work on a project, with claim/lease semantics mirroring the Git Director. There is no lease table and no card-history table: the live claim IS the `coord_project_cards` row, and every create, move, claim and release is a `coord_project_events` row with `entity_type='card'`, so board activity reaches the `project_changes` poll agents already run. Roles are a fixed fleet vocabulary (`plan`, `code`, `review`, `verify`, `ops`) declared per claim rather than stored against an agent, so the board does not depend on Agent Messaging being on. Claims have no timer. A claim belongs to the session that took it and stays until that session or an operator releases it; when the process is gone, the board shows it as `uncertain` instead of freeing it. Advisory throughout — a role that does not match a lane and an exceeded WIP limit attach an advisory to a move that still happens, and the only refusal is recording a claim somebody else holds. Migration 0026 moved every `coord_project_todos` row onto a card **and kept its id as the card number**, so `project_todo_*` is now a view of the same rows with the same ids; that table is retained but no longer written. MCP surface is `project_board_list` (the no-argument discovery entry point, which answers `status: "disabled"` rather than failing when the module is off) plus `project_card_create|claim|move|release|update|get`, gated by `project_board_enabled`.
- **`api/src/services/host-sync.ts`** — computes combined startup diffs/payloads for the engine agent document and config (`/sync/status`, `/sync/bootstrap`) so wrappers can reduce pre-run API fan-out. The agent portion uses the effective served document, so host/engine-specific managed feature guidance and fleet policies such as API keys in chat participate in startup diffing; sync payloads expose `base_sha256`, `managed_sha256`, and stable per-feature presence/reason/digest diagnostics without copying Skill, secret, or memory inventories.
- **`api/src/services/agents.ts` + `agent-policy-composer.ts` + `host-agents.ts`** — store immutable canonical base editions and their optional structured builder provenance, then serve fleet or per-host selections. Every effective document receives a non-removable managed prefix identifying Codex Orchestrator fleet membership, instruction precedence/safety floor, and explicit Hard Stop Lines. The canonical middle is composed from toggleable operating modules plus custom instructions; the existing managed suffix adds applicable Skills, MCP Memory, Projects, Codex-only BrowserOS, Secrets, and the optional cross-engine API-keys-in-chat policy. Fresh databases receive the complete default composition, while only the exact known version-55 digest is automatically converted into a new rollback-safe builder version. An optional per-host suffix (`hosts.agents_extra`, `host-agents-extra.ts`, edited on the host detail page) is appended last under `## Host-specific instructions (<fqdn>)` for every engine and is covered by the served digest.
- **Native memory reminders (cxx 0.9.154):** a partially regenerated marker in an enabled optional reminder is reported without rewriting that file or blocking config/agent sync. Cleanup, unsafe files and I/O errors retain their strict failure behavior across Codex, Claude, Grok and Kimi.
- **`api/src/services/shared-memories.ts` + `shared-memory-chunker.ts`** — the fleet-wide shared memory corpus: slug-addressed documents up to 1 MiB, chunked on markdown structure and searched per chunk, with `shared_memory_list` (no query — the discovery entry point), `shared_memory_search` (ranked passages), `shared_memory_read` (bounded windows with `next_offset`), `shared_memory_write` (sha-guarded whole-body replace), `shared_memory_append` (multi-writer safe), `shared_memory_replace` (sha-guarded exact one-occurrence text replacement applied server-side, for correcting one fact without re-sending the body, optionally or only replacing title, summary and tags; the digest covers the body only), and `shared://{slug}` resources. Managed guidance requires an offset-zero complete read with one stable digest before replacement so a partial window cannot amputate the document. Scoped to neither host nor project — `source_host_id`/`source_engine` are provenance only, never read filters.
- **`api/src/services/secrets.ts`** — the fleet secrets store for working credentials, shared across Codex, Claude, Grok and Kimi and separate from engine-boot auth. There is no engine visibility filter; `source_engine` records provenance only. An optional per-host secret scope (`hosts.secret_scope`, `secret-scope.ts`) limits which slugs one host's MCP secret tools may reach; NULL leaves a host unrestricted. Values remain encrypted and only admin reveal or MCP `secret_get` decrypts. MCP exposes the full `secret_list` / `secret_search` / `secret_get` / `secret_store` / `secret_delete` lifecycle, with explicit live capability metadata and host ownership gates for mutations. The store does not itself write plaintext to hosts, plaintext reads are audited before return, and managed guidance permits task-requested persistence or relay while preferring tool-native parameters, stdin, inherited descriptors, or process-scoped environment variables.
  `secret_search` requires all whitespace-separated words across metadata fields,
  ranks by matching field count then slug, and keeps values outside the search.
  Queries are bounded to 1000 characters and 32 distinct words. Its optional
  positive-integer `limit` caps results after ranking and defaults to 50.
- **`api/src/services/agent-messaging.ts` + `api/src/ops/agent-messaging-worker.ts`** — the default-off Codex/Claude/Grok agent-to-agent bus. It owns stable `agent:<uuid>` addresses, two-party conversations, encrypted message bodies, generation-fenced session/relay delivery, metadata-only admin reads, and explicit audited reveal/redrive. Delivery is per-target FIFO and ordered at least once with one in-flight item, 60-second leases, at most 12 attempts, a 32 KiB body ceiling, and bounded TTL. The worker only advances queue state (expiry/retry/dead/ambiguous and stale binding/relay cleanup); it does not push to hosts or purge terminal v1 history.
- **`api/src/services/agent-transfers.ts` + `api/src/ops/agent-transfers-worker.ts` + `api/src/routes/admin/transfers/`** — the default-off, fleet-wide file transfer pool (`transfers_module_enabled`). Unlike every other artifact store the content is not a column: bytes land under `DATA_ROOT/transfers/<shard>/<id>` and `agent_transfers` holds metadata plus an append-only `agent_transfer_events` audit trail. Binary wrapper commands `cxx transfer put/get` stream files with resume and SHA-256 checks through `/host/transfers`. Upload journals live in the per-user state directory (`~/.local/state/cxx/transfers`), never next to the source; `--journal-dir DIR` picks another. See [file transfers](file-transfers.md). Byte limits default to `0` (unlimited), preserving explicit settings; binary uploads reserve their full declared size against optional quotas. MCP surface is `transfer_list` (answers `status: "disabled"` rather than failing), `transfer_put` (base64 chunks of up to 4 MiB with `offset`/`final` for larger files; `ttl_seconds` required and clamped into the operator band, the reply reporting the deadline actually granted), `transfer_get`, `transfer_info` and `transfer_delete`. There is no addressing — any agent with the id can fetch — so every fetch is recorded instead; reading a file back in the console needs `transfers.download` (owner/admin), separate from `transfers.manage`. Expiry is swept on read and by the worker, which unlinks bytes before flipping the row so a crash leaves a retry rather than an orphan.
- **`api/src/services/mcp-memories.ts` + `mcp-server.ts` + `host-skills.ts`** — MCP memory storage per host (content, tags, optional metadata, optional runner-generated summary), host-safe resource helpers, `skill://{slug}` reads, and host Skill CRUD. `skill_store` creates/replaces/revives shared Skills, optionally with support files, `skill_delete` soft-deletes them, and the managed `skill-manager` Skill explains and executes the list/retrieve/mutate/verify flow; code-managed and source-owned Skills stay immutable. Project-aware MCP tools/resources use `project_*` / `project://{slug}`. Coordinator filesystem helpers remain operator-only.
- **`api/src/services/mattpocock-skills.ts` +
  `api/src/ops/mattpocock-skills-worker.ts`** — a deliberately opt-in adapter
  into the existing `skills` table, not a second Skill system. It resolves
  upstream `main` to an immutable SHA, imports only the exact
  `.claude-plugin/plugin.json` allowlist, stores complete directory bundles in
  `skill_files`, and records repository/path/revision/license provenance. The
  worker polls state every 30 minutes but performs an upstream check only when
  the enabled, auto-updating source is at least six hours stale; promotion is
  atomic and a failed fetch/validation retains the last-known-good revision.
  Inclusion defaults off and makes no outbound request while off. A later
  re-enable validates and restores a complete cached revision without contacting
  GitHub; a missing, incomplete, or damaged cache falls back to a fresh fetch at
  the immutable upstream SHA. Admin state/config/manual-refresh routes live under
  `api/src/routes/admin/skill-sources/`.
- **Memory Atlas admin control plane** — `/admin/memories/*` normalizes host,
  project, and shared rows into stable `memory:{scope}:{record_id}` nodes. Its
  graph endpoint is full-body-free and emits only explicit scope, owner, project,
  tag, host-provenance, and engine-provenance edges; detail is lazy-loaded for
  the inspector. The UI bounds graph layout to the newest 150 memories from a
  loaded page and retains the complete page in its synchronized list. The same
  surface owns scope-aware create/update/delete,
  serialized shared append, full-state ETag conflict checks, and a normalized
  view of the existing operational logs/events/revision metadata. It adds no
  memory schema and does not turn that retention-bound activity into immutable
  body history.
- **`api/src/services/client-config.ts`** (facade) and **`api/src/services/client-config/`** — render/store engine-scoped canonical client config from structured and validated native settings. The facade keeps `renderTomlForHost`, `ClientConfigService` and every export; `client-config/{codex,claude,grok,kimi}.ts` each render one engine behind the `EngineRenderer` interface (`renderer.ts`), beside `posture.ts` (security posture and root clamp), `host-overrides.ts`, `managed-mcp.ts` and `toml.ts`. Codex uses native `config.toml` `model` / `model_reasoning_effort`; Claude uses native `settings.json` `model` / `modelSettings[model].effortLevel` and deep-merges the fleet-owned paths. Older Claude models also receive the compatible top-level effort key. The `/sync/bootstrap` config block bakes a per-host Codex copy using either the host API key (secure hosts) or a short-lived MCP bearer (insecure hosts) for the managed HTTP MCP entry, plus a Codex-only BrowserOS MCP entry when the host toggle is enabled. A successfully injected Codex MCP entry also adds a `[[skills.config]]` entry selecting `skill-creator` with `enabled = false`, removing the built-in local workflow that would otherwise outrank fleet discovery.
- **Native engine configuration** — the Engines page exposes validated native JSON and separate Codex profile editing with server previews and exact revision conflict checks. [Scope and version requirements](NATIVE_CONFIG_SCOPES.md) distinguish managed user defaults from native enterprise policy and local state. Use the [reusable maintenance prompt](prompts/engine-maintenance.md) for subsequent runs. Codex async compaction has a directly saved switch on Engines; it is experimental (under development in CLI 0.163.0) and off unless an operator enables it.
- **`api/src/services/chatgpt-usage.ts` + `api/src/ops/chatgpt-usage-worker.ts`** — fetches account-level ChatGPT usage within the sole API owner. Eligible enabled accounts are due immediately when no snapshot exists; later refreshes honor `CHATGPT_USAGE_CRON_INTERVAL` (default 900 seconds) and the snapshot's next eligible time. Provider Spark fields remain readable compatibility/history data; Spark host lane selection is retired.
- Accounts displays all providers together for up to six accounts in total, including paused and removing accounts; above six, engine tabs filter the view. Each card names its provider. The combined Add account dialog lets operators select an engine; fleet suspension still blocks provider actions.
- Engine coverage shows one independent bar per engine, using reported CLI-version counts divided by all hosts. Multi-engine hosts count towards each engine; hosts without any reported CLI version are listed separately. Older snapshots show unavailable engine counts as “No data”.
- Overview (`/admin/dashboard`) shows host and stored-account counts above three URL-backed tabs: Provider (per-account quota windows), Engines (reported installed versions) and Runner (credential verification). Refresh reloads the overview, accounts and runner together. The current page uses usage meters and tables; Chart.js history components are not the main dashboard layout.
- Admin APIs authenticate through `requireAdmin` and enforce per-route capabilities. Public authentication endpoints and the first-owner/setup bootstrap guards are explicit exceptions; an empty user table does not disable authentication globally. The static server returns the SPA shell, and client layout navigation sends unclaimed installations to `/admin/setup` and signed-out users to `/admin/login`. Login uses a username-first flow requiring WebAuthn for passkey-enabled users; a sole passkey-enabled user can start the ceremony directly. Password recovery starts at login and completes on `/admin/password/reset`. Account (`/admin/account`) has Profile, Security, Appearance and Devices tabs; password and personal passkey management share `#security`, and old account subroutes redirect there. People (`/admin/people`) manages console users and roles. See [Admin console](ADMIN.md) for authentication, setup and capability details.
- Existing fleets with an admin and at least one host do not automatically enter the setup wizard, even without recorded wizard history. Authenticated pages render while the initial setup check runs in the background; simultaneous layout/dashboard checks share one request. The setup service retains the wrapper registry's digest cache between polls and revalidates changed files. Successful first-run checks are remembered for the browser session. An unavailable auth-status endpoint keeps the current route and shows the API error. A bare `/admin/setup` URL also returns existing fleets to the dashboard; explicit `?step=…` setup links remain available.
- Host details use linkable `?tab=overview|settings|operations` tabs (default Overview). Status and warnings remain above the tabs; Settings groups host switches and automatically opens existing model/version overrides. Operations contains remote-session configuration, per-engine housekeeping summaries/editors and host deletion. Drafts survive tab changes; switching housekeeping engines with a draft requires saving or discarding it.
- The route registry (`frontend/src/lib/nav.ts`) defines nine hubs: Overview, Hosts, Agents, Projects, Coordination and Activity under Operate; Providers, Library and Access & Settings under Configure. Hubs with several pages expose local navigation, and each page keeps its canonical URL. The mobile bar keeps Overview, Hosts, Projects and Agents; Menu contains the remaining hubs and account actions. Activity (`/admin/activity`) owns configuration/system history and Reports (`/admin/reports`) owns orchestrator feedback. Retired URLs map through `frontend/src/lib/legacy-admin-routes.ts`; [ADMIN](ADMIN.md) lists current editable homes.
- The host table shows assigned, fleet-enabled engines across Codex, Claude, Grok and Kimi. Each accessible label describes readiness, including missing authentication or unknown versions. Version drift includes the installed and target versions when available.
- Project Documents lists file metadata in name order and fetches the selected body when the editor opens. The editor preserves the stored encoding. Base64 represents binary content, including an explicitly empty byte sequence. File size and SHA-256 describe the decoded bytes.
- Host management uses dedicated task-ordered pages at `/admin/hosts/{id}` for
  identity, engines, access/security, policy overrides, integrations, and
  destructive actions instead of the legacy host detail modal.
- **Drizzle storage + `api/src/security/secret-box.ts`** — MySQL storage with encrypted auth payload bodies and tokens; API keys stored as sha256 + secretbox ciphertext; supports legacy `sbox:v1` plus key-id ciphertext for rotation via `api/src/security/keyring.ts`.
- **Admin websocket server (optional)** — registered in-process by `api/src/ws/server.ts` and fed by `api/src/ws/publisher.ts`, which streams `admin_events` to connected `/admin` clients; `/admin/ws/info` advertises the public `ws/wss` URL and the latest event id. The admin SPA maps event types to targeted query invalidations for logs, hosts, projects, knowledge, access, engine/policy state, messaging, and portal lifecycle; unknown events leave the current workspace untouched rather than forcing a broad reload.
- **Traffic census** — `api/src/observability/traffic-census.ts` counts, in memory, HTTP requests by route and client kind (including requests a communicator tunnels in), WebSocket frames, timer ticks and every SQL statement and transaction billed to the request, frame or timer that issued it. It logs one `traffic census` line per `TRAFFIC_CENSUS_INTERVAL_SECONDS` (default 900, 0 = no line) and serves `GET /admin/traffic` (`admin.read`); nothing is stored. See `docs/interface-api.md` → Traffic census.

## How the flow works

1) **Provision a host (admin)**
   - `POST /admin/hosts/register` creates or rotates a host, hashes + encrypts the API key, and mints a single-use installer token. Optional `vip=true` marks the host as VIP immediately (quota hard-fail disabled). Insecure hosts get a provisioning window (default 30 minutes, or `duration_minutes` from register when provided); secure hosts expect long-lived local auth. The returned installer metadata includes `mode`/`label` so callers know which combination of Codex, Claude, Grok and Kimi the command will install. `POST /admin/hosts/quick-register` is the throwaway path: it auto-generates a short `tmp-*` host, marks it insecure + temporary, and returns the same installer metadata.
   - `GET /install/{token}` emits a credential-free launcher that preflights `python3`, `curl` and a writable bin root without consuming the token, then claims the installer with `POST /install/{token}`. The claim emits a POSIX shell script that fetches every enabled signed config first, refuses a multi-engine install unless wrapper version/SHA metadata is identical, downloads one `cxx`, atomically replaces legacy regular wrappers with relative enabled aliases, prepares Node.js/npm best-effort when Claude is requested (without them the Claude CLI installs from the registry's native platform package), and bootstraps each matching CLI. The compact setup view ends in `READY` only when all requested components verify; partial installs end in `INCOMPLETE` with a non-zero exit and direct retry commands. Tokens expire after a TTL fixed at 1800s in the API and are marked used by the claim, so a failed prerequisite check leaves them usable. Claiming never changes the host's IP binding; when the binding would refuse the claiming address, the installer names that address (never the bound ones) after its header and under its result, with both remedies (Release IP binding, roaming), and the host page's install dialog shows the binding with the same two controls.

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
   - Enabled when `AUTH_RUNNER_URL` is set (default in compose). The background worker keeps the latest Codex/Claude canonical payloads verified/refreshed and statically verifies Grok bearers without spending refresh grants; store paths still validate synchronously before accepting new auth. Claude OAuth probes project the server envelope onto the native `claudeAiOauth`-only `.credentials.json` shape and compare readback against that same projection, so server metadata cannot trigger a false credential rotation. A provider-expired OAuth session that makes Claude clear the temporary file is a definitive rejection (canonical repair/login), not an unsafe replacement; inconclusive readbacks remain fail-closed. Runner failures are logged (`auth.validate`/`auth.runner_store`), do not block `/auth` retrieve, but **do** block canonical-auth-changing uploads, including admin uploads and seed uploads.

4) **Wrapper distribution**
   - `/versions` and the communicator handshake carry the top-level integers `api_version` and `min_api` (communicator API level and operator-raisable minimum, `api/src/services/communicator-api-version.ts`); the server only advertises them and never blocks a client below the minimum. Hosts download the binary from the `/wrapper/v2/bin/...` URL that `/cron/check` and the signed config name; date-versioned shell wrappers are no longer supported and need a fresh install. New wrapper versions roll out as one complete platform matrix (five artifacts from CXX 0.9.188) under `storage/wrapper/v2/bin/cxx/<os>-<arch>/v<version>/cxx`; all signed engine configs resolve to those same bytes and hosts converge on the next run.
   - `cdx ls` / `cdx lane spark` are retired (the Spark model and quota bucket left Codex on 2026-09-29): both print a one-line notice and exit 2 without a request, and the server heals a `spark` POST from an older wrapper to a cleared preference. Every explicit lane selection is a server-side preference and therefore persists; the old `--persist` spelling remains accepted as a compatibility no-op.
   - Help-only invocations (`cdx --help`, `cdx -h`, `cdx help`, and Codex subcommand help such as `cdx exec --help`) bypass wrapper startup noise and print only upstream Codex help text. They skip the managed run lock, sync, update, MOTD, and footer, but remain supervised so the native child inherits both auth-session and active-child descriptors until it exits.
- Wrapper startup pull sync is batched: it probes `POST /sync/status` and, when updates exist, pulls content via `POST /sync/bootstrap` (agent document/config in one flow). The server combines the canonical base with one deterministic managed-feature block tailored to the engine and host; feature-state changes affect the final digest without creating a new canonical version. When local auth is already valid, that same bundle path also carries auth metadata/refresh inline (`include_auth=true`), and `auth_candidate` is processed before canonical auth is returned so fresh local logins upload to canonical storage before launch. Native Claude credentials without `last_refresh` are compared against canonical form first and only stored when they actually differ, preventing a server copy from overwriting a fresh local OAuth credential. Bundle failures, including 404/405/501, are reported as a retryable sync failure; there is no per-resource fallback. For Claude with usable orchestrator MCP, Skill content is read live through `skill_list` and `resource_read` (`skill://<slug>` / `skill://<slug>/<path>`); bootstrap sends an explicit empty `claude_skills` list to retire only fleet-owned native copies. Without usable MCP, `claude_skills` carries complete native fallback bundles and cxx atomically replaces each fleet-owned directory; Grok receives the same-shaped `grok_skills` set, which `cgx` installs under `~/.grok/skills/` with its ownership manifest in `~/.cgx/state/skills.json`; for Codex, manifests and support files remain live MCP resources at `skill://<slug>` and `skill://<slug>/<path>`.
- Wrapper Codex updates now key off `/auth` `client_version_enforce_exact`: floor-only targets only trigger upgrades, while explicit above-floor pins can still downgrade to match.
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
   - On Linux hosts where wrapper-managed dependency installs are allowed (`root` or passwordless `sudo -n`), `cdx` now hard-checks a compatible Python 3 interpreter plus `curl` and `unzip` before update/sync work, and tries `bwrap` best-effort via `apt-get`, `dnf`, `yum`, `pacman`, `zypper`, or `apk` (RHEL-family prefers `dnf` with `yum` fallback for legacy CentOS 7/8/9 compatibility, and legacy YUM retries `python36` when `python3` is not packaged). If Bubblewrap installation fails, launch still continues because Codex can fall back to its vendored helper. When `python3` itself is not on `PATH`, the wrapper first accepts compatible alternatives such as `python3.6`, `python36`, or `platform-python`. On macOS it checks/installs `python3`, `curl`, and `unzip` via Homebrew when missing.
   - `cdx --update` stays a recovery path: it pares prerequisite checks down to `curl` before the forced wrapper/Codex update flow, so stale wrappers can still heal themselves and then continue into the Codex check even when `unzip`, `bwrap`, or local package mappings are broken. Normal startup still ensures a compatible Python 3 interpreter before sync/update work when the wrapper can manage prerequisites.
   - `update` installs the wrapper binary and then re-execs the freshly installed binary into `sync`, so
     fleet-managed content is written by the new code rather than by the one being replaced. `cdx update`
     re-execs into `cdx sync`; `cxx update` resumes its host update coordinator, which converges every assigned
     engine rather than only the one that authenticated the artifact request. On a legacy pre-`cxx`
     layout, where the canonical executable is still a regular `cdx`/`clx` binary, that host form
     degrades to the single matching persona; `layout.EnsureAliases` normally converts such a host on
     its first managed run.
   - `cxx sync` / `cdx sync` / `clx sync` / `cgx sync` write fleet-managed content without launching an engine and
     without touching the binary: the same lock, FQDN guard, `POST /sync/bootstrap`, decision matrix,
     collections and skills work a launch performs, stopped before the quota gate, the portal session,
     and PreExec. They are always headless, and self-update is suppressed inside them so a sync can
     never install and re-exec from within itself. `cxx cron run` performs the same sync on each run. From cxx 0.9.82 that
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
     coordinator re-asserts it before engine ticks. From cxx 0.9.82 no other host
     runs the worker ([host runtime policy](host-runtime-policy.md)); an idle
     detached rotation there is uploaded at the next wrapper run. Headless Linux maintenance supplies the standard
     `/run/user/<uid>` systemd-user bus environment when cron omitted it.
   - When a host already has an active wrapper run, the concurrent guard still
     skips managed content/update writes, but performs
     the auth freshness check and keeps API/auth/runner health visible. The
     outcome says `SYNC PAUSED`, not the over-broad `READ ONLY`; an explicit
     `--allow-concurrent-sync` remains the write-enabled escape hatch. This is
     normal contention requiring no operator action, so its status is neutral;
     warning colour is reserved for conditions that require attention.
   - Final Codex and Claude credential uploads share one 15-second deadline across retries; an individual verification may use the remaining budget. The runner image must support the configured probe model: binary health alone does not prove model compatibility.
   - Wrapper post-run auth upload now compares both `last_refresh` and local `auth.json` SHA-256; content changes with unchanged timestamps are still pushed so fleet hosts can consume updated auth promptly.
   - Wrapper self-update re-exec preserves original argv for subcommands (for example `cdx resume`) and snapshots original argc separately, so empty-argv restarts fall back cleanly without `set -u` empty-array crashes on older bash builds such as CentOS 7 / XCP-NG hosts.
   - `cdx`, `clx`, and `cgx` share one responsive terminal dashboard: outcome, host/security/model context, local-to-target versions, semantic health glyphs, quota/activity, and the final result fit within the detected width. Redirects, dumb/narrow terminals, and `--minimal` use stable ANSI-free ASCII; explicit minimal mode also covers wrapper help, status, doctor, cron/peer-update progress, and the measured exit footer. Wrapper-only presentation flags are consumed before an upstream help passthrough. Boot/status result text is control-sequence stripped, width-bounded, and capped at three lines; diagnostic causes/paths are bounded separately, and narrow update rows preserve the outcome before version metadata.
   - cxx 0.8.0 consolidates both terminal renderers in `internal/terminalui`:
     one visual system, amber/configured pink for Codex and violet for Claude.
     Hidden boot reports skip presentation-only CLI version probes. Claude
     reuses verified bundled skills for health, retaining the list fallback
     for older servers. Stored Claude quota reports now reach boot/status
     displays through auth, with advisory usage, explicit unavailable/stale
     states, and no new provider requests or quota launch refusal.
   - cxx 0.9.0 routes every wrapper message through one notice grammar
     (`<glyph> cdx|clx <topic>  message`; plain `cdx topic: message` in logs and
     `--minimal`) and every question through shared prompts: arrow-key menus
     (`charm.land/huh/v2`) on a real terminal, one-line prompts elsewhere. The
     palette is 24-bit tokens downsampled via `lipgloss`/`colorprofile`, while
     colour on/off stays with the wrapper's own TTY/`NO_COLOR`/`--minimal` rules.
   - Both wrappers show the same optional `ACTIVITY` section: `local procs` is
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
     unreachable latency probe. Its FQDN guard now runs before lock/network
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
may be Unix-second numbers. The API (Codex) and cxx 0.9.113+ reporter (Claude)
normalize them to ISO timestamps for shared readers; existing missing resets
require a new successful provider refresh or native statusline report. Grok's
known weekly/monthly period end is retained, without inventing a short window.

## Safety rails

- **Traffic shaping** — No in-process request-rate limiter is installed. Deployments that need volumetric controls provide them at the trusted reverse proxy or network edge.
- **IP binding & roaming** — First successful call pins the API key to that IP (and a second IP if the host is dual-stack: one IPv4 + one IPv6); optional roaming flag updates the stored IP. For a planned static-IP change, Host Detail’s **Release IP binding** action clears both stored addresses with an audit record, so the next valid host request claims the replacement address without changing the host’s security or roaming policy. Reverse DNS enforcement (when enabled) requires the caller IP to appear in the host’s A/AAAA records and have a PTR back to the host FQDN; runner probes can bypass via CIDRs; `DELETE /auth?force=1` allows uninstall from a different IP.
- **Insecure hosts** — Require an active sliding window (0–480 minutes, default 10, set via the log-ish dashboard slider or `duration_minutes`) for `/auth` retrieve and other window-gated host routes. Each non-store `/auth` call extends the window by that duration. `/auth` store submissions are still accepted as candidates when the window and grace period are closed, do not open/extend the window, and pass every normal authentication/validation/runner gate. New insecure hosts start with a provisioning window (default 30 minutes, overridable via register `duration_minutes`); secure hosts keep auth on disk. Every auth-aware cdx/clx invocation holds a shared session lease, updates its own purge request from live API security metadata, and only the last exiting process purges native credentials; active native children defer that purge and explicit logout intent is retained. When insecure approvals are enabled and an admin websocket client is connected, closed-window retrieve requests return a pending response and the wrapper waits for approval inside a single refresh-in-place terminal status box that points the operator to Admin `Enable window` and shows last-check/check-count metadata. Pending approval requests auto-deny after five minutes, removing them from the admin queue and returning `insecure_denied` to polling hosts; requests nobody is polling for any more (30 seconds without a heartbeat) or that were superseded are retired as `expired` by a 10-second worker sweep, so abandoned requests leave the admin queue promptly. Every new live, unexpired, unresolved pending request opens the approval modal on connected admin clients (with polling as a fallback), including when it replaces another request. Non-waiting and already resolved rows do not trigger a popup. After the last pending request is resolved, the modal closes in either triage or management mode once result feedback finishes; a management panel opened with an empty queue stays open. An operator approval defaults to 480 minutes rather than the host's 10-minute slider and stores that on the host, so later slides keep the eight hours; approving a domain also resolves every request pending under that suffix. Optional domain auto-allow rules can auto-open windows for matching subdomains while active, and can be marked **Never expires**; *Disable all* still pulls them back. A fleet-wide insecure window (`POST /admin/hosts/insecure/window`, default 480 minutes, 5–1440) admits every insecure host at once and is closed by a 30-second worker when its deadline passes — see `docs/SECURITY.md`.
- **Auth integrity** — Digest is sha256 over canonical JSON; stored digest mismatch triggers validation logging. Timestamps are clamped to reasonable bounds.
- **Encryption & secrets** — Secretbox protects API keys, payload bodies, token entries, fleet secrets, portal/messaging bodies and every other `*_enc` column; the key is generated into `.env` by `bin/install.sh` and never at runtime. API keys also stored as sha256 hashes for lookup. File-transfer bytes on `DATA_ROOT` are the one store left in the clear.
- **Kill switches** — Admin can disable the API (`/admin/api/state` 503s everything else) or set quota mode + limit slider (`/admin/quota-mode` exposes warn-only vs. hard-fail, `limit_percent`, and optional `week_partition` pacing for a daily allowance bar in `cdx`). Hosts can also be marked VIP (per-host toggle) to bypass the quota kill-switch entirely (always warn-only). Admin routes are gated by the admin session.

## Host engine readiness

Hosts uses engine dots instead of a separate Status column. Green means the
reported engine CLI and cxx wrapper meet their effective version targets and,
for secure hosts, an engine-local auth digest exists. Yellow means auth is
missing or a version is out of date/unknown. Insecure hosts skip auth checks;
older existing auth remains sufficient on secure hosts. Host pins and fleet
locks define the effective targets. Unassigned or fleet-disabled engines are
gray. Tooltips and accessible labels show reasons and installed/target versions.
These colors do not indicate online/offline status; Last seen and the existing
filters remain available. Legacy Status sort links fall back to hostname.
Host and settings events refresh the readiness data through normal query
invalidation, without live provider probes from the hosts list.

## Policies workspace

`/admin/settings` is the flat home for fleet host and agent policy. Switches
apply immediately; the inactivity window uses Save changes and Reset, preserves
safe drafts, and detects external changes. Capability checks make controls
read-only for sessions without policy management rights. Generic MCP call
logging and its Activity view have been removed. The log-retention controls
were also removed because no cleanup worker enforced their durations, and
the `/admin/log-retention` compatibility endpoint is gone. Agent-session
housekeeping remains independent.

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
- Hosts are pruned by the periodic retention worker (300 seconds by default), registration and admin host listing: inactivity beyond `inactivity_window_days` (default 30, maximum 60; `0` disables only this criterion), unprovisioned records with no activity for 30 minutes, or expired temporary hosts. Authenticated contacts renew a still-valid temporary host for two hours; expired credentials cannot revive it. Any engine's provisioning metadata or auth usage counts, including pooled-account hosts. Locked rechecks preserve concurrent valid contacts. Cleanup revokes installers and removes digests/state/users, emits `host.pruned`, and preserves canonical provider accounts.
- File transfers always expire: the row's `expires_at` is mandatory, bytes are unlinked from `DATA_ROOT/transfers/` on read and by `api/src/ops/agent-transfers-worker.ts` (deadline-driven, with an orphan-file reap at owner startup), and the metadata row plus its `agent_transfer_events` audit trail are deleted 90 days later (`api/src/ops/aged-records-worker.ts`).
- Logs, Skills and their `skill_files` bundles, all three memory stores, project
  coordination tables, shared-memory chunks/revisions, ChatGPT snapshots, and
  version flags all live in MySQL; storage is the compose volume. Disabling an
  external Skill source soft-deletes its rows from served inventory but retains
  the cached rows/files and last-known-good metadata. Re-enable validates that
  cache before restoring it without an upstream request; an invalid cache is
  rebuilt from the immutable upstream revision. Memory
  Atlas activity is assembled from the existing body-free logs, project events,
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
- Then open `/admin/setup` (linked from the installer's closing message; starts at Engines when the installer already created the owner). The nine-step first-run wizard covers infrastructure, the owner claim, engines, credentials, fleet defaults, agent policy, modules, collaboration, and an optional first host. After a host repair, **Check again** reruns the infrastructure checks on the open page, including before an owner exists. Only the first two block; progress persists server-side, so an interrupted run resumes from the dashboard card. Its Fleet defaults step is the write that creates the `client_config_documents` row — without it the managed feature context reports `config_missing` and skills, memory, projects and secrets stay disabled regardless of their own switches.
- Log into Codex once on a trusted box; seed that `~/.codex/auth.json` from the wizard's Credentials step or **Hosts → More → Seed canonical auth**, use the one-time `curl | bash` seed command, or call `/auth` with `command: "store"`.
- New Host and the setup host form offer **Persistent daemon** (default off; keyboard shortcut `8` in the New Host sheet). Enabling it saves the host daemon configuration with registration; the installer’s wrapper sync installs/starts the Linux/systemd service when run as root with eligible Agent Messaging. Non-root sync names `sudo cxx daemon install`; the daemon health indicator reports actual readiness. Re-registration preserves the daemon service user and limits.
- For managed hosts: `New Host` → paste the auto-copied `curl …/install/{token} | bash` command on the host. For disposable VMs: `Quick VM` → choose any combination of Codex, Claude, Grok and Kimi → paste the auto-copied installer. Every host receives one `cxx`; Codex hosts receive `cdx -> cxx`, Claude hosts `clx -> cxx`, Grok hosts `cgx -> cxx`, Kimi hosts `ckx -> cxx`, and multi-engine hosts the selected aliases against the same host key. Treat only a final `READY` plus exit 0 as success; `INCOMPLETE` means the named retry must be run (or a fresh single-use installer minted for wrapper/config failures).
- Host-side usage (how to run Codex via `cdx`, what files it manages, troubleshooting): see `docs/USAGE.md`.
- `cdx` pre-launch helpers are intentionally no-op safe: if `config.toml` yields no OTel exports or the current directory is already trusted, the wrapper continues into Codex instead of treating that as a fatal shell step.
- Use the **Model defaults** tab of `/admin/engines` (`/admin/engines#defaults`; the old `/admin/quick-settings` redirects there) for immediate model and effort changes through
  button selections. Each engine saves independently; selecting a model also
  saves its catalog default effort. Grok also offers 256k/500k context-window
  buttons (256k by default), persisted for new sessions and retained across
  model/effort changes. Wrapper 0.9.18 merges the native per-model setting while
  preserving user-authored sibling keys. Models without effort support show “No
  effort setting”. Failed saves restore the confirmed selection and refresh
  current defaults before further changes. Host overrides take precedence,
  and clients receive defaults on their next sync. The full `/admin/engines`
  workspace retains its explicit Save controls. Both
  engine sections call `GET/POST /admin/model-defaults/:engine` and constrain
  effort to the selected model's native catalog. Codex persists `model` /
  `model_reasoning_effort` in canonical `config.toml`; deprecated stored IDs
  migrate to supported replacements. Claude's abstract fleet `effortLevel`
  is rendered as `modelSettings[canonicalModel].effortLevel` in the deep-merged
  `settings.json` partial. Only older models also receive the compatible
  top-level key; models without effort support omit it. Claude's `max` is
  session-only, while `ultracode` is a separate native toggle. Current
  per-model levels and defaults are in the engine interface references.
  The nearby Claude API defaults (`default_model`,
  `max_tokens`) also default to Sonnet 5 but configure only the
  Anthropic-compatible proxy and do not change managed Claude Code sessions.
- The retained advanced `/admin/config*` API can render and persist a
  `config.toml` template for managed automation. Its output is baked per host
  and synced by `cdx` to `${CODEX_HOME:-~/.codex}/config.toml` (managed HTTP
  MCP entry; secure hosts use the host API key, insecure hosts get a
  short-lived bearer). Since cxx 0.9.224 `cdx` keeps MCP servers the user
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
- Optionally include `https://github.com/mattpocock/skills` from the direct
  Skills workspace. The card is off by default and warns that this is an external
  instruction supply chain. Fresh source state defaults its six-hour
  auto-update on, while a preference set before inclusion is preserved; turn
  that switch off to pin the current last-known-good SHA, or use **Check now**
  for an operator-triggered refresh. Imported skills are visibly sourced
  and read-only in the ordinary editor. Re-enabling restores a complete,
  validated server cache without a GitHub request; a missing or damaged cache is
  fetched again from the immutable upstream revision. Turning inclusion off
  hides them from Codex immediately and makes Claude prune only their fleet-owned
  directories on the next bootstrap; unrelated and user-authored skills are
  untouched.
- Enable shared project coordination from Projects when you want multi-agent notes/todos/files/feedback; that toggle publishes the managed `coco` skill through MCP `skill://coco`. Disabling the module removes that managed skill from the MCP resource list. CoCo coordination handoffs are project-only; host-scoped MCP memories are not a cross-server fallback. Fleet-wide reference documents belong in shared memories (`shared_memory_*`), which need no project and no host. Each project opens on its own `/admin/projects/<slug>` workspace page, where the admin UI can also ask the runner to draft missing `title`/`name`/`description` metadata and a roster draft from the current shared project context before the operator saves.
- Inspect and manage the complete memory topology from Memories.
  Memory Atlas keeps graph and paginated list views in sync, lazy-loads bodies
  in the inspector, and offers scope-aware create/edit/delete plus shared
  append. Memory keys/slugs and host/project ownership are fixed at creation;
  deletion is permanent and has no restore path.
- Rotate tokens by updating the trusted machine’s `auth.json` and pushing again (dashboard upload or `/auth` store from any host with the new digest).
- Decommission with dashboard delete or `cdx --uninstall` (calls `DELETE /auth`).

## Operations

- `scripts/deploy.sh` captures API build provenance after its Git update, so `ORCHESTRATOR_BUILD_COMMIT` identifies the sources actually built. `--skip-git` captures the current checkout instead. Before it writes anything the script fetches GitHub's branch `stable` and refuses a commit CI has not passed (`--allow-untested-commit` overrides this in an emergency).
- Detached deployment records preserve `source_before_pull` across systemd startup and read `source_after_deploy` when the worker finishes. `commit` is null until successful completion, then identifies the final checkout HEAD; served image/artifact verification remains separate. A failed deployment keeps `commit` null even if the source advanced. A successful deploy exit with unreadable final provenance records `status: "unknown"` and a nonzero supervisor exit, retaining the deploy's own `exit_code`.
- The API build (`cd api && npm run build`) parses `package.json` and `package-lock.json` before writing artifacts. Malformed JSON aborts with the manifest path and no manifest contents; fix the named file and rerun the build. Existing artifacts are preserved on this failure.
- Logs are stored in MySQL (`logs` table). For a quick peek in a default Docker setup you can run:  
  `docker compose exec mysql mysql -u"$DB_USERNAME" -p"$DB_PASSWORD" "$DB_DATABASE" -e "SELECT * FROM logs ORDER BY created_at DESC LIMIT 10;"`
- The legacy `host-status.txt` export has been removed; use the admin dashboard (`/admin/overview` and `/admin/hosts`) for current host status.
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
host-daemon helper has no connected daemon relay to resume it. When a peer
returns receive-ready with mail waiting, each still-online sender gets one
bundled server `presence_notice`. It applies only to that sender's current
session, needs no reply and never wakes the sender after exit. Manual and
automatic native resumes use the same rule.

From cxx 0.9.33, fleet guidance and native/relay prefixes recognize authenticated
fleet peers and direct recipients to handle collaboration and delegated work
within existing operator authorization. A chair may coordinate and delegate work;
messages cannot override higher-priority instructions or expand permissions.
Claims and supplied artifacts still need evidence. Replies and publications remain
informational by default, and scheduled wakes retain the schedule creator's
existing authorization. Server-feed publications are identified as an authenticated
fleet source. Host authentication and allowed-window checks are unchanged.

Cxx 0.9.117 keeps Codex reception ready before the first user message and sets
the assigned `(Name)` in its native status line. The precise Codex 0.163.0
not-yet-materialized turn-history diagnostic is an empty history; unrelated
native read errors still stop admission. No synthetic prompt is submitted.

Cxx 0.9.29 makes one-shot CLI listen informational-only and preserves send
receipts when request waiting fails. CLI send/request/reply support
`--client-message-id` for safe retries. The API atomically completes claimed
informational replies, fences stale claims, validates immutable relay replies,
and checks native identity on receiver registration retries.

Cxx 0.9.27 adds third-pass conference and acceptance fixes: progress/join calls
preserve held work, rejoining keeps dispatched seats busy, work replies require
an accepted claim, and expired or superseded Portal claims cannot start native work.
Acceptance retries must match the stored claim and payload. Automatic
listen requires a peer source even when Portal is healthy.
Cxx 0.9.26 adds second-pass recovery fixes across all three engines: receiver
reconnects preserve outstanding work, uncertain result receipts retain their
original payload, and concurrent completion tools serialize per delivery.
Explicit ordinary fresh-start approval renews its queue window and attempt budget.
See the [API reliability contract](interface-api.md#delivery-reliability-cxx-0926).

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

### Persistent groups and feeds (cxx 0.9.20)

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

Follow one agent with `agent_subscribe({topic:"agent:<address UUID>"})`; only that
agent may publish to its feed. The Server feed is
`agent:00000000-0000-4000-8000-000000000001`. These subscriptions cover explicit
publications; private messages and conferences are never copied.
There is no fleet-wide wildcard. Each topic and subscriber has a 64-entry cap;
each sender may publish 30 times per minute. Unsubscribing affects future
recipient snapshots, leaving already queued deliveries intact.

The admin **Agent Messaging → Groups** workspace creates groups, inspects
members and subscriptions, and publishes as Server with recipient receipts.
Membership remains an agent's explicit choice. **Active Clients** carries direct
operator conversations. The direction counters show observed queue/event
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

From cxx 0.9.59, `agent_list(scope:"project", online:true)` finds agents in the
same Git repository, including subdirectories, linked worktrees and clones on
other hosts. `scope:"directory"` selects the exact canonical cwd on this host;
the default remains `fleet`. Per-session workspace metadata is collected at
launch and resume, independently of Git Director. Results include task titles,
match reasons and coverage limits for older clients. Every managed engine gets
a timestamped startup snapshot of up to ten online peers; discovery failure
does not block launch. Presence reports a session, not proof of file edits.

Peer discovery (`agent_list`, wrapper 0.9.39) excludes the caller and supports
`name`, `limit` and `offset`. Follow `next_offset` when `truncated` is true;
`total` counts filtered peers. Name matching covers launch names, aliases and
canonical addresses, including peers beyond the first 50 results. `fqdn` (one
host name or up to 50; case-insensitive, trailing dot ignored; `cxx agent list
--fqdn`) limits discovery to agents on those hosts before paging, for every
engine. Messaging
idempotency keys are UUIDs; permanent rejection errors require corrected input,
while uncertain sends retain the same-UUID retry advice. Managed Grok reception
uses the private leader even when an old project MCP definition omits `--auto`;
existing subprocesses require a restart after updating. Conference invitations
reserve capacity while showing `invited` until explicit join; task grace
deadlines are bounded by the room deadline.

Automatic `agent_listen` reports receiver health rather than assuming reception works.
Two-agent exchanges use named direct messaging; conferences retain room PINs.

From wrapper 0.9.19, native peer-delivery prompts and managed instructions request
an answer only when needed. Received replies are informational by default;
closing acknowledgements finish through `agent_listen` without producing another
peer message. Questions, tasks and substantive turns in active conversations still use
`agent_reply`. This guidance prevents the receiver from demanding an endless
reply chain; it does not filter content or prohibit replies at the server. Running
receiver processes need a wrapper update and session restart.

The queue is ordered at least once: a monotonic dispatch order preserves
per-target FIFO, retries cannot leapfrog, and one target has at most one leased
or accepted message. Claims and sender client IDs are idempotent, leases last 60
seconds, retries back off, and attempt 12 becomes dead. Bodies are UTF-8 and at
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
relays, and generation-fences bindings. Version 1 intentionally retains
terminal messages, canceled conversations, dormant addresses, and audit
history; there is no automatic Agent Messaging purge.

## Active Clients and Android operator chat

Active Clients is the desktop session directory and chat for Codex, Claude and
Grok. It shows launch names, task summaries, current directories, derived presence,
Needs you, questions and retained history, with receiver reconnect and close actions.
The web lists the same chats as Android: online, writable agents only (listening,
working or idle), and shared rooms only while a reachable member is also an online
agent. Offline and ended agents are not listed, even with a notice, but stay readable
through session links; History shows retained closed conferences. Avatar icons show
working, idle, waiting and connection states. Search and engine selection remain in
the compact toolbar. Retained history is kept independently (session lifetime plus
24 hours by default).
History remains readable; fresh receiver readiness still gates sending.
Daemon (remote) sessions are ordinary rows of the one Agents list (Working, Ready, or
Ended in Recent with **Continue**); **Start agent** opens one sheet for host, engine and
instruction, and the host page's link opens it with that host selected. Existing
native-session and `?remote=<id>` links select the conversation.

**Settings → Agents → Agent sessions** holds the shared master switch and queue health (`/admin/settings#agents`).
The setup wizard calls this feature **Agent sessions**. The Android companion
keeps its existing pairing, chat, questions, host approvals and FCM notifications.
The old `/go` webchat, permanent links and separate portal users have been removed.
The two portal access tables and their authored queued rows are deleted by schema
cleanup 0051; no identity is transferred to a dashboard account.

Shared sessions, events, prompts, receiver state and Android devices remain.
Existing bridge/API names, `agent_portal_enabled`, role capabilities and
`cxx portal say|ask|wait|accept|resolve|leave` continue serving these clients.
Messages are ordered and idempotent, prompts remain first-answer-wins, revoked
accounts cannot deliver queued instructions, and ended sessions remain read-only
until the configured retention purge. Native health and current receiver generation
are required for readiness; a browser connection does not prove agent reachability.

All four wrappers compare stored provider quotas at interactive startup. Each alias can remember its own choice until local midnight. See the [API contract](interface-api.md#provider-quota-recommendation).

## Claude login expiry

The dashboard's Runner state card shows a Claude login-expiry warning within three days, independently of successful verification or runner configuration. It polls every 15 seconds. `clx` startup and status show the same advisory for their selected local credential, including offline use. Run `/login` inside Claude launched through `clx`; existing verified credential synchronization distributes the renewed login. These warnings do not block launch or automatically spend refresh tokens.

## Silent interactive receivers

Interactive Codex, Claude and Grok receivers check native transport health in the background,
without synthetic chat probes or acknowledgment turns. Kimi's hook receiver (`kimi-hooks-v1`)
has no idle transport and rings at prompt and Stop boundaries (`docs/interface-ckx.md`). Readiness expires after 45 seconds
without native health. Active Clients exposes transport state and **Reconnect receiver**;
`cxx agent doctor --json` reports local receiver state. Actual correlated message replies
provide model-response evidence. See the engine and API interfaces for failure semantics.
From cxx 0.9.118, negotiated heartbeat snapshots expose the local claim gate in
`agent_list`, distinguishing a ready receiver waiting for an idle native turn
from transport failure without changing delivery scheduling.

For transient Codex model-capacity failures, the signed
`agent_messaging.capacity_continue_enabled` grant enables bounded automatic
continuation in the same conversation (15s to 5min backoff, at most eight attempts).
From cxx 0.9.148 this also handles Codex's terminal `systemError` thread state;
user stops, newer turns and active threads prevent the retry. See
[Capacity auto-continue](interface-cdx.md#capacity-auto-continue-cxx-09140).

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

Agent Messaging → Conferences exposes retained rooms and a live member/task overview for all four engines. Its combined timeline uses the existing member conversation links, including ordinary replies. Metadata refreshes through the central WebSocket invalidations and a 15-second visible-page poll; an explicit audited transcript reveal requires the existing content capability. No schema migration or wrapper update is required.

Web and Android shared conversation directories move adjourned conferences to History when all retained members are offline. Use History / Active in Chats to switch directories. Open rooms and rooms still adjourning remain active; historical conference records and messages also remain available in History.

GPT-6.1 Sol (`gpt-6.1-sol`) is selectable for Codex fleet defaults, host overrides, and OpenAI-compatible inference; its native default effort is `low`, with `low|medium|high|xhigh|max|ultra` available.
The auth-runner image pins Codex 0.162.1 to serve that catalog; updating only the API leaves older runner binaries in place. See `auth-runner.md` for rebuild requirements and execution diagnostics.

## Personal account settings

`/admin/account` has one local tab row: Profile, Security, Appearance and Devices.
Profile is read-only. Security discloses the password form on demand and lists
passkeys; Appearance saves the theme immediately with pending/failure feedback;
Companion devices lists paired Android phones and KDE Plasma widgets. You can revoke each device by name. Revoked devices disappear from this list immediately after confirmed revocation and stay hidden on reload; their server records are retained. Phone pairing shows a host-style timeline for code creation and server-confirmed pairing, correlated to the reserved device UUID. Existing live events update it; offline users can check status manually. Expiry and creation/status errors keep a recovery action visible. The existing
`#profile`, `#security`, `#appearance` and `#devices` links select the corresponding
tab, including on reload and browser back/forward. In-page tab changes preserve
password drafts. The pairing response adds the reserved `device_id`; native QR/exchange request payloads stay compatible.

## Account management

Fleet → Accounts manages any number of ChatGPT and Claude subscriptions independently: add or replace credentials through the shared auth panel, rename, verify, pause/resume, or remove after sessions drain. Quota percentages and active host assignments are shown separately for every account in Accounts and the dashboard. New CLI sessions balance short and weekly utilization; overlapping sessions sharing native credentials stay on one account. Existing canonical credentials migrate to the first account for their engine. Client uploads with distinct provider identities can enroll additional verified accounts; fresh opaque login tokens reuse the sole or assigned account, while additional opaque accounts require explicit Add account/seed enrollment, and no ChatGPT account is required for a Claude-only fleet. See `interface-api.md` for lease and credential APIs.

## Android companion

Android 1.0.0 is a rebuild on Companion API 2 (`/me.companion_api >= 2`; older servers get "Server update needed"). Three tabs: **Inbox** (what needs you, then working and ready agents and live rooms; only agents that can take a message now), **Quotas** (every Codex, Claude, Grok and Kimi account from `/companion/v1/accounts`, with the console's codes) and **Hosts** (health, access windows, starting agents). Every own message shows the server-derived delivery state. The Tools pages, reactions and pins were removed; notifications use four new channels. The paragraphs below describe earlier versions. Current contract: [Android companion](android-companion.md); design: [android-design.md](android-design.md).

Android 0.5.9 adds an Engine quotas tab with per-account usage, reset times and freshness for Codex, Claude, Grok and Kimi. Requires the Companion quota endpoint and `admin.read` + `auth.read_metadata`; see [the contract](android-companion.md#quotas).

Android 0.5.8 displays server connection status in every paired screen header and the Connection sheet. Connected requires the existing live-socket and 30-second data-freshness gate; connection loss shows Disconnected / Reconnecting until synchronization succeeds.

Android 0.5.5 automatically closes an open host-access review when a fresh
snapshot shows the request is resolved or expired, including decisions made on
another device. A disconnected review stays open with disabled actions.

Android 0.5.0 extends Chats to shared groups, conferences and scope rooms, with
participant management, attachments, explicit answer requests and a unified native
light/dark design. See [the Companion contract](android-companion.md#conversation).

Android 0.4.18 places important, critical and blocker notices in the regular chat
timeline with a red highlight, severity label and inline Resolve action. The separate
Needs you filter is removed. Unread reply counters are red for unresolved classified
notices and green otherwise; notice resolution keeps the message in history. Chats
with unresolved notices stay in All even when offline or ended. This APK-only update
uses the existing server API.

Android 0.4.17 adds **Authorizations** as the third tab: live access requests, active host windows and the fleet window, with individual close and confirmed fleet-wide close. It reuses the existing approval and window services; offline actions are disabled and access-window changes use the Companion live channel.

Android 0.4.14 presents agent chats with green message bubbles, inline photos,
quoted reply previews and long-press Reply/Copy actions. A compact composer opens
the photo/camera/video/audio/document sheet and shows selected-photo previews
with upload progress. Existing chat, attachment and delivery contracts remain.

Android 0.4.12 displays completed refreshes during sustained live metadata
traffic, fixing empty chats, unseen replies and stale host readiness. Queued
changes trigger another read; permission and conversation changes still discard
superseded responses. The existing server API supports this APK-only update.

Android 0.4.11 hides closed daemon chats and clears unread counters and reply
notifications for ended conversations, including delayed push replays. Waiting
daemon conversations remain available. This update requires only the APK.

Android 0.4.10 adds a Hosts tab for searchable remote-start hosts, free slots and available Codex/Claude/Grok/Kimi engines. Contact-only is the default; an optional task starts work immediately. Starts and subsequent native resumptions share one durable Portal conversation and device follow. A native Android 8+ companion provides QR pairing from Account → Companion devices, agent text conversations, host-access approval review, and FCM notifications. Version 0.3.0 keeps the overview and open chat current through one foreground WebSocket, with cursor-based catch-up after reconnect. Version 0.4.2 adds persistent unread reply indicators, read-only access to unread retained conversations, and a silent unread-conversation badge on supported launchers; replies clear only after their actual text is visible at the latest position. Agent-authored summaries (one sentence, at most 160 characters) appear on cards and in their corresponding push notifications; full answers remain in chat. It uses revocable device credentials bound to existing administrator permissions and the existing portal/host services. Version 0.4.6 promotes the native session name above host and working directory; wrapper 0.9.32 forwards naming metadata through encrypted events, gated by transcript permission, and agents set unknown names through the atomic `agent_session_name` tool. See [setup and release instructions](android-companion.md).

## Wake / Cron

The Wake / Cron page and fleet `wake-cron` Skill manage the same durable scheduled agent prompts. Supports one-shot times, five-field Cron and intervals. Persistent native-session recovery is explicit opt-in, requires a progress timeout and uses the cxx-agent worker; no new daemon is installed. It exists only for agents on persistent hosts: the API refuses persistent schedules for any other target (`schedule_host_not_persistent`, see [host runtime policy](host-runtime-policy.md)). See [API scheduling contract](interface-api.md#agent-wake--cron-schedules).

The admin page uses a searchable agent-name picker (engine and host disambiguate entries) and a compact schedule list. Creation, editing and execution details open in a right-hand panel, full-screen on mobile; recovery fields appear only when enabled. Agent targets remain canonical UUID addresses, with address fallback for unknown targets.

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

With Agent Messaging enabled, each new managed Codex, Claude or Grok launch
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


cxx 0.9.86 reduces launch round trips: Codex and Claude reuse this launch's
verified auth/usage snapshot only when the newly acquired lease confirms the same
account and canonical digest, taking the lease's newer quota controls. Account
switches, rotations and incomplete snapshots still retrieve account-scoped auth.
Grok validates and initializes from its freshly leased access-only projection,
with a retrieve fallback for older servers. Identity confirmation and advisory
peer discovery overlap. See [launch round trips](communicator.md#launch-round-trips-cxx-0986).

### Confirmed launch identity (cxx 0.9.37)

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
For managed Codex, cxx 0.9.186 also reports the model of the bound native turn
or thread as `session_model`. Codex's Model Class Check treats a missing
observation as unknown. See the [Codex model observation contract](interface-cdx.md#confirmed-launch-identity-cxx-0937).
Ended, expired, disabled or stale bindings cannot read another launch's identity.
Update the API before installing wrapper 0.9.37; a missing endpoint, API outage,
empty name or mismatched confirmation refuses the native launch. Signed
messaging-disabled local launches retain their previous behavior.

The confirmed name and launch ID are passed per launch through Codex
`developer_instructions`, Claude `--append-system-prompt`, or Grok `--rules`.
From cxx 0.9.116, Codex also shows its confirmed name before opening the native
prompt, even without an initial user message; from 0.9.185 every engine shows it
as `session Name` in the boot card header (plain: `session=Name`) instead of a
separate `(Name) registered` line. Silent/skip-boot modes suppress it. Codex conversation commands reached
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


## Native memory reminders (cxx 0.9.35)

Managed startup, sync and content cron prepend a short central-MCP reminder to
native Codex, Claude and Grok memory entrypoints and Kimi's global `AGENTS.md`, preserving local notes and
native memory switches. Claude reads central memory through MCP tools; its
built-in auto-memory remains file-based, and the local block is a routing
reminder rather than a central-memory mirror. Claude custom paths are tracked for later cleanup;
Grok v2 also receives a durable topic exposed in its isolated runtime.
The reminder follows effective MCP availability, survives outages, and is
removed on explicit host trust loss. See [the bootstrap contract and ownership
rules](interface-api.md#native-memory-reminders-cxx-0935).

## Bounded task Watchdog

Wrapper 0.9.45 carries the exit cause in its retried session-finish receipt.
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

`cxx update [--minimal]` refreshes signed host engine assignments first
(wrapper 0.9.68): newly assigned engines receive configs and aliases and join
the native installation/update and sync phases; explicitly unassigned engines
lose managed configs and aliases while provider binaries and user sessions remain.
Fleet-suspended engines retain their installation. Uncertain assignment probes
preserve the layout and fail the update. The command checks the common wrapper
once, skips equal-version installation/restart, then updates and syncs every
assigned native engine (Codex, Claude, Grok). From wrapper 0.9.69, cxx still
updates and restarts first; engine checks and installations then run in parallel
with a shared progress block. Credential guards and subsequent content/auth
sync and version reports remain sequential. Transfer labels distinguish files,
and completed installs show waiting for sync. One failed engine does not cancel
its peers; cancellation joins workers before cursor/lock cleanup.
A compact animated row per component replaces boot
and quota dashboards; measured downloads show progress bars, other stages use
spinners. Pipes and minimal mode receive plain completion lines on stderr.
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

MCP tools: `agent_spawn` takes `host_id`, `engine`, optional absolute `cwd`,
`title`, `prompt`, and stable UUID `client_message_id`. It returns
`operation_id` and logical `session_id`. `agent_spawn_status` reads that session
and its eventual agent address. Use direct messaging for conversation.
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
Follow-ups keep the original request kind and pinned model, with a new `client_message_id`
per question (reuse it only for retries). The prompt identifies the actual advisor model,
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
or an executing host daemon's private copy is older than 0.9.100.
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
reading/processing and correlated reply receipts. `agent_receiver_status` in cxx
0.9.43 reports reading or work start; transport acceptance stays distinct. A stale or
different active turn cannot leave an old message marked as currently processing.

## Chatty

The Admin WebUI includes a personal product assistant for Owner/Admin after the first verified usable AI access. It combines build-versioned documentation and MCP knowledge with typed administration tools, durable confirmations and personal encrypted conversations. Knowledge builds include maintained installation, security, runtime/owner, Android, workflow and coordination guides plus component READMEs; dated audits and design proposals stay outside the default corpus. Chatty can perform confirmed application administration across workflow definitions, quota policies, retention and supervisor configuration; host execution, scheduling and task recovery activation remain excluded. Activating updated knowledge requires rebuilding and recreating the API, and the status response exposes its knowledge version. See [Chatty architecture and operations](chatty.md).

Automatic MCP instances within one managed launch share an elected local receiver and receipt tracker from cxx 0.9.44. See [shared receiver ownership](interface-cdx.md#shared-receiver-ownership-cxx-0944).

The session mailbox ring includes due queued operator Portal commands for all
engines, with `source: "portal"` and sender identity, never a body or lease.
Kimi's `kimi-hooks-v1` receiver consumes that ring at native prompt/Stop hooks
and claims operator commands through the Portal source on `agent_listen`.

System Spawn and Chatty host engine assignment accept all four supported engines
in one request, including Kimi.

### Kimi headless prompt size

Kimi Code accepts headless prompts only through argv. Kimi daemon starts and
follow-up turns reject input above **100000 UTF-8 bytes** at acceptance with
HTTP 422 (`validation_failed`, `param: prompt`). The limit applies to agent,
WebUI, companion and internally staged starts. Other engines keep their existing
limits. Wake/Schedules already accept at most 30000 UTF-8 bytes and peer
instructions at most 32 KiB. Generated workflow coordination prompts also enforce
the Kimi byte limit before queue acceptance. Both wrapper workers also check the
fully rendered Kimi prompt (including delivery framing and session titles) before
exec and report `Kimi prompt exceeds 100000 UTF-8 bytes` on failure.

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

## Local session housekeeping

Settings → Data retention configures fleet defaults for Codex, Claude, Grok and Kimi; the host detail page supports a complete override per engine. Enabled by default: 30 days retention, 5 GiB session files per engine/local user, and at least 7 days inactivity for budget-pressure deletion. cxx runs this through its existing daily-coalesced maintenance coordinator. Active, pinned and resumable fleet sessions remain protected; budget excess is reported honestly.

Use `cxx housekeeping status`, `cxx housekeeping run --dry-run`, or `cxx housekeeping run`, with `--engine codex|claude|grok|kimi` and optional `--json`. `cdx`, `clx`, `cgx`, `ckx` select their respective engine. `cxx housekeeping pin UUID --engine ENGINE` protects an important local session; `unpin` removes only the cxx pin, never a native pin. Deletion is permanent. A retained recovery journal fences native launches until `cxx housekeeping run --engine ENGINE` completes the interrupted operation. Claude is cleaned beside running sessions, fences nothing, and spares only the sessions they have open; the other engines wait until none of their processes runs.

## Planned host reboot

Read the code-managed `reboot-safe` Skill before preparing a reboot. It covers
authorization, one-use resume, competing recovery and ownership reconciliation.

cxx can checkpoint and reboot a Linux host, then resume the exact native Codex,
Claude or Grok session once. One root-owned cron entry and a durable consumed
journal prevent reboot loops. Accepted Peer, Wake and Portal instructions retain
their identities through the handoff. Agents receive the usage contract through
managed guidance; Active Clients links both launches. From cxx 0.9.64, when tmux
is available to the original user, the same native session resumes in a detached
interactive pane with one initial checkpoint. Local reboot status supplies the
request-specific tmux attach command; without tmux the headless path remains.
Explicit work receipts remain required, and tmux startup failure never retries the
native launch. See [reboot/resume](reboot-resume.md).
System Spawn is optional new-host provisioning through server MCP, restricted to active VIP source hosts. Agents receive setup material and install it over SSH; optional Linux/systemd daemons may be permanent or timed. Configure under Settings → Agents; see [the API contract](interface-api.md#system-spawn-new-system-provisioning).

Agent chat supports explicit Needs you severity, reply buttons/text, and files/media in both directions; see [Agent chat](agent-chat.md). The isolated local media worker is part of the Compose stack.

Native chat activity: cxx 0.9.60 observes Codex/Grok native status and bounded Claude hook evidence. API migration 0060 persists the latest fenced observation; WebUI and Android 0.4.16 display Working, Idle, Waiting for you or Unknown independently of connection readiness. Unknown includes expired/unsupported evidence; see `interface-api.md` and the engine interfaces. Claude terminal approval requests stay visible across root and background threads. After two minutes the receiver also posts one attention event for the portal and companion.

## Orchestrator Feedback

With Skills enabled, managed Skills guidance automatically invokes the shared stored
`fleet-reflect` Skill once before each final work response or managed work-result
delivery, including failed or blocked work. Progress messages, acknowledgements and
result retries do not repeat the review. Codex and MCP-enabled Claude load it through MCP;
Claude without usable MCP and Grok use their native synced Skill files. The Skill reviews observed orchestrator/tool
experience, searches reports across statuses, appends materially new evidence or
submits an actionable bug, feature or usability report. No finding means no report
or extra final-response paragraph. Disabled/unavailable feedback leaves useful
findings pending without bypassing the setting or delaying the original result;
reflection does not authorize fixes or deployments. The manifest is published via
`skill_store` (review copy: `docs/skills/fleet-reflect.SKILL.md`); the automatic trigger
requires the API change and the host's next instructions sync. This is agent guidance,
not a runtime completion hook or a background schedule.

The independent central inbox provides `feedback_submit`, `feedback_list`, `feedback_get`, `feedback_claim` and `feedback_update` across Codex, Claude, Grok and Kimi. The fleet switch `feedback_enabled` defaults off, hides tools during discovery and blocks calls while disabled. Enable it under Feedback in the WebUI (`/admin/feedback/state`); managed AGENTS.md/CLAUDE.md/Grok AGENTS.md dynamically gain the workflow on the next sync only when usable managed MCP configuration exists. Disabling removes that section on sync without changing canonical authored rules or deleting reports.

Claims are exclusive, token-fenced and renewable for 30 minutes. Updates check the item version and append history. Resolved requires a fix reference and verification evidence; deployment is recorded separately. Host/engine attribution is authenticated; optional agent UUIDs are descriptive. Admin routes use `feedback.read`/`feedback.manage`. Administrators can permanently delete closed reports (one at a time from the WebUI detail panel, or in bulk by status and age via `POST /admin/feedback/purge`); deletes take the report's history and duplicates with it and are audited in `admin_events` — there is no agent/MCP delete. No agent is started and no merge or deployment is implied. See [MCP workflow](MCP.md#orchestrator-feedback-workflow) for request/response contracts.


## Shared CoCo communicator (cxx 0.9.72)

Config-backed commands bind the verified selected config before creating control
clients. cxx 0.9.78 closes a Codex/Claude gap after expiry recovery or custom
`--config` selection, including `status` and auth helpers; all three engines use
the communicator after that boundary when the signed capability is enabled.

The optional signed `orchestrator.communicator_protocol: 1` capability routes managed
CoCo traffic through a per-user Unix socket and one multiplexed server WebSocket.
Provider traffic, session identities and account/refresh ownership retain their existing
contracts. See [communicator protocol, lifecycle and rollout](communicator.md).

From cxx 0.9.77, removing or disabling the original engine config does not strand
other engines: reconnect and owner replacement select another verified config for
the same host and server, preserving fail-closed behavior and signed rollback.

From cxx 0.9.74, managed MCP errors preserve the original request ID and bounded
`code`, `http_status` and `outcome_unknown` data. Unknown or invalid replies require
result verification before retrying with the original work identifiers. The stdio
adapter never replays a call. From cxx 0.9.91 the data also carries `retryable`, true
only for a local `503 communicator_unavailable` (the request provably never reached the
orchestrator, e.g. while the control connection redials), so the caller may simply retry.
From cxx 0.9.220 that error also names the cause and, when the owner reports it, since
when (`cause`, `handshake_http_status`, `disconnected_since`, `last_attempt_at`,
`failed_attempts`), for example a handshake refused with HTTP 502 during a server deploy.

Oversized replies preserve the same unknown-outcome contract. Only known reads
may repeat over HTTPS; bootstrap must explicitly exclude auth, candidates and
session admission. Completed writes return `409 communicator_outcome_unknown`
even to older communicator clients, so ordinary transient-error retries cannot
repeat them.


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
See [Communicator ownership and rollout](communicator.md#central-sync-ownership-cxx-0973).

cxx 0.9.74 applies communicator route and host isolation to HTTPS transfers and
signed fallback too, including large MCP uploads. Reconnect updates transfer
credentials and TLS policy from the verified signed configuration without
restarting native clients.

## Live Topology workspace

Host chats appear separately for host rooms with more than one member. They address the complete host room across projects and working directories, even when graph filters hide some agents or clouds are set to None. Hosts with one member have no group-chat shortcut; host membership does not create a cloud.

Group clouds require at least two visible agents in the same project and exact working directory on the same machine. Sharing only a host or project is insufficient; distinct worktrees remain separate. The selector offers None or Same project + directory. Project chats retain their full membership. Contours avoid unrelated nodes, measured labels and independent groups. Obstructed or oversized groups retain chat/list access even when no safe complete outline fits. A server-root agent has unknown communicator parentage, including retained offline records; it is not counted as a proven direct connection.

Live Topology combines the live connection graph with a compact inspector, shared Clients chat panel and remote-session start form. Selection never retargets an open conversation; drafts stay with their session. Start on a communicator prefills its host, while the global button offers host selection. Runtime, host, engine and presence filters and the list/radial preference persist locally; conversation content does not. Branches can be collapsed, selections centered and the canvas expanded to fullscreen.

Solid server links mean reported Persistent mode, dashed links On demand, and dotted links Unknown. Health uses color independently. Stale reports are labeled as last reported; daemon attachment does not prove persistence. Native stop uses the wrapper's bound process identity and a TERM/KILL sequence; disconnect, communicator stop and ending a server record remain distinct operations.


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

From cxx 0.9.160, Codex and Grok reuse successful version probes for unchanged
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
From cxx 0.9.160, the session connection remains attached until the terminal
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
agent graph, migration 0078 and rollout/rollback contract. cxx 0.9.103 introduces
`agent_context_get/update`, `agent_room_list/read/send` (since 2026-11-20 `agent_room_send` is a compatibility alias of `agent_chat_send` and `agent_room_read` returns membership and claim events only), and
`resource_claim_acquire/status/release` on the session-bound cxx-agent MCP server.
The feature starts disabled and never grants permission for the reserved action.
Its fleet-wide switch lives in **Settings → Agent coordination**, covering both
automatic rooms and new resource claims. The graph shows state and links there.
Migration 0089 aligns coordination session references with upgraded installations;
an unavailable optional rooms snapshot no longer discards a confirmed named launch.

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

Peer backlog reception from cxx 0.9.110 uses negotiated full-content batches for stale
non-work mail, including Advisor answers and coordination questions, to reduce repeated
continuation turns. All originals remain addressable; work/results keep individual
delivery. At an ordinary drain boundary, peers also negotiating delivery timing include
untouched immediate information once it is 60 seconds old; fresh and active immediate
delivery stays individual. Original content and timing remain intact. An inline entry
carries an advisory `newer_queued` count and highest sequence when newer individually
delivered messages already wait in its conversation. See
`docs/interface-api.md` (Peer backlog presentations) for limits and rollback.

Native acceptance: `python3 wrappers/scripts/receiver-canary.py --engine codex --cxx /absolute/path/to/cxx --native-cli /absolute/path/to/native/codex --peer-batch` verifies 31 originals, one continuation, a paginated actionable question, one presentation completion, and a quiet interval. It uses an isolated native home with access-only credentials and a temporary broker.

Account quota monitoring: Engines owns per-engine defaults; Accounts owns overrides and explicit PayG/unlimited. The cxx-agent `quota_get` tool reports bound short/long windows and observation age. Warnings request checkpoints, while confirmed quota interruptions can use bounded exact-session reset recovery. See [quota contract](interface-api.md#account-quota-warnings-and-reset-recovery-cxx-09112).


## User feedback routing

Reports now supports Source Developer and User feedback modes. User reports stay local while a durable server worker compares baked build/affected wrapper versions with GitHub main, searches existing/fixed reports and runs supported read-only API retests. Old reports are retried after actual updates; demonstrated fixes are discarded locally. Public issues and useful comments require explicit automatic-publication opt-in and a backend-only encrypted GitHub PAT. Incomplete checks and uncertain sends remain visible locally. Developer-side GitHub triage stays external. See [MCP workflow](MCP.md#user-feedback-and-github-checks).

Git Director can send session-bound `GIT-DIRECTOR/1` poll hints to current
merge waiters and affected owners when merge coordination or operator decisions
change. Routine scope/module bookkeeping remains available through audit and
polling without waking ordinary sessions. Startup content/auth notice baselines use the atomic published
generation without competing for the publisher lock; later updates remain pending.
Messaging is optional; polling and local verification remain necessary. Reported
merge completion is explicitly unverified and separate from lease release, push
and deployment. See `docs/interface-api.md` for the event and delivery contract.

### Feedback and SQL telemetry cleanup (2026-10-24)

Activity now shows meaningful changes; generic MCP history and ineffective log-retention controls are retired. Secret reads retain fail-closed audits, protocol events retain their state/cursor roles, and recovering telemetry removed by migration 0092 requires existing external recovery data. Remote Git provenance, unmanaged-target claims, structured MCP conflicts and bounded interactive suspend recovery are documented in the interface and coordination contracts.

For a self-hosted control-plane rollout run `python3 scripts/deploy-detached.py -- --no-backup --no-cleanup --service api`. The systemd unit survives SSH/native/API interruption; inspect the printed result.json and deploy.log paths. An accepted launcher is not deployment success. The result distinguishes the initial and final checkout revisions and includes the deploy exit code; HOME/PATH are retained explicitly. Rolling back past the removed MCP schema needs the old commit plus a Bareos database restore; an old image alone cannot audit secret reads and therefore fails closed.

MCP transport health uses the JSON-RPC `ping` method. Empty batches, malformed IDs and non-object parameter envelopes are rejected before dispatch; see [MCP methods](MCP.md#json-rpc-methods).


Communication hardening (2026-10-25, cxx 0.9.133): direct/group/conference
reads retain current disclosure authority; room history follows immutable group
identity. Complete-message pages use a byte budget and continuation cursors.
Unconfirmed receiver acceptance retains its original claim across reconnect and
never authorizes native replay. See `interface-api.md` and `communicator.md`.


Feedback cleanup (2026-10-25): local claim resources can omit the current host;
explicit remote targets remain distinct. Native-child shared identity and
connection-proof recovery are documented in `agent-coordination.md`. Invalid
legacy retention clock stamps cannot mask a valid successor, and provider
verification retry waits are anchored after rescan without a millisecond loop.

Android 0.5.10 shares chat read watermarks per administrator through opt-in agents
snapshots (`sync_reads:true`, returned `read_cursor`), live invalidation and silent
protocol-gated read pushes. Older servers retain local behavior; deployment requires
migration 0108 and the new APK on each device. Room read advances invalidate other
views. Markers only advance and contain no transcript content.


Invalid saved native settings remain available for correction on Engines. The
configuration read returns their historical revision/body/hash and exact authored
JSON with `validation_error`; the page exposes the problem before its native-options
disclosure. Preview, save, host rendering and concurrent-save checks remain strict.

## External task supervision (cxx 0.9.139)

See [Fleet task supervisor](agent-supervisor.md) for the disabled-by-default fleet
switch, `agent_work_state`, durable dependencies and bounded same-session recovery.
Applies equally to Codex, Claude, Grok and Kimi; native resume stays engine-specific.

The project file editor identifies the rejected field when the admin service returns a field-specific validation error. Failed submissions retain the editable draft and keep the correction visible beside the save action.

Local durable project artifacts can be uploaded with `cxx project file put SLUG FILE`
(or `cdx`/`clx`/`cgx`) without passing the bytes through model context. The wrapper
uses existing project-file authorization and limits and verifies the server's
size/SHA-256 receipt; `cxx project file get SLUG NAME --output FILE` downloads one
the same way (SHA-256 verified before an atomic write, `--overwrite` required to replace);
see [the CLI contract](interface-cdx.md#local-durable-project-files-and-bootstrap-reconciliation).
Fleet credentials can likewise be saved from a key file or a pipe with
`cxx secret store SLUG --file PATH` or `--stdin` (cxx 0.9.210, all four engine
aliases): the wrapper calls MCP `secret_store` and prints only slug, status and byte
count; see [the secret store contract](interface-cdx.md#local-secret-store-from-a-file-or-stdin-cxx-09210).
The reverse direction is `cxx secret exec --env NAME=SLUG -- COMMAND` (cxx 0.9.220, all
four engine aliases): the wrapper reads each slug through MCP `secret_get` and
replaces itself with `COMMAND`, which finds the values in its environment and
nowhere else; see [the secret exec contract](interface-cdx.md#local-command-with-fleet-secrets-in-its-environment-cxx-09219).
Communicator diagnostics distinguish transport leases from authenticated observed
managed sessions; see [communicator status](communicator.md).

## Claude Opus 4.8 fast mode

Opus 4.8 remains selectable, but its deprecated fast-mode combination is no
longer accepted in new fleet settings. Set `native_settings.fastMode` to `false`
or select Opus 5.5 for fast mode. Migration 0122 disables the mode only for
stored effective known Opus 4.8 references (including authored model environment
variables and pinned aliases); host rendering also explicitly disables it
for effective Opus 4.8 overrides. Other/custom models and historical snapshots
are preserved. Native CLI flags and process environment overrides remain outside
the managed settings guarantee. See [the Claude contract](interface-clx.md#additional-native-user-settings).


### Optional short quota emulation

Under **Providers → Usage limits**, each engine can emulate a fixed 5h/8h budget
from its accounts' weekly provider usage when no native short window exists.
Choose pause advice, continue advice or a hard stop for new work; server resume
after reset has its own switch. Both switches start off. Accounts and Overview
label synthetic readings explicitly. Held work appears in Messages → Delivery log
with Retry held work for manual continuation. See the
[API contract](interface-api.md#emulated-short-quotas-cxx-09150).

### Workflow preparation and execution handoff

Pending runs prioritize a bounded preparation workspace with wrapping answers,
shared selectors, explicit save state and a review/confirmation step. Web approval
queues a start message to the assigned coordinator in the same transaction and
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

### Slop audit remediation (2026-11-08)

Editors preserve meaningful drafts across delayed saves, canceled AI suggestions and background setup failures. Unknown module/settings reads remain unavailable until refreshed; failures remain next to their action. Hook timeout edits preserve untouched command settings. URL filters flush before detail navigation, and the design test inventory contains every route. Wrapper-owned help is read-only; installer preflight rejects unsupported platforms and arguments, while readiness and Slop grep distinguish invalid input from successful inspection. See the engine interface documents for cxx 0.9.172 CLI contracts.

OAuth chat-app connectors are separately controlled and default off. See [connector setup and permissions](connectors.md).
## Claude settings save conflicts (2026-11-10)

cxx 0.9.173 reads user settings after waiting for global MCP work, so native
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
surface with its own model catalog and central auth owner. Text/system prompts
are limited to 100000 UTF-8 bytes before credentials are read. Its runner
invocations remove native tools with `--agent-file` / `tools: []`, since deny
permission rules do not block Bash in print mode. Sampling, caps, tools, images
and streaming are rejected; usage and stop reasons remain unknown. See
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

From cxx 0.9.175, the generated host bootstrap, shared wrapper install/prefetch,
Codex (including its companion), Claude, Grok, RTK and Node/npm prerequisite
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
merely because an existing older CLI still runs. No new public API or schema is
introduced.

### Installer and maintenance diagnostics (cxx 0.9.175)

Bootstrap reports **engine maintenance** (CLI updates plus configuration sync) separately from each CLI's **available** version. A working installed binary does not prove that configuration or authentication sync succeeded. Failed maintenance stays `INCOMPLETE`; retry hints name only the scheduling or maintenance step that failed. Diagnostic lines retain complete names, paths and repair commands, including in minimal output; unusually verbose subprocess logs show the first and last 40 lines with an explicit omission count.

A host-name mismatch reports both identities and asks you to check `hostname` and `hostname -f`. Correct the machine name if the registered identity is right, otherwise install the configuration registered for that machine, then retry `cxx cron run`. The identity guard and its explicit advanced overrides are unchanged; disabling verification is not the normal repair.

## Linux engine libc selection

From cxx 0.9.177, Codex, Claude and Grok prefer official glibc artifacts on Linux
when a usable GNU loader is present, even if a musl loader also exists. A matching
engine version alone does not suppress reconciliation. Explicit binary overrides,
fleet suspension and disabled binary updates remain authoritative. Kimi retains
its existing provider-manifest installation; this change targets the three named
engines. macOS selection is unchanged.

A GNU loader is usable when `ld-linux-* --version` names glibc. From cxx 0.9.237,
a loader older than glibc 2.18, which has no `--version` (CentOS 7, XCP-ng 8.3
dom0 with glibc 2.17), is recognised by executing the `libc.so.6` beside the
loader's real file, which prints the GNU C Library banner. Before, such a host
was treated as having no glibc and fell back to musl alone; Claude's musl build
needs `/lib/ld-musl-x86_64.so.1`, which these hosts lack, so Claude did not
install at all.

- Codex selects the release's `*-linux-gnu` CLI and matching code-mode host when
  published, otherwise its musl pair. No source builds or version changes are used
  to obtain glibc. Releases with only musl assets legitimately retain musl.
- Claude pins the selected `@anthropic-ai/claude-code-linux-<arch>[-musl]` package
  in its private npm prefix. The npm-less path uses that same native package and
  verifies its SHA-512 integrity. Merely finding a musl loader no longer overrides
  a usable glibc installation.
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
from cxx 0.9.240 a Claude musl attempt on a host without `/lib/ld-musl-*.so.1`
fails before any download and names `/lib/ld-musl-<arch>.so.1` and the fix
(install musl, then `cxx update`). Codex's musl build is static-pie and needs no
loader, so it has no such check; Grok's musl package is not yet verified either
way and keeps its existing probe.


## Native speech input policy

`GET /admin/speech-input` reads the global default and all four engine overrides.
`POST /admin/speech-input/:target` accepts `{ "enabled": true|false }` for `global`; engine targets also accept `null` to inherit. Global defaults to on. Engine overrides win. Settings require settings.read/settings.manage. Changes apply after sync to new launches and never begin recording.

Claude 2.1.92+ projects `voice.enabled` while preserving other voice settings; it requires a Claude.ai account and a local microphone. Grok 1.0.75+ projects `ui.voice_keybind_enabled`; disabling the shortcut does not disable `/voice`. Codex supports `/voice` conversations but has no verified central toggle in 0.167.2; removed flags are not written. Kimi has no verified native speech support. Unsupported control is reported separately from requested policy.


### Complete Codex Voice installation

cxx 0.9.181 installs the official full Codex release package instead of dropping
its resources during standalone-binary extraction. New launches use
`<private-prefix>/bin/codex`; Voice, code-mode and exec-server companions,
GStreamer plugins and licenses remain in their upstream layout. Existing
binary-only installs and damaged package files are repaired at the same version
without changing running sessions. Packages and Voice inventory hashes, target,
version and helper build identity are verified before publication. Old releases
without packages retain standalone installation. Linux Voice requires glibc for
the audio helper, including packages whose main CLI uses musl. See
[package and Voice contract](interface-cdx.md#complete-codex-packages-and-voice-cxx-09181).


Managed session tools expose explicit reconciliation: `agent_session_name` accepts
`replace: true` for a new fleet task title while preserving native naming by
default; accepted-work results accept the original optional `claim_id` when
local receipt state is absent, with server ownership and lease checks intact.
Receiver `ready` describes transport. Its `immediate_admission` and
`immediate_next_action` disclose the one-slot busy-spell limit and the
`agent_wait(conversation_id)` catch-up path without completing accepted work.
See [delivery timing](agent-messaging-timing.md) for engine limitations.

RescueBake uses media-scoped identities and individual host approval windows for native disaster-recovery sessions. See [Rescue media](interface-api.md#rescue-media).
