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
   console's AGT-1; a sleeping agent is Ready), each ordered by recent conversation activity. Requests that need the user (questions,
   access requests, failed sends, sign-ins) are the first section, not a tab. Rooms have their own tab. Each
   tab keeps its position when the user returns.

   *Amendment, overhaul phase 6 (Direction A, GOV-1): this replaces "Rooms and pending requests have their own
   tabs". The Pending tab is gone; what was in it is the Needs you section, so a user sees what needs them
   above the fold on the screen they open on. When nothing waits, "Nothing needs you" closes the first section's
   title on the same baseline (on its own row above it at large text), so the phone keeps its nine rows. An access request is answered on its row with the console's verb:
   "Allow for 8 hours" (the approval sheet's default, the same as the console's: `access.allow.default_minutes` in
   `docs/contracts/status-terms.json`), "Deny access" and "Other
   duration…", which opens the sheet.*
2. **Live contacts.** List live and sleeping agents (both under Ready, unless one is working). Earlier conversations remain reachable through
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
| Working · Ready · Recent | Arbeitet · Bereit · Zuletzt | the other sections of Chats: agents mid-turn; agents that can take a message now (also busy ones, whose word says so, and sleeping ones, which wake on the next message: the console files them under Ready too, slop review D-R4); Recent holds only offline or ended conversations, which the listing rule does not admit today |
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
- **Engine identity** (overhaul phase 6, the hybrid direction): one persona set shared byte for byte with the
  console (`--persona-*`) and the terminal (`hexPersona*`), checked against `docs/contracts/status-terms.json`:

  | Engine | Light | Dark |
  |---|---|---|
  | Codex (teal) | #007C8F | #3FC4DE |
  | Claude (violet) | #6F2E9E | #9D74FB |
  | Grok (olive) | #78775E | #9B9931 |
  | Kimi (magenta) | #9D155E | #CD79C2 |

  `ContrastTest` requires, in each theme: at least 3:1 on every surface step and on `secondaryContainer`, also as
  the logo on its own tint; CIEDE2000 ≥ 15 from every status foreground (ok, attention, warning, error, idle), the
  muted ink, the outline, body text, the primary and the other engines; and, simulated for protan, deutan and
  tritan vision (Machado 2009, severity 1.0, in linear RGB), ΔE ≥ 8 from attention, warning and error and ≥ 6
  from ok, primary, the muted inks (idle, onSurfaceVariant, outline) and the other engines. Grok was re-picked for that floor: the earlier olive `#C0CA48` was under ΔE 1 from the amber
  warning for protan vision. The light Grok was re-picked again (`#78775E`) for the
  success floor. Grok's margins are recorded in the test (light 3.12:1, ΔE 19.1 from warning, CVD 15.1;
  dark 3.28:1, 18.9, 12.5). The thinnest new margin is the dark Claude logo on its own tint, 3.02:1.
  Used as a 12 % avatar tint behind the engine logo (`Palette.ENGINE_TINT_ALPHA`; at 16 % the light Grok logo
  fell to 2.96:1 on its own tint over `secondaryContainer`) and as the quota header accent, always together
  with the logo. A persona colour means engine identity only, never a state.
  Small inline logos (16 dp, host rows and chips) stay monochrome in `onSurfaceVariant`: at that size the
  shape names the engine and a tint would read as a status colour.
- Outlined buttons (answer chips, secondary actions) draw their edge in `outline` via
  `outlinedButtonBorder()`, never the Material default `outlineVariant`: it must keep 3:1 against every
  surface step and the selected-row tint (`ContrastTest`, WCAG 1.4.11).

### Status tones (`StatusTone`)

The only source of state colour in screens; literal colours are not allowed.

| Tone | Glyph | Colour | Used for |
|---|---|---|---|
| `Ok` | check circle | status.ok | A finished, proven good result (Unlimited, a healthy pool, Allowed); never a normal state such as Ready |
| `Attention` | "!" (`AppIcons.Attention`) | status.attention | Needs you: questions, approvals, sign-ins; the same "!" as the console and the terminal |
| `Warning` | warning | status.warning | Something the operator may have to act on and that does not fix itself (partial engines, a closed window, a rate limit); never Busy, an open access window or near quota |
| `Error` | error | error | failures, not sent, a sign-in or no usable account (Quotas) |
| `Idle` | bedtime | status.idle | Sleeping, paused |
| `Working` | clock / pulsing ring | primary on primaryContainer | Working |
| `Info` | — | primary on **secondaryContainer** | quiet facts (quieter than errors in dark) |
| `Neutral` | — | onSurfaceVariant on surfaceContainerHigh | everything else, including the normal state (Ready, Nothing needs you, "Sign-in OK") and what resolves by itself: Busy, an offline host, an open access window, a Tight pace, near quota, an account at its limit, a Reconnecting banner, Setting up and Installing. Too hot is the one pace that takes the warning tone (D-17). Host avatars use this one neutral tone |

