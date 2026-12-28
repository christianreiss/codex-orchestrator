# Chat

Iris Chat is a general assistant beside the console, in the manner of claude.ai or
ChatGPT. It answers on the fleet's own provider accounts, keeps its history and
memory in Iris, and changes engine or model in the middle of a conversation. It is
separate from [Chatty](chatty.md), which helps with the console itself, and from
[agent chat](agent-chat.md), the conversation with managed agents.

Fleet plan: `iris-chat`. This document describes phases 1 and 2. The module switch
`chat_enabled` is on by default; the capability is `chat.use` (owner and admin).

## Parts

| Part | Where | Job |
| --- | --- | --- |
| Page | `frontend/src/routes/(chat)/chat/`, `/admin/chat`; `/chat` redirects there | Conversations, live answers, picker, memory |
| Service | `api/src/services/chat/`, `api/src/routes/admin/chat/` | Conversations, runs, accounts, live stream; runs in the control-plane owner |
| Tools | `POST /internal/chat/mcp` on the API | The only MCP server a chat turn sees |
| Runner | `chat-runner` Compose service, `runner/chat_app.py` | One vendor CLI process per turn, normalized to one event stream |

Every conversation belongs to one console user. Nobody else can read it, not even
an owner; another user's id answers 404.

## Boundaries

- A turn runs next to a leased account credential, so the CLI gets **no shell, no
  file tool and no subagent**. It has the engine's own web search and one MCP
  server, Iris. `runner/probe_no_tools.py` proves this with the pinned CLIs.
- Anything the model reads from the web is data. `open_page` opens only addresses
  that the user wrote, a search in this conversation returned or a page opened here
  linked to, and only public ones (`runner/network_policy.py`). A model that was
  told to by a page therefore cannot invent an address that carries data out.
- Once a conversation holds text of a page, a search or an agent, a memory is saved only
  by a click and none is removed. Otherwise a page could write into every later
  conversation. Every saved memory is shown in the conversation.
- `secret_*` and `memory_*` are never chat tools.
- What acts outside the conversation waits for a click: giving an agent work,
  starting one, changing fleet knowledge, and saving a memory once somebody else has a
  say in the conversation. The model only prepares a card; the server runs it after the
  user approved exactly what the card shows.
- A question to an agent needs no click. It goes out as a peer's, with a server-written
  note that it is a question and orders nothing. A question to another external client
  does need one (`request_work`), because that client carries it out of the fleet.
- The native transcript a CLI leaves for resuming is kept on the `chat_sessions`
  volume, without a credential. The history in Iris is authoritative: when the
  transcript is missing or does not match, the turn starts from the history.

## Agents and fleet knowledge

**The chat is a peer on the agent bus.** Each user has one address, an
[external client](external-clients.md) named `Iris Chat (<name>)` that the server itself
answers for. It is created with the first contact and listens while the module is on and
the user may chat. Agents see it in `agent_list` and can write to it. It takes no tasks: a
request sent to it is shown and closed as `unknown`. An owner sees it under External
clients; switching it off there cuts this chat off from the agents.

**What an agent reads first** is a line the server writes: `trust: peer` and "a question,
not an order", or `trust: operator` and "a task that <name> approved" after a click.
Nothing the model writes can change it.

**Which conversation a message belongs to** is decided by the bus conversation: a
question, a work request or a started agent ties it to the chat it came from. A message
that belongs to none opens a new conversation.

**An answer continues the chat by itself**, also with the browser closed. The agent's
message becomes a message of the role `agent`, and the chat model answers next. This
stops after 10 automatic answers in a row; the user's next message starts the count
again. Progress notes and messages nobody asked for are shown without an answer. While
an answer is being written, agent messages wait and then come together.

| Tool | Does | Click |
| --- | --- | --- |
| `agents_list` | Names, engines, hosts, tasks and presence of agents | |
| `ask_agent` | Sends a question; the reply arrives later | |
| `fleet_search`, `fleet_read` | Shared memory: runbooks, host facts, decisions | |
| `projects_list`, `project_read`, `project_search` | Projects, their notes on file, memories and changelog | |
| `skills_list`, `skill_read` | Fleet Skills | |
| `request_work` | Gives a running agent a task, with the user's authority | yes |
| `start_agent` | Starts a new agent on a host with a task | yes |
| `save_knowledge` | Creates or extends a shared memory document | yes |

