# Web design standard

**Status:** binding for every browser surface in this repository. Rebuilt on 2026-12-27; the standard before that is `git show 07599f35b:DESIGN.md`, older delivery notes are in [docs/design-history.md](docs/design-history.md).

It covers how the console looks, reads and reacts. API contracts, permissions and provider ownership stay with their interface documents. Rule numbers (NAV-1, INT-3 …) are cited by code, tests and docs: never reuse or renumber one.

## 1. The idea

An operator opens this console to find out whether something needs them, to answer it, and to change one thing. So every page is built like this:

1. **One look tells.** The title, one sentence that says how things are, then the thing itself. No introduction.
2. **Normal is quiet.** Words in quiet ink, no badge, no colour, no "OK". What deviates stands out because everything else does not.
3. **The state, not an explanation.** Show the current value in words ("Off", "30 days", "3 hosts differ"). The editor opens when asked, the reason behind it sits in an info mark or the manual.
4. **One thing to do per place.** One filled button per page. Everything else is a row, a link or an icon.
5. **Alive.** What changes moves there: selections slide, rows glide to their new place, a saved value ticks. Nothing pulses for ever, nothing jumps.

If a page needs a paragraph to be understood, change the page.

## 2. Finding things

**NAV-1 — One map.** [nav.ts](frontend/src/lib/nav.ts) owns every label, destination, active state and palette entry. A setting has one editable home; other places link to it. Engine names are Codex, Claude, Grok and Kimi Code (`engineLabel`). An amber count on an entry says how many things wait for you there: agents on Agents, questions on Projects, access requests on Hosts, reports that need your decision on Feedback. A plain number only informs (open reports). A turning circle on Plans says that an agent is on at least one of them; it asks for nothing. A settings page that shares a word with a page says so ("Host settings").

**NAV-2 — Where am I.** One `h1` per page equal to the document title, the current place lit in the sidebar. On a detail page the path stands in front of the name ("Hosts / atlas…"), on a phone a back arrow does; `PageShell` draws both. Long names wrap; with large text the actions move under the name instead of squeezing it. Nothing essential hides in a tooltip.

**NAV-3 — One primary action.** At most one filled button per page. It stands last, at the right end of the title row; page-wide extras stand before it as icons or in the More menu. Row actions belong to the row, bulk actions to the selection. What is urgent is never folded away. Destructive things come last (the last entry of the More menu, on a settings page the last row) and open a confirmation.

**NAV-4 — One level of tabs.** The sidebar lists the pages in groups (work, Automation, Between agents, Knowledge, System). Settings keeps its own second column. On a page, **underlined tabs switch to another kind of content** (`TabNav` when each has an address, `Tabs` inside one page) or to another stage of the work when a list is too long to be read as one (Plans, PLN-2), **the grey `SegmentedControl` narrows or redraws the same list** and stands in the toolbar. One row of tabs at most, one toolbar at most. A single tab is not drawn.

**One frame, two modes.** The console and Iris Chat are one product and look like it: one `AppShell`, one `Sidebar`, one panel. `ModeSwitch` stands under the name in both, `Ctrl J` does the same, and each leads back to where one was (`mode-places.ts`). While the mode changes the frame stands still, down to the pixel (`admin-modes.spec.ts`); only the middle of the sidebar and the page change. Its width has one source, `shellLayout.width` (256 px, folded 60 px), folding holds for both, and both build their rows from [side-rows.ts](frontend/src/lib/components/layout/side-rows.ts). The chat is no entry of the sidebar: the switch is its place.

There is no top bar and no breadcrumb row. Search (`Ctrl K`, `/`) opens the palette, `Ctrl J` switches between console and chat, `C` opens Chatty, `?` the shortcuts. Phones get five entries at the bottom: Overview, Agents, Projects, Hosts, More.

## 3. Page templates

Every page is one of these. Look at the reference before building another one.

