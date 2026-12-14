# Android Companion design standard

Binding for every screen of the native Android app (`mobile/android`) from app 1.0.0. The web standard is
[`DESIGN.md`](../DESIGN.md); this file covers the native app only. Behaviour per screen is in
[`android-companion.md`](android-companion.md).

There is **one token set**: the values in `ui/theme/` (`Palette.kt`, `Type.kt`, `Shape.kt`, `Tokens.kt`,
`Motion.kt`). The 0.10.0 tokens (primary `#2D5BE3`, shapes 6/10/14/20, `Space.xs..xl`, uppercase
`labelSmall` section headers, "Chats · Hosts · Quotas" with a Hosts approval count) are **superseded** and
no longer apply anywhere.

## Principles

1. **Agent chats first.** Open on one list of agents in sections: Needs you, Working, Ready, Recent (the
   console's AGT-1), each ordered by recent conversation activity. Requests that need the user (questions,
   access requests, failed sends, sign-ins) are the first section, not a tab. Rooms have their own tab. Each
   tab keeps its position when the user returns.

   *Amendment, overhaul phase 6 (Direction A, GOV-1): this replaces "Rooms and pending requests have their own
   tabs". The Pending tab is gone; what was in it is the Needs you section, so a user sees what needs them
   above the fold on the screen they open on.*
2. **Live contacts.** List live and sleeping agents. Earlier conversations remain reachable through
   Search › Recent, notifications and `orchestrator://chat/{key}`.
3. **Words, not infrastructure.** No user-visible text names receivers, relays, daemons, slots, the fleet,
   `cxx`, JSON or raw server states, and no raw IDs. A missing value gets a neutral word.
4. **Every status is glyph + word + colour.** Never colour alone. Text reaches 4.5:1 on its background in
   both themes (`ContrastTest` computes it from the token table).

## Terms (glossary)

One word per thing, in every user-visible string of both locales. German uses the informal "du".

| English | German | Means |
| --- | --- | --- |
| agent, agents | Agent, Agenten | one running agent session |
| Chats | Chats | the first destination, opening on Agents (Agenten): one list in the sections above |
| Rooms | Räume | active group, project and host rooms |
| Needs you | Braucht dich | everything waiting on the user: questions, blockers, access requests, failed sends, starts with an unknown outcome, sign-ins. Replaces "Pending / Offen" (overhaul phase 6, GOV-1); the console says the same. "Pending" is no longer an app term |
| Working · Ready · Recent | Arbeitet · Bereit · Zuletzt | the other sections of Chats: agents mid-turn; agents that can take a message now (also busy ones, whose word says so); conversations at rest (sleeping) |
| chat, chats | der Chat, die Chats | one conversation with an agent or in a room |
| room; Close room; This room is closed; Closed | Raum; Raum schließen; Dieser Raum ist geschlossen; Geschlossen | a multi-agent room and its end |
| turn; Deliver during the current turn; · now | Turn; Noch im laufenden Turn zustellen; · sofort | one agent turn, and a room question shown to a busy agent at its next step instead of after that turn (`chat_deliver_now`, recipients menu, only with `room_send_timing_protocol`) |
| All messages · When I'm asked or mentioned · Off | Alle Nachrichten · Wenn ich gefragt oder erwähnt werde · Aus | the three room notification modes (one string set, `inbox_mode_*`) |
| sign-in; Sign in | Anmeldung; Melde dich … an | a provider account's credentials (Quotas) |
| console | Konsole | the web console |
| pairing, pair | Kopplung, koppeln | linking this device to the Orchestrator |
| device | Gerät | this phone or tablet |
| Orchestrator | Orchestrator | the server, also in place of "Orchestrator server" |
| Name · Task | Name · Task | an agent's title: launch name at title strength, the task muted after " · " (`agentTitle`); fleet session names written `(Name) Task` are shown the same way, never in brackets (R1-47, operator decision 2026-11-30) |

