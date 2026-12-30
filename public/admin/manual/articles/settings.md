---
title: Settings
section: System
order: 520
summary: The settings menu page by page: fleet behaviour, engines and their defaults, usage limits, retention, API keys, and the variables only a deployment can set.
sources: frontend/src/routes/(access)/settings/+page.svelte, frontend/src/lib/components/settings/SettingsIndex.svelte, frontend/src/lib/components/settings/settings-search.ts, frontend/src/lib/components/settings/settings-status.ts, frontend/src/lib/components/settings/settings-anchors.ts, frontend/src/lib/components/settings/tabs/HostsTab.svelte, frontend/src/lib/components/settings/tabs/AgentsTab.svelte, frontend/src/lib/components/settings/tabs/TerminalTab.svelte, frontend/src/lib/components/settings/tabs/RolloutTab.svelte, frontend/src/lib/components/settings/tabs/RetentionTab.svelte, frontend/src/lib/components/settings/WrapperRolloutSection.svelte, frontend/src/lib/components/settings/RtkSettings.svelte, frontend/src/lib/components/settings/SpeechInputSettings.svelte, frontend/src/lib/components/policies/TogglePolicy.svelte, frontend/src/lib/components/policies/CleanupPolicy.svelte, frontend/src/lib/components/policies/AuthorizationPolicy.svelte, frontend/src/lib/components/policies/HousekeepingRule.svelte, frontend/src/lib/components/policies/ServerRetention.svelte, frontend/src/routes/(providers)/engines/+page.svelte, frontend/src/lib/components/engines/EngineSection.svelte, frontend/src/lib/components/settings/EngineMasterSwitches.svelte, frontend/src/lib/components/settings/QuickModelDefaults.svelte, frontend/src/lib/components/settings/EngineVersionSection.svelte, frontend/src/lib/components/settings/ClaudeFleetSettings.svelte, frontend/src/lib/components/settings/QuotasSection.svelte, frontend/src/routes/(access)/api-keys/+page.svelte, frontend/src/lib/components/api-keys/RoutingPanel.svelte, frontend/src/lib/components/provider-keys/ProviderKeysPanel.svelte, frontend/src/lib/components/library/SkillSourceSheet.svelte, frontend/src/lib/legacy-admin-routes.ts, api/src/routes/admin/settings/index.ts, api/src/routes/admin/engines/index.ts, api/src/routes/admin/config/index.ts, api/src/routes/admin/skill-sources/index.ts, api/src/security/capabilities.ts, api/src/services/engine-switch.ts, api/src/services/engine-destroy.ts, api/src/services/reverse-dns.ts, api/src/services/host-auth.ts, api/src/services/host-override-counts.ts, api/src/services/model-defaults.ts, api/src/services/client-versions.ts, api/src/services/client-config.ts, api/src/services/config-normalizer.ts, api/src/services/agents.ts, api/src/services/skills.ts, api/src/services/skill-provenance.ts, api/src/services/mattpocock-skills.ts, api/src/services/mcp-resources.ts, wrappers/cxx/internal/launchupdate/launchupdate.go, wrappers/cxx/internal/persona/claude/lifecycle/collections.go
---

**Settings** in the sidebar is one menu for everything that applies to the whole fleet: how hosts and agents behave, which engines run and what they start with, how much of an account may be used, who has access, and your own account. This article goes through it page by page and ends with the variables that only a deployment can change.

---

## How the settings pages work

- The menu has three groups: **Fleet**, **Access** and **You**. On a wide screen it stands beside the open page. On a narrow one `/settings` is the menu, and **Back to Settings** leads back to it.
- `/settings` lists every page and says how most of them stand: "3 of 4 on", "Automatic", "3 people". What could not be read, or is not for your role, shows only its name.
- **Find a setting** searches every page and every row, also by the technical name that the documentation and the CLI use ("reverse DNS", "auto-update", "RTK").
- A row shows a name, one line about it, and the current value. A switch or a choice beside the name saves at once, and a check mark confirms it once the server has stored it. A row with more to set opens its editor in place, with **Save** and **Undo changes**.
- A draft stays while you look at another settings group, and its row says **Unsaved changes**. Leaving the settings pages asks first.
- The info mark beside a name holds the finer print and the technical name.
- Some settings can be overridden per host. The row then says how many hosts do ("2 hosts keep their own value"); the values are on each host's page. `GET /admin/settings/host-overrides` returns these counts.
- **Loading…** means the server has not answered yet, **Not available** that it could not. **No access** comes with the capability you would need.
- Every row has an address: `/settings#auto-update` opens the right group at that row. Old addresses (`/settings?tab=…`, `/policies`, `/quick-settings`, `/authoring/settings`, `/provider-keys`, `/access`) lead to the new places.

