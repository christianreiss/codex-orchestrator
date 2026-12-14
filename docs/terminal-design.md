# Terminal design

The binding design standard for what `cdx`, `clx`, `cgx`, `ckx` and `cxx` print: the launch card, `status`, `doctor`, notices, prompts and `cxx agent list`. Browser surfaces follow `DESIGN.md`, the phone app follows `docs/android-design.md`; this file is the terminal's counterpart and shares their words, status colours and persona colours. A change to terminal output that departs from a rule here writes the amendment into this file in the same commit.

Code: `wrappers/cxx/internal/terminalui` (one renderer for all four engines). Tests that hold these rules are named per rule.

## 1. Order of facts

Every card tells its facts in one order, the console Overview's order:

1. **Verdict.** The title line carries the verdict word on the right. The line below is one verdict sentence that contains the first next step. Both sit in the first three lines of the card (TD-1; `TestGoldenBootCardVerdictFirst`, enforced).
2. **Needs you.** What waits for the operator on this host, most blocking first. Absent when nothing waits.
3. **Quota.** Rows coloured by consequence, then the account pool, the pace line and quota warnings.
4. **Activity.** The session counters, spelled out.
5. **System.** One line while every check passes; the versions and every check once one does not.

The host and model context is one dim line under the verdict. The card never repeats a fact: a launch problem is a Needs you item, not also a footer line.

```
╭────────────────────────────────────────────────────────────────────────────╮
│ CLX  /  CLAUDE                                                   × Blocked │
│ ▌ × Authentication was rejected. Restore credentials before launching.     │
│                                                                            │
│ ws01.example.net · trusted host · gpt-6-astra/high · 1.3K calls            │
│                                                                            │
│ Needs you ──────────────────────────────────────────────────────────────── │
│ × Sign-in failed: run clx doctor                                           │
│ × The orchestrator is not reachable: run clx doctor                        │
│ ...                                                                        │
```

## 2. Vocabulary

One word set across the console, the phone app and the terminal. The terminal uses sentence case everywhere; shouting labels (`READY`, `SYSTEM`) are gone.

| Concept | Terminal word | Notes |
| --- | --- | --- |
| Session verdict | `Ready` · `Needs attention` · `Blocked` | Same tone tokens as the console. `Sync paused` (dim) replaces the verdict while a concurrent launch holds the content lock. |
| Anything waiting on the operator | `Needs you` | Section label of the card; `needs you |` record in compact output. |
| Access request | `Access request` | "ws01 is asking for access; answer in the console or on your phone". Never "enable this host window". |
| Host trust | `trusted host` · `needs approval` | Never "secure" or "insecure" in text. The machine field `security=insecure` of `--minimal` stays. |
| Sign in | `Sign in again: run <prefix> login`, `Sign-in failed: run <prefix> doctor` | "Sign in" is the verb, "sign-in" the state. The command is `<prefix> login`. |
| Quota windows | `5h` and `weekly` as row labels; `Monthly` for Grok | |
| Pace | the server's words: On course · Too hot · Room to spare | |
| Agent state | the words of `docs/contracts/agent-states.json` | See section 7. |
| Activity counters | `running here`, `hosts in the last 30 min`, `syncs today (UTC)`, `syncs this month (UTC)` | The compact form keeps the keys `local procs`, `hosts 30m`, `syncs UTC day`, `syncs UTC month`. |
| Checks | `Passed` · `Warning` · `Failed` | ASCII fallback `ok`, `warn`, `FAIL`. |

