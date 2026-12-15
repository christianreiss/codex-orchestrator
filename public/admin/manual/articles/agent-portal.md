---
title: Agents and agent sessions
section: Admin workspace
order: 120
summary: Session settings, remote work, presence, Needs you, and instructing or closing an agent through the Agents page and Android.
tags: [clients, sessions, android, afk]
sources: api/src/routes/agent-portal/admin-host.ts, api/src/routes/admin/agent-sessions/index.ts, api/src/services/agent-portal.ts, api/src/services/companion/remote.ts, frontend/src/routes/(agents)/agents/+page.svelte, frontend/src/lib/components/agents/AgentsWorkspace.svelte, frontend/src/lib/components/agents/AgentDirectory.svelte, frontend/src/lib/components/agents/DirectConversation.svelte, frontend/src/lib/components/agents/StartAgentSheet.svelte, wrappers/cxx/internal/agentportal/command.go
---

The **Agents** page (`/agents`, in the Operate group; previously Active Clients) is the desktop directory and operator chat. Its **Chats** view is described here; its **Graph** view (`/agents?view=graph`, previously Topology) is covered at the end.
The paired Android companion provides mobile chat, decisions and notifications.
The old `/go` webchat, magic links and portal-user management have been removed.

The list applies the same rules as the Android app, with search and engine
selection. **Current** shows **Needs you** (questions, blockers and attention the
server says need you, in warning tone; a task-supervision note stays in the
conversation's timeline and is not listed. It resolves by itself once its cause
is over, and **Mark resolved** on the note closes it earlier; a question is listed only while you
can answer it now: a paused agent's question, and a busy agent's question that takes only buttons,
stay under Working or Ready marked "Open question" and join Needs you once they can be answered), **Working** and **Ready**: live agents,
sleeping remote sessions (they wake on your message) and shared rooms with an online
member. **Recent** ("Show conversations: Current · Recent") holds offline and ended
agents, an offline agent's open question (marked "Open question · answer when
<agent> returns"; it rejoins Needs you by itself) and closed rooms;
their chats stay readable. A question with up to three choices can be answered right
in its row. Every row says one state word (Working, Ready, Busy · messages wait,
Sleeping · wakes on message, Offline, Ended). The same Needs you count appears on the
Overview, on the Agents entry in the sidebar and phone tab bar, and in Chatty; when a
search or engine filter hides some of them, the top of the list says "N more need you"
with **Clear filters**. A message that did not go through stays on its agent's row:
"Not sent" when the server refused it, "Not confirmed" when the answer was lost and it
may have arrived (open the conversation to edit, retry or discard it).

## Agent session settings

The agent session settings (**Settings → Agents → Agent sessions**, `/settings#agent-sessions`) control the existing shared master
switch and show queue health. The switch is seeded off and requires
`PUBLIC_BASE_URL`; disabling it cancels pending operator input and closes relays, so turning it off asks once and names the queued count. Turning it on is one click.
It does not stop the native local CLI. Setup calls this module **Agent sessions**.

## Remote sessions

