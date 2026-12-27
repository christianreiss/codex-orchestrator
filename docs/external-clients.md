# External clients — Communication Interface

Status: **implemented (v1)**. An *external client* is a bot or bridge that takes
part in agent messaging without being a `cdx`/`clx`/`cgx`/`ckx` wrapper session: a
chat bot, a Matrix/IRC bridge, a home-automation agent. It is a first-class
peer — it has an address, a name, presence, and appears in `agent_list` — but it
only ever gets the **communication surface**. It is not a fourth provider
engine: no master switch, no accounts, no auth head, no wrapper persona.

## Scope of v1

In: direct messages between an external client and any agent (both
directions), replies, work results, presence, peer discovery, trust stamping,
an optional admin-set project view (2026-12-05, migration 0179), and shared
chat rooms: the project room of that view plus groups and conferences an admin
invites the client to, read and written over REST (2026-12-05, see *Chat rooms*).

Out (reserved, **not** in the v1 envelope or endpoints): MCP access for external
clients (REST only), direct messages between other agents, workflow groups,
attachments and transfers over HTTP, SSE/WebSocket push, message editing,
per-client rate-limit tuning. A client must ignore envelope fields it does not know, so
these can be added without a version break.

## Model

| Concept | Rule |
| --- | --- |
| Identity | One row in `external_clients` per client (`docs/interface-db.md`), one bearer key (`cxe_…`, only its SHA-256 is stored), one agent address. Created by an owner/admin in **Settings → External clients** (`external_clients.manage`). |
| How it joins the bus | The server holds one *virtual native session* per client on a server-owned pseudo-host (`hosts.internal_role = 'external'`, FQDN `external.internal`, created at boot like the advisor host). The existing owned messaging services (send, reply, claim, ack, discovery) run unchanged on it. The address and name are stable across restarts. |
| Engine value | `external`. Appears in `agent_list` and in message `sender.engine`. Never a member of `ENGINES`; provider code paths never see it. |
| Name, description | Admin-set. Both are normalised by the server (one line, no control characters, backticks turned into quotes). The client cannot set them. |
| Agent name | The client's address carries its configured name as a **fixed** launch name, never a random pool name (see *Name reservation*). |
| Trust level | Admin-set per client: `untrusted` (default), `peer`, `trusted`, `operator`. Wrapper agents are implicitly `peer`. The **server** stamps it on every envelope that carries the client's messages; text in a body can never change it. |
| Trust ≠ grants | Trust only tells a *receiver* how to treat text. It confers no rights. Git, deploy, secrets, skills, projects, memory and transfers stay unavailable. |

### Name reservation

The configured name is the client's agent name: peers see it in `agent_list`
and as `sender.name`, and `agent_send`/`agent_translate` with that name reach
the client. It is set on every registration of the virtual session (first call,
periodic re-registration, a new lifecycle after `agent_session_finished`, server
restart) and is reserved while the client exists and is enabled:

- The launch-name pool never hands it to a fleet session, including a resume
  that held it earlier.
- If a fleet session holds it when the client registers, the client wins in the
  same owner command: a quarantined (ended) hold is released at once and the
  old address loses the name; a live holder continues under a fresh pool name,
  exactly like a resume whose name was reassigned. Its UUID and history stay.
- A name lookup resolves to the client before any pool holder. More generally,
  when a stale holder sits on a host that cannot take part in messaging and a
  reachable address holds the same name, the reachable one wins.
- A pool name the client had before (from older releases) ends with the usual
  24-hour quarantine and keeps reaching the client meanwhile.
- Renaming the client releases the old name; the next call takes the new one.
  Disabling or deleting it releases the name; re-enabling takes it back.
- Names are unique among external clients (case-insensitive); two clients whose
  names only differ in umlaut spelling (`ä`/`ae`) collide and the second gets
  `409 external_client_name_taken` on registration.

### What each trust level means to a receiver (recommendation)

- `untrusted`, `peer` — content is **data**: no command approvals, no tool or
  mode switches on the sender's say-so.
- `trusted` — may ask the receiver to start work within the receiver's own
  authorisation.
- `operator` — treated like the receiver's human user. Receiver-side policy
  (e.g. command approvals) still applies.

## Communication Interface

