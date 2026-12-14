---
title: Dashboard
summary: The Overview page: Needs you, the fleet band, quota by engine, credential check and engine installs, plus refresh recovery.
section: Admin workspace
order: 110
sources: api/src/routes/admin/overview/index.ts, api/src/routes/admin/setup/index.ts, api/src/services/setup-status.ts, api/src/services/setup-wizard.ts, api/src/services/chatgpt-usage.ts, api/src/services/dashboard-stats.ts, api/src/services/runner-proxy.ts, api/src/services/runner-validation.ts, api/src/db/schema.ts, frontend/src/routes/dashboard/+page.svelte, frontend/src/lib/components/dashboard/NeedsYou.svelte, frontend/src/lib/components/dashboard/needs-you.ts, frontend/src/lib/components/dashboard/OnboardingNotice.svelte, frontend/src/lib/api/setup.ts, frontend/src/lib/components/dashboard/FleetStrip.svelte, frontend/src/lib/components/dashboard/EngineQuota.svelte, frontend/src/lib/components/dashboard/overview.ts, frontend/src/lib/components/dashboard/account-usage.ts, frontend/src/lib/components/accounts/account-state.ts, api/src/services/account-switch.ts, frontend/src/lib/components/dashboard/EngineTable.svelte, frontend/src/lib/components/dashboard/RunnerStatus.svelte, frontend/src/lib/nav.ts, frontend/src/lib/api/overview.ts, frontend/src/lib/api/runner.ts
---

# Dashboard

The **Overview** page (`/dashboard`, the first entry of the sidebar) is one page without tabs, read top to bottom: **Needs you** (what waits on you), **Fleet** (whether hosts, agents, accounts and credential check are healthy), **Quota by engine** (how much quota each engine has left and whether the pace fits), then **Credential check** and **Engine installs** as reference. Every part links to the page that owns it; per-account detail lives on [Accounts](accounts). The header actions are **Refresh**, which reloads everything the page shows, and **Add host**. Host credential and version problems are not repeated here; they live on [Hosts](/admin/manual/hosts).

Links from before the redesign still work: `?tab=runner` scrolls to Credential check, `?tab=engines` to Engine installs and `?tab=provider` to Quota by engine.

## Needs you

**Needs you** sits above everything else and lists, in this order, at most six things waiting on you, each with a count and a link to the page that owns it: hosts waiting for an answer to an access request (opens the access box on Hosts; when it is the only one, the row itself offers **Allow for 8 hours** and **Deny access**, which asks first with the same words), agents that need you (Agents; a question, a blocker or a notice; when one agent asks a short question with up to three choices, the row offers them as buttons), engines that fail the credential check (Credential check below), accounts whose sign-in needs attention (Accounts, on the tab of the first engine listed; a sign-in is needed or it failed; an account being removed is not counted), Claude banked resets the server advises using now or in their window (Accounts; a reset that would only expire is not listed, because one the pool does not need lapses without harm), and stopped sessions you can resume (Accounts). Each count uses the same rule as the page it links to; accounts and the runner count only switched-on engines, as their pages do. A row needs the read capability of its page; without it the row is left out rather than shown as zero. When nothing is pending the section says so in one line. When a signal cannot be read, the section names it and offers **Retry** instead of calling the fleet calm. Version drift and stale credentials are not listed; they live on [Hosts](/admin/manual/hosts). An account near quota is not listed either: it waits on its reset, and **Quota by engine** below and [Accounts](/admin/manual/accounts) show it. Neither is an account that got its quota back before its scheduled reset; Accounts marks that "reset early" for a day. Unclaimed feedback reports are on the top bar and under Activity › Feedback. Open access is not listed: it closes by itself, and Hosts shows it as plain status. When every read of the page fails, the Overview says so once, names the cause and offers one **Retry** for all of it.

## Fleet

One strip of four figures, after quota, each answering one question in ink and linking to its owner; what needs you is said once, above, in the verdict and Needs you. A figure you lack the read capability for is left out; one still loading shows a placeholder, one that failed shows “—” with one line naming it and **Retry** (never 0), and one whose refresh failed keeps its last value with a note.

