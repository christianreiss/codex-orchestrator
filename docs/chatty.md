# Chatty

Chatty is the personal product assistant in the authenticated admin console.
The row **Ask Chatty** in the sidebar and in the phone menu, or the key `C`, opens
a conversation beside the page. Owner and Admin may use it, including in compatible
authorization mode. Other roles cannot call its endpoints. Login, setup and the
Android app do not have it. Iris Chat can have the same tools: [chat.md](chat.md), "Fleet admin".

## Availability and controls

The first appearance requires an enabled engine, an enabled provider account
with positively verified canonical auth, an enabled model and a reachable runner
advertising Chatty protocol 1. An issued gateway API key is not upstream access.
The quota hard-fail policy is checked both for availability and the leased account.
After first availability the row stays visible and says "Offline" while no AI is reachable.

Automatic selection uses the configured engine order (Codex, Claude, Grok, Kimi by
default) and keeps the last successful engine within a request. Transport/provider
failures may fall back to the next usable engine; manual selection never silently
changes engine. Replies identify the engine and model. Grok refresh uses the
existing centralized owner; all runner homes contain access-only projections.

The panel is one mounted element labelled "Chatty" (`frontend/src/lib/components/chatty/`):
an `<aside>` docked beside main from 1440 px (400 px; the 560 px wide mode docks
from 1680 px) or as a non-modal overlay from 768 px, and below 768 px a
full-screen `<div role="dialog" aria-modal="true">` sheet (the shell is `inert`;
an `aside` may not take the dialog role). `C` toggles it outside text fields;
Escape closes the innermost layer first (suggestion list, Commands, a pending
Clear question), then minimizes and returns focus to the launcher. The 1024 px
overlay is non-modal, so Escape from the page does not minimize it (DESIGN.md
exception register). On the Chatty page (`/admin/assistant`) the same mounted
panel moves into the page's conversation column (it is never mounted twice, so
there is no second conversation or event stream); there it is not minimized and
not modal, also on phones. While a run is active the session query and
`/admin/chatty/events` stay open after a minimize, so the launcher follows the
run. `GET /admin/chatty/status` carries `active: {id, phase} | null`: a closed
panel shows a run started in another tab from it (working dot, "!" when it needs
the operator). The console does not poll (idle-network guard): tabs of the same
browser tell each other over a `BroadcastChannel` (status re-read, no content),
and the status query re-reads on window focus. With no active run a closed panel
makes no Chatty requests besides status. Status events render as activity lines (live while running, then
collapsed to "Looked up N things"); an event with only `text` and no `activity`,
as older APIs stored them, renders as "Working…", never as a tool name. Answers
show the mascot and the engine label (", fallback" when the chosen engine was not
used); the model ID is under Details with Copy and Retry (a new
`client_message_id`).