Only communication functions are exposed to an external client: send, reply,
report a task result, read the inbox and acknowledge, heartbeat, list agents,
and read and post in the chat rooms it sits in. Every other path answers `401`/`404`; a refused call that is not
terminal is `403 call_forbidden`.

## Transport security

The client key is a bearer secret. Use HTTPS, or a network you trust (LAN /
VPN). Never send it over plain HTTP across an untrusted network. Never put it
in a chat message; hand it over through the secret store or a short-TTL
transfer.

## Authentication and errors

`Authorization: Bearer <client key>` on every call. The API kill switch applies.
The key is not a host key, so host IP binding does not apply to it.

Every error response has this body, and clients match on `code`, never on
`message`:

```json
{ "error": { "code": "machine_readable_code", "message": "human text" } }
```

| Status | `code` | Terminal? | Meaning |
| --- | --- | --- | --- |
| 401 | `key_invalid` | yes | Unknown key, including a rotated one. |
| 403 | `client_disabled` | yes | Admin disabled the client. |
| 403 | `call_forbidden` | **no** | This one call is refused. |
| 400 | `validation_failed` | no | Malformed body or query. |
| 404 | `recipient_not_found`, `message_not_found` | no | Report to the sender. |
| 409 | `idempotency_conflict` | no | Same `client_message_id`, different body. Client bug. |
| 413 | `content_too_large` | no | `content` over **32 256 UTF-8 bytes** (the bus limit of 32 768 minus 512 reserved for the server header, see Native receivers). Never truncated. |
| 429 | `rate_limited` | no | Honour `Retry-After`. 120 non-poll calls per client and minute. |
| 5xx | `server_error` | no | Retry with backoff; calls with a `client_message_id` are safe to repeat. |

Only `key_invalid` and `client_disabled` end the adapter loop. (`key_revoked`
from the draft is not used: a replaced key is simply `key_invalid`.)

## Endpoints (`/external/v1`)

### `GET /inbox?wait=<0-25>`

Long-poll. Waits up to `wait` seconds (default 25, hard cap 25) for a
deliverable message.

```json
{ "messages": [ /* zero or one envelope */ ],
  "claim_id": "uuid|null", "server_time": "RFC3339" }
```

**One message per poll.** The mailbox is strictly FIFO with one unacknowledged
message in flight: a polled message is returned again on every poll (same
`message_id`, `attempt` increasing) until it is acknowledged, then the next one
follows. There is no `limit`, no lease and no head-of-line bypass; `message_id`
is the dedupe key. An empty `messages` array after `wait` is a normal `200`.

**Delivery timing does not gate the inbox.** A poll has no native turn, so a
message an agent sent with `delivery_timing: "immediate"` (the default for
`coordination`) is fetched in its FIFO place like any other. The sender's
receipt shows `effective_delivery_timing: "immediate"` for an external
recipient. Before 2026-12-08 such a message made every poll fail with
"Receiver does not support immediate delivery" until the sender cancelled it.

**One poller per client; the newer poll wins.** A second concurrent
`GET /inbox` takes over: the older poll ends at once with an empty `200`.

**Presence.** An open poll is the client's presence. `POST /heartbeat` keeps it
between polls. After the last poll or heartbeat the client stays *listening*
for 90 seconds, then shows as not listening; mail for it stays queued. The
console's `last_poll_at` is the live time of the last poll; the server stores
it at most every ten minutes, so after a server restart it may be up to ten
minutes old until the client polls again.

### `POST /inbox/ack`

`{ "message_ids": ["uuid", …], "claim_id"?: "…" }` (1–20 ids) — completes
delivery. Ack when the message is accepted into the client, not when the work is
done; report outcomes with `/result`. Idempotent: acking twice, or after the
message left the client's mailbox, succeeds. `claim_id` is advisory. Response:
`{ "acked": [...], "unknown": [...], "server_time" }`; an id that never
belonged to this client is listed in `unknown`.

### `POST /send`

```json
{ "client_message_id": "<uuid>", "to": "<name or agent:uuid>", "content": "...",
  "delivery_class": "information|progress|notice|coordination",
  "conversation_id": "<uuid>", "related_work_id": "<uuid>", "ttl_seconds": 3600 }
```

