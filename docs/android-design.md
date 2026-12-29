# Android Companion design standard

Binding for every screen of the native Android app (`mobile/android`) from app 1.1.0. The web standard is
[`DESIGN.md`](../DESIGN.md); this file covers the native app only. Behaviour per screen is in
[`android-companion.md`](android-companion.md).

**The app is the console in the hand.** Not only the same colours: the same pages in the same order, the same parts on
each page in the same order, the same words, marks and controls. Who knows one knows the other. A change to a page of
the console that the app has too is made in both. Where the app differs, a phone asks for it (bottom sheets instead of
dialogs, back gesture, notifications) or the app cannot do it yet (projects), and it says so here.

There is **one token set**: the values in `ui/theme/` (`Palette.kt`, `Type.kt`, `Shape.kt`, `Tokens.kt`, `Motion.kt`),
taken from `frontend/src/lib/styles/tokens.css`. The app of 1.0 (chats as the start page, a tab for rooms, three
destinations, a floating start button, cards, ring gauges, slate and indigo) is **superseded** and no longer applies
anywhere.

## Principles

0. **Calm by default.** A white page and quiet lists. No box around a single thing, no box in a box, no
   coloured surface without a reason. Colour means one of four things: pine is the action or the selection,
   amber needs you, red failed or deletes, green is there or working. One filled button per screen, sheet or
   waiting item.
1. **First what needs you, with its buttons.** The app opens on Overview: what waits stands on top and is answered
   there. Below it how much usage is left and who works right now. Nothing on Overview is only a number: every part
   leads to the page that owns it.
2. **One list per page, and a search that is always there.** Agents and rooms are one list, hosts are one list. The
   search field stands under the title, the filter is one button beside it. What a filter hides is said, never silent:
   a question outside the filter leaves a line with the way back.
3. **Words, not infrastructure.** No user-visible text names receivers, relays, daemons, slots, the fleet,
   `cxx`, JSON or raw server states, and no raw IDs. A missing value gets a neutral word.
4. **Every state is a word.** The mark at the avatar and the colour repeat it, never the other way round. Text
   reaches 4.5:1 on its background in both themes (`ContrastTest` computes it from the token table).
5. **What is rarely needed waits behind one line.** Folder and "Plan first" when starting an agent, technical details in
   the agent info, Recent at the end of the list (`Disclosure`). The closed line says what is set in there.

## Terms (glossary)

One word per thing, in every user-visible string of both locales. German uses the informal "du".

