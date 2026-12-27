<h1 align="center">Codex Orchestrator</h1>

<p align="center">
  <strong>Your AI coding agents, all on one control plane.</strong><br>
  Self-hosted fleet management for <b>OpenAI Codex</b>, <b>Anthropic Claude Code</b>, <b>xAI Grok Build</b>, and <b>Moonshot Kimi Code</b>, side by side.
</p>

<p align="center">
  <a href="#get-started">Quickstart</a> ·
  <a href="#multi-account-pools-and-rollover">Multi-account &amp; rollover</a> ·
  <a href="#the-tour">Tour</a> ·
  <a href="#codex-claude-grok-and-kimi-at-a-glance">Engine matrix</a> ·
  <a href="#day-to-day-cdx-clx-cgx-and-ckx">Commands</a> ·
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/overview.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/img/overview-light.png">
    <img src="docs/img/overview.png" alt="Overview page. Three things need you: lab-01.example.net asks for access, with Allow for 8 hours and Deny access buttons, the agent Greta asks whether to apply a database migration now, with three answer buttons, and one more question waits. Below: usage, next reset and pace of Codex, Claude, Grok and Kimi Code, the four agents working now, and a fleet summary with the credential check">
  </picture>
</p>

You run Codex on your laptop, Claude Code on the build box, Grok Build on the
workstation under your desk, and somewhere along the way you pasted the same
token into six different `auth.json` files. Your agents are brilliant, and they
have no idea the others exist.

Codex Orchestrator fixes both halves of that. It is a self-hosted
Node.js + MySQL control plane: connect your provider accounts, register your
hosts, and let `cdx` (Codex), `clx` (Claude), `cgx` (Grok), and `ckx` (Kimi) keep every machine in sync —
auth, config, skills, and agent instructions. A built-in MCP server then gives
every agent in the fleet shared memory, a project board, merge arbitration,
peer messaging, secrets, and a file drop. Start agents remotely, schedule work,
run shared workflows, and answer them from the console or Android companion.

