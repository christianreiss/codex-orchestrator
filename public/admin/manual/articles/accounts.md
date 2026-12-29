---
title: Accounts
section: Work
order: 160
summary: The subscriptions your fleet works with: how much quota each has left, which sign-in needs you, who gets the next session and how work is shared between them.
sources: api/src/routes/admin/accounts/index.ts, api/src/routes/admin/accounts/drain.ts, api/src/routes/admin/accounts/pace.ts, api/src/routes/admin/quota-stops.ts, api/src/routes/quota.ts, api/src/routes/auth/index.ts, api/src/security/route-capabilities.ts, api/src/services/provider-accounts.ts, api/src/services/account-selection.ts, api/src/services/account-policy.ts, api/src/services/account-drain.ts, api/src/services/account-login-health.ts, api/src/services/account-proof.ts, api/src/services/login-expiry.ts, api/src/services/account-switch.ts, api/src/services/account-switch/pause.ts, api/src/services/quota-exhaustion.ts, api/src/services/quota-pool.ts, api/src/services/quota-pace.ts, api/src/services/quota-stops.ts, api/src/services/quota-policy.ts, api/src/services/pooled-auth-store.ts, wrappers/cxx/internal/accountpool/context.go, wrappers/cxx/internal/accountgate/gate.go, frontend/src/routes/(providers)/accounts/+page.svelte, frontend/src/lib/components/accounts/EngineTabs.svelte, frontend/src/lib/components/accounts/PoolHeading.svelte, frontend/src/lib/components/accounts/AccountRow.svelte, frontend/src/lib/components/accounts/AccountSheet.svelte, frontend/src/lib/components/accounts/AccountDialogs.svelte, frontend/src/lib/components/accounts/PacePanel.svelte, frontend/src/lib/components/accounts/AccountPolicy.svelte, frontend/src/lib/components/accounts/AccountScopes.svelte, frontend/src/lib/components/accounts/QuotaStops.svelte, frontend/src/lib/components/accounts/account-facts.ts, frontend/src/lib/components/accounts/account-state.ts, frontend/src/lib/components/accounts/credential-check.ts
---

An *account* is a subscription: at OpenAI for Codex, Anthropic for Claude, xAI for Grok or Moonshot for Kimi Code. **Accounts** (`/accounts`) lists yours. The accounts of one engine form a pool. Every new session takes one of them, and a running session can move to another.

The sentence under the title says whether a sign-in needs you, whose quota runs out and how many accounts are usable.

With more than one engine switched on, each has a tab. Its second line says what needs you or how the quota is doing, and when quota comes back next. The open tab is part of the address (`?engine=codex`). Without one, Claude opens first if it has accounts.

A tab reads from top to bottom: the accounts, the quota pace, how work is shared, where sessions run. Sessions that stopped at a usage limit stand above the accounts while there are any.

## The list

One row for each account. The one whose week resets first is at the top (for Grok its billing period). Paused accounts and accounts without a current reading come last. From nine accounts on there is a search.

A row shows the name, what the account is doing, how much of its 5-hour and weekly window is used, and when each comes back. A dash (—) means that there is no reading, never 0%. An old reading says its age. A sign-in that works is not mentioned.

| The row says | What it means, and what you do |
|---|---|
| **Sign-in needed**, **Sign-in failed** | The provider no longer accepts the sign-in. Press **Sign in…** in the row. |
| **Repairing sign-in** | The provider refused the stored sign-in. The server asks your hosts for a newer one, for up to 10 minutes. You need not do anything; only if none has it, the account changes to **Sign-in needed** and the Android app (1.1.4) notifies you. |
| **Sign-in ends in 2 days** | Claude, from three days before the end. **Sign in…** renews it now. |
| **Sign-in not checked** | Nothing has proven the sign-in for 30 minutes, so no session moves to this account. The server checks again by itself. It needs you only when it is amber: press **Verify**. |
| **Not verified yet** | A new account. The first check follows by itself. |
| **Idle**, **In use · 2 sessions** | Nothing to do. |
| **At limit · back 21:00** | The provider refused a turn. New sessions use other accounts until then. |
| **Cooldown** | The account is as full as the pool may make it. Sessions move away until it resets. |
| **Reserve** | Only the part you keep for yourself is left. |
| **Draining** | Work goes here first, on purpose. *(auto)* means that the server started it. |
| **Use a banked reset now** | Claude. Spending a reset is worth it now; see *Banked resets*. |
| **Paused**, **Engine off**, **Removing** | The account takes no new sessions. |