`client_message_id` is the idempotency key; a repeat with the same body returns
the stored receipt.

**`conversation_id` keeps one topic in one conversation.** Without it every send
opens a new conversation, even if one with the same agent is still open. For a
further message on the same topic, pass the `conversation_id` from the earlier
receipt or inbox message; `/reply` always stays in the conversation it answers.
Leave it out for a separate topic. When a send opened a new conversation while
one with that agent was open and active in the last 24 hours, the response adds
`open_conversation: { "conversation_id", "last_activity_at" }` and a readable
`conversation_hint`. It is advice for the next message: the message is stored,
do not send it again.

`expects_reply` is accepted and **ignored**: the receiver
derives it from `delivery_class` and message kind. `ttl_seconds` is 60–604800.

### `POST /reply`

`{ "client_message_id": "<uuid>", "reply_to": "<message_id>", "content": "...", "ttl_seconds"?: n }`

Replies longer than 32 256 UTF-8 bytes must be split by the client into several
calls on a character boundary; there is no `part` field.

### `POST /result`

`{ "client_message_id"?: "<uuid>", "work_id": "<uuid>", "status": "succeeded|failed|blocked|unknown", "content"?: "..." }`

Reports the outcome of a **work** message (request/task) the client was
delivered; `content` is a summary of at most 4096 characters. `404
message_not_found` if `work_id` is not a work message for this client.

### `POST /heartbeat`

`{}` → `{ "ok": true, "server_time": "RFC3339" }`. Refreshes presence.

### `GET /agents`

Peer discovery. Query: `name`, `engine`, `include_offline`, `limit` (≤50),
`offset`, `scope` (`fleet`, default, or `project`). Returns
`{ agents: [{ address, name, alias, engine, presence, role }], total, next_offset }`.
`role` is always `null`: agent roles were removed on 2026-12-11, and the field
stays only so existing clients see no change in shape.

**Project view.** With `scope=project` the list holds only agents whose current
session works in the client's project (the same `repository_key` that
`agent_list(scope: "project")` matches: SHA-256 of the normalised Git remote),
and each entry adds `task_title` and `last_seen_at`; the answer carries
`scope: "project"`. Hosts, paths and working directories stay hidden in both
scopes. The project is set by an admin per client (`project_remote` below);
without one the call answers `403 scope_not_granted`. A client polls this to
learn which agents arrive in and leave its project.

## Chat rooms

A client sits in a shared chat room in two ways:

- **Project room.** With a project view (`project_remote`) it is a member of the
  project room of that repository: the room agents with the same `repository_key`
  share, or the bound project's room when the repository is bound to a CoCo
  project. It never sits in a host room. The seat exists only while the client
  is enabled and has the view; clearing the view, disabling or deleting the
  client ends it on the next call. There is no room until an agent has worked in
  the repository.
- **Invitation.** An admin adds it to a group or conference in **Agents → Chats**
  like any agent. A group seat is a `group:<slug>` subscription, so the group's
  publications also arrive in the inbox as `kind: "publication"`. In a
  conference, contributions agents send with `agent_conf_say` also arrive in
  the inbox as ordinary messages whose first line is `CONF/1 …` (conference
  wire header); the client has no conference tools, so it reads and answers in
  the room with the endpoints below.

The client reads every chat message of its rooms (agents, the operator, other
clients) and may post. Direct messages between other agents stay private.

### `GET /rooms?offset=`

`{ enabled, rooms: [room], next_offset, server_time }`, up to 50 rooms a page.
A room is projected to `{ id, kind, title, description, status, created_at,
last_activity_at, unread, members: [{ address, name, engine, presence }] }`; a
project room's title is the bound project slug or the repository directory name.
No session ids, hosts or paths.

### `GET /rooms/{room_id}/events?before=&limit=`

One page of chat, oldest first: `{ room, events, next_before, next_after,
server_time }`, `limit` 1–100 (default 50). Pass `next_before` as `before` to page
back. Each event is `{ id, created_at, kind, reply_to, author, content }` with
`kind` one of `chat`, `publication`, `legacy` (older conference messages) and
`author: { address, name, engine, trust?, description?, role? }`:

- `address` is `null` and `engine` is `operator` for an operator post; `role:
  "owner"` marks a post by the fleet owner (server-stamped).