### Who may change what

Every role may read these pages. **Agent sessions**, **Chatty**, **Role checks** and the CLI versions show their state only to roles that may change them, and say so. Changing something needs a capability:

| Capability | Roles | Covers |
|---|---|---|
| `settings.manage` | owner, admin, fleet operator | Fleet settings, engine switches, default models, CLI versions, usage limits, the switches of the APIs |
| `hosts.manage` | owner, admin, fleet operator | Staging of new host-agent versions, a host's own values |
| `content.manage` | owner, admin | Claude client settings, native settings, standard models of the APIs, agent rules, skills |
| `keys.manage` | owner, admin | App keys, provider keys, and whether a subscription or the provider answers an API |
| `agent_portal.manage`, `agent_messaging.manage`, `chatty.manage` | owner, admin | Agent sessions, coordination and supervisor, Chatty |
| `security.manage_authorization` | owner, admin | Role checks |

While **Role checks** stands on *Compatible*, the older and wider role rules apply; see [People and roles](/admin/manual/roles). Every change is written to the activity log (`admin.*`) and shows up in other open consoles at once.

### Where everything is

| Page | Address | What you set there |
|---|---|---|
| **Hosts** | `/settings?group=hosts` | The DNS check, new hosts, removal of inactive hosts |
| **Agents** | `/settings?group=agents` | Sessions, calls from agents, coordination, supervisor, what agents are told, model tiers, Chatty, role checks |
| **Engines** | `/engines` | One tab per engine: on or off, accounts, what new sessions start with, CLI version, options |
| **Usage limits** | `/limits` | How full a quota window may get, and what happens then |
| **Terminal** | `/settings?group=terminal` | The model question at start, command output filtering, speech input |
| **Updates** | `/settings?group=rollout` | Automatic updates and the staging of new host-agent versions |
| **Retention** | `/settings?group=retention` | Clean-up of agent sessions on the hosts and of the server's history |
| **People** | `/people` | Who can sign in to this console |
| **API keys** | `/api-keys` | App keys, who answers each API, provider keys |
| **Connectors** | `/connectors` | AI chat apps that may read the fleet |
| **External clients** | `/external-clients` | Bots and bridges in messaging; see [External clients](/admin/manual/external-clients) |
| **My account** | `/account` | Your sign-in, appearance and paired devices |

### Appearance

The **Appearance** button at the foot of the sidebar (on a phone in the menu) offers **Light**, **Dark** and **System**; System follows the operating system. The choice applies at once and belongs to this browser, whoever signs in there; **My account → Appearance** (`/account#appearance`) shows the same choice. A browser in which nobody has chosen yet starts with the value the server keeps for the fleet (`GET /admin/theme`).

---

## Engines

`/engines` has one tab per engine: Codex (`cdx`), Claude (`clx`), Grok (`cgx`) and Kimi Code (`ckx`). `?engine=claude` opens one directly. An engine that is switched off says **Off** on its tab and stays editable. For sign-in and other facts about the newer engines see [Grok Build](/admin/manual/cgx) and [Kimi Code](/admin/manual/ckx).

### Turn an engine on or off

The first row switches the engine for the whole fleet and says how many hosts run it. Off **suspends** the engine; nothing is deleted:

- Hosts refuse to launch it (`<Engine> is disabled fleet-wide by the administrator.`) and stop its maintenance (no CLI updates, no managed sync) and its messaging receiver. Its CLI, its local files and the host's engine assignment stay. Sessions already running are not killed and run out on their own.
- The server stops refreshing, verifying and polling its accounts, hands out no new leases, and refuses seeding, installers and adding it to a host. AI assist stops when the engine is Codex.
- Every API this engine answers returns `503`. An API that is named after the engine but answered by another one goes on. No API can be pointed at an engine that is off.
- Model defaults, instructions, skills and other configuration stay editable.

Switching it back on resumes hosts at their next launch or maintenance run (within 15 minutes), without a reinstall. After a long pause an account may need a new sign-in, because its tokens were not renewed meanwhile. All four engines may be off at once; this console depends on none of them. Each change asks first and is recorded as `admin.engine.state`.

API: `GET /admin/engines/state`, `POST /admin/engines/{engine}/state` with `{enabled}`.

### Default model and effort

**Default model** and **Effort** save at once. Choosing a model also chooses its default effort. Only the efforts that model knows are offered; a model without any says **No effort setting**. Grok also offers a **Context window** where the model has several. If a save fails, the stored choice comes back before you can change it again. Hosts get the defaults with their next sync, and a host's own choice wins: **Per-host exceptions** leads to Hosts.