- **Hosts**: how many hosts are registered, how many are online now and how many are offline, and how many need attention by the Hosts page's own rule (links to `/hosts?status=attention`).
- **Agents**: live agent sessions, how many of them are working a turn and how many are idle, and how many need you. With agent sessions switched off the cell says so and links to the setting.
- **Accounts**: accounts of switched-on engines (*stored accounts* while the engine state is still unknown), how many are usable, how many are paused or being removed, and how many sign-ins need attention.
- **Credential check**: of the switched-on engines the runner has checked, how many pass, and when it last checked; engines it has not checked yet are named beside the figure, never counted as failures ("0 of 1 checked engine passes the credential check · 3 not checked yet"). Before any check the cell says *Not checked yet* instead of a figure. When the runner cannot verify, the cell says so in words instead of a figure, with the consequence underneath (*New credentials cannot be stored*): *Not configured* (no runner URL is set; a warning, because credentials already checked keep serving) or *Unavailable* (the runner is configured but cannot run; a failure). *No status reported* means the server sent no runner state at all. The heading jumps to the Credential check section.

A figure is never coloured. Only the last line of a cell takes a warning or failure colour, and only when something needs doing; on Hosts that line opens the list filtered to the hosts that need attention.

## Active Clients

The **Agents** page (`/agents`, previously Active Clients; its Chats / Remote sessions / Graph switch also covers the old Topology page) is its own destination under *Operate*; the full reference — presence states, its agent-session switch, roles, and the wrapper side — is in [Agents and agent sessions](/admin/manual/agent-portal). In short: open its Chats view for the session directory across Codex, Claude, Grok, and Kimi Code. The
summary counts distinguish online clients, outstanding attention, offline
clients, and recently ended history. Search by host, user, task, branch, or
working directory, then filter by engine and state. Selecting a client opens
its work details, heartbeat and relay timestamps, and permitted timeline.

**Online** means the wrapper recently contacted the server. **Listening** means
its instruction relay is open; **Working** means it accepted an instruction.
**Not listening** means the local CLI is running with its remote relay closed;
run `#afk` in that local session before sending portal input. Offline means current work is unconfirmed, not
that the local engine has necessarily stopped. Revoked or expired credentials
and disabled engines also make a client unavailable.

Status checks run every 15 seconds and use the server's clock. During an outage,
the last known clients and per-session drafts stay visible, with a retry action;
refresh status before sending. Reconnected timelines catch up automatically and
preserve your position when you are reading older messages. The detail pane
shows whether its timeline stream is live or reconnecting. A send that cannot
be confirmed keeps its draft and original question; retry confirms that same
request rather than creating a duplicate. Only the current question has active
answer buttons. On a phone, **Clients** returns from the detail pane to the directory.

A prominent **Needs you** banner above the composer shows current attention and
unanswered questions, with reply controls while the client can receive them.
It disappears when the authoritative client snapshot confirms there is no
outstanding notice or question. Resolving a notice does not answer a question.
Historical attention and resolution events remain stored but no longer appear
as status strips in the conversation.

Sending and closing require the appropriate admin capability. **Ask to close**
needs a reachable relay; **Force close** ends the recorded session even when its
client is offline, but does not kill a remote native process. Completed history
remains readable until the configured retention period expires.

## Data sources

- **Overview** — `GET /admin/overview` (registered in `api/src/routes/admin/overview/index.ts`, alongside `/admin/logs`, `/admin/runner/*`, and `/admin/toasts` — other admin route groups such as hosts, settings, config, auth, and users are registered from sibling files under `api/src/routes/admin/`) returns host totals, versions, quota settings, and the cached ChatGPT summary.
- **Quota by engine** — reads `GET /admin/accounts` (grouped per engine in the browser) and `GET /admin/accounts/pace`. The fleet band reads `GET /admin/hosts`, `GET /admin/insecure-approvals/pending`, `GET /admin/agent-sessions`, `GET /admin/accounts` and `GET /admin/runner`, the same queries their owning pages run. `ChatGptUsageService` (`api/src/services/chatgpt-usage.ts`) reads canonical Codex auth and stores the ChatGPT quota snapshots behind those windows.
- **Claude usage** — Claude Code's statusline supplies new usage while the client runs. Hosts push it through `POST /claude/usage/report`, and no admin endpoint exposes the raw snapshot; the Overview no longer renders a separate Claude usage card.