The line above the list has the **weekly average** (point at it to see who is counted) and the rule that picks the account for the next session. Click the rule to change it.

On the right you see when the engine's sign-in was last checked. The round arrow, **Check Claude now**, checks it again. When a check fails, the account it blames says so in its own row. The failure stands above the list only when no account can be named.

## Add an account

Press **Add account**. The engine of the open tab is already picked. There are four ways:

| Way | How it works |
|---|---|
| **Sign in here** | Claude and Codex. Open the provider's page and approve. Claude then shows a code: paste it and press **Complete sign-in**. For Codex the console shows a one-time code, which you enter on the ChatGPT page. |
| **Upload** | Paste or pick the sign-in file of a machine that is signed in. For Codex an OpenAI API key works too. |
| **One-time command** | Valid once, for 15 minutes. For Codex and Claude run it on a machine that is signed in: it sends that sign-in here. For Grok and Kimi Code it signs in by itself. |
| **`clx accounts add`** | Run it on a trusted host. It signs in one more subscription and leaves the host's own sign-in and its sessions alone. Each engine has its own command. Rename the account here afterwards. |

The account counts once the provider has confirmed the sign-in, and its usage is read right away. A Claude account whose access token has run out stays without a reading until a session reports one.

A name is optional; it is under **More options**. Without one the list shows the e-mail.

### Renew a sign-in

**Sign in…** is in the row when a sign-in needs you, otherwise in the account's menu. The title says which provider sign-in to use. If you sign in as somebody else, nothing changes and the console tells you whose sign-in it was.

You can close the sheet meanwhile. The sign-in stays open for 15 minutes, and the row offers **Continue** and **Cancel**. One that another admin started can be cancelled, not continued. Grok and Kimi Code cannot sign in here; use **Upload** or **One-time command**.

### Whose sign-in is it?

An account is a subscription, not a login. The server asks the provider whose sign-in it is and files it under that account, whichever host it came from.

- A Claude subscription that is new to the server becomes an account when a trusted host signs in to it. The other engines add accounts only on purpose, with **Add account** or `accounts add`.
- If the provider does not say whose sign-in it is, an engine with several accounts refuses it rather than guess. Try again later.
- A removed account does not come back because a host still holds its sign-in. **Add account** brings it back.
- **Identity: Unknown** on an account means that later sign-ins cannot be matched to it. **Replace credentials** once fixes that.

## One account

Click a row to open the account. It shows what the account is doing and on which hosts, its usage and pace, whether sessions may switch to it, and when its tokens expire. The menu, in the row and at the top of the sheet, has the actions:

| Action | What happens |
|---|---|
| **Quota policy** | Rules for this account alone, and the reserve you keep for yourself; see further down. |
| **Drain…** | Uses this account up first; see below. |
| **Mythos access…** | Claude. Whether the account may run the Mythos models. Anthropic's model list decides once it has been read; until then you do. |
| **Rename** | Changes the name in the console. |
| **Sign in…**, **Replace credentials** | Renew the sign-in, or store another one for the same subscription. |
| **Verify** | Tests the sign-in at the provider and reads the usage. |
| **Pause…**, **Resume** | New sessions skip the account. Running sessions move to another account with a proven sign-in; without one they stay. |
| **Remove account** | New sessions skip it at once. When its last session has ended, the stored sign-in is deleted. |

### Drain an account

A drain uses one account up on purpose, for example before its week resets. New sessions take it first, and running ones move to it while it has room.