`GET/POST /admin/model-defaults/{engine}` reads and sets `{ model, reasoning_effort? }`; without an effort the model's default is used. The answer's `catalog` lists the models with their efforts, so ask it (or the page) rather than a copied list. Combinations a model does not support are refused, never stored.

- The value is written in each engine's own terms: `model` and `model_reasoning_effort` for Codex, `model` and `effortLevel` for Claude, `[models].default` and `[models].default_reasoning_effort` for Grok.
- Claude Code keeps `max` effort for a single session only, so it is not offered as a fleet default.
- On a new installation the page shows the built-in default although nothing is stored. The first choice stores it; until then Claude hosts start with Claude Code's own default.
- Which models a subscription may use is up to its provider.

### Only current models

This switch, one per engine and off by default, keeps only the newest version of each model family. Families stay separate: a small and a large model of one engine both remain, and so do Grok's standard and fast variants.

New managed starts and API requests that name an older model get the newest of its family. Stored choices are not changed, and switching it off brings the full list back. Hosts need cxx 0.9.94 and a sync; an offline host uses its last signed setting. Running sessions keep their model, and a provider's program started without cxx is not affected. API: `GET/PUT /admin/model-policy/{engine}`.

### CLI version

**Fleet version** is **Latest** or a **Pinned** version. **Installed** says what the hosts report, **Newest release** what the provider offers, and **Check for updates** asks the provider now.

A pin is set with `POST /admin/codex-version`, `POST /admin/claude/version`, `POST /admin/grok/version` or `POST /admin/kimi/version` and `{ selection }`: a version, or `latest` to remove the pin. The answer holds `locked_version` and `locked_at`. A Codex pin below 0.125.0 is raised to it; Grok needs at least 1.0.50 and Kimi Code at least 2.5.3. `GET /admin/versions` returns the choice and the newest known release of every engine, `POST /admin/versions/check` asks all providers for new releases.

### Codex options

| Row | What it does | API |
|---|---|---|
| **Silent start** | `cdx` shows no start screen and prints only errors. Takes effect once a host has fetched its next configuration. | `GET/POST /admin/cdx-silent` |
| **Async compaction** | Codex shortens a long conversation in the background. | `POST /admin/config/store` |

### Codex under Expert

**Expert** at the end of the page is folded; its line says what is set in there.

| Row | What it does | API |
|---|---|---|
| **Profiles** | Named sets of settings, started with `cdx <name>`. | `POST /admin/config/store` |
| **Native settings** | Any other `config.toml` value, as JSON. | `GET /admin/config`, `POST /admin/config/render`, `POST /admin/config/store` |

### Claude options

These rows and the ones under Expert make up the part of `settings.json` that Claude hosts receive. The wrapper merges only the fleet's own keys into each user's file and leaves everything else alone. Every row saves by itself; the fleet's model and effort are kept, and a change somebody else stored meanwhile is reported instead of overwritten. API: `GET /admin/claude/config`, `POST /admin/claude/config/store`.

| Row | What it does |
|---|---|
| **Permission mode** | The mode new sessions start in (`permissions.defaultMode`). The default is *Auto*: Claude approves tool calls by itself on every managed host until you choose another mode. |
| **Permission rules** | Calls that are allowed, asked about or denied. |
| **Auto-compact** | When Claude Code shortens a conversation: *Auto*, *Per model* or *Up to the user* (`GET/POST /admin/claude-auto-compact`). |
| **Account moves without asking** | Sessions go on when the fleet moves a host to another Claude account; the conversation so far is then sent with the new account. Off: Claude Code asks on every move, and an unattended resume stops (`GET/POST /admin/claude-account-dialog`). |
| **Claude's own memory** | Claude keeps notes of its own on each host, beside the fleet's memory. Off: it writes none and no longer sees the ones it has; the files stay (`GET/POST /admin/claude-own-memory`). |
| **Feedback questions from Claude** | Off by default: Claude Code does not ask how the session went, nor whether Anthropic may look at the transcript, also not after it has shortened a conversation (`GET/POST /admin/claude-feedback-survey`). |

Both reach a host with its next sync and count from the next start of Claude. A repository's own settings can still decide otherwise.

### Claude under Expert

**Expert** at the end of the page is folded; its line says what is set in there.

| Row | What it does |
|---|---|
| **Environment variables** | Variables for every Claude session (`env`). |
| **Hooks** | Commands Claude Code runs at certain moments, for example before it uses a tool. |
| **Status line** | A command of your own. It replaces the fleet's `cxx claude-quota-statusline`, which is what reports Claude usage from the hosts. |
| **settings.json preview** | The result, read-only. |
| **Native settings** | Any other `settings.json` value, as JSON. |