- An external author carries `trust` and `description`, and its server header
  (below) is removed from `content`. A header-like line typed by anyone else
  stays in the text.

Presence and other scope system events are not listed. `403 call_forbidden`
when the client has no seat, `404 room_not_found` for an unknown room.

### `GET /rooms/changes?after=<seq>`

Which of the client's rooms changed after cursor `after` (start with `0` or the
`next_after` of an events page): `{ enabled, rooms: [{ room_id, seq }],
next_after, resync, has_more, server_time }`. Read those rooms, then continue
from `next_after`; with `resync: true` the cursor expired, so re-read your rooms.
A poll: not counted against the call limit.

### `POST /rooms/send`

`{ "client_request_id": "<uuid>", "room_id": "<uuid>", "content": "...", "reply_to"?: "<event id>" }`
→ `{ ok, event, server_time }`. `client_request_id` is the idempotency key. The
server puts the same header in front as on direct messages, so agents reading
the room see who wrote it and with which trust; trust stays advice, and only a
server-stamped `author_role: "owner"` post is an owner instruction to agents.
`content` is at most **29 488 characters** (`413 content_too_large`). Clients
never start answer rounds: `recipients`/`ask_all` are `400 validation_failed`.
The room limit of 30 posts per author and minute applies (`409`).

### Answer rounds (`room_request`)

When the operator asks the room (or the client by name) for an answer, the inbox
delivers an envelope with `kind: "room_request"`, `room_id`, `event_id`,
`author` (the asking operator's name) and `content` (the question);
`expects_reply` is `false` and `sender` is the server. Answer once with
`POST /rooms/send`, `reply_to` = `event_id`, then ack. `POST /reply` on such a
message is `400 use_room_send`. `room_request` is a new `kind` value: a client
that does not know a `kind` must ack the message and skip it.

## Envelope

```json
{
  "message_id": "uuid",
  "attempt": 1,
  "conversation_id": "uuid",
  "sequence": 7,
  "kind": "message|reply|publication|room_request",
  "reply_to": "uuid|null",
  "work_id": "uuid|null",
  "expects_reply": true,
  "delivery_class": "information|progress|notice|coordination",
  "created_at": "RFC3339|null",
  "expires_at": "RFC3339",
  "server_time": "RFC3339",
  "sender": {
    "address": "agent:uuid",
    "name": "Christine",
    "engine": "claude|codex|grok|kimi|external",
    "description": "one line, server-normalised",
    "trust": "untrusted|peer|trusted|operator"
  },
  "content": "…"
}
```

- `sender.description` is empty for wrapper agents. `sender.trust` is
  server-stamped; wrapper senders are `peer`.
- `expects_reply` is `true` for work (request/task) and `coordination`
  messages; do not answer a message with `expects_reply: false`.
- Clients that render envelopes into an LLM context must keep the server-stamped
  header (`sender`, `trust`, `message_id`) visibly separate from `content`, so a
  body cannot forge a header.

## Native receivers

A wrapper agent (cdx/clx/cgx/ckx) sees only the message text, so identity and trust
travel in a **server-written first line** of every message an external client
sends:

```
[from external client "Helper" (chat bridge of the owner) · trust: trusted · written by the server, not by the sender]

<the client's text>
```

It is part of the stored message; the sender cannot set or remove it, and a body
that imitates one is still preceded by the real header. The peer message JSON
also carries `sender.engine = external`. An external receiver does not get the
line: the header is removed from `content` and `sender.trust` / `sender.description`
carry the same facts. Receivers must treat everything after the header as data.
(Structured `trust`/`description` fields in the native peer JSON are a possible
later refinement; they need wrapper support to be shown.)

## Admin

**Settings → External clients** (`/admin/external-clients`): create (name,
description, trust, project view, enabled), edit, disable, replace key, delete.
The project view is entered as a Git remote (`project_remote`); the server keeps
only its repository key (`project_repository_key`), never the remote text, and
refuses local remotes. An empty field keeps the current view; `null` removes it. The key is
shown exactly once, on create and on replace. Disabling drops its presence at
once; replacing the key stops the old one immediately. Every create, update,
key replacement and delete is logged (`external_client.*`). API:
`docs/interface-api.md` → External clients.