It ends when the weekly usage reaches your mark, when the provider refuses at the weekly limit, at the weekly reset, when the account becomes unusable, or when you stop it. At your mark and at the provider's limit its sessions go back to the other accounts. If you stop it, nothing is moved: the normal order decides from then on. A drain that you start works in the manual mode too.

Each engine has one drain at a time; a new one ends the other. The account needs a proven sign-in and a weekly limit, so a Grok account that is billed monthly cannot be drained. If you keep a reserve, a drain stops before it. **Overdrive**, under **More options**, spends the reserve too.

### Banked resets

Claude only. Anthropic sometimes grants a reset that you can spend when you like. The open account lists them with their end and the server's advice: **Use now**, **Use** with the best hours, **Keep**, **Keep until needed**, **Not needed by the pool** or **Not usable**. Point at one to read why.

You spend it yourself: on claude.ai under Settings → Usage, or with `/limit-reset` in Claude Code. The console never does. The list mentions a reset in amber only when it is worth using. One that ends unused does no harm if the pool does not need it.

**Not checked yet** means that no session has run on the account since resets are read. It is not the same as **None offered**.

## Quota pace

This part says whether the quota lasts until the accounts reset.

| It says | What it means |
|---|---|
| **Room to spare** | Quota will expire unused. You can run more. |
| **On course** | Usage and resets fit together. |
| **Tight** | All accounts will be full at once, but only after one has come back. The next readings may still change that. |
| **Too hot** | All accounts will be full within 24 hours, or before the next weekly reset. The line below says what helps: spend a banked reset, run fewer agents or add an account. |
| **Usage unavailable** | There is no current reading. |

The chart goes from 7 days back to 7 days ahead: one line for each account, and a dark one for their average. Solid is measured, dashed is the forecast. Point at it, or use the arrow keys, to read a moment. **Resets as a table** lists the same resets in words.

Below it: how fast quota is used now, the target (slower lets quota expire, faster fills every account), what expires unused on which account, when all accounts are full, and the room in the 5-hour window. 100% is one account's week; the percentages of several accounts add up, so they can pass 100%. The info button explains how it is calculated. **Low confidence** says why the forecast is a rough one.

## How work is shared

Each row is one question and shows its present answer. Click it to change it. Every row saves on its own, and a switch saves at once. If you leave the tab with an unsaved answer, the console asks first. Mode, strategy and limits (or the band) are always in sight; the other rows are under **More options**, whose line says what is on there.

| Row | What it decides | At first |
|---|---|---|
| **Mode** | *Automatic*: new sessions and running ones go where the strategy sends them. *Manual*: nothing moves by itself; a new session starts on the least used account. | Automatic |
| **Strategy** | *Balanced* raises all accounts together. *Exhaust* uses one account up, then the next. *Expiring first* uses the account whose week resets first. | Balanced |
| **Band** | Balanced only. How far an account may be ahead of the least used one before its sessions move: 10 points (Tight), 20 (Normal) or 30 (Loose). | Normal |
| **Limits per account** | Exhaust and Expiring first. New work goes to accounts under *Prefer below*. Only when all are past it does work go on, up to *Use up to*. | 90% and 99% |
| **Go past “Prefer below” near a reset** | Expiring first only. An account this close to its reset goes before the others, up to *Use up to*, so that its last points do not expire. 0 to 72 hours; 0 turns it off. | 24 hours |
| **Stay after a switch** | How long sessions keep an account before they may move again: 0 to 240 minutes. Every switch rebuilds the prompt cache. | 15 minutes |
| **Hand your reserve to the fleet** | In the last hours before a weekly reset (0 to 72) your reserve shrinks step by step, down to the points that always stay (0 to 20). | 24 hours, 3 points |
| **Pause sessions for a switch** | Claude. Helps older versions of `cxx`; see below. | off |
| **Move running sessions to an expiring account** | Claude, in the automatic mode. In the last 24 hours before an account's weekly reset, sessions move over to it by themselves, up to 100%. | on |
| **Live switching** | Codex, Grok and Kimi Code. Running sessions may move without a restart. Needs cxx 0.9.222, and has not been verified with two real accounts yet. While it is off, a session changes its account only at its next launch. | on |