Engine and model selection is one chip under the field: Automatic follows the
configured engine order, or a popover lists engines with their state and reason
and the chosen engine's models. Selection is locked during active work. The send
button turns into a labelled Stop while a request is active. A `/` menu offers
local commands (`/model`, `/wide`, `/new`, `/clear`, `/help`), which never call
`/admin/chatty/messages`, and prompt templates (`/status`, `/quota`, `/host`,
`/explain`, `/why`), which send ordinary text. A removable "On: <page>" chip sends
the page as `context`; removed, the message carries `context: null`. Page
context kinds are `host`, `project`, `skill` (`/library/skills/<slug>`),
`workflow` (`/workflows/definitions/<slug>`) and `workflow_run`
(`/workflows/runs/<id>`); the server reads each with the matching read tool.
New chat (header menu, the page's directory, or `/new`) archives the conversation
into the history and starts the next one; while a request or change is still
running it asks once, and the request stops. "Delete conversation…" (header menu, or
`/clear`) deletes the current conversation instead of keeping it and always asks
once. Both keep the unsent draft and move it to the new conversation; on an empty
conversation both do nothing.
Send is blocked with a stated reason (not loaded yet, no AI access, a change
waits for a decision, still working, proposal expired); only panel commands and
command typos act then. The unsent draft is kept per user and generation in
`localStorage`. Enter sends;
Shift+Enter inserts a newline. The settings on `/admin/settings#chatty`
control availability, engine priority and concurrency. Deactivation stops active
model calls. The API kill switch also suspends the worker.

One current conversation belongs to each admin account across tabs, browsers,
devices and logins. Closing the panel does not stop work.

**History (phase C).** A new conversation advances the generation fence, as Clear
always did, but the old generation's events are kept and become read-only
(`chatty_conversations` holds its sealed title, the first message cut to 80
characters, and its first and last activity; migration 0167). Archiving cancels an
active request into the old generation, tombstones that generation's runs (input
and state dropped) and removes its open actions, so nothing in an archived
conversation can be answered, retried or approved: its proposals and decision
tokens were bound to the old generation anyway. The newest 50 archived
conversations are kept, each for 90 days after its last activity; retention
removes older ones (events, tombstoned runs and the conversation row) by
generation, in both the Drizzle and the owner-runtime retention paths. Chatty
content uses this 90-day window instead of the server's `history_hours`, which
would otherwise have emptied the history daily; stale-run reconciliation still
runs on the daily clock. Routes: `POST /admin/chatty/conversations` (New chat:
`{generation, archived}`; an empty conversation is not archived),
`GET /admin/chatty/conversations` (the current conversation, when it has events,
then archived ones newest first), `GET /admin/chatty/conversations/:generation`
(`?before=` pages older events; 404 for a deleted or expired one) and
`DELETE /admin/chatty/conversations/:generation` (deleting the current one cancels
its request and starts a new conversation). `DELETE /admin/chatty/session` still
deletes everything: the current conversation, every archived one and pending
actions, everywhere, and cancels work. None of these undo completed
administrative changes. Content-free request ID/hash tombstones and ordinary
domain audit records remain.

