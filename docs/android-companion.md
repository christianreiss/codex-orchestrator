# Android companion

The current contract of the native Android app (`mobile/android`, package `io.uggs.orchestrator`) from
**app 1.0.2** (`versionCode` 102). The app opens on direct agent chats. You can message an agent, answer
a question and resolve a blocker in its chat. Rooms, access requests, host controls and quotas have their
own views. The visual standard is [`android-design.md`](android-design.md). The server routes are in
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
  per-channel settings start fresh. After pairing or upgrading, the device registers `push_protocol: 2`
  once (`PATCH /device`).

## Navigation

Bottom destinations use a navigation bar below 600 dp and a rail from 600 dp. Each destination is shown
only when the device has its capability:

| Destination | Job | Capability | Badge |
|---|---|---|---|
| **Chats** | direct agent chats, rooms and what needs you | `agent_portal.read`, `agent_messaging.read` or `hosts.activate_insecure` | number of items in Needs you |
| **Quotas** | multi-account usage per engine | `admin.read` + `auth.read_metadata` | "!" (error) when a sign-in is needed or failed, or an engine has no usable account; nothing for near quota, a pace or an account at its limit |
| **Hosts** | fleet health, open access, start agents | `admin.read` | number of hosts in Needs attention: a waiting access request or a host not installed yet |

- With only one destination left, the navigation is hidden. A route the device may not open shows
  "Not available for this device", never another screen.
- Every top-level app bar ends with the **Settings** avatar (the user's initial). A red dot on it means
  Settings needs attention (notifications blocked).
- **Search** is an icon in the Chats app bar. **Start agent** is available on the Agents tab (only with
  the start capability) and "Start here" on a host.
- At ≥ 840 dp the chat list sits beside the open conversation, and the Hosts list beside the host detail.
- **Deep links** (`orchestrator://`): `chat/<key>`, `approval/<id>`, `quotas[/<engine>[/<account>]]`,
  `hosts[/<id>]`, `inbox`, `settings`, `search?q=`, `start?host=`. Notifications use the same links.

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

The banner under every app bar appears only when the link is not live:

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

The server revokes a device when its user removes it, and also when that user's password changes: a reset link, a change on the account page, a password set by another admin, or `bin/install.sh reset-owner-password`. The app then shows "Device access revoked" and the phone has to be paired again.

## Liveness: what is listed

- An agent is listed only when its `liveness` is `live` (connected, not ended, not read-only) or
  `sleeping` (a daemon session idle on a startable host that resumes when a message arrives:
  "Sleeping · wakes on message").
- **Offline** agents are never listed, even with an open question. Their pushes still arrive, and
  Search › Recent opens their history read-only.
- Rooms come only from `GET /rooms?view=live` (open, at least one online non-operator member). The app
  hides a room whose last online member left.

## Chats

- **Agents** opens by default: one list in sections, as on the console. **Needs you** comes first and holds
  approvals, questions, blockers, explicit attention requests, failed sends, starts with unknown outcomes
  and accounts that require sign-in (below). Under it come **Working**, **Ready** (also a busy agent, whose
  word says "messages wait") and **Recent** (sleeping daemon chats; offline and ended chats would land
  there too, but the list shows only live and sleeping agents, so they stay in Search › Recent). Each
  live or sleeping direct chat is listed once, newest conversation activity first within its section, and
  an agent that needs you is listed only under Needs you. The row shows the agent's engine logo on its
  persona tint with the presence mark (the same avatar as the chat header), name and task, time, unread count
  and a preview. Tapping the row opens the chat. A section with no rows has no header. When nothing needs you
  and the list is current, the first section title ends in "Nothing needs you", on the title's baseline (at
  large text on its own row above it); it is not shown while the link is down, after a failed read, or while a
  message, start or request waits.
- **Rooms** lists active project, host and group rooms by recent activity. Each row shows the room name,
  the online member count and the latest event.
- **Needs you** (the first section of Agents; there is no separate tab) lists approvals, questions,
  blockers, explicit attention requests, failed sends, starts with unknown outcomes and accounts that
  require sign-in. Items are ordered by severity and then oldest first. Questions with up to three choices
  can be answered here. The section count and the Chats navigation badge show the same outstanding count.
  An informational notice stays in its conversation. Reading a reply clears its unread count. Resolving a
  blocker clears the item once the server confirms it. The Agents tab is there for every device, also one
  that may only read rooms or approve access, because Needs you also carries access requests.