| Template | Composition | Reference |
| --- | --- | --- |
| **Overview** | verdict, then what needs you, then `Panel`s of rows with a `MoreLink` to the page behind them | `routes/dashboard`, `components/dashboard/*` |
| **List** | `PageShell` (verdict, one primary action), one `Toolbar` row (search, `SegmentedControl` for the quick views, `FilterMenu` for the rest), `DataTable` | `routes/hosts`, `HostsTable.svelte`, `HostsFilters.svelte` |
| **Settings** | `PageShell width="narrow"`, `SettingsGroup`s of `SettingsRow`s; the row shows the value, its editor opens in place. The menu says how each page stands ("3 of 4 on", "Automatic") | `routes/(access)/settings`, `components/settings/*`, `components/policies/*` |
| **Detail** | name as title, verdict, one primary action plus More; the content; from `lg` a side column of `Facts`; the settings of the object as `SettingsGroup`s | `routes/hosts/[id]` |
| **Editor** | the document takes the room; name and save state in the header; metadata, versions and options beside it, in a sheet on narrow windows | `library/EditorFrame`, `library/DocumentFrame` |
| **History** | `EventFeed`: one line per event (what, who, when), grouped by day, details on click | `routes/activity` |
| **Workspace** | fills the height, scrolls inside its columns | `routes/agents`, the project board |
| **One task** | one centred column, one question at a time | `AuthShell`, `components/setup` |

**List rows.** About 44 px high, one line, hairlines between them, no box around them. A name that does not identify the thing alone may have one quiet line under it: a username, the start of a key. Their text lines up with the page; the hover area reaches 12 px beyond it on both sides (`RowList`, `DataTable`). First the name (with a `StatusDot` when the thing is there or not), then its state in words, then at most three more facts, the time last. Where the group's heading says the state already (Hosts), only what deviates is left, and it closes the row together with the one button that settles it. The whole row opens the object. Copy, edit and delete are icon buttons in `.row-actions`: they show on hover and focus, always on touch. A list whose rows differ by what they need comes grouped, with a tinted group row that counts. Things that wait for the same turn stand as its queue: `LiveSteps`, whose turn it is on top (Git merges). Counts appear in the segments; `count` in the toolbar only while something narrows the list ("3 of 12"), or for the one thing that holds for all of it ("Claude only").

**On a phone** a list stays a list: name on the first line, one line of facts under it (`fact-line`: one element per fact, the dots between them come with it), the row is the link, whichever line is tapped. Not cards, not a table that scrolls sideways. Search and one filter icon share one line. The first row, or the head of its first group, starts at most 200 px from the top. Where that head or a tab's count says what the verdict says, the phone leaves the verdict out (`phoneVerdict="hidden"`).

**Creating** something happens in a side `Sheet`: title, the two or three fields that are really needed, one button. Everything with a sensible default sits under `MoreOptions`, whose closed line says what is set in there. The buttons stand in `Sheet.Footer`, which stays in view: Cancel outlined, the filled one last. Only a small form inside a row or a card keeps Cancel as plain text. A multi-step or long form is a page.

**A page has no boxes in boxes.** `Panel` is one rounded sheet for rows that belong together. No card around a section, no card in a card, no stat tiles, no banner that repeats the page.

## 4. Look

Tokens live in [tokens.css](frontend/src/lib/styles/tokens.css) and are mapped in [app.css](frontend/src/app.css). Components use tokens only (**VIS-1**).

**Surfaces.** Navigation lies on the canvas; all content lies on one raised, rounded panel. Light and dark carry the same hierarchy; the default follows the system, and the choice belongs to the browser.