The Chatty page lists the conversations (Today, Earlier) in a 16rem directory
beside the conversation; narrow screens show the directory or one conversation.
An archived conversation says it is read-only; its links still open the console
pages, its suggestions, Retry, question options and confirm/danger buttons are
gone, and a card that was still waiting shows as closed. It can be deleted on its
own (named confirmation), and "Delete all conversations…" deletes the history.
Both confirmations, and the panel's inline one, say that deleting cannot be undone,
that changes Chatty made and their audit records remain, and that the unsent draft
stays. While the page shows an archived conversation the panel stays closed (the
directory's "Current" row and `C` lead to the current conversation), and the
row **Ask Chatty** is not offered on this page; leaving the page restores the panel's earlier state. A
conversation that no longer exists (404) offers "Open the current conversation" as
its action instead of Retry; other load errors keep Retry. Older
messages of an archived conversation load page by page ("Load older messages",
with an error line when a page does not load).

## Knowledge and tools

Builds generate `dist/chatty-knowledge.json` from maintained interface and product
documentation, shipped manual articles, current MCP tool definitions and the
Chatty tool registry. Docker copies these inputs into the build stage. The private
artifact has a corpus digest and per-source path, heading and digest; it is not
a public static asset. Runtime source reads require Chatty access. Development
can build the same corpus from the checkout.

The maintained source set includes installation and security guides, all engine
interfaces, communicator and owner/recovery contracts, Android, workflows,
coordination, file transfers, and component READMEs. Dated audits and design
proposals are excluded from the default corpus. Both Dockerfiles require the
repository root as build context (`docker build -f api/Dockerfile .` for the
API-only image), so they receive the same knowledge inputs.

`npm run build` in `api/` regenerates the artifact from the current files. The
running coordinator caches its loaded bundle: editing Markdown alone does not
refresh an existing process. Deploy the rebuilt API image and recreate the API
to activate a new corpus. `GET /admin/chatty/status` reports `knowledge_version`;
compare it with the generated artifact's `version` when verifying a rollout.

Weighted term search discounts common terms and expands German product aliases.
There is no embedding service or external index. The model can search and read
sources; only source IDs actually retrieved during the run become citation cards.
Documentation describes contracts. Live domain tools provide installation state.
Page context contains only a route and optional typed entity identifier; the server
loads its state. No DOM, query strings, unsaved forms or browser storage are sent.

Tools expose strict argument schemas and call domain services directly. The
registry covers hosts, provider accounts, engine switches, models/configuration,
skills, fleet instructions, Claude artifacts, projects, notes, board cards, shared
memory, users, gateway-key state, metadata, schedules and watchdog suspension.
It also reads workflow runs and manages workflow definitions, fleet/account
quota policies, quota advice, server retention,
and fleet supervisor configuration, and lists external clients (read-only).
Phase C adds read tools for the questions operators ask most: `overview_read`
(the Overview's Needs-you rows, `admin.read`), `agent_sessions_list` and
`agent_session_read` (`agent_portal.read`: name, host, engine, presence, whether
it waits for an answer and since when, attention severity and since, the open
notice count, quota stops and whether a remote stop is available, with hints
such as "It is waiting for an answer to its question") and `quota_stops_list`
(`agent_messaging.read`). They return session metadata only, never a question,
prompt, notice or message body, quota proof, resume command or error text; a
unit test with a sentinel string guards this.
Supervisor diagnostics and pause controls are available; no tool launches an
agent or enables individual task recovery.
These administrative mutations require a prepared target snapshot and explicit
confirmation. A cleanup receipt confirms admission of a guarded asynchronous
retention pass; read its run status before claiming deletion completed.
Credentials, identity verification, provider login, uploads and other operations
owned by an existing UI use an explicit interactive handoff. Such a link is not a
claim that Chatty executed the operation.

`api/src/services/chatty/surface-inventory.json` classifies every admin route as a
typed tool, interactive handoff or exclusion. Its CI check rejects new unclassified
routes and stale entries. Some tools deliberately narrow a route: schedule pause
can only set enabled=false; it cannot edit a prompt or reactivate work.

There is no generic HTTP, SQL, shell, agent-message or work-dispatch tool.
Chatty is an application administrator, not a system runner. It cannot start host
tasks or workflow runs, create/reactivate schedules, enable task recovery or
start daemon sessions. MCP descriptions in its knowledge are explanatory data,
not permission to invoke the full fleet MCP surface.

## Rich replies: links and suggestions

An answer can carry up to eight elements, rendered under the text: console
buttons (at most six) and follow-up suggestions (at most four). The model writes
only symbolic references such as `{"type":"link","kind":"host","ref":"example.com"}`
or `{"type":"suggestion","text":"Ist example.com online?"}`. It never writes a URL,
path or label; a field like `href` or `label` invalidates the element.

`api/src/services/chatty/elements.ts` resolves each reference server-side:

| Kind | Reference | Destination | Read capability |
| --- | --- | --- | --- |
| `host` | FQDN or numeric ID; internal hosts never resolve | `/hosts/<id>` | `hosts.read` |
| `project` | slug, optional `view` board/documents/reports/activity | `/projects/<slug>[/<view>]` | `projects.read` |
| `skill`, `subagent`, `command`, `output-style` | slug, not deleted | `/library/<type>/<slug>` | `content.read` |
| `workflow` / `workflow_run` | definition slug / run UUID | `/workflows/definitions/<slug>`, `/workflows/runs/<id>` | `workflows.read` |
| `account` | numeric ID, not being removed | `/accounts` (no detail route exists) | `auth.read_metadata` |
| `manual` | shipped manual article slug | `/manual/<slug>` | `admin.read` |
| `page` | a fixed page name such as `settings`, `chatty`, `limits`, `engine-state` | the registered console route | page-specific |

The resolver checks that the entity exists and that the acting admin's role holds
the capability, then builds the path from that template and the label from the
stored name (control and bidirectional characters removed, bounded length). A final
pattern accepts only known console route prefixes; no scheme, host, `..` or `//`
can survive. Text in tool output, host names or documents therefore cannot create a
destination outside this set. The `ui_links_check` tool runs the same resolver so
the model can confirm a reference before answering, for example to answer "Habe
ich einen Host example.com?" from real data.

If an answer contains a reference the server refuses, the run gets one correction
turn telling the model to answer without it, so the text does not promise a
missing button. Anything still refused afterwards is dropped and counted in
`elements_omitted`; the panel says so. Resolved elements are stored with the
encrypted answer event, appear on reload and in other tabs, and Clear deletes them.

The panel navigates with the SvelteKit router (`paths.base` added on the client;
modified clicks open a new tab). The desktop panel stays open; the full-screen
phone panel minimizes so the destination is visible, and reopening shows the same
conversation. Only the latest answer offers its suggestions; a suggestion is sent
as an ordinary user message and cannot approve an action. Mutations Chatty itself
performs still go through the confirmation card below; action buttons (next
section) are executed by the console through the ordinary admin endpoints.

## Starters, mentions and entity cards

**Starters.** An empty conversation reads `GET /admin/chatty/starters?page=&kind=`.
The server evaluates the Overview's "Needs you" signals (access approvals, agents
waiting, work waiting for a fresh-start approval, a credential check that cannot run,
accounts whose login needs attention, app keys whose requests are refused, banked resets the server advises using now or in
their window, quota stops, wake-ups stuck until the operator acts; the fresh-start and
wake-up rows need `agent_messaging.manage`, as on the Overview; a signal the operator may read
but not act on, `NEEDS_YOU_ACTION`, gets no starter, operator decision D-8) with
the operator's own read
capabilities and returns each non-zero row with the Overview's sentence, count and
tone plus a question to send (`needs_you`); a signal the role cannot read is
omitted, one that failed is named in `failed`, and `calm` is true only when every
readable signal answered with zero and at least one was read (the panel then says "Your Needs-you list is clear", naming
that scope; it never claims a page is fine). `page` lists questions for the current
page or entity; the console renders its own copy of that list
(`frontend/src/lib/components/chatty/starters.ts`), which the shared fixture
`api/test/fixtures/chatty-page-starters.json` holds equal to the server's, so page
questions need no request and never disappear while the rows are re-read. The panel
reads the Needs-you rows once for every page (30 s fresh) instead of per page.
The Overview computed these rules in the console only, so phase B ported them to
`api/src/services/chatty/needs-you.ts` instead of reusing a server helper; the
shared fixture `api/test/fixtures/needs-you-parity.json` is asserted by both
`api/test/unit/chatty/needs-you.test.ts` and
`frontend/src/lib/components/dashboard/needs-you-parity.test.ts`, so a rule change
on one side fails until the other follows. A starter sends an ordinary question
with the page context. Without an answer from the endpoint the panel falls back to
its own page questions.

**Mentions.** Typing `@` in the composer offers hosts, accounts, projects, workflows
and skills from the console's own list endpoints, each list only with its read
capability and loaded the first time `@` is typed. The field keeps the textbox
role with `aria-autocomplete="list"`, `aria-controls` and `aria-activedescendant`
(a textarea may not take `role="combobox"`); focus stays in the field, arrows move,
Enter or Tab choose, Escape dismisses, and a footer says when more matches exist.
Chosen mentions show as removable chips. `POST /admin/chatty/messages` takes
`mentions: [{kind, id}]` (at most five; `host` and `account` by numeric ID,
`project` and `skill` by slug, `workflow` by slug or ID). Before the first model
turn the coordinator reads each mention through the same read tool as page context
(`host_read`, `account_read`, `project_read`, `workflow_read`, `skill_read`) after
checking the caller's capability; a mention the role cannot read, or that does not
exist, is dropped and counted, and a status step says how many were left out. The
read snapshots are bounded and given to the model as data. The user event stores
the mentions with the message.

**Entity cards.** An answer may carry up to three cards. The model writes
`{"type":"card","kind":"host|account|workflow_run","ref":"…"}`; the server resolves
the reference with the operator's read capability (`hosts.read`,
`auth.read_metadata`, `workflows.read`) and stores
`{type:"card", kind, kicker, title, status, updated, fields, meters, path,
link_label}`: at most six bounded label/value fields with a tone from a fixed set
(a field with `at` is a point in time; the console shows it in the viewer's zone and
`value` carries the same ISO text),
at most three meters (percent 0–100) and the time the shown state was reported
("Last contact", "Usage read"). `ui_links_check` also checks `cards`. The console
checks the shape again (closed kinds, console path, bounds) and renders nothing
for a tampered or stale card; cards reuse the console's `UsageMeter` and
time formatting and link through the SvelteKit router. A card is a snapshot
from when the answer was written: it shows absolute times and "As of <answer
time>", never a ticking relative time. A meter from 80 % says "Near quota" in words,
the same line as the Overview's near-quota count.

