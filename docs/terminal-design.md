# Terminal design

The binding design standard for what `cdx`, `clx`, `cgx`, `ckx` and `cxx` print: the launch card, `status`, `doctor`, notices, prompts, `cxx update` and `cxx agent list`, and for the host installer (`curl …/install/<token> | sh`), the first terminal surface an operator sees. Browser surfaces follow `DESIGN.md`, the phone app follows `docs/android-design.md`; this file is the terminal's counterpart and shares their words, status colours and persona colours. A change to terminal output that departs from a rule here writes the amendment into this file in the same commit.

Code: `wrappers/cxx/internal/terminalui` (one renderer for all four engines); the installer is POSIX shell, `api/src/services/wrapper-installer/installer-ui.sh` (section 11). Tests that hold these rules are named per rule.

## 1. Order of facts

Every card tells its facts in one order, the console Overview's order:

1. **Verdict.** The title line carries the verdict word on the right. When something waits for the operator, the next line is the first item of Needs you; otherwise it is one verdict sentence. Both sit in the first three lines of the card (TD-1; `TestGoldenBootCardVerdictFirst`, enforced).
2. **Needs you.** The numbered list of next steps, most blocking first: `Needs you  1. × Sign in again: run clx login`, then `2.`, `3.` hanging under it. The section's name leads its first line instead of a rule, so step 1 stays on line 3. Absent when nothing waits.
3. **Quota.** Rows coloured by consequence (the whole fill is the primary blue; pace is the `┃` tick, never a second fill colour, and only an at-limit bar that blocks the launch is the failure colour), then the account pool, the pace line and quota notes.
4. **Activity.** The session counters, spelled out.
5. **System.** One line while every check passes; the versions and every check once one does not.

`Ready` carries the tick and the success colour only as the verdict word on the title line (D-R1). The sentence under it (`Managed state is current…`) and `N checks passed` are plain text in the text ink, with no tick.

The host and model context is one dim line under the verdict. The card never repeats a fact: a launch problem is a Needs you item, not also a footer line.

### The operator rule (TD-10)

A warning, a count or a highlighted item exists only when the operator has to do something. What repairs itself on the next run or expires on its own is plain information in the muted ink, with its words:

| Information, never a warning | Shown as |
| --- | --- |
| A config, skills or agents sync that failed and retries | the check's dot `· config retries`; `config=retries` in compact output |
| A wrapper or CLI update | `codex 0.144.1 → 0.145.0` in the muted ink; the notice is `· cdx sync  Codex updated a → b`, a muted `·`, never a green tick |
| Another session is active and managed sync paused | `· cdx session  another session is active; managed sync paused`, muted, not a bold `!` |
| Credentials removed on a host that needs approval | `· cdx auth  credentials removed: this host needs approval` (trust vocabulary; the word "insecure" never appears in user-facing text, `--minimal` keys stay) |
| A doctor check the operator cannot act on (for example a config that syncs on the next run, a CLI behind the fleet target, a sync that is outdated) | `· Config  …` in the muted ink, `INFO` in the portable report, not `!`, and not counted. A `!` row has its own Guidance step (`DoctorRow.Hint`); the report's general Guidance list does not make a row a warning. The card counts, the verdict (`launcherdoctor.Verdict`) and the exit status read rows the same way (`terminalui.DoctorTone`, `TestDoctorWarnsOnlyWithItsOwnStep`) |
| Pace, a hot window, a full window while another account has room, a forecast | the quota row and its words (`at limit · reset 2h 18m`); a `notice |` record. The card does not repeat a hot window as a note under the rows: its sentence (`5-hour quota high (86% used; …)`, `ScreenInput.QuotaHot`) goes to compact and headless output only (`TestHotQuotaSentenceIsLeftToTheRow`). A forecast (`~104% at reset`) is muted at every value (`TestQuotaCompareForecastIsQuiet`) |
| An open access window | `needs approval` in the context line |
| A credential the server has not checked yet, or re-checks | the `auth` dot in the muted ink |
| The `auth` check while an access request is the listed Needs-you step | `· auth waits for access`, muted: the request in Needs you is the one remedy; compact output keeps `auth=warn` (`TestAuthDotPointsAtTheAccessRequest`) |

None of these enters Needs you or raises the verdict. The verdict and `status=` are computed from the Needs-you list alone (`terminalui.Verdict`, `needs.go`), never from a caller's warning tone; a command's exit status follows the same verdict. A failing result that blocks the launch still blocks.

**One fault, one remedy.** A blocking result that names its command (``API unreachable; run `cdx doctor`.``) is the one step for every failing check it explains: the card does not add `doctor` for the auth dot and `sync` for the config dot beside it. Every generic remedy of a check is `doctor`; no failure gets two commands (`TestOneFaultOneRemedy`).

What stays in Needs you: an access request waiting for an answer or denied, a sign-in that failed or is missing, native settings the wrapper could not read, a wrapper config that cannot be used, an orchestrator that is not reachable, a pool with no account left, a host daemon or communicator problem, and permissions bypassed for this run (an explicit, safety-relevant choice).

### Credential check