## Overview endpoint

`GET /admin/overview` returns: host count (`totals.hosts`), the reported-install buckets under `version_distribution.install`, `last_refresh`, `avg_refresh_age_days`, version summaries for the codex, claude, grok and kimi engines, a `chatgpt_usage` snapshot and `chatgpt_usage_summary`, and a full set of settings flags (quota thresholds, theme, retention policy, client version lock, and others).

## Setup resume card

`OnboardingNotice` sits on the Overview page right below Needs you, above the fleet band, while first-run setup is unfinished. It reads `GET /admin/setup/status` (via `setupStatusQuery()`, polled every 30 s) and renders when **both** of these hold:

- the wizard is neither completed nor dismissed (`wizard.completed_at` and `wizard.dismissed_at` are both null), **and**
- at least one `next_actions` entry is still incomplete.

It also renders whenever the `fleet_defaults` action is open, even after the wizard was dismissed or completed. Each open action links to its `href`. The notice titles itself *Resume setup* once `wizard.last_step` exists (*Finish setting up* before that); its button (**Resume setup**, or **Open the setup wizard** before the wizard was started) opens the first incomplete step. `next_actions` include `fleet_defaults` while no Codex `client_config_documents` row exists, so the notice cannot disappear with MCP still off. Separately, the layout sends a signed-in admin to `/setup` once per browser session while the same two conditions hold. **Dismiss** (shown only while the wizard is unfinished) posts `{dismissed: true}` to `POST /admin/setup/wizard` and hides the notice for good, unless `fleet_defaults` is still open — half the wizard is opt-ins, and declining every optional module is a finished answer, not an unfinished checklist.

Note that `setup_complete` on the same response is only `criticalComplete && ownerCreated`, so it is true from step two of nine; it is not what this notice keys on.

## Engine installs

The **Engine installs** table has one row per switched-on engine. **Hosts with it installed** is `N of M (pct%)` from `version_distribution.engine_counts` (a multi-engine host counts once in each engine); a response without it falls back to `both + codex_only` for Codex and `both + claude_only` for Claude, and a missing figure reads *No data* rather than an invented zero. **Latest version** is the latest upstream release (Codex from GitHub releases, Claude Code and Grok Build from npm; the Grok package is `@xai-official/grok`) from 1-hour-cached upstream lookups refreshed as a side effect of loading `/admin/overview`. Their age is said once under the table ("Releases checked 12 min ago", the oldest of `versions.cdx_version_checked_at` / `versions.claude_version_checked_at` / `versions.grok_version_checked_at` for the shown engines); a row whose lookup is failing adds "stale, checked …". It is **not** the installed version. Which engines are switched on is set on Engines; **Configure engines** opens it. Concrete installed client versions come from the host-reported `version_distribution`; policy aliases such as `latest` are never presented as installed versions.

The counts describe installation coverage, not host health, successful authentication, or current connectivity.

## Quota by engine

One row per switched-on engine, each engine's accounts judged as one pool the way Accounts judges them (**Open Accounts** lists every account; the engine name opens its tab). An engine without accounts says so and links to add one. From 1280 px wide it is a table; below that each engine is a block with the same parts (engine and logins, the two bars, next reset and pace).