Banned in user-visible text: "Agents" (DE), "Posteingang", "Unterhaltung"/"conversation", "Konferenz"/
"conference", "Login"/"login", "Operator"/"Betreiber" for the reader (say "You can change this in the
console." / "Das lässt sich in der Konsole ändern."), "fleet"/"Flotte", "cache"/"Cache", "companion
service"/"Companion-Dienst", "remote session"/"entfernte Sitzung", "phone"/"Telefon" for this device. The one
exception is `pair_where_body`, which quotes the console's own menu labels verbatim. `GlossaryTest` enforces
the list.

## Colour (`Palette.kt`)

Brand "calm operations console": slate neutrals, one indigo accent. Card containers are tonal steps, never
outline borders. Fixed light and dark schemes on every Android version; no dynamic (wallpaper) colour. The
splash screen, launcher and window background use the same values (`res/values*/colors.xml`).

| Role | Light | Dark |
|---|---|---|
| primary / onPrimary | #3B4FD8 / #FFFFFF | #BAC3FF / #102089 |
| primaryContainer / on | #DFE2FF / #0B1A73 | #2B3CB8 / #DFE2FF |
| secondaryContainer / on | #DFE1F9 / #171B2C | #3F4357 / #DFE1F9 |
| surface (page) | #FBFBFE | #121318 |
| surfaceContainerLowest / Low / (default) / High / Highest | #FFFFFF / #F4F5FA / #EEEFF5 / #E8E9F0 / #E2E3EA | #0D0E13 / #1A1B21 / #1E1F25 / #292A30 / #34343B |
| onSurface / onSurfaceVariant | #1A1B21 / #45464F | #E3E1E9 / #C6C5D0 |
| outline / outlineVariant | #767680 / #C6C6D0 | #90909A / #45464F |
| error / errorContainer / onErrorContainer | #BA1A1A / #FFDAD6 / #93000A | #FFB4AB / #93000A / #FFDAD6 |
| status.ok / container / on | #1B7347 / #CDEFD9 / #0A3820 | #7FD8A1 / #0F5132 / #CDEFD9 |
| status.attention (needs you) / container / on | #945500 / #FFDDB5 / #4A2800 | #FFB868 / #5C3A00 / #FFDDB5 |
| status.warning / container / on | #855D00 / #FFE08A / #3D2B00 | #F2C14E / #4D3800 / #FFE08A |
| status.idle | #5F616C | #B4B6C2 |
| status.working | = primary | = primary |

The light `ok`, `attention`, `warning` and `idle` foregrounds are a few lightness points darker than the
plan's first values (same hue), and dark `idle` is lighter. The plan values stayed below 4.5:1 on their
containers, on `surfaceContainerHigh` or on `secondaryContainer` (the selected-row tint).

- `outlineVariant` is for dividers and the usage-bar track only (see Exceptions).
- **Engine identity** (overhaul phase 6, Direction A, replaces Codex #10A37F, Claude #D97757, Grok #6B7280,
  Kimi #3B82F6, which were a third unrelated set and used a colour the console had rejected). One set aligned to
  the console's personas where they pass, with the two that collided with a status hue fixed:

  | | Light | Dark |
  |---|---|---|
  | Codex | #0A7BB8 | #1C84C0 |
  | Claude | #933DC2 | #A35AE2 |
  | Grok | #097673 | #43897C |
  | Kimi | #938215 | #997919 |

  Every value is at least 3:1 on every surface step and at least ΔE2000 15 from every status foreground
  (ok, attention, warning, error, idle), the muted ink, the primary and the other engines, in its own theme
  (`ContrastTest`). Used as a 16 % avatar tint behind the engine logo and as the quota header accent, always
  together with the logo.
  Small inline logos (16 dp, host rows and chips) stay monochrome in `onSurfaceVariant`: at that size the
  shape names the engine and a tint would read as a status colour.
- Outlined buttons (answer chips, secondary actions) draw their edge in `outline` via
  `outlinedButtonBorder()`, never the Material default `outlineVariant`: it must keep 3:1 against every
  surface step and the selected-row tint (`ContrastTest`, WCAG 1.4.11).

### Status tones (`StatusTone`)

The only source of state colour in screens; literal colours are not allowed.

| Tone | Glyph | Colour | Used for |
|---|---|---|---|
| `Ok` | check circle | status.ok | Ready, OK, Active |
| `Attention` | info | status.attention | Needs you: questions, approvals, sign-ins |
| `Warning` | warning | status.warning | Busy, near quota, pace too hot |
| `Error` | error | error | failures, not sent, offline host |
| `Idle` | bedtime | status.idle | Sleeping, paused |
| `Working` | clock / pulsing ring | primary on primaryContainer | Working |
| `Info` | — | primary on **secondaryContainer** | quiet facts (quieter than errors in dark) |
| `Neutral` | — | onSurfaceVariant on surfaceContainerHigh | everything else |

Presence marks on avatars: Working = pulsing primary ring (alpha 0.6–1.0, 2 s; static with animations
off), Ready = green dot, Busy = amber outline, Sleeping = hollow idle dot, Offline/Ended = dimmed avatar.

## Type (`Type.kt`)

Inter (variable, bundled, OFL); `tnum` for numbers (`.tabular`); system monospace for code.

| Style | Size | Weight |
|---|---|---|
| titleLarge (app bar) | 22/28 sp | semibold |
| titleMedium (row title) | 16/22 | semibold |
| titleSmall | 14/20 | semibold |
| bodyLarge (chat) | 16/24 | regular |
| bodyMedium (row second line) | 14/20 | regular |
| bodySmall (banner, captions) | 13/18 | regular |
| labelLarge | 14/20 | medium |
| labelMedium (chips, delivery word) | 12/16 | medium |
| labelSmall | 12/16 | medium |

The floor is 12 sp; there is no 11 sp anywhere. **Section headers** use labelMedium with +0.5 tracking,
sentence case, never all-caps (`SectionHeader`, `Typography.sectionHeader`).

## Shape and spacing (`Shape.kt`, `Tokens.kt`)

- Spacing on a 4 dp grid: `Space.s1..s8` = 4, 8, 12, 16, 20, 24, 32, 40. `Space.half` = 2 dp, only for the
  gap between a row's text lines and between list rows.
- Gutters: 16 dp on phones, 24 dp from 600 dp (`Layout.gutter`).
- Shapes: chips 8, cards and row containers 12, bubbles 18, sheets and FAB 28, pills for search and
  composer fields.
- Avatars: 40 dp in rows (`Size.AvatarRow`), 32 dp in the app bar (`Size.AvatarBar`).
- `Size.TouchMin = 48.dp` is a token, never a literal.
- Row min height 64 dp (`heightIn(min)`, never fixed).
- Max content widths: forms and sheets 640, chat timeline 760, lists 960 in a single pane, quotas grid
  1280. A screen with a centred column passes the same width to `AppScaffold(contentMaxWidth)`, so its
  back arrow and title line up with the column.

## Components (`ui/components/`)

- `AppScaffold`: each pane's own top bar, the link banner under it, and the Settings avatar as the last
  action on top-level screens. Detail screens have a back arrow and no avatar.
- `LinkBanner`: a thin tonal strip with glyph, sentence and Retry where it helps; announced politely.
  At large text, Retry goes under the sentence.
- `InboxRow`: the one row of the Inbox, Search and Hosts lists (anatomy below). The selected row in a
  two-pane window is tinted `secondaryContainer` and announced as selected.
- `PresenceAvatar`, `RoomAvatar`, `InitialsAvatar`, `EngineLogo`.
- `StatusChip` (filled, glyph + word), `StatusWord` (unboxed), `HostChip`.
- `DeliveryLabel`: delivery glyph + word (§ delivery vocabulary in `android-companion.md`). A visible word
  is the node's description; a glyph alone carries the word as its state description.
- `UsageBar`: 8 dp bar on the `outlineVariant` track; warning at 80 %, danger at 95 %; "no reading" is an
  outlined empty track, never 0 %.
- `SectionHeader`, `Skeleton` rows, the empty/error states in `States.kt`, `Dialogs`. `ConfirmDialog`
  shows a spinner and its busy word ("Wird gestoppt…") in the confirm button while the action runs.
- Status lines read "Word · fact" with the Inbox separator (" · "), e.g. a host row's
  "Offline · Zuletzt gesehen vor 2 Std.".
- **Status and engine glyphs scale with text** (FR-33): a status glyph or engine logo beside a word is sized
  `glyphSize(base)`, the base times the font scale up to 1.5, so at 2.0 it stays at least 0.75 of the cap height
  of the word and sits centred on the word's first line (`StatusChip`, `StatusWord`, host status lines, engine
  logos beside text). Logos inside a fixed 40 dp avatar do not scale.
- A badge is never colour alone: the Settings avatar's badge carries "!" and the button names the reason.
- `AppIcons`: every icon (Material Symbols Rounded). Screens never import `Icons.*`.

## Row anatomy

```
[avatar 40dp + presence mark]  Title (2 lines max)   time  (unread)
                               second line: question · working · "You: …" + delivery · last message
```

- Direct chat rows use the agent’s initial with a presence mark. An unnamed agent uses its engine icon.
  The host is shown in chat details. Room rows use a group glyph, member counts and the last event.
- At font scale ≥ 1.3 (`Layout.largeText`) the avatar is top-aligned, the title may take three lines, the
  time moves to its own line and side-by-side layouts stack.
- Text on fixed-size chrome (navigation labels and badges, the room avatar badge) grows only up to 1.3×
  (`cappedSp`) and stays on one line. The same words are in the content description.
- **Chat header** (FR-32): the title wraps to two lines in the app bar, which grows to hold it and the status
  line. At font scale ≥ 1.3 the bar keeps only the avatar and back arrow, and the whole title (up to four
  lines) and the status sit in a strip under it; the host is in the agent info sheet, not a chip. The composer
  keeps the mic beside Send while text exists, so dictation appends to it.

## Navigation and window classes

| Class | Navigation | Layout |
|---|---|---|
| Compact (< 600 dp) | bottom bar | single pane; detail screens cover the bar |
| Medium (600–839 dp) | rail | single pane, content max-width centred |
| Expanded (≥ 840 dp) | rail | Chat list (a third of the width, 340–420 dp) + conversation; Hosts list + detail; Quotas 2-column grid |

- Destinations in order: **Chats · Quotas · Hosts**, each only with its capability; none when only one
  is left. Each pane has its own top bar.
- **Badges:** Chats shows the outstanding count of the Needs you section (attention tone). Quotas = a dot: a larger error badge
  with "!" for a sign-in, a failed login or an engine without a usable account; a small amber dot for
  near quota or a hot pace. Hosts = count of hosts in Needs attention, by the console's rule: only calls to action, which are a waiting access request and a host that was never contacted (run the install command). Offline, an open access window, credentials and versions are not counted; Offline stays a status of its own. (Parity target: the code still counts offline or problem hosts through `hostsWithProblems` until it is aligned.) Waiting approvals count towards Needs you.
- The Settings avatar ends every top-level app bar; Search sits in the Chats app bar. Agents provides the extended Start agent button.

## Motion (`Motion.kt`)

- Fade-through between tabs (200 ms). Shared axis X (250 ms, emphasised decelerate) from list to detail on
  phones; a cross-fade (180 ms) inside the two-pane detail.
- Delivery glyphs cross-fade. The Working ring pulses (2 s). Quota bars animate (450 ms).
- Everything honours the animator duration scale; with animations off, the static state shows.
- Haptics: Confirm on Allow and Send, Reject on Deny and Stop.

## Icons (`AppIcons`)

Chats = Forum, Quotas = Speed, Hosts = Dns, Settings = the user's avatar, Room = Groups, Search = Search.
Delivery: Schedule (clock), CloudOff, ErrorOutline, Check, Send (arrow), DoneAll (double check), Reply,
Undo, Close. Conversation: AttachFile, PhotoLibrary, PhotoCamera, InsertDriveFile, StopCircle, Warning
(filled, inline), KeyboardArrowDown/Up (inline disclosure). Engine logos are `res/drawable/ic_engine_*.xml`
(Codex, Claude, Grok, Kimi). Notification small icons: one per channel.

## Light and dark

System by default, overridable in Settings › Appearance. Both themes use the same roles; screens never
branch on the theme except through tokens.

## Review

UI changes are checked against this file with emulator screenshots (`harness/Screenshots.kt`,
`compose.screenshot(...)`) on the `lm-tablet` AVD as a tablet and as a 411×891 dp phone, light and dark,
font scale 1.0 and 2.0, and run through the fleet slop review before release.
`mobile/android/tools/screens/capture-all.sh` captures every screen and state for the named configurations
(`phone`, `phone-dark`, `phone-font2`, `phone-dark-font2`, `tablet`, `tablet-dark`, `tablet-font2`,
`tablet-dark-font2`, plus `phone-font13`/`tablet-font13`) in one command per emulator; `sheets.py` turns the
frames into labelled contact sheets for the review. `compose.screenshot` waits until no node moves (the
keyboard slides in after Compose reports idle), and tests that change the window put the capture's
window back instead of resetting it.

## Exceptions

| Rule | Exact surface | User need / alternative | Verification | Decision | Review or removal condition |
| --- | --- | --- | --- | --- | --- |
| Principle 3 (no raw IDs) | Inbox, Search and conversation titles of an agent with neither launch name, task nor session name: "Session 3f1c2d4e" (first eight characters of the session id) | Several unnamed sessions on one host and folder must stay distinguishable in the list; a neutral word ("Unnamed session") would show identical rows. Alternative: the neutral word, which remains the fallback when no id is known. | `InboxUiTest.unnamedSessionsAreToldApartByTheirShortId`, screenshot `inbox-unnamed-sessions` | Android 1.0 AN1, 2026-11-30 (coordinator decision on the AN1 design review) | Remove when every agent carries a launch name or task title |
| `outlineVariant` is for dividers only | `UsageBar` track (Quotas account rows and detail sheet) | The track must be one step darker than the row so the bar keeps its scale; an empty reading is the outlined track, never 0 %. Alternative: a surface container step as track. | `QuotasUiTest` screenshots, light and dark | Android 1.0 AN3, 2026-11-30 (reported as an exception by AN3) | Remove if a container step serves as track on every row background |
