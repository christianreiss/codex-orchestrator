---
title: Provider accounts
section: Fleet operations
order: 320
summary: Provider accounts per engine: adding and maintaining them, usage and assignments, quota pace, distribution policy and live switching.
sources: api/src/routes/admin/accounts/index.ts, api/src/routes/auth/index.ts, api/src/services/provider-accounts.ts, api/src/services/account-selection.ts, api/src/services/pooled-auth-store.ts, wrappers/cxx/internal/accountpool/context.go, frontend/src/routes/(providers)/accounts/+page.svelte, frontend/src/lib/components/accounts/AccountPolicy.svelte, frontend/src/lib/components/accounts/AccountScopes.svelte, frontend/src/lib/components/accounts/AccountSummary.svelte, frontend/src/lib/components/accounts/account-state.ts, frontend/src/lib/components/accounts/AccountRow.svelte, frontend/src/lib/components/accounts/PacePanel.svelte, api/src/services/account-login-health.ts, api/src/services/account-switch.ts, api/src/services/account-switch/pause.ts, wrappers/cxx/internal/accountgate/gate.go, frontend/src/lib/components/accounts/CredentialCheck.svelte
---

Grok Build (`cgx`) is supported alongside Codex, Claude and Kimi Code; see [Grok Build](cgx) for
subscription login, centralized renewal, native receiver, and gateway details.

Open **Providers → Accounts** (`/accounts`) to manage the provider credentials shared by your fleet. Each engine has its own pool: three Claude subscriptions work with clx even when there are no Codex accounts. cdx requires its own ChatGPT or OpenAI credentials. Each account is one row: **Account** (name, provider e-mail), **Status**, **5-hour**, **Weekly**, **Sessions** and the actions. The engine appears under the name of a single account and in the header of an engine group. Below 640 px each account is a stacked block instead of a table row.

The page reads top to bottom: the accounts, sessions stopped at a usage limit (one line when there are none), quota pace, active scopes, and the distribution policy last.

## Add and maintain accounts

Choose **Codex** or **Claude** (or another engine that is switched on), then **Add account**. Give it an optional name and upload native credentials through the same panel used during setup and host seeding. A live runner verification must succeed before credentials can be assigned. The command tab issues a one-time seed command; uploading directly lets you name the account immediately. The last tab shows the wrapper's own command, for example `clx accounts add`: run it on a secure host where that wrapper is installed, and it signs the new subscription in through an isolated login without touching the host's own login or running sessions (rename the account here afterwards). Every new account gets one quota reading right away, so its usage shows instead of "no reading yet"; a Claude account whose access token has already expired stays unread until a session reports.

### Sign in from the console

For Claude and Codex the panel's first tab is **Sign in here**: the server runs the vendor's own CLI login and you finish it in your browser, without a host. Press **Sign in to Claude** or **Sign in to ChatGPT**, open the sign-in page in a new tab (or copy the link), and approve. Claude then shows a code: paste it into **Sign-in code** and press **Complete sign-in**. Codex shows a one-time code to enter on the ChatGPT page; the console waits for your approval. The new credential counts only after the provider verifies it; the result names the account that was renewed, added, or (when the sign-in belongs to an account already in the pool) refreshed.

To renew an account's sign-in, press **Sign in…** on a row whose status is **Sign-in needed** or **Sign-in failed**, or use **Renew sign-in…** in its actions. The dialog's title names the provider sign-in to use ("Sign in as alice@example.com"). A renewal that signs in to another subscription changes nothing and says which account you signed in as. Closing the dialog keeps the sign-in running for 15 minutes: the row shows **Continue** and **Cancel**. Another admin's running sign-in is shown too, and you can cancel it but not continue it. Grok and Kimi Code read "not available yet" here; use Upload or the one-time command for them. The command palette (**Sign in to a provider account**, **Renew sign-in: …**) and the Overview's "Needs you" row lead to the same dialog.