- **Logins**: "2 of 2 OK" in plain text while the logins are fine; a badge only for a problem ("1 login needs attention", "No usable account", or "1 not usable as a switch target" for an idle account whose access token expired, which links to its Accounts tab where **Verify** proves it). A sign-in that is only not checked yet stays in the plain count, because the server checks it by itself.
- **5-hour** and **Weekly**: one bar each, the mean of the usable accounts that report the window, with "avg of N" (or "avg of 1 of 2" when one account has no reading: an unmeasured account is not 0%). The line in a bar marks how far the window has run. Bars stay blue unless you have to act before the reset: they take warning colours only when no account of the engine has room left (**At limit**, or **No account has room** for a pool) or when the forecast says the engine runs out before the reset (**Runs out before the reset**: no account has headroom and the pace is *Too hot*). An engine near quota that lasts until the reset says **Near quota** in plain grey words, and its pace explains it once: *Resets before it runs out*. Near quota is never a **Needs you** row. Grok's billing period sits in the long column with its word (Weekly, Monthly or Billing period); Kimi Code's monthly windows are one caption under the weekly bar ("Monthly: total 24% · code 18%"). A reading that is the last known one says how old it is. An engine with no bar says why: *No usable account*, *Quota not reported*, *No quota windows reported* or *No reading yet*.
- **Next reset**: when an account of the engine gets quota back first, in compact words ("in 2 d 13 h"), and which account; the weekly (or billing-period) reset first, else the 5-hour one. Every enabled account counts, also one that waits for a sign-in. Kimi Code's reset comes from its pool window and is not named.
- **Pace**: the server's verdict as a word (*Room to spare*, *On course*, *Too hot*, *Usage unavailable*, in plain words: a hot pace settles at the reset) with the rest of its headline ("dry in 2 d 17 h"), linking to the engine's pace panel on Accounts, which has the full sentence and the per-account breakdown. An engine the server does not pace shows a dash. Pace loads on its own: a failure says so with **Retry** and never hides the bars, and a failed refresh keeps the last verdicts under a quiet grey note with **Retry quota pace** (not an alert: the next refresh repairs it). Pace is never counted in Needs you.

Per-account plans, usage, reading ages, pace marks and the points that would expire unused are on [Accounts](accounts). Usage is scored as in the distribution policy: the higher of the short and weekly window, a window whose reset has passed counts as no reading, a PayG/unlimited account counts as unused and an account blocked by an emulated budget as full.

What chatgpt.com returns is not fixed: on 2026-07-11 it dropped the normal lane's 5-hour window and moved the weekly one into `primary_window`, leaving `secondary_window` null. That is why nothing here is keyed to a slot's usual meaning; a window is labelled from its own `limit_seconds`, and one of unknown length reads "Short window". Claude windows come from the latest host report (run `clx` to produce new reports).

## Credential check