| Token | Use |
| --- | --- |
| `background` / `card` / `popover` | the panel, a sheet of rows on it, overlays |
| `foreground` / `muted-foreground` | text; quiet text, never for something essential |
| `primary` (pine), `accent` | the one action, selection, focus; its soft fill |
| `attention` | the filled "needs you" mark with a number in it. As text: `text-warning`; as a soft fill: `bg-warning-muted text-warning-muted-foreground` |
| `attention-mark` | the same amber without a number: a dot, a bar. Deeper on light, so that it keeps 3:1 |
| `live` | the dot of something that is there or working |
| `destructive`, `warning`, `success`, `info` | outcomes, with their `-muted` pairs |
| `persona-*` | an engine in a chart or the graph, nowhere else |

**VIS-4 — Colour means something.** Pine: act, selected, focused. Amber: waits for the operator (rule **C1**: only when a person has to do something; what settles by itself is plain or muted). Red: failed, or about to be deleted. An engine is its logo in text ink (`EngineMark`), not a colour. Colour never stands alone: a word or a shape says the same. Tone glyphs come from one table ([tone-icons.ts](frontend/src/lib/verdict/tone-icons.ts)).

**BRAND-1 — The mark.** Iris is a rainbow over a bright pupil, with a lower lid (operator decision 2026-12-28). Its five bands (`#FF5468`, `#FFB02E`, `#2FD98B`, `#3D9BFF`, `#8F62FF`) and its dark tile `#0F141B` are its own in both themes and appear nowhere else: the one exception to VIS-4, because the mark says who, not how things are. [favicon.svg](frontend/static/favicon.svg) is the original; `BrandMark`, the error page, the website, the app icon and the terminal ([terminal-design.md](docs/terminal-design.md), section 4) repeat it, and `brand-mark.test.ts` and `irislogo_test.go` hold them together. One ink with two bands only where the system colours it: the KDE panel and Android's themed icon. Never add bands for engines, recolour it for a state or set it in a sentence.

**VIS-2 — Type.** Hanken Grotesk for everything, JetBrains Mono only for identifiers, commands and code. Both are self-hosted.

| Class | Size / weight | Use |
| --- | --- | --- |
| `text-h1` | 22 / 650 | page title |
| `text-title` | 18 / 650 | title of a dialog or sheet, page title on a phone |
| `text-h2` | 16 / 650 | section title |
| `text-h3` | 14 / 600 | group or panel title, row name |
| `text-body` | 14 / 400 | normal text; `font-medium` for the lead of a row |
| `text-body-sm` | 13 / 400 | second line, table cells beside the name |
| `text-caption` | 12 / 500 | times, footnotes |
| `text-body-lg` | 16 / 400 | reading, messages, text entry on touch |
| `text-figure` | 26 / 650 | one number that is the answer |

Sentence case everywhere. Numbers in columns are `tabular-nums` and right-aligned. No other sizes. Word spaces are 0.04em wider than the font's own, in controls too (`app.css`): at 13 px on a plain screen they close up otherwise.

**VIS-3 — Measures.** Spacing 4, 8, 12, 16, 24, 32, 48: 12–16 inside a group, 32–40 between sections. Page width `narrow` 48rem (settings, forms), `default` 74rem, `wide` 112rem (lists), `full` (a board). Controls 32–36 px high, 44 px on touch. Radii grow with the thing: 6 px small parts, 8 px controls, 10 px menus and blocks inside a panel, 14 px panels, groups, sheets and dialogs, 18 px message bubbles, the field they are written in and a card that stands alone (sign-in), full for dots and avatars; only through the `rounded-*` steps. Icons 16 px, one family (Lucide), 20 px in the phone bar.

**VIS-5 — Depth and ornament.** Structure comes from space, alignment and type, then from a hairline, last from a fill. Shadows only on what floats (`shadow-pop`) and on the panel. No gradients, glass, glows, coloured edges, decorative icons or illustrations. The one fade is the edge of a strip that has more to scroll (`edgeFade`).