An account counts with the fuller of its two windows. Among equally good accounts the one with the fewest sessions is taken, then the one that has waited longest. An account without a reading gets a first session, so that its usage becomes known. You cannot tie a host to an account, and no engine borrows another engine's account.

From how many percent sessions are warned or refused, whatever the account, is under [Settings](settings) → Usage limits.

### When to pick Expiring first

Weekly quota left at a reset is lost, while quota of a week that has just begun keeps for days. If your accounts reset on Wednesday, Thursday and Sunday, Balanced can use up Sunday's while Wednesday's expires. Expiring first uses Wednesday's, then Thursday's, then Sunday's.

- An account whose 5-hour window is full is skipped until that window resets.
- An account without a known weekly reset comes after the others. Unlimited accounts come last.
- A 5-hour window gives an account no head start. If its week ends last, it comes last, and its 5-hour limit may then leave some of the week unused.
- A running session moves to an account that resets sooner only if it does so at least an hour sooner, not within the next 30 minutes, and has 5 points of room. Work gathers on one account at a time, so expect more switches than with Balanced.

## Where sessions run

One row for each user on a host with running sessions: the account, how many sessions, and since when. All sessions of one user on one host share one sign-in, so they always move together. Claude always has this list, the other engines while **Live switching** is on. An account is free again five minutes after a session has crashed.

The two arrows in a row move its sessions to an account you choose. With cxx 0.9.222 that applies at once, even in the middle of a turn; an answer that is being written finishes on the old account. Older versions wait for a moment when no session is talking to the model. Until then the row says where they are going and who asked for it: an admin, an agent, the host, a drain or the strategy.

| The row says | What it means |
|---|---|
| **Stuck: no proven account** | These sessions cannot go on, and no other account is proven to work. **Sign in…** or **Verify another account**. |
| **switches with a restart** | The host starts the session again on the new account. |
| **changes account at its next launch** | This session cannot switch while it runs. |

### Pause sessions for a switch

Only for Claude sessions with a cxx before 0.9.222, or started with `CXX_CLAUDE_SWITCH_AT=turn`. They can switch only while none of them is talking to the model. With several busy sessions that can take hours. This switch lets the server make the moment:

1. It waits for a natural gap first: 0 to 3600 seconds, 120 at first. It does not wait for an account that cannot carry on.
2. It asks the sessions to pause. Each does so before its next request to the model; a running tool or answer finishes first.
3. When all have paused, the account changes and they go on.
4. No session is held longer than 30 to 300 seconds, 90 at first. If one was not ready, all go on, and the server tries again after 2, 5 and then 10 minutes.

A session cannot be paused if it was started with a cxx before 0.9.216 or is not connected; restart it. The row says how far the pause has got. Every attempt is in the audit log: `provider_account.switch_pause_started`, `provider_account.switch_pause_finished` and `provider_account.switch_pause_aborted`.

## When a session hits the limit

A reading is what the provider said with its last answer. So an account can still show 93% when the next turn is refused. The refusal counts: the account is full until the reset the provider named. Without one that is until its fullest window resets, five hours at most, or 30 minutes if there is no reading at all. The percentages stay as they were.

What a Claude session does then depends on *Mode*:

- **Automatic**: it moves to an account with room at once and gets one message to carry on. Nothing is restarted. The message is not sent if somebody has typed meanwhile, if the session was stopped, or if the agent set its own watchdog.
- **Manual**, or every account is full: it waits for a reset, if **Resume interrupted work** is on in the account's quota policy. In a full pool that is the first account to come back.

For Codex, Grok and Kimi Code it is not proven yet that a refused session goes on by itself on another account.