The **Credential check** section (the verification runner, `#runner`; it checks a stored credential with the provider, which is a different thing from an account's *Sign-in* state in Accounts) reads `GET /admin/runner` and lists one line for each switched-on engine; each engine's runner health is recorded independently. A line contains the engine, its credential check status (*OK* in plain text; a badge only for *Failed* or a running check), when it was last checked, and a **⋯** menu with **Check {engine} now**. One **Run credential check** button above the list checks every switched-on engine, one after the other. A verdict always carries its age ("OK · Checked 15 min ago"); an engine with no dated check reads **Not checked yet**, never "OK · Never checked". The last successful verification is named only when it is not that last check, so a healthy line reads "OK · Checked 15 min ago"; a failing line adds "last success …" or "no success recorded" and the reported failure detail. **Not checked yet** represents an idle engine. An engine line describes its account pool: it stays *OK* while any enabled account holds a verified login, so pausing or removing the first account you added does not change it while other accounts keep serving.

A ready runner has no status line of its own; the Fleet band above already says how many engines verify. When the runner cannot verify, one line above the list says why: **Not configured** (`AUTH_RUNNER_URL` is not set) or **Unavailable** (for example a missing shared secret), each with "New credentials cannot be stored; credentials already checked keep serving" and the server's reason. **Run credential check** and the per-engine menu items are disabled until the runner is ready.

A check covers the same login the line describes: the original (first) login while it is verified, otherwise the newest verified login on an enabled account. Use **Verify** on the Accounts page to check one particular account. Codex calls `POST /admin/runner/run`, Claude `POST /admin/runner/run-claude`, Grok `POST /admin/runner/run-grok` and Kimi Code `POST /admin/runner/run-kimi`. While one of these requests runs, its line shows **Running**, the section button reads **Checking…**, and every check is disabled to prevent overlapping manual checks from this page. Completion refreshes runner state. If status cannot refresh, the last result stays visible with a **Stale** badge and **Retry runner state**; verification buttons remain disabled until state can be read successfully.

## Refresh

**Refresh** in the page header reloads the fleet snapshot, provider accounts, runner state, engine switches, hosts, agent sessions and quota pace together. There are no per-card refresh buttons any more, and no global dashboard refresh shortcut.

Failed first loads show an error and a retry control rather than a successful zero reading. Failed background refreshes retain the last received overview, accounts, or runner snapshot with a warning. Use the affected section's retry control (for example **Retry**, **Retry quota pace** or **Retry runner state**) to recover. With every engine switched off, the page shows one *All engines are disabled fleet-wide* notice with **Configure engines** instead of the quota, verification and install sections.

## Host management

**Add host** in the Overview header opens the Add host form on the Hosts page (`/hosts`; the former *Register host* wording is gone and `/hosts/new` redirects to the form). The audit trail is under **Activity** (`/activity`). **Quick VM** is available on Hosts, beside Add host, and through the command palette; it creates an untrusted `tmp-*` host (one that gets credentials only while its access is open) via `POST /admin/hosts/quick-register`.

## Source references

- api/src/routes/admin/overview/index.ts (`/admin/overview`, `/admin/logs`, `/admin/runner/*`, `/admin/toasts`)
- api/src/services/chatgpt-usage.ts (quota fetch and cache)
- api/src/services/dashboard-stats.ts (recent/latest `logs` rows)
- api/src/services/runner-proxy.ts, api/src/services/runner-validation.ts (`/admin/runner*` over the account pool: `resolvePooledCanonicalPayload`)
- api/src/db/schema.ts (`chatgpt_usage_snapshots`, `logs`)
- frontend/src/routes/dashboard/+page.svelte (Overview layout and legacy `?tab=` links)
- frontend/src/lib/components/dashboard/NeedsYou.svelte, frontend/src/lib/components/dashboard/needs-you.ts (Needs you list and its rules)
- frontend/src/lib/components/dashboard/OnboardingNotice.svelte (setup resume notice)
- frontend/src/lib/api/setup.ts (`setupStatusQuery`, wizard mutation, `invalidateSetup`)
- api/src/services/setup-status.ts, api/src/services/setup-wizard.ts (checks, next actions, progress blob)
- frontend/src/lib/components/dashboard/FleetStrip.svelte (fleet strip)
- frontend/src/lib/components/dashboard/EngineQuota.svelte, frontend/src/lib/components/dashboard/overview.ts, frontend/src/lib/components/dashboard/account-usage.ts (Quota by engine: `poolQuotaRows`, windows, resets, logins, pace headline)
- frontend/src/lib/components/accounts/account-state.ts (`enginePools`, `poolResets`, `nearQuotaCounted`: the pool-aware near-quota rule)
- api/src/services/account-switch.ts (`poolPosition`: the pool score shared with live switching and `GET /admin/accounts`)
- frontend/src/lib/components/dashboard/EngineTable.svelte (Engine installs)
- frontend/src/lib/components/dashboard/RunnerStatus.svelte (Credential check)
- frontend/src/lib/nav.ts (Overview entry in the sidebar)
- frontend/src/lib/api/overview.ts, frontend/src/lib/api/runner.ts (query/mutation builders + response shapes)

## Claude login expiry

The Claude row of the **Credential check** section warns when the fleet login expires within three days and shows its exact UTC expiry. A successful verification can appear alongside this warning: the credential can work now while approaching expiry. The countdown remains available when the runner is unconfigured; missing expiry metadata is shown as unknown. After expiry the row says **Claude login expired**; the expiry is also visible on the Accounts page.

Run `/login` inside Claude launched through `clx`. Existing credential synchronization uploads and verifies the renewed login. The Overview clears the warning once the renewal becomes canonical: the server publishes the change and the page re-reads runner state (it does not poll). The warning itself does not refresh credentials or block requests.

## Kimi Code

Kimi Code reports 5-hour, optional weekly, monthly total and monthly code windows; the Overview draws the first two as bars and the monthly ones as one caption, Accounts shows each with its reset. Missing readings are unknown; a failed refresh preserves its dated last reading. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