`versions.runner_state` carries the fleet's verdict on the engine's canonical credential (the console's **Credential check**), and `null` on a fresh install. The host user cannot fix the fleet's credential, so the card shows no `runner` dot and no warning for it, whatever the value; `null` is never a warning (`TestBuildShowsNoRunnerDotForAnyCredentialVerdict`). This host's own credential is the `auth` dot, which follows the server's live check of the credential the host launches with. The fleet verdict belongs to the console.

```
╭────────────────────────────────────────────────────────────────────────────╮
│ CLX  /  CLAUDE                                                   × Blocked │
│ Needs you  1. × Sign in again: run clx login                               │
│            2. × Use another account or wait for the reset: run clx         │
│                 accounts                                                   │
│                                                                            │
│ ws01.example.net · trusted host · gpt-6-astra/high · 1.3K calls            │
│                                                                            │
│ Quota ──────────────────────────────────────────────────────────────────── │
│ 5-hour      100%  ████████████████┃██████████████  at limit · reset 2h 18m │
│ ...                                                                        │
```

## 2. Vocabulary

One word set across the console, the phone app and the terminal. The terminal uses sentence case everywhere; shouting labels (`READY`, `SYSTEM`) are gone.

| Concept | Terminal word | Notes |
| --- | --- | --- |
| Session verdict | `Ready` · `Needs attention` · `Blocked` | Same tone tokens as the console. `Sync paused` (dim) replaces the verdict while a concurrent launch holds the content lock. |
| Anything waiting on the operator | `Needs you` | Section label of the card; `needs_you |` record in compact output. |
| Access request | `Access request` | "ws01 is asking for access; answer at <console page> or on your phone". Never "enable this host window". |
| Host trust | `trusted host` · `needs approval` | Never "secure" or "insecure" in text. The machine field `security=insecure` of `--minimal` stays. |
| Sign in | `Sign in again: run <prefix> login`, `Sign-in failed: run <prefix> doctor` | "Sign in" is the verb, "sign-in" the state. The command is `<prefix> login`. |
| Quota windows | `5-hour`, `Weekly`, `Monthly` as row labels; `5-hour`, `weekly` in a row's detail line | The contract's `quota_window` words, never "5h window". Compact output and the account rows keep the keys `5h`, `7d`, `weekly`: they are a script interface and are not renamed. |
| Fleet credential | `Credential check` | A console fact; the card shows none (section 1). |
| Pace | the server's words: On course · Tight · Too hot · Room to spare | |
| Agent state | the words of `docs/contracts/agent-states.json` | See section 7. |
| Activity counters | `running here`, `hosts in the last 30 min`, `syncs today (UTC)`, `syncs this month (UTC)` | The compact form keeps the keys `local procs`, `hosts 30m`, `syncs UTC day`, `syncs UTC month`. |
| Checks | `Passed` · `Warning` · `Failed` | The portable doctor report's status column: `OK`, `WARN`, `FAIL`, and `INFO` for information. |
| Update verdict | `Up to date` · `Updated` · `Needs attention` · `Failed` · `Skipped`; `Updating` while it runs | The update card's title line (section 10). `Updated` is a change of state, not a success: primary blue with `↑`. `Needs attention` and `Failed` follow the exit status. |
| Setup verdict | `Ready` · `Needs attention` · `Incomplete`; `Installing` while it runs | The installer card's title line (section 11). `Incomplete` only with a non-zero exit. Pipes keep `READY \| …` and `INCOMPLETE \| …`: they are a script interface and are not renamed. |

Section labels: `Needs you`, `Quota`, `Activity`, `System` (and a doctor's `Checks`, `Guidance`, the update card's `Components`, `Guidance`, the installer card's `Steps`, `Guidance`, `Next`). The doctor card is drawn like the launch card: `CDX  /  DOCTOR` with the verdict word at the right of the title line, sentence-case check names in the muted ink, a muted facts line (counts and the check time with its zone, `checked 2026-09-07 12:00 UTC`), and Guidance steps without backticks around commands. A `Needs you` item reads `<what>: run <command>` or just `<what>`; the command is never wrapped in backticks on the card.

## 3. Glyphs

One set, no emoji (TD-2):

| Meaning | UTF-8 | ASCII |
| --- | --- | --- |
| passed, ready | `✓` | `OK` |
| warning, needs attention | `!` | `!` |
| failed, blocked | `×` | `X` |
| unknown, quiet | `·` | `-` |
| updated this run | `↑` | `^` |

Colour is never the only signal: every tone carries its glyph and its word. Frame and bar glyphs (`╭╮╰╯│─`, `█▏▎▍▌▋▊▉░┃▸▌`) are graphics and fall back to `+ - |` and `#` on ASCII terminals. Without colour (`NO_COLOR`) a bar's fill is the full block `█` against the `─` track, so fill and track differ by shape, not by a hairline; with colour the thin `━` fill is told apart by its colour (`TestBarFillIsABlockWithoutColour`; the launchpad's weekly bar follows the same rule).

## 4. Colour

### Tokens

Status colours are the console's dark-theme tokens and nothing else may express status:

| Token | Hex | On the card canvas |
| --- | --- | --- |
| success | `#2FC666` | 8.64:1 |
| warning | `#FABD42` | 11.43:1 |
| destructive | `#ED7878` | 6.95:1 |
| primary (info) | `#61A6FA` | 7.67:1 |
| muted ink | `#8B90A5` | 6.10:1 |
| text | `#E5E9F0` | 15.86:1 |
| canvas | `#0B0E14` | |

Quota is coloured by **consequence** (TD-3): room left is primary blue at every level, because a window near or at its limit resets by itself. Only a window at its limit while no account of the engine has room, which blocks the launch, is destructive. A full window says so in words (`at limit`), never in colour alone. Never success green, never a gradient.

### Truecolor skin

On a truecolor Unicode TTY (inside tmux only with its RGB/`Tc` feature) the launch and status card uses the token hex values above directly (`nebula.go`; the doctor card, the update card, help, footers and prompts keep the plain frame): a neutral frame whose left rule and prefix carry the persona, section rules in the border colour, quota bars coloured by consequence with eighth-block precision, the `┃` pace tick and a faint `░` forecast ghost, and a warning or failure behind a coloured `▌` stripe that keeps its `!` or `×`. It changes colours and a few glyphs only: text, visible widths and line counts equal the plain card (`TestNebulaCardKeepsPlainGeometry`). 256 or 16 colours, `NO_COLOR`, ASCII, `dumb`, redirects and `--minimal` keep the plain card. There is no glow, gradient or motion: the card is written once, never animated in (operator decision 2026-12-14, `TestTruecolorCardIsDrawnOnce`). The update card is the one card that is repainted: it is a progress display, not an entrance, and it settles into a still card (section 10). The launchpad is not a card: it has its own truecolor skin, the animated nebula (§8). `CXX_REDUCED_MOTION=1` keeps the launchpad still, the nebula included.

One exception to "no decoration" (operator decision 2026-12-18): the host installer draws a wordmark, `cxx  /  S E T U P`, once above its card (section 11). It is the launchpad title's formula (`nebulaTitle`): `cxx` in bold text ink, a muted `/`, and the letters shaded across the installed engines' persona colours in fleet order, each mixed a quarter towards the text colour, so every letter reads at 4.5:1 or more on the canvas for all fifteen engine mixes. It appears only on a truecolor UTF-8 terminal with colour, is static (no glint, no motion) and is never repainted; the card below it follows every rule here. The server computes the colours (`installerWordmarkRgb`); the shell only paints them.

### The mark

The second exception (operator request 2026-12-28): a launch shows the Iris mark with its name above its card (`terminalui/irislogo.go`, `ScreenInput.Logo`). It is the console's mark (`DESIGN.md`, BRAND-1) in half blocks, seven rows high, one free row above and below; its colours are its own and say nothing about an engine or a state.

- It stands on the terminal's own background. Pupil, lid and name take the terminal's foreground, so it reads on a light theme too.
- It is drawn once, only when mark and card fit the window's height together; the card below it does not change by a byte. A blocked launch, `status`, `sync`, `doctor`, `--minimal`, pipes and windows of unknown height show no mark (`TestIrisLogoOnlyAboveALaunchThatFits`).
- 16 and 256 colours use the palette's own red, yellow, green, blue and magenta. Without colour or without Unicode it is drawn in plain ASCII (`TestIrisLogoFallsBackToASCII`, `TestGoldenIrisLogo`).

### Personas

The engine persona is the one identity colour of an engine, the same on the console and the phone app. On the terminal it appears in two places only: the left rule of every card and the prefix (`CLX`) (TD-4). One amendment (2026-12-17): a card that is a table of engines names them in their persona colour, so four engines are told apart at a glance. Today that is the update card's component list (section 10) and the installer card's engine rows (section 11); the colour is on the name and nowhere else in the row.

The values are the dark column of `docs/contracts/status-terms.json` (`personas`), exactly; the terminal draws on its own dark canvas only, so it never uses the light column.

| Persona | Terminal (dark) | Canvas / surface / active surface | ΔE2000 to success / warning / destructive / primary / muted |
| --- | --- | --- | --- |
| Codex teal | `#3FC4DE` | 9.35 / 8.60 / 6.86 | 35.4 / 46.2 / 62.4 / 19.4 / 25.7 |
| Claude violet | `#9D74FB` | 5.82 / 5.35 / 4.27 | 54.6 / 63.9 / 34.2 / 22.3 / 18.4 |
| Grok olive | `#9B9931` | 6.43 / 5.92 / 4.72 | 23.7 / 20.9 / 44.5 / 59.3 / 38.4 |
| Kimi magenta | `#CD79C2` | 6.54 / 6.02 / 4.80 | 76.4 / 56.1 / 22.7 / 34.5 / 20.6 |

Between personas the closest pair is Claude and Kimi at ΔE 16.1; all other pairs are 34 or more. `persona_palette_test.go` holds the constraint set the console and the phone app share:

- every persona equals the contract's dark value (`TestPersonaPaletteEqualsTheContract` compares with the file whenever it is in the tree);
- at least 4.5:1 on the canvas and 3:1 on every surface it is drawn on;
- ΔE2000 15 or more from success, warning, destructive, primary, the muted ink, the text colour and every other persona;
- under a colour-vision simulation (Machado, Oliveira and Fernandes 2009, severity 1.0, protan, deutan and tritan, linear RGB, clamped) ΔE2000 8 or more from warning and destructive, and 6 or more from success, primary, the muted ink and the other personas. The thinnest margins are Claude to primary under deuteranopia (6.2; the earlier violet `#B486F3` measured 1.1 there), Kimi to the muted ink under deuteranopia (6.3), Codex to Kimi under deuteranopia (6.4), Codex to success under tritanopia (6.7) and Grok to destructive under deuteranopia (10.1).

The arithmetic is pinned by Sharma, Wu and Dalal's test pairs 1, 2, 7 and 11 and by the simulation anchor `#C4C84A` against `#FABD42` under protanopia, 0.82 (the old Grok olive, which collided with the warning amber).

The managed pink theme (`auto-pink`, `bright-pink`, `dark-pink`) is an admin opt-in that replaces Codex's teal; it is not a persona.

CVD against success, primary and muted is logged, not gated: a persona colour never carries a status and a status never relies on colour. The prefix is a word, the verdict has a glyph and a word.

16-colour terminals reach two personas (Codex cyan, Claude bright magenta) at 4.5:1 beside the status slots. Grok and Kimi use the text colour there: xterm's olive slot 33 is the yellow beside the warning slot 93, and no free slot reaches 4.5:1 on black (94 is 4.43, 35 is 4.48). Their prefix and the card's words carry the identity.

## 5. Light and dark contract

The wrapper never asks the terminal for its background (an OSC 11 query can block and can leave a late answer in the engine's input). Instead (TD-5):

- Every coloured line paints the dark canvas `#0B0E14` and the text colour behind itself and ends with a full reset, so the card reads the same on a white and on a black terminal. Only the dark-theme values above are ever drawn. `TestCardsAreReadableOnLightAndDarkTerminals` replays every surface on a white and on a black terminal and fails below 4.5:1.
- Notices pad every line to the launch card's width (two columns short of the terminal, at most 92), so notices printed one after another form one surface instead of a patchwork of dark runs on a light terminal. `TestRichNoticesShareOneCanvasWidth`. Their messages share one column too: the topic column is as wide as the longest named topic (`auth-upload`), and a command in a message or detail prints without backticks, rich or plain (`TestNoticeTopicsShareOneMessageColumn`).
- Arrow-key menus (the quota prompt) are drawn whole on the canvas like every coloured line: rail, header, options and hint take the canvas and the card ink, muted text the grey `#9AA3B5` (4.5:1 on the canvas), the rail the persona colour (3:1). The menu is one rectangle: the rail runs through the options, the row before the hint and the hint note, and no row sits on the terminal's own background. The hint is always drawn as a note (never the library's help line, which joins with a bullet the theme cannot paint), reads `↑ up · ↓ down · 1-4/enter choose · q cancel` with `·`, and names the cancel key. The recommended option is preselected (D-R2): the prompt exists to offer that choice, switching is reversible, and Enter takes it. Both engine rows keep their detail on one line where it fits (the bar shrinks first). Without colour a menu uses the terminal's own foreground and no background. `TestPromptIsDrawnOnTheCanvas`, `TestSelectMenuIsOneRectangleOnTheCanvas`.
- `NO_COLOR`, `TERM=dumb`, pipes and `--minimal` carry no escape sequence and no background. The meaning is identical: words and glyphs, never colour alone.

## 6. Compact output (`--minimal`, pipes, logs)

One record per physical line, never wrapped (TD-6; `scripts/check-terminal-ui.py`, `TestMinimalOrderPutsTheVerdictFirstAndKeepsRecordsWhole`). A record is `<key> | field=value | …` with a lowercase key of one or two words. `|` only ever separates fields: a `·` inside a value folds to `-` in ASCII output (`updated - synced`), and a record whose fields come from a `·`-joined card line splits them explicitly (`communicator | running | pid 1436`; `TestPlainInlineIsPortableASCII`, `TestLaunchInfoMinimalFields`). The order follows the card:

`<prefix> | status=…` (header) · `result | …` (the verdict sentence: the first Needs-you item, or the ready sentence) · `needs_you | …` (one record per item) · `quota |`, `account |`, `pace |` · `activity |` · `communicator |` · `health |` · `warning |`, `notice |`, `blocked |` · `path |`.

The portable doctor report (`--minimal`, pipes, `TERM=dumb`) follows the same order and sentence case: `CDX DOCTOR | 2026-09-07 12:00 UTC`, then the verdict row (`FAIL Result | 2 checks failed`), then `Checks` and `Guidance` with one `<STATUS> <Name> | <value>` row each. Scripts read its exit status, not its layout (`TestDoctorASCIIPutsTheVerdictFirstAndNamesTheZone`).

`status=` carries the stable machine values `ready`, `attention`, `blocked` and follows the Needs-you list (TD-10): a sync that retries, an update or a hot quota window reads `ready`. A near-quota note is a `notice |` record, a sync that retries reads `config=retries` in `health |`, and there is no `runner=` field. Keys and fields are not renamed with the display words.

## 7. Agent states

`cxx agent list` prints raw JSON when stdout is not a terminal or `--json` is given. At a terminal it prints a summary line and one row per agent, and maps the server's raw codes through the `agent_state` group of `docs/contracts/agent-states.json` (TD-7; `TestAgentStatesMatchTheSharedContract`):

Only a presence that means one contract state maps onto it. The listing carries the server's raw `presence` and, from the host inventory, `accepted_work`:

| Raw code | Word |
| --- | --- |
| presence `listening` | Ready |
| presence `listening` or `online`, `accepted_work` above 0 | Working |
| presence `resumable` | Ended |
| presence `offline` | Offline |
| presence `online` without work | the raw code `online` (Busy or Paused in the contract; the row cannot say which) |
| presence `disabled` | the raw code `disabled` (no contract word) |
| anything else | the raw code, or `unknown` when there is none (never a guess) |

The summary line counts the contract words first, then each raw code (`4 agents: 1 ready · 1 offline · 1 disabled · 1 online`; `TestRawStatesMapThroughTheContractWithoutGuessing`).

## 8. Launchpad

The launchpad (`cxx` without arguments) has two skins: the card renderer at every colour depth, and the nebula on a truecolor Unicode terminal with room (TD-11, TD-13, TD-14; `internal/launchpad/clean_test.go`, `nebula_test.go`):

- **The nebula** (operator request 2026-12-04, removed 2026-12-14, restored by operator decision 2026-12-16; `internal/launchpad/nebula.go`, `nebula_layout.go`, `motion.go`). It runs where Bubble Tea's colour profile is truecolor (inside tmux only with RGB/`Tc`), colour and Unicode are on and the terminal has at least 76×23 cells, and the model clouds fit (the *model clouds* bullet below). When the environment proves less, typically over SSH, which forwards `TERM` but not `COLORTERM` (operator request 2026-12-20), the launchpad asks the terminal itself before its first frame (`probe.go`): XTVERSION, and a name of an emulator that draws 24-bit colour (Konsole, VTE terminals such as GNOME Terminal and Ptyxis, WezTerm, iTerm2, kitty, Ghostty, foot, Contour, mintty) upgrades the profile; a terminal that answers under another name is asked XTGETTCAP `RGB` and `Tc`, and a valid answer to either counts. Each wave ends with DA1, so a terminal that ignores the queries costs one round trip; the DCS query goes only to a terminal that answered XTVERSION, so Terminal.app never sees it. Nothing is drawn while the answers are due, at most 600 ms, so the cards never flash before the nebula; a later answer still brings the nebula. Inside tmux or screen on the same host nothing is asked: the multiplexer's own word was read already. `COLORTERM=truecolor` (exported in the remote shell, or `SendEnv`/`AcceptEnv COLORTERM`) still skips the probe (`TestProbe*`). No boxes: each engine is a soft cloud of light in its persona colour joined by a filament to the Iris mark in the centre (14 by 5 cells; it has no ground of its own, the sky painter blends every pixel into the clouds' light and it covers no word: `TestIrisIsTheCentreOfTheCompass`), under a sparse star field and the letter-spaced title `cxx  /  L A U N C H P A D` in the present engines' colours. Opening an engine pans the camera in the arrow's direction; idle, the mist breathes, stars twinkle and pulses run along the filaments (12 fps, about 2-3 % of the cells per frame), and after 30 seconds without a key a shooting star may cross. With one engine its models take the centre as clouds, without a cross, a centre star or filaments (the *model clouds* bullet below); `tab` pans toward the cursor's model into the grid and `esc` pans back to the state it left. The launch picker wears it the same way. Every word keeps its own cell; stars and streaks never draw over or beside words (`TestNebulaSkyNeverCoversWords`). Every letter, digit, key and mark reads at 4.5:1 on the light right behind it: under a word that would not, the cloud dims toward the canvas for that cell only, words without a colour of their own take the text ink rather than the terminal's foreground, and a dead key uses the muted ink (`TestNebulaTextReadsOnItsOwnBackground`). `CXX_REDUCED_MOTION=1` keeps it a still image. Everything else (256 or 16 colours, `NO_COLOR`, ASCII, `dumb`, smaller terminals) gets the cards, and the cards never tick while idle (`TestCardsNeverRedrawWhileIdle`).
- The cards' title is sentence case, `cxx / launchpad`. The cards have no per-letter gradient, no letter-spaced capitals, no starfield, no glow and no idle animation; their only motion is the short reveal when a grid opens.
- The compass is a cross, so every card sits where its arrow points: ↑ top, ← and → beside the origin, ↓ bottom. Every list follows the same order (↑, ←, →, ↓), including the compact list and the navigation line, with or without colour. The cards above and below the origin have free width beside them and grow to hold their model line instead of cutting it (`·…`); the row under a card is the canvas, with no shadow strip. When every card would only say `★ fleet default`, none shows it, in every layout (the cross, the compact list and the minimal output): the star appears only where it tells cards apart (`TestFleetDefaultStarOnlyWhereItTellsCardsApart`). A terminal too short for the cross gets the compact list: the cross is measured from the cards' own heights, so at 80×24 four engines (each card with its ★ line) use the list, and three engines or an opened grid keep their cards. ↑ opens its grid above the centre with its stem down to the origin, ↓ below it, ← and → beside it; no grid opens in another engine's slot.
- **One engine: the model cross.** On a host with exactly one engine, that engine's models take the cross instead of one big model card (operator request 2026-12-15; `internal/launchpad/models.go`). The models and their tiers come from the signed `model_catalog` (`tier` on each entry, the fleet tier with the operator's placements; never a list in the wrapper). Placement by rank: ↑ the highest tier, → the second, ← the third, ↓ the lowest, so Claude reads Fable on top, Opus right, Sonnet left, Haiku at the bottom. With more than four models the cross takes one model per tier, highest tiers first (the newest of a tier, in catalog order), then fills free slots by rank; two or three models fill ↑, → and ← and leave the rest empty, and an empty slot's key does nothing. The model `enter` starts without moving (the launchpad's start cursor, normally the fleet default) is always on the cross: it stands for its own tier, and with five tiers it takes the lowest slot. A model the catalog marks unavailable or leaves unranked never takes a slot. **Claude Mythos takes Fable's place** (operator request 2026-12-20; `mythos.go`): the server lists Mythos in the signed catalog only while an enabled Claude account is CVP-verified (`docs/interface-clx.md` → *Mythos for CVP-verified accounts*), so a launchable Mythos means the fleet has access. The wrapper knows Mythos by the word `mythos` in a Claude id, as the server's `modelEntitlement` does, because a signed entry carries no family or entitlement. Within its tier a Mythos model then ranks ahead of the others, also when free slots fill, so the newest Mythos takes the slot the newest Fable took (↑) and Fable stays one `tab` away in the grid, still launchable. A Mythos the native CLI cannot run yet is unavailable and leaves ↑ to Fable; without Mythos in the catalog, and on every other engine, nothing changes. The start model still stands for its own tier: a start on Fable keeps Fable on ↑ and Mythos waits in the grid, because moving the start off the cross would leave the cards without the model `enter` launches; once Mythos is launched it is the start and holds ↑ (`TestModelCrossMythosTakesFablesPlace`, `TestModelCrossFableKeepsItsPlaceWithoutMythos`, `TestModelCrossStartModelKeepsTheMythosTier`, `TestModelCrossMythosRanksAheadWhenSlotsFill`). The arrows select, `+` and `-` set the selected model's effort (`=` counts as `+`; they stop at both ends and nothing replays), `enter`, `c` and `r` launch the selection through the same path as `--model`, `d` saves it as the fleet default, and `tab` opens the full model and effort grid on it (`esc` comes back). Each card says the model, `Tier N · effort` and, on the fleet-default model's card only, `★ fleet default`; the selected card carries `▸` (`>` in ASCII) and `↵`. Facts of the engine (its name, weekly usage, a fleet default that is still loading or has no card) are one line under the cross, never on the cards. Below that line, or below the rows of the compact list, stands the selected model's effort strip (`Effort  low  medium  [high]  xhigh`, `no effort setting` without one), with `★` on the fleet default's effort while that model is selected; it keeps its column while the selection moves, the list never drops it, and the navigation row names `- +` only when there is a choice (`TestModelCrossPlusAndMinusSetTheEffort`, `TestModelCrossEffortStripOnEveryLayout`). A catalog without tiers (an older server), fewer than two ranked models, a start model the cross cannot hold or a disabled engine keep the single model card. The cross is measured like the engine cross: at 80×24 four models use the compact list (`> ` marks the selection, its row says `enter`), three keep their cards (`TestModelCrossPlacesOneModelPerTier`, `TestModelCrossFallsBackToTheListWhereTheCrossDoesNotFit`, `TestModelCrossSaysEngineFactsOnce`).
- **One engine in the nebula: the model clouds** (operator request 2026-12-17; `internal/launchpad/clouds.go`, `cloud_scene.go`, `modelart.go`). The cards keep the cross above, with the start model selected. The nebula has no cross: no centre star node, no filaments, no key caps. The centre holds words, so the Iris mark stands above the title, on a window of at least 35 rows (`TestIrisStandsAboveTheTitleWithOneEngine`). No model is open at the start; you stand in the centre, which says what `enter` starts (the last launchpad choice, else the per-host override, the native settings, the catalog default): `●`, the exact model id, `effort · ↵ start` and, when that pair is the fleet default, `★ fleet default`. Up to four models take clouds by tier as on the cross (↑ → ← ↓; further models through `tab`), and a closed cloud shows only its model's name. An arrow toward a cloud lets it grow (eight frames at 30 fps, eased) and moves the cursor to its model; the name gives way to the settings: the name with the exact id and `↵`, `Tier N · effort` (with `★ fleet default` on the default model) and the effort as bars over its strip. Effort is the only setting the signed catalog carries per model, so it is the only one shown (`no effort setting` for a model without one). The opposite arrow shrinks the cloud and returns to the centre with the start pair as it was; an arrow to the side jumps to that cloud; an arrow toward an empty slot or toward the open cloud does nothing. `+`, `-`, `d`, `enter`, `c` and `r` act on the cursor: the start in the centre, the open cloud's model otherwise. `tab` opens the grid on the cursor's model and `esc` returns to the state it left, with the cloud of the model chosen there open; a start model the grid displaced from the clouds stays named in the centre, the opposite arrow brings it back and `tab` from the centre pans up. The navigation row names the way back (`↓ back`). The centre's words and an open cloud's are never on screen together: a closed name fades out over the first half of the growth, the open words in over the second, and two clouds are never past half at once. Reduced motion, the cards and the compact list jump, and the cards still never tick. The fleet default is said once per state: in words by the centre or the open cloud that holds it, as a bare `★` behind the name of its closed cloud with `★ fleet default` in the navigation row (only while the clouds' own stage is on screen, never during the pan into the grid), and on the facts row only when no cloud holds the model. A name never moves when its `★` comes and goes: the two cells behind it are reserved and counted in the room a name needs (`TestCloudsStartInTheCentre`, `TestCloudsHaveNoCross`, `TestCloudsNavigation`, `TestCloudsEmptySlots`, `TestCloudsBackRestoresTheStart`, `TestCloudsKeysActOnTheCursor`, `TestCloudsQuitKeys`, `TestCloudsTabAndEscRoundTrip`, `TestCloudsStartModelDisplacedByTheGrid`, `TestCloudsCardsKeepTheOldSelectionAndNeverTick`, `TestCloudsResizeKeepsTheState`, `TestCloudsGrowAndShrinkFrameByFrame`, `TestCloudsReducedMotionIsStill`, `TestCloudsSayTheFleetDefaultOnce`, `TestCloudsNameTheDefaultPairWhenTheEffortDiffers`, `TestCloudNamesNeverMove`, `TestCloudsLegendDoesNotFollowTheCameraIntoTheGrid`). A terminal that falls back to the cards while the grid has displaced the start model puts the cross around the selected model, so `enter` launches what a card shows (`TestCloudsResizeToCardsPutsTheLaunchedModelOnACard`).
  - **Names** are read from the id alone, with no list of families (`modelTitles`): the path up to the last `/` and a build date go, a first word every ranked model shares goes unless a model would be left without a word (`claude-` and `gpt-` go, `grok-` stays; an id that is shown as itself anyway does not take part), the words become capitals and the numbers one version. `claude-fable-5-2` is FABLE 5.2, `gpt-6.1-sol` SOL 6.1, `grok-4.7-build-fast` GROK BUILD FAST 4.7. An id that does not read as words and numbers, and two ids that read the same, show the id itself. A name is set in the widest style the room allows, chosen once from the terminal's width and the whole catalog so that it does not change while browsing: capitals with their letters apart and a gradient from the engine's colour toward white, the way the title is set; plain capitals; the id. Where even the id leaves no room beside the centre, the nebula keeps the cards for the cross. Every ink reads at 4.5:1 on the canvas in all four engine colours (`TestModelTitlesAreReadFromTheID`, `TestModelTitlesFallBackToTheID`, `TestModelTitleWidths`, `TestCloudNamesReadOnTheCanvas`, `TestCloudNameGradientRunsTowardWhite`, `TestCloudNameStyleFollowsTheRoom`).
  - **The Mythos storm** (operator request 2026-12-20; `mythos.go`). A Claude Mythos cloud is a thunderhead, not a soft light: a body with two billows on its back, each a void core darker than the sky inside a ragged crimson halo (`#7A1026`) with a hard, torn edge, seething a little deeper and quicker than the other clouds breathe. Its name keeps its text and so its width, set bold in blood red (`#FF1F3D`, 5.1:1 on the canvas, the deepest red that still reads) leaning a little toward bone; open, its effort bars run from blood red and its effort glows like embers, while the `★`, the key and the effort words keep the Claude colour. Now and then lightning strikes: at most one strike in a seven-second window, at a hashed moment, one window in four quiet; a strike is two pulses of about a tenth of a second and a quick fade, never more than two flashes in any second. It lights the core a pale electric violet (`#D8C4FF`), bleaches the name toward white and, while the cloud is closed, hangs a jagged bolt (`╱ ╲ │`, up to four rows) from the name into empty sky, never within a cell of a word. Every word keeps 4.5:1 on its own light through the flash (the cloud dims under a word as everywhere). The crimson is decoration, never a status: the destructive token stays the one failure colour, and the name says which model it is. Reduced motion keeps the storm dark and still, with no lightning; the cards, the compact list, 256 or 16 colours, `NO_COLOR`, ASCII and `dumb` show Mythos as an ordinary card, unchanged (`TestMythosNameIsTheNameInBloodRed`, `TestMythosCloudIsAStorm`, `TestMythosLightningIsRareAndBrief`, `TestMythosStrikeKeepsTheWordsReadable`, `TestMythosStormReducedMotionIsStill`, `TestMythosCardsKeepEveryFallback`, `TestCloudsMythosOnTopFleetDefaultOnFable`; the Mythos catalog is one of the shapes every clouds test checks). `go run ./cmd/terminal-preview -scene launchpad -engines claude -mythos` shows it.
  - **Geometry.** The stage is cut into zones of equal height: ↑ above, the band with ← the centre →, ↓ below, and the engine's facts on the last body row. A closed name sits in the middle of its zone and an open cloud fills the zone, so only the side names share a row with the centre. At the smallest size (76×23, 16 body rows) three zones of five rows and the facts row fill the body exactly; larger terminals add rows to the zones and the clouds stay within 104 columns. The zones, and with them the gate, depend on the terminal and the catalog alone, never on which model stands where (`TestCloudsFitEveryState`, `TestCloudsGateIgnoresWhichModelsStandOnTheCross`, `TestCloudsGolden`).
