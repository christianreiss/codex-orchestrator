# Chat

Iris Chat is a general assistant beside the console, in the manner of claude.ai or
ChatGPT. It answers on the fleet's own provider accounts, keeps its history and
memory in Iris, and changes engine or model in the middle of a conversation. It is
separate from [Chatty](chatty.md), which helps with the console itself (its tools can be
switched on here, "Fleet admin"), and from
[agent chat](agent-chat.md), the conversation with managed agents.

Fleet plan: `iris-chat`. This document describes the whole chat. The module switch
`chat_enabled` is on by default; the capability is `chat.use` (owner and admin).

## Parts

| Part | Where | Job |
| --- | --- | --- |
| App | `mobile/android`, `chat/`; `/companion/v1/chat` | The same chat on a phone ([android-companion.md](android-companion.md#iris-chat)) |
| Page | `frontend/src/routes/(chat)/chat/`, `/admin/chat`; `/chat` redirects there | Conversations, live answers, picker, memory. It stands in the console's `AppShell` and registers its list there (`shellLayout.side`) |
| Service | `api/src/services/chat/`, `api/src/routes/admin/chat/` | Conversations, runs, accounts, live stream; runs in the control-plane owner |
| Tools | `POST /internal/chat/mcp` on the API | The only MCP server a chat turn sees |
| Runner | `chat-runner` Compose service, `runner/chat_app.py` | One vendor CLI process per turn, normalized to one event stream |
| Sandbox | `chat-sandbox` Compose service, `chat-sandbox/` | Runs code a model wrote, reads office files, renders pages; no network, no credential |
| Voice | `chat-voice` Compose service, `chat-voice/` | Speech to text and text to speech on the processor; gets raw sound and text only, holds no credential |

Every conversation belongs to one console user. Nobody else can read it, not even
an owner; another user's id answers 404.

## Boundaries

- A turn runs next to a leased account credential, so the CLI gets **no shell, no
  file tool and no subagent**. It has the engine's own web search and one MCP
  server, Iris. `runner/probe_no_tools.py` proves this with the pinned CLIs.
- An answer paid by the API credit gets no provider key either: its CLI calls the API with a
  token that is good for that one answer, and the key is added on the server ("Accounts").
- Anything the model reads from the web is data. `open_page` opens only addresses
  that the user wrote, a search in this conversation returned or a page opened here
  linked to, and only public ones (`runner/network_policy.py`). A model that was
  told to by a page therefore cannot invent an address that carries data out.
- Once a conversation holds text of a page, a search or an agent, a memory is saved only
  by a click and none is removed. Otherwise a page could write into every later
  conversation. Every saved memory is shown in the conversation. The notes that are taken by
  themselves keep the same line: there the model sees only what the user wrote ("Memory").
- `secret_*` and `memory_*` are never chat tools.
- What acts outside the conversation waits for a click: giving an agent work,
  starting one, changing fleet knowledge, every change of the installation ("Fleet admin"), and saving a memory once somebody else has a
  say in the conversation. The model only prepares a card; the server runs it after the
  user approved exactly what the card shows.
- A question to an agent needs no click. It goes out as a peer's, with a server-written
  note that it is a question and orders nothing. A question to another external client
  does need one (`request_work`), because that client carries it out of the fleet.
- The native transcript a CLI leaves for resuming is kept on the `chat_sessions`
  volume, without a credential. The history in Iris is authoritative: when the
  transcript is missing or does not match, the turn starts from the history.

- Code a model wrote runs only in `chat-sandbox`, never beside a credential. What it can
  reach is the files of the conversation it belongs to.
- A preview of a page or app a model wrote is a document of its own: opaque origin, no
  network, no cookie (below, "Documents").

## Files and code

`chat-sandbox` has no network, no secret and no shared directory. The API talks to it over
a Unix socket on the volume `chat_sandbox_run` and hands files over as bytes, so there is
no queue that foreign code could read and no link the API could follow. Each job gets its
own user id, its own directory on a tmpfs and limits for time, memory, processes and file
size; at its end every process of that user is killed and its files are removed. Two jobs
run at a time.

**Protocol.** `POST /<job>` with one JSON line, then the bytes of its `files` in order; the
answer has the same shape. `GET /health` answers `{"ok": true}`.

| Job | Request | Answer |
| --- | --- | --- |
| `run` | `{language: 'python'\|'javascript'\|'bash', code, files: [{name, size}]}` | `{exit_code, timed_out, stdout, stderr, skipped, files}`: files that are new or changed |
| `read` | `{files: [one]}` | `{text, truncated}`: office, OpenDocument, RTF, EPUB, HTML and PDF as text, a spreadsheet as its first rows, an archive as its listing |
| `sheets` | `{files: [one]}` | `{sheets: [{name, rows, more}]}` |
| `pages` | `{first, last, files: [one]}` | `{count, files}`: pages as PNG |
| `build` | `{kind: 'react'\|'mermaid', files: [one]}` | `{html}` or `{error}`: one self-contained page |
| `export` | `{format: 'docx'\|'pdf', files: [one]}` | `{files}`: Markdown as a Word document or PDF |

**The conversation is the workspace.** `run_code` starts in a directory with every file of
the conversation, newest version of a name first in line, and what it writes there is
attached to the answer and there again next time. Files under `scratch/` are not kept.

| Tool | Does |
| --- | --- |
| `run_code` | Runs Python, JavaScript or Bash and returns the output |
| `view_file` | Shows the model an image or up to 4 pages of a document, so that it can check its own work |
| `read_file` | A file as text, in parts |

An attached file of any type is accepted while the sandbox answers. Its text is taken at
upload and goes into the prompt, up to 200 000 characters; the rest is reachable with the
tools. Without the sandbox the chat reads images, PDF and UTF-8 text, and has no `run_code`.
One conversation holds up to 500 MiB, one run gives back up to 20 files of 30 MiB.

## Documents

A document stands beside the conversation instead of inside it: a text, a page, a small
app, a drawing. The model writes it with `write_document` and changes it with
`edit_document`; every change is a version, also those the user makes.

| Kind | Shown as |
| --- | --- |
| `markdown`, `code` | Rendered by the page like an answer |
| `html`, `svg` | Isolated preview |
| `react` | One component as default export, bundled by the sandbox with `react`, `recharts`, `d3`, `three`, `lucide-react`, `date-fns` and `papaparse`; isolated preview |
| `mermaid` | Drawn in an isolated preview |

**The preview is kept from the network.** `GET /documents/:id/view` answers with
`Content-Security-Policy: sandbox allow-scripts; default-src 'none'` plus inline script,
inline style and `data:` images: an opaque origin without cookies and requests. The console
sends `frame-src 'self'`, so the frame cannot load another address either. That policy has no
word for WebRTC, `preconnect` and name lookups, and a host name alone can carry what is written
in the page; Chrome even connects ahead of a navigation that `frame-src` then refuses.

`Connection-Allowlist: ()` closes all of these, also in frames that the page makes inside itself.
Only a browser that obeys the header is closed (measured 2026-12-30 at a socket and in the
browser's log of name lookups):

| Browser | Still open |
| --- | --- |
| Chromium from 152 (Chrome, Edge; measured 158 to 160) | nothing found |
| Firefox 162 | WebRTC, and `preconnect` (seen as a lookup of its name); both closed with `security.connection_allowlists.enabled`, which is off by default. `X-DNS-Prefetch-Control: off` closes `dns-prefetch` |
| WebKitGTK 2.54 (Safari itself is not measured) | `preconnect`, and a `target=_blank` link; that build has no WebRTC |

A script put in front of the page would not close the rest: a frame with `srcdoc` brings a new
`RTCPeerConnection`, and a script can add a hint at any time. So the page says it instead. When a
page, a search or an agent had a say in the conversation, `trusted` is false and the preview
starts only after a click; in a browser that does not obey the header (`sealsPreview`), the text
beside the button says that it may open a connection. The app closes both ways itself.

## Research

A message sent with `mode: 'research'` is answered by a research that takes minutes, up to
45, and goes on without a browser and after an API restart (`services/chat/research.ts`):

1. **Plan.** The chosen model splits the task into at most six questions, or asks the user
   for the one thing it cannot do without; then that question is the answer.
2. **Search.** Up to four searchers at a time, each its own turn on a middle model with web
   search and `open_page` and nothing else.
3. **Gaps.** The chosen model looks at the findings and may add up to three questions, once.
4. **Report.** It writes from the findings alone, as a `markdown` document beside the chat;
   the answer holds a short summary.

**Only a page that was opened is a source.** A finding needs a quote, and the server looks
for it in the text of a page that this searcher opened; without a match the finding is
dropped. In the report the writer can only name numbers. The server turns them into links
to those pages, removes a number that does not exist and every other address, and adds the
list of sources. A report without a single source fails with `no_sources`.

A restart continues from the stored findings, at most three times. Stopping ends it and
keeps nothing but the progress line.

## Memory

Two things outlive a conversation, and the user can look through, change and delete both in the
chat settings.

**Memories** are single facts the model saves with `remember` while it answers.

**Notes** tell every later conversation what came up in this one (`services/chat/recaps.ts`), so
that who grew roses yesterday and gets a horse today hears that horses eat roses.

- **When.** An hour after the last message. Goes the conversation on, the note is written anew
  after the next hour of rest, from the old note and what is new. Nothing is noted of a
  conversation that has rested for more than 90 days, which also keeps a large import from
  costing anything.
- **What.** One sentence with the heart of it and up to eight points: what the user told, has,
  plans, decided or left open. A conversation without any of it gets no note, and one where the
  user wrote nothing new (a scheduled task, an agent's message) is not even looked at.
- **Who writes it.** A middle model of the conversation's engine, one conversation at a time,
  without tools and without web search. While no account can answer, all notes wait half an hour.
- **Nobody else gets in.** Once a page, a search, a program, an agent or a tool that reads
  elsewhere had a say, in a project shared with agents and in an imported conversation, the
  model sees only the user's own messages and no answer. The title is not used either, because it
  is made from the answer too.
- **Where they go.** Into the instructions of every answer, the newest first, up to 24,000
  characters: the first 16,000 with their points, the rest as one sentence each. What no longer
  fits is found with `search_chats`. What was said in a project stays in the project; its
  conversations also know the notes from outside. The project a conversation is in now counts.
- **The prompt cache.** A running conversation gets a note first written after it began only the
  next day, when its instructions change anyway.
- **Gone with the conversation.** A note belongs to its conversation and is deleted with it.
  Deleted alone, only what is written from then on may be noted again.

**Without memory.** The switch **Memory** above a conversation turns both off for it
(`memory_off`): it gets no memories and no notes and cannot search or read other chats, and it
leaves nothing either. It saves no memory, gets no note (an existing one is deleted at once), and
other chats cannot find it. It stays in the list, and the user's own search finds it. The user's
instructions and the instructions and files of a project still hold. Switched on again, the whole
conversation is noted after its next rest.

`memory_enabled` turns both off for all conversations, `recaps_enabled` only the notes.

## Projects

A project gathers conversations that share instructions, files and memories. A
conversation belongs to at most one and can be moved; deleting a project keeps its
conversations and deletes its files and memories. There are at most 200 projects with
500 MB of files each.

Every answer in a project gets its instructions and the text of its files, as long as
they fit into 120,000 characters together; the others are named and read with
`read_file`, `search_files` or a program. A file of the conversation covers a project
file with the same name. What the model remembers in a project stays in the project.

**`save_to_project`** keeps a text or a document of the conversation as a file of the
project. It writes at once, like `remember`, and prepares a card in the same case: when
somebody else had a say in the conversation. A new text for the instructions always is a
card. The document beside the chat has a button of its own; the user's click needs no card.

### Shared with agents

A project can be connected to a fleet project ("Projects" in the console). The two then
have **one store, the fleet project's**, which every agent on every host reads and writes
with the tools it has (`project_files`, `project_file_read`, `project_file_upsert`,
`project_file_delete`) or with `cxx project file put`:

- The files are the fleet project's files, up to 4 MiB each. A `/` in a name stays, only
  a program finds `docs/plan.md` as `docs_plan.md`.
- The instructions are its file `INSTRUCTIONS.md`; without one there are none. The page
  shows the file as the instructions and not in the list. An answer takes the first
  20,000 characters.
- Both are read again for every answer, so what an agent wrote a second ago counts.
- Conversations and what the chat remembers stay private with the chat. The fleet
  project's own memories, notes and changelog are open to the model with `project_read`.

**Connecting** moves the project's files and instructions into an existing fleet project
or a new one, in one transaction, up to 50 MiB. What is there stays: a file whose name is
taken comes as `plan (chat).md`, one that says the same is not moved twice, and existing
instructions stay in force while the chat's become `INSTRUCTIONS (chat).md`. The page says
what got another name. **Disconnecting** copies files and instructions back and leaves the
fleet project alone. Both can be repeated.

**Two writers.** Nobody overwrites what they have not seen. A change of the instructions
names the version it was made on, a file that replaces another names that one, and a card
holds only for what stood there when it was made. Otherwise the answer is 409 with what is
there now, and the page shows it and asks.

**Trust.** Agents have a say in such a project, so every conversation in it counts as one
that somebody else wrote in: `remember` prepares a card, `save_to_project` always does,
and web previews start on a click. The model is told that the instructions come from the
user and their agents and approve nothing that a card is there for.

**When the fleet project is gone.** The chat stores its id, not its name, so another
project that takes the name later is not mistaken for it. A deleted one leaves the project
without files until it is disconnected; an archived one works on and the page says so.
While projects are switched off or the user may not read them, nothing of it is shown or
used, and disconnecting waits, because there would be nothing to copy.

Reading needs `projects.read`; connecting and writing also need `projects.manage`. An
agent that gets a question, a task or a start from such a conversation is told in the line
the server writes which fleet project has the material.

## History

- **Search**: `GET /search` and the tool `search_chats` look through all conversations
  message by message. All words must stand in one message; case and accents do not
  matter. Messages are sealed, so a search opens them, newest conversations first, for at
  most 15 seconds; `complete: false` says that there may be more. `read_chat` reads one.
- **Long conversations**: when the history to be repeated passes 300,000 characters, its
  older part is summarized once and the newest 160,000 characters stay as they are. The
  summary grows with the conversation. The page still shows everything.
- **Temporary chats** (`temporary: true` on creation) are not listed, not searched, not
  remembered and cannot look into other chats. They are deleted 24 hours after their
  start, unless the user keeps them (`PATCH {temporary: false}`). To keep a chat in the list and
  only out of the memory, see "Without memory".
- **Export**: the branch on show as Markdown, Word or PDF, with documents and programs.
- **Import**: the page reads the export file of claude.ai or ChatGPT in the browser and
  sends the conversations the user picked, up to 100 or 40 MB at a time. The server keeps
  SHA-256 of source and original id, so a second import skips what is there. Imported
  text is material like every other history.

## Tasks

A task sends its text as the user at set times: once, by a cron expression or at an
interval, at least 15 minutes apart. The model prepares one as a card
(`schedule_task`), the user can also create one on the page. Each run is an ordinary
message in a new conversation, or in the same one when `same_chat` is set, and an
ordinary answer: it may do what needs no click, and what needs one waits as a card. A
task may run as research. Runs missed while the server was down collapse into one. A
conversation that is still being answered delays its task. A task without its user's
access or with the module switched off waits.

**Notifications** go to browsers that asked for them (Web Push), when an answer ends
and nobody has seen it. An open page proves nothing: the tab may be hidden, the phone may
have lost its network. So who followed the answer to its end confirms it with
`POST /conversations/:id/seen` within five seconds, as the console and the app do while the
conversation is in front of somebody; without that word everybody is told. In a spoken
conversation the microphone that is still on confirms it. The notifications carry the title of the conversation, the kind of event and
its address, never text of an answer. Only the push services of browser vendors are
accepted as targets. The server's key pair is made at first use and kept sealed; an
address that is gone is forgotten. The user's phones hear of the same events through the app's
own push (`services/chat/phones.ts`), with a word for the event instead of a sentence. A push
whose fate is unclear is sent once more under the same number. Until the conversation has its
name, its title is the beginning of the question; that goes through Google, as the summaries of
agents do.

## Speaking

Every engine can be talked to, because Iris listens and speaks itself: `chat-voice` turns
speech into text (Parakeet v3) and text into speech (Supertonic 3), and the engine answers
in between like any other message. **No sound is kept anywhere**, neither the microphone's
nor the answer's.

- **A conversation** (`talk`): the page streams the microphone. The service notices when
  the user is done, their words become an ordinary message with the mode `voice`, and the
  answer is spoken from its first half sentence on, while the rest is still being written:
  first a few words, then longer and longer pieces, so that the next is ready in time.
  Speaking over it stops the answer; a "mhm" or a cough does not. What an agent's reply
  starts meanwhile is spoken too.
- **Dictation** (`dictate`): only the words, for the input field. A sentence ends there after
  0.9 s of silence, in a conversation after 0.45 s; after an "and" both wait 1.4 s.
- **Reading out** (`read`): one answer, without code, formulas and addresses.
- **A recording** sent as a file (OGG, MP3, M4A, WAV, FLAC, WebM, up to 15 minutes) becomes
  its text. `chat-sandbox` opens the file, `chat-voice` gets the raw sound; the recording
  itself is not kept.

A spoken answer uses the conversation's model at its lowest effort, with the same tools and
the same clicks; what is better read than heard goes into a document. The pause is about:
0.2 s of silence, understanding (0.5 to 1 s), the model's first words (about 1 s) and the
first half sentence as sound (0.5 to 1 s). On eight cores of a 2014 Xeon that was 3 s in
the mean with Claude Opus. A long speech is cut at a breath after six seconds and understood
while the speaker goes on, so the pause stays about the same.

Starting an engine's CLI costs another third of a second. After a spoken answer the runner
therefore starts the next process at once (`keep_warm`, Claude only so far). It waits for its
prompt for at most a minute, two of them at a time, and serves only a turn with the same
account, model, instructions and tools; for every other turn it is thrown away.

**The models are not part of Iris.** `chat-voice` downloads them (1.1 GB) after a click on
the page, pinned and checked by hash: Parakeet TDT 0.6B v3 by NVIDIA (CC BY 4.0), Supertonic
3 by Supertone (OpenRAIL-M, with rules for its use, for example no imitation of real people)
and Silero VAD (MIT). They leave the memory after 15 minutes without use. The switch
`chat_voice_enabled` turns speaking off, without touching the rest.

### The socket `GET /admin/chat/voice/session`

A WebSocket for one microphone and one loudspeaker; same origin, a live session and
`chat.use` for as long as it is open. The page's first message starts it:

```json
{ "type": "start", "mode": "talk", "conversation_id": "…", "selection": { }, "web_search": true, "voice": "F2", "speed": 1.05 }
{ "type": "start", "mode": "dictate" }
{ "type": "start", "mode": "read", "conversation_id": "…", "message_id": "…", "voice": "F2", "speed": 1.05 }
```

Binary messages of the page are its microphone: 16-bit little-endian samples, one channel,
16 kHz, best 512 samples each. It may send them at once, also before `ready`.

| The page sends | Meaning |
| --- | --- |
| `{type: 'played', id}` | This piece was played to its end; without it only three pieces come |
| `{type: 'hush'}` | Stop speaking; the answer is still written |
| `{type: 'finish'}` | The microphone is off; what was said until now is all |

| The server sends | Meaning |
| --- | --- |
| `{type: 'ready'}` | The models are loaded (the first time that takes some seconds) |
| `{type: 'speech'}` | Somebody speaks: pause the loudspeaker |
| `{type: 'resume'}` | It was nothing: go on where it paused |
| `{type: 'heard', text, final}` | What was understood; until `final` it may change |
| `{type: 'hush'}` | Throw away every piece, also the paused one |
| `{type: 'answer', run_id}` | An answer is being written; its events come from `GET /runs/:id/events` |
| `{type: 'audio', id, rate, text}` | The next binary message is this piece: 16-bit little-endian samples, one channel, at `rate` |
| `{type: 'end'}` | Everything of this answer was sent and played |
| `{type: 'finished'}` | Answers `finish`, after the last `heard` |
| `{type: 'error', code, message}` | The answer failed; the conversation goes on |

It closes with 4001 (signed out), 4003 (`voice_missing`, `voice_unreachable`, `voice_off` or another
`code` as the reason) or 1000.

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
| `start_agent` | Starts a new agent on a host with a task; only hosts whose daemon is connected | yes |
| `save_knowledge` | Creates or extends a shared memory document | yes |
| `schedule_task` | Prepares a task (above) | yes |
| `save_to_project` | Keeps a file in the project, or changes its instructions ("Projects") | when shared, or like `remember` |

**A document goes to an agent word for word.** `request_work` and `start_agent` take the id
of a document of the conversation, and the page has the same as a button on the document.
The card shows the task and the whole text at the version that was handed over; a later
change does not touch it. From the button the user's click is the approval, so its card is
already carried out; it stands under the newest finished answer and keeps the id the page
gave it, which is why a second click sends nothing twice. A running agent takes 31 KB in
one message, a new one 95,000 characters; more is refused with `chat_handover_long`.

**A start is not an agent yet.** `agents_list` names the hosts that can start one now
(`start_hosts`) and those that are offline for it (`offline_hosts`). The click checks the
connection again and refuses without leaving an operation behind. The card then waits up to
5 seconds: it says "Started on" once the host has taken the task, otherwise "Waiting for",
and the end after 10 minutes without a taker arrives like a result.

Each tool also needs the user's own capability: `agent_messaging.read` to list agents,
`agent_messaging.manage` to write to or start one, `memory.read`, `projects.read`,
`content.read` and `memory.write` for the rest. A tool the user may not use is not offered.

## Fleet admin

The switch **Fleet admin** below the message field gives one conversation the tools of
[Chatty](chatty.md). It is off in every new, imported or scheduled conversation, is stored
with it (`chat_conversations.fleet_admin`) and needs `chatty.use` (owner and admin), the
same right that opens Chatty (operator decision 2026-12-29: whoever may use one may use
the other, so the chat gets a switch and no locks of its own). It does not depend on
Chatty's own switch in Settings.

| Tool | Does | Click |
| --- | --- | --- |
| `admin_find` | Finds tools by words, with their arguments | |
| `admin_read` | Runs one reading tool; secrets are removed as in Chatty | |
| `admin_docs` | Searches the product documentation | |
| `admin_change` | Prepares one change | yes |

- **One registry.** `chat/fleet-admin.ts` takes `administrationTools()` as it is, so a new
  tool of Chatty is there too. Its links and buttons are not; what exists only as a button
  is a tool here: `host_auto_update`, `host_insecure_close`, `account_verify`, `versions_check`.
- **Every change is a card**, also the small ones that Chatty carries out at once: the chat
  reads the web, Chatty does not. The card shows before and after, and a dangerous one wants
  the name typed.
- **What is checked at the click:** the switch, the user's right to this tool, the typed
  name, and that the target is still what the card showed. If it changed, nothing happens.
- **Off** takes the tools away at once and leaves open cards undecidable (409
  `chat_fleet_admin_off`); declining still works.
- An API restart in the middle never repeats a change. The card then says "Outcome unknown".
- A Skill or a shared memory is replaced only after its whole text was read in the same
  answer (`chatty/read-guard.ts`).
- Research has none of these tools.

## Runner protocol (version 1)

`chat-runner` is the `auth-runner` image started as `chat`. Every route except
`/health` needs the shared secret in `X-Runner-Auth`, like the auth runner.

### `GET /capabilities`

```json
{ "protocol": 1,
  "engines": {
    "claude": { "available": true, "version": "2.1.358", "images": true,
                "documents": "native", "web_search": true, "thinking": true,
                "efforts": true, "provider_url": true } } }
```

`documents` is `native` (the provider reads the PDF) or `text` (the runner
extracts the text). `provider_url` says that a turn may bring the field of that name;
only Claude has it, and a runner that does not name it never gets the field.

### `POST /turn`

```json
{ "protocol": 1,
  "engine": "codex|claude|grok|kimi", "model": "…", "effort": "low|null",
  "auth_json": { }, "provider_url": "http://api:8080/internal/chat/provider/anthropic",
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
  "timeout_seconds": 600,
  "keep_warm": false }
```

`resume` names a saved native session of this conversation. A turn is either a
continuation (`resume` set, `history` and `history_attachments` empty) or a fresh
start (`resume` null) with the earlier turns in `history` and their files in
`history_attachments`, same shape as `attachments`. When the runner no longer has
the session, or it belongs to another engine, it answers 409 `session_missing`;
when the CLI cannot load it, the stream ends with `error` `session_missing` before
any text. The service then repeats the turn as a fresh start, so a lost session
costs nothing but the prompt cache. `mcp` may be null. `provider_url` is left out unless the API credit pays; then the CLI calls it
instead of the provider and `auth_json` is `{"api_key": "<token of the answer>"}`. Only the tools named in
`mcp.tools` are allowed. `keep_warm` asks for the next turn's process in advance ("Speaking").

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

The app has most of these under `/companion/v1/chat`, with a paired device in place of the session
(`routes/companion/chat.ts` lists them); the handlers are the same.

All under `/admin/chat`, all need `chat.use`, all scoped to the caller. Answers use
the standard envelope. While the module is off, everything except `status` answers
503 `chat_disabled`.

| Route | Purpose |
| --- | --- |
| `GET /status` | Availability, engines, models, limits (below) |
| `GET /conversations?archived=0&query=&cursor=&project=` | `{conversations, next_cursor}`, pinned first, then newest; 50 a page; `query` matches titles |
| `POST /conversations` `{id, selection?, project_id?, temporary?, fleet_admin?, memory_off?}` | Creates one; `id` is a client UUID, a repeat returns the same |
| `GET /conversations/:id` | `{conversation, messages, run, documents}`: the active branch, oldest first; `documents: DocumentRef[]`, newest first |
| `PATCH /conversations/:id` | `{title?, pinned?, archived?, selection?, project_id?, temporary?: false, fleet_admin?, memory_off?}`; switching on without `chatty.use` is 403 |
| `GET /conversations/:id/export?format=` | `md`, `docx` or `pdf` |
| `GET /search?query=&project=` | `{results: SearchResult[], complete}`: at most 40, one per conversation |
| `GET /projects`, `POST /projects` `{name, instructions?}` | `{projects: Project[], can_connect}`; a `ProjectView`. `can_connect`: this user may share a project with agents |
| `GET /projects/:id` | `{project: ProjectView, files: ProjectFile[], memories}` |
| `PATCH /projects/:id` `{name?, instructions?, instructions_version?}`, `DELETE /projects/:id` | 409 `chat_project_changed` with `instructions` and `instructions_version` when they are no longer at that version. Deleting leaves a fleet project alone |
| `POST /projects/:id/fleet` `{slug}` or `{create: true}` | Shares it with agents → `{project, renamed: [{from, to}]}`; 409 `chat_project_connected`, `chat_project_file_size` |
| `DELETE /projects/:id/fleet` | Takes a copy back and stops sharing → `{project}` |
| `POST /files?name=&project=&replaces=` | Raw body → a file of the project, null when it became the instructions; 409 `chat_project_file_exists` with `file: {id, name}`, which `replaces` then names |
| `DELETE /projects/:id/files/:file` | |
| `POST /import` | `{source: 'claude' or 'chatgpt', conversations: ImportedConversation[]}` → `{imported, skipped}` |
| `POST /import/known` `{source, keys}` | `{keys}`: those that were imported before |
| `GET /tasks`, `POST /tasks` `TaskInput` | `{tasks: Task[]}`; a `Task` |
| `PUT /tasks/:id` `TaskInput`, `DELETE /tasks/:id` | A deleted task keeps its conversations |
| `POST /tasks/:id/run` | Runs it now, besides its times → `{conversation_id}` |
| `POST /tasks/preview` `Timing` | `{next: string[]}`: the next five times |
| `GET /push`, `POST /push` `{subscription}`, `DELETE /push` `{endpoint}` | `{key, devices}`: the server's public key and how many browsers of this user are signed up |
| `POST /push/test` | Sends a notification to the user's own browsers |
| `DELETE /conversations/:id` | Deletes it with its messages, files and native sessions; stops a running answer |
| `POST /conversations/:id/messages` | `{client_message_id, parent_id, text, files, selection, web_search, mode?}` → 202 `{message, answer, run}` |
| `POST /conversations/:id/messages/:mid/retry` | `{client_message_id, selection, web_search, mode?}` → 202 `{answer, run}`: another answer to the same question |
| `POST /conversations/:id/branch` `{message_id}` | Shows the branch that contains this message → like `GET` |
| `GET /runs/:id/events` | Live answer as SSE (below) |
| `POST /runs/:id/stop` | Stops it; what was written stays |
| `POST /files?name=` | Raw body, `Content-Type` of the file → `FileRef` |
| `GET /files/:id` | The file |
| `GET /files/:id/preview` | `Preview` (below) |
| `GET /files/:id/pages/:page` | One page as PNG, from 1 |
| `GET /conversations/:id/files.zip?message=` | Every file the assistant made, or those of one answer |
| `GET /documents/:id?version=` | `Document`; without `version` the newest |
| `PUT /documents/:id` `{base_version, content, title?}` | A new version by the user → `Document`; 409 `chat_document_changed` when `base_version` is not the newest |
| `GET /documents/:id/view?version=` | The isolated preview (`html`, `svg`, `react`, `mermaid`) |
| `GET /documents/:id/download?version=&format=` | `source`; for `markdown` also `docx` and `pdf` |
| `POST /documents/:id/project` `{version?, replaces?}` | Keeps the document as a file of its conversation's project → `{name, project_id, project}`; 409 as for a file, `chat_no_project` |
| `GET /agents` | `{agents, hosts}`: who can take work now, and where a new agent can start |
| `POST /documents/:id/handover` `{id, version, task, to}` or `{…, start: {host_id, engine, title, directory?}}` | Gives the document to an agent → the `Action`, already carried out |
| `DELETE /files/:id` | Discards an unsent file |
| `GET /memories`, `POST /memories` `{text}`, `PATCH /memories/:id` `{text}`, `DELETE /memories/:id` | What the chat remembers about the user |
| `GET /recaps?cursor=`, `DELETE /recaps/:id` | `{recaps: Recap[], next_cursor}`, the conversation used last first; `:id` is the conversation |
| `GET /settings`, `PUT /settings` | `{instructions, memory_enabled, recaps_enabled, selection, time_zone}`; a `PUT` without `recaps_enabled` leaves it as it is; the page stores the browser's IANA time zone |
| `POST /actions/:id/decision` `{approve, confirm_text?}` | Approves or declines a card → the `Action`. Only the first decision counts. `confirm_text`: the typed name of a dangerous change, otherwise 409 `chatty_confirm_text` |
| `POST /conversations/:id/seen` | The user has seen it: clears `unread`, and within five seconds of the end of an answer nobody is notified |
| `POST /voice/prepare` | Downloads the speech models → `Voice` (below) |
| `GET /voice/session` | WebSocket ("Speaking") |
| `GET /module`, `PUT /module` `{enabled, voice?, credit?}` | The switches; need `settings.manage` to change. Both answer `{enabled, voice, credit, credit_state, credit_renews_at}`; `credit_state` is `none` (no Anthropic key has a monthly credit), `ready`, `paused` (the keys cool down after a refusal) or `used_up` |

`parent_id` is the message the new one follows: the last answer or agent message, or
null for the first message. **Editing** an earlier question sends the new text with the
`parent_id` of the edited one, which makes a second branch; nothing is lost.

A client sends into a conversation only behind a message it knows to be the newest: the
page reads the conversation first when it does not have it yet, or when what it has was
invalidated or is older than 30 seconds, and keeps the draft in the field until then. The
server does not refuse null for a conversation that has messages: an edit of the first
question looks the same.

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
  voice: Voice;
  fleet_admin: boolean;                        // this user has the switch
}
interface Voice {
  state: 'off' | 'unreachable' | 'missing' | 'downloading' | 'ready';  // missing: the models were never downloaded
  bytes: number; done: number;                 // the download, in bytes
  error: string | null;                        // why the last download failed
  voices: string[] }                           // F1 to F5 female, M1 to M5 male
interface Conversation { id: string; title: string; selection: Selection | null;
  pinned: boolean; archived: boolean; created_at: string; updated_at: string; running: boolean;
  unread: boolean;                             // something arrived by itself since the user last looked
  waiting_for: string[];                       // names of agents that still owe an answer
  project_id: string | null;
  temporary_until: string | null;              // a temporary chat is deleted then
  fleet_admin: boolean;                        // the chat has Chatty's tools here
  memory_off: boolean }                        // uses no memory and leaves none
interface Recap { conversation_id: string; title: string; project_id: string | null;
  gist: string; points: string[]; updated_at: string }   // what later chats know of this one
interface Project { id: string; name: string;
  conversations: number; files: number; created_at: string; updated_at: string;
  fleet: FleetLink | null;                     // null: private
  writable: boolean }                          // this user may change its files and instructions
interface ProjectView extends Project { instructions: string; instructions_version: string }
interface FleetLink { slug: string | null; title: string | null;  // null: it cannot be read
  state: 'connected' | 'archived' | 'missing' | 'off' }  // missing: deleted; off: projects are off or not this user's to read
interface ProjectFile extends FileRef { updated_at: string;
  host: string | null }                        // where the agent works that wrote it last; null: the console or the chat
interface SearchResult { conversation_id: string; message_id: string; title: string;
  role: 'user' | 'assistant' | 'agent'; excerpt: string; created_at: string }
interface ImportedConversation { key: string;  // its id in the export
  title: string; created_at: string; updated_at: string; archived?: boolean; project_id?: string | null;
  messages: Array<{ role: 'user' | 'assistant'; text: string; created_at?: string | null;
    files?: Array<{ name: string; text: string }> }> }  // files the export holds as text; at most 5,000 messages,
    // 200,000 characters each, 20 files a message and 2,000,000 characters a file: the page cuts what is longer
interface Timing { kind: 'once' | 'cron' | 'interval';
  at: string | null; cron: string | null; interval_minutes: number | null; time_zone: string }
interface TaskInput { name: string; prompt: string; timing: Timing; selection: Selection | null;  // null: the default
  web_search: boolean; mode: 'chat' | 'research'; project_id: string | null; same_chat: boolean; enabled: boolean }
interface Task extends TaskInput { id: string; next_at: string | null; last_at: string | null;
  conversation_id: string | null; created_at: string }  // the conversation of the last run, while it exists
interface Message {
  id: string; parent_id: string | null; role: 'user' | 'assistant' | 'agent'; created_at: string;
  status: 'complete' | 'running' | 'stopped' | 'failed' | 'interrupted';
  parts: Part[]; files: FileRef[];
  selection: Selection | null;                 // assistant only
  usage: Usage | null; error: { code: string; message: string } | null;
  source: 'credit' | 'subscription' | null;    // what paid the answer ("API credit first")
  siblings: string[];                          // ids of all alternatives here, this one included, oldest first
  from: AgentRef | null;                       // agent only
}
interface AgentRef { address: string; name: string; engine: string;
  kind: 'reply' | 'result' | 'progress' | 'message';  // `result` ends a work request
  status: 'succeeded' | 'failed' | 'blocked' | 'unknown' | null }  // result only
interface Action {
  id: string; kind: 'request_work' | 'start_agent' | 'save_knowledge' | 'remember' | 'schedule_task' | 'save_to_project' | 'admin_change';
  title: string;                               // "Give Sabina a task"
  detail: Array<{ label: string; value: string }>;  // "Host" → "web01.example.org"
  text: string;                                // exactly what is sent or saved
  confirm: string;                             // the button: "Send task"
  change?: ChattyPreview;                      // only admin_change: before and after, risk, the name to type
  state: 'pending' | 'running' | 'done' | 'failed' | 'declined' | 'expired';
  result: string | null }                      // one plain sentence once it ran or failed
type Part =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'search'; id: string; query: string; results: Array<{ url: string; title: string }> }
  | { type: 'tool'; id: string; name: string; label: string; state: 'running' | 'ok' | 'failed' }
  | { type: 'action'; action: Action }
  | { type: 'code'; id: string; language: string; code: string; output: string | null;
      state: 'running' | 'ok' | 'failed' }     // one run_code; output once it ended
  | { type: 'file'; file: FileRef }            // made by the assistant, where it appeared
  | { type: 'document'; document: DocumentRef }   // written or changed here; `version` is the one of this place
  | { type: 'research'; id: string; title: string;          // first part of a research, replaced as it goes
      state: 'planning' | 'searching' | 'writing' | 'done' | 'failed'; sources: number;
      questions: Array<{ question: string; state: 'waiting' | 'running' | 'done' | 'failed';
        pages: number; findings: number }> };
interface FileRef { id: string; name: string; media_type: string; size_bytes: number;
  kind: 'image' | 'pdf' | 'text' | 'table' | 'office' | 'archive' | 'other' }
type Preview =
  | { type: 'image' }                          // GET /files/:id
  | { type: 'text'; text: string; truncated: boolean }
  | { type: 'table'; sheets: Array<{ name: string; rows: string[][]; more: boolean }> }
  | { type: 'pages'; count: number }           // GET /files/:id/pages/1…count
  | { type: 'none' }
type DocumentKind = 'markdown' | 'code' | 'html' | 'svg' | 'react' | 'mermaid'
interface DocumentRef { id: string; title: string; kind: DocumentKind; language: string | null; version: number }
interface Document extends DocumentRef { content: string; trusted: boolean;
  versions: Array<{ version: number; by: 'assistant' | 'user'; created_at: string }> }
interface Usage { input_tokens: number | null; output_tokens: number | null;
  cache_read_tokens: number | null; cache_write_tokens: number | null }
interface Run { id: string; message_id: string; status: 'running'; started_at: string }
```

`limits.accept` is `['*/*']` while the sandbox answers, otherwise the four image types,
`application/pdf` and `text/plain`. The server goes by the bytes, not by the name or the
type the browser sent: any UTF-8 text file counts as `text/plain`. What it cannot take is
422.

Only engines that are switched on fleet-wide appear in `Status.engines`.
`Status.reason` and an engine's `reason` are codes: `disabled`, `no_engine`,
`runner_unreachable`, `no_account`, `no_model`.

### Live answer

`GET /runs/:id/events` is `text/event-stream`. Each event has an increasing `id`;
a reconnect with `Last-Event-ID` continues after it, and without it starts from the
beginning, so a reload in the middle of an answer loses nothing. A user may hold twelve of them
over all tabs, and each phone twelve of its own; a phone that asks for the same answer again
gives up its older stream. The voice socket is pinged every ten seconds and closed when nothing
came back, because a phone without network closes nothing.

| `event` | `data` |
| --- | --- |
| `delta` | `{part: <index>, type: 'text' or 'thinking', text}`: append to that part, creating it if new |
| `part` | `{part: <index>, value: Part}`: set that part (everything but text and thinking) |
| `done` | `{message: Message}`: the stored message; the stream ends |

The title of a new conversation arrives through the ordinary list: the server
publishes `chat.changed` with `{conversation_id, user_id}` and no content. The same event
announces an agent message, the automatic answer after it (then `run` is set) and a card
that changed. The app hears of it as the scope `chat` of `/companion/v1/ws`, only the devices of that
user, with the ids in `chats`. A change of
the module switch is `chat.module`.

### Cards

A card is a part of the answer that prepared it and can be decided while and after the
answer is written. It expires after 24 hours. Approving runs it at once and once; a
repeated approval returns the same card. An API restart in between finishes it, except for
`save_knowledge` and `admin_change`, which fail instead, because a second run could do it twice. A
decision is recorded as the admin event `chat.action`. The model learns the decision with the next
message. Deleting the conversation declines what is still open.

## Accounts

The service leases an account per turn through `acquireServerAccount` and prefers
the one that answered last in this conversation, which keeps the provider's prompt
cache. A usage limit or a rejected sign-in before the first word moves the turn to the
next account;
after the first word the answer ends as failed and keeps its text.

### API credit first

With `chat_credit_first` on (default off, "Use API credit first" in the chat settings,
`settings.manage`), every Claude turn of the chat first uses the monthly credit of the
Anthropic provider keys: answers, talks, research, tasks, titles and summaries. Chatty, calls
and the gateway APIs are not touched.

- **What pays.** Only keys with credit left, the one that lapses first in front, exactly as a
  gateway key that drains the credit (`creditOnly`, `docs/interface-api.md`, "Monthly API
  credit"). Every account's key counts: when one is used up, rate limited or rejected, the next
  one answers the same request, in the middle of an answer too, and the subscription comes only
  after the last. A key without a credit is never asked. The credit is an estimate, so the last
  running answer can go slightly over it.
- **The way.** The CLI calls `/internal/chat/provider/anthropic/v1/messages` (or
  `…/count_tokens`; nothing else passes) with a random token as its API key. The token works
  only while its answer is written. For a talk the same token is used again for 90 seconds,
  so the process that waits for the next turn fits. The switch of the public Anthropic API
  does not matter here; the engine switch and the module switch do.
- **The change-over.** Used up, rate limited, a rejected key or a model the API does not know:
  before the first word the subscription answers instead and nobody notices. The server
  decides this from its own refusal (402, `x-should-retry: false`), not from the CLI's words.
  Once the provider answered a request of the turn, a rate limit goes to the CLI, which waits.
  A credit that ends after the first word ends the answer with `credit_used_up`; its text
  stays and a retry goes to the subscription.
- **What one sees.** The chat settings list every usable Anthropic key with a credit, in the
  order they are asked, with what is used and when it renews (`GET /admin/provider-keys`);
  `credit_renews_at` is only the first renewal once all are used up. `Message.source` is
  `credit` or `subscription`; null on older answers and on a research, whose parts may use
  both. The page shows it under "Details".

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