- A long press opens actions for that conversation, including Mark read, Notifications, Open host and
  Stop where supported. The Rooms tab follows the device’s read permission.
- An empty agent list offers Start agent and Recent chats. Each tab keeps its scroll position and shows
  loading and retry states for the data it uses. Pull to refresh updates the underlying snapshots.

## Search

The Chats search icon opens a full-screen search. With an empty query it shows **Recent**: offline, ended and
sleeping chats and inactive rooms, newest first, which is history outside the active chat lists. Typing
matches conversations locally (title, project, host, summary) and, with `search_protocol`, also message
text through `GET /search` (snippets, load more). A conversation opened from Recent is read-only when its
agent cannot take messages. There are no scope chips.

## Conversation

One screen for direct chats and rooms.

- **App bar:** avatar, name, one status line ("Working 2m 10s", "Ready", "Busy · messages wait",
  "Sleeping · wakes on message", "Offline · last seen 14:02", "Ended") and the host chip. Overflow:
  Notifications (direct: follow on/off; room: the three push modes), Agent info, Stop (daemon sessions,
  with confirmation). In rooms the subtitle reads "3 of 4 online · 1 working" and opens the members sheet
  (presence per member, Open chat, Close room when permitted).
- **Timeline:** assistant replies are full-width markdown (pipe tables scroll horizontally as one grid; code blocks scroll and copy; replies over 24
  lines collapse), own messages are bubbles, with day separators, a first-unread divider and a "New
  messages" pill. Status runs collapse into one line ("Worked 3m · 12 steps"). While the agent works, the
  last line reads "<name> is working · 1m 20s".
- Open structured notices offer **Mark as resolved** when the device can manage chats and read the
  transcript. A failed attempt shows an error on the notice and lets you retry there.
  The action resolves that notice on the server. Its retained message remains in history,
  and a new notice from the same agent is handled independently.
- An important message (`important: true`) keeps its card until the operator taps **Got it** (German
  "Verstanden"), on the phone or in the console; reading or replying does not. The acknowledgement is
  stored on the server (`important_acknowledged`, cached with the transcript), so afterwards the message
  reads like any other with a muted severity label on every device. A resolved notice reads the same way.
- **Decision bar:** while a question is pending, a bar above the composer shows it with its choices
  (48 dp) and "Type answer". Plan sessions show "Approve plan" there. The composer keeps its whole height
  first; the bar takes at most 40 % of what the keyboard leaves and scrolls its question inside. When that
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

## Quotas

From `GET /companion/v1/accounts`. The server computes every code with the console's rules, and the app
translates them (EN and DE). The list is read-only; the detail sheet can act on an account (below).

- **Summary line** (operator rule C1): a red strip only for what the operator must do (a sign-in, an engine
  without a usable account), naming the engine; a tap scrolls to it. A Too hot pace carries an action, so it
  counts too (D-17): alone it is a warning-tone strip, "1 needs you · Claude: pace too hot"; beside a red item it
  joins the red strip's count. Tight is not counted. Otherwise one muted line without a container: "Nothing needs
  you · Claude: near quota · 1 account at its limit until 8:10". The tab badge stays red-only.
- **One block per engine** in server order (Codex, Claude, Grok, Kimi; switched-off engines are absent).
  The header has the logo, the pool badge (OK, Near quota, Pool near quota, No usable account, N logins
  need attention, N logins not checked: only resting accounts whose access token expired), the pace as plain words (Room to spare, On course, Tight, Too hot, Usage
  unavailable; the server sends `tight` and `too_hot` as separate words, see `docs/interface-api.md`). Too hot (a shortage within 24 h or before the weekly reset, D-17) takes the warning tone with a `!` glyph and shows the server's action under it; Tight and the others are plain words) and a muted line with the weekly average, the least-used account and the usable count.