**Mascot.** One pose for the whole panel (header, empty state, launcher): `idle`,
`thinking` (with the 1.8 s ponder), `needs-you` (a change or question waits in a
request), `done` (a few seconds after a request ended with an answer) or `trouble`
(no AI access, or the last request failed or ended unknown). Poses swap static
shapes with a cross-fade of at most 120 ms; reduced motion removes the fade and the
ponder.

## Action buttons

An answer can also offer up to three action buttons, for example "Do I have a
host example.com?" → [Open host example.com] plus [Enable Claude on
example.com]. The panel and these server-written labels are English; Chatty's
own answer follows the language of the question. The model writes only `{"type":"action","action":"host.engine.enable",
"params":{"host":"example.com","engine":"claude"}}`; it never writes a URL, request
body, label or risk. It can check proposals first with the read-only
`ui_actions_check` tool.

`api/src/services/chatty/actions.ts` holds the closed registry:

| Action | Parameters | Risk | Existing endpoint the console calls | Capability |
| --- | --- | --- | --- | --- |
| `hosts.filter` | `status` online/offline/attention and/or `flag` vip/roaming/secure/insecure/unprovisioned | safe | navigation to `/hosts?status=…&flag=…` | `hosts.read` |
| `activity.host` | `host`, optional `window` 1h/24h/7d | safe | navigation to `/activity?host=<id>&window=…` | `audit.read` |
| `host.engine.enable` | `host`, `engine` | confirm | `POST /admin/hosts/:id/engines` (current list plus the engine) | `hosts.security_transition` |
| `host.engine.disable` | `host`, `engine` | danger | `POST /admin/hosts/:id/engines` (current list minus the engine) | `hosts.security_transition` |
| `host.auto_update` | `host`, `enabled` | confirm | `POST /admin/hosts/:id/auto-update` | `hosts.manage` |
| `host.insecure.close` | `host` | confirm | `POST /admin/hosts/:id/insecure/disable` | `hosts.activate_insecure` |
| `account.verify` | `account` | confirm | `POST /admin/accounts/:id/verify` | `auth.manage` |
| `versions.check` | none | confirm | `POST /admin/versions/check` | `settings.manage` |

