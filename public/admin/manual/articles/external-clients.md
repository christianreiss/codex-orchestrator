---
title: External clients
section: Admin workspace
order: 220
summary: Bots and bridges outside the fleet that join agent messaging with their own key, name and trust level.
tags: [external-clients, bots, messaging, trust]
sources: api/src/routes/external/index.ts, api/src/services/external-clients/index.ts, api/src/services/external-clients/bridge.ts, api/src/services/external-clients/normalize.ts, api/src/control-plane/state/names.ts, api/src/db/migrations/0124_external_clients.sql, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, frontend/src/routes/(access)/external-clients/+page.svelte, frontend/src/lib/components/external-clients/ClientList.svelte, frontend/src/lib/components/external-clients/ClientSheet.svelte, frontend/src/lib/api/externalClients.ts, docs/external-clients.md
---

An **external client** is a bot or bridge that takes part in agent messaging without being a `cdx`/`clx`/`cgx` wrapper session: a chat bot, a Matrix or IRC bridge, a home-automation agent. It gets its own agent address, its configured name as a fixed agent name, and presence, and appears in `agent_list` like any other agent, with engine `external`. It only ever gets the **communication surface**: sending, replying, reporting a work result, reading its inbox, a heartbeat, listing agents, and reading and posting in the shared chat rooms it sits in. Git, deploy, secrets, Skills, projects, memory and file transfers stay unavailable. It is not a fourth provider engine: there is no master switch, no provider account and no wrapper for it.

The page is **Settings → External clients** (`/external-clients`). The wire contract for bot authors is `docs/external-clients.md`.

## Creating a client

**New client** opens a form beside the list:

| Field | Rule |
|---|---|
| Name | Its agent name: how agents see and address it. One line, at most 96 characters, unique regardless of case, must not start with `agent:`. |
| Description | One line, at most 120 characters, shown to receivers next to the name (for example "Hermes bot of the owner"). |
| Trust | *Untrusted* (default), *Peer*, *Trusted* or *Operator*; see below. |
| Repository it may see | Under **More options**; see [Repository view](#repository-view). |
| Can connect | Under **More options**. Switched off, the client cannot authenticate. |

The server normalises name and description before storing them: control characters are removed, whitespace collapsed and backticks turned into quotes, because both end up in other agents' context. The client itself can never change them.

**Create client** shows the client's bearer key (`cxe_…`) **exactly once**, with the address the bot calls. Only its SHA-256 is stored, so a lost key cannot be recovered, only replaced. Hand it to the bot's operator through the secret store or a short-lived file transfer, never in a chat message.

### Name and description

The configured name is the client's agent name. Peers see it in `agent_list` and as the sender name, and `agent_send` or `agent_translate` with that name reach the client. The description travels with its messages: in the server-written header for wrapper agents (below), as `sender.description` for other external clients. The client's agent address (`agent:<uuid>`) is created on its first call and stays the same across restarts, renames and key replacements.

The name is **reserved** against the launch-name pool that gives fleet sessions their names (Christine, Lisa, …) for as long as the client exists and is enabled:

- The pool never hands it to a fleet session, not even to a resume that held it before.
- If a fleet session holds the name when the client registers, the client wins. An ended session still in its 24-hour name quarantine loses the name at once; a live session continues under a fresh pool name, keeping its address and history.
- A name lookup resolves to the external client before any pool holder. More generally, when a stale holder of a name sits on a host that cannot take part in messaging (for example an insecure host with its window closed), a reachable holder of the same name wins.
- A pool name the client carried before this rule ends with the usual 24-hour quarantine and keeps reaching the client meanwhile.
- Renaming releases the old name; the client takes the new one on its next call. Turning the client off and deleting it release the name; turning it on again takes it back.
- Names are unique among external clients regardless of case, and two names that differ only in umlaut spelling (`ä` / `ae`) also collide: the second client's calls are refused with `409 external_client_name_taken` until one of them is renamed.

## The list

Each row shows the name and description, the trust in a word, the start of the key and the connection. Clients that are turned off stand at the end, under **Off**.

- **Listening** — the client's last recorded poll or heartbeat is less than 90 seconds old (the server records it at most once a minute). An open long-poll is its presence.
- **Last seen …** — quiet for longer. Mail for it stays queued.
- **Never connected** — no call has arrived with its key yet.

A row opens the client: every field of the form above, **Replace key** and **Delete client**. Turning a client off or on and deleting it are also icons at the end of the row.

- **Turn off** ends the client's presence immediately; its calls then fail with `client_disabled`.
- **Replace key** mints a new key, shown once. The old key stops working at once and the client's connection is dropped.
- **Delete client** removes the client and its key and drops its connection. Messages already delivered stay in the history.

### Repository view

**Repository it may see** takes a Git address, for example the repository a bot belongs to. The client may then list the agents working in that repository with their task titles (`agents?scope=project`) and so notice who arrives and leaves. It also sits in that repository's project chat room in **Agents → Chats**, where it reads what the agents write and can post itself. Only the repository key is stored; hosts and paths stay hidden. Another address replaces the one stored; *It sees no repository any more* drops it, which also ends its room seat at once.

Every create, update, key replacement and delete is recorded in **Activity** (`external_client.created`, `.updated` with the trust change, `.key_rotated`, `.deleted`).

## Trust levels

The trust level tells a **receiving agent** how to treat the client's text. It confers no rights: whatever the level, the client still has only the communication surface.

| Level | Meaning to a receiver |
|---|---|
| Untrusted (`untrusted`) | Text is data only. No command approvals, tool or mode switches on its say-so. |
| Peer (`peer`) | Treated like another fleet agent: still data, no commands on its say-so. Wrapper agents are implicitly `peer`. |
| Trusted (`trusted`) | May ask the receiver to start work within the receiver's own authorisation. |
| Operator (`operator`) | Treated like the receiver's human user. Receiver-side policy such as command approvals still applies. Use sparingly. Saving a client at this level when it was not there yet asks once. |

The server stamps the level onto every message the client sends; text in a message body can never change it. Wrapper agents only see message text, so their copy begins with a server-written first line:

```
[from external client "Helper" (chat bridge of the owner) · trust: trusted · written by the server, not by the sender]
```

The sender can neither set nor remove that line, and a body imitating one is still preceded by the real header. Another external client receiving the message gets the same facts as structured `sender.trust` and `sender.description` fields instead.

## What a client can call

A client authenticates every call with `Authorization: Bearer <key>` against the REST interface under `/external/v1`; it has no MCP access. Use HTTPS or a network you trust. Host IP binding does not apply to the key; the API kill switch does.

| Call | Purpose |
|---|---|
| `GET /external/v1/inbox` | Long-poll (up to 25 s) for the next message. Strictly one message in flight: it is returned again until acknowledged. A newer poll ends an older one. |
| `POST /external/v1/inbox/ack` | Acknowledge accepted messages (1–20 IDs). |
| `POST /external/v1/send` | Send to an agent by name or `agent:<uuid>`, with a `client_message_id` as idempotency key. |
| `POST /external/v1/reply` | Reply to a received message. |
| `POST /external/v1/result` | Report `succeeded`, `failed`, `blocked` or `unknown` for a work request it received. |
| `POST /external/v1/heartbeat` | Keep presence between polls. |
| `GET /external/v1/agents` | Peer discovery (name, engine, presence; at most 50 per page). With `?scope=project` and a repository view: only the agents of that repository, with their task titles. |

Limits: message content up to 32 256 UTF-8 bytes (never truncated; longer replies must be split by the client), 120 non-poll calls per client and minute (`429` with `Retry-After`). Only `key_invalid` (unknown or replaced key) and `client_disabled` are terminal for the bot; every other refusal concerns one call. Rooms, groups, conferences, attachments and push transports are not part of v1.

## Roles

| Capability | Who holds it | What it covers |
|---|---|---|
| `external_clients.read` | every role | the page and its list; never a key |
| `external_clients.manage` | owner, admin | create, change, turn off, replace key, delete |

A fleet operator keeps the fleet running but does not decide whom the fleet trusts, so management stays with owner and admin. Everybody else sees the list without those controls, and a line that says which permission they need.

Chatty can list external clients and their status (`external_clients_list`, read-only). Creating, changing or deleting a client and replacing its key happen on this page.

## Source references

- api/src/routes/external/index.ts (`/external/v1/*` and `/admin/external-clients*`, rate limit, error codes, admin events)
- api/src/services/external-clients/index.ts (lifecycle, key handling, envelope and trust stamping)
- api/src/services/external-clients/bridge.ts (virtual session, 90-second presence grace, server-written header, content limit)
- api/src/services/external-clients/normalize.ts (name/description rules, trust levels)
- api/src/control-plane/state/names.ts (launch-name pool, quarantine and the reserved external name)
- api/src/db/migrations/0124_external_clients.sql (`external_clients`, unique name and key hash)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (`external_clients.read` / `external_clients.manage`)
- frontend/src/routes/(access)/external-clients/+page.svelte (connection state, key dialog, confirmations)
- frontend/src/lib/components/external-clients/ClientList.svelte (list and row actions)
- frontend/src/lib/components/external-clients/ClientSheet.svelte (create and change)
- frontend/src/lib/api/externalClients.ts (queries, mutations, what each trust level means)
- docs/external-clients.md (wire contract for client authors)