- **Account row:** name; login and usage status (Active, At limit · back 16:40 as plain words, Draining →
  80 %, Drain queued, Drain done); the short and long window bars, named as the console names them ("5-hour",
  "Weekly", "Monthly"; DE "5-Stunden", "Wöchentlich", "Monatlich"), with percentage and relative reset. Bars
  are coloured by consequence, like the console: amber at 80 % and red at 95 % (or the server's level) only
  while no account of the engine has room; while another has room, a full account stays in the calm primary.
  A stale reading says "last known · 43 h ago". No reading shows "—", never 0 %. An account in use has a
  primary rail on its leading edge.
- **Tap a row:** the detail sheet (login detail, sessions and hosts, drain, both windows with absolute and
  relative reset, Kimi month totals, pace) and "Open in console".
- **Account actions** (1.0.3; operator decision 2026-12-11, which supersedes the earlier read-only decision
  #18). The sheet offers them when the device has `auth.manage` ("Manage accounts" in Settings), `/me` says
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
    limits save stays inside its dialog, a failed Resume or Verify shows a line in the sheet. A 403 on any
    action drops the actions for the session and the sheet falls back to the note.
  - **Stays in the console:** sign-in, rename, remove, pool policy and scope switches. Without the right the
    sheet's note says draining, pausing, checking and limits need the "Manage accounts" permission; on a
    server without the flag or while offline it says so too.
- At ≥ 840 dp the engine blocks form a two-column grid.

## Hosts

- **Summary line:** counts per status with zero counts left out, "6 ready · 1 busy · 1 offline".
- **Status:** Ready, Busy, Setting up, Offline, Problem, No remote start, and "Not installed yet" for a host
  that was added but never made contact (offline, no daemon, no last contact). The fleet view's `status` wins.
  Offline is a plain word, never red.
  For daemon-only cards the server's precedence applies to the health reasons
  (`domain/HostStatus.kt`):
  - Problem: blocked, messaging off, wrong user.
  - Offline: reconnecting, no contact.
  - Setting up: installing, update in progress.
  - Problem: host service error, no engine ready.
  - No remote start: needs approval (the contract's `access.needs_approval`; the host has no open access).
  - Busy: no free capacity.
  - Ready.
- **Sections:**
  - **Needs attention** (operator rule C1, the console's `hostAttention`): calls to action only. Hosts with a
    waiting access request this device may answer come first, then hosts not installed yet ("Run the install
    command on the machine"), alphabetical within each.
  - **Open access:**
    - The per-host windows, with the time left, End and Extend +1 h.
    - The fleet window "All hosts", with "End access for all hosts" behind a confirmation.
    - A host that is open only through the fleet window points there.
  - **Hosts:** every other host, offline and problem hosts included: Ready, Busy and the rest, alphabetical by
    FQDN.
- **Host row:**
  - Short name, domain, status glyph and word.
  - The one reason, or the free slots ("2 of 4 free").
  - Engine logos and the running count.
  - The access chip: "Access until 14:20", or "Access requested", which opens the approval sheet.
  - Last seen.
  - Start when startable, "Reconnect to start" while the app is offline. A disabled reason is text, never
    a dead button.
- **Host detail** (`HostDetail.kt`):
  - Status, with every reason and its repair line ("Ready for new agents." when there is none).
  - Capacity, engines and the default folder.
  - Access:
    - Keeps its own credentials.
    - No open access.
    - The window, or the fleet window.
    - Review access request.
  - Your agents here: open, or Stop behind a confirmation.
  - Start agent here and Open in console.
  - On phones it is a sheet; at ≥ 840 dp it is the right pane, with "Select a host" until one is chosen.
- **Hosts badge:** the number of hosts in Needs attention, by the section's own rule (`hostsNeedingYou`).
  Waiting access requests also appear in Chats › Needs you.
- **Start sheet** (`feature/start`):
  - Host: startable hosts only, with their free slots. With none: "No host can start an agent right now"
    and Open Hosts.
  - Engine chips, with a hint when an engine is near its quota or has no usable account.
  - Folder:
    - Empty uses the default folder.
    - A path must be absolute.
    - Recent folders are kept on this device and each can be forgotten.
  - Task: empty starts the agent without a task, and the conversation is titled "Started without a task".
  - Plan first, when the host and engine offer it. It needs a task.
  - Errors stay in the sheet with the inputs.
  - Any 4xx except 408 and 429 is final.
  - A 5xx, a timeout or a lost answer becomes "No answer yet". It shows in the sheet and in Chats › Needs you, with
    Check again (same `client_message_id`, which the server answers with the original operation) and
    Discard.
  - After a 202 the conversation opens.
- **In Chats › Needs you** an access request is answered on its row with the console's verb: "Allow for
  8 hours" (the sheet's default duration, the console's too: `access.allow.default_minutes`), "Deny", and
  "Other duration…", which opens the sheet. The decision reuses its idempotency key on a retry; offline the
  row says "Reconnect to answer". The server does not replay a decision: a retried Allow whose first answer was
  lost meets 409, and when the re-read list then shows the host's access window open, the app reports the
  Allow as decided (with the window's end) instead of "Already handled". A 409 on Deny stays "Already handled".
- **Approval sheet** (from "Other duration…", a host row, the host detail or the notification):
  - Host, address, engine, when it asked, and how long the host keeps waiting.
  - Duration chips 15 min / 1 h / 8 h, with 8 h selected (the console's default too, `access.allow.default_minutes`
    in `docs/contracts/status-terms.json`).
  - "Allow for 8 hours" (the chosen duration spelled out) and Deny.
  - Offline it reads "Reconnect to review".
  - A request answered elsewhere reads "Already handled or expired".
  - A device without the permission is told to answer in the console.

## Settings

Server & device (host, user, device name and expiry, server version, permissions in plain words);
Notifications (master switch, permission and channel health with fix buttons, channel settings);
Appearance (System, Light, Dark); Dictation (availability and Test); Help (report a problem:
`POST /companion/v1/feedback` through the outbox); About (version, licences for Inter and lobe-icons);
Sign out (local first; the server revoke is queued and best-effort). It removes the pairing, outbox, pending
starts, caches, dictation clips and the push journal at once, and a late answer of the old session cannot store
the pairing again. The revoke is never sent over a connection
the pairing does not trust. If the server's certificate is vouched for only by an installed authority the pairing
never confirmed, the revoke is given up at once; any other certificate failure is tried at most five times (the
sign-out and later starts). Then the pairing screen says the sign-out finished on this phone only and the device
may still be listed in the console (Account › Companion devices).

## Pairing

Full screens, no dialogs: Welcome (Scan QR, Paste pairing text, "Where do I get this?"), Scan, Paste
(the text from the console's "Copy pairing code"; the field is labelled "Pairing text" and masks the text once
pasted, so the one-time sign-in and the raw JSON are never shown; the JSON itself is still accepted), Confirm (server
host, editable device name; `pairing_invalid` reads "This code expired or was used"), the notification
permission (rationale; "Not now" allowed), then Chats. Pairing codes come from the console:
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
| `needs_you` | high | questions, blockers, approvals |
| `messages` | high | replies and room messages |
| `quota` | default | quota warnings |
| `background` | min | the unread summary |

- Push kinds: approval, question, attention, reply, room, read, room read, quota and `resolved`.
  An unknown kind posts nothing.
- One reconcile step posts and cancels by stable tags (`chat:<session>`, `room:<room>`,
  `approval:<id>`, `prompt:<session>:<prompt>`, `quota:<engine>:<account>`, the summary). A `resolved`
  push or a fresh snapshot removes a handled approval or question from every device.
- Approvals time out at their expiry and quota warnings at the reset. A refetch below the threshold
  cancels the warning.
- Actions: Deny and Review on approvals (no Allow from the shade: allowing happens in the app, on the Needs you row or in the sheet, which show host and address), up to three answer buttons and a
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
  `rooms_live_protocol`, `hosts_fleet_protocol`, `room_send_timing_protocol` (gates the room composer's "Deliver during the current turn"), and the 0.x flags it still reads (`read_sync_protocol`,
  `room_delta_protocol`, `search_protocol`, `portal_queue_protocol`, `feedback_protocol`, …).
- `PATCH /device`: `fcm_token`, `notifications`, `push_protocol: 2`, `visible_session_id`.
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
  Suites: Shell, Pairing, Inbox, Search, Conversation, Composer, RoomConversation, Quotas, Hosts, Settings,
  Push, ReplyNotification, Upgrade. Expectations come from the string resources, so any device locale works.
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
it a question, answer from the notification, watch the delivery states, and compare Quotas with the
console. Emulator tests and mocked FCM do not replace this.

To disable a phone, revoke it in Account. To stop outbound delivery, remove the Firebase credential
configuration and restart the API. The companion tables are additive, so an older build can run on them.

## History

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