**Motion.** 150 ms `ease-operator` for hover, press and selection; up to 250 ms for something opening. Use the shared pieces: `slideIndicator` (tabs, segments, navigation), `animate:flip` and `transition:` with `motionMs()` for rows, `.live-dot` for work in progress (three rings, then one that stands still), the turning circle (`LoaderCircle`) for a step under way, for a plan an agent is on and for a save, `animate-saved` for a confirmed save. Never animate layout on load twice, never loop for attention. Reduced motion turns all of it off.

## 5. Blocks

Everything is exported from [components/page](frontend/src/lib/components/page/index.ts) and `components/ui`. If a block almost fits, extend it; do not build a second one.

| Need | Block |
| --- | --- |
| page frame, title, verdict, actions | `PageShell`; `status` for a live line instead of a verdict |
| a part of a page | `Section` (heading, one optional `MoreLink` or icon at its right) |
| rows that belong together | `Panel`; settings: `SettingsGroup` + `SettingsRow`; plain list: `RowList` + `ListRow`; comparison: `DataTable` |
| one setting | `SettingsRow`: `value` says what is set, its content is the editor that opens in place (`expandable` when the row also has a switch), `engine` puts the logo in front. Saves at once: `Switch` or `SimpleSelect` in the row; such a select reads like the other values, without a frame |
| fields with Save and Undo | `EditorForm` around `FormField`s |
| the rare rest of a form, or of a settings page (**Expert** on Engines) | `MoreOptions` |
| one thing to know or do above the content | `Notice`; one at a time |
| names and values | `Facts` + `Fact` |
| loading, failed, stale, denied, empty, no match, disabled | `StateBlock`, never an own text |
| search, quick views, rare filters | `Toolbar`, `SegmentedControl`, `FilterMenu` + `FilterOptions` |
| an icon button with a name | `IconAction` |
| there / not there / working / waits / failed | `StatusDot` beside words: dot, hollow dot, dot in a ring, amber, red; `progress` is the turning circle, only on Plans and its navigation entry (operator decision 2026-12-29) |
| parts of a whole, a limit | `StackBar`, its parts named below it (`named` leaves out the part the figure beside it already says), the shared usage meter |
| steps of remote work, a queue | `LiveSteps` |
| what merges into what | `Branches` (git-director), whose arrow is drawn |
| time | `Timestamp` |
| an engine | `EngineMark` (logo), `EnginePicker` (choose some), `EngineAvatar` (an agent) |
| a link inside a sentence | class `link` |
| facts on one line that may wrap | class `fact-line`; the dots between them come with it |
| a choice of two to five | `SegmentedControl`; more: `SimpleSelect`; on or off: `Switch` |

## 6. Words

- Interface text is English, sentence case, short. A label is a noun, also at a switch ("Automatic updates"), a button a verb with its object ("Add host", "Delete skill"). A setting has the same name on its page, on a host, in the search, in Activity and in the manual.
- **No paragraph longer than one line on a page.** At most one hint per control, at most 80 characters, and only if the label and value do not say it. The why, exceptions and API terms go behind the info mark (`info` on a row, `InfoTip`) or into the manual. The mark stands in the line of the words it explains, right after the last one, never alone in a line of its own.
- Say what is, not how it works: "Hosts update by themselves", not "When enabled, the communicator will periodically …".
- Plain words over internal ones. If an operator would not say it, the page does not either; internal names stay in the info text or the manual.
- One term per thing, the same on the console, Android and the terminal ([status-terms.json](docs/contracts/status-terms.json), [agent-states.json](docs/contracts/agent-states.json)): access request, open access, sign-in, Needs you, Working, Ready, Sleeping, Offline, Ended.
- What does not run is "off" ("Workflows are off", "Codex is off"), not disabled, deactivated or switched off fleet-wide. Quota is said in percent of one account's week; "points" are only the distance between two accounts. An account without room is "full", not dry or empty.
- No exclamation marks, no marketing, no emoji.

## 7. Behaviour