Claude Code's own advisor (`advisorModel`) is off fleet-wide: every sync removes a local entry, and agents use the fleet's [Advisor](/admin/manual/advisor) instead.

### Grok and Kimi Code options

Both have **Native settings** under **Expert** for any other value of their `config.toml` (`GET /admin/grok/config`, `GET /admin/kimi/config`). Codex lanes and profiles and the Claude client settings do not exist for them.

### Remove an engine from every host

While an engine is off, its page ends with a row such as **Remove Codex from every host**. It deletes the CLI, its home folder and its sign-ins on every host that has the engine. Each host does so at its next sync and reports back; **Cancel request** spares the hosts that have not started. **Purge server data** is a separate, later step: it asks for the engine's name, deletes the engine's stored credentials and accounts here, takes the engine off the hosts and says how many that were. The engine cannot be switched on again until the request is cancelled.

API: `GET/POST/DELETE /admin/engines/{engine}/destroy`, `POST /admin/engines/{engine}/destroy/purge`.

---

## Usage limits

`/limits` decides when a quota window counts as used up. `/limits#quota-enforcement` leads there too.

| Row | What it does |
|---|---|
| **Limit** | How full a quota window may get: 50 to 100 %, 95 % by default. |
| **Action at the limit** | *Refuse new Codex sessions* (default) or *Only warn*. Refusing stops Codex starts and requests to the APIs; Claude, Grok and Kimi hosts warn, and VIP hosts are only ever warned. Work the server starts itself (Chatty, AI assist) follows the same two values. |
| **Weekly allowance** | Codex only: *Not split*, or the week in 5 or 7 equal days, counted from midnight UTC. The limit then applies to each day's part too. |
| **Engine suggestion** | When a session starts, engines that report their quota are compared. *Ask* offers the better one, *Only a hint* says so, *Off* says nothing. The editor holds the thresholds. Automated starts only get a hint. |
| **Remembered choice** | Each command keeps its answer until midnight, on that computer; `--quota-choice-reset` clears today's answers. |
| **How work is shared** | Leads to Accounts, where you choose which account takes new work. |

**Warnings and resuming** has a row per engine: from how many percent agents are warned, whether interrupted work resumes after a reset, and an emulated short quota for accounts whose provider has none. An account can have rules of its own; see [Accounts](/admin/manual/accounts).

API: `GET/POST /admin/quota-mode` with `limit_percent`, `hard_fail`, `week_partition` (`off`, `5` or `7`) and `advice`; `GET/PUT /admin/quota-policy/{engine}`.

---

## Settings → Hosts

| Row | What it does | At first | API |
|---|---|---|---|
| **DNS name check** | Refuses a host whose address and DNS name do not match. | off | `GET/POST /admin/reverse-dns` |
| **Host setup by agents** | Agents on a VIP host get a one-time installer for a new machine. | off | `GET/POST /admin/host-spawn/state` |
| **Removal of inactive hosts** | Hosts that have not checked in for this many days leave the fleet. | 30 days | `GET/POST /admin/prune-policy` |

A host can keep its own value for the DNS name check.

### The DNS check

With **DNS name check** on, a host's name must lead to its address (A or AAAA record), and the address back to the name (PTR record). A host that fails gets `401 reverse_dns_failed` for sign-ins, tools and every other host request. Turning the check on asks first, because it can lock out hosts that work today: do it once every host has both entries. Turning it off is one click.

A host with open access is not checked. The lookup can slow a connection down a little. A host's own choice is under **DNS name check** on its page (`POST /admin/hosts/{id}/reverse-dns`).

### New hosts set up by agents

A new host is trusted and never a VIP host. Remote starts can be on for good or for a set time. Turning this off stops new installers; hosts that are already set up stay.

### Inactive hosts

Enter 0 to 60 days; 0 keeps every host. A removed host must be registered again to come back. Hosts leave when their time is up and whenever the list of hosts is loaded, so a shorter period works at once. Saving a shorter one, or any period after 0, therefore asks first and names the hosts it would remove right away (`POST /admin/prune-policy/preview`). If that count cannot be read, nothing is saved. Temporary hosts still end at their own time, and a host that was never set up goes after 30 minutes.

---

## Settings → Agents