For each proposal the server checks the parameters, that the entity exists (internal
hosts and accounts being removed never resolve), that the acting admin's role holds
the capability of the existing route (a unit test pins it to the route inventory),
the engine master switch where the action is engine-scoped, and that the operation
is not a no-op or bound to fail: an engine already assigned, the last engine of a
host, a host without an open insecure window or with the fleet window open, an
unchanged auto-update override. Adding an engine that is switched off fleet-wide is
refused; removing one is allowed, matching the host service. `account.verify`
requires the account's engine to be switched on. The label and the card text come
from templates in that file and the stored entity name (control and bidirectional
characters removed); model prose never becomes button text.

A resolved element carries an opaque proposal token: an HMAC with the active
encryption key over action, canonical parameters and expiry, bound to the admin
user, the admin session and the conversation generation. It is valid for 15
minutes. Another login, another user, Clear (new generation) or a changed key makes
it invalid. Tokens are stateless; within their lifetime a button can be used more
than once, exactly like the page button it mirrors.

The console has its own allowlist (`frontend/src/lib/components/chatty/actions.ts`):
it fixes each action's risk, so a tampered payload cannot downgrade a mutation to a
direct click, builds navigation paths only from enumerated filter values, and
accepts a server plan only when it fits the endpoint (for engines: the list after is
the list before plus or minus the named engine, never empty). Safe actions navigate
directly. Any other action expands an inline change card in the conversation (the
same `ChangeCard` that server actions use, never a dialog), which first calls
`POST /admin/chatty/proposals/verify` and shows the fresh title, target, summary and
consequences. Danger actions additionally require typing the host name. On confirm
the console verifies again; if the plan changed, it shows the new description and
asks for a new confirmation. Then it calls the existing endpoint through the same
client mutation the page uses, so the route's own capability gate, validation and
whatever audit record it writes apply unchanged. The outcome appears on the card; a refused request says it
did not run, a transport or server failure says the outcome is unknown. Expired
buttons are disabled with a note to ask again.