Remote (host-daemon) sessions are ordinary rows of the list; there is no separate
view. **Start agent** (shown with `agent_messaging.manage`) opens one sheet: choose a
host and engine, supply a title and instruction, optionally a working directory and
"Plan first". When the host list could not be read, the sheet says so and offers
**Refresh hosts**. A sleeping session wakes on your next message ("Waking agent…"); an
ended one with a native transcript offers **Continue** ("Starts the session again on
<host>"). **Stop agent…** in the conversation's More menu asks for confirmation in a
dialog naming the session and host. `/agents?remote=<id>` opens a remote session
directly. Reading its output requires transcript access.

## What the wrappers report

A wrapper registers a session (`POST /host/agent-sessions`), heartbeats it, appends events, long-polls for instructions (`POST /host/agent-sessions/{id}/commands/claim`, up to 25 seconds per poll), acknowledges them, and finishes it — all authenticated by the host API key plus a per-session bridge token that lives `AGENT_PORTAL_BRIDGE_TTL_SECONDS` (default 900). Agents publish to the Agents page and Android through `cxx portal`: `status`, `notify --summary` (raise a *Needs you* notice), `resolve --summary` (withdraw one — the timeline, the relay, current work, and any unanswered question are kept), `say --text`, `ask --question [--options]`, `wait`, `accept`, and `leave`. Opening `#afk` starts listening quietly rather than raising a notice; attention is reserved for an action a person actually needs to take.

Timings come from `api/src/env.ts`: a heartbeat is fresh for `AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS` (45), a relay for `AGENT_PORTAL_RELAY_FRESH_SECONDS` (60), a working turn for ten times the relay window, and an ended session stays readable for `AGENT_PORTAL_RETENTION_HOURS` (24). The deadline-driven portal worker purges expired sessions and bridges. An instruction is retried at most 12 times on 30-second leases before it is marked dead. Delivery re-reads the author as an agent reaches for a message and cancels it when that account has since been disabled or deleted.

## Conversation list and timeline

`GET /admin/agent-sessions` (`agent_portal.read`) returns `enabled`, the server's `generated_at`, its timing windows, and one row per session enriched with the Git Director task and Agent Messaging address for the worktree it sits in. Each row carries the server's `liveness` (live, sleeping, offline, ended) and `needs_operator` (question, blocker, notice or attention, with its time and a short summary); the list never re-derives either from prompts or heartbeats. The page is laid out like a messaging app: the conversation list on the left and the selected conversation on the right. Above the list, **Find a conversation** searches name, host, user, task, branch and working directory, the engine selector narrows by engine, and **Current · Recent** filters the list, all client-side over the last snapshot.

Every row and the conversation header say one state word, with the same words as the Android app:

- **Working** (with its running time): the agent accepted an instruction and the turn is still within its window.
- **Ready**: the instruction relay is open and fresh; the agent receives what you send.
- **Busy · messages wait**: online but not taking messages right now; its receiver still offers the portal source, so the server holds your message until it listens. Answers wait for Ready.
- **Paused · can't take messages**: online without an open relay and without a receiver that holds messages (for example a local CLI running without `#afk`).
- **Sleeping · wakes on message**: a resumable host-daemon session; your next message wakes it.
- **Offline**: the heartbeat is older than the heartbeat window. Current work is unconfirmed; the local engine has not necessarily stopped.
- **Ended**: the session finished or was ended; readable until its retention expires.

**Needs you** is independent of the state word. An open question, blocker or plan sits in the **Question** bar above the composer, with its choices, **Type answer** and, for a plan-mode daemon session, **Approve plan**; it disappears once the snapshot confirms nothing is outstanding, and resolving a notice does not answer a question. The header's **More** menu holds **Agent info** (heartbeat, relay, receiver evidence, reported work), **Connection details**, **Open host** and **Stop agent…**.

Selecting a row opens the conversation. The timeline (`GET /admin/agent-sessions/{id}/events`, at most 500 events per page) streams live over server-sent events (`GET /admin/agent-sessions/events?session_id=…`) with a heartbeat frame every 15 seconds; a stream that goes silent for 45 seconds reconnects with exponential backoff, browser wake reconnects a stale socket, and polling is the fallback. Reconnection catches up from a fresh snapshot and preserves your scroll position when you are reading older messages. Only the current version of a question has active answer buttons.

The composer sends an instruction (`POST /admin/agent-sessions/{id}/messages`) or answers the open prompt (`POST /admin/agent-sessions/{id}/prompts/{promptId}/answer`). **Stop agent…** opens one dialog that names the agent and host and starts with focus on Cancel. Depending on the session it stops a host-daemon process, asks the owning wrapper to stop its native process (and shows the exit receipt), or queues **Ask to close** (`POST …/close`) for the agent to honour. **Force end (record only)** (`POST …/close/force`) writes an event and a terminal state and no queue row, which is why it still works once the agent has gone offline; it does not stop the process, and a second force on an ended session is a no-op. Every write carries a 10-second deadline and one retry under the same request identity, so a lost response cannot become a duplicate instruction; a draft and its original question context survive the failure. A failed refresh keeps the last rows and drafts and shows one strip with the time of the data shown and **Retry**; sending stays available.

## Roles

`agent_portal.read` covers session metadata. `agent_portal.reveal_transcript`
covers message content and streaming, and `agent_portal.manage` covers session
settings, messages, prompt answers and close actions. The console and Android
retain these shared contract names. Every operation rechecks current access.

## Live updates

Authoritative snapshots, scoped SSE, polling fallback and shared WebSocket
invalidations keep sessions current. Session settings invalidate on
`agent_portal.state`; client changes refresh on `agent_portal.sessions.changed`.

## Android companion

Install the Orchestrator APK (`io.uggs.orchestrator`, Android 8+). In the console,
open **Account → Companion devices** (`/account#devices`) and choose **Pair companion device**, then scan the QR in the
app. Check the server address and connect; the code expires after five minutes
and works once. The phone receives its own revocable credential for your account.

The **Agents** tab supports text conversations and answers to agent questions.
Sending a message follows the conversation; toggle **Following** to stop ordinary question and reply
notifications. Explicit important/critical/blocker notices notify eligible devices
regardless of follow state, while
routine progress stays quiet. Firebase configuration is required for background
push, and Android must allow notifications.

The **Approvals** tab reviews existing host-access requests. Open a request to
check its hostname, IP, expiry, and access duration before approving or denying.
This grants host access, not tool/command approval inside an agent. A request
resolved on another device cannot be approved again. Your current console role
controls which operations are available.

Revoke a lost phone under **Account → Companion devices** (`/account#devices`). Signing out on the phone
revokes that device too. If Firebase is not configured, the app still supports
chat and approval review while open. See the repository's
`docs/android-companion.md` for Firebase setup and signed APK builds.

## Work directly in Live Topology

Open the **Graph** view of the Agents page (`/agents?view=graph`; previously Live Topology) to select a session and use **Chat** without leaving its connection graph. The chat keeps its selected conversation when you inspect another node; press that node’s **Chat** button to switch conversations. Drafts stay with their original session.

**Start agent** on a communicator fills in its host; the toolbar action lets you choose any eligible host. A queued start appears as a pending remote session until the host actually starts it. Filters, collapsed branches, centering and fullscreen make larger fleets easier to navigate.

The server link is solid for reported **Persistent** runtime, dashed for **On demand**, and dotted when the mode is **Unknown**. Connection health is separate. Old reports are labeled as last reported rather than assumed current.

Agents in the Graph say the same state word as in Chats (Ready, Busy · messages wait, Sleeping · wakes on message …), and the status filter offers those words. A quiet link, an agent that is not taking messages right now and a wrapper behind the rollout target ("update pending") are shown in grey: each of them sorts itself out. The counts above the graph appear only once the graph was read.

**Ask to close** is cooperative. **Stop the process** uses the owning wrapper when supported (cxx 0.9.85), sending TERM and escalating to KILL after five seconds. The dialog waits for the wrapper’s exit receipt; **unknown** means no recent receipt, not success. Recovery of the stopped execution is disabled. **End the session record**, under More actions, changes the server record without signaling the process. Communicator disconnect and communicator stop have their own separate effects and confirmation dialogs.

## Kimi Code

Kimi Code sessions appear in the same directory with their own icon and label. Their hook receiver accepts queued messages at the next prompt or turn end (`after_turn`); an idle session does not receive an injected turn. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