**VRD-1 — One sentence of truth.** Overview, Hosts, Accounts, Agents and Plans open with a verdict under the title: what needs you first, then at most two facts. The builders are in `lib/verdict/` and beside each page. The count in the sentence is the count of what the page marks amber or red below it: it names the one kind of thing that waits ("1 sign-in needs you"), or says "5 things need you" when there are several. How many there are of each kind stands at the groups and is not repeated here. Facts always come in the same order: verdict, what needs you, quota, activity.

**INT-1 — Lists.** Filters live in the URL and survive opening and closing a detail. A narrowed list says so and offers "Clear filters". Sorting is exposed to assistive technology. Row link and row buttons are separately operable. Rows of an engine that is switched off are hidden except on Engines, with `HiddenEngineNote`.

**INT-2 — Forms.** Every field has a visible label. Validate on submit, show the error at the field, keep what was typed. The button of a form is not switched off because something is missing: pressing it says at the field what, and puts the focus there (`focusInvalid`); the browser's own bubbles are off (`novalidate`). While an existing thing is edited, "Save changes" waits for a change. A composer, one field and its Send, Comment or Add, keeps that button off while it is empty. A settings editor (`EditorForm`) says at once what is wrong with a value, and Save waits for one that can be stored. Controls come from `components/ui`; no page styles a native one. Never echo a secret.

**INT-3 — Saving.** A switch or a choice in a row saves at once and the row shows it: pending, saved, or "Not saved: …" with Try again, which sends the same change once more. The control always shows what the server has stored, never the wish. `rowReport` gives a row all of that; no row writes its own. In a list, a refused change stays in the row that asked for it, with the reason and Try again (`RowFailure`); in a dialog it stays in the dialog. Fields save with a button, and so does every switch that stands among them in the same sheet. A Library document has one Save: the switches beside it change the draft, and the save state stands beside Save and in the sheet that holds them on a narrow window. "Saved" needs the server's confirmation; a timeout is not success. A refresh never overwrites a draft; leaving one asks "Discard" or "Keep editing" in the console's own box (`DraftGuard`, `askDiscard`, D-2, D-5). What several people can edit (a card, a note, a file, a Library document, a wake-up) is saved with the state it was opened from. When somebody saved in between, nothing is overwritten: the page says so and offers "Show their version" and "Keep mine".

**INT-4 — Dialogs.** Dialog for a short decision, sheet for detail or a form beside its context, page for work. A confirmation names the object and the consequence, its button the action; the safe choice has the focus. Where the loss is final and large (a host, a project, a secret, a memory, every account of an engine), the name has to be typed. In a sheet's footer the action that deletes or ends something stands alone at the left in quiet ink; red is the button that confirms it. A switch that widens trust or ends running work asks once (`ConfirmGate`); the way back is one click. The first focus never lands on an info mark: its tip would cover the title (`firstControl`). A box that opens by itself takes no answer from a key meant for the page: the focus starts on the box, its buttons wake after a beat, and for somebody who was writing or had just pressed a key its shortcuts stay off. A shortcut that works shows its key beside what it does.

**INT-5 — Feedback.** Results and errors stand beside what caused them. A toast may repeat, never be the only record. Announce politely; never steal focus on a refresh. A control that is off while it saves, or because nothing is left to save, does not drop the focus: a `Button` keeps it until the operator goes on, `keepFocus` in the root layout gives it back to everything else. No page does it itself.

**INT-6 — Truth.** Unknown is "—" or "Not available", never 0. Stale is said. Queued is not delivered, reachable is not working. Times are relative with the exact zoned time in the title. A host needs the operator in exactly two cases: a waiting access request ("Review request") and "Not installed yet" ("Show install command").