| Row | What it does | At first | API |
|---|---|---|---|
| **Agent sessions** | Records sessions, so you can follow and answer agents from here and from Android; see [Agents](/admin/manual/agent-portal). | off | `GET/POST /admin/agent-portal/state` |
| **Calls from agents** | An agent that urgently needs you rings the Android app and talks: you hear it, answer by voice, and both can hang up. Agents may call only when waiting does damage, at most once in ten minutes each. Not answered, the question waits in the agent's chat. Needs app 1.2.0 and the voice of Iris Chat. | on | `GET/PUT /admin/calls` |
| **Agent coordination** | Agents in one project or on one host share a room and claim files before changing them. Claims are an agreement between agents, not a lock. | off | `GET/POST /admin/agent-messaging/scopes/state` |
| **Agent supervisor** | Reminds an agent that has stalled for ten minutes, then restarts its session, up to five times within two hours. | off | `GET /admin/agent-supervisor`, `POST /admin/agent-supervisor/state` |
| **Agent rules** | Opens **Library → Agent rules**, the document every agent starts from. | | |
| **Guidance on keys pasted in chat** | Agents use a pasted key for the task, without a lecture, and never store or repeat it. | off | `GET/POST /admin/api-keys-in-chat` |
| **Model check against the task** | One tier too small: the agent names a stronger model and goes on. Two or more: it stops first. | on | `GET/POST /admin/model-tier-check` |
| **Model choice for delegated work** | Agents pick a stronger or lighter model for each task they hand on. It does not allow delegation by itself. | off | `GET/POST /admin/subagent-model-selection` |
| **Model tiers** | Which model is strong enough for which kind of work. | built in | `GET/POST /admin/model-tiers` |

What agents are told reaches them with their next sync or start and is guidance, not a block; see [Agent rules](/admin/manual/instructions).

**Chatty** has its own group with a switch and its limits (`GET/PUT /admin/chatty/settings`); see [Chatty](/admin/manual/chatty).

### Role checks

*Compatible* keeps the older role rules and records what strict would refuse. *Strict* asks for the exact capability on every request. The row lists those recorded requests, so you can judge the change by your own traffic, and switching to strict asks once with their number. Seeing and changing it both need `security.manage_authorization`, in either mode. API: `GET/POST /admin/authorization`.

---

## Settings → Terminal

What somebody meets who starts an agent in a terminal.

### Model picker at the start

Starting `cdx`, `clx`, `cgx` or `ckx` in a terminal asks for the model first. It is off at first, and a host can keep its own value (`GET/POST /admin/launch-picker`).

Only a bare start asks. A prompt, a resume, a named model and sessions the fleet starts go straight on. `--pick` and `--no-pick` decide one start. The host needs cxx 1.1.1.

### Command output filtering

One switch per engine: agents get shorter output from noisy commands (RTK). The agent decides when to use it. The full output stays on the host until the session ends and is never collected here. `--no-rtk` starts a session without it, and `rtk bypass <command>` runs one command unfiltered. It applies to new sessions. A host can differ on its own page. API: `GET /admin/rtk`, `POST /admin/rtk/{engine}`.

### Speech input

Dictation in the command-line clients, for every engine and per engine where a client can be set from here. The other rows say why there is no choice: **Set in the client** or **Not supported**. Nothing records by itself, and a change applies to new sessions. API: `GET /admin/speech-input`, `POST /admin/speech-input/{target}`.

---

## Settings → Updates

### Automatic updates

Hosts install the fleet's version in the background. It is on at first, and a host can keep its own value (`GET/POST /admin/auto-update`).

Hosts look for updates every 15 minutes. Turned off, they stop upgrading, and from cxx 0.9.82 hosts without a value of their own also drop their nightly maintenance; a launch still syncs content and sign-ins.

A session start waits for one kind of update only. When a newer cxx is known, or the host's configuration is at least a day old, the wrapper checks the server first, installs the new cxx and starts again with the same arguments. Updates of the engine's own CLI always run in the background.

### New host-agent versions

With **Staged releases** on, a few hosts try each new cxx release first and the rest follow in stages. A stage needs one of its own hosts on the new version, and its waiting time over, before the next one starts. A busy host updates once its agents are idle and never holds a stage up. Which hosts try new versions first is set on a host's page (**Try new host-agent versions early**). With it off, every host is offered the newest release at once; turning it off during a rollout asks first.

A running rollout shows its stages with **Halt** or **Resume**, **Next stage now** (in the last stage **Finish now**) and **Release to all now**; each asks before it acts. A halt starts no further stage; hosts that were already offered the version keep it or can still install it. Hosts refuse a lower version number, so going back means publishing the earlier version again under a higher one. Until the first change here, the server's own default applies. API: `GET /admin/wrapper/rollout`, `GET/POST /admin/wrapper/rollout/enabled`, `POST /admin/wrapper/rollout/{action}` with `halt`, `resume`, `promote` or `complete`.

**Host agent protocol** says how many hosts speak the current protocol and which level the server asks for (`GET/POST /admin/communicator/api-version`).

---

## Settings → Retention

### Agent sessions on the hosts

