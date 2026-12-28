---
title: Overview
summary: What needs you, how much quota each engine has left, who is working now and how the fleet stands, with the credential check and what to do when something does not load.
section: Work
order: 110
sources: api/src/routes/admin/overview/index.ts, api/src/routes/admin/setup/index.ts, api/src/services/setup-status.ts, api/src/services/setup-wizard.ts, api/src/services/chatgpt-usage.ts, api/src/services/dashboard-stats.ts, api/src/services/runner-proxy.ts, api/src/services/runner-validation.ts, api/src/db/schema.ts, frontend/src/routes/dashboard/+page.svelte, frontend/src/lib/components/dashboard/NeedsYou.svelte, frontend/src/lib/components/dashboard/needs-you.ts, frontend/src/lib/components/dashboard/EngineQuota.svelte, frontend/src/lib/components/dashboard/overview.ts, frontend/src/lib/components/dashboard/account-usage.ts, frontend/src/lib/components/accounts/account-state.ts, api/src/services/account-switch.ts, frontend/src/lib/components/accounts/PaceSparkline.svelte, frontend/src/lib/components/dashboard/WorkingNow.svelte, frontend/src/lib/components/dashboard/FleetStrip.svelte, frontend/src/lib/components/dashboard/FleetRow.svelte, frontend/src/lib/components/dashboard/RunnerStatus.svelte, frontend/src/lib/components/dashboard/OnboardingNotice.svelte, frontend/src/lib/components/dashboard/CapacityNotice.svelte, frontend/src/lib/components/settings/EngineVersionSection.svelte, frontend/src/lib/nav.ts, frontend/src/lib/api/overview.ts, frontend/src/lib/api/runner.ts, frontend/src/lib/api/setup.ts
---

The **Overview** (`/dashboard`) is the page to open first. The sentence under the title says how things stand. Below it come what needs you, how much quota each engine has left, who is working now and how the fleet is doing. Every part opens the page that owns it.

The page keeps itself up to date. Only while live updates are missing does it show a round arrow: it reads everything again and tells you when that was last done. As long as there is no host, **Add host** opens the form on [Hosts](hosts); you see it if your role may add hosts.

## Needs you

One row for each kind of thing that waits for you, in this order:

| What waits | Where you deal with it |
|---|---|
| Hosts asking for access | the access requests on [Hosts](hosts) |
| Agents with a question, a blocker or a notice | [Agents](agent-portal) |
| Project questions and decisions for you | [Projects](projects) → Questions |
| Work that lost its transcript and needs your approval for a fresh start | [Messaging](agent-messaging), filtered to that work |
| A credential check that is set up but cannot run | *Credential check*, further down |
| Account sign-ins that ran out or failed | [Accounts](accounts); a single one opens its renewal |
| App keys whose requests this server refuses | [API keys](shortcuts-api), where the reason stands |
| Claude banked resets worth using now, or in their window | Accounts, Claude |
| Sessions that stopped at a usage limit and wait for a resume | Accounts, stopped sessions |
| Wake-ups that stay stuck until you act | Wake-ups |

To act you need `hosts.activate_insecure` for access requests, `agent_portal.manage` for agents, `projects.participate` for project questions, `settings.manage` for the credential check, `auth.login` for sign-ins and banked resets, `keys.manage` for app keys, and `agent_messaging.manage` for the rest.

A wake-up is stuck when it was stopped after repeated failed recoveries, or when its own host or session blocks it at every due time.

Three kinds can be answered in the row itself:

- **One access request**: **Allow for 8 hours**, or **Deny access**, which asks first.
- **One agent with a short question and up to three choices**: the choices are buttons. This also needs the permission to read conversations (`agent_portal.reveal_transcript`).
- **One project question with up to three choices**: the row says who asks and what, and the choices are buttons. With several questions it names the newest and opens the list.

What you may see but not act on stands under the list in grey, for example "1 agent is waiting for an operator". It is not counted. A kind the server refuses to show you is named as well.

These are not listed, because they do not wait for a person: an account near its quota, a banked reset that would only expire, open access (it closes by itself), old versions and missing credentials on a host, and feedback reports nobody has taken yet.

When nothing waits the page says so. If an engine uses its quota too fast, the line names it and points to **Usage**.

## Usage

One row for each engine that is switched on. All accounts of an engine count as one pool, as on [Accounts](accounts). Click the row to open them.

- **5-hour** and **Weekly**: how much is used, as the average of the usable accounts. Where they differ, the fullest one is named below, for example "average of 3 · highest 95% (Build)". Grok may have a *Monthly* figure or a *Billing period* instead; Kimi Code's monthly windows stand below its weekly one. "average of 2 of 3" means that one account has not reported. It is left out, not counted as unused.
- **Next reset**: when an account of the engine gets quota back first, and which one.
- **Pace**: whether the pool lasts at the present speed. *Room to spare*, *On course* and *Tight* are information. *Too hot* means that every account is full within 24 hours or before the next weekly reset; the row then says what to do. Click it for the full forecast.

A bar changes colour only when you have to act before the reset: no account has room left, or the engine runs out first. **Near quota** in grey means that the engine is nearly full but gets its quota back in time.

A row without figures says why: *No usable account*, *Quota not reported*, *No quota windows reported* or *No reading yet*. "Last known, read …" marks an old reading. A sign-in problem stands under the engine's name.

If every engine is switched off, one notice replaces the rows; **Configure engines** opens [Engines](settings).

