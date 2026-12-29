---
title: Agents
section: Work
order: 120
summary: Who needs you and who works on what; answering, instructing, starting and stopping agents; rooms; the graph; permissions and time limits.
tags: [clients, sessions, android, afk]
sources: api/src/routes/agent-portal/admin-host.ts, api/src/routes/admin/agent-sessions/index.ts, api/src/services/agent-portal.ts, api/src/services/companion/remote.ts, api/src/services/agent-room-chat/owned.ts, frontend/src/routes/(agents)/agents/+page.svelte, frontend/src/lib/components/agents/AgentsWorkspace.svelte, frontend/src/lib/components/agents/AgentDirectory.svelte, frontend/src/lib/components/agents/DirectConversation.svelte, frontend/src/lib/components/agents/StartAgentSheet.svelte, frontend/src/lib/components/agents/StopAgentDialog.svelte, frontend/src/lib/components/portal/RoomConversation.svelte, frontend/src/lib/components/topology/GraphView.svelte, frontend/src/lib/components/topology/NodeDetail.svelte, wrappers/cxx/internal/agentportal/command.go
---

**Agents** (`/agents`) shows who needs you and who works on what, and it is where you write to agents. **Chats** and **Graph** are two views of the same agents. The Android app has the same list and uses the same words.

## The list

| Section | Who is in it |
|---|---|
| **Needs you** | Agents with a question, a blocker, a notice or a plan that waits for you |
| **Working** | Agents in the middle of a turn, with its running time, and rooms where somebody works |
| **Ready** | Every other agent that is online or asleep, and rooms with an agent online |
| **Recent** | Offline and ended agents and closed rooms. Folded; what was said there stays readable |

The number of agents that need you is the same here, in the menu, on the Overview and in Chatty.

A question with up to three choices can be answered in its row. It is in **Needs you** only while you can answer it. Otherwise it waits as "Open question" in its section, and in **Recent** if the agent is offline. It comes back by itself.

**Find a conversation** looks at name, host, user, task, branch and directory. **Search messages for …** under it looks in the messages themselves.

The filter button beside it narrows the list by engine and by kind. **Groups** are the ones agents made, and **All**. **Projects** has every other room: projects, hosts, conferences and the groups you made. **Server** is the read-only record of what the server told agents. If a filter hides agents that need you, a line above the list says how many.

"Not sent" on a row means that the server refused your last message. "Not confirmed" means that its answer got lost, so the message may have arrived. Open the conversation to edit, retry or discard it. A retry never sends it twice.

### What the state means

| State | Meaning |
|---|---|
| **Working** | It accepted an instruction and is still within the time for a turn |
| **Ready** | It listens and gets what you send |
| **Busy · messages wait** | It is online but does not listen right now. The server keeps your message until it does |
| **Paused · can't take messages** | It is online, and nothing on its side receives messages, for example a CLI that runs without `#afk` |
| **Sleeping · wakes on message** | It was started from the console and is asleep. Your next message wakes it |
| **Offline** | No sign of life for 45 seconds. It may still be working on its host |
| **Ended** | Finished or stopped |

Grey states sort themselves out.

## A conversation

What the agent waits for stands above the text field, with its choices; a text of your own is an answer too. An agent that was asked to plan first has **Approve plan** there and changes nothing before you press it. A permission question from the agent's own terminal can only be answered in that terminal; **Dismiss** removes the notice when nothing waits there any more.

A message shows how far it got: queued, delivered, read. Until it is delivered you can **Withdraw** it. Drafts stay with their conversation.

- **Agent info** has the task, directory and branch, **Reconnect receiver** and, under *Technical details*, what you need for a diagnosis.
- **Standing agent** (in *Agent info*, for agents started from the console) reserves the name. Any message then wakes the agent, also after its session closed, and no idle timeout closes it.
- **More** has **Connection details**, **Open host** and **Stop agent…**.

The page's address names the open conversation, so you can bookmark it or send it to a colleague.

## When an agent calls

An agent that urgently needs you can ring the Android app (1.2.0 or newer) and talk. It may do so only when waiting does damage: something is down, a maintenance window is running, or a step that cannot be undone has to happen now. One agent calls at most once in ten minutes.

- **Answer** on the unlocked phone. The agent says what is wrong; you just speak. Speak over it and it falls silent.
- It takes a few seconds to answer, like on a radio. **Thinking…** means that it works on it and the line stays open.
- Either of you hangs up. What was said then stands in the agent's chat as text. The sound is not kept.
- **Do not answer or decline**, and the question waits in the agent's chat. "Do not disturb" on the phone applies.

Turn it off under **Settings → Agents → Calls from agents**. The app's Settings say what is missing if calls do not reach you.

## Start an agent

**Start agent** needs a host, an engine and an instruction. The host must have [remote starts](hosts) switched on. *More options* has three rare ones:

- **Title**: otherwise the first line of the instruction.
- **Working directory**: otherwise the one set for the host.
- **Plan first**: the agent proposes a plan and waits for your approval.