- **Launch picker.** The optional launch picker (the web console's setting with its per-host override, `--pick`, `--no-pick`; `docs/interface-cdx.md` → *Launch picker*) shows this same single-engine cross in front of an interactive `cdx`, `clx`, `cgx` or `ckx` launch, for that persona's engine only; `enter` starts the selected model, `esc` leaves with exit 130. It never shows for a launch nobody watches or that already names what to start (no TTY, a prompt, `-p`, `--execute`, `--resume`/`--continue`, `--model`, fleet-started sessions) and not for an engine with fewer than two launchable models; it keeps every fallback of the cross (compact list, ASCII, no colour). Its screens are the `launchpad-single` captures (`TestPickDecisionNeverShowsForAnUnattendedOrDecidedLaunch`, `TestLaunchPickBypassesEveryNonInteractiveLaunch`, `TestPickerPreselectsTheLastPresetOrTheFleetDefault`).
- Weekly usage is information in the engine's colour at every level, said in words (`week 100% used`).
- A warning carries the glyph and its words in every variant (`! not installed`); progress and confirmations are plain words.
- Every text cell reads at 4.5:1 on its own cell background: the canvas, a card surface or a key cap. The border colour draws frames only, never text; a dead key keeps the muted ink.
- A coloured launchpad paints one full rectangle: every row and every column of the terminal.

## 9. Rules at a glance

| ID | Rule | Held by |
| --- | --- | --- |
| TD-1 | The verdict word and the first next step are in the first three lines of the card. | `TestGoldenBootCardVerdictFirst`, `TestVerdictFirstAtEveryWidth` |
| TD-2 | One tick, warning and cross set; no emoji; colour never the only signal. | `TestStatusIconsAreTheCardGlyphs`, `TestStatusGlyphsAreTheTD2Set`, `check-terminal-ui.py` (rejects `▲ ✗ ↻ › ✔ ✘ ⚠` in every scene) |
| TD-3 | Quota is coloured by consequence: primary while there is room anywhere, destructive only when the launch is blocked. | `TestQuotaFillIsColouredByConsequence`, `TestQuotaToneByConsequence` |
| TD-4 | The persona colour appears on the left rule and the prefix only, and on the engine names of a table of engines (the update card, the installer card); the values equal the contract and pass the shared constraint set. The truecolor skin changes colours only and never moves. | `TestTruecolorCardIsDrawnOnce`, `TestNebulaCardKeepsPlainGeometry`, `TestThemesResolveToPersonaColours`, `TestEngineIdentityChangesOnlyAccentAndPrefix`, `TestPersonaPaletteIsDistinctFromStatusAndEachOther`, `TestPersonaPaletteEqualsTheContract` |
| TD-5 | Every coloured line paints the canvas; 4.5:1 on a white and a black terminal. | `TestCardsAreReadableOnLightAndDarkTerminals` |
| TD-6 | Compact output is one record per line, verdict second, stable `status=` values. | `TestMinimalRecordsAreNeverWrapped`, `check-terminal-ui.py` |
| TD-7 | Agent states use the shared contract's words and never guess one. | `TestAgentStatesMatchTheSharedContract`, `TestRawStatesMapThroughTheContractWithoutGuessing` |
| TD-8 | The card's order is verdict, Needs you, quota, activity, system. | `TestCardKeepsTheConsoleOrder` |
| TD-9 | System is one line while nothing is wrong. | `TestSystemIsOneLineUntilSomethingIsWrong` |
| TD-10 | Only what the operator has to do is a warning; the verdict, `status=` and the exit status come from the Needs-you list; one fault, one remedy. | `TestSelfRepairingStatesStayReady`, `TestOneFaultOneRemedy`, `TestMinimalNeedsYouRecords`, `TestDoctorWarnsOnlyWithItsOwnStep`, `TestHotQuotaSentenceIsLeftToTheRow` |
| TD-11 | The launchpad's card renderer: sentence-case title, arrows where their cards are, glyph and word for warnings, 4.5:1 per cell, a full canvas. | `TestCardRendererHasNoDecorativeSkin`, `TestArrowKeysMatchCardPositions`, `TestLaunchpadWarningsCarryAGlyph`, `TestLaunchpadTextReadsOnItsOwnBackground`, `TestLaunchpadPaintsAFullCanvasRectangle` |
| TD-12 | One engine on the host: its models on the cross by tier (↑ highest, → second, ← third, ↓ lowest), one per tier first (a launchable Claude Mythos ahead of its tier), the start model always on it; `+`/`-` set the effort, shown in a strip below; engine facts once, under the cross. | `TestModelCrossPlacesOneModelPerTier`, `TestModelCrossKeepsTheStartModel`, `TestModelCrossFillsByRank`, `TestModelCrossNeedsARankedCatalog`, `TestModelCrossDrawsEveryModelWhereItsArrowPoints`, `TestModelCrossSaysEngineFactsOnce`, `TestModelCrossPlusAndMinusSetTheEffort`, `TestModelCrossEffortStripOnEveryLayout`, `TestModelCrossMythosTakesFablesPlace`, `TestModelCrossStartModelKeepsTheMythosTier` |
| TD-13 | Truecolor with room: the launchpad wears the nebula, the compass and the one-engine model clouds alike; the selection never rests on colour alone; stars never touch words; every word reads at 4.5:1 on its own light; the cards never tick while idle; reduced motion is still. | `TestNebulaNeedsTrueColorAndRoom`, `TestNebulaTextReadsOnItsOwnBackground`, `TestNebulaFitsEveryFrame`, `TestNebulaSkyNeverCoversWords`, `TestNebulaIdleRedrawsLittle`, `TestNebulaReducedMotionIsStill`, `TestNebulaModelCrossDrawsEveryModelWhereItsArrowPoints`, `TestNebulaModelCrossKeysMoveTheSky`, `TestNebulaModelCrossReducedMotionIsStill`, `TestCloudsTextReadsOnItsOwnBackground`, `TestCardsNeverRedrawWhileIdle`, `TestProbeAsksOnlyWhenTheEnvironmentHidesTrueColor`, `TestProbeNamedTerminalOverSSHGetsTheNebula`, `TestProbeAsksTermcapOfOtherTerminals`, `TestProbeSilentTerminalGetsTheCardsAtOnce`, `TestProbeTimeoutAndLateAnswer`, `TestProbeProvenTrueColorStays` |
| TD-14 | One engine in the nebula: no cross; you start in the centre with nothing open and it says what `enter` starts; an arrow lets a cloud grow with its settings, the opposite arrow shrinks it back to the start pair; a closed cloud shows only its name; the fleet default is said once per state; the cards keep the old selection and never tick; a Mythos cloud is a storm whose lightning is rare, brief, never over words and absent under reduced motion. | `TestCloudsStartInTheCentre`, `TestCloudsHaveNoCross`, `TestCloudsNavigation`, `TestCloudsBackRestoresTheStart`, `TestCloudsGrowAndShrinkFrameByFrame`, `TestCloudsFitEveryState`, `TestCloudsSayTheFleetDefaultOnce`, `TestCloudNamesNeverMove`, `TestCloudsCardsKeepTheOldSelectionAndNeverTick`, `TestCloudsResizeToCardsPutsTheLaunchedModelOnACard`, `TestCloudsGolden`, `TestMythosLightningIsRareAndBrief`, `TestMythosStrikeKeepsTheWordsReadable`, `TestMythosStormReducedMotionIsStill` |
| TD-15 | `cxx update` is one live card in the doctor frame: verdict word, a sentence, a facts line, a row per component; the verdict, the sentence and the exit status share their rows; information never asks for attention; it repaints in place, hides the cursor once, keeps its height while it runs and holds still under reduced motion; where it does not fit the compact rows remain (pipes, `--minimal` and `dumb` exactly as before); a restart leaves one muted line and the next release draws the card, naming the update. | `TestUpdateCardGoldens`, `TestUpdateCardLiveGolden`, `TestUpdateCardVerdictFollowsTheRowsAndTheExitCode`, `TestUpdateCardSentenceNamesWhatHappened`, `TestUpdateCardFits`, `TestUpdateCardWithoutAFrameIsTheCompactRows`, `TestUpdateCardRepaintsInPlace`, `TestUpdateCardOneWritePerFrame`, `TestUpdateCardReducedMotionHoldsStill`, `TestUpdateCardEveryLineFitsTheTerminal`, `TestUpdateCardLiveRowsStayOnOneLine`, `TestUpdateCardHidesAndShowsTheCursorOnce`, `TestUpdateCardHandoffLeavesOneReceiptAndNoFrame`, `TestUpdateCardStatusKeepsContextMuted`, `TestUpdateCardColoursThePartThatCarriesTheTrouble`, `TestHostUpdateCardVerdictIsTheExitStatus`, `TestHostUpdateCardHandoffIsOneReceiptAndAnUninformedNextCardHasNoWrapperRow`, `TestHostUpdateCardContinuationNamesTheWrapperUpdate`, `TestHostUpdateCardWrapperFailuresListSkippedEnginesInTheCard`, `TestHostUpdateCardInformationalSkipsDoNotAskForAttention`, `TestHostUpdateWithoutRoomForTheCardKeepsTheRows`, `TestCardsAreReadableOnLightAndDarkTerminals` (scene `update card`), `check-terminal-ui.py` |
| TD-16 | The host installer is one live card in the doctor frame on a terminal that has room: verdict word, a sentence, a facts line, a row per step and per engine, announced before the first network call; `Incomplete` only with a non-zero exit, `Needs attention` only when Guidance lists a step; information is muted and never a warning; the work stays in the foreground and only a painter repaints; Ctrl-C settles the card and restores the cursor; logs stand below the card; pipes and `dumb` print exactly as before. | `api/test/unit/services/wrapper-installer-card.test.ts`: `installer plain output › stays byte-identical`, `installer card on a terminal › settles a ready card`, `› settles Incomplete when … fails`, `› settles Needs attention when the operator has a step to take`, `› notes an unfinished credential sync without asking anything of the operator`, `› settles the card and restores the terminal on Ctrl-C`, `› keeps still under reduced motion`, `› shows the running time of a long step`, `› falls back to notice lines`, `installer card palette › uses the contract persona colours`, `› keeps every wordmark letter readable on the canvas for every engine mix`; `wrapper-installer-shellcheck.test.ts` |

## 10. Update card (`cxx update`)

`cxx update` draws one card in the doctor's frame (TD-15; `internal/terminalui/update_card.go`): `CXX  /  UPDATE` with the verdict at the right of the title line, one sentence, a muted facts line (host, component count, elapsed time), a `Components` section with one row per component (the wrapper `cxx` first, then the engines in the fleet's order) and, only when the operator has a step to take, a numbered `Guidance` section. The sentence under the title says what the run adds up to: `All components are current.`, `Updated Claude and Grok.`, `Claude failed.`, `Codex needs attention.` (the card below: `Codex needs attention. Updated Claude.`)