One rule per engine for the transcripts on the hosts: **Keep for (days)**, **At most (GiB)** and **Never younger than (days)**. At first clean-up is on, with 30 days, 5 GiB per user and engine, and 7 days. The size limit deletes the oldest first, but nothing younger than the last value. Turning clean-up on, or lowering a value, asks first and names how many hosts follow the rule; hosts do not report how many sessions that deletes.

A host can have its own rule: on its page under **Session cleanup**, with **Save for this host** and a button to follow the fleet again. API: `GET /admin/session-housekeeping`, `POST /admin/session-housekeeping/{engine}`, `POST /admin/hosts/{id}/session-housekeeping/{engine}`.

- The hosts delete, together with the session's history and search index. Claude sessions are cleaned beside running ones; the other engines once none of their processes runs.
- Active sessions, pinned ones, open goals, queued work and sessions the fleet will resume or wake always stay, even if the size limit is exceeded.
- An agent's address keeps its last session while work, an unclear message, a wake, a watchdog or a permanent daemon depends on it, or it was active within the period. After that it goes like any other, and a later message to that agent fails instead of resuming it.
- A deleted session cannot be resumed. `cxx housekeeping run --dry-run` shows on a host what would go, and `cxx housekeeping pin UUID --engine ENGINE` keeps a session.
- While this clean-up runs on a host, clx switches off Claude Code's own 30-day clean-up, which knows nothing of this protection.
- **No clean-up for over a week** lists hosts where it could not finish, with the reason.

### Server history

This is what the orchestrator keeps in its database, separate from the transcripts on the hosts. A new installation starts with automatic deletion on. An older one that never turned it on keeps all audit, usage and command records until you do.

| Row | What it does |
|---|---|
| **Automatic deletion** | Audit, usage and command records go once their time is up. Turning it on asks first, with the number of records its first run deletes; that run starts right away. Turning it off is one click and keeps the periods. |
| **Retention periods** | Audit history (14 days at first), usage history (7 days), ended sessions with the messages only they used (24 hours), and finished plans (kept, unless you set a period). |
| **Delete old history now** | Shows what would go, then deletes it without waiting for the next run. Works once automatic deletion is on. |
| **Fixed periods** | What the server cleans up by itself, whatever is set above. |

- A shorter period asks first with what the next run deletes for it. Audit and usage periods count only while automatic deletion is on; ended sessions and conversations are cleaned up either way. A longer period saves directly. If a count cannot be read, nothing is saved.
- Running work is never deleted: active sessions, paused wakes, open work, claims and unclear results stay whatever their age. Current usage readings and what is needed to calculate them stay as well.
- A session the server closed as abandoned while it still held an instruction (a laptop asleep in the middle of a turn, for example) can come back and answer. It stays until the clean-up period of its host and engine has passed.
- Fixed: command results 14 days; their request IDs 180 days, so nothing runs twice (a repeat gets an explicit "expired" error); internal receipts 7 days; ended file transfers and unused Git merge records 90 days; container logs three files of 10 MB each, limited by size and not by age.
- No backup is made of what is deleted. Getting it back needs a backup of your own.

API: `GET/POST /admin/server-retention`, `POST /admin/server-retention/preview`, `POST /admin/server-retention/run`.

---

## API keys

`/api-keys` lets your own apps use AI through this server. An app needs an address (button **Addresses**) and an app key (**New key**). The full reference is in [Keyboard shortcuts and API reference](/admin/manual/shortcuts-api).

| Tab | What it holds |
|---|---|
| **App keys** | The keys you gave to apps, each with its API and who answers it. **Set all to…** changes who answers for several at once. |
| **Who answers** (`?tab=routing`) | One row per API with its own switch and who answers it: a subscription or the provider's API key. Below it the standard models and the switch for all API traffic. |
| **Provider keys** (`?tab=provider-keys`) | API keys of your OpenAI, Anthropic, xAI and Moonshot AI accounts, used only where a provider answers. `#provider-openai` and so on open one provider. |

App keys are issued by this server; they are neither provider keys nor subscription sign-ins, which belong to [Accounts](/admin/manual/accounts).

- **Switch of one API:** `POST /admin/api/surfaces/{surface}` with `{ disabled }`. It is independent of the engine switch: it closes one address, whoever answers there. The Kimi API starts off.
- **Standard model:** answers when an app names no model, or one the subscription does not have. API: `GET/POST /admin/claude/settings`, `GET/POST /admin/grok/settings`, `GET/POST /admin/kimi/settings` with `default_model`. It does not touch what managed sessions start with. For Claude the API also stores `max_tokens` (256 to 200000), which no request uses.
- **Models apps may use** (Grok and Kimi Code): a model that is off disappears from the model list of every API that engine answers, and a request for it gets `403 model_disabled`. Managed sessions are not affected. API: `POST /admin/grok/models/{model}/toggle`, `POST /admin/kimi/models/{model}/toggle` with `{ enabled }`.