Sessions that nothing carries on are listed above the accounts: “*name* stopped at the 5-hour limit of *account*”. **Resume…** says what will happen and carries the session on in its own transcript; where that is not possible from here, it shows the command for the host. The tick marks a session as handled. After seven days a stop leaves the list by itself.

## Rules for one account

**Quota policy** in the account's menu. Switch **Use engine defaults** off to give the account its own rules; the defaults are under [Settings](settings) → Usage limits.

- **Warn agents** at a percentage, for the short and the long window. A warning asks an agent to save its work; it does not stop it.
- **Resume interrupted work** after the reset, in its own session. At first this is on for the short window and off for the long one. Starting by itself needs a host with a permanent connection.
- **PayG / unlimited** is for an account that is billed by use: no warnings, no refused starts, no resuming. It does not switch billing on at the provider.

Agents read these rules and the usage with `quota_get`.

### Keep a reserve for yourself

The provider's web chat uses the same quota. With a **Reserve** of 20% (0 to 50) the fleet treats an account at 75% as if it were at 95%: new sessions start elsewhere, running ones move, and drains stop 20 points earlier. The bars mark where the reserve begins; the numbers always show what is really used.

What you leave unused would expire with the week, so it goes to the fleet step by step (*Hand your reserve to the fleet*). At first a reserve of 20% still holds 12% twelve hours before the reset, and 3% at the reset. Without a known weekly reset it stays whole.

Your own switch may go into the reserve; an agent's request may not. At the lowered limit only Codex refuses to start, the other engines warn and move. Requests to the APIs and the server's own AI work skip an account at its reserve, and are refused only when every account is there.

## Emulated short quotas

Some providers report only a weekly allowance. Under [Settings](settings) → Usage limits → **Warnings and resuming** you can split it into short windows of your own: **Emulate a short quota**, with 5 hours (2.98% of the week each) or 8 hours (4.76%). A window begins with the first use and counts all hosts of the account. What is left at its end is lost. It is an estimate, because providers round their figures.

When a window is used up, the server warns and advises a pause, warns and advises to go on, or stops new work. Stopping covers VIP hosts too; the current turn can finish.

With **Resume held work after the reset**, stopped work goes on in its own session. Otherwise it waits under [Messaging](agent-messaging) → **Deliveries**, where you choose **Retry held work** or cancel it. A retry checks the budget again. If you switch the emulation off, new work starts again, but held work still waits for you.

A real short window goes before an emulated one. Unlimited accounts are left out, and without a current weekly reading work is allowed. Accounts and Overview mark these bars as **Emulated**.

## Grok and Kimi Code

Both need a sign-in of their own: with `cgx login` or `ckx login` on a host, or with the one-time command. The server alone renews it, and hosts get only the short-lived part. Do not upload a sign-in that another program still uses, because one of the two would stop working. An open Kimi account also shows its monthly total and monthly code usage. See [Grok Build](cgx) and [Kimi Code](ckx).

## Who may do what

| Permission | What it allows |
|---|---|
| `auth.read_metadata` | See the accounts, their usage and the rules |
| `auth.manage` | Add, change, pause, drain and remove accounts, switch sessions, change the rules, start a credential check |
| `auth.login` | Sign in here in the console |
| `admin.read` | See when the sign-in was last checked |
| `agent_messaging.read`, `agent_messaging.manage` | See stopped sessions, and resume them |

No answer of the server ever contains a sign-in. A cxx before 0.9.7 does not share accounts; update it.

## Looking for something that used to be here?

- The figures above the table: the average and the last check stand above the list, every row shows its own reset, and a drain says so in its row.
- The details under an unfolded row, and the *Sessions* and *Banked* columns: click the row.
- **Edit policy**: *How work is shared*, one row for each question.
- **Active Claude scopes** and **Switch to…**: *Where Claude sessions run*, the two arrows.
- **Renew sign-in…**: now **Sign in…**.

## Endpoints behind this page