```
╭────────────────────────────────────────────────────────────────────────────╮
│ CXX  /  UPDATE                                           ! Needs attention │
│ Codex needs attention. Updated Claude.                                     │
│ web01.example.org  ·  5 components  ·  1.4 s                               │
│                                                                            │
│ Components ─────────────────────────────────────────────────────────────── │
│ ✓ cxx        1.1.6              up to date                                 │
│ ! Codex      0.161.0 → 0.162.0  updated · sync paused: active session      │
│ ↑ Claude     2.1.294 → 2.1.295  updated · synced                           │
│ ✓ Grok       1.0.50             up to date · synced                        │
│ · Kimi Code  2.5.3              skipped: binary override · synced          │
│                                                                            │
│ Guidance ───────────────────────────────────────────────────────────────── │
│ 1  Close the active Codex session, then run cxx update again.              │
╰────────────────────────────────────────────────────────────────────────────╯
```

- **Verdict (TD-15).** `✓ Up to date`, `↑ Updated`, `! Needs attention`, `× Failed`, and `· Skipped` when policy skipped every component; while the work runs the chip is the spinner and `Updating`, and the sentence counts (`2 of 5 components finished`). The verdict, the sentence and the command's exit status are computed from the same rows: a row is `Failed` or `Needs attention` exactly when its job exits non-zero (`TestHostUpdateCardVerdictIsTheExitStatus`). A failure outranks an attention row, an attention row outranks an update.
- **Information is not a warning (TD-10).** A skip the operator asked for or cannot change (binary updates disabled, a binary override, no upstream Claude build, a newer installed version, all engines suspended) and the engines skipped after a failure that is already reported are a muted `·` row: they neither count nor raise the verdict nor appear in Guidance. A held sync (`sync paused: active session`) is the one warning that asks for a step, and Guidance names it: `Close the active Codex session, then run cxx update again.` (`TestHostUpdateCardInformationalSkipsDoNotAskForAttention`). That is not the launch notice of section 1 (`another session is active; managed sync paused`, a muted `·`): a launch only learns that sync waits and has nothing to do about it, while an update that could not sync exits non-zero and leaves the operator one step.
- **Rows.** Glyph, name, version, words. The glyph is the spinner while the component works, a muted `·` while it waits for its turn or for the shared sync, then its result: `✓`, `↑` (changed this run), `!`, `×`. The name is the engine's persona colour (the amendment to TD-4 in section 4) and `cxx` the bold text ink. The version reads `from → to` with the target in bold. The words say what happened in the text ink; the part that carries the trouble is coloured by its consequence (a failure destructive, a held sync or any other warning amber, an unrequested skip muted throughout). That is the first part (`update failed: …`) unless the row names others, as a held or failed sync does (`updated · sync paused: active session`: `updated` stays plain and the pause is amber; `up to date · sync failed: …`: the failure is red). Every other part after a ` · ` (libc, sync) is context in the muted ink (`TestUpdateCardColoursThePartThatCarriesTheTrouble`, `TestUpdateCardStatusKeepsContextMuted`). A running row shows its phase or a measured download (`CLI downloading  45% ███─── 45.0M/100.0M`; the bar is primary blue, block-filled without colour). Columns are measured from the rows and only grow while the card is live, so a row that learns its target version moves nothing else.
- **Live.** The card appears as soon as the first row exists and the engines wait in it from the start, so it has its final height before the first network call. It is repainted in place: one write per frame, every 90 ms; the cursor is hidden once and shown once; a live row is one line, so the block's height does not change while it runs; the settled card replaces it in place and may be taller (wrapped words, Guidance). When a status wraps, it breaks between its parts, and a part that starts a line wears the dot (`· sync skipped`). `CXX_REDUCED_MOTION=1` is still: no spinner, no elapsed time on the live card (the settled card says how long the run took), and a repaint only when something changed, however much time passes (`TestUpdateCardReducedMotionHoldsStill`).
- **Where it applies.** On a terminal of at least 60 columns and 16 rows that is not `dumb`, in UTF-8 or ASCII, with colour or `NO_COLOR` (ASCII uses `OK`, `!`, `X`, `^`, `-` for the glyphs and the frame falls back to `+ - |`). Everything else keeps the compact rows, one line per component. Pipes, logs, `--minimal` and `dumb` print them exactly as before (the `update_transaction_*` goldens); a terminal narrower than 60 columns or lower than 16 rows draws the same live rows in colour, with one label column as wide as the longest engine name, so `Kimi Code` no longer pushes its row out of line, and every engine name in its persona colour (`TestUpdateCardWithoutAFrameIsTheCompactRows`, `scripts/check-terminal-ui.py`, which runs the scene at 12 and 16 rows).
- **Restart.** When the wrapper replaces itself, the old release erases its card, leaves one finished, muted line (`· cxx update  wrapper 1.1.4 → 1.1.6 updated · restarting`, an update notice as in section 1) and starts the new release. That release draws its own complete card, and since the old release hands its version over, the card that stays on screen tells the whole story: the `cxx` row comes first (`1.1.4 → 1.1.6  updated · restarted`) and the verdict and the sentence count it (`↑ Updated`, `Updated cxx and Claude.`). A release started by one that did not hand its version over draws the engines only. A frame is never left on screen for the other process to close (`TestUpdateCardHandoffLeavesOneReceiptAndNoFrame`, `TestHostUpdateCardContinuationNamesTheWrapperUpdate`). If the restart fails, the old release reports on lines of its own, as before.
- **Below the card.** Whatever explains a failure (diagnostics, notices, the daemon and runtime-policy lines) is printed below the settled card, never into it. A continued run that fails before any row exists (no installed engine config) says so in one line, not in a card.