### All API traffic

**API traffic** at the end of **Who answers** stops everything: apps, hosts, agents and this console. Turning it off asks first, because sign-in stops too. The switch still works while the page stays open; without a session, `bin/install.sh api-traffic on` on the server turns traffic back on. API: `GET/POST /admin/api/state`; reading it always works for a signed-in session.

---

## Other places with fleet-wide settings

### People

`/people` manages the accounts that can sign in here. Reading needs `users.read`, changing `users.manage` (owner, admin).

- `GET /admin/users` lists them, `POST /admin/users` creates one with `{ username, password, access_level, name, email }`. A password needs at least 12 characters.
- `POST /admin/users/{id}` changes one, `DELETE /admin/users/{id}` deletes one. The last active owner or admin cannot be deleted.
- `POST /admin/users/wipe` deletes everyone except you (owner only).

### Agent rules

`/library/agent-rules` holds the instructions every managed agent gets. Hosts receive them as the `agents` block of `POST /sync/bootstrap`. [Agent rules](/admin/manual/instructions) describes the page.

- `GET /admin/agents` returns the served version and the history, `GET /admin/agents/versions/{id}` one version.
- `POST /admin/agents/compose` builds a preview from the modules and your own text, `POST /admin/agents/store` saves a new version, `POST /admin/agents/revert` returns to an earlier one, `DELETE /admin/agents/versions/{id}` deletes one.
- `POST /admin/agents/serve` chooses what hosts get: `latest`, or `locked` with a version id. `POST /admin/agents/retention` sets how many old versions are kept.
- `GET/POST /admin/agents/render` shows the document as one host receives it.
- `GET/POST /admin/agents-generation-mode`, `GET/POST /admin/response-verbosity` and `GET/POST /admin/address-form` hold the generation mode, the length of answers and the form of address.

### Skills

`/library?type=skills` lists the fleet's skills, served over MCP as `skill://{slug}`. API: `GET /admin/skills`, `GET /admin/skills/{slug}`, `POST /admin/skills/generate` (a new draft), `POST /admin/skills/assist` (a targeted edit), `POST /admin/skills/store`, `DELETE /admin/skills/{slug}`.

#### Skills imported from Matt Pocock's repository

**Import from a repository** in the menu of the Skills list can take over the skills of `https://github.com/mattpocock/skills`. It is **off by default** and contacts nobody while it is off. These are instructions from outside: read the repository before you switch it on, and especially before you let later versions reach the fleet by themselves.

- **Give them to the fleet** switches the import on. Every agent can then use the skills; here they stay read-only.
- **Update by itself** checks every six hours and is on when you first import. Off keeps the current version. A choice made while the import is off is kept.
- **Check now** beside **Last checked** asks at once, also while updating by itself is off.
- Switching the import on again first checks the copy the server kept. If it is complete, it is used without contacting GitHub; if not, the same commit is fetched again.
- Switching it off takes the skills out of the fleet at once. The server keeps its copy for the next time, and other skills are untouched.

A check resolves `main` to one commit, takes exactly the paths listed in the repository's `.claude-plugin/plugin.json` under its two skill folders, and goes live only when every manifest, file, checksum and the MIT license text are valid. Otherwise the previous version stays. Each skill carries its origin (`source_type: github:mattpocock/skills`, path, commit, `source_license: MIT`) and the license text as `LICENSE.mattpocock` (MIT License, Copyright (c) 2026 Matt Pocock). Agents use a skill the author marked with `disable-model-invocation: true` only when asked to; its page says so, and their list marks it "[Explicit user invocation only]".

Agents read a skill at `skill://<slug>` and its files at `skill://<slug>/<path>`. Grok and Kimi Code hosts also keep a full copy in that engine's own `skills` folder; Claude hosts keep one in `~/.claude/skills/<slug>/` only while the fleet's MCP server is not available to them. Codex hosts get a short entry per skill in `~/.agents/skills/`, which reads the content live. The wrapper checks every file of such a copy against its checksum, replaces a damaged one at the next sync, and deletes only folders the fleet put there.

- `GET /admin/skill-sources/mattpocock` returns `{source,repository,ref,enabled,auto_update,status,revision,upstream_version,skill_count,file_count,last_checked_at,last_synced_at,last_error}` to every role; `status` is `disabled`, `ok` or `error`.
- `POST /admin/skill-sources/mattpocock` (owner, admin) takes `{enabled?,auto_update?}`, at least one of them, and `POST /admin/skill-sources/mattpocock/refresh` checks now. Both return the same state.

### Memories, secrets, projects and the other modules