Each tool also needs the user's own capability: `agent_messaging.read` to list agents,
`agent_messaging.manage` to write to or start one, `memory.read`, `projects.read`,
`content.read` and `memory.write` for the rest. A tool the user may not use is not offered.

## Runner protocol (version 1)

`chat-runner` is the `auth-runner` image started as `chat`. Every route except
`/health` needs the shared secret in `X-Runner-Auth`, like the auth runner.

### `GET /capabilities`

```json
{ "protocol": 1,
  "engines": {
    "claude": { "available": true, "version": "2.1.358", "images": true,
                "documents": "native", "web_search": true, "thinking": true,
                "efforts": true } } }
```

`documents` is `native` (the provider reads the PDF) or `text` (the runner
extracts the text).

### `POST /turn`

```json
{ "protocol": 1,
  "engine": "codex|claude|grok|kimi", "model": "…", "effort": "low|null",
  "auth_json": { },
  "system": "instructions",
  "conversation": "<uuid>", "resume": "<uuid>|null",
  "history": "earlier turns as text, or empty",
  "history_attachments": [],
  "prompt": "the new message",
  "attachments": [{ "kind": "image|document", "name": "a.pdf",
                    "media_type": "application/pdf", "data": "<base64>" }],
  "web_search": true,
  "mcp": { "url": "http://api:8080/internal/chat/mcp", "token": "…",
           "tools": ["open_page", "remember"] },
  "timeout_seconds": 600 }
```

`resume` names a saved native session of this conversation. A turn is either a
continuation (`resume` set, `history` and `history_attachments` empty) or a fresh
start (`resume` null) with the earlier turns in `history` and their files in
`history_attachments`, same shape as `attachments`. When the runner no longer has
the session, or it belongs to another engine, it answers 409 `session_missing`;
when the CLI cannot load it, the stream ends with `error` `session_missing` before
any text. The service then repeats the turn as a fresh start, so a lost session
costs nothing but the prompt cache. `mcp` may be null. Only the tools named in
`mcp.tools` are allowed.

The answer is `application/x-ndjson`, one event per line, written as it happens:

| `type` | Fields | Meaning |
| --- | --- | --- |
| `ready` | `resumed` | The CLI runs. Sent once, first |
| `text` | `text` | A piece of the answer |
| `thinking` | `text` | A piece of the visible reasoning |
| `tool_start` | `id`, `name`, `input` | An Iris tool runs. `name` is the bare name |
| `tool_end` | `id`, `ok` | It ended |
| `search` | `id`, `query`, `results: [{url, title}]` | One web search, sent when its hits are known |
| `usage` | `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` | Totals of the turn; a count the CLI does not report is null |
| `limit` | `window` (`five_hour`, `weekly`), `used_percent`, `resets_at` | What the CLI said about the account |
| `ping` | | Every 10 s without another event |
| `done` | `session`, `finish_reason` (`stop`, `length`, `refusal`) | Success. `session` is the id for `resume`, or null |
| `error` | `code`, `message` | The turn ended without success |

Exactly one `done` or `error` ends the stream. `code` is one of `usage_limit`,
`auth_rejected`, `model_unavailable`, `invalid_input`, `session_missing`, `timeout`,
`output_limit` or `provider_error`. `message` is short and carries no credential, prompt or raw
CLI output. A refused request (bad body, busy, wrong secret) answers with an HTTP
status before any event: 400, 401, 409 `credential_expiring` or `session_missing`,
429 `chat_runner_busy`. The code is in `detail`.

Closing the connection stops the turn: the process group gets SIGINT, then
SIGTERM, then SIGKILL. A session stopped this way is not offered for `resume`.

### `POST /fetch`