## 11. Installer card (`curl …/install/<token> | sh`)

The host installer is the first surface an operator sees, and it is POSIX shell: it runs under dash, bash, busybox and pfSense before anything of cxx exists on the host. It draws the update card's frame (TD-16; `api/src/services/wrapper-installer/installer-ui.sh`, spliced into the installer as a fragment): `CXX  /  SETUP` with the verdict at the right of the title line, one sentence, a muted facts line (host, engines, bin directory, elapsed time), a `Steps` section with one row per step and per engine, then `Guidance` (numbered, only when the operator has a step to take) and `Next` (on success).

```
╭────────────────────────────────────────────────────────────────────────────╮
│ CXX  /  SETUP                                                      ✓ Ready │
│ Claude is installed and ready.                                             │
│ vaultwarden-test.example.org  ·  Claude  ·  /usr/local/bin  ·  48 s        │
│                                                                            │
│ Steps ──────────────────────────────────────────────────────────────────── │
│ ✓ Config           1.1.7                  signed config verified           │
│ ✓ Node.js + npm    v20.19.2 / npm 10.9.2  ready                            │
│ ↑ cxx              1.1.7                  installed                        │
│ ✓ Native commands                         managed starts prepared          │
│ ✓ Schedule                                nightly if auto-update           │
│ ✓ Maintenance                             CLIs updated · config synced     │
│ ✓ Claude           2.1.295                available · credentials synced   │
│                                                                            │
│ Next ───────────────────────────────────────────────────────────────────── │
│ clx run      Start Claude                                                  │
│ clx doctor   Verify Claude setup                                           │
│ Open a new shell to activate the native commands.                          │
╰────────────────────────────────────────────────────────────────────────────╯
```