**INT-7 — Every state.** Every region has its loading (a skeleton the size of the content), empty (one sentence, one action; the header does not repeat the action), no-match, denied ("No access" and the missing capability), disabled, stale and failed state. A list that is empty, refused or never arrived shows no search and no filter above it; one that is set stays. Somebody who may only read sees no button for what they cannot do: `ReadOnly` says once at the top which capability a change needs. A switch or a field stays, disabled: its value is worth reading. A state in the middle of a list is words and the next step, no picture; a search without a match names its word. A failed read says "Could not load <what>: <reason>"; one that kept its data says "Could not refresh <what>: <reason>. Showing the last successful load." The button is always "Retry", and its name for a screen reader says what. One cause is said once, at the highest place it affects: `ReadGate` stands in for the parts of a page that were refused or failed for one reason, and the sidebar is silent about an outage the page already shows.

**INT-8 — Conversations.** Drafts belong to their conversation. New messages never move a reader who is not at the end; offer a jump instead. An uncertain send is retried with the same id.

**LIVE-1 — Remote work shows its steps.** Installs, rollouts, imports, plans and runs show `LiveSteps` as the server reports them. Only observed steps are drawn. This is the best moment of the product: use it wherever work runs somewhere else.

**No polling.** Live views update from the socket (`lib/ws/events.ts`, `DEFAULT_INVALIDATIONS`) and have no Refresh button; one appears only while live updates are missing (`updatesMissing`: they are off, or have been gone for more than 1.5 seconds). A lost connection is shown at the bottom of the sidebar (with Reload when updates are off), unless the page says it itself. Views register no listeners of their own. A changed session scope drops cached data and dialogs; the same scope keeps the page and its drafts.

## 8. Areas

**Hosts.** The list is grouped by state; what a row says beside the name is only what deviates. The host page answers "how is it, who works there, what may it do" and holds every setting of that host; a value that differs from the fleet says so and offers the way back. An access request is answered in one box wherever the operator is (on the Overview in Needs you); everything else about open access is in the Host access sheet.

**Agents.** AGT-1: one list with Needs you, Working, Ready and, under Recent, the ended ones; Chats and Graph are the page's one switch; the kind filter never hides Needs you. AGT-2: the server's `needs_operator` decides what needs you, and the row, the conversation's header and an important message mark it in the same amber; the Graph has a mark of its own shape for it; "Got it" and "Mark resolved" are kept on the server. AGT-3: one state word per row from `agent-states.json`; only Working has a colour. AGT-4: up to three choices are answered in the row, under the whole question; a longer question is read and answered in the conversation; focus stays. AGT-5: an open question sits above the composer, long text folds. AGT-6: sending never locks; a refused message stays with its reason, in a direct chat also with Edit and Discard. AGT-7: sleeping sessions wake on a message, ended ones offer Continue; Start agent is one sheet. AGT-8: one stop dialog, with only what the agent can receive. AGT-9: a room says who is there and who works. AGT-10: list beside conversation from `lg`, foldable to a rail; one of both on a phone, first row at most 200 px from the top. AGT-11: "Standing agent" shows the confirmed value. AGT-12: All and Server are built in; only the operator posts to All.

**Projects.** BRD-1: what waits for you is the only amber on the board; the Board tab counts the questions, their cards lead the Questions lane, and a card with more than one says how many. BRD-2: a card with an open question sits in the Questions lane and keeps its lane word; a lane counts the cards it shows and says how many more are in Questions, and a WIP limit counts both; Board and List are one switch; phones default to the list. BRD-3: the card sheet opens with what needs you, then the next step, then the rest. BRD-4: Questions lists what waits for your answer first, answered in place.

**Plans.** PLN-1: verdict, what needs you, then the steps as live steps; journal, resources and technical details fold. PLN-2: the turning circle means an agent is on the plan (its coordinator is connected), in the list, on its page and at the navigation entry; a plan that waits for the operator keeps its amber mark. With more than ten plans the list has the tabs In progress, Open and Finished and opens at the first that holds something, chosen once per visit; up to ten are one grouped list. PLN-3: a plan without an agent is amber for three days; after three days without a change it stands under "Untouched for 3 days", grey and not counted. Nothing closes or deletes a plan by itself: "Check unfinished plans" starts an agent that closes only what is provably done.

