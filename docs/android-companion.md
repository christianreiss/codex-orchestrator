# Android companion

The current contract of the native Android app (`mobile/android`, package `io.uggs.orchestrator`) from
**app 1.1.0** (`versionCode` 110). The app has the pages of the web console in the console's order: Overview, Agents,
Accounts, Hosts and Settings, and from 1.3.0 [Iris Chat](#iris-chat). It opens on Overview, where what needs you stands on top with its answers. Projects,
workflows and administration are on the console only. The visual standard is [`android-design.md`](android-design.md). The server routes are in
[`interface-api.md` → Companion API 2](interface-api.md#companion-api-2-app-10).

## Requirements and upgrade

- **Server:** app 1.0 needs `/companion/v1/me.companion_api >= 2`. An older server gets one full screen,
  "Server update needed", and the app makes no other calls. Deploy the server before you install 1.0.0.
  Older APKs and the Plasma widget keep working against a Companion API 2 server: every 0.x route,
  field and error code stays.
- **Android:** 8.0 (API 26) or newer. Target SDK 36.
- **Upgrade from 0.10.x:** installing 1.0.0 over 0.10.2 keeps the pairing (`connection` preferences),
  pending outbox items (the encrypted outbox file keeps its format), the unread ledger and the cached
  chat history. On first start, the six 0.x notification channels (`approvals`, `agents`, `agent-replies`,
  `unread-replies`, `quota-warnings`, `rooms`) are deleted once. The four 1.0 channels replace them, and
  per-channel settings start fresh. After pairing or upgrading, the device registers `push_protocol: 4`
  once (`PATCH /device`); an older server gets the highest value it accepts. Protocol 4 (app 1.1.4) adds the
  `account_login` notification (channel "Needs you"): a sign-in that could not be repaired; a tap opens the account.

## Navigation

A bar at the bottom below 600 dp, a rail at the left from 600 dp. Overview and Settings are always there; every other
destination only when the device has its capability:

| Destination | Job | Capability | Badge |
|---|---|---|---|
| **Overview** | what needs you, usage, who works now, the counts | none; each part appears with its own capability | none |
| **Agents** | chats with agents and rooms in one list | `agent_portal.read` or `agent_messaging.read` | agents waiting for an answer this device may give, failed sends, starts with an unknown outcome |
| **Chat** | [Iris Chat](#iris-chat): conversations with a model | `chat.use`, `/me.chat_protocol` ≥ 1 and `/me.chat` (the module is on) | conversations with something new |
| **Accounts** | the accounts of each engine with their limits | `admin.read` + `auth.read_metadata` | how many accounts need a sign-in; a red "!" when an engine has no usable account |
| **Hosts** | the machines, their access and agents | `admin.read` | hosts that need you: a waiting access request, a host not installed yet |
| **Settings** | who is signed in, notifications, appearance, this device | none | "!" while notifications are blocked on the device |

- The bar holds five entries. Where the chat makes six, Settings leaves the bar and is the gear at the top of Overview, with
  the mark its entry would have. The rail holds all six.
- A route the device may not open shows "Not available for this device", never another screen.
- At ≥ 840 dp Overview has two columns, the list of Agents sits beside the open chat, and the list of hosts beside the
  host's page.
- **Deep links** (`orchestrator://`): `overview`, `inbox` (Agents), `chat/<key>`, `iris[/<conversation>]` (Iris Chat), `approval/<id>`,
  `quotas[/<engine>[/<account>]]` (Accounts), `hosts[/<id>]`, `settings`, `search?q=`, `start?host=`. Notifications use the
  same links. The names of 1.0 stay valid.

Removed in 1.0, with their server routes kept for older APKs: the Tools hub (workflow runs, schedules,
Git merges, projects, board; Feedback moved to Settings), the Authorizations page, conference history,
search scope chips, room reactions and pins, read-by avatars, swipe-to-reply, video capture and the in-app
media players (media opens externally), room and conference creation, member management, and the
separate room push screen.

## Link status

One WebSocket (`/companion/v1/ws`, scopes `me, agents, approvals, hosts, rooms, quotas`) runs while the
app is started. It reconnects with a 1–30 s backoff and jitter, waits for a validated network when
offline, and closes after 40 s without a frame (the server pings every 15 s). A `changed` frame names
the scope and, when the server knows them, the changed sessions and rooms; only those are re-read. In the
background, FCM delivers instead.

The banner under the bar of a page appears only when the link is not live:

| State | Banner |
|---|---|
| Connecting | "Connecting…" (spinner) |
| Reconnecting | "Reconnecting · showing data from 14:02" · Retry (neutral tone: it repairs itself) |
| Offline | "Offline · messages send when online" |
| 401 that is not a confirmed revoke | "Can't verify this device" · Retry (the pairing stays) |
| Certificate only an unconfirmed installed authority vouches for | "This server's certificate is not trusted" · Review (see Pairing) |
| `companion_disabled` | "The companion service is turned off on the server" · Retry |
| `companion_api` < 2 | "Server update needed" |
| Revoked or expired | "Device access revoked", then back to pairing with the reason |

At large text, Retry sits under the sentence.

The server revokes a device when its user removes it, and also when that user's password changes: a reset link, a change on the account page, a password set by another admin, or `bin/install.sh reset-owner-password`. The app then shows "Device access revoked" and the device has to be paired again.

## Overview

The start page, by the rules of the console's Overview (`dashboard/overview.ts`; `feature/overview`):

- **The sentence under the title:** "3 things need you", "Nothing needs you right now", or "Checking what needs you…"
  until everything this device may see was read once.
- **Needs you:** access requests, questions, plans, blockers, failed sends, starts with an unknown outcome and accounts that
  need a sign-in, by severity and then oldest first. A question with up to three answers is answered here; a longer one
  (over 400 characters here, 200 in the Agents list) opens its chat, and so does one whose agent is busy: the server takes no
  answer then. A question this device may not answer stands there without a mark, a count and buttons. An engine whose pace
  is too hot counts too. The page holds the same state as the Agents list: what is answered here is answered there.
- **An access request** is answered in its row with the console's verb: "Allow for 8 hours" (the sheet's default, the
  console's too: `access.allow.default_minutes` in `docs/contracts/status-terms.json`), "Deny access", and "Other
  duration…", which opens the sheet. The decision reuses its idempotency key on a retry; offline the row says "Reconnect to
  answer". The server does not replay a decision: a retried Allow whose first answer was lost meets 409, and when the
  re-read list then shows the host's access window open, the app reports the Allow as decided (with the window's end)
  instead of "Already handled". A 409 on Deny stays "Already handled".
- **Usage:** one part per engine with both windows as bars, the average over its accounts, the next reset and the pace. It
  opens Accounts at that engine.
- **Working now:** up to six agents mid-turn, the longest running first, each with its last line. The rest is a count that
  leads to Agents.
- **At a glance:** hosts online, online agents working, accounts usable, each a number out of all with a bar and the way to
  its page.

A part whose read failed says so with Retry; the other parts stay.

## Agents

The page begins with the agents alone. The search field stands under the title, the filter beside it: agents (the default),
rooms or all, and one engine. The choice stays until the app is closed. What is narrowed stands below as a chip that takes it
back. A search also finds rooms by name. An account that may not see agents gets its rooms without choosing them.

- **Needs you:** agents that wait for an answer, failed sends and starts with an unknown outcome. Access requests and
  sign-ins stand on Overview, at their host and at their account. What a filter hides here leaves one line with the way back.
- **Working**, then **Ready** (also a busy agent, whose word says "messages wait", a sleeping one, and rooms with somebody
  online), each newest first.
- **Recent** holds what is offline or over and rooms nobody is in, newest first. It is folded; opening it or searching reads
  it. A chat of an agent that cannot take messages is read-only.
- An agent is listed as live when its `liveness` is `live` (connected, not ended, not read-only) or `sleeping` (a daemon
  session idle on a startable host that resumes when a message arrives: "Sleeping · wakes on message"). Rooms come from
  `GET /rooms?view=live` (open, at least one online non-operator member), those of Recent from `view=all`.
- **A row:** the engine's logo with the presence mark, the launch name, the host muted beside it, the time or how long it
  works, the unread count, and one line: the question, what it does, the operator's own last message with its delivery, or the
  last message. Questions with up to three answers are answered here too.
- A long press opens the actions of a chat: Mark read, Notifications, Open host, and Stop where supported.
- **Start agent** stands at the right of the title (only with the start capability). An empty list offers it as well.
- **Search:** the field filters the list by title, project, host and summary. From two letters on, with `search_protocol`, a
  last row "Search messages for …" opens the search through message text (`GET /search`: snippets, load more). A search link
  opens that page directly; without message search it finds chats and says so.

## Conversation

One screen for direct chats and rooms.

- **Bar:** the face, the name, and one line with the state, what the agent waits for and the host ("Working 2m 10s ·
  build-02", "Working 2m 10s · Question · build-02", "Ready", "Busy · messages wait", "Sleeping · wakes on message",
  "Offline · last seen 14:02", "Ended"; on a wide window also the task). An
  info button opens what the agent is: task, engine and model, host, folder, project, access, with the technical details
  behind one line. The menu holds Notifications (direct: follow on/off; room: the three push modes) and Stop (daemon
  sessions, with confirmation). In rooms the line reads "3 of 4 online · 1 working" and opens the members (presence per
  member, Open chat, Close room when permitted).
- **Timeline:** what others write stands on the page as full-width markdown (pipe tables scroll horizontally as one grid; code
  blocks scroll and copy; replies over 24 lines collapse), one's own messages stand at the right on a tint, with day
  separators, a first-unread divider and a "New messages" pill. In a room every group carries its author's face, name and
  time, one's own groups the time alone; with one agent the time stands in the middle after a pause of 15 minutes. A long
  press names the time of any message. Status runs collapse into one line ("Worked 3m · 12 steps"). While somebody works
  in a room, the last line names them; with one agent the bar says it with the time.
- Open structured notices offer **Mark as resolved** when the device can manage chats and read the
  transcript. A failed attempt shows an error on the notice and lets you retry there.
  The action resolves that notice on the server. Its retained message remains in history,
  and a new notice from the same agent is handled independently.
- An important message (`important: true`) keeps its amber edge until the operator taps **Got it** (German
  "Verstanden"), in the app or in the console; reading or replying does not. The acknowledgement is
  stored on the server (`important_acknowledged`, cached with the transcript), so afterwards the message
  reads like any other with a muted severity label on every device. A resolved notice reads the same way.
- **The open question** stands in a card above the composer with its choices as buttons. Typing answers it too: the field
  says "Your answer", and the words go out as the answer. The server refuses an answer while the agent is busy
  (`agent_relay_not_ready`), so the buttons wait then and typed words go out as a message, which the server hands over as the
  answer. An answer refused for good brings the card back; Edit returns its words to the field. Plan sessions show "Approve
  plan" in the card. The composer keeps its whole height first; the card takes at most 40 % of what the keyboard leaves and
  scrolls its question inside. When that
  leaves no room for the heading and one whole line of the question beside the choices (large text with the
  keyboard up, on a phone or a tablet in landscape), the "Question" label moves into the question's first
  line, so at least one line of the question always shows.
- **Composer:** `+` (Photos via the Photo Picker, Camera, File), the text field (up to 6 lines), and mic or
  send. The field is never disabled for transport reasons: offline sends queue. Sending is off only for
  ended, read-only or offline conversations and without `agent_portal.manage`; the footer says why and
  the draft stays. Hardware keyboard: Enter sends, Shift+Enter adds a line. Rooms have a "To: Everyone"
  chip (Share, Ask all, Ask @member) and warn before sending when nobody addressed is online.
- **Long-press a message:** Reply and Copy text. Withdraw sits under an own message while it is queued, waiting or retrying.

### Delivery vocabulary

The server derives one state per message (`delivery.state`); the app adds only the local states before
the server has it. The latest own message shows glyph and word, older ones the glyph only (the word is
its TalkBack state). Failed, expired and withdrawn always show glyph and word.

| State | Source | EN | DE |
|---|---|---|---|
| sending | local, request in flight | Sending… | Wird gesendet… |
| offline | local, no link | Sends when online | Wird gesendet, sobald online |
| not sent, retrying | local transient failure | Not sent · retrying in 30 s · Retry now | Nicht gesendet · neuer Versuch in 30 s · Jetzt senden |
| not sent | local definitive 4xx | Not sent: <reason> · Edit · Discard | Nicht gesendet: <Grund> · Bearbeiten · Verwerfen |
| queued | server `queued` | Queued | In Warteschlange |
| waiting | server `waiting` | Waiting for <agent> · Withdraw | Wartet auf <Agent> · Zurückziehen |
| delivering | server `delivering` / `retrying` | Delivering… / Retrying delivery (attempt 3) | Wird zugestellt… / Neuer Zustellversuch (3) |
| delivered | server `delivered` | Delivered | Zugestellt |
| read | server `read` | Read | Gelesen |
| working | server `working` | Working · 1m 20s | Arbeitet · 1 Min. 20 s |
| replied | server `replied` | Replied | Beantwortet |
| withdrawn | server `withdrawn` | Withdrawn | Zurückgezogen |
| expired | server `expired` | Expired after 24 h, not delivered | Nach 24 h abgelaufen, nicht zugestellt |
| failed | server `failed` + reason | Not delivered: <reason> | Nicht zugestellt: <Grund> |

Reasons: agent ended, too many attempts, refused by agent, you were away too long, agent busy, agent not
ready, agent was offline, too many waiting messages, not allowed for this device, chat no longer exists,
refused by the server, and `not_delivered` ("could not be handed to the agent"). Only a code the app does not
know reads "unknown error".

Rooms show an aggregate under the latest own message ("2 of 3 answered · 1 working"). A tap lists each
member: Not reached (offline), Queued, Delivering, Delivered, Working, Answered, No answer, Expired, Failed.
Daemon conversations map `remote_status`: `queued` → "Waking agent…", `running` → Working, idle after a
reply → Replied, `failed` → failed.

## Iris Chat

What the console has at `/admin/chat` ([`chat.md`](chat.md)), for a phone: `chat/` in the app, `/companion/v1/chat` on the
server. It is one and the same chat: a conversation begun on one side goes on at the other.

- **A new conversation** is what the destination opens: a greeting, the field, nothing else. The list slides in from the left
  (the button at the top or a swipe) and stands beside the page at ≥ 840 dp: search through titles and messages, New chat,
  projects, then pinned, today and earlier. A long press on a row, or its three dots: rename, pin, move, archive, delete.
- **The field** has a plus (photos, camera, files; web search, research, fleet admin, and for a new conversation a temporary
  one, and a chat without memory), the model with its effort, the microphone, and Send, which is Stop while an answer runs and Talk while the field is
  empty. Only what is not the rule shows itself beside the plus: research, fleet admin and no memory, each off with a tap.
- **Answers arrive live** (`GET /chat/runs/{id}/events`) and are picked up after the last event when the connection was lost.
  A stream is held only while the conversation is on the screen. An answer that ended there is confirmed (`…/seen`), and then
  nobody is told by push. The list follows the answer while the reader is at its end.
- **Everything the model did** stands in the answer as on the console: thinking, searches with sources, tools and programs as
  quiet lines that open, research with its questions, files and documents as cards. A card that wants something done waits
  for a tap; a dangerous change wants its name typed. The server decides, also when somebody was faster elsewhere.
- **Pages a model wrote** are shown in a WebView without storage, network and access to the app (`IsolatedPreview`): under the
  server's policy, with WebRTC removed in every frame before the page's first script and every connection sent to a proxy that
  is not there, because that policy covers neither WebRTC nor `preconnect`. A WebView from before 2020 shows no preview.
- **Edit** puts a question back into the field and asks it anew, which makes a second branch; the arrows under a message
  switch between them. **Ask again** answers anew, with the same model or another one.
  What stood in the field waits meanwhile and comes back.
- **Sending is safe to repeat:** the ids of a message are made once, so a send whose answer was lost goes again under them. It
  goes on when the page is left, and a failure stands at the draft. In a conversation that could not be read yet nothing can be
  sent: the message would begin a second branch and hide the rest.
- **Talking** (`chat/voice/`, the socket of [`chat.md`](chat.md#speaking)) fills the page: what is happening, what was
  understood, the sentence being said, cards and documents of the talk, Mute, Interrupt and End. It goes on with the screen off
  or another app in front, held by `TalkService` (foreground, type microphone), whose notification ends it. It sounds from a
  headset, else from the loudspeaker. An ordinary phone call holds it, an agent's call ends it, and a line that broke is not
  resumed: "Go on talking" begins again in the same conversation. Opening another conversation ends it.
- **Dictating** writes at the end of the field while somebody speaks; typing or sending ends it. **Reading aloud** stops when
  the app leaves the screen or the headphones are pulled out.
- **When the network goes** the list and the last conversations stay readable (encrypted, up to 20; never a temporary one),
  and what was typed survives a restart. Files that were not sent do not: the server drops them. A start without network waits
  for the server, as in the whole app: without `/me` it does not know what this device may see.
- **"Share" of other apps** offers Iris Chat: text, links and files become the draft of a new conversation. Nothing is sent by
  itself. Holding the launcher icon offers "New chat".
- **Push** (`kind: "chat"`, protocol 6, channel "Iris Chat"): an answer or a research is ready, could not be finished, or an
  agent wrote, and nobody was looking. It names the conversation, and until that has its name it shows the beginning of the
  question; never a word of the answer, and on a locked screen neither. It goes when the conversation is opened.
- **What later chats know** of earlier ones ([`chat.md`](chat.md#memory)) stands in the chat's settings under the memories: the
  switch, and the notes, each with a tap to its chat and a bin. On a server from before it the part is missing.
- **On the console only:** importing the chats of claude.ai or ChatGPT, sharing a project with agents, the module's switches.
  Formulas are shown as they were written, not set.

## Calls

An agent that urgently needs you rings (app 1.2.0; the server side and the protocol are in [`calls.md`](calls.md)). Code: `call/`.

- **Ringing:** the push starts `CallService` (foreground, type phone call) and a call notification on the channel "Calls" with
  the ringtone. It fills the locked screen (`CallActivity`), which shows who calls. The reason appears once the device is
  unlocked, and disappears again when it is locked during the call. It stops after 45 s, on Decline, or when another device answers. Opening the app while it rings shows the call too.
- **Answering** needs an unlocked device and the microphone. The page asks for both.
- **Talking:** the page says who does what ("Listening to you", "Speaking", "Thinking…"), shows the sentence being said and
  what was understood of yours, and has Mute, Speaker and Hang up. Speaking over the agent silences it. A quiet tick every two
  seconds says that the line is open while the agent works. The call goes on with the app in the background.
- **Without network** the page says so and comes back into the call for 20 s.
- **Afterwards** the page closes by itself, except when it ended for a reason you have to know; then it leads to the chat.
- The system knows the call (`core-telecom`): headsets and cars can hang up, and answer while the page is in front and the device
  unlocked. An ordinary call puts this one on hold until "Back to this call". A device without Telecom uses the audio system directly.
- **Settings › Notifications › "An agent can call you"** names what is missing (channel off, microphone, full screen) with the one
  button that settles it.
- Nothing of the sound is stored.

## Accounts

From `GET /companion/v1/accounts`. The server computes every code with the console's rules, and the app
translates them (EN and DE).

- **One look answers it** (operator decision 2026-12-28): how full is each account, and where is room. All engines stand in one
  list in server order (Codex, Claude, Grok, Kimi; switched-off engines are absent), without tabs.
- **A row** is the name, one large percentage and one bar. The number is the account's fuller window, because that one stops it
  first; an account whose 5 hours are used up reads 100 % although its week is at 71 %. Below stand what it is doing ("In use · 2
  sessions", "At limit · back 16:40", "Draining → 80%", "Drain queued", "Drain done"; an idle account says nothing), a sign-in
  only when it does not work, and both windows in small print, each with
  a ring that fills until its next reset and the time left ("5 h 36% ◔ 3 h 10 m", "Week 45% ◕ 11 h"; a calendar month has
  no ring and says "Resets in 12 d 4 h"). Bars are coloured by consequence, like the
  console: amber at 80 % and red at 95 % (or the server's level) only while no account of the engine has room. How old a reading
  is, is not shown (operator decision 2026-12-29: the server keeps it right; people see only what they have to act on). No
  reading, or one from before a reset, shows "—", never 0 %.
- **Beside the engine's name** stands only what no row can say: no usable account, no room left, or a limit before the reset.
- **An account's sheet** (tap a row): a sign-in that needs a repair with the way to repair it, both windows with absolute and
  relative reset, the buttons **Drain…** and **Pause…**, what it is doing on which hosts, the sign-in.
  Its menu holds Quota limits, Verify and "Open in console".
- **Only on the console:** pace, averages, the reserve in force, where sessions run, and banked resets. Overview keeps one line of pace.
- "Updated 14:02" at the page's head reads everything again, as does pulling down.
- **Account actions** (1.0.3; operator decision 2026-12-11, which supersedes the earlier read-only decision
  #18). An account's sheet offers them (drain, pause and resume as buttons, the rest in its menu) when the device has `auth.manage` ("Manage accounts" in Settings), `/me` says
  `account_actions_protocol: 1` and the live link is up. All routes sit under `/companion/v1/accounts/{id}`
  and every write carries an `Idempotency-Key` that is kept across retries of one intent:
  - **Drain… / Change drain…** (`POST …/drain {target_percent, overdrive}`): a slider from `drain_min_percent`
    to `drain_max_percent`; an Overdrive switch only when `drain_overdrive_max_percent` is set, which raises
    the maximum. The dialog says it ends another account's drain on the same engine. Hidden when
    `drain_max_percent` is null (Grok without a weekly billing period). **Stop drain** (`DELETE …/drain`) asks first.
  - **Pause…** (`PATCH … {state:"paused"}`) asks first and names the running sessions and hosts that move;
    **Resume** (`{state:"enabled"}`) does not ask.
  - **Verify** (`POST …/verify`, up to 25 s; the call waits 45 s) shows a spinner on the button and the result
    as a snackbar inside the sheet.
  - **Quota limits…** loads `GET …/quota-policy` and edits the reserve (0 to 50 %, `PATCH {reserve_percent}`)
    and the per-account policy (`PUT … {policy}`): unlimited, 5-hour and weekly warning percent (empty: no
    warning), 5-hour and weekly auto-resume, or "Use engine defaults" (`{"policy": null}`).
  - Failures read as sentences in EN and DE, including the eight 409 drain codes; a failed drain, pause or
    limits save stays inside its dialog, a failed Resume or Verify shows a line at the account. A 403 on any
    action drops the actions for the session and the sheet falls back to the note.
  - **Stays in the console:** sign-in, rename, remove, pool policy and scope switches. Without the right the
    sheet's note says draining, pausing, checking and limits need the "Manage accounts" permission; on a
    server without the flag or while offline it says so too.

## Hosts

- **The sentence under the title:** "2 hosts need you", or how many are online and offline.
- **Search and filter** as in Agents: all, online, offline, needs you; ordered by state, name or last contact.
- **The list** has two groups, Offline and Online. A group with a host that needs you comes first, and such a host stands on
  top of its group; the others follow alphabetically.
- **A row:** a dot for whether the host is there, its full name, the marks of its engines, and one line: open access, what is
  wrong, the last contact. The normal case says nothing. A waiting access request this device may answer ("Waiting for your
  approval to connect", with "Review request") and a host not installed yet ("Run the install command on the machine") are
  amber.
- **State:** Online, Offline, "Not installed yet" (added, never made contact: offline, no daemon, no last contact), and a
  reason when something is wrong. The fleet view's `status` wins. For daemon-only cards the server's precedence applies to the
  health reasons (`domain/HostStatus.kt`): blocked, messaging off, wrong user; reconnecting, no contact; installing, update
  in progress; host service error, no engine ready; needs approval; no free capacity.
- **Open access** closes by itself, so it is no warning: the row says "Open access until 14:20" in muted words. End and
  Extend +1 h are on the host's page. The window for all hosts is one line above the list, with "End access for all
  hosts" behind a confirmation; a host that is open only through it points there.
- **A host's page** (at ≥ 840 dp the right pane, "Select a host" until one is chosen): its state in one line with the last
  contact and its access; what needs somebody with its button; your agents there with their state, the way to each chat, Stop
  behind a confirmation, and "Start agent here"; the access of a host that keeps no credentials (until when, End, Extend);
  the facts (engines, capacity, default folder, access); "Open in console". A part that would only say "nothing" is left out.

## Start agent

A sheet (`feature/start`) from the button in Agents, a host's page or a link:

- **Host:** startable hosts only, with their free slots. With none: "No host can start an agent right now" and Open Hosts.
- **Engine:** the engines of the host, with a hint when one is near its quota or has no usable account.
- **What should it do?** Empty starts the agent without a task, and the chat is titled "Started without a task".
- **More options** (folded; the line says what is set): the folder (empty uses the host's default, a path must be absolute,
  folders used before are kept on this device and each can be forgotten) and "Plan first" when host and engine offer it,
  which needs a task.
- Title and buttons stand still, the form scrolls between them. Errors stay in the sheet with the inputs.
- Any 4xx except 408 and 429 is final. A 5xx, a timeout or a lost answer becomes "No answer yet". It shows in the sheet and
  under Needs you, with Check again (same `client_message_id`, which the server answers with the original operation) and
  Discard. After a 202 the chat opens.

## Access request

The sheet behind "Other duration…", "Review request" and the notification: which host asks, since when and how long it
waits, its address and engine; how long to allow it (15 minutes, 1 hour, 8 hours; 8 hours is preselected, the console's
default); what allowing means; "Deny access" and "Allow for 8 hours" with the chosen duration spelled out. "Open host" leads
to its page. Offline it reads "Reconnect to review". A request answered elsewhere reads "Already handled or expired". A
device without the permission is told to answer in the console.

## Settings

Who is signed in and on which server; Notifications (switch, permission and channel health with buttons that repair them,
channel settings); Appearance (System, Light, Dark); Dictation (whether it works from here, and Test); This device (name,
validity, server version; the permissions in plain words open on a tap); Help (report a problem:
`POST /companion/v1/feedback` through the outbox); About (version, licences for Hanken Grotesk, JetBrains Mono, Lucide, Simple
Icons and Lobe Icons). A value stands at the right of its name.

Sign out is local first; the server revoke is queued and best-effort. It removes the pairing, outbox, pending
starts, caches, dictation clips and the push journal at once, and a late answer of the old session cannot store
the pairing again. The revoke is never sent over a connection
the pairing does not trust. If the server's certificate is vouched for only by an installed authority the pairing
never confirmed, the revoke is given up at once; any other certificate failure is tried at most five times (the
sign-out and later starts). Then the pairing screen says the sign-out finished on this device only and the device
may still be listed in the console (My account › Companion devices).

## Pairing

Full screens, no dialogs: Welcome (Scan QR, Paste pairing text, "Where do I get this?"), Scan, Paste
(the text from the console's "Copy pairing code"; the field is labelled "Pairing text" and masks the text once
pasted, so the one-time sign-in and the raw JSON are never shown; the JSON itself is still accepted), Confirm (server
host, editable device name; `pairing_invalid` reads "This code expired or was used"), the notification
permission (rationale; "Not now" allowed), then Overview. Pairing codes come from the console:
My account → Companion devices → Pair companion device. The QR is valid for five minutes.

The app trusts the system certificate store only. When the server's certificate does not chain to it (a
private authority, or `--tls selfsigned`), Confirm explains that and offers "Trust certificates installed on
this device". Only after the user taps it does the pairing connect again with the authorities installed in the
device's user store counted as trusted for that server, and the pairing keeps that choice
(`trust_user_ca` in the sealed connection). Nothing else trusts user-installed authorities, and the choice is
never taken silently. Confirm names the authority that issued the server's certificate; the app learns it from a
handshake it ends before any request is sent.

A paired device whose pairing has no such choice can still meet a server that only an installed authority vouches
for (a pairing made before the app asked). The app looks at the certificate after a `/me` that failed on it and after
each failed link attempt while no `/me` got through. When the system store refuses it
and an installed authority vouches for it, the app shows "This server's certificate is not trusted · Review" (a
full screen while nothing has loaded yet). Review opens the same confirmation with the issuer; confirming saves the
choice with the pairing and reconnects without signing out. When no installed authority vouches, nothing is
offered: confirming could not help.

Earlier releases trusted user-installed authorities for two fixed host names in the network security config.
On the first start after the update, a pairing (and a queued sign-out revoke) to exactly one of those hosts
keeps that trust as its stored choice; the app keeps the two names only as SHA-256 digests. This runs once
per installation, also when nothing is paired, so a pairing made later always needs the confirmation.

## Notifications

| Channel | Importance | Content |
|---|---|---|
| `calls` | high, ringtone | an agent calls |
| `needs_you` | high | questions, blockers, approvals |
| `messages` | high | replies and room messages |
| `quota` | default | quota warnings |
| `background` | min | the unread summary |

- Push kinds: call, `call_ended`, approval, question, attention, reply, room, read, room read, quota and `resolved`.
  An unknown kind posts nothing.
- One reconcile step posts and cancels by stable tags (`chat:<session>`, `room:<room>`,
  `approval:<id>`, `prompt:<session>:<prompt>`, `quota:<engine>:<account>`, the summary). A `resolved`
  push or a fresh snapshot removes a handled approval or question from every device.
- Approvals time out at their expiry and quota warnings at the reset. A refetch below the threshold
  cancels the warning.
- Several waiting things share one summary, which opens Overview; the summary of messages opens Agents.
- Actions: Deny and Review on approvals (no Allow from the shade: allowing happens in the app, on Overview or in the sheet, which show host and address), up to three answer buttons and a
  typed reply on questions, Reply and Mark read on replies. Every action except Mark read needs an
  unlocked device. The lock screen shows "<agent> replied" without the text.
- Actions write an outbox item and never call the network from the receiver. The open conversation is
  reported as visible (`visible_session_id`), so its replies do not alert.
- Read state is shared through the unread ledger: a reply counts as read only once its text was visible.

## Outbox

Every write that must not be lost is an outbox item in one encrypted file: direct and room sends,
answers, withdraws, starts, the sign-out revoke and feedback. Each item keeps its `client_message_id` or
`client_request_id`, attempts and next attempt.

- In the foreground items are sent at once. In the background and after a failure, `OutboxWorker`
  (unique work, network required, 10 s exponential backoff) drains them, also after a network return with
  the app closed.
- A 4xx other than 408 and 429 is final ("not sent" with its reason). 408, 429 (with `Retry-After`), 5xx,
  offline and timeouts retry. A 401 holds the item until the session is resolved.

## Dictation

The composer mic records a clip and sends it to the speech service the paired server names in
`/me.dictation_url` (an `https://` address, set on the server with `COMPANION_DICTATION_URL`; null when unset). Without one, or with any other scheme, there is no
dictation: the mic is hidden and Settings says "Not set up on this server". The recognized text is added to
the draft for review; nothing is sent automatically.

- Before recording, the app probes `GET /upload` (1.5 s connect timeout). Any answer except Caddy's 403
  means reachable. The result is kept for 60 s and dropped on a network change.
- When the service cannot be reached from this network the mic is shown disabled. A tap explains
  "Dictation works on the home network or VPN. Use your keyboard's mic instead." No recording starts.
- A failed transcription keeps the clip: "Dictation not transcribed · Retry · Discard". Retry uses the same
  idempotency key. A clip is deleted on success, on Discard, after 24 h, or at sign-out (with any unfinished
  recording), so a Retry never uploads it to the next paired server.
- Privacy: the audio goes to the speech service, which can be a second host. What it keeps, and for how
  long, is that service's own policy.
- Trust: `network_security_config.xml` accepts the system store only. The dictation client follows the
  pairing's confirmed trust in user-installed authorities (see Pairing).

## Server fields the app requires

All under `/companion/v1` with the device bearer. The app reads them as nullable typed fields and ignores
unknown ones.

- `GET /me`: `companion_api` (must be ≥ 2), `dictation_url` (the server sends `COMPANION_DICTATION_URL`, or null; null hides the mic), `capabilities`, `device_expires_at`, `server_version`,
  `push_protocol`, `resolved_push_protocol`, the view flags `accounts_protocol`, `delivery_protocol`,
  `rooms_live_protocol`, `hosts_fleet_protocol`, `room_send_timing_protocol` (gates the room composer's "Deliver during the current turn"; with `owner` it is on by default, and off is sent as `after_turn`), and the 0.x flags it still reads (`read_sync_protocol`,
  `room_delta_protocol`, `search_protocol`, `portal_queue_protocol`, `feedback_protocol`, …).
- `PATCH /device`: `fcm_token`, `notifications`, `push_protocol: 6`, `visible_session_id`.
- Iris Chat: `/chat/…`, the console's chat routes for the device (`docs/interface-api.md`).
- `/calls/current`, `/calls/:id/decline` and the socket `/calls/:id/audio`, with `/me.calls_protocol: 1`.
- `GET /agents`: per agent `liveness`, `needs_operator` (`kind`, `summary`, `prompt_id`, `answer_mode`,
  `choices`, `severity`, `since`), `active_turn_started_at`, `last_operator_message` with its `delivery`
  (`state`, `reason`, `attempts`, `max_attempts`, `retry_at`), `pending_prompt`, `remote_status`,
  `daemon_session`, `read_only`, `unread_reply_count`.
- `POST /agents/:id/messages` answers with the message's `delivery`; `agent_offline` is a final refusal.
  `…/messages/:id/cancel` withdraws, `…/prompts/:id/answer` answers, `…/notices/resolve` marks a notice resolved
  and `…/important/acknowledge` (`{event_cursor}`) acknowledges an important message.
- `GET /rooms?view=live` (online, member and working counts) and `view=all` for Recent; `/rooms/read`,
  `/rooms/seen`, `/rooms/send`, `/rooms/changes`, `/rooms/:id/notifications`.
- `GET /accounts` (engine blocks with pool, pace and account codes), `GET /hosts?view=fleet`,
  `/approvals`, `/daemon-sessions` (start, stop), `/search`, `/feedback`.
- Live channel `/ws`: `hello`, `changed` with `scopes` and the optional `sessions` and `rooms` hints,
  `room_activity`, pings every 15 s.
- Push data: `kind` (`approval`, `question`, `attention`, `reply`, `room`, `read`, `room_read`, `quota`,
  `resolved`) with stable ids for the tags above.

## Server and Firebase setup

1. Create or select a Firebase project, register an Android app with package `io.uggs.orchestrator` and
   enable the Firebase Cloud Messaging HTTP v1 API.
2. Mount the downloaded `google-services.json` read-only and set
   `COMPANION_FIREBASE_CONFIG_FILE=/run/secrets/companion-google-services.json`. The matching client is
   selected automatically. Alternatively, set the public identifiers:

   ```dotenv
   COMPANION_FIREBASE_PROJECT_ID=your-project-id
   COMPANION_FIREBASE_APP_ID=1:123456789:android:your-app-id
   COMPANION_FIREBASE_API_KEY=your-public-firebase-app-api-key
   COMPANION_FIREBASE_SENDER_ID=123456789
   COMPANION_FIREBASE_CREDENTIAL_FILE=/run/secrets/companion-firebase.json
   ```

   The project ID and sender ID are `project_info.project_id` and `project_info.project_number`. The app ID
   and API key are the matching client's `client_info.mobilesdk_app_id` and `api_key[0].current_key`.
   Restrict that key to the package and the release signing certificate.
3. Give a dedicated service account the role `roles/firebasecloudmessaging.admin` and mount its JSON
   read-only at `COMPANION_FIREBASE_CREDENTIAL_FILE`. It is required for delivery with either method.
   Keep it in the fleet credential store, outside the checkout. The phone receives only the public app
   configuration; no project config or key is baked into the APK.
4. `PUBLIC_BASE_URL` must be the reachable HTTPS origin, with no path. Use a certificate Android trusts.
   A private authority is accepted only after the user confirmed it while pairing (see Pairing). Proxy
   `/admin/companion/*` and `/companion/v1/*`, keeping WebSocket upgrades, SSE streaming (older apps) and the
   Authorization header.
5. Deploy with the regular workflow; migrations apply on boot. For chat, turn on **Agent sessions**
   under **Settings → Agents**.

Without Firebase, pairing, chat and in-app approvals still work, and the console and app say that push
is not configured.

Server-side delivery: `companion_notifications` jobs retry with a one-minute lease, at most eight attempts
and up to five minutes backoff. Chat notifications expire after an hour, approvals with their request. FCM
acceptance means Google accepted the message, not that the phone showed it. Devices expire after a year.
Revocation, role changes and portal suspension are checked on every request; a push already accepted by
FCM cannot be recalled. The server never logs service-account keys, device bearers or FCM tokens.

## Build and signing

JDK 17+, Android SDK platform 36 and the checked-in Gradle wrapper. CI runs:

```sh
cd mobile/android
./gradlew --no-daemon :app:lintDebug :app:testDebugUnitTest :app:assembleDebug :app:assembleDebugAndroidTest
```

The debug APK is `app/build/outputs/apk/debug/app-debug.apk`. Release builds read signing material only
from the environment:

```sh
export COMPANION_SIGNING_STORE=/absolute/path/companion-release.jks
# Read COMPANION_SIGNING_PASSWORD from the credential store or a protected file.
# Required alias: companion. Store and key passwords must match.
./gradlew :app:assembleRelease
unset COMPANION_SIGNING_PASSWORD
```

Without signing variables the release APK is unsigned. Keep the key for future updates and never commit
it. `apksigner verify --print-certs` prints the fingerprints for Firebase. Distribution is by APK only.

## Tests and acceptance

- **Unit:** `./gradlew :app:testDebugUnitTest` (domain rules, repositories, outbox, push plan, contrast
  table, the 0.10.2 upgrade oracles in `support/Legacy0102.kt`).
- **Connected:** `connectedDebugAndroidTest` on the `lm-tablet` AVD (2560×1600 at 320 dpi), in four
  configurations: native tablet, a 411×891 dp phone window, phone at font scale 1.3 and 2.0, and dark.
  Suites: Shell, Overview, Pairing, Inbox, Search, Start, Approvals, Conversation, Composer, RoomConversation, Quotas, Hosts,
  Settings, Push, Call, ReplyNotification, Upgrade. Expectations come from the string resources, so any device locale works.
  The tests run against the in-process `CompanionTestServer` (MockWebServer with TLS).
- **Opt-in:** `DictationLiveTest` (`-e dictationUrl https://<service> -e dictationClip /data/local/tmp/<clip>.m4a [-e dictationExpect
  <word>]`, a reachable speech service whose authority the system store trusts); `ShellUiTest.firebaseRegistersWithSelectedProject`
  and `PushUiTest.firebaseDeliversBackgroundApproval` (`-e firebase true`, real FCM, see below).

### Opt-in live Firebase check

Use an emulator with Google Play services. Copy only the public configuration:

```sh
adb -s emulator-5554 push /path/to/google-services.json /data/local/tmp/companion-google-services.json
```

Start the sender from `api/`; it waits up to three minutes and uses the production `FcmTransport`:

```sh
ANDROID_SERIAL=emulator-5554 \
COMPANION_FIREBASE_CONFIG_FILE=/path/to/google-services.json \
COMPANION_FIREBASE_CREDENTIAL_FILE=/path/to/service-account.json \
npx tsx scripts/verify-companion-fcm.ts
```

Then, from `mobile/android/`:

```sh
./gradlew :app:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.firebase=true \
  -Pandroid.testInstrumentationRunnerArguments.firebaseDelivery=true \
  '-Pandroid.testInstrumentationRunnerArguments.class=io.uggs.orchestrator.PushUiTest#firebaseDeliversBackgroundApproval'
```

No service-account credential or OAuth bearer reaches the emulator or a log.

### Isolated pairing and revocation

`RemoteLiveTest.loopbackPairingShowsRegisteredHostAndRevokesDevice` takes `-e loopbackPairingFile
<name>.json` on an unpaired device. Put the file in the app's private `files/` directory with
`adb shell run-as`. It holds the single-use `pairing` object of an isolated API, the PEM `certificate` of
its localhost TLS listener, and the `host` name of a registered host with its daemon enabled. Forward the
port with `adb reverse`. The test pairs through the UI, opens Hosts, checks the host, retries the spent code
and checks that the revoked device gets HTTP 401. It deletes the fixture on read; production TLS policy is
unchanged.

### Final acceptance

Live acceptance needs the deployed server and a physical phone with Firebase: pair, start an agent, ask
it a question, answer from the notification, watch the delivery states, and compare Accounts with the
console. Emulator tests and mocked FCM do not replace this.

To disable a device, revoke it in the console (My account → Companion devices). To stop outbound delivery, remove the Firebase credential
configuration and restart the API. The companion tables are additive, so an older build can run on them.

## History

- 1.4.0 (2027-01-01) has chats without memory, and shows what later chats know of earlier ones. Needs the server of the same day.
- 1.3.1 (2027-01-01) begins the Agents page with agents alone; rooms are in its filter and in its search.
- 1.3.0 (2026-12-29) brings Iris Chat: conversations with a model, by typing or by voice, with files, documents, projects and
  scheduled tasks; push protocol 6; "Share" of other apps; Settings moves to a gear on Overview on phones with the chat.
- 1.2.0 (2026-12-29) lets agents call: ringing, a page to talk on, push protocol 5.
- 1.1.5 (2026-12-29) shows on every account when its limits come back: a ring that fills until the reset, and the time left.
- 1.1.4 (2026-12-29) notifies about a sign-in that Iris could not repair.
- 1.1.3 (2026-12-28) wears the Iris mark: launcher icon, themed icon, splash screen and start of the pairing.
- 1.1.2 (2026-12-28) carries the product's new name, Iris. Same package and signing key: it installs over 1.1.1 and keeps the
  pairing.
- 1.1.1 (2026-12-28) makes Accounts one list for one look: a large percentage and one bar per account, drain and pause as
  buttons in its sheet. Pace, averages and where sessions run are on the console.
- 1.1.0 (2026-12-27) is rebuilt after the new web console: Overview as the start page with what needs you, usage and who
  works now; agents and rooms in one list with a search that is always there; Accounts by engine; hosts with their own
  pages; Settings as a destination; the console's colours, Hanken Grotesk and Lucide icons. Usage is slim bars instead of
  rings, and the download is a quarter smaller. Pairings, links and notifications of 1.0 keep working. The server adds three
  optional fields for the pace of an engine; the app works without them.
- 1.0.3 (2026-12-11) adds account actions to the Quotas sheet: drain (start, change, stop), pause and
  resume, verify, reserve and per-account quota limits, with the "Manage accounts" permission in Settings.
- 1.0.2 (2026-12-03) opens on direct agent chats, adds Rooms and Pending and lets you resolve notices in the chat. (Pending became the Needs you section of Agents in Direction A of the overhaul.)
- 1.0.1 (2026-12-01) displays Markdown tables in conversations with aligned, horizontally scrollable columns.

- 1.0.0 (2026-11-30): rebuild on Companion API 2 (Inbox, Quotas, Hosts; live-only lists; server delivery
  states; multi-account quotas; four notification channels; Tools, reactions and pins removed).
- 0.10.2: dictation. 0.10.1: start button and large-text fixes. 0.10.0: fixed palette, Material icons,
  inbox with "Needs you", message queue for busy agents.
- 0.9.0: reactions, pins and message search. 0.8.0: Tools, remote stop, plan mode, quota push.
  0.7.0: room push, notification actions, delta sync. 0.6.0: chat redesign.
- 0.5.x: shared rooms, read markers, member presence, engine quotas, active conversations.
- 0.4.x: hosts and remote conversations, authorizations tab, instruction receipts, saved chats.
- 0.3.0: one foreground WebSocket. Earlier: pairing, approvals and FCM notifications.

Git history keeps the full text of earlier versions of this document.