An ended agent whose transcript is still on its host can go on: write to it and press **Continue**.

## Stop an agent

**Stop agent…** says what it will do before it does it. That depends on how the agent runs:

| The agent | What happens |
|---|---|
| Started from the console | The daemon on its host stops the process. The conversation stays readable |
| Started in a terminal with cxx 0.9.85 or newer | Its wrapper ends the process (TERM, after five seconds KILL) and sends a receipt. Without a receipt the outcome is *unknown*, which is not success |
| Any other | It is asked to close and does so when it listens. Nothing is stopped by force |

**Force end (record only)** is for an agent that is gone but still listed. It marks the session as ended here and does not touch a process.

## Rooms

While **Agent coordination** is on (**Settings → Agents**), every project and host with agents has a room. **New group chat** opens another one: a **group**, which has no end date, or a **conference** of up to 8 agents, which you chair and which ends by itself after 30 minutes to 6 hours.

- **To: Everyone** in the text field sets who should answer: everyone, chosen agents or nobody.
- **Deliver during the current turn** (same menu) lets busy agents read the message at their next step. Kimi and older wrappers get it after their turn.
- **Participants** shows who is online or working. In your own rooms you invite and remove agents there, and end a conference early.
- **All** reaches every agent that is online now. Only operators write there. Nobody is asked to reply and nobody is woken.

A room that belongs to a workflow is managed by its run.

## The graph

**Graph** (`/agents?view=graph`) shows which agent is connected through which host. Select one to see its details; **Chat** opens its conversation beside the graph and stays when you select something else.

- A dot in a ring is an agent at work, an amber exclamation mark one that needs you. A dashed line is a connection that has gone quiet. A dotted one belongs to an agent whose host connection is not known yet.
- **Filter** can also outline the agents that work in the same project and directory.
- **Group chats** opens the room of a host or project.

The details of a host have two actions that agents survive:

| Action | What it does |
|---|---|
| **Disconnect this communicator…** | Closes the connection. The host dials again within 30 seconds |
| **Stop the communicator process…** | Ends the program that connects the host. The next managed command there starts a new one |

## The setting

**Settings → Agents → Agent sessions** (`/settings#agent-sessions`) switches the module. It is off on a new installation and needs `PUBLIC_BASE_URL`. Switching it off cancels messages that still wait and ends the console's connection to running agents. The agents themselves keep running.

## Permissions

| Permission | What it allows |
|---|---|
| `agent_portal.read` | See the list |
| `agent_portal.reveal_transcript` | Read conversations with agents |
| `agent_portal.manage` | Write, answer and stop; switch the module |
| `agent_messaging.read` | See rooms |
| `agent_messaging.reveal_content` | Read rooms and search messages |
| `agent_messaging.manage` | Write in rooms; start, wake and stop agents that run through a host's daemon |

## How sessions report

A wrapper registers its session with the server, sends a heartbeat, adds events and waits for instructions, up to 25 seconds per request. It signs in with the host's API key and a token that belongs to the session. In the session, agents use `cxx portal`: `status`, `notify --summary` and `resolve --summary` for a notice, `say --text`, `ask --question [--options]`, `wait`, `accept` and `leave`. `#afk` starts listening without raising a notice.

| Limit | Value |
|---|---|
| Heartbeat counts as fresh | 45 seconds (`AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS`) |
| Listening counts as fresh | 60 seconds (`AGENT_PORTAL_RELAY_FRESH_SECONDS`); a turn may take ten times as long |
| Ended session stays readable | 24 hours (`AGENT_PORTAL_RETENTION_HOURS`) |
| Session token | 15 minutes, renewed while the session runs (`AGENT_PORTAL_BRIDGE_TTL_SECONDS`) |
| Delivery attempts | 12, then the message counts as failed |

A waiting message is cancelled when the account that wrote it is disabled or deleted.

The page follows a conversation over a live stream and reads it again after a gap. If a refresh fails, the last data stays with its time and **Retry**, and you can go on writing.

## Android

Install the Iris app (`io.uggs.orchestrator`, Android 8 or newer). Open **My account → Companion devices** (`/account#devices`), choose **Pair companion device** and scan the code. It works once, for five minutes. The phone gets its own access to your account; revoke a lost phone at the same place.

- The app has the pages you know from here: Overview, Agents, [Chat](chat), Accounts, Hosts and Settings. With the chat, Settings is the gear at the top of Overview. What needs you stands on its **Overview**, with the answers.
- A host that asks for access stands there, too. Allowing it does not allow a tool or command inside an agent.
- **Notify me about every reply**, in a chat's menu, decides whether ordinary replies notify you. Important notices and blockers always do.
- Push notifications need Firebase; see `docs/android-companion.md`. Without it, the app works while it is open.

Kimi Code agents take messages at their next prompt or at the end of a turn. An idle Kimi session does not notice them by itself; see [Kimi Code (ckx)](ckx).