| English | German | Means |
| --- | --- | --- |
| agent, agents | Agent, Agenten | one running agent session |
| Overview · Agents · Accounts · Hosts · Settings | Übersicht · Agenten · Konten · Hosts · Einstellungen | the destinations, with the console's names and in its order |
| Needs you | Braucht dich | everything waiting on the user: questions, blockers, access requests, failed sends, starts with an unknown outcome, sign-ins. The console says the same; "Pending" is not a term of the app |
| Usage · Working now · At a glance | Verbrauch · Arbeitet gerade · Auf einen Blick | the parts of Overview (the console's "Fleet" is "At a glance" here, see the banned words) |
| Working · Ready · Recent | Arbeitet · Bereit · Zuletzt | the sections of Agents: agents mid-turn; agents that can take a message now (also busy ones, whose word says so, and sleeping ones, which wake on the next message); Recent holds what is offline or over, folded until it is opened or searched |
| chat, chats | der Chat, die Chats | one conversation with an agent or in a room |
| Chat (destination); New chat | Chat; Neuer Chat | Iris Chat: chats with a model. In its own pages "chat" means these; the ones with agents are under Agents |
| Administration | Verwaltung | what the console calls "Fleet admin" in Iris Chat (a banned word here) |
| room; Close room; This room is closed; Closed | Raum; Raum schließen; Dieser Raum ist geschlossen; Geschlossen | a multi-agent room and its end |
| turn; Deliver during the current turn; · now | Turn; Noch im laufenden Turn zustellen; · sofort | one agent turn, and a room question shown to a busy agent at its next step instead of after that turn (`chat_deliver_now`, recipients menu, only with `room_send_timing_protocol`) |
| All messages · When I'm asked or mentioned · Off | Alle Nachrichten · Wenn ich gefragt oder erwähnt werde · Aus | the three room notification modes (one string set, `inbox_mode_*`) |
| sign-in; Sign in | Anmeldung; Melde dich … an | a provider account's credentials (Accounts) |
| call; Answer · Decline · Hang up | Anruf; Annehmen · Ablehnen · Auflegen | an agent rings and talks ("phone" and "Telefon" stay banned: it is this device) |
| console | Konsole | the web console |
| pairing, pair | Kopplung, koppeln | linking this device to Iris |
| device | Gerät | this phone or tablet |
| Iris; Iris server | Iris; Iris-Server | the product; the server it runs on, where only the server is meant |
| Name · Task | Name · Task | an agent's title: launch name at title strength, the task muted after " · " (`agentTitle`); fleet session names written `(Name) Task` are shown the same way, never in brackets (R1-47, operator decision 2026-11-30) |

Banned in user-visible text: "Agents" (DE), "Posteingang", "Unterhaltung"/"conversation", "Konferenz"/
"conference", "Login"/"login", "Operator"/"Betreiber" for the reader (say "You can change this in the
console." / "Das lässt sich in der Konsole ändern."), "fleet"/"Flotte", "cache"/"Cache", "companion
service"/"Companion-Dienst", "remote session"/"entfernte Sitzung", "phone"/"Telefon" for this device. The one
exception is `pair_where_body`, which quotes the console's own menu labels verbatim. `GlossaryTest` enforces
the list.

## Colour (`Palette.kt`)

The console's palette on Material's roles: a white page on a cool grey canvas, one pine colour. Fixed light and
dark schemes on every Android version; no dynamic (wallpaper) colour. The splash screen, launcher and window
background use the same values (`res/values*/colors.xml`).

| Role | Light | Dark |
|---|---|---|
| primary / onPrimary | #165A43 / #FFFFFF | #8CD4BA / #0A1F19 |
| primaryContainer / on (selection, own messages) | #E4F1ED / #114536 | #213630 / #B4E4D3 |
| surface (page) | #FFFFFF | #171C1C |
| canvas (navigation, around the panel of a wide window) | #EEF1F1 | #0D1112 |
| card (a panel of rows) / control (a button with an edge, a field) / raised (thumb of a segmented control) | #FFFFFF / #FFFFFF / #FFFFFF | #1C2122 / #272E2F / #3F494A |
| surfaceContainerLow / (default) / High / Highest | #F4F6F6 / #EEF1F1 / #E7EBEB / #E0E5E5 | #1C2122 / #202627 / #272E2F / #313A3B |
| onSurface / onSurfaceVariant | #121F21 / #545F69 | #EBF0EF / #A9B4B6 |
| outline (edge of a field) / buttonEdge (edge of a button) / outlineVariant (hairline) | #727D82 / #C2CBCD / #E2E8E9 | #7F8D90 / #4E595B / #2E3638 |
| status.attention (needs you) / container / on | #985406 / #FDF2D8 / #733D07 | #F7BC45 / #352918 / #FAD180 |
| status.attentionFill / on (a number that waits) · attentionMark (a dot) | #FBBD37 / #341D09 · #C77005 | #F7BF45 / #2B1808 · #F7BF45 |
| error / errorContainer / onErrorContainer | #B62A20 / #FDEFED / #912018 | #F2857D / #3A1F1D / #F8ADA5 |
| status.ok / container / on | #186D3F / #E6F4ED / #115531 | #4EC17E / #1C3126 / #92DDB3 |
| status.live (the dot of what is there or working) | #209265 | #4DC792 |

- **Three kinds of line.** `outlineVariant` is the hairline between rows, around a panel and under a scrolled bar.
  `outline` is the edge of something to fill in or to choose from: it keeps 3:1 on every surface step and on the tint of a
  selected row (`ContrastTest`, WCAG 1.4.11), because nothing else says where to tap. `buttonEdge` is the edge of a button:
  quieter, at least 1.4:1, because its label already says that it is one. Material's default edges are not used.
- **An engine has no colour.** Its logo names it, in ink on a quiet disc or alone beside a host.
- `ContrastTest` covers every text pair the app draws, the edges and the dots, and simulates protan, deutan and
  tritan vision: green, amber and red marks stay apart, and each has its word beside it.

### Status tones (`StatusTone`) and marks (`StatusDot`)

The only sources of state colour in screens; literal colours are not allowed.

| Tone | Glyph | Colour | Used for |
|---|---|---|---|
| `Ok` | check circle | status.ok | A finished, proven good result (Unlimited, Allowed) and the calm lead of Overview ("Nothing needs you right now", as on the console); never a normal state such as Ready |
| `Attention` | "!" in a circle | status.attention | Needs you: questions, approvals, sign-ins; the same "!" as the console and the terminal |
| `Warning` | "!" in a circle | status.attention | Something the operator may have to act on and that does not fix itself (a pace too hot, an app switched off on the server); never Busy, an open access window or near quota |
| `Error` | cross in a circle | error | Failures, not sent, a sign-in, no usable account |
| `Working` | — | status.ok | An agent mid-turn |
| `Idle`, `Info`, `Neutral` | moon, "i", — | onSurfaceVariant | Everything else, including the normal state (Ready) and what resolves by itself: Busy, an offline host, an open access window, a Tight pace, near quota, an account at its limit, a Reconnecting banner, Setting up and Installing |

| Mark at an avatar or before a host | Means |
|---|---|
| green dot in a soft ring | at work; three rings go out, then one stays still |
| green dot | there (Ready, Busy) |
| hollow dot | asleep; an offline host |
| amber dot | waits for you, whatever it does |
| red dot | failed |
| no mark, pale logo | offline or ended |

**Operator rule C1:** a warning colour, a count or a highlight exists only when the operator must act. What
repairs or resolves itself (offline, an open access window, a Tight pace, near quota, an account at its limit, reconnecting) is a plain
status word: neutral tone, no chip, no banner, no badge. The "i" glyph (`AppIcons.Info`) is for plain notices
only, never for Needs you.

`docs/contracts/agent-states.json` gives Busy and the "Open question" marker the muted tone (operator rule C1:
held messages go out when the turn ends). "Not sent" is a delivery word, not a Needs you kind.

## Type (`Type.kt`)

Hanken Grotesk (variable, bundled, OFL), the console's typeface. JetBrains Mono (bundled, OFL) only for
identifiers, folders, commands and code (`TextStyle.monospace`), never for a label or a number.

| Style | Size | Weight |
|---|---|---|
| headlineMedium / headlineSmall (pairing, start-up) | 28/34, 24/30 sp | 650 |
| titleLarge (app bar, sheet title) | 22/28 | 650 |
| titleMedium (row title, dialog and panel title) | 17/22 | semibold |
| titleSmall (a number that matters) | 15/20 | semibold |
| bodyLarge (chat, rows of a sheet) | 17/25 | regular |
| bodyMedium (row second line, menus) | 15/21 | regular |
| bodySmall (banner, captions) | 14/19 | regular |
| labelLarge (buttons) | 15/20 | semibold |
| labelMedium (chips, times, delivery word) | 13/17 | medium |
| labelSmall | 12/16 | medium |

Hanken's lower case is a tenth smaller than Inter's or Roboto's at the same size, so the reading sizes sit one step
above Material's defaults. The floor is 12 sp. **Section headers** use labelMedium semibold in the muted ink, sentence
case, never all-caps (`SectionHeader`, `Typography.sectionHeader`). No word takes a hyphen at normal text; from font scale 1.3
(`LargeTextTypography`) a long German word gets one, because it would break mid-word without it.

## Shape and spacing (`Shape.kt`, `Tokens.kt`)

- Spacing on a 4 dp grid: `Space.s1..s8` = 4, 8, 12, 16, 20, 24, 32, 40. `Space.half` = 2 dp, only for the
  gap between a row's text lines and between list rows.
- Gutters: 16 dp on phones, 24 dp from 600 dp (`Layout.gutter`).
- Radii grow with the thing (`AppShape`): small parts 6, chips 8, buttons, fields and rows 12, panels
  16, bubbles 18, sheets and dialogs 24. The composer is the one rounder field (20).
- Buttons and fields are 44 and 48 dp high; Material adds the rest of the 48 dp target around a button.
- Avatars: 40 dp in rows (`Size.AvatarRow`), 36 dp in the bar of a chat (`Size.AvatarBar`), 28 dp beside a message in a
  room (`Size.AvatarMessage`).
- `Size.TouchMin = 48.dp` is a token, never a literal.
- Row min height 64 dp (`heightIn(min)`, never fixed).
- Max content widths: forms and sheets 640, chat timeline 760, lists 960 in a single pane, Overview 1280. The column keeps
  the gutter inside it, and a page passes the same width to `AppScaffold(contentMaxWidth)`: title, back arrow and content
  start on one line at every window size.

## Components (`ui/components/`)

**Frame**

- `AppScaffold`: each page's own bar, the title at the left, the page's one action at the right (`HeadButton`: filled, on
  a phone the glyph alone), the search or the tabs pinned under it, then the link banner. The bar has the page's colour; a
  hairline shows once content lies beneath. There is no floating button.
- `LinkBanner`: a thin strip with glyph, sentence and Retry where it helps; announced politely. Grey while the app
  helps itself, amber or red only when somebody has to act. At large text, Retry goes under the sentence.
- `ShellFrame` (`navigation/`): the bottom bar or the rail on the canvas (in a window lower than the rail, such as a phone on
  its side, the product's mark gives way and the entries scroll); a wide window shows the page as one rounded
  panel beside the rail, as on the console. The panel reaches down to the window's edge; under the gesture bar each
  screen keeps its own last lines clear (`AppScaffold`'s bottom padding).

**Lists and panels**

- `ListTools`: search field and filter button, with a chip for each thing the filter narrows. The menu (`MenuHeading`,
  `MenuChoice`) shows what a choice would list. `ListEmpty`: one sentence and the way on, in the flow of the list.
- `InboxRow`: the one row of Agents and Search (anatomy below), without a line or a box. The selected row of a two-pane
  window is tinted `secondaryContainer` and announced as selected.
- `Panel`, `PanelRow`, `RowDivider`, `PanelTitle`: rows that belong together (what needs you, usage, settings) on one sheet
  with a hairline edge and hairlines between them. The only box of the app. `MoreLink` at the title's right end leads to the
  page that owns the part ("All accounts ›").
- `SectionHeader`: a word and a count above a part of a list; amber only for Needs you. `GroupBand`: the grey band of a table
  (hosts by Offline and Online).
- `FactList`, `Fact`: what something is, one line per fact, its name muted at the left. `StackBar`: how a whole divides, in
  the words beside it and as one bar.
- `PresenceAvatar`, `RoomAvatar`, `MarkedAvatar`, `EngineLogo`, `StatusDot`. An agent is its engine's logo on a quiet disc, a
  room a rounded square with the sign of its kind, each with the mark of its state at the edge. A host has no avatar: a dot
  and its full name in monospace (`HostName`). There are no initials except the signed-in person's in Settings.

**Controls**

- `PrimaryButton`, `SecondaryButton`, `QuietButton`: filled, with an edge, plain text. `danger` turns them red.
  `flush` lets a text button that opens a line, alone or wrapped below other buttons, start where they start.
  Material's buttons are never used directly.
- `AppField`: the label above the field, one quiet line or the error under it, all in one node. `SelectField`: the console's
  select, a field that opens its choices. `OptionChip`: one of a few choices side by side, the chosen one with a pine edge.
  `SegmentedControl`: two to four views or values, the thumb slides to the choice. `AppMenu`: a white sheet with a hairline,
  rows in reading weight.
- `FormSheet`: a sheet that asks for something. Title and buttons stand still, the form between them scrolls, everything
  stands above the keyboard; the button that acts is the last one at the right. `AppSheet` with `SheetTitle` is every other
  sheet; every sheet has a visible way out beside its title.
- `ConfirmDialog` names what happens in its button and shows a spinner and its busy word ("Wird gestoppt…") while the
  action runs.

**States**

- `Notice`: what stands in the way on a page, one sentence and the buttons that settle it. Only for something a person has to
  act on. `InlineError`: a read that failed, with Retry; it never hides what is still there. `StatusWord` is glyph and word in
  a row. Plain words are the rule: there are no filled status chips.
- `DeliveryLabel`: delivery glyph + word (§ delivery vocabulary in `android-companion.md`). A visible word is the
  node's description; a glyph alone carries the word as its state description.
- `UsageMeter` / `UsageBar`: name and percentage in front, "resets in …" at the other end, a 6 dp bar under them (10 dp in a row of Accounts, which has one bar and no tick). The fill is
  pine; it turns amber or red only where the server says that a limit has a consequence, and an account says why in words
  ("At limit · back 16:40"). A small tick marks the time passed in the period: used less than that, and it lasts; the line
  "Time passed in the period" explains it once per page. "No reading" is a dashed empty track, never 0 %; a non-zero
  reading keeps a 1.5 % sliver. The bar is decorative, the words beside
  it are the semantic node with `progressBarRangeInfo`.
- `Skeleton` rows, the empty and error states in `States.kt`.
- Status lines read "Word · fact", e.g. "Online · last contact 2 minutes ago".
- **Glyphs scale with text** (FR-33): a status glyph or engine logo beside a word is sized `glyphSize(base)`, the base
  times the font scale up to 1.5, so at 2.0 it stays at least 0.75 of the cap height of the word and sits centred on the
  word's first line. Logos inside a fixed avatar do not scale.
- A badge is never colour alone: it carries a number or "!", and its description says why it is there.

## The pages

The parts of each page, top to bottom, as on the console:

| Page | Parts |
|---|---|
| Overview | one sentence (what needs you, or that nothing does) · Needs you with its buttons · Usage per engine: both windows, next reset, pace · Working now, the longest running first · At a glance: hosts, agents, usable accounts |
| Agents | search and filter · Needs you · Working · Ready · Recent (folded) |
| A chat | bar with face, name and what it does now, info button, menu · timeline · the open question above the field · the field |
| A new chat | the button of the list · a greeting, one line for a project or a temporary chat · the field with plus, model, microphone and Talk |
| A conversation of Iris Chat | the button of the list, title, New chat, menu · question at the right, answer over the whole width with what the model did as quiet lines · one status line only when something is not as usual · the field · while older messages are read, a round button at the right leads back to the end |
| Talking with Iris Chat | the model, small · one shape that listens, thinks or speaks, and the word for it · what was understood, what is being said · cards and documents of the talk · Mute and Interrupt, below them End over the whole width, which never moves |
| The list of Iris Chat | search · New chat · projects · pinned, today, earlier · at its foot Scheduled, Archived, Chat settings |
| A document, a file | title and kind, edit, menu · **Preview** and **Source**, the version · the document over the whole page, nothing around it |
| A project of Iris Chat | name, menu, New chat · its chats first, because that is what it is opened for · instructions, files, what the chat remembers here |
| Scheduled | one row for each task: what, when, next time, a switch · a tap opens Run now, Edit, Delete · New task at the top |
| Chat settings | your instructions · what the chat knows about you · what new chats begin with · speaking |
| Accounts | all engines in one list · per account its name, one large percentage (its fuller window), one 10 dp bar, what it does · an account's sheet with drain and pause as buttons |
| A call | face, name, one line with what the agent does and the time · the reason · the sentence being said and one's own · Mute and Speaker, below them Hang up over the whole width, which never moves |
| Hosts | one sentence · search and filter · the open window of all hosts · Offline and Online, a group with something to do first · a host's page: state, agents there, access, facts |
| Settings | who is signed in · notifications · appearance · dictation · this device · help and about · sign out |
| Start agent | host · engine · instruction · more options (folder, plan first) |
| Access request | who asks, since when, from where · for how long · deny or allow |

- **An own message** stands at the right on pine tint; **what others write** stands on the page itself, without a bubble, with
  its author's face once per group. An important message has an amber edge. An open question is a card above the field.
- **A time** stands beside a message, not in it. In a chat with one agent a pause of 15 minutes and more gets the time in the
  middle; in a room every group carries its own.
- **Settings** put a value at the right of its name; at large text it goes below.

## Row anatomy

```
[face 40dp + mark]  Name  host                         time or how long  (unread)
                    State · what it does, or the last message (one line)
                    [answer] [answer]                  only for a question that fits
```

- An agent is its launch name; its host stands muted beside it, its task is the title of the chat's info and part of the
  header there. Until an agent has said something, its task is its line. Ready needs no word: the mark and the section say it.
- A question with fixed answers is answered in its row on Overview and in Agents. A long one (over 400 characters on Overview,
  200 in Agents) is opened: choices never stand under half a question. Nor do they stand there while the agent is busy.
- A host row is a dot, the full name in monospace and the engines at its right; below it one quiet line, or in amber what
  it waits for and its button.
- At font scale ≥ 1.3 (`Layout.largeText`) the avatar is top-aligned, the title may take three lines, the
  time moves to its own line and side-by-side layouts stack.
- Text on fixed-size chrome (navigation labels and badges, the room avatar badge) grows only up to 1.3×
  (`cappedSp`) and stays on one line. The same words are in the content description. From 1.3 the rail is wider, so its
  longest label ("Einstellungen") is whole.
- A button's label breaks between words and never inside one; at large text it may take two lines, so what a
  button does ("Allow for 8 hours") is never cut off.
- **Chat header** (FR-32): name and state stand on two lines beside the face. At font scale ≥ 1.3 the bar keeps only the
  face and the back arrow, and the whole title and the status sit in a strip under it. While the keyboard is up, the strip
  gives way: the title stands on one line in the bar, so a question and the field keep their room. The field keeps the mic
  beside Send while text exists, so dictation appends to it.

## Navigation and window classes

| Class | Navigation | Layout |
|---|---|---|
| Compact (< 600 dp) | bottom bar | single pane; a chat covers the bar; the list of Iris Chat slides in from the left |
| Medium (600–839 dp) | rail | single pane, content max-width centred; engine tabs take the width their verdict needs and scroll |
| Expanded (≥ 840 dp) | rail | Overview in two columns; Agents list (a third of the width, 340–420 dp) + chat; the list of Iris Chat + whatever of it is open; Hosts list + host |

- Destinations in the console's order: **Overview · Agents · Chat · Accounts · Hosts · Settings**. Overview and Settings are always
  there, the others only with their capability. The bar holds five: with the chat, Settings is the gear at the top of Overview.
  The console has a switch between its two halves; a phone reaches the chat with one tap from everywhere instead. Projects are on the console only; Accounts have their place in the bar.
- **Badges** (operator rule C1: only what the operator can act on):
  - Overview has none: it is the page the others are counted on.
  - Agents shows how many agents wait for an answer this device may give (operator decision D-8), and failed sends and starts
    of one's own.
  - Chat shows how many conversations hold something new that came by itself (an agent answered, a task ran).
  - Accounts shows how many need a sign-in, or a red "!" when no account of an engine can work. Near quota, a pace and an
    account at its limit do not raise it.
  - Hosts shows how many need you by the console's rule (`hostsNeedingYou`): a waiting access request this device may answer
    and a host not installed yet. Offline and an open access window are not counted.
  - Settings shows an amber "!" while notifications of this server are blocked on the device; the gear carries it as a dot.
- **Open access** is no warning. The host's row says it in muted words ("Open access until 14:53"); End and Extend stand on the
  host's page. The window of all hosts is one line above the list with "End access for all hosts" (confirmed).
- **Offline** means seen before and gone now. A host not installed yet waits for you and counts as neither offline nor online.
- Links and notifications open the page that can act: an approval its sheet, a question its chat, several waiting things
  Overview, several messages Agents.
- **A turned or folded window forgets nothing.** Search, filter, the open host or chat and the place in the list stay. What a
  page remembers hangs on its place in the tree, so `ShellFrame` has one place for the content in every class, and what a list
  is narrowed to lives above the place that moves between one pane and two (`InboxUiTest.theSearchStaysWhenTheWindowIsTurned`,
  `HostsUiTest.aHostChosenBesideTheListStaysOpenInANarrowWindow`).

## Motion (`Motion.kt`)

- Fade-through between tabs (200 ms). Shared axis X (250 ms, emphasised decelerate) from list to detail on
  phones; a cross-fade (180 ms) inside the two-pane detail.
- A selection slides to its new place (navigation pill, segmented control; 280 ms). Delivery glyphs cross-fade. Usage bars
  grow to their value (450 ms).
- The dot of an agent at work sends out three rings (2 s each) and then keeps one still: it says "alive" without asking
  for attention for ever.
- Everything honours the animator duration scale; with animations off, the static state shows.
- Haptics: Confirm on Allow and Send, Reject on Deny and Stop.

## Icons (`AppIcons`)

The console's drawings (Lucide, ISC licence): 24 dp grid, 2 dp line, round ends. `AppIcons` names them by meaning, so
one word has one icon everywhere (the destinations, search, the delivery states, stop); `Lucide.kt` holds the paths, written by
`mobile/android/tools/icons/lucide.mjs` from the console's `@lucide/svelte`. Screens never import an icon set directly. Engine logos are
`res/drawable/ic_engine_*.xml`, the console's marks (Codex: Simple Icons, CC0; Claude and Grok: Lobe Icons, MIT; Kimi:
drawn for the console), always in ink. Notification small icons: one per channel. The
launcher icon, the splash screen and `BrandMark` are the console's mark in its five colours; the themed icon is its
one-ink form with two bands.

## Light and dark

System by default, overridable in Settings › Appearance. Both themes use the same roles; screens never
branch on the theme except through tokens.

## Review

A new or changed page is laid beside the same page of the console at 390 px width before it counts as done (the structure,
not only the colours). UI changes are checked against this file with emulator screenshots (`harness/Screenshots.kt`,
`compose.screenshot(...)`) on the `lm-tablet` AVD as a tablet and as a 411×891 dp phone, light and dark,
font scale 1.0 and 2.0, and run through the fleet slop review before release.
`mobile/android/tools/screens/capture-all.sh` captures every screen and state for the named configurations
(`phone`, `phone-dark`, `phone-font2`, `phone-dark-font2`, `tablet`, `tablet-dark`, `tablet-font2`,
`tablet-dark-font2`, plus `phone-font13`/`tablet-font13`) in one command per emulator; `sheets.py` turns the
frames into labelled contact sheets for the review. `compose.screenshot` waits until no node moves (the
keyboard slides in after Compose reports idle), and tests that change the window put the capture's
window back instead of resetting it.

Every frame is also a touch-target measurement (must-fix 9): `compose.screenshot` checks each control with a
click action that is wholly on screen. Compose widens every hit area under 48 dp to 48 dp, so the measure is
crowding: the control's 48 × 48 dp target, centred on its laid-out bounds, must not reach into another control
that is not its ancestor or descendant (WCAG 2.5.8 spacing). The list of offenders goes beside the frame as
`<frame>.targets.txt` ("n below 48.0 dp of m controls") and fails the test when it is not empty. `TOUCH_TARGETS=report` only writes the lists. The review sets also carry dark frames
of Overview, Agents, a chat, an access request, Accounts, Hosts and pairing.

## Exceptions

| Rule | Exact surface | User need / alternative | Verification | Decision | Review or removal condition |
| --- | --- | --- | --- | --- | --- |
| Principle 3 (no raw IDs) | Agents, Search and chat titles of an agent with neither launch name, task nor session name: "Session 3f1c2d4e" (first eight characters of the session id) | Several unnamed sessions on one host and folder must stay distinguishable in the list; a neutral word ("Unnamed session") would show identical rows. Alternative: the neutral word, which remains the fallback when no id is known. | `InboxUiTest.unnamedSessionsAreToldApartByTheirShortId`, screenshot `inbox-unnamed-sessions` | Android 1.0 AN1, 2026-11-30 (coordinator decision on the AN1 design review) | Remove when every agent carries a launch name or task title |