Chatty's server never executes these operations, and they produce no Chatty action
receipt. The model learns about them only through fresh reads in a later request.

Deliberately excluded, even though admin endpoints exist: deleting anything (hosts,
accounts, projects, schedules, content), clearing host auth, minting installers
(the install command embeds the host credential) and host API key rotation, gateway
or provider key management, secrets, users and admin roles, the API kill switch and
engine master switches, opening insecure access (host or fleet window), marking
hosts secure/insecure, releasing IP bindings, workflow runs, schedules, starting
or resuming agent sessions and messaging.

**Stopping an agent session** is the one agent-session write (operator decision
2026-11-29). `agent_session_stop` (`agent_portal.manage`) is a danger change: the
card names the session and host, says the current turn's work can be lost, and
approval needs the session's name typed exactly (the server checks it, 409
`chatty_confirm_text`). Its target snapshot is the native process binding (session,
instance, binding generation); a session that ended, is daemon-managed, has no
connected wrapper or already has a stop in progress is refused before the card
appears. Execution calls the existing native-stop service with a request ID derived
from the operator and that binding, so a repeated approval cannot request twice.
The receipt says the stop was requested; the session ends when its wrapper
confirms. In the owner runtime a Chatty action may run exactly one domain command,
so the stop is recorded by the `chatty.action` audit receipt rather than a separate
`agent_session.native_stop` admin event. A host "sync now" action does not exist because hosts pull
their configuration and there is no admin endpoint that pushes a sync; enabling or
disabling an engine is picked up at the host's next synchronization.
`account.verify` covers all four engines.

Deviation from the original design note: the token is stateless rather than stored,
so no migration is needed. The short lifetime, the session and generation binding
and the re-verification before every execution take the place of single use.

## Execution and confirmations

Ordinary clear instructions may execute directly. Ambiguous requests produce a
persisted question. Destructive, security, account and fleet configuration changes
produce a concrete action card. Decisions expire after 30 minutes.

Every write, including one that runs directly, carries a server-built **preview**
(`api/src/services/chatty/presentation.ts`): a title that names the change and its
target ("Remove Codex from web01.example.org"), before → after rows as display
strings, consequences, a risk and an object-named confirm label. Hand-written
presenters cover host engines, host deletion and the host toggles, provider
accounts, engine switches, admin users, schedules, gateway-key state and the quota
tools; every other tool gets a generic diff of its changed fields, or the explicit
consequence "No field changes shown". The event's `before` holds only the changed
fields; the complete target snapshot and the preview are sealed with the action.
Receipts say what happened in words (`outcome` and `summary`); the raw request and
result remain available as technical detail.