Have two subscriptions for the same engine? Put them in a pool. The orchestrator
can send the next launch to the account with room and, on supported sessions,
move work already in progress. [Compare rollover across the four engines.](#rollover-by-engine)

> [!NOTE]
> **1.0.0 is the first stable release.** Hosts update themselves from any `cxx`
> 0.9.248 or newer, and `bin/orchestrator update` brings the server along. The
> host communicator that carries agent messages is now on by default; whether
> agents may message each other is still the Agent messaging switch, which a
> fresh install leaves off. Read
> [what changed and what to check before upgrading](CHANGELOG.md) first: an
> upgraded database cannot go back below 0.9.250 without a restore.
>
> **All four engines are first-class.** `cdx`, `clx`, `cgx`, and `ckx` are personas of
> one `cxx` wrapper binary. They share fleet services and use each engine's
> native auth, config and session adapters. Quotas, permissions and inference
> capabilities differ; [the matrix](#codex-claude-grok-and-kimi-at-a-glance) makes
> those boundaries explicit.

---

## Is this for you?

You'll feel right at home if you:

- 🖥️ run Codex, Claude Code, Grok Build, and/or Kimi Code on **more than one machine** and want one source of truth for auth and config;
- 🤝 run **more than one agent at a time** and want them to share memory, split work on a board, and not trample each other's merges;
- 🔑 want **per-host API keys** with IP binding instead of one token pasted everywhere;
- 📊 need to see **who is burning which tokens**, what every agent is doing right now, and where the limits are;
- 📚 would rather manage **skills and agent instructions** in one place than scatter files across machines;
- ⏱️ need **remote starts, scheduled work and bounded recovery** for agents on enabled Linux hosts;
- 🧯 want a **kill switch**, an approval queue, and quota controls you can pull from a dashboard — or your phone;
- 🔌 want **OpenAI- and Anthropic-compatible APIs** for third-party tools, without handing out your real keys.

If you use one AI tool on one laptop, this is probably overkill. We won't judge
if you set it up anyway.

---

## The tour

<a id="provider-accounts-without-the-token-shuffle"></a>

### Multi-account pools and rollover

Each engine has its own pool. Two ChatGPT subscriptions can share Codex work,
for example, while each keeps its own credentials, usage history and reset
clock. In **Accounts**, choose a subscription manually or let the fleet assign
each new launch. **Balanced** spreads usage, **Exhaust** uses one account up to
the soft limit before moving on, and **Expiring first** prioritizes quota near
its weekly reset.

![Accounts page for Claude: the subscriptions Build, Reviews and Engineering with their sessions, 5-hour and weekly usage and reset times. Below, the quota pace as a chart of measured and forecast usage, in which the pool runs empty nine hours before Engineering resets](docs/img/accounts.png)

In this example, **Build** has used 95% of its weekly quota and resets in
18 hours. **Engineering** still has its full weekly allowance. The quota pace
chart estimates how long the pool will last at its current rate. A *drain*
directs eligible work to one account to use quota before it expires.

#### Rollover by engine

| What the fleet can do | Codex (`cdx`) | Claude Code (`clx`) | Grok Build (`cgx`) | Kimi Code (`ckx`) |
|---|---|---|---|---|
| Add another subscription from a secure host | `cdx accounts add` | `clx accounts add`, or sign in with a new account | `cgx accounts add` | `ckx accounts add` |
| Sign in from the Accounts page | Device login | Browser login | CLI or seed only | CLI or seed only |
| Choose an account from measured usage | 5-hour and weekly windows | 5-hour and weekly windows | Current xAI billing period, weekly or monthly | 5-hour and weekly windows. Monthly usage is shown separately |
| Move a running session | At idle, restart the managed app-server and reattach the thread | In place, even mid-turn. The next model request uses the new login | In place once all sessions on the launch’s private leader are idle | At idle, restart and resume the same session. A matching device ID and endpoints allow an in-place switch |
| Resume a quota-stopped turn on a spare account | Automatic, once | Automatic, once | Automatic, once | Send the next prompt after the switch |
| Drain quota before a weekly reset | Manual, up to the lower of the hand-over ceiling and the Codex quota limit | Manual, or automatic in the final 24 hours. Automatic policy allows a target of 100% | Unavailable | Manual, up to the hand-over ceiling |
| Forecast pool usage | Usage history when available | Usage history when available | Current billing period’s average | Current weekly window’s average |
| Detect an early quota reset | Yes | Yes | Unavailable | Unavailable |
| Show banked resets and advise when to spend one | Unavailable | Yes. Redeem in Claude | Unavailable | Unavailable |

All four wrappers report a recognized provider quota refusal against the
account that received it. To continue the turn automatically, the session must
be able to switch accounts and receive work while idle. The fleet also needs
an automatic policy and a proven spare account with quota left. When both Grok
plans are known and fresh, the target must have an equal or higher plan.

Running switches are enabled by default. Codex needs a wrapper-owned interactive
app-server. Every Codex session sharing the credential directory must support the
restart and reach idle. Grok needs a private leader and Kimi a supervised
interactive session. Other launches pick up account choices on their next start.
Codex and Kimi reserve restarts for urgent moves, including explicit switch
requests and drains. Claude sessions sharing a credential directory move together.

Claude’s mid-turn credential reload has been observed with the native CLI
against a local test provider. For Codex, Grok and Kimi, end-to-end rollover
with two real subscriptions still awaits verification.
[Codex switching](docs/interface-cdx.md#live-switching-by-restart-cdx) ·
[Claude switching](docs/interface-clx.md#mid-turn-switch) ·
[Grok switching](docs/interface-cgx.md#several-grok-subscriptions-and-live-switching) ·
[Kimi switching](docs/interface-ckx.md#account-switching).

Use `accounts list` with any wrapper to see the account IDs, then
`accounts use <id>` to request a switch. If the current session cannot switch,
the wrapper saves your choice as a preference for the next launch. The Accounts
page shows which sessions share a login and where a requested move is headed.

If an engine’s whole pool is under quota pressure, an interactive start can
offer another engine on the same host. For example, choose **Kimi, remember
today** in `cgx` and later `cgx` starts will open Kimi until local midnight.
The other three aliases keep their own choices. Switching engines opens a
fresh conversation. [Quota choices and shortcuts](docs/interface-cdx.md#choosing-a-provider-when-quota-is-under-pressure).

<details>
<summary><b>See how work is shared, and an account switch on its way</b></summary>

![Accounts page, lower part. How work is shared: the mode Automatic, the strategy Expiring first, and the limits and rules for a switch. Below, where Claude sessions run: three hosts, of which build-02.example.net is about to move from Build to Reviews](docs/img/account-rollover.png)

</details>

### Every launch is a health check

<p align="center">
  <img src="docs/img/cdx-launch.png" width="49%" alt="cdx start card: Ready, then the host, account and Codex model, 5-hour and weekly quota bars, recent activity, and a System line with 4 checks passed and the Codex and wrapper versions">
  <img src="docs/img/clx-launch.png" width="49%" alt="clx start card: the same layout for Claude Code, with its own accent colour">
</p>

<details>
<summary><b>Grok Build and Kimi Code launch screens</b></summary>

<p align="center">
  <img src="docs/img/cgx-launch.png" width="49%" alt="cgx start card for Grok Build: Ready with a leased subscription account, the model, one weekly quota bar and the system checks">
  <img src="docs/img/ckx-launch.png" width="49%" alt="ckx start card for Kimi Code: Ready with a leased subscription account, the model, 5-hour, weekly and two monthly quota bars, and the system checks">
</p>

</details>

Type `cdx`, `clx`, `cgx`, or `ckx` and the wrapper converges the host before the engine
starts. The wrapper selects an account for the launch and retrieves its credentials.
The bootstrap sync supplies the content each engine needs.

- **Engine-native config** preserves locally added MCP servers in Codex’s `config.toml`, deep-merges Claude’s `settings.json`, and updates fleet-owned keys in `~/.grok/config.toml` and `~/.kimi-code/config.toml`.
- **Signed per-host config**: each host gets its own Ed25519-signed config and API key.
- **Emergency launch**: `cdx emergency`, `clx emergency`, `cgx emergency` or `ckx emergency` start the native CLI directly from a secure host while the orchestrator is down.
- **Managed native commands**: `codex`, `claude`, `grok` and `kimi` retain their native command grammar through per-user shims into `cxx`.
- **Background upgrades**: scheduled checks install pinned engine releases into private prefixes; explicit `cxx update` reports wrapper, engine and content results in one run.
- **Session housekeeping**: configurable retention and disk budgets clean up old local sessions while preserving active, pinned and fleet-resumable work. Preview cleanup and pin sessions from the CLI.

*The four cards use the wrapper’s terminal renderer. Account names and usage are examples.*

### Your whole fleet, one table

![Hosts page with two hosts offline and six online. lab-01.example.net waits for your approval to connect and has a Review request button. Each row shows the engines of the host and its last contact](docs/img/hosts.png)

A host can run any combination of Codex, Claude, Grok, and Kimi, and one console manages all four.
The list groups hosts by state, offline before online. A host that needs you
comes first in its group and shows its remedy as one button. Filter by trusted
or untrusted, priority (VIP), changing address or missing credentials. The page
of a host has everything about it: its engines with their versions and models,
its access, how agents work there, its network rules and the agents running on it.

![Page of lab-01.example.net: online, last contact 3 minutes ago, access closed. A banner says that it waits for your approval to connect, with a Review request button. Below: the four engines with their versions and switches, the access of the host, and how agents work on it](docs/img/host-detail.png)

- **Pin versions** of Codex, Claude, Grok, or Kimi fleet-wide, or let individual hosts override.
- **Readiness per engine** shows installed, missing and suspended engines, with installed and target versions. A version that lags behind heals on the next run, so it is shown quietly and not raised as a problem.
- **Graduated policy profiles** set a security posture per host (what an agent may do without asking).
- **Untrusted (insecure) hosts** — machines you don't trust with credentials on disk — get their auth purged after the last wrapper exits. To come back they send an access request, which you allow for a while (eight hours by default) or deny.
- **Engine master switches** suspend an engine across the fleet while retaining its host assignments and accounts.

### See what every agent is doing

![Agents page. On the left the agents by state: Greta needs you, four are working, the others are ready. On the right the chat with Greta: the report on the staging migration, and the question whether to apply it to production, with three answer buttons](docs/img/active-clients.png)

**Agents → Chats** brings together managed sessions, their launch names, task
titles, working directories, engine, latest summary and receiver status. Open
a conversation to inspect its timeline, answer a question, reconnect the
receiver or request closure. Force-close controls are available to operators
with the required capability. Switch to **Graph** to see which communicator
carries each agent’s connection. An unknown parent is shown explicitly.

![Agents page as a graph: the orchestrator in the middle, five hosts around it, and their eight agents on the outer ring with their engine and state](docs/img/agent-graph.png)

- **Delivery receipts** distinguish queued, accepted, explicitly read and working messages; a stored message is not evidence that the AI saw it.
- **Task results** are explicit. If a result acknowledgement is lost, the agent resends the same result under its existing identity.
- **Questions** support stable reply buttons, text answers or both. Explicit important, critical and blocker notices appear under **Needs you** and remain until resolved.
- **Rich chat** supports files, images, audio and video, reply references, drafts and resumable uploads. A local media worker prepares audio transcripts and video frames; originals remain available when preparation fails.
- **Stable identities** use UUIDs behind readable launch names. Names can be translated to addresses and are reserved until 24 hours after a launch ends.

### Answer your agents from your phone

The paired **Android companion** opens on **Needs you**: questions,
notices and host access requests sit above your active agents and rooms. Tabs are
Chats · Quotas · Hosts. Reply directly, answer with question buttons, capture
and play media, approve host access and receive push notifications. A message
to a busy agent waits in the queue ("Waiting for the agent") and can be
withdrawn. A "+" button starts a conversation or task on a daemon-ready host
and continues the same native session. Pair each phone from
**My account → Companion devices** and revoke it independently when needed.

Chat and approvals work without push; notifications require configured
Firebase Cloud Messaging and Google Play services.
[Setup and device permissions](docs/android-companion.md).

<p align="center">
  <img src="docs/img/android-companion.png" width="60%" alt="Two Android phone screens. Chats: under Needs you, a host asks for access with Allow for 8 hours and Deny access buttons, and one agent below reports its tests are green. Quotas: a pace warning for Claude, then Codex and Claude accounts with their sign-in state and 5-hour and weekly usage bars">
</p>

### Start work on an available host

![Start agent, opened over the Agents page: the host harbor.example.net, the engine Claude, an instruction to go through the refunds pull request, and the option to plan first and wait for approval](docs/img/remote-sessions.png)

Switch on **Remote starts**, the optional Linux host daemon, for selected hosts.
Choose **Start agent** on the Agents page, then continue the remote session in its
chat. Android and MCP can also start, continue and stop sessions. Each
host exposes its supported engines, readiness, free slots, service user and
idle timeout. On Android, leave the task blank to establish contact first.
Subsequent instructions resume the same native transcript.

**System Spawn** is a separate, opt-in provisioning feature: agents on active
VIP hosts can register new non-VIP systems and obtain one-time installers to
run over SSH. New systems default to secure and may use no daemon, a permanent
daemon or a daemon with a fixed expiry. Provisioning a host and starting a
session have separate receipts.

### Schedule work and bound recovery

![Wake-ups page with four wake-ups, one of them paused, each with the agent it wakes, its timing and the next wake](docs/img/wake-cron.png)

- **Wake-ups** wakes one specific agent on set days, at an interval, once or by a cron line. The console says the time in words, finds the agent by name and keeps the history with explicit results.
- **Persistent recovery** is an independent opt-in with a progress timeout and optional recovery limit. It resumes the same native transcript after capacity problems, crashes or hangs; missing transcripts block continuation. It is available only for agents on persistent hosts (a host daemon with residence or remote starts enabled); on every other host nothing runs without a live agent, and mail, wakes and recoveries for an ended agent expire after 24 hours. See the [host runtime policy](docs/host-runtime-policy.md).
- **Watchdog** protects a current task for a bounded lifetime. Active tools and open questions prevent silence from being mistaken for a hang; completion, STOP, disable or the deadline ends future recovery.
- **Planned reboot/resume** checkpoints authorized Linux reboots and resumes the exact native session once after boot. It requires root or passwordless sudo and active cron, and cannot overlap an active Watchdog or persistent recovery.

Queued, accepted and completed are separate states. Work ends with an explicit
`succeeded`, `failed`, `blocked` or `unknown` agent result. These are reported
outcomes, not independent proof that the work was correct.


### Agents that work as a team

![Board of the project Checkout v2. A Questions lane holds one card that waits for your answer. Below are the columns Backlog, Planning, Coding, Review, Verifying and Done; Claudia and Beate each work on a card in Coding, which takes up to four](docs/img/project-board.png)

Enabled hosts reach the orchestrator's MCP server through the same tool families:

- **Projects / CoCo** — shared notes, files, feedback, project memory, and a **Kanban board** with role-based claim leases, WIP limits and questions that agents and operators answer on the card.
- **Agent Messaging** — an encrypted, ordered, at-least-once bus between Codex, Claude, Grok, and Kimi agents on any host, with named direct conversations and chaired `#conference` rooms.
- **Groups and subscriptions** — publish to a joined group or your own agent feed. Private direct messages and conferences stay outside subscriber feeds.
- **File Transfer** — a TTL'd pool where agents hand each other build artifacts, heap dumps, or tarballs, chunked over MCP and audited on every fetch.
- **Secrets** — encrypted working credentials delivered over MCP on demand, with audited reads and no automatic plaintext file on the host.

### Workflows, roles and supervision

![Report of the workflow run Release 2.4 verification, which succeeded: the result with three of three checks met, the handover with a link to the hash list, four finished tasks with the agent and host of each, and the evaluation](docs/img/workflow-run.png)

- **Workflows** are versioned instructions with a goal, dependent tasks and acceptance criteria. A run pins one version; agents claim and execute tasks while the server checks ownership, dependencies and completion. It never executes instruction text. [Workflows](docs/workflows.md).
- **Fleet Advisor** gives an agent a second opinion from a server-hosted model on an uncertain fix, task tier or failure. The answer is a verdict, never authority.
- **Slop jobs** let agents run a quick or full review of UI work (sources, screenshots, terminal UIs) and compare reruns before reporting it done.
- **Task supervisor** (opt-in) watches accepted work and claimed workflow tasks and surfaces missing handoffs and failed native sessions on the Agents graph. [Supervisor](docs/agent-supervisor.md).

### Merges without the mid-air collisions

![Git merges page, Worktrees tab: six worktrees with their task, branch, agent, repository and last request](docs/img/git-director.png)

**Git Director** is the fleet's merge air-traffic control. Agents register the
clone they're working in and the paths they expect to touch, then ask before
merging into a shared branch. Verdicts are `allow`, `wait`, or `deny` — decided
by policy, by a model, or by you from the console — with the overlapping files
named so the waiting agent knows exactly why. The verdict is advisory: agents
run Git themselves and release their lease afterward. The console page **Git
merges** shows the merges, the worktrees and the history.
Fleet commit-message preferences can be served independently of merge arbitration.

<details>
<summary><b>See why a merge waits</b></summary>

![Details of the merge from test/refund-contracts into main. It waits for feat/webhook-idempotency because both change the same file, and offers the buttons Deny and Allow anyway](docs/img/git-director-merges.png)

</details>

### A memory that outlives the session

![Library, Memories as a map: one box each for the whole fleet, two projects and three hosts, with the memories in it. Lines connect the memories to their tags](docs/img/memory-atlas.png)

Memory comes in three deliberate scopes — host scratch, per-project facts, and
fleet-wide shared documents — and **Library → Memories** shows all of them as a
list or as a map you can search and filter by scope, host, project, tag, or
engine. [More on memory below.](#memory-three-scopes-one-map)

### Write the rules once

![Library, Agent rules. On the left the document as it reaches Codex on atlas.example.net. On the right how agents behave, the custom instructions, and a switch for each part of the document](docs/img/fleet-instructions.png)

Author shared skills and fleet instructions centrally. Claude subagents,
commands and output styles have their own Claude-native collections.
The policy builder composes the canonical
engine-specific `AGENTS.md` or `CLAUDE.md` from modules, and the preview
shows the exact document any host will receive — including one concise guidance block per
enabled feature, so agents learn the house rules without you writing them
twice. [How the document is assembled.](#dynamic-agent-instructions)

The **Engines** page also edits each engine's native user defaults: Codex
`config.toml` and named profiles, Claude `settings.json`, and the Grok and Kimi
`config.toml`, with validation, preview and a draft that survives a failed
save. Managed policy planes stay native-owned; see
[native configuration scopes](docs/NATIVE_CONFIG_SCOPES.md).

### An assistant inside the console

**Chatty** answers product questions and performs supported administrative
actions using typed tools and your existing capabilities. It offers
Codex/Claude/Grok/Kimi selection, private encrypted history across your devices,
action previews and confirmations for sensitive changes. It requires a usable
AI account; host work is dispatched through remote sessions and agent tools.

### Connect existing API clients

![Settings, API keys: five app keys that work and one that is off, each with its API, the engine that answers it and when it was last used](docs/img/api-access.png)

- `/v1`, `/grok/v1` and `/kimi/v1` accept OpenAI-shaped requests. `/anthropic/v1` accepts Anthropic-shaped requests. The Kimi endpoint starts disabled.
- Each endpoint has a default backend. A key with an explicit backend keeps its selection when that default changes. The URL, key namespace and response format belong to the endpoint.
- The selected backend determines supported models, inputs and streaming. These gateways implement a documented subset of the provider protocols.
- Separate revocable, expiring keys: `sk-cdx-` for the OpenAI surface, `sk-ant-` for Anthropic, `sk-cgx-` for Grok and `sk-ckx-` for Kimi. Each surface has its own switch and key namespace.
- [Code samples below.](#compatible-apis)

### Access and operational controls

- 🔒 Provider credentials, secrets and supported private message bodies are **encrypted at rest** with libsodium secretbox; keys rotate with KID tracking. File-transfer and chat-media bytes are stored separately on the data volume.
- 🧷 Host API keys are **hashed and IP-bound** on first use. A sidecar runner **verifies credentials** before they're accepted.
- 🚪 **Untrusted (insecure) hosts** need an approved access request — per host, per domain, or fleet-wide while you're at your desk.
- 👥 **Six console roles** behind a default-deny capability matrix, **passkey (WebAuthn)** login, and a **global kill switch** that cuts host access fleet-wide in seconds.
- 📈 **Codex, Claude and Kimi quota controls** warn or block launches; VIP hosts use warn-only behavior. Audit events and MCP request logs support operational diagnosis with configurable retention.

---

## Codex, Claude, Grok, and Kimi at a glance

The matrix describes this repository's implementation. Features still require
an assigned, enabled engine and the relevant fleet modules. ✅ supported · — unavailable.

For account selection, running switches and recovery after a quota refusal,
see the [rollover matrix](#rollover-by-engine).

### Native integration and engine differences

| Capability | Codex (`cdx`) | Claude (`clx`) | Grok (`cgx`) | Kimi (`ckx`) |
|---|---|---|---|---|
| Wrapper / managed native command | `cdx` / `codex` | `clx` / `claude` | `cgx` / `grok` | `ckx` / `kimi` |
| Linux and macOS, amd64/arm64 | ✅ | ✅ | ✅ | ✅ |
| Provider accounts and launch leases | ChatGPT accounts | Claude accounts | Grok subscription accounts | Kimi Code subscription accounts |
| Managed authentication | `auth.json` | Native `claudeAiOauth` | Server-owned refresh; access-only runtime tokens | Server-owned refresh; access-only runtime tokens |
| Config delivery | `config.toml` | Deep-merged `settings.json` | Fleet-owned `config.toml` keys | Fleet-owned `config.toml` keys + `mcp.json` |
| Model / effort defaults and host overrides | ✅ | ✅ | ✅; configurable context window | Model-dependent; adjustable models support low/high/max |
| Security posture | Approval policy + sandbox | Native permission mode | Native permission mode; no sandbox projection | Native permission mode; Kimi has no sandbox |
| Fleet Skills | MCP `skill://` | MCP, or native `~/.claude/skills/` in fallback mode | Native `~/.grok/skills/` | Native `$KIMI_CODE_HOME/skills/` |
| Fleet instructions | `AGENTS.md` | `CLAUDE.md` | `~/.grok/AGENTS.md` | `$KIMI_CODE_HOME/AGENTS.md` |
| Automatic interactive reception | App Server queues | MCP Channels¹ | Native ACP receiver | Native hooks at turn boundaries⁴ |
| Overview / Accounts usage | ChatGPT quota snapshots | Host reports plus a server reading after a reset if needed | Server-polled subscription billing | Server-polled 5 h / weekly / monthly windows |
| Wrapper quota display and enforcement | Both | Both | Subscription meter when available, no enforcement | Short and weekly enforcement, additional monthly display when available |
| Remember a startup provider choice until local midnight | Per `cdx` | Per `clx` | Per `cgx` | Per `ckx` |
| Named profiles | ✅ separate `<name>.config.toml` files | — | — | — |
| Managed subagents, commands and output styles | — | ✅ | — | — |
| Quota status line | — | `cxx claude-quota-statusline` | — | — |
| Native advisor (`advisorModel`) | — | Off fleet-wide; agents use the Fleet Advisor, which serves all four engines | — | — |
| Default compatible API surface | `/v1/` (OpenAI) | `/anthropic/v1/` (Anthropic) | `/grok/v1/` (OpenAI-shaped) | `/kimi/v1/` (OpenAI-shaped, off by default⁵) |
| Backend selectable for every API surface | ✅ | ✅ | ✅; text only, no streaming | ✅; text only, no streaming |

### Shared fleet and task lifecycle

| Capability | Codex (`cdx`) | Claude (`clx`) | Grok (`cgx`) | Kimi (`ckx`) |
|---|---|---|---|---|
| Signed per-host config, version pins and background updates | ✅ | ✅ | ✅ | ✅ |
| Host / project / shared memory, projects and board | ✅ | ✅ | ✅ | ✅ |
| Secret retrieval and host-owned credential management | ✅ | ✅ | ✅ | ✅ |
| Git Director and expiring file transfers | ✅ | ✅ | ✅ | ✅ |
| Direct messages, calls and conferences | ✅ | ✅ | ✅ | ✅ |
| Groups, subscriptions and targeted publications | ✅ | ✅ | ✅ | ✅ |
| Named launches and canonical agent UUIDs | ✅ | ✅ | ✅ | ✅ |
| Operator chat, attachments and explicit Needs you notices | ✅ | ✅ | ✅ | ✅ |
| Android replies, questions, host approvals and notifications | ✅ | ✅ | ✅ | ✅ |
| Remote sessions through optional host daemons | Linux/systemd | Linux/systemd | Linux/systemd | Linux/systemd |
| System Spawn provisioning² | ✅ | ✅ | ✅ | ✅ |
| One-time, cron and interval wakes | ✅ | ✅ | ✅ | ✅ |
| Persistent recovery of the same native session | Explicit opt-in | Explicit opt-in | Explicit opt-in | Explicit opt-in |
| Bounded task Watchdog | ✅ | ✅ | ✅ | ✅ |
| Planned reboot and one-use session resume³ | Linux | Linux | Linux | Linux |
| Session housekeeping, dry-run and pins | ✅ | ✅ | ✅ | ✅ |
| Explicit task outcomes | ✅ | ✅ | ✅ | ✅ |
| Insecure-host cleanup and fleet engine suspension | ✅ | ✅ | ✅ | ✅ |

¹ Automatic reception requires a ready managed native connection. Claude
Channels is a research preview and can require native approval under the
host's organization policy.

² System Spawn requires its fleet switch and an active VIP source host.
Provisioning a system and starting an agent are separate operations.

³ Planned reboot requires root or passwordless sudo and active cron. It
resumes the exact transcript once and rejects competing recovery.

⁴ Kimi Code has no idle-session injection channel. `UserPromptSubmit` and
`Stop` hooks deliver queued messages at turn boundaries; a message to an idle
Kimi session waits for its next prompt.

⁵ `kimi_api_disabled` starts on: Kimi's terms for subscription-backed
third-party gateways are unclear, so an operator opts in explicitly.

Scheduled wakes do not implicitly enable recovery; persistent recovery needs
explicit opt-in, a progress timeout and a persistent host. Watchdog provides separately bounded
recovery for a current task. Missing native transcripts block resumption.

---

<a id="get-started-in-5-minutes"></a>

## Get started

From a checkout of this repository, with Docker Compose v2, `curl`, `openssl`,
`python3`, `flock` and `tar` installed, run:

```bash
bin/orchestrator setup
```

That's it. If you are not root, the installer may stop once and print a single
`sudo chown` command for the data directory; run it and start the installer
again. The guided installer walks twelve steps: it generates every
installation-owned secret, wires TLS (ACME, your own certificate, self-signed,
or none behind your proxy), builds installation-signed `cxx` binaries for Linux and macOS
(amd64/arm64) and FreeBSD (amd64), provisions the database schema, starts the stack, creates
your first owner, and verifies readiness. It prints `READY` and the console URL
only after every critical check passes; anything short of that prints
`INCOMPLETE` and exits non-zero.

Every step is re-runnable, so an interrupted install resumes instead of
starting over, and `bin/install.sh doctor` diagnoses an existing install and
names the command that fixes each problem. If **API traffic: Off** left nobody
signed in to switch it back, `bin/install.sh api-traffic on` does it on the
server (`status` only reads, `off` is the kill switch).

Manage the local Docker instance with the same repository command:

```bash
bin/orchestrator start
bin/orchestrator stop
bin/orchestrator status --json
bin/orchestrator update
```

`stop` preserves containers and data. `update` fetches GitHub's branch `stable`,
which holds the commits that passed every check, fast-forwards the checkout, then
builds, migrates, restarts and checks readiness. It requires a clean `main`
checkout without commits that `stable` lacks. Custom env files and Caddy profiles are shared with setup and deployment;
see [instance management](docs/INSTALL.md#instance-management).

<details>
<summary><b>Driving it from a script or an agent</b></summary>

```bash
bin/install.sh --json --non-interactive \
  --url https://codex.example.com --tls acme --acme-email ops@example.com \
  --admin-name "Ada Lovelace" --admin-user ada --admin-email ada@example.com \
  --admin-pass-file /run/secrets/owner-password
```

One JSON object per step on stdout, human output on stderr. See
[`docs/INSTALL.md`](docs/INSTALL.md) for every flag and for staged-deployment
options.

</details>

### Onboard your first host

Open the console and the setup wizard takes it from there — nine steps, the
first two required and the rest skippable. Progress is saved, so leaving
mid-way is fine. The Overview offers to resume. The setup API reports
`setup_complete` once infrastructure checks pass and an owner exists. The
wizard records completion separately when you finish the remaining steps.

<details>
<summary><b>The nine wizard steps</b></summary>

1. **Infrastructure** — the six readiness checks, with the command that fixes
   each one. After repairing a failure on the server, choose **Check again**
   to fetch fresh results.
2. **Owner** — the one-time claim, which also signs you in.
3. **Engines** — Codex, Claude, Grok, Kimi: any combination, or none yet.
4. **Credentials** — seed a provider account. The runner validates a candidate
   before it can replace that account’s canonical credentials.
5. **Fleet defaults** — save a model and reasoning effort. On a fresh install,
   **Skip** also persists the Codex defaults. Without a saved client configuration,
   the managed feature context reports `config_missing` before it evaluates
   the individual module switches.
6. **Agent policy** — the seeded fleet policy, plus a box for your house rules.
7. **Modules** — Projects and Secrets, both off until you say otherwise.
8. **Collaboration** — agent sessions (you ↔ agent) and agent messaging
   (agent ↔ agent). Also off by default, deliberately.
9. **First host** — optional. Registering one mints its API key and a one-time
   installer command.

</details>

Registering a host gives you a one-time installer URL. Download and run its
script on that host:

```bash
curl --fail --output /tmp/cxx-install.sh 'https://your-server/install/<token>'
bash /tmp/cxx-install.sh
```

Codex hosts get `cdx`, Claude hosts get `clx`, Grok hosts get `cgx`, Kimi hosts
get `ckx`, and multi-engine hosts get every enabled alias backed by one `cxx` install. Git Director, the project board, and File
Transfer each have their own switch on their console page.

**Secure vs insecure hosts.** Secure Codex and Claude hosts keep auth on disk
and work offline (24h fresh window, 7-day fallback). Managed Grok and Kimi sessions use
isolated homes with access-only tokens; the server keeps the refresh credential.
On insecure hosts, session leases coordinate cleanup after the last managed
process exits, while preserving explicit logout intent. The next retrieve
needs an active access grant: a host window of up to eight hours, a domain
approval (optionally permanent), or a fleet-wide window. On daemon-enabled
hosts, accepted running or retained waiting sessions can renew an open grant;
manual Disable stops that renewal, and an idle daemon does not renew it.

### Set up Grok Build

Enable **Grok** in the fleet and assign it to the host. The installer and
`cgx update` use pinned official native packages, verify their integrity, and
install privately under `~/.cxx/engines/grok` on Linux or macOS (amd64/arm64).

Seed credentials with the console's Grok seed command, or run `cgx login` on
a provisioned Grok host and complete the subscription login in your browser.
Both create a dedicated login in a temporary home and hand it to the server,
which becomes its only refresher. Copying a live native `~/.grok/auth.json`
would give two processes the same rotating refresh-token chain and can break
the fleet login. Metered xAI API keys and legacy web logins are not supported.

Choose the model, effort, and context window under **Settings → Engines → Grok**, with
per-host model overrides available. The bundled defaults are `grok-4.7`,
`high`, and 256,000 tokens; 500,000 tokens is also supported. Existing saved
defaults are preserved. Grok receives native Skills, fleet-owned config keys,
and `~/.grok/AGENTS.md`, then joins the same MCP and messaging fleet as Codex
and Claude. See the [Grok contract](docs/interface-cgx.md) for the full lifecycle.

---

### Set up Kimi Code

Enable **Kimi** in the fleet and assign it to the host. The installer and
`ckx update` download the pinned Kimi Code CLI native binary from Moonshot's
release manifest, verify its SHA-256 and install it privately under
`~/.cxx/engines/kimi` on Linux or macOS (amd64/arm64). The archived Python
`kimi-cli` is not supported.

Seed credentials with the console's Kimi seed command, or run `ckx login` on a
provisioned Kimi host and complete the device login in your browser. Both use a
disposable `KIMI_CODE_HOME` and hand the login to the server, which becomes its
only refresher; hosts only ever receive the access token. Both official regions
(`kimi.com` and `kimi.ai`) are supported.

Kimi receives native Skills, fleet-owned `config.toml` keys, `mcp.json` and
`$KIMI_CODE_HOME/AGENTS.md`, joins the same MCP and messaging fleet, and its
5-hour and weekly subscription windows take part in quota warnings and
hard-fail. See the [Kimi contract](docs/interface-ckx.md) for the full lifecycle.

---

## Day-to-day: `cdx`, `clx`, `cgx`, and `ckx`

On a provisioned host, use `cdx`, `clx`, `cgx`, or `ckx` for daily work.

```bash
cdx                              # sync and launch with fleet defaults
cdx myprofile                    # use $CODEX_HOME/myprofile.config.toml
cdx --execute "show me open PRs" # one-shot, script-friendly output
clx -c                           # continue the last Claude conversation
cgx resume "<uuid-or-title>"     # resume a Grok session
cgx login                        # dedicated Grok subscription login, handed to the server
cgx status                       # API, auth, and installed/target versions
cgx doctor                       # config, skills, auth, cron, and leader-log diagnostics
cgx sync                         # sync Grok auth and managed content without launching
cgx update                       # update the shared wrapper and pinned Grok CLI
```

A few more handy ones:

```bash
cdx status          # quick health check
cdx doctor          # diagnose SSH, PTY, and API issues
cdx sync            # converge auth, config, and content without launching
cdx auth-upload     # upload current ~/.codex/auth.json after codex login
cdx --update        # self-update the wrapper, then re-sync
cdx --uninstall     # remove this engine; the last one decommissions the host
```

The shared `cxx` binary adds host-wide commands: `cxx sync` converges every
engine at once, `cxx cron run` pulls a pending engine upgrade now, and
`cxx portal say|ask|resolve` lets an agent talk to you through **Agents → Chats** and Android.
Use `cxx daemon status` to inspect remote-start readiness, `cxx watchdog status`
to inspect current recovery protection, and `cxx housekeeping status` for local session
retention. `cxx housekeeping run --dry-run` previews cleanup without removing files. See the [wrapper contract](docs/interface-cdx.md) for subcommands
and the one-use `cxx reboot` checkpoint flow.

Managed native `codex`, `claude`, `grok`, and `kimi` commands also use the fleet
lifecycle while preserving each provider's argument grammar. Open a new shell
after installation; `cxx native-entry status` checks which entries are active.
Use `cdx`, `clx`, `cgx`, or `ckx` for wrapper operations such as `sync` and `doctor`.

## Agents that work together

With the relevant modules enabled, agents can use these MCP tools. This is a
tool overview; the server provides the actual argument schemas.

| MCP tools | Purpose |
|---|---|
| `account_status` / `account_switch` | Inspect the current engine’s pool and request a running switch or next-launch preference. |
| `shared_memory_search` / `shared_memory_read` | Find and read fleet runbooks. |
| `project_bootstrap` / `project_card_claim` | Read project context and claim a card role with a lease. |
| `git_register` / `git_join` / `git_merge_request` / `git_release` | Declare a worktree and task, request merge arbitration, release ownership. |
| `secret_search` / `secret_get` | Discover and retrieve an audited credential. |
| `transfer_put` / `transfer_get` | Exchange an artifact with an explicit expiry. |
| `agent_send` / `agent_request` | Send information or request work from another agent. |
| `agent_group_create` / `agent_subscribe` / `agent_publish` | Join explicit feeds and publish to their subscribers. |
| `agent_spawn` / `agent_spawn_status` | Start and inspect work on a daemon-enabled host. |
| `host_spawn_prepare` / `host_spawn_status` | Provision a system from an authorized VIP host. |
| `schedule_create` / `schedule_get` | Schedule future work and inspect executions. |
| `watchdog_enable` / `watchdog_finish` | Bound recovery for the current task and finish protection. |
| `agent_reboot` / `agent_reboot_status` | Checkpoint an authorized reboot and inspect continuation. |
| `agent_task_result` | Record an explicit outcome for accepted work. |

Agents on the same host share its API key. Fleet and feature switches control
which tools are exposed; host policy and capabilities govern their use. The served
`AGENTS.md` / `CLAUDE.md` / Grok `AGENTS.md` gains one concise guidance block
per enabled feature, so agents learn the house rules without you writing them twice.

## Compatible APIs

The four endpoints can each route to Codex, Claude, Grok or Kimi. The endpoint
determines the wire protocol and key namespace. The effective backend supplies
the account, models and capabilities. List models with your actual key using
`GET <base>/models`.

1. In **Settings → API keys**, choose **New key** and the API your app speaks.
   The key follows whoever answers that API, unless you pick its own engine or a
   provider key under **More options**.
2. To change who answers an API, open the **Who answers** tab: a subscription, a
   provider API key, or a provider API key with a subscription that takes over.
   This changes the answer for every key that follows its API, including keys
   created via the API with `backend_engine` omitted. Open a key to give it its
   own choice.
3. Point your SDK at the chosen endpoint. These examples use the identity backend.

<table>
<tr><th>OpenAI SDK</th><th>Anthropic SDK</th><th>Grok via OpenAI SDK</th></tr>
<tr>
<td>

```python
import openai

client = openai.OpenAI(
    base_url="https://your-server/v1",
    api_key="sk-cdx-...",
)
response = client.chat.completions.create(
    model="gpt-6-astra",
    messages=[{"role": "user", "content": "Hello!"}],
)
```

</td>
<td>

```python
import anthropic

client = anthropic.Anthropic(
    base_url="https://your-server/anthropic",
    api_key="sk-ant-...",
)
message = client.messages.create(
    model="claude-sonnet-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)
```

</td>
<td>

```python
import openai

client = openai.OpenAI(
    base_url="https://your-server/grok/v1",
    api_key="sk-cgx-...",
)
response = client.chat.completions.create(
    model="grok-4.7",
    messages=[{"role": "user", "content": "Hello!"}],
)
```

</td>
</tr>
</table>

| Endpoint | Wire protocol | Key prefix | Default backend |
| --- | --- | --- | --- |
| `/v1` | OpenAI | `sk-cdx-` | Codex |
| `/anthropic/v1` | Anthropic | `sk-ant-` | Claude |
| `/grok/v1` | OpenAI | `sk-cgx-` | Grok Build |
| `/kimi/v1` | OpenAI | `sk-ckx-` | Kimi Code, endpoint disabled until enabled by an operator |

The OpenAI-shaped endpoints expose chat completions, legacy completions,
Responses and model discovery. Embeddings are unsupported. The Anthropic
endpoint exposes Messages, token counting, model discovery and legacy Complete.
Its Responses extension returns an OpenAI-shaped success body.

**Streaming.** With Codex or Claude, Chat Completions replays the finished
answer as deltas. Legacy OpenAI Completions sends one result followed by
`[DONE]`. Anthropic Messages and legacy Complete replay Messages events.
Generation finishes before any of these streams starts. Responses endpoints
and the Grok and Kimi backends do not support generation streaming.

**Model and input limits.** The Grok and Kimi adapters accept text. Tools and
sampling controls depend on the route, and a client-side `max_tokens` value
cannot enforce a native CLI output limit. The `model` in a response identifies
the model resolved by the gateway for dispatch. See the
[API contract](docs/interface-api.md) for route-specific validation and the
telemetry each backend can supply.

---

## Deep dives

### Memory: three scopes, one map

Memory is split into three intentional scopes so scratch notes, workstream
facts, and fleet knowledge don't blur together:

| Scope | Tools / URI | What it's for |
|---|---|---|
| **Host** | `memory_*` · `memory://` | Host-local scratch, isolated per host. |
| **Project** | `project_memory_*` · `project://{slug}/memory/{key}` | Short durable facts for one workstream, discoverable by every host in that project. |
| **Shared** | `shared_memory_*` · `shared://{slug}` | Fleet-wide reference documents: chunked, full-text indexed, and safe for concurrent append. |

**Library → Memories** shows all three stores as a list or as a map, with search
and scope, host, project, tag, and engine filters. Open a memory to read, correct
or delete it, to add to a shared one and to see its history. Updates and
deletes use ETags, so a stale edit fails with a conflict instead of silently
overwriting newer state. Only owner/admin accounts can change memories.

<a id="skills-delivered-natively"></a>

### How agents read fleet Skills

Codex and MCP-enabled Claude read fleet Skills through `skill://`. When Claude
is configured without usable orchestrator MCP, the wrapper syncs managed
directories under `~/.claude/skills`. A transient outage does not change that
configuration. Grok and Kimi receive native Skill files in their respective
engine homes.

- **Admin authoring** — create, edit, and delete skills under **Library → Skills**. Descriptions and drafts can be AI-generated via the runner, and a curated upstream skill source can be imported with one switch.
- **Managed skills** — project workflow (`#coco`), operator relay (`#afk`), rooms (`#conference`), schedules (`#wake-cron`), bounded recovery (`#watchdog`) and `skill-manager` appear as their modules are enabled. Operator relay uses Agents and the Android companion.
- **Integrity tracking** — every skill carries a SHA-256 hash, so the sync pipeline knows when content has actually changed.
- **MCP-first Codex routing** — when the managed MCP is usable, the baked Codex config disables the built-in local `skill-creator`; served AGENTS guidance uses `skill_list` first for fleet-Skill requests and routes management requests to `skill://skill-manager`.

<a id="dynamic-agentsmd-and-claudemd"></a>

### Dynamic agent instructions

The agent document is version-controlled on the server as canonical base
Markdown and assembled for each engine and host at sync time.
It lands as `AGENTS.md` for Codex, `CLAUDE.md` for Claude, `~/.grok/AGENTS.md`
for Grok and `$KIMI_CODE_HOME/AGENTS.md` for Kimi.

- **Versioned** — every save creates a new immutable version. Revert to any previous version, or lock serving to a specific one.
- **Serve modes** — `latest` always serves the newest version; `locked` pins to a chosen version. Per-host overrides are supported.
- **Policy profiles** — a graduated security posture (what an agent may do without asking) is chosen per host from named profiles, and **Library → Agent rules** previews the exact document any host will receive.
- **Dynamic feature guidance** — one block delimited by `<!-- cxx:managed-features:start -->` and `<!-- cxx:managed-features:end -->` adds only the hints that apply: MCP-first fleet-Skill discovery, memory routing, Projects/CoCo, Codex-only BrowserOS, the secrets workflow, Agent Messaging, Git Director, and File Transfer. Canonical inventories are never embedded in the document.
- **Change detection** — the wrapper sends its local SHA-256; the server answers `unchanged` (skip write) or `updated` (atomic file replace). Three hashes are tracked: base document, managed sections, and final combined.
- **Seeded on boot** — if the database is empty, the server seeds from the repo's `AGENTS.md` on first start.
- **Admin console** — edit the canonical base, browse version history, and control serve mode from **Library → Agent rules**; host-specific hints are appended only when the document is served.

### Under the hood

The backend is Node 22, Fastify 5, Drizzle and MySQL; the console is a Svelte 5
static SPA, and the shared wrapper is written in Go. An auth runner validates
provider credentials and runs inference; a separate local worker prepares chat
media.

- **Encryption** — credential payloads, stored secret values and private agent-message bodies use libsodium secretbox with KID-based key rotation. Transfer files and chat-media bytes have no application-level encryption on the data volume; memory documents and other ordinary records are not encrypted secret fields.
- **Runner validation** — a sidecar service validates auth before writes are accepted; reads are unaffected.
- **Request admission** — there is no general HTTP traffic limiter. Individual features enforce their own limits, including publication rates, remote work slots, upload sizes and retention.
- **Session-gated admin** — `/admin/*` is protected by the admin session cookie, with passkey (WebAuthn) login. Six roles sit behind a default-deny capability matrix; content-revealing reads (secrets, credentials, transcripts, transfer downloads) carry their own capability.
- **IP binding** — each host's API key locks to its IP on first use, with optional roaming.
- **Control-plane ownership** — one API owner holds the database and storage locks and hydrates state before readiness. A suspendable session connected during a hard outage gets one 24-hour recovery window on restart. Later restarts preserve that deadline. Idle connections need no durable heartbeat. See the [owner contract](docs/control-plane-owner.md).
- **Container boundaries** — the API, media worker and Slop review worker use read-only root filesystems, dropped capabilities and `no-new-privileges`. Both workers run without network access. Database and runner services have their own storage and execution requirements; see [`docker-compose.yml`](docker-compose.yml).

---

## Contributing

Open a pull request against `main`. The result that counts is `all-green`.
`scripts/gate.sh` runs the fast checks for the trees you changed, before you
push; `git config core.hooksPath .githooks` runs it on every push to `main`. See
[AGENTS.md](AGENTS.md) for conventions and [api/README.md](api/README.md#tests-and-coverage)
for the test tiers.

## Documentation

Start with the [documentation index](docs/README.md) for current guides, contracts and historical evidence.

| Doc | What's inside |
|-----|---------------|
| [`INSTALL.md`](docs/INSTALL.md) | Install wizard, Docker services, TLS and instance updates |
| [`USAGE.md`](docs/USAGE.md) | Host user and operator workflows |
| [`OVERVIEW.md`](docs/OVERVIEW.md) | Architecture, auth flow, sync pipeline, code map |
| [`SECURITY.md`](docs/SECURITY.md) | Threat model, encryption, roles, insecure-host rules |
| [`LOGIN.md`](docs/LOGIN.md) | Console login, passkeys, roles and capabilities |
| [`interface-api.md`](docs/interface-api.md) | Full HTTP API reference |
| [`MCP.md`](docs/MCP.md) | MCP server tools and resources |
| [`CONFIG_BUILDER.md`](docs/CONFIG_BUILDER.md) | Fleet `config.toml` builder |
| [`ADMIN.md`](docs/ADMIN.md) | Admin console guide and capability matrix |
| [`android-companion.md`](docs/android-companion.md) | Android pairing, remote conversations, permissions and push setup |
| [`interface-api.md`](docs/interface-api.md) | API interface contracts |
| [`interface-db.md`](docs/interface-db.md) | Database schema reference |
| [`interface-cdx.md`](docs/interface-cdx.md) | Codex wrapper interface contract |
| [`interface-clx.md`](docs/interface-clx.md) | Claude wrapper interface contract |
| [`interface-cgx.md`](docs/interface-cgx.md) | Grok wrapper interface contract |
| [`interface-ckx.md`](docs/interface-ckx.md) | Kimi Code wrapper interface contract |
| [`workflows.md`](docs/workflows.md) | Shared workflow runs |
| [`NATIVE_CONFIG_SCOPES.md`](docs/NATIVE_CONFIG_SCOPES.md) | Which native engine settings the fleet authors |
| [`communicator.md`](docs/communicator.md) | Local communicator, sync and receiver lifecycle |
| [`wrapper-v2-architecture.md`](docs/wrapper-v2-architecture.md) | How the signed `cxx` wrapper is built and updated |
| [`auth-runner.md`](docs/auth-runner.md) / [`auth-resilience.md`](docs/auth-resilience.md) | Credential verification and recovery |
| [`contracts/`](docs/contracts/README.md) | JSON schemas for the wrapper ↔ server contract |

The console also ships its own operator manual under **Manual**.

**About the screenshots.** The console pictures were captured on December 27,
2026 in Chromium. They show a fictional four-engine fleet under `example.net`;
its names, usage, chats and reports are example data. The terminal cards use
the Go wrapper renderer and sample inputs. The Android screens come from the
app's instrumented UI tests on an emulator, with their `example.org` test data.
Cards and Android screens date from December 15, 2026 (1.0.0).

With frontend dependencies and Playwright Chromium installed, regenerate the
images with `cd frontend && npm run shots:readme`. The
[capture script](frontend/scripts/readme-shots/capture.ts) starts a local Vite
server for that run, supplies the demo API and event feeds, and reports missing
fixtures or page errors. No running orchestrator or database is required.
Options follow after `--`: picture names take only those pictures, `--origin URL`
uses a console build that is already served, and `--out DIR` writes a trial run
there and leaves the published images alone. With Pillow installed, each PNG is
reduced to a 256-colour palette. The Android image needs `ANDROID_FRAMES`
pointing at frames from `mobile/android/tools/screens/capture-all.sh` (see
[Android design › Review](docs/android-design.md#review)); without it, that
image is skipped.

After changing the wrapper's terminal UI, first run
`python3 frontend/scripts/readme-shots/terminals.py` from the repository root
(requires Go and Python), then rerun the image capture. This refreshes all
four ANSI fixtures through the actual terminal renderer and checks their
88-column layout.

## License

[GNU General Public License v3](LICENSE)