Each has its own page and article: [Memories](/admin/manual/memories), [Secrets](/admin/manual/secrets), [Projects](/admin/manual/projects) (on or off with `GET/POST /admin/projects/state`), [Git merges](/admin/manual/git-director), [Shared files](/admin/manual/transfers), [Messaging](/admin/manual/agent-messaging), [Plans](/admin/manual/plans) and [Workflows](/admin/manual/workflows).

---

## Environment variables (deployment only)

The server reads these when it starts. The console cannot change them; set them in the deployment (`.env` file, Docker environment, systemd unit).

| Variable | Description |
|---|---|
| `AUTH_ENCRYPTION_KEY` or `ENCRYPTION_ACTIVE_KEY` | One of them is required: the key that encrypts stored credentials. Without it they cannot be read. |
| `ENCRYPTION_KEYS`, `ENCRYPTION_ACTIVE_KID` | Several keys at once, for changing the key. |
| `AUTH_RUNNER_URL`, `AUTH_RUNNER_SHARED_SECRET` | The runner that checks sign-ins. |
| `MCP_OPERATOR_TOKEN` | Gives an MCP caller operator rights. |
| `MCP_FS_ROOT` | Turns on the `fs_*` MCP tools, limited to this folder. |
| `TRUST_X_FORWARDED`, `TRUSTED_PROXY_CIDRS` | Whether `X-Forwarded-*` headers count, and from which proxies. |
| `DEFAULT_HOST_ENGINES` | Engines a new host gets (default: `codex`). |
| `SMTP_*` | Sending email. |
| `ADMIN_WEBAUTHN_RP_ID`, `ADMIN_WEBAUTHN_ORIGIN` | Sign-in with passkeys. |
| `PUBLIC_BASE_URL`, `CODEX_SYNC_BASE_URL` | The addresses hosts and browsers use. |
| `INSTALLATION_ID`, `DATA_ROOT` | Identity of this installation and its data folder. |

---

## Source references

- frontend/src/routes/(access)/settings/+page.svelte (menu page and the four fleet groups)
- frontend/src/lib/components/settings/SettingsIndex.svelte, frontend/src/lib/components/settings/settings-status.ts (how each page stands), frontend/src/lib/components/settings/settings-search.ts (Find a setting)
- frontend/src/lib/components/settings/settings-anchors.ts (which group holds a row)
- frontend/src/lib/components/policies/TogglePolicy.svelte (the switches on Hosts and Agents)
- frontend/src/lib/components/policies/CleanupPolicy.svelte (Removal of inactive hosts)
- frontend/src/lib/components/policies/AuthorizationPolicy.svelte (Role checks)
- frontend/src/lib/components/policies/HousekeepingRule.svelte (Agent sessions on the hosts)
- frontend/src/lib/components/policies/ServerRetention.svelte (Server history)
- frontend/src/lib/components/settings/WrapperRolloutSection.svelte (New host-agent versions)
- frontend/src/lib/components/settings/RtkSettings.svelte (Command output filtering)
- frontend/src/lib/components/settings/SpeechInputSettings.svelte (Speech input)
- frontend/src/lib/components/engines/EngineSection.svelte (one engine's page)
- frontend/src/lib/components/settings/ClaudeFleetSettings.svelte (Claude options)
- frontend/src/lib/components/settings/QuotasSection.svelte (Usage limits)
- frontend/src/lib/components/api-keys/RoutingPanel.svelte (Who answers)
- frontend/src/lib/components/api-keys/StandardModelRow.svelte (standard models and models apps may use)
- frontend/src/lib/components/provider-keys/ProviderKeysPanel.svelte (Provider keys)
- frontend/src/lib/components/library/SkillSourceSheet.svelte (skills import)
- frontend/src/lib/legacy-admin-routes.ts (old addresses)
- api/src/routes/admin/settings/index.ts (settings API)
- api/src/routes/admin/engines/index.ts (engine switches and removal)
- api/src/routes/admin/config/index.ts (agent rules, skills, client configuration)
- api/src/routes/admin/users/index.ts (People)
- api/src/security/capabilities.ts (roles and capabilities)
- api/src/services/engine-switch.ts, api/src/services/engine-destroy.ts (suspending and removing an engine)
- api/src/services/reverse-dns.ts, api/src/services/host-auth.ts (the DNS check)
- api/src/services/host-lifecycle.ts (inactive hosts and their preview)
- api/src/services/model-defaults.ts, api/src/services/client-versions.ts (default models, version pins)
- api/src/services/mattpocock-skills.ts (skills import)
- api/src/env.ts (environment variables)
- wrappers/cxx/internal/launchupdate/launchupdate.go (updates at a session start)