**Conversations and Chatty.** The operator's messages are a tinted bubble at the right, agents read at the left behind their avatar; 75ch measure; one composer. Chatty is one panel that docks, floats or fills the phone and never loses its draft. It confirms every change in the conversation with one card (what, before and after, what happens). It speaks in the first person only in its own messages. Its face has one meaning per pose. In Iris Chat the switch Fleet admin stands beside Search and Research, off in every new conversation; a change it prepares uses the same card (`ChangeCard`). Memory stands as a switch in the conversation's header beside Temporary, on in every new one; off, one grey line in the conversation says what that means. What later chats know of one is listed in Chat settings and can be deleted there.

**Accounts and quota.** "Near quota" is 80 %. A bar is pine while another account of the engine has room, amber or red only when none has. A sign-in is a problem only after a check or renewal failed: then it is red in its row and its sheet and counts in the amber sentence under the title. One that is being checked is plain text.

**API keys.** The page says API and "Answered by", never frontend or backend, and says what a choice costs. A warning appears only when requests get no answer or not the intended one. A key whose requests the server refused stands first in red, with when and why, until one is answered again; the Overview lists it. Keys agents ask for stand above the list and vanish when none waits; allowing opens the key as asked for, and who answers it waits under More options. An exchange of a leaked key says Replace instead of Allow, names the old key and when it was last used, and changes nothing but the expiry.

**Engines.** What an operator decides is a switch or a choice in the options of the engine. What belongs to the configuration file of its CLI (native settings, profiles, environment, hooks, status line, preview) stands folded under Expert, the last part before the removal; the closed line says what is set in there. A value people ask for moves out of the JSON into a row of its own.

**Library and agent rules.** The document first; modules, versions and options beside it.

## 9. Access and performance

- **ACC-1** WCAG 2.2 AA for the whole task. Native elements first, landmarks, one skip link, every action by keyboard. An accessible name contains the visible text.
- **ACC-2** Text 4.5:1, controls and marks 3:1, in both themes and all states (`tokens.contrast.test.ts` holds the tokens).
- **ACC-3** Targets 24 px, 44 px on touch. Focus is a visible 2 px ring; nothing sticky covers it.
- **ACC-4** No sideways scrolling at 320 px with 200 % text. A table that must scroll does so in its own named region.
- **ACC-5** Sign-in allows paste, password managers and passkeys; errors do not reveal accounts.
- **PERF-1** LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1. Reserve the space of what loads; never reload the page for a local change.

## 10. Surfaces

All paths under `/admin`. Add a row in the change that adds a page.