An account is a subscription, not a login session. Client uploads with a known distinct provider identity can enroll another account automatically. Fresh opaque OAuth tokens reuse the sole account or the account assigned to that session/host; access/refresh lineage also matches known credentials. With multiple accounts and no assignment, an opaque upload needs **Replace credentials** on the intended account. Use **Add account** (upload or untargeted seed command) to explicitly enroll an additional opaque account.

**Rename** changes the operator label. **Verify** performs a live probe and then reads the account's quota at once (the toast says "Quota updated" or why it was not read; a Claude reading never spends the refresh token). **Pause** excludes the account from new session scopes while allowing active sessions and refreshes to finish; **Resume** makes verified credentials eligible again. **Remove** immediately stops new assignments and waits for active reservations to drain or expire, then clears the stored encrypted credential bodies and auth entries. A retired identity tombstone prevents old known credentials from silently enrolling again. Re-adding a retired identity requires an explicit administrative recovery in the database; the normal Add form does not undo retirement.

## Usage and assignments

Every account shows **one status**, from the server's sign-in check:

- **Sign-in OK** (green) only when the sign-in is proven: verified, with a valid access token, or checked recently.
- **Sign-in not checked**: verified once, but nothing has proven it in the last 30 minutes. It is not used as a switch target until a check proves it. Mostly this heals by itself: the server re-checks a new or stale sign-in, and a host that uses an account renews its token. So it is plain grey, with one exception: an idle account whose access token has expired. Nothing renews that one until a host uses it, so it shows in amber and the tab's summary says "Sign-in: 1 not usable as a switch target". **Verify** in the row's actions proves it now; if the provider refuses, it becomes Sign-in needed.
- **Sign-in needed**: the provider refused the refresh (a host reported it, or the refresh token expired).
- **Sign-in failed**: the verification probe failed.
- Also **Not verified yet** (grey: the first check follows by itself), **Paused**, **Usage limit reached**, **Engine off** and **Removing**. A drain adds a **Draining** badge. Drains have a weekly target: a Grok account can be drained when its limit is weekly, not when it is monthly.