**Operator rule C1:** a warning colour, a count or a highlight exists only when the operator must act. What
repairs or resolves itself (offline, an open access window, a Tight pace, near quota, an account at its limit, reconnecting) is a plain
status word: neutral tone, no chip, no banner, no badge. The "i" glyph (`AppIcons.Info`) is for plain notices
only, never for Needs you.

Presence marks on avatars: Working = pulsing primary ring (alpha 0.6–1.0, 2 s; static with animations
off), Ready = green dot, Busy = muted outline, Sleeping = hollow idle dot, Offline/Ended = dimmed avatar.
`docs/contracts/agent-states.json` now gives Busy and the "Open question" marker the muted tone
(operator rule C1: held messages go out when the turn ends), and the web console follows it; the app
now shows Busy in the neutral tone too. "Not sent" is a delivery word, not a Needs
you kind, in the contract (`needs_kind.not_sent` was removed; the app never read it).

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
- `PresenceAvatar`, `RoomAvatar`, `EngineLogo`. One avatar rule: an agent is always its engine logo on the
  persona tint (`PresenceAvatar`), in the list and in the chat header alike; there are no initials on hashed
  hues, which read as a state or an engine they are not.
- `StatusChip` (filled, glyph + word), `StatusWord` (unboxed), `HostChip`.
- `DeliveryLabel`: delivery glyph + word (§ delivery vocabulary in `android-companion.md`). A visible word
  is the node's description; a glyph alone carries the word as its state description.
- `UsageBar`: 8 dp bar on the `outlineVariant` track; "no reading" is an outlined empty track, never 0 %.
  Coloured by consequence, as the console's `quota_colour`: warning (server `warn`, else 80 %) and danger
  (`critical`, else 95 %) only while no account of the engine has room (server pool `near_quota`,
  `pool_near_quota` or `no_usable`); while another account has room a full bar stays the calm primary and the
  account says why in words ("At limit · back 16:40"). The detail sheet's bars take the engine colour as their calm
  fill and `surfaceContainerHighest` as track (see Exceptions).
- `UsageRing` (Quotas, 2026-12-20): ring gauges, drawn on a canvas and decorative (the text beside them is the
  semantic node: same sentence and `progressBarRangeInfo` as the bar). An account row shows the long window
  (week, period) as the outer ring around the short one (5 h), numeral = the fullest current reading, and one legend
  line per window; the even-pace tick on the outer ring sits at `used − pace_mark` and exists only with a `pace_mark`
  and a current long reading. An engine with several accounts and a pool reading shows a pool ring in its tinted
  header (`Palette.ENGINE_TINT_ALPHA`), and a row of engine dials (logo in the ring, pool percentage) sits under the
  summary strip from two engines on; a tap on a dial scrolls to the engine. The fill is the engine's colour: identity,
  never a status. Warning and danger come only from the consequence rule of the bar above (rule C1). "No reading" is a
  dashed empty ring, a stale reading a faded fill with its "last known" caption, a non-zero reading keeps a 1.5 % sliver.
  From font scale 1.3 the rings, the dials and the pool ring give way to the linear bars (the numeral no longer fits
  the hole); the sheet shows the same ring as a hero above its exact bars.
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