On a truecolor UTF-8 terminal the wordmark stands above the card (section 4), the title line carries the host instead of `CXX  /  SETUP`, and the facts line drops it.

```
╭────────────────────────────────────────────────────────────────────────────╮
│ CXX  /  SETUP                                                 × Incomplete │
│ Maintenance did not finish. Installed CLIs may still work.                 │
│ web01.example.org  ·  Codex + Claude  ·  /usr/local/bin  ·  2m 07s         │
│                                                                            │
│ Steps ──────────────────────────────────────────────────────────────────── │
│ ✓ Config           1.1.7                  signed config verified           │
│ ✓ Node.js + npm    v20.19.2 / npm 10.9.2  ready                            │
│ ✓ cxx              1.1.7                  already current                  │
│ ✓ Native commands                         managed starts prepared          │
│ ✓ Schedule                                nightly if auto-update           │
│ × Maintenance                             did not finish                   │
│                                           · cause below the card           │
│ ✓ Codex            0.162.0                available                        │
│ ✓ Claude           2.1.295                available                        │
│                                                                            │
│ Guidance ───────────────────────────────────────────────────────────────── │
│ 1  Fix the cause shown below the card, then retry maintenance:             │
│    cxx cron run                                                            │
╰────────────────────────────────────────────────────────────────────────────╯
  Maintenance
      cdx cron: Configuration sync failed
        Host name does not match this installation
```