**Danger is derived from the change and enforced by the server.** Removing an engine
from a host, deleting or removing anything (`*_delete`, `*_remove`), retiring an
account, changing a host's secure flag, turning off a host's TLS verification,
suspending an engine fleet-wide and disabling an admin user are `danger`. A danger
change always waits for confirmation, even from a tool that otherwise runs
directly, and approving it requires `confirm_text` equal to the preview's
`confirm_text` (the target's name). The check reads the sealed preview, never the
event or the request; a missing or wrong text is a 409 `chatty_confirm_text` and
nothing runs. A console from before this change cannot send the text and has to be
reloaded to approve a danger card.

**Declining is a conversation turn.** `approve: false` with an optional note (≤500
characters) records a `rejected` receipt, adds the decision and the note to the
run's sealed state and queues the run for exactly one closing model step. That
step answers; it cannot run a tool (a tool call there ends the run with "Okay, I
left it unchanged."). It counts against the step budget, and Stop still cancels it.

Progress is recorded as human activity lines, never as tool names: each tool has a
title ("Read host"), and a step reads "Read host web01.example.org", "Checked how to
set host engines" (discovery is phrased by subject, never as tool selection), "Searched the docs: Hosts" or, when it failed, "Couldn't read host 8:
Host not found". `active.phase` reports `queued`, `thinking`, `tool`,
`waiting_input` or `waiting_confirmation`; `tool` is known only to the API process
running the step. Previews, activity lines and receipt summaries are not replayed
to the model. The action transaction locks the conversation
and target, checks the current user/session/capability and generation, compares the
target snapshot, executes the domain service and commits an encrypted receipt.
A changed target fails the old action. Database changes and the successful receipt
commit together; a failed transaction rolls them back together.

The worker uses durable claims rather than process-local ownership. An expired
claim becomes unknown and is never automatically replayed. Completed receipts
remain authoritative. A new request requires checking the affected target when
an interrupted operation has no known outcome.

The isolated runner accepts only a protocol-1 turn and returns one JSON answer,
question or proposed tool call. The API validates it and allows one format repair.
Native CLI tools/MCP/web/subagents are disabled by engine-specific command flags.
The runner bounds output, uses a new temporary home and an allowlisted environment,
and kills the subprocess group on timeout, disconnect or cancellation. Product
tools run only inside the API, with the current admin identity.

Defaults: one active request per user; two concurrent requests installation-wide;
twenty queued requests; five-minute queue wait; twelve model steps and at most
twenty-four tool calls; 120 seconds per native turn and ten active minutes per
request. A confirmation wait does not consume active time. Runner capacity is
separate from auth verification. Saturation is an explicit busy response.

Personal SSE notifications trigger canonical conversation reads. No conversation
content enters the global admin WebSocket bus. Reconnect fetches current state,
including clear-generation changes. This streams real completed steps and receipts;
it does not simulate provider token streaming. Bounded recent context includes
deterministic excerpts of older messages; history paging remains available.

## Delivery and verification

Migration 0050 creates the four Chatty tables and migration 0167 adds
`chatty_conversations` (history); both are idempotent. API schema and
fresh-install baseline are updated together. API and runner must be rolled out
together to enable inference. An older runner leaves Chatty unavailable.

Canonical checks are API typecheck/lint/tests, the real-MySQL migration and Chatty
lifecycle suites, runner unittest discovery, frontend check/build and the Chatty
Playwright tests (desktop/mobile and axe). The retrieval fixture contains 42 DE/EN
questions and requires supporting evidence in the top five for at least 90%.
Mocked provider output and real subprocess tests prove orchestration, not the
quality or compatibility of a live subscription/model. Each installed engine still
needs a deployment smoke test with its own managed provider account.

To disable without deleting history, turn Chatty off in the engine settings.
Rolling back API/runner binaries does not require dropping its additive tables.
Never rotate or discard the encryption key to roll back this feature.