- Agent rows use the engine logo on its persona tint with a presence mark, the same avatar as the chat header.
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
- **Badges** (operator rule C1: only what the operator can act on):
  - Chats shows the count of the Needs you section (attention tone), counting only what this operator can act
    on (operator decision D-8): an agent waiting for an answer counts only with `agent_portal.manage`. Without it
    the agent still stands in Needs you, but the tab has no count.
  - Quotas shows an error badge with "!" for a sign-in, a failed sign-in or an engine without a usable account,
    and nothing else: near quota, a pace and an account at its limit do not raise it.
  - Hosts shows the count of hosts in Needs attention (attention tone), by the console's rule (`hostAttention`):
    only calls to action, which are a waiting access request this device may answer and a host not installed
    yet (added, never contacted: offline, no daemon, no last contact; its row says "Not installed yet · Run the
    install command on the machine"). The section and the badge use one function (`hostsNeedingYou`). Offline,
    an open access window and daemon problems are not counted; Offline stays a plain status word.
  - The Hosts list leads with the verdict, in the console's words and fact order (`hostsVerdict`): "2 hosts need
    attention" with the attention `!` glyph in the attention tone, or "Nothing needs attention" in muted ink, then
    the muted facts "3 offline · 5 of 9 online". Offline means seen before and gone now (D-24, the console's
    Offline filter): a host not installed yet waits under Needs attention and counts as neither offline nor
    online, so the facts never call it offline while its row says "Not installed yet". The per-status counts ("ready · busy · without remote start") are
    gone (slop review A-2).
  - **Open access** (slop review A-3, D-R3) is no counted section, card or chip. The host row says it in muted
    words ("Open access · until 2:53 PM"); End and Extend +1 h live in the host detail (Access). The fleet window
    belongs to no host: it is one muted line under the verdict ("Open access for all hosts · until …") with
    "End access for all hosts" (confirmed).
  - An access request is the contract's "Access request" chip with the `!` glyph in the attention tone (not a shield,
    not "Access requested").
  - Waiting approvals count towards Needs you as well.
  - Quotas (slop review A-1, A-5, A-6): an account whose sign-in is fine says "Sign-in OK" as plain muted text, with
    no mark and no colour; an engine whose pool is fine shows no chip (a green OK per engine under "Nothing needs
    you" claimed success nobody asked for). The account in use is marked by its "In use · N sessions" chip alone (status-terms `account_now.in_use`, 2026-12-15): no tint and no
    leading rail. The approval sheet says "Waits 10 more minutes" (whole minutes, rounded up) and never prints seconds.
- The Settings avatar ends every top-level app bar; Search sits in the Chats app bar. Agents provides the extended Start agent button.

## Motion (`Motion.kt`)

- Fade-through between tabs (200 ms). Shared axis X (250 ms, emphasised decelerate) from list to detail on
  phones; a cross-fade (180 ms) inside the two-pane detail.
- Delivery glyphs cross-fade. The Working ring pulses (2 s). Quota bars and rings animate (450 ms; a ring sweeps from 0 when it first appears, the inner ring 90 ms later).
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

Every frame is also a touch-target measurement (must-fix 9): `compose.screenshot` checks each control with a
click action that is wholly on screen. Compose widens every hit area under 48 dp to 48 dp, so the measure is
crowding: the control's 48 × 48 dp target, centred on its laid-out bounds, must not reach into another control
that is not its ancestor or descendant (WCAG 2.5.8 spacing). The list of offenders goes beside the frame as
`<frame>.targets.txt` ("n below 48.0 dp of m controls") and fails the test when it is not empty. `TOUCH_TARGETS=report` only writes the lists. The review sets also carry dark frames
of Chats, a conversation, an access request, Quotas and pairing.

## Exceptions

| Rule | Exact surface | User need / alternative | Verification | Decision | Review or removal condition |
| --- | --- | --- | --- | --- | --- |
| Principle 3 (no raw IDs) | Inbox, Search and conversation titles of an agent with neither launch name, task nor session name: "Session 3f1c2d4e" (first eight characters of the session id) | Several unnamed sessions on one host and folder must stay distinguishable in the list; a neutral word ("Unnamed session") would show identical rows. Alternative: the neutral word, which remains the fallback when no id is known. | `InboxUiTest.unnamedSessionsAreToldApartByTheirShortId`, screenshot `inbox-unnamed-sessions` | Android 1.0 AN1, 2026-11-30 (coordinator decision on the AN1 design review) | Remove when every agent carries a launch name or task title |
| `outlineVariant` is for dividers only | `UsageBar` track (Quotas account rows and detail sheet) | The track must be one step darker than the row so the bar keeps its scale; an empty reading is the outlined track, never 0 %. Alternative: a surface container step as track. | `QuotasUiTest` screenshots, light and dark | Android 1.0 AN3, 2026-11-30 (reported as an exception by AN3) | Remove if a container step serves as track on every row background |
| `surfaceContainerHighest` as a ring track | `UsageRing` and the sheet's engine-coloured `UsageBar` | The engine colour must reach 3:1 against its track (non-text contrast): on `outlineVariant` the light Grok and the dark Claude persona stay under 3:1, on `surfaceContainerHighest` every persona passes in both themes. Alternative: none that keeps the engine colour. | `ContrastTest.everyEngineColourIsAGraphicOnTheRingTrackAndOnTheRingNumeralTint`; screenshots of Quotas light and dark | Android Quotas ring gauges, 2026-12-20 | Remove if the personas change so that `outlineVariant` passes |