| Page | Template | What it answers |
| --- | --- | --- |
| `/dashboard` | Overview | Does something need me, is there quota left, who is working? |
| `/agents` (Chats, Graph) | Workspace | Who works on what, what do they ask? |
| `/projects`, `/projects/[slug]/…` | List; Workspace, List, History | What is going on in this project? |
| `/project-questions`, `/project-changelog` | List; History | What waits for my answer; what changed? |
| `/hosts`, `/hosts/[id]` | List; Detail | Which machines are there, how is this one? |
| `/accounts` | List per engine | How much quota is left, does a sign-in need me? |
| `/workflows`, `/workflows/runs`, `…/[id]`, `/workflows/new` | List; Detail; Editor | Which reusable goals exist, how did a run go? |
| `/plans`, `/plans/[id]` | List; Detail | Which long tasks run, what do they wait for? |
| `/schedules` (Wake-ups) | List | Who is woken when? |
| `/browser`, `/browser/window` (the screen alone, its own frame) | Workspace: a live screen beside its tasks | Does the browser work, who uses it, does a site need me? |
| `/agent-messaging`, `/git-director`, `/transfers`, `/advisor` | List | What agents do among themselves |
| `/library`, `/library/[type]/[name]`, `/library/agent-rules` | List; Editor | What do agents know and follow? |
| `/secrets` | List | Which credentials may agents read? |
| `/activity`, `/reports` (Feedback) | History; List | What changed; what do people report? |
| `/settings`, `/engines`, `/limits` | Settings | How should the fleet behave? |
| `/people`, `/api-keys`, `/connectors`, `/external-clients` | List; Settings | Who and what may get in? |
| `/account` | Settings | My sign-in, my look, my devices |
| `/assistant` (Chatty) | Workspace | Ask and look back |
| `/chat`, `/chat/[id]` (Iris Chat, in the console's frame; with the sidebar folded its conversations open as a sheet; the talk view lies over the conversation; the first use of speaking and giving a document to an agent are dialogs, the latter a sheet on a phone) | Workspace | Ask anything, by typing or by voice, and pick up an earlier conversation |
| `/chat/project/[id]` (Iris Chat; sharing with agents is a dialog) | Detail | What do these conversations share, and do agents share it? |
| `/chat/scheduled` (Iris Chat) | List | What does the chat ask by itself, and when? |
| `/manual`, `/manual/[slug]` | Reading | How does this work? |
| `/login`, `/password/reset`, `/setup` | One task | Get in, get started |
| `/[...legacy]`, error pages, `public/admin/error.css` | One task | Old links; what failed and what to do |

The public site in `website/` is not part of the console: static HTML in German and English with its own `site.css`. When `website/language.js` changes, update its integrity digest in both pages and the script hash in the web server's CSP.

## 11. Before it is done

1. Look at it: light and dark at 1440, a phone at 390, with real amounts of data, empty, failed and denied. `npm run shots` captures the routes and states; `-- --measure` finds overflow and small targets. `-- --browser webkit` shows them as Safari draws them: a box that scrolls takes its height from flex, because Safari ignores `h-full` below a container query.
2. Read it: no paragraph over one line, no word an operator would not use, nothing said twice.
3. Use it with the keyboard only, and with reduced motion.
4. Run `npm run check` (types, unit tests, [slop-grep.sh](scripts/slop-grep.sh)) and `npm run test:e2e`. A line the style gate should accept carries `slop-ok: <reason>`.
5. Update this file when a rule, block or page changes. Say which checks were not run (**GOV-2**).

## 12. Exceptions

A deviation is entered here with its rule, reason, owner and when to look again (**GOV-1**). Accessibility is never an exception.

| ID | Rule | Where | Why | Decided / review |
| --- | --- | --- | --- | --- |
| EX-2 | VIS-3 | tables | One density for all, no density switch: one tested layout for sticky heads, touch and reflow | 2026-11-05 / when operators measure a need |
| EX-3 | INT-4 | Chatty as an overlay | Escape in the page belongs to the page, so it does not close Chatty; its button, `C` or Escape inside it do | 2026-11-29 / if it is hard to dismiss |
| EX-4 | INT-1 | gateway keys | A key on a switched-off engine stays listed, because an application still calls it and it must be movable | 2026-12-22 / if dead keys pile up |
| EX-5 | INT-4 | the box of an access request | Enter allows, D denies: somebody waits at a terminal for exactly this answer. The keys work only for a single request, from 0.7 s after that request came on screen, never for somebody who was writing or pressed a key in the three seconds before, and are shown while they work | 2026-12-27 / if a request is ever allowed by accident |
| EX-6 | INT-1 | Agents: engine, status and host | Remembered on this device instead of in the address: whoever watches one engine or host does so every day. The page says that it is narrowed and offers the way back; the search word is in the address | 2026-12-27 / when operators share views |
| EX-7 | No polling (live views) | Iris Chat: the dialog that downloads the speech models | A download sends no events. The status is asked again two seconds after each answer, only while the dialog is open and the download runs | 2026-12-28 / when the server reports the progress |

EX-1 was removed on 2026-12-14.