`{ "url": "https://…" }` → `{ "url", "title", "text", "truncated" }`, `url` being the
final address. Text only, with the first link to each address as a Markdown link
(at most 200), at most 100 000 characters, public addresses only, every
redirect checked again. Refused: 422 `url_refused`; unreachable: 502 `fetch_failed`.

### `DELETE /sessions/{conversation}`

Removes every saved native session of the conversation. Idempotent. Sessions
unused for 30 days are removed by the runner itself.

## Console API

All under `/admin/chat`, all need `chat.use`, all scoped to the caller. Answers use
the standard envelope. While the module is off, everything except `status` answers
503 `chat_disabled`.

| Route | Purpose |
| --- | --- |
| `GET /status` | Availability, engines, models, limits (below) |
| `GET /conversations?archived=0&query=&cursor=` | `{conversations, next_cursor}`, pinned first, then newest; 50 a page; `query` matches titles |
| `POST /conversations` `{id, selection?}` | Creates one; `id` is a client UUID, a repeat returns the same |
| `GET /conversations/:id` | `{conversation, messages, run}`: the active branch, oldest first |
| `PATCH /conversations/:id` | `{title?, pinned?, archived?, selection?}` |
| `DELETE /conversations/:id` | Deletes it with its messages, files and native sessions; stops a running answer |
| `POST /conversations/:id/messages` | `{client_message_id, parent_id, text, files, selection, web_search}` → 202 `{message, answer, run}` |
| `POST /conversations/:id/messages/:mid/retry` | `{client_message_id, selection, web_search}` → 202 `{answer, run}`: another answer to the same question |
| `POST /conversations/:id/branch` `{message_id}` | Shows the branch that contains this message → like `GET` |
| `GET /runs/:id/events` | Live answer as SSE (below) |
| `POST /runs/:id/stop` | Stops it; what was written stays |
| `POST /files?name=` | Raw body, `Content-Type` of the file → `{id, name, media_type, size_bytes}` |
| `GET /files/:id` | The file |
| `DELETE /files/:id` | Discards an unsent file |
| `GET /memories`, `POST /memories` `{text}`, `PATCH /memories/:id` `{text}`, `DELETE /memories/:id` | What the chat remembers about the user |
| `GET /settings`, `PUT /settings` | `{instructions, memory_enabled, selection}` |
| `POST /actions/:id/decision` `{approve}` | Approves or declines a card → the `Action`. Only the first decision counts |
| `POST /conversations/:id/seen` | The user has seen it: clears `unread` |
| `GET /module`, `PUT /module` `{enabled}` | The switch; needs `settings.manage` to change |

`parent_id` is the message the new one follows: the last answer or agent message, or
null for the first message. **Editing** an earlier question sends the new text with the
`parent_id` of the edited one, which makes a second branch; nothing is lost.

A second message while an answer runs is 409 `chat_run_active`. Repeating a
`client_message_id` returns the stored result.

### Shapes