Hover, focus or tap a status for its explanation and times. The chevron before the name opens a detail row of short facts: **Sign-in** (the state, whether it is a proven switch target, when it was last checked), **Now** (what the account is doing, a drain's reading and target, its pace, and the hosts its sessions run on), notes that only appear when they apply (a reset before schedule, an ended drain, unknown identity, a failed server read, emulated quota), **Plan** and **Tokens** (access and refresh expiry, last refresh). A normal state is explained by its tooltip in the row; a state that needs you, such as Sign-in needed or Cooldown, also says in one sentence what happens and what to do.

On Claude accounts the detail row lists **Banked resets**, the redeemable usage-limit resets Anthropic grants. Grants that read the same are one item ("3 × Fable reset") with when it expires and what the server advises: **Use now**, **Use** with the recommended hours (also drawn on a line from now to the expiry), **Keep**, **Keep until needed**, **Not needed by the pool** or **Not usable**. Hover, focus or tap the item's name for what it clears, each grant's title and exact end, and the reason for the advice. Spend one on claude.ai (Settings → Usage) or with `/limit-reset` in Claude Code; the console never spends one. The table's **Banked** column shows how many resets an account holds and, within 30 days, a grey "first expires in …". It turns amber only when the server advises spending one, and then names the advice ("Use now · until 14:00" or "Use" with the hours); the pace panel shows the same advice as its **Banked reset** line. An expiry alone is never amber: a reset the pool does not need lapses without harm. "Not checked yet" means no session has run on the account since resets are read, which is not the same as "None offered".

The 5-hour and Weekly columns show a bar, the percentage and when the window resets; on a phone, where the column headings are hidden, each bar is labelled with the same words (or the window's own name, such as Grok's Period). No reading is "—", never 0 %. A stale reading keeps its colour and says "last known · 43 h ago" under the bar. **Status** has two parts: the sign-in (OK, Sign-in needed, Sign-in failed, Sign-in not checked, Paused …) and what the account is doing: **Active** (sessions run on it; the row is slightly tinted, the tooltip and the detail row name the hosts and the number of sessions), **Cooldown** (at its limit or refused by the provider, until the reset in the tooltip) or **Draining**. An idle account shows only the sign-in part. The Overview's Provider usage table shows the same accounts and the same groups. A group header's averages describe the pool at a glance; they are never a quota of their own, and each account keeps its own windows.

The page has **one tab per engine** switched on fleet-wide (with only one engine switched on there is no tab row; its accounts stand alone), each with its number of accounts and a dot when a login of that engine needs attention. A tab holds that engine's accounts, quota pace, where its sessions run (Claude always, Codex, Grok and Kimi while their live switching is on) and distribution policy; the tab is kept in the address (`?engine=codex`), and without one Claude opens first when it has accounts. **Stopped sessions** sit above the tabs because they concern every engine. The search works within the tab.

Above the table a row of key figures sums up the engine: **Sign-ins** ("3 of 3 OK", with the names of any account that needs you right under it), the **Weekly avg** (the label's tooltip names the least-used account and how the average is counted), the **Next weekly reset** (with the account under it; the tooltip lists the reset order) and **Draining** while a drain runs. The row also carries the engine's **Credential check**: the server's check of the credential the engine serves with, as **OK**, **Failed** (in red, with the server's reason, such as which account failed, and when) or **Not checked yet**, and a refresh button, **Check Codex now** (or the tab's engine), to run it again, which needs `auth.manage`. If the check service itself is down or not configured, the line says so in grey; the Overview shows the service's state. On the Claude tab a sign-in that has expired (red) or expires within three days (amber) shows as **Sign-in expiry** with its account, and **Sign in as …** renews it here in the console.

An engine with more than one account is one group, always open on its tab. Its rows are ordered by the next weekly reset (for Grok the billing period), soonest first; paused accounts and accounts without a current reading come last. An account with a problem stays in its reset place and shows the problem in its Login column. Reset times read in words that get coarser with distance: "in 40 minutes", "in 8 hours 40 minutes", "in 1 day 14 hours", then whole days such as "in 4 days". Its header is one line: the engine, the number of accounts, one state (**N logins need attention** when a sign-in is needed or a login failed, **No usable account**, **N logins not checked**, **Pool near quota** only when every usable account is at 80% or more, otherwise **OK**), then the average weekly usage and the least-used account. Only accounts whose login is OK count as least used, and an account without a reading is not counted as zero. It then names when capacity comes back next: "Next weekly reset: Bay in 2 days", plus the next 5-hour reset where an account still has that window (hover the time for the exact local time). The info button beside it shows both averages with how many accounts report them, the order of all weekly resets ("Weekly resets: Bay in 2 days, Private in 5 days, Cod in 7 days.") and the distribution policy. A search leaves out accounts that do not match. An account still carrying the server's default name ("Claude", "Claude account") is shown by its login e-mail when one is known, otherwise as "Claude account #1", so it never reads like the provider itself; Rename shows the stored name.

An account at 80% or more on either window says **Near quota** in its status explanation (and sorts higher). When another enabled, verified account of the same engine is below 80% or has no reading yet, the explanation adds "other accounts of this engine have headroom", and the **near quota** count in the header leaves it out: work continues on the other accounts, as agents are advised. The count includes an engine's high accounts only when none of its usable accounts has headroom, or when the engine has a single usable account. Paused and unverified accounts never count as headroom.

At a new native CLI launch, cxx chooses a verified enabled account with lower quota utilization. Accounts within the policy band (Balanced) share work by active reservation count, then least recent assignment. An idle account without usable quota observations receives a bounded trial so native usage can become known. Existing hard-fail, warning and VIP controls still apply when all known accounts are exhausted.

Without a switch request the selected account stays fixed for that session (see Distribution policy below for live switching in Claude). Overlapping invocations sharing one native auth directory use the same account; balancing happens after that scope is idle. Heartbeats extend five-minute reservations, and normal exits release them. A crashed wrapper's reservation expires automatically. Routine sync and maintenance preserve the current account rather than rebalance. There is no manual host pinning and no cross-engine fallback.

Claude usage reports carry the account and session inherited from their native process, so a delayed report cannot be attributed to the next selected account. ChatGPT usage refreshes run separately for each enabled account. Historical unassigned readings remain separate from the pool.

## Quota pace

For each engine, **quota pace** says whether the pool's current burn rate fits the quota left before each account resets. At a glance:

- the verdict (**Room to spare**, **On course**, **Tight**, **Too hot** or **Usage unavailable**) and a short headline such as "52 points expire unused" or "dry in 2 d 17 h". **Too hot** means the pool runs dry within 24 hours or before the engine's next weekly reset, so you have to act; it is shown as a warning. **Tight** means it runs dry later, after an account has refilled; the next readings may still change that, so it is plain information;
- for Too hot and Tight, what to do, always visible: spend a banked reset when one is worth it, run about N fewer agents, or add an account;
- the chart, always shown: each account and the pool average from 7 days back to 7 days ahead, with every reset;
- one row of figures under it: **Pace now** (points per hour; its tooltip says how it was measured, the last hour and the server's full sentence), **Target** (the shaded band is the pool rate that uses everything that expires without running dry, the tick is the current pace), **Expires unused** (the points per account listed under it), **Pool empty** (each empty span listed under it) and **Room now (5 h)**.

**Low confidence** is shown beside the headline, and a policy that is not Expiring first is named in one line under the figures. The help button beside the section title explains how it is calculated. Without a chart its legend is missing, so older and not-counted readings are listed under the figures. Without a reading nothing is drawn and the figures show "—".

## Distribution policy and live switching

The **distribution policy** sits right under the key figures of each engine. It decides which account new sessions use and when running sessions move. The saved policy is one row of labels and values (Mode Automatic, Strategy Expiring first, Limits 95 / 100 %, Use up 24 h before reset, Dwell 15 min, …); **Edit policy** opens the form in a side panel. Changes need **Save policy**; nothing applies before it, closing the panel with unsaved edits asks whether to discard them, and a background refresh does not overwrite them.

- **Mode.** **Automatic** (default): the server picks the account and requests switches. **Manual**: no automatic switches; new sessions still start on the account with the most headroom, and moving a running scope is an explicit action.
- **Strategy** (automatic only). **Balanced** raises the accounts together: a running scope only moves when its account is further ahead of the least-used account than the band, **Tight** 10, **Normal** 20 (default) or **Loose** 30 percentage points. **Exhaust** uses account 1 while it is below **Prefer below** (default 90 %), then the next one; only when every account is past that does work continue up to **Use up to** (default 99 %). **Expiring first** uses the same two values, but takes the accounts in the order of their weekly resets: the one that resets soonest first, a freshly reset one last. "Use up to" cannot be below "Prefer below". The fleet-wide warnings and refusals follow the **Limit percent** under **Usage limits**, which links back here.
- **Use up to the limit in the last N hours before a weekly reset** (Expiring first only; 0 to 72 hours, default 24, 0 turns it off). An account whose weekly reset is this close is used up to "Use up to" before accounts that reset later, so its last points do not expire. Example: Prefer below 90 %, Use up to 100 %; an account at 93 % that resets tomorrow takes new work before one at 25 % that resets in six days. New and running sessions go onto it only while at least 5 points are left; with fewer, new work takes it only when no other account is below "Use up to", because a session there would reach the limit within minutes. Only a weekly reset the server has read counts.
- **Minimum dwell** (minutes, 0 to 240, default 15): after a switch the scope stays on its account at least this long, which protects against flapping and repeated prompt-cache rebuilds.

**When to pick Expiring first.** Weekly quota that is still unused at its reset is lost, while quota in a window that has just started keeps for days. With accounts that reset on different days (say Wednesday, Thursday and Sunday), Balanced and Exhaust can spend the Sunday account while Wednesday's remainder expires. Expiring first spends Wednesday's quota, then Thursday's, then Sunday's.

- An account whose 5-hour window is full is skipped until that window resets, then used again.
- An account without a known weekly reset (no reading yet, or a reading from before its last reset) is never treated as expiring; it comes after the dated accounts. Unlimited accounts come last for the same reason.
- A running Claude scope only moves to an earlier-resetting account after the minimum dwell, when that reset is at least an hour earlier and at least 30 minutes away, and the account has at least 5 points of room. It concentrates work on one account at a time, so expect more switches than with Balanced.

Usage per account is the higher of its short and weekly window. Claude switches running sessions live. For Codex, Grok and Kimi Code, live switching is a per-engine setting on the policy form (off by default, not yet verified with two real accounts); while it is off, or while no wrapper of that engine can switch yet, the policy decides which account a new launch picks, and `cdx|cgx|ckx accounts use` chooses the account for the next launch.

**Active Claude scopes** lists every host and user with a live Claude session: the host, the bound account, the number of sessions and a pending switch with its target. Sessions of one user on one host share a single credential file, so they always run on the same account and a switch moves them all. **Switch to…** offers the enabled, verified Claude accounts. With cxx 0.9.222 the switch applies at once, also in the middle of a turn: the wrapper rewrites the login right away and Claude Code reads it again before every model request, so the next request of every session already runs on the new account (a request already in flight finishes on the old one). Each session rebuilds its prompt cache once. Older wrappers wait for a moment when no session of the scope is talking to the model. Agents can ask for the same through the account-switch skill; in automatic mode the minimum dwell still applies.

**Where Codex, Grok and Kimi sessions run** appears on those tabs while the engine's **Live switching** is on (distribution policy). It is the same table. A scope whose wrapper cannot switch in place says so on its row: **Switches with a restart** (the wrapper restarts its backend on the new account) or **Changes account at its next launch** (no **Switch to…**, since it cannot switch while it runs). With live switching off there is no section, because every session changes account at its next launch anyway.

### Pause sessions for a switch

With cxx 0.9.222 Claude switches in the middle of a turn and needs no pause. A wrapper before 0.9.222, or one that fell back to switching between turns (`CXX_CLAUDE_SWITCH_AT=turn`, or after repeated failed writes), needs a moment when no session of that user on that host is talking to the model: a gap between turns that all sessions have at the same time. With several busy sessions that can take hours, and the switch then only happens when the account hits its limit and the turns fail.

For those sessions, **Pause sessions for a switch** (Claude, off by default, in both modes) lets the server make that moment:

1. A pending switch first waits **Wait for a natural gap first** (0 to 3600 seconds, default 120). An account at its limit, refused by the provider, paused or no longer verified is not waited for.
2. The server asks every session of the scope to pause. A session pauses at its next step: before it sends its next request to the model. A tool that is already running finishes first; a model answer that is being written finishes first.
3. When all sessions have paused, the account is switched and they continue. This usually takes as long as the slowest model answer in progress.
4. No session waits longer than **Hold a session at most** (30 to 300 seconds, default 90). If not every session has paused by then, all continue, the switch stays pending, and the server tries again after 2, then 5, then 10 minutes.

The **Pending switch** column says where a scope stands: how many sessions have paused, why a scope cannot be paused, or how the last attempt ended and when the next one starts. A scope cannot be paused while one of its sessions was started before this was available (wrapper before 0.9.216), runs without a live connection to the server, or is not connected right now. Restart that session, or wait for a gap between turns as before.

Each attempt is recorded in the audit log: `provider_account.switch_pause_started` names the sessions that were asked, `provider_account.switch_pause_finished` how long they were held, and `provider_account.switch_pause_aborted` the reason and the session that blocked it.

### When Claude hits a usage limit mid-turn

A usage reading is what the provider said with its last successful answer. An account can therefore still show 93 % at the moment the provider refuses the next request. From cxx 0.9.213 the refusal itself counts:

- The account is treated as full until the reset the provider named (or, without one, until its fullest window resets, at most five hours; with no reading at all, 30 minutes). The percentages on this page do not change; the pool simply stops using the account. A reading from a new quota window ends this early.
- In **Automatic** mode the scope switches to an account with room at once, without the minimum dwell, and the interrupted session receives one message telling it to continue where it left off on the new account. The session keeps running; nothing is restarted. In the Watchdog panel this shows as a watchdog named `quota-switch:…`.
- That message is not sent when somebody typed into the session in the meantime, when the session was stopped, or when the agent armed its own watchdog. It is sent once per failed turn.
- When every account is full, interrupted work waits for the first account in the pool to reset, not for the one the turn happened to fail on.

Two settings decide this. **Mode: Automatic** allows continuing on another account. **Resume interrupted work after reset** in the account's quota policy (below) allows waiting for a reset. With **Manual** mode nothing switches, and work waits for its own account as before.

This applies to Claude only, because only Claude sessions can change account while running.

Account rows show the provider login e-mail when it is known. **Identity unknown** means no provider identity is recorded yet, so a later login cannot be matched to that account automatically; use **Replace credentials** or log in again.

## Permissions and rollout

Viewing account metadata requires `auth.metadata.read`; adding, renaming, verifying, pausing, replacing or removing requires `auth.manage`. The metadata list and management responses never return credential bytes. Existing host-key/IP policy, insecure distribution windows and API kill switch remain in force.

Migration `0035_provider_accounts.sql` preserves each previous canonical head as its first engine account. cxx 0.9.7 supports launch reservations and account-scoped sync. Older wrappers continue using the stable compatibility head and do not balance accounts. Update wrappers to use the full pool.

## Source references

- api/src/services/provider-accounts.ts
- api/src/services/account-selection.ts
- api/src/services/quota-exhaustion.ts, api/src/services/quota-pool.ts (usage-limit refusals, continuing on another account)
- api/src/routes/admin/accounts/index.ts
- api/src/routes/auth/index.ts
- wrappers/cxx/internal/accountpool/context.go
- frontend/src/routes/(providers)/accounts/+page.svelte
- frontend/src/lib/components/accounts/AccountPolicy.svelte
- frontend/src/lib/components/accounts/AccountScopes.svelte
- frontend/src/lib/components/accounts/AccountSummary.svelte, frontend/src/lib/components/accounts/account-state.ts (engine summary figures, pool state and display names)
- frontend/src/lib/components/accounts/CredentialCheck.svelte, frontend/src/lib/components/accounts/credential-check.ts (the engine's credential check and Claude's sign-in expiry in the summary figures)

## Quota warnings, reset recovery and PayG

Open an account's **Quota policy** action to override its engine defaults. Set short- and long-window warning percentages independently, or disable a window's warning. **Resume interrupted work after reset** is separate for each window; short-window recovery defaults on and long-window recovery defaults off. The settings apply to the bound provider account, across its managed sessions.

Enable **PayG / unlimited** for an account whose provider billing permits continued use. This disables quota warnings, quota startup blocks and quota-triggered recovery. It does not enable billing at the provider. Use **Use engine defaults** to remove the complete account override. Engine defaults are edited under Providers → Usage limits.

### Keep a reserve for your own use

Claude and ChatGPT share one subscription quota between the provider's web chat and coding. To keep room for yourself, set **Reserve (% of quota)** in the account's **Quota policy** dialog (0 to 50, saved with **Save reserve**; it needs the permission to manage accounts). With a reserve of 20, the fleet treats an account at 75 % as if it were at 95 %: new sessions start on other accounts, running ones hand over, and drains stop 20 points earlier. The last 20 points stay yours. A reserve of 0 keeps none.

What you have not used by the end of the week would expire at the weekly reset. So in the last hours before an account's weekly reset its reserve shrinks step by step, and the fleet uses the rest: a 20 % reserve with a floor of 0 still holds 10 % twelve hours before the reset of a 24-hour release. Set the length per engine under **Edit policy** → **Release the quota reserve over the last N hours before a weekly reset** (0 to 72 hours, default 24; 0 keeps the whole reserve until the reset). A part of the reserve is never released, so the web chat still works at the end of the week: **Reserve floor (points)** under the same policy (0 to 20, default 3; 0 releases the whole reserve). With the default, a 20 % reserve shrinks to 3 % at the reset and holds 12 % twelve hours before it; a reserve of 3 % or less is not released at all. The floor does not apply to a drain you start in overdrive: that spends the whole reserve on purpose. While it shrinks, the row's Reserve badge and the meter's tooltip name the configured value. Without a known weekly reset, for example a Grok account billed monthly, the whole reserve stays.

The usage meters mark where the reserve begins, and figures always show what is really used. When only the reserve puts an account at its limit, its row reads **Reserve**, not Cooldown; the account is fine and comes back when its usage resets. It is never listed under Needs you. Your own explicit switch to the account may still use the reserve; an agent's request may not. Only Codex refuses to start once its account is at the lowered limit; the other engines warn and move. Gateway requests and the server's own AI work pick their account from the pool per request, like a new session: they skip an account at its reserve and are refused with a usage-limit error only when every account is there.

Agents call **quota_get** before heavy work or large delegations. It returns available short/long readings, reset times, observation age and the effective policy. Missing readings are unknown; a displayed zero is an actual reading. Claude measurements come from its native statusline, so a paused client may have stale data.

A warning asks for a checkpoint and does not force a pause. Confirmed quota interruptions can resume the original native session after reset on persistent hosts. For Claude with several accounts in Automatic mode, work continues on another account first and only waits for a reset when the whole pool is full (see *When Claude hits a usage limit mid-turn* above). The Watchdog panel shows the window, next wake, attempts and any failure. Manual stop, task completion, changed identity or a missing transcript prevents further recovery. No replacement session or independent replacement subagent is started.


## Emulated short quotas

Open **Providers → Usage limits → Quota warnings and resume** and select an engine.
Enable **Emulated short quota** when you want a local budget for accounts whose
provider reports a weekly allowance without a native short window. Both emulation
and **Server resume after reset** start off. Choose 5h (2.98% of weekly allowance)
or 8h (4.76%), counted across all hosts sharing the account. The first observed
consumption starts the fixed window. Unused allowance expires; duration edits apply
to the next window. Provider sampling and rounding make this an estimate.

**Warn only — suggest pause** recommends waiting until reset. **Warn only — suggest
ignore** recommends continuing. **Hard stop** prevents new managed starts and
follow-up tasks at 100%, including VIP hosts; the current turn can finish. Existing
short-window warning thresholds apply. Real provider limits remain in force.
Native short windows take precedence, PayG/unlimited bypasses emulation, and
missing/stale weekly data allows work with an explicit unavailable/stale indication.

When enabled, server resume offers only follow-up work held by this hard stop after
reset, in the original native session through an available managed receiver or
resident relay. Stopped/canceled/expired work and missing transcripts are not
replaced. With automatic resume off, open **Messages → Delivery log** and choose
**Retry held work**, or cancel its conversation. A retry checks the current budget;
it does not bypass an exhausted limit. Turning emulation off releases new starts
and stops automatic release of earlier holds, which remain available for an explicit
retry. Accounts and Overview identify local meters as **Emulated**.

## Kimi Code

Kimi Code accounts use a dedicated `ckx login` device login. The server owns renewal; hosts receive access-only credentials. Accounts shows 5-hour, optional weekly, monthly total and monthly code readings, with unknown windows left absent. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