- Accounts: `GET /admin/accounts`, `POST /admin/accounts`, `PATCH /admin/accounts/{id}`, `DELETE /admin/accounts/{id}`, `POST /admin/accounts/{id}/credentials`, `POST /admin/accounts/{id}/verify`
- Sign in here: `GET /admin/accounts/logins`, `POST /admin/accounts/logins`, `GET /admin/accounts/logins/{id}`, `DELETE /admin/accounts/logins/{id}`, `POST /admin/accounts/logins/{id}/code`, `POST /admin/accounts/logins/{id}/retry`
- Drain: `POST /admin/accounts/{id}/drain` (`target_percent`, `overdrive`), `DELETE /admin/accounts/{id}/drain`
- Rules: `GET /admin/accounts/policy/{engine}`, `POST /admin/accounts/policy/{engine}`, `GET /admin/accounts/live-switch/{engine}`, `POST /admin/accounts/live-switch/{engine}`, `GET /admin/accounts/{id}/quota-policy`, `PUT /admin/accounts/{id}/quota-policy`
- Pace: `GET /admin/accounts/pace`, `GET /admin/accounts/pace/chart`
- Sessions: `GET /admin/accounts/scopes`, `POST /admin/accounts/scopes/switch`, `GET /admin/quota-stops`, `POST /admin/quota-stops/{id}/resume`, `POST /admin/quota-stops/{id}/dismiss`
- Check: `GET /admin/runner`, `POST /admin/runner/run` (Codex), `POST /admin/runner/run-claude`, `POST /admin/runner/run-grok`, `POST /admin/runner/run-kimi`

## Source references

- `api/src/routes/admin/accounts/index.ts`, `api/src/routes/admin/accounts/drain.ts`, `api/src/routes/admin/accounts/pace.ts`, `api/src/routes/admin/quota-stops.ts` (the endpoints)
- `api/src/routes/auth/index.ts` (sign-ins that hosts send and fetch)
- `api/src/security/route-capabilities.ts` (the permission of each endpoint)
- `api/src/services/provider-accounts.ts`, `api/src/services/pooled-auth-store.ts` (accounts, whose sign-in it is, removal)
- `api/src/services/account-login-health.ts`, `api/src/services/account-proof.ts`, `api/src/services/login-expiry.ts` (what a sign-in's state means)
- `api/src/services/account-selection.ts`, `api/src/services/account-policy.ts` (which account a session gets, and the rules)
- `api/src/services/account-drain.ts` (drains)
- `api/src/services/account-switch.ts`, `api/src/services/account-switch/pause.ts` (switching and pausing)
- `api/src/services/quota-exhaustion.ts`, `api/src/services/quota-pool.ts`, `api/src/services/quota-stops.ts` (refusals, going on elsewhere, stopped sessions)
- `api/src/services/quota-pace.ts` (the pace and its verdict)
- `api/src/services/quota-policy.ts`, `api/src/routes/quota.ts` (warnings and resuming)
- `wrappers/cxx/internal/accountpool/context.go`, `wrappers/cxx/internal/accountgate/gate.go` (the host's side)
- `frontend/src/routes/(providers)/accounts/+page.svelte`, `frontend/src/lib/components/accounts/EngineTabs.svelte`, `frontend/src/lib/components/accounts/PoolHeading.svelte`, `frontend/src/lib/components/accounts/AccountRow.svelte` (the page and its list)
- `frontend/src/lib/components/accounts/AccountSheet.svelte`, `frontend/src/lib/components/accounts/AccountDialogs.svelte` (one account and its dialogs)
- `frontend/src/lib/components/accounts/PacePanel.svelte`, `frontend/src/lib/components/accounts/AccountPolicy.svelte`, `frontend/src/lib/components/accounts/AccountScopes.svelte`, `frontend/src/lib/components/accounts/QuotaStops.svelte` (the parts below and above it)
- `frontend/src/lib/components/accounts/account-facts.ts`, `frontend/src/lib/components/accounts/account-state.ts`, `frontend/src/lib/components/accounts/credential-check.ts` (the words of a row)