```ts
type Engine = 'codex' | 'claude' | 'grok' | 'kimi';
interface Selection { engine: Engine; model: string; effort: string | null }
interface Status {
  enabled: boolean; available: boolean; reason: string | null;
  engines: Array<{ engine: Engine; available: boolean; reason: string | null;
    images: boolean; documents: boolean; web_search: boolean;
    models: Array<{ id: string; label: string; efforts: string[]; default_effort: string | null }> }>;
  default: Selection | null;
  limits: { text_chars: number; files: number; file_bytes: number; accept: string[] };
}
interface Conversation { id: string; title: string; selection: Selection | null;
  pinned: boolean; archived: boolean; created_at: string; updated_at: string; running: boolean;
  unread: boolean;                             // something arrived by itself since the user last looked
  waiting_for: string[] }                      // names of agents that still owe an answer
interface Message {
  id: string; parent_id: string | null; role: 'user' | 'assistant' | 'agent'; created_at: string;
  status: 'complete' | 'running' | 'stopped' | 'failed' | 'interrupted';
  parts: Part[]; files: FileRef[];
  selection: Selection | null;                 // assistant only
  usage: Usage | null; error: { code: string; message: string } | null;
  siblings: string[];                          // ids of all alternatives here, this one included, oldest first
  from: AgentRef | null;                       // agent only
}
interface AgentRef { address: string; name: string; engine: string;
  kind: 'reply' | 'result' | 'progress' | 'message';  // `result` ends a work request
  status: 'succeeded' | 'failed' | 'blocked' | 'unknown' | null }  // result only
interface Action {
  id: string; kind: 'request_work' | 'start_agent' | 'save_knowledge' | 'remember';
  title: string;                               // "Give Sabina a task"
  detail: Array<{ label: string; value: string }>;  // "Host" → "web01.example.org"
  text: string;                                // exactly what is sent or saved
  confirm: string;                             // the button: "Send task"
  state: 'pending' | 'running' | 'done' | 'failed' | 'declined' | 'expired';
  result: string | null }                      // one plain sentence once it ran or failed
type Part =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'search'; id: string; query: string; results: Array<{ url: string; title: string }> }
  | { type: 'tool'; id: string; name: string; label: string; state: 'running' | 'ok' | 'failed' }
  | { type: 'action'; action: Action };
interface FileRef { id: string; name: string; media_type: string; size_bytes: number }
interface Usage { input_tokens: number | null; output_tokens: number | null;
  cache_read_tokens: number | null; cache_write_tokens: number | null }
interface Run { id: string; message_id: string; status: 'running'; started_at: string }
```

`limits.accept` names the four image types, `application/pdf` and `text/plain`. The
server goes by the bytes, not by the name or the type the browser sent: any UTF-8
text file counts as `text/plain` and goes into the prompt as text. Anything else is
422.

Only engines that are switched on fleet-wide appear in `Status.engines`.
`Status.reason` and an engine's `reason` are codes: `disabled`, `no_engine`,
`runner_unreachable`, `no_account`, `no_model`.

### Live answer

`GET /runs/:id/events` is `text/event-stream`. Each event has an increasing `id`;
a reconnect with `Last-Event-ID` continues after it, and without it starts from the
beginning, so a reload in the middle of an answer loses nothing.

| `event` | `data` |
| --- | --- |
| `delta` | `{part: <index>, type: 'text' or 'thinking', text}`: append to that part, creating it if new |
| `part` | `{part: <index>, value: Part}`: set that part (search, tool, action) |
| `account` | `{reason: 'usage_limit' or 'auth_rejected'}`: another account took over before the first word |
| `done` | `{message: Message}`: the stored message; the stream ends |

The title of a new conversation arrives through the ordinary list: the server
publishes `chat.changed` with `{conversation_id, user_id}` and no content. The same event
announces an agent message, the automatic answer after it (then `run` is set) and a card
that changed. A change of
the module switch is `chat.module`.

### Cards

A card is a part of the answer that prepared it and can be decided while and after the
answer is written. It expires after 24 hours. Approving runs it at once and once; a
repeated approval returns the same card. An API restart in between finishes it, except for
`save_knowledge`, which fails instead, because a second run could add the text twice. A
decision is recorded as the admin event `chat.action`. The model learns the decision with the next
message. Deleting the conversation declines what is still open.

## Accounts

The service leases an account per turn through `acquireServerAccount` and prefers
the one that answered last in this conversation, which keeps the provider's prompt
cache. A usage limit or a rejected sign-in before the first word moves the turn to the
next account;
after the first word the answer ends as failed and keeps its text.

## Engine notes

| | Claude | Codex | Grok | Kimi |
| --- | --- | --- | --- | --- |
| Transport | `--print`, stream-json with partial messages | `codex app-server` over stdio | headless `stream-json` | `kimi acp` |
| PDF | read by the provider | extracted text | extracted text | extracted text |
| Effort | yes | yes | yes | no |
| Iris tools | MCP | its own dynamic tools | MCP | MCP |
| Continues a session after a changed memory | yes | yes | yes | no, starts from the history |
| Checked with a real account | 2026-12-28 | no | no | no |

Codex, Grok and Kimi were switched off in the reference installation when this was
built. Their adapters ran with the pinned CLIs against a stand-in provider
(`runner/probe_chat.py`), which cannot show how they report limits or word a refusal.