Section labels: `Needs you`, `Quota`, `Activity`, `System` (and a doctor's `Checks`, `Guidance`). A `Needs you` item reads `<what>: run <command>` or just `<what>`; the command is never wrapped in backticks on the card.

## 3. Glyphs

One set, no emoji (TD-2):

| Meaning | UTF-8 | ASCII |
| --- | --- | --- |
| passed, ready | `✓` | `OK` |
| warning, needs attention | `!` | `!` |
| failed, blocked | `×` | `X` |
| unknown, quiet | `·` | `-` |
| updated this run | `↑` | `^` |

Colour is never the only signal: every tone carries its glyph and its word. Frame and bar glyphs (`╭╮╰╯│─`, `█▏▎▍▌▋▊▉░┃▸▌`) are graphics and fall back to `+ - |` and `#` on ASCII terminals.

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

Quota is coloured by **consequence** (TD-3): room left is primary blue, a window at or above 80 % or ahead of its pace is warning, at or above 95 % is destructive. Never success green, never a gradient.

### Personas

The engine persona is the one identity colour of an engine, the same on the console and the phone app. On the terminal it appears in two places only: the left rule of every card and the prefix (`CLX`) (TD-4).

| Persona | Terminal (dark) | Contrast on the canvas | ΔE2000 to success / warning / destructive / primary / muted |
| --- | --- | --- | --- |
| Codex teal | `#2CC4CF` | 9.11:1 | 29.0 / 44.1 / 67.5 / 24.0 / 26.7 |
| Claude violet | `#B48EF0` | 7.42:1 | 50.6 / 58.1 / 30.8 / 22.3 / 16.2 |
| Grok olive | `#C4C84A` | 10.77:1 | 22.2 / 17.5 / 49.6 / 62.1 / 42.7 |
| Kimi magenta | `#E879C0` | 7.29:1 | 78.9 / 55.1 / 19.7 / 38.2 / 24.2 |

Between personas the closest pair is Claude and Kimi at ΔE 16.4; all other pairs are 36 or more. `TestPersonaPaletteIsDistinctFromStatusAndEachOther` fails the build when any persona is under ΔE 15 from a status token, the muted ink, the text colour or another persona, under 4.5:1 on the canvas, or more than ΔE 5 from the console value.

The managed pink theme (`auto-pink`, `bright-pink`, `dark-pink`) is an admin opt-in that replaces Codex's teal; it is not a persona.

Under a colour-vision simulation (Machado, full severity) a persona can sit close to a status colour (Grok olive to warning 0.9 under protanopia, Claude violet to primary 2.5 under deuteranopia). That is why a persona colour never carries a status and a status never relies on colour: the prefix is a word, the verdict has a glyph and a word.

16-colour terminals reach three personas (Codex cyan, Claude bright magenta, Grok olive) at 4.5:1 beside the status slots. Kimi uses the text colour there; its prefix and the card's words carry the identity.

## 5. Light and dark contract

The wrapper never asks the terminal for its background (an OSC 11 query can block and can leave a late answer in the engine's input). Instead (TD-5):

- Every coloured line paints the dark canvas `#0B0E14` and the text colour behind itself and ends with a full reset, so the card reads the same on a white and on a black terminal. Only the dark-theme values above are ever drawn. `TestCardsAreReadableOnLightAndDarkTerminals` replays every surface on a white and on a black terminal and fails below 4.5:1.
- Output that draws on the terminal's own background (arrow-key menus) uses the terminal's foreground or the mid grey `#767676` (4.5:1 on white and on black); a persona or status colour appears there only as a chip behind dark text.
- `NO_COLOR`, `TERM=dumb`, pipes and `--minimal` carry no escape sequence and no background. The meaning is identical: words and glyphs, never colour alone.

## 6. Compact output (`--minimal`, pipes, logs)

One record per physical line, never wrapped (TD-6; `scripts/check-terminal-ui.py`, `TestMinimalOrderPutsTheVerdictFirstAndKeepsRecordsWhole`). A record is `<key> | field=value | …` with a lowercase key of one or two words. The order follows the card:

`<prefix> | status=…` (header) · `result | …` (the verdict sentence) · `needs you | …` (one record per item) · `quota |`, `account |`, `pace |` · `activity |` · `communicator |` · `health |` · `warning |`, `notice |`, `blocked |` · `path |`.

`status=` carries the stable machine values `ready`, `attention`, `blocked`. Keys and fields are not renamed with the display words.

## 7. Agent states

`cxx agent list` prints raw JSON when stdout is not a terminal or `--json` is given. At a terminal it prints a summary line and one row per agent, and maps the server's raw codes through the `agent_state` group of `docs/contracts/agent-states.json` (TD-7; `TestAgentStatesMatchTheSharedContract`):

| Raw code | Word |
| --- | --- |
| presence `listening` · activity `idle` | Ready |
| presence `listening` or `online`, activity `working` | Working |
| presence `online` | Busy · messages wait |
| presence `disabled` | Paused · can't take messages |
| presence `resumable` | Ended |
| presence `offline` | Offline |
| activity `waiting` | Needs you |
| anything else | Unknown (never a guess) |

## 8. Rules at a glance

| ID | Rule | Held by |
| --- | --- | --- |
| TD-1 | The verdict word and the first next step are in the first three lines of the card. | `TestGoldenBootCardVerdictFirst`, `TestVerdictFirstAtEveryWidth` |
| TD-2 | One tick, warning and cross set; no emoji; colour never the only signal. | `TestStatusIconsAreTheCardGlyphs`, `check-terminal-ui.py` |
| TD-3 | Quota is coloured by consequence with the console's status tokens. | `TestQuotaFillIsColouredByConsequence` |
| TD-4 | The persona colour appears on the left rule and the prefix only. | `TestThemesResolveToPersonaColours`, `TestEngineIdentityChangesOnlyAccentAndPrefix` |
| TD-5 | Every coloured line paints the canvas; 4.5:1 on a white and a black terminal. | `TestCardsAreReadableOnLightAndDarkTerminals` |
| TD-6 | Compact output is one record per line, verdict second, stable `status=` values. | `TestMinimalRecordsAreNeverWrapped`, `check-terminal-ui.py` |
| TD-7 | Agent states use the shared contract's words. | `TestAgentStatesMatchTheSharedContract` |
| TD-8 | The card's order is verdict, Needs you, quota, activity, system. | `TestCardKeepsTheConsoleOrder` |
| TD-9 | System is one line while nothing is wrong. | `TestSystemIsOneLineUntilSomethingIsWrong` |