- **Rows.** `Config`, `Node.js + npm` (only with Claude), `cxx`, `Native commands`, `Schedule`, `Maintenance`, then one row per engine with its product name in its persona colour. They are all announced before the first network call, so the live card has its final height from the start. Glyph, name, version (engines show the bare version, as `cxx update` does), words; a row's parts follow the update card's colour rule: the part that carries the trouble in its consequence colour, the rest in the muted ink.
- **Verdict.** `Installing` with the spinner while it runs, and the sentence counts (`3 of 7 steps finished.`). Then `✓ Ready` (exit 0, nothing in Guidance), `! Needs attention` (exit 0, Guidance lists a step: an old wrapper that could not be removed, a shell that still resolves an engine command to another binary) or `× Incomplete`, which exists only with a non-zero exit. The sentence says what it adds up to: `Claude is installed and ready.`, `Codex and Claude are installed. 1 step needs you.`, `Maintenance did not finish. Installed CLIs may still work.`, `Setup was interrupted at Maintenance.`
- **Information is not a warning (TD-10).** No npm (the native Claude CLI is used instead), a credential sync that did not finish (it runs again at the first start; the row names `retry: clx sync` in the muted ink), native commands an older cxx does not support: a muted `·`, never Guidance. Starting points are `Next`, not warnings: the `run` commands, `doctor`, `Open a new shell to activate the native commands.` and `Before running: export PATH="…:$PATH"` when the bin directory is not on the parent shell's PATH. A command in Guidance or Next is kept in one piece on a line of its own when it does not fit beside its sentence, so it can be copied.
- **Live.** The work stays in the foreground, so Ctrl-C reaches `apt`, `npm` and `curl` as before; a painter subshell repaints the card every 100 ms while a step runs (once a second where `sleep` takes no fractions) and stops between two frames before the installer paints again, so the two never write at once. The engine maintenance reports only when each engine is done, so its row shows the phase and the time it has taken, not a progress figure. One write per frame, the cursor hidden once and shown once, a live row is one line. `CXX_REDUCED_MOTION=1` is still: no spinner, no running time, a repaint only when something changed. Ctrl-C or any early exit settles the card (`× interrupted` or `× failed` on the running step, `not started` on the rest, the consumed single-use installer under Guidance) and shows the cursor.
- **Below the card.** While the card is live the installer's stderr goes to a log, so nothing tears the frame. The settled card is followed by the failing step's log under its name, then anything else that wrote to stderr (`Details`), then notices such as the IP binding refusal. The host-spawn completion runs after the card.
- **Where it applies.** A terminal of at least 60 columns whose height is known and larger than the live card, not `dumb`, in UTF-8 or ASCII (`LANG=C` on a fresh host: `OK ! X ^ -` and the `+ - |` frame), with colour or `NO_COLOR`. Narrower, lower or of unknown height, the installer prints its notice lines in the standard's glyphs and colours with one topic column and `✓ Ready` / `× Incomplete`. Pipes, SSH without a TTY and `TERM=dumb` print exactly what they printed before the card (`api/test/golden/wrapper-installer/plain-*.txt`): host spawn, agents and the docs read `READY` and `INCOMPLETE` there.
- **Width.** dash counts bytes, not characters. Every value from outside the script (host, path, versions, statuses) is folded to printable ASCII before it is measured; the card's own multi-byte glyphs sit at fixed places with a known width of one cell.