## Working now

The live agents in the middle of a turn, the longest running first, at most six, each with what it said last. Without the permission to read conversations you see its task instead. Click one to open its conversation. Agents that wait for you stand under *Needs you* instead. The list is there only while agent sessions are switched on.

## Fleet

- **Hosts online**: hosts connected right now, of all registered ones.
- **Online agents working**: agents in a turn, of all that are online. While agent sessions are off, the row links to the setting.
- **Accounts usable**: accounts of the engines that are switched on.
- **Credential check**: see below.

A figure your role may not read is left out. A figure that could not be read shows "—", never 0.

### Credential check

The credential check is the service that tests a provider sign-in before the server stores it.

| It says | Meaning |
|---|---|
| **Ready** | New sign-ins are tested and stored. |
| **Not configured** | No check service is set up (`AUTH_RUNNER_URL`). Sign-ins that were tested keep serving, but new ones cannot be stored. |
| **Unavailable** | A service is set up but cannot run. The server's reason stands below. This is also listed under *Needs you*. |
| **No status reported** | The server sent no state at all. |

The round arrow beside the word tests every switched-on engine, one after the other, and reports each result. It needs `auth.manage` and works only while the check is ready. The result of each account is on [Accounts](accounts), where you also renew a sign-in that failed.

## Notices

- **Finish setting up**, later **Resume setup**: the setup wizard is not finished. The notice lists the open steps, and its button opens the first one. **Dismiss** hides it for good.
- **Save fleet defaults**: no default model has been saved yet. Skills, memories, projects and secrets stay off on the hosts until you do, so this notice cannot be dismissed.
- **The server is running out of room for records**: past its limit the server refuses new records. The button opens [Settings → Retention](settings), where you switch on or shorten the clean-up.

While setup is unfinished and no host is registered yet, the console also opens `/setup` by itself, once per browser session.

## When something does not load

- A part that fails says so and has its own **Retry**. It keeps the last values it had.
- If nothing can be read, the page shows one message with the reason and one **Retry** for everything. What did load of *Needs you* stays above it.
- If a pace cannot be read, the usage figures still stand.

## Looking for something that used to be here?

- Which versions your hosts have installed: **Settings → Engines**, under *Version*.
- When a Claude sign-in runs out: on [Accounts](accounts), beside the account.
- Who changed what: [Activity](logs).

Old links still work: `?tab=runner` goes to the credential check, `?tab=provider` to Usage and `?tab=engines` to Engines.

## Endpoints behind this page

- `GET /admin/overview`: totals, versions, quota settings and the ChatGPT quota summary
- `GET /admin/accounts` and `GET /admin/accounts/pace`: usage, sign-ins and pace
- `GET /admin/hosts`, `GET /admin/insecure-approvals/pending` and `GET /admin/agent-sessions`: the fleet and what waits
- `GET /admin/runner`: the credential check; it is started with `POST /admin/runner/run` (Codex), `POST /admin/runner/run-claude`, `POST /admin/runner/run-grok` and `POST /admin/runner/run-kimi`
- `GET /admin/setup/status` and `POST /admin/setup/wizard`: the setup notice

`setup_complete` in the setup status only says that the critical checks pass and an owner exists. It is true from the second of nine steps on, so do not read it as "the wizard is finished".

## Source references

- api/src/routes/admin/overview/index.ts (`/admin/overview`, `/admin/logs`, `/admin/runner/*`, `/admin/toasts`)
- api/src/services/chatgpt-usage.ts (quota fetch and cache)
- api/src/services/dashboard-stats.ts (recent/latest `logs` rows)
- api/src/services/runner-proxy.ts, api/src/services/runner-validation.ts (`/admin/runner*` over the account pool)
- api/src/services/setup-status.ts, api/src/services/setup-wizard.ts (checks, next actions, progress)
- api/src/services/account-switch.ts (`poolPosition`: the pool score shared with live switching)
- api/src/db/schema.ts (`chatgpt_usage_snapshots`, `logs`)
- frontend/src/routes/dashboard/+page.svelte (page layout and old `?tab=` links)
- frontend/src/lib/components/dashboard/NeedsYou.svelte, frontend/src/lib/components/dashboard/needs-you.ts (*Needs you* and its rules)
- frontend/src/lib/components/dashboard/EngineQuota.svelte, frontend/src/lib/components/dashboard/overview.ts, frontend/src/lib/components/dashboard/account-usage.ts (*Usage*)
- frontend/src/lib/components/accounts/account-state.ts (`enginePools`: the pool and its near-quota rule)
- frontend/src/lib/components/accounts/PaceSparkline.svelte (the small pace picture)
- frontend/src/lib/components/dashboard/WorkingNow.svelte (*Working now*)
- frontend/src/lib/components/dashboard/FleetStrip.svelte, frontend/src/lib/components/dashboard/FleetRow.svelte (*Fleet*)
- frontend/src/lib/components/dashboard/RunnerStatus.svelte (*Credential check*)
- frontend/src/lib/components/dashboard/OnboardingNotice.svelte, frontend/src/lib/components/dashboard/CapacityNotice.svelte (notices)
- frontend/src/lib/components/settings/EngineVersionSection.svelte (installed versions, on Engines)
- frontend/src/lib/api/overview.ts, frontend/src/lib/api/runner.ts, frontend/src/lib/api/setup.ts (queries and mutations)
