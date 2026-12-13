# Web design standard

**Status:** binding design contract, adopted 2026-10-18. **Direction:** a calm, understandable working console.

This is the single design authority for every browser surface in this repository, including signed-out screens, setup, operator chat, help, overlays and failure states. It replaces the former admin-only design specification. It governs presentation and interaction; API contracts, permissions, authentication and provider ownership remain defined by their interface documents.

**Adoption is not implementation.** This documentation step changes no UI. The source inventory below records the baseline at `bfa7ed5630e7bdb562349e3b6203339228260368`, including the 2026-10-17 consolidation. Existing pages have not been certified against this standard. Application and automated enforcement are step 2; the 2026-11-05 slices applied it to the shared primitives and added the `npm run slop` gate (section 9), which still certifies no page.

## 1. How to use and enforce this document

Before designing, changing or reviewing a browser surface:

1. Identify its primary operator task and its pattern in section 3; locate it in the inventory.
2. Read the applicable rules and reuse the shared primitives. Fix a shared primitive when the same defect affects several pages; do not patch each page with unrelated styles.
3. Verify the affected rules using section 9. Record rule IDs, actual checks and any remaining gaps in the delivery report.
4. Update this document when adding a surface, changing a design decision or accepting an exception.

**MUST** and **MUST NOT** are acceptance requirements. **SHOULD** is a default that may be departed from with a documented reason. Rules apply to new and changed UI immediately; the baseline debt is not an instruction to rebuild unrelated pages in the current task. An affected deviation cannot be silently carried forward as compliant.

Verification labels: **A** = automated assertion; **V** = visual inspection at stated viewport/theme; **M** = manual task, keyboard or assistive-technology check. A label specifies how to prove a rule, not a claim that a test already exists.

**GOV-1 — Exceptions [M].** An exception MUST be entered in section 10 with rule ID, exact surface, user need, alternative, verification, owner, decision date and review/removal condition. An implementation comment or a convenient component default is not an exception. Standards-based accessibility obligations cannot be waived by a visual preference. Amend the standard through the ordinary reviewed change when a rule is wrong.

**GOV-2 — Evidence [A/V/M].** Reviews MUST distinguish implemented behavior, a documented target, source-inspected behavior and browser-proven behavior. A passing screenshot, Axe scan or build alone MUST NOT be described as proof of usability or full WCAG conformance.

## 2. Research basis and decisions

Sources were opened and reviewed on **2026-10-18**. “2026” describes the research cutoff, not a reason to discard durable guidance. This is a synthesis for an operational console, not a ranking of visual trends. No source establishes that a particular font, corner radius or color is universally best.

| ID / evidence class | Primary source | Finding and consequence for this product |
| --- | --- | --- |
| S1 — normative standard | [W3C WCAG 2.2](https://www.w3.org/TR/WCAG22/) (Recommendation, 2024-12-12) | Use level AA as the accessibility target across complete tasks, including authentication and failures. Component reuse does not establish conformance. |
| S2 — explanatory guidance | [W3C: text contrast](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) | Text contrast must survive actual surface combinations. Verify rendered states as well as token pairs. |
| S3 — explanatory guidance | [W3C: non-text contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html) | Essential control boundaries and graphical state need contrast. Pale separators cannot be the only way to identify an input. |
| S4 — explanatory guidance | [W3C: target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) | AA minimum is 24 CSS px with defined exceptions. Our touch default is deliberately larger; icon size is not hit-area size. |
| S5 — explanatory guidance | [W3C: reflow](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html) | Ordinary content must reflow at 320 CSS px. A genuinely two-dimensional table/graph can scroll locally; the entire page cannot inherit that exception. |
| S6 — explanatory guidance | [W3C: focus not obscured](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html) | Sticky headers and composers must not hide keyboard focus. Check overlays, mobile navigation and zoom together. |
| S7 — explanatory guidance | [W3C: accessible authentication](https://www.w3.org/WAI/WCAG22/Understanding/accessible-authentication-minimum.html) | Support assistive authentication, paste and password managers; authentication must not rely solely on memorization or puzzles. |
| S8 — explanatory guidance | [W3C: status messages](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html) | Announce meaningful asynchronous results without moving focus. Streaming output needs restrained announcements. |
| S9 — implementation guidance | [WAI APG: modal dialogs](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) and [tabs](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/) | Modal focus and tab keyboard behavior require deliberate implementation. Route links styled as tabs remain navigation links. |
| S10 — established design-system guidance | [GOV.UK: validation](https://design-system.service.gov.uk/patterns/validation/) and [error summary](https://design-system.service.gov.uk/components/error-summary/) | Preserve entered values and explain correction at the field and form. Use submission-time validation by default; do not punish unfinished typing. |
| S11 — established design-system guidance | [GOV.UK: details](https://design-system.service.gov.uk/components/details/) and [multiple tasks](https://design-system.service.gov.uk/patterns/complete-multiple-tasks/) | Disclose infrequent detail; keep commonly needed information visible. Use staged flows only when the task benefits from them. |
| S12 — established design-system guidance | [Carbon: data tables](https://www.carbondesignsystem.com/building-blocks/core/components/data-table/guidelines) | Tables support comparison, filtering and scoped actions. Give data sufficient width and keep density consistent. Adopt the reasoning, not Carbon's entire scale or component implementation. |
| S13 — empirical evaluation, limited context | [NN/g: AI prototyping in real design contexts](https://www.nngroup.com/articles/ai-prototyping/) (2025-10-24; reviewed 2026-08-19) | Generated layouts can follow a brief while missing contextual tradeoffs. This evaluation is not evidence that every AI-made UI fails. Require real operator tasks and edge states, not plausibility at first glance. |
| S14 — expert synthesis | [NN/g: State of UX 2026](https://www.nngroup.com/articles/state-of-ux-2026/) (2026-01-16) | Consistency and contextual understanding matter beyond surface polish. Use this as direction, not a quantitative study or a universal style prescription. |
| S15 — measurement guidance | [web.dev: Web Vitals](https://web.dev/articles/vitals) | Use LCP, INP and CLS with explicit measurement context. Field distributions and laboratory checks answer different questions. |
| P — repository product decisions | Current route registry, tokens, shared components, tests and operator brief | Neutral palette, Inter, compact density, restrained motion and task-specific templates are our chosen defaults. The numerical values below are product decisions, informed by the sources above. |

### Tradeoffs resolved

- **Density versus readability:** desktop operators need comparison without excessive scrolling. Use 14 px body text and compact controls, but let content grow and enlarge touch targets. Do not solve overflow by shrinking text.
- **Consistency versus identical layouts:** hosts, editors and conversations share typography, controls and states. A conversation is not a table; a dashboard is not a stack of settings forms.
- **Disclosure versus discoverability:** secondary implementation detail may collapse. Required steps, current failures, save status and the normal next action stay visible.
- **Borrowing patterns versus copying systems:** use GOV.UK's error-recovery reasoning and Carbon's data-workspace reasoning. Neither mandates our visual appearance. Do not copy GOV.UK-specific HTML validation suppression without an accessible replacement.
- **AI assistance versus generic output:** authoring tools are irrelevant to acceptance. Task clarity, truthful data, complete states and coherent composition determine quality.

## 3. Tasks, navigation and page patterns

**NAV-1 — One location model [A/M; P].** The registry in [nav.ts](frontend/src/lib/nav.ts) owns global labels, destinations, active state, command-palette entries and location context. Each setting MUST have one editable home; overview and related pages link there. Canonical browser routes MUST remain distinct from API paths. Renaming a browser page does not rename its API. Engine names are Codex, Claude, Grok and Kimi Code, produced by `engineLabel` and never by CSS `capitalize`; “ChatGPT” names only the plan type and “OpenAI” only the API wire format.

**NAV-2 — Orientation [A/V/M; S1/P].** Each rendered page MUST have one meaningful `h1`, a matching document title, a visible current location and a clear main task. Child project views use the project heading plus a subordinate view heading. Descriptions explain purpose or consequences; omit sentences that merely repeat the title. Long names must be obtainable without hover alone and must not hide the task.

**NAV-3 — Actions and disclosure [V/M; S11/P].** Give one action visual priority per task region. Put list-wide actions in the toolbar or page header, row actions beside the row, and selection actions beside the selection count. Do not duplicate the same primary action in header and toolbar. Frequent actions and active problems MUST NOT be hidden under “Advanced”. Collapsed sections use descriptive names such as “Network and access overrides”. Destructive settings sit last, separated from routine controls.

**NAV-4 — Navigation depth [A/M; S9/P].** Preserve the current nine hubs and footer utilities as the starting structure. A hub's pages appear as indented children of the active hub in the sidebar and beneath the hub in the mobile Menu; there is no hub tab strip, so the hub link carries `aria-current="true"` and the page link `aria-current="page"`. A page has at most one local peer-navigation row (tabs or one view switch); nested tab bars and stacked switchers are prohibited. In-page panels use proper tab semantics and keyboard behavior; route destinations use links with current-location semantics. Filters, selection and pagination SHOULD survive back/forward navigation and use URL state where safe; credentials and message bodies MUST NOT enter URLs. List filters use `UrlFilters` (`frontend/src/lib/utils/url-filters.svelte.ts`): defaults stay out of the query string, other parameters are preserved, and the address bar reflects edits immediately for reload/copy. Real `replaceState` router navigations are debounced, keep focus/scroll, and finish before opening a detail so Back restores the filter.

| Pattern | Composition and acceptance rule | Existing building blocks | Verification |
| --- | --- | --- | --- |
| Overview | One page, no tabs. “Needs you” first: at most one row per signal (seven signals: access approvals, waiting agents, open temporary access, failing login verification, account logins needing attention, banked resets expiring within 10 days or worth using, stopped sessions; `NEEDS_YOU_LIMIT` caps the list at eight), each counted by the owning page's rule and linking there; accounts near quota and unclaimed feedback are not listed (they wait on a reset or on triage, not on the operator; owner decisions 2026-12-04), one calm line when nothing is pending, and a named signal (never a calm line) when one could not be read. Then the fleet band (hosts, agents, accounts, login verification: one cell per question, each linking to its owner, EX-1; figures stay ink, only the cell's consequence line takes a status colour, and a state in words is never set as a figure), then quota by engine (one row per switched-on engine: pool mean, next reset, server pace verdict), then login verification and engine installs as compact reference that repeats nothing the band already says. Each number answers an operator question and discloses its time/scope. | `PageShell`, `NeedsYou`, `Section`, `FleetHealth`, `EngineQuota` (`DataTable reflow`, `UsageMeter`), `RunnerStatus`, `EngineTable` | A/V/M |
| List | Title/action, search and filters, result count, comparable rows, scoped actions and pagination when needed. | `Toolbar`, `DataTable`, `SortableHead`, `RowActions` | A/V/M |
| Detail | Identity and problems, task sections, infrequent options, destructive section last. | `PageShell`, `Section`, domain sections | V/M |
| Settings | Named groups (one tab per group when there are more than a handful of rows), persistent labels, effective scope (fleet value plus how many hosts override it) and save status at the control; one vertical task sequence per group. Related fields stay together; the destructive action comes last. | `Section`, `FormField`, `Tabs`, `HostOverrideBadge`, domain settings | A/M |
| Editor | Named document, editable content, optional preview, explicit save state; metadata/history separate. Two columns only if both remain usable. | `DocumentEditor`, domain editors | A/V/M |
| Event history | Time, actor, action, object and result; expandable diagnostics. Filters distinguish event kinds. | `EventFeed`, event rows, scoped tables | A/M |
| Conversation | Directory, selected conversation, timeline, composer and attention/recovery state; preserve draft and reading position. | `AgentsWorkspace`, `AgentDirectory`, `DirectConversation` (`DecisionBar`, `Timeline`, `Composer`), `RoomConversation` | A/V/M |
| Board / graph | Spatial workspace with an equivalent list or non-drag action path. Selection, status and navigation remain available without color or precision gestures. | board components, `GraphView`, `AgentInspector` | A/V/M |
| Authentication | One focused task, visible labels, recovery and clear outcome. Avoid ornamental content competing with sign-in. | `AuthShell`, `FormField` | A/V/M |
| Setup | Named steps, current progress, prerequisites, save/skip consequences and resume behavior. Completion must match actual setup state. | `WizardShell`, step components, `SeedAuthPanel` | A/M |
| Help / article | Search/browse entry, bounded reading column, headings, code and links to the relevant task. | `ManualSidebar`, `ArticleView` | V/M |
| Failure / unavailable | Explain what failed, what was retained and a safe next action; use the surrounding frame when available. | `StateBlock`, `AuthShell`, error boundary | A/M |

### Current editable homes

These are browser locations, not renamed API namespaces. Recheck the registry and
owning components when moving a setting; update this table in the same change.

| Setting family | Editable home |
| --- | --- |
| Gateway keys, including each key's own routing (Change routing…) | `/admin/api-keys` (Gateway keys tab, the default) |
| API master/surface controls, who answers each API (Subscription, Provider API key, or Provider API key, then subscription), its default engine and the subscription engines' gateway defaults | `/admin/api-keys?tab=routing` |
| Provider API keys spent while a provider API key answers an API, and their failover order | `/admin/api-keys?tab=provider-keys` (the answer itself is set on the Routing tab) |
| People (admin users) | `/admin/people` |
| Shared secrets | `/admin/secrets` |
| Engine switches, model/effort/version defaults and native engine configuration | `/admin/engines` |
| Quota enforcement and quota warnings | `/admin/limits` |
| Host-specific access, engine assignments, overrides, extra agent instructions and secret scope | `/admin/hosts/[id]` |
| Fleet host policy, host-agent rollout and communicator API level (read-only), agent-session controls, Chatty and retention | `/admin/settings` |
| Fleet-wide agent coordination: project/host rooms and resource claims | `/admin/settings#agent-coordination` (Graph shows status and links here) |
| Agent messaging service and coordination data | `/admin/agent-messaging` |
| OAuth connectors for AI chat apps: policy, grants and setup | `/admin/connectors` |
| External clients (bots outside the fleet): keys, trust level, enabled | `/admin/external-clients` |
| Workflow module switch and reusable instructions | `/admin/workflows` and selected definition |
| Schedule configuration, Git coordination settings and transfer limits | Their respective Coordination pages |
| Project/module controls and project content | `/admin/projects` and selected project views |
| Fleet instruction content, managed instruction modules, security posture, response verbosity and form of address (du/Sie) | `/admin/library/agent-rules` |
| Personal profile, password, passkeys, appearance and paired devices | `/admin/account` |

## 4. Visual foundations

### Product identity

**Register:** product, not brand. The console is a tool operators work in, not a page that sells; identity comes from consistency, not decoration.

**Usage scene:** one fleet owner or a few admins at a desktop monitor, in sessions spread over the working day, comparing hosts, accounts and agent conversations in dense tables; occasionally a phone to answer an alert or approve a host. Hence the compact density, 14 px body text and the default theme `system`: light for daylit desks and long tables, dark for evening and low-light sessions. Both themes carry the same meaning and hierarchy (VIS-4).

**Signature:** the navy sidebar rail. It stays dark in both themes, holds the brand mark and marks the current hub in signal blue. Everything else stays neutral, so color in the work area means state.

**Palette.** Hex values are derived from the HSL tokens in [tokens.css](frontend/src/lib/styles/tokens.css), which stay authoritative; every status color has a matched `-muted` / `-muted-foreground` pair.

| Name (token) | Light | Dark | Role |
| --- | --- | --- | --- |
| Canvas (`--background`) | `#f9fafb` | `#0b111e` | Page canvas |
| Ink (`--foreground`) | `#0f1729` | `#f1f5f9` | Text and icons |
| Surface (`--card`, `--popover`) | `#ffffff` | `#141a29` | Bounded independent surfaces and overlays |
| Quiet ink (`--muted-foreground`) | `#4d596a` | `#a3b0c2` | Supporting text, never essential instructions |
| Rule (`--border`) | `#d1d8e0` | `#30384b` | Separators and container edges (decorative) |
| Field edge (`--input`) | `#5c6f8a` | `#7e90a9` | Required input boundaries (3:1, ACC-2) |
| Signal blue (`--primary`, `--info`, `--ring`) | `#0a54cd` | `#61a6fa` | Primary action, selection, focus, information |
| Alarm red (`--destructive`) | `#b81e1e` | `#ed7878` | Failure and destructive actions |
| Caution amber (`--warning`) | `#9d5407` | `#fabd42` | Warnings and degraded state |
| Healthy green (`--success`) | `#157a3a` | `#2fc666` | Confirmed success |
| Rail navy (`--sidebar-bg`) | `#0f1729` | `#080c16` | Sidebar rail (dark in both themes) |
| Personas (`--persona-codex` / `-claude` / `-grok`) | `#0a7bb8` / `#7a35b6` / `#206f54` | same | Engine identity, never health; text on them is `--persona-foreground` |

**Type families.** Inter is a screen-first UI sans with a compact x-height that stays legible at 13–14 px, tabular figures for numeric columns and open digits (`ss01`, set on `body`). JetBrains Mono separates `0/O` and `1/l/I`, which identifiers, FQDNs, keys and commands need. Both are self-hosted variable fonts from `/admin/fonts` (no third-party request, one file per subset).

**Shell layout** (`AppShell`, `Sidebar`, `TopBar`, `MobileNav`):

```
+-----------+-------------------------------------------------------+
| brand row | Top bar min 48 px: breadcrumb | status chips | search   |
| 48 px     | (chips only while live updates are degraded,          |
+-----------+  temporary access is open or reports are unhandled)   |
| Sidebar   +-------------------------------------------------------+
| rail      | main#main-content: inset 16 / 24 px, max 1600 px      |
| 56 px md, |   PageShell: h1 + one primary action                  |
| 256 px lg |   at most one local tab row or view switch            |
| hubs; the |   Toolbar: search, filters, count, Clear filters      |
| active    |   DataTable / Sections / workspace                    |
| hub lists |                                                       |
| its pages |                                                       |
+-----------+                                                       |
| account   |                                                       |
| row: menu |                                                       |
+-----------+-------------------------------------------------------+
Below 768 px: no rail; MobileNav (64 px) holds the Chatty launcher at
its right end, main keeps 1rem of scroll padding above it, and the
Menu sheet lists every hub with that hub's pages beneath it.

Optional right column: aside "Chatty", open only on request.
  >= 1440 px  docked column 400 px beside main (main keeps >= 784 px);
              wide 560 px docks only from 1680 px, overlays below that
  768-1439    the same aside floats over main, non-modal
  < 768 px    the same aside is a full-screen modal sheet; the shell is inert
  /admin/assistant  the same aside moves into the page's conversation column
              (never minimized, never modal, no second conversation)
```

**Shell controls.** Every top-bar control is 36 px high (the shared `Button` icon size) with a 16 px glyph and 4 px corners; status chips differ only by tone, and the search trigger stays rightmost so a chip appearing never moves it. A connected live transport takes no space; a polite status region announces its changes, and a connecting or disconnected chip waits 1.5 s so a load or a quick reconnect does not flash one. The brand row is 48 px like the top bar, so both rules form one line. Rail rows, hubs and pages alike, are at least 32 px with a 16 px glyph and 8 px gaps. The current page is the one filled row; a hub that lists its pages is marked in signal blue without fill, and its pages align with the hub label beside a guide line through the hub icon (in the 56 px rail they sit in a muted well). The account row is a single menu trigger (initials and name). Its menu holds Account, Password & passkeys and Companion devices, the Light/Dark/System appearance switch, Manual and Keyboard shortcuts (`?`), and Sign out. Below 768 px the Menu sheet lists Manual, Account, Keyboard shortcuts, the account sections and Sign out; Appearance there links to the account page instead of switching in place.

Alignment is left; only empty states and single-task authentication center.

**Already rejected** (do not reintroduce):

- Pink theme family (`bright-pink`, `auto-pink`): dropped from the theme picker in 2026-05. A second color family would compete with the status colors; stored preferences still normalize to light/system (`stores/theme.ts`).
- Cream/terracotta “warm operator console” (2026-08: Paper/Ink themes, terracotta accents, serif headings): replaced by this neutral palette. The design guidelines list `#F4F1EA` / `#D97757` as a common generated-UI default; the unused fallback `utils/theme-colors.ts` was deleted on 2026-11-05 and `npm run slop` flags both values.

**VIS-1 — Shared implementation [A/V; P].** Reuse [page primitives](frontend/src/lib/components/page/index.ts), shared `ui/` controls and [semantic tokens](frontend/src/lib/styles/tokens.css). The `@theme` block in [app.css](frontend/src/app.css) maps implementation utilities onto them. Do not introduce page-local colors, radii, type scales or shadow systems. A missing shared capability belongs in the shared layer during step 2.

### Typography (target scale)

Values are rem-based; pixel equivalents assume the default 16 px root. Browser text sizing MUST remain available. Inter is UI/prose; JetBrains Mono is for identifiers, commands and code, not whole forms.

| Role | Size / line height / weight | Use |
| --- | --- | --- |
| Page title | 1.25rem / 1.3 / 600 (20 px) | All ordinary and authentication page headings |
| Section heading | 1rem / 1.3 / 600 (16 px) | Task boundaries |
| Subsection / label | 0.875rem / 1.5 / 600 (14 px) | Field labels and small group headings |
| Body / table | 0.875rem / 1.5 / 400 (14 px) | Normal working text |
| Secondary | 0.8125rem / 1.5 / 400 (13 px) | Supporting descriptions, not essential instructions |
| Caption | 0.75rem / 1.4 / 500 (12 px) | Timestamps and secondary metadata |
| Reading / composer / touch input | 1rem / 1.6 / 400 (16 px) | Long articles, message text and touch text entry |

**VIS-2 — Readable hierarchy [V/M; P].** These roles MUST replace arbitrary sizes when a surface is migrated. Essential content MUST NOT rely on the overline (`.section-label`: 12 px tracked capitals in muted ink); it labels groups only, and it is the one place for uppercase tracking (the console sign-in's one-time code is monospace at the section-heading size, not tracked). Avoid all-caps prose; sentence case is the default. Keep primary titles visible through wrapping or a keyboard/touch-accessible full-name view. Technical strings may break or scroll within their own region. Use tabular numerals for aligned measurements; right-align comparable numbers, left-align text. The shared table (`ui/table`) sets body-size text and `tabular-nums` on every cell; a numeric column adds `text-right` to its head and cells. `DataTable` bounds its scroll region to the viewport from 768 px up so the header stays visible while rows scroll; below that the region is unbounded and the header scrolls with the page (a nested vertical scroller on a phone traps touch scrolling).

`text-h1` is the 20 px page title; `PageShell` and `AuthShell` use it. `text-h2` is the 16 px section heading for `Section`, `SectionCard`, card, dialog and sheet titles. The former `text-h3` alias of the same size was folded into `text-h2` on 2026-11-05 and removed from the Tailwind scale; the utility name does not set the HTML heading level. Do not add another title convention.

### Geometry and density

| Property | Binding default (P) | Application |
| --- | --- | --- |
| Spacing scale | 4, 8, 12, 16, 24, 32 px, expressed in rem; 2 and 6 px micro steps inside a control only | 2–8 within a control (badge padding, icon-to-label gap); 12 between related fields; 16 between blocks; 24–32 between task sections. 10, 14 and 20 px (`*-2.5`, `*-3.5`, `*-5`; about 100 uses) are off-scale debt: move to the nearest step when touching the file, add no new ones |
| Page inset | 16 px narrow; 24 px from 768 px viewport width | One owner for outer padding; avoid doubled shell/page gutters |
| Data workspace | Available width (`PageShell` wide) | Tables, boards, graphs, comparison and editor-with-preview |
| Standard workspace | 72rem maximum (`PageShell` default) | Mixed task pages |
| Settings / detail form | 48rem maximum (`PageShell` narrow); the tabbed Settings page uses the standard workspace with its tab content capped at 56rem | Reading labels and completing related fields; label and switch stay within one eye span |
| Article / long prose | 65ch maximum text measure (75ch for conversations) | A code block/table may be wider within a bounded region |
| Auth form / setup | 24rem / 56rem maximum | Narrow sign-in and wider staged setup respectively |
| Desktop controls | 36 px normal; 32 px compact table/toolbar | Minimum heights; multiline content may grow |
| Touch targets | At least 44 × 44 CSS px for standalone controls on coarse pointers | Expand hit areas without overlapping adjacent targets; applies on hybrid devices too |
| Table rows | 40 px minimum normal; 36 px compact; 48 px or more for multiline/touch rows | One density per table, no density switch (EX-2); never clip wrapping content to force a height |
| Corners | 4 px controls; 6 px containers/overlays | Existing `--radius-sm` and `--radius`: `rounded`/`rounded-md` on controls and menu items, `rounded-lg` on cards, dialogs, popovers, menus, tooltips and toasts. No arbitrary `rounded-[…]`; circles only for genuine circular affordances/avatars |
| Icons | 16 px inline and in desktop shell controls (top bar, rail rows, menus); 20 px mobile tab bar and other touch-first glyphs | One Lucide family; one size per surface; accessible hit area independent of glyph |
| Borders / elevation | 1 px semantic border; ordinary surfaces no shadow; overlay uses `--shadow-pop` | Group primarily through alignment, headings and spacing; `shadow-pop` is the only overlay shadow (no raw `shadow-md`/`shadow-lg`) |
| Dialog widths | `DialogContent size`: `sm` 28rem, `md` 32rem (default), `lg` 36rem, `xl` 42rem, `wide` 64rem | `sm` confirmations and short input; `md` ordinary forms; `lg` multi-field forms; `xl` rich editors and pickers; `wide` previews and side-by-side content. No ad-hoc `max-w-[…px]` on a dialog |
| Motion | 120 ms color/focus feedback via `--dur`; at most 200 ms functional opening/closing | No entry choreography; reduced motion removes travel and decorative animation |

**VIS-3 — Geometry [A/V/M; P].** Use the table above without fixed-height clipping. At narrow widths, stack toolbars and collapse multi-pane workspaces into a reachable list/detail flow. Preserve access to data and actions. A small viewport is not permission to remove functionality.

**VIS-4 — Color semantics [A/V; S2/S3/P].** Use `background/foreground` for the canvas; `card` for a bounded independent surface; `muted` for supporting content; `primary` for selected/primary interaction; `destructive`, `warning`, `success`, `info` for actual outcomes or urgency. Use their matched foreground/muted pairs. Engine persona colors identify engines, not health; text on a persona fill uses `--persona-foreground`. Status dots, role badges and status icons use these tokens or the shared `Badge` variants (`danger` is the muted destructive pair), never raw Tailwind palette steps such as `green-500`. Categorical graph hues (`constants/graph-palette.ts`) are not status colors; each clears 3:1 against the background and card of both themes. Every meaningful status MUST also have text or another non-color cue. Light, dark and system modes retain the same meaning, information and hierarchy.

**VIS-5 — Composition [V/M; S13/S14/P].** Each visual emphasis MUST have a task reason. Prohibited: decorative gradients/glass, oversized hero headings in working pages, ornamental sparkles, decorative charts, metric tiles without an actionable question, nested cards and repetitive explanatory banners. Use a flat section for related fields, a table for comparison and a card only for an independent object or bounded interaction. Typography and alignment establish hierarchy before color or borders.

## 5. Interaction and truthful state

**INT-1 — Lists [A/M; S12/P].** Name columns and units; expose sort direction semantically. State active filters, visible count and selection scope. “Select all” must say whether it means this page or all filtered results. Preserve filters through opening/closing a detail. Provide “Clear filters” for no matches, and offer the same action in the `Toolbar` while a filter narrows the list (`filtersActive` with `onClearFilters`). The label is always “Clear filters”, not “Reset”. Avoid hover-only row actions. A row link and its buttons must be separately operable; do not make a whole row an unlabeled button. Never nest tables inside table cells to simulate a detail page. A row attributed to an engine that is switched off fleet-wide is hidden everywhere except Engines, and the list says so with the shared `HiddenEngineNote`.

**INT-2 — Forms [A/M; S10/P].** Every field MUST have a persistent label and associated help/error text. Mark required/optional consistently within the form. Use submission-time validation by default; earlier validation requires a concrete benefit such as a length limit. Server validation remains authoritative. Every select, filter or form field, uses the shared `SimpleSelect` (`ui/select`), every checkbox the shared `Checkbox`, every text field `Input` and every multi-line field `Textarea`; no page styles a native `<select>`, checkbox, `<input>` or `<textarea>` itself, and no feature exports control class strings. The chat composers (Agent Portal, room and Chatty) keep their own auto-growing `<textarea>`, marked `slop-ok`, because they grow with the message and send on a key. On failure retain safe inputs, show specific correction beside each field, and provide a linked summary for multi-field errors. Do not echo secrets in summaries or logs.

**INT-3 — Saving [A/M; P].** State whether changes save immediately or need an explicit save action. Show pending, saved and failed states near the affected controls. “Saved” requires confirmed acceptance; a transport timeout is not success. Preserve the attempted value or draft for recovery, distinguish it from effective state, and reconcile authoritative state before further dependent changes. Do not silently overwrite unsaved edits after a refresh. Warn before navigation that would discard a meaningful draft; keep ordinary navigation free of unnecessary confirmations. Explicit-save forms render `DraftGuard` with a `dirty` flag computed against the last confirmed server state; a dialog or sheet holding such a form also asks before Escape, overlay, close or Cancel discards it, because closing an overlay is not a navigation. Auto-saving controls need no guard.

**INT-4 — Dialogs [A/M; S9/P].** Use a dialog for a short bounded task, a sheet for contextual detail and a page for sustained work. Modal overlays MUST have a title, sensible initial focus, contained Tab navigation, Escape/close behavior and focus restoration. Background content is inert only for real modals. Confirmation names the affected object, consequence and action (“Delete host”), not “Yes”. `ConfirmDialog`, `InputDialog` and `PasskeyNameDialog` require their confirm label; buttons that save or delete name their object (“Save quotas”, “Delete skill”). Deleting an identity-bearing object (a host) shows the target in the dialog body, asks for its exact name and reports a failure inside the dialog through the `error` prop. Irreversible actions default focus to the safe choice. Do not stack routine dialogs.

**INT-5 — Feedback [A/M; S8/P].** Put errors and durable results beside the affected task. Toasts may supplement but MUST NOT be the only record of a failed save or required action. Use polite live announcements for ordinary updates and assertive alerts only for urgent interruption. Do not announce each streamed token or steal focus on background refresh.

**INT-6 — Time and measurements [A/M; P].** Show units, scope and observation age for operational data. Relative time MUST offer an exact timestamp with timezone via accessible detail. `Timestamp` renders relative time with the browser-local exact time and its zone name as title and accessible label (`absolute` shows the zoned time instead; `live` refreshes it); text outside a component uses `formatDateTime`/`formatTime` from `utils/format.ts`, never a bare `toLocaleString()`. No user setting chooses UTC versus local; local time with a visible zone is the product default. Overview pages state the age of their snapshot (“Updated 2 minutes ago”). Zero is a value; unavailable is not zero. Stale is not current, queued is not delivered, and reachable is not working. Do not infer success from connection status or request dispatch. A host needs attention when it is offline, has an open temporary-access window or a waiting access request, or lacks credentials; version drift is neutral.

| State | Required presentation and recovery | Verification |
| --- | --- | --- |
| Initial loading | Stable skeleton or progress label for the requested region; no fake counts or empty-state flash | A/V |
| Background refresh | Keep useful prior content and focus; mark refresh/staleness where relevant | A/M |
| New admin release | Keep the open page mounted. On navigation to a retired asset, load the chosen route from the current release. Preserve the existing unsaved-changes decision. | A/M |
| Empty collection | Explain the actual absence (“No hosts registered”) and offer the permitted first action | A/M |
| No matches | Explain filter scope and provide clear/reset; do not suggest creating duplicate data | A/M |
| Permission denied | Explain the restriction and available route forward without exposing restricted content | A/M |
| Module disabled | Explain disabled scope and link to its editable owner when permitted; not an empty collection | A/M |
| Load failure | Name the failed resource, show a safe retry and retain prior data explicitly as stale if available | A/M |
| Mutation failure / uncertain outcome | Preserve safe input; show failure or unconfirmed outcome; reconcile before repeating a potentially completed action | A/M |
| Offline / reconnecting | Show connection state, retained content and available actions; no false success | A/M |
| Success | Show the confirmed result and next useful action without interrupting unrelated work | A/M |

**INT-7 — State completeness [A/V/M; P].** Every data-bearing region MUST implement the applicable rows above. `StateBlock` is the one rendering of a region's state: `loading` (skeleton with a named `status`, "Loading quota policy"), `error` (names what failed, with Retry), `stale` (a failed refresh beside retained data, with Retry), `denied` (an `error`/`stale` whose cause is a 403 becomes "No access" naming the capability, without Retry), `empty`, `no-match` (with Clear filters, INT-1; `DataTable` uses it) and `disabled` (a switched-off engine or module). No region writes its own loading or load-failure paragraph; one-line status text inside a control row (a toggle's "Loading current setting…"), the progress line of a running flow (host install progress, the phone-pairing check, a provider sign-in's own notices) and Chatty's own panel states stay as they are. Do not collapse every failure into “Nothing here yet”. Status labels use one vocabulary in sentence case: Active, Ready, Failed, Stale.

**INT-8 — Conversations [A/M; P].** Keep drafts and attachments attached to their conversation. Background events MUST NOT move a reader to the bottom unless they were already following the latest output; offer a new-message indicator instead. Preserve distinction between native activity, receiver readiness, attention and task outcome. An ambiguous send retry must follow the existing idempotency contract. Current questions remain actionable; historical choices must not answer a newer question.

## 6. Accessibility, responsive behavior and performance

**ACC-1 — Semantic access [A/M; S1/S9].** Target WCAG 2.2 AA across the complete task. Use native headings, landmarks, links, buttons, labels and table relationships before custom ARIA. Declare the page language and meaningful language changes. All actions need keyboard access and meaningful accessible names. An `aria-label` on a control with visible text starts with or contains that text in its order (WCAG 2.5.3, axe `label-content-name-mismatch`), so a voice user can say what they see; extra context goes after it ("More message actions", "Run verification of the Codex runner"). Provide a skip link and logical focus order. Board dragging needs a non-drag action. Do not rely on a tooltip for an essential instruction.

**ACC-2 — Contrast [A/V; S2/S3].** Normal text requires 4.5:1; large text may use 3:1 (at least 24 CSS px regular or approximately 18.67 CSS px bold). Required graphical/control cues need 3:1 against adjacent colors. Test hover, selected, error, focus and overlay combinations in both themes. A decorative separator is different from a required input boundary. Disabled-control exceptions must not make the reason for disabling unreadable.

**ACC-3 — Focus and targets [A/M; S4/S6/P].** Meet the 24 × 24 CSS px AA target-size requirement or its documented spacing/inline exceptions. Our 44 px standalone touch default is stricter. Keep a visible focus indicator; product target is a 2 px contrasting outline with separation from the control. Sticky content MUST NOT cover the focused control; this product deliberately aims beyond AA's “not entirely hidden” minimum.

**ACC-4 — Reflow and text [A/V/M; S5/P].** Verify 320 CSS px and 400% zoom from a 1280 px viewport, plus 200% text enlargement. Essential content/actions must remain available without page-wide horizontal scrolling. Tables and graphs may use a named, keyboard-accessible local scroll region; cells and surrounding text must still be readable. Tables whose rows lead with a key value use `DataTable reflow`, which stacks each row below 640 px (`reflow="xl"` stacks below 1280 px, for a table whose columns do not fit beside the sidebar: the Overview's Quota by engine). Check text-spacing overrides, long labels and virtual-keyboard opening. Reduced motion and increased contrast must not remove meaning.

**ACC-5 — Authentication [A/M; S7].** Permit paste, password managers and applicable autocomplete. Preserve passkey and recovery paths. Errors must be understandable without revealing account information beyond the existing security contract. Code approval must identify the session/action being authorized; a successful code submission is not a generic login success.

**PERF-1 — Responsiveness [A/M; S15/P].** Field targets are LCP ≤2.5 s, INP ≤200 ms and CLS ≤0.1 at the 75th percentile, assessed separately for mobile and desktop where enough observations exist. Record sample size, period and device context. No field data means “not measured”, not “passed”. Private console usage may not appear in CrUX. Laboratory runs need a recorded device/network profile and repeatable data; Lighthouse TBT is not measured INP. Reserve layout space, keep input responsive during filtering/streaming, and avoid whole-page reloads for local changes. No analytics deployment is authorized by this document.

## 7. Concrete examples

| Surface | Reject | Required alternative | Rules |
| --- | --- | --- | --- |
| Hosts | Three decorative fleet cards, repeated “Manage”, status only as colored dots | Comparable host rows, readable hostnames with line breaks at DNS label boundaries, labeled state, one “Add host”, inline problem and repair path on detail, mobile sort targets that contain their full labels | NAV-3, VIS-5, INT-1 |
| Providers | Missing quota shown as 0% and green; “Optimize” without a defined effect | “Usage unavailable” with observation/error context; account-specific “Refresh usage” where supported | VIS-4, INT-6/7 |
| Library | Separate styling for every content type; save failure only in a disappearing toast | Shared type filter/editor grammar, visible unsaved/failed state, retained draft and retry | VIS-1, INT-3/5 |
| Agent rules | A wall of settings above the actual document | Module selection linked to effective preview; history and infrequent metadata separate | NAV-3, editor pattern |
| Portal inside Agents | Online avatar interpreted as task completion; refresh jumps away from the message being read | Independent activity/delivery/outcome labels, stable reading position and conversation-scoped drafts | INT-6/8 |
| Empty list | “Unlock your fleet's potential” above an oversized illustration | “No hosts registered” and the permitted “Add host” action | VIS-5, INT-7 |
| Failed filtered list | “No matches” when the API request failed | “Could not load hosts”, retained filters and Retry; previous rows labeled stale if retained | INT-7 |
| Destructive action | “Are you sure?” with a highlighted “Yes” | Object name, irreversible consequence, “Cancel” and “Delete project”; safe initial focus | INT-4 |

## 8. Baseline inventory and migration debt

The standalone public product and installation page lives in `website/index.html`. Both language editions are static HTML. On every neutral entry the root checks the ordered browser languages (German and English, including regional variants), and defaults to German. Direct language links also work without JavaScript. When changing website/language.js, update its integrity digest in both documents and the script hash in the Weby vhost CSP. It uses the console typography and signal palette, a fleet diagram, a native CLI comparison and a link to the guided installer. The selling surface has no authenticated shell.

This is a source audit, not a live visual acceptance report. All 45 `+page.svelte` entrypoints are represented below (rechecked 2026-11-26), including redirects and the legacy catch-all. The five workflow routes were added on 2026-10-20 with automated interaction and responsive coverage; manual screen-reader and independent usability acceptance remain separate. Route groups such as `(providers)` do not appear in browser URLs. Paths in this table include the `/admin` base. Child project pages inherit `PageShell` from their layout. “Step-2 check” is an unverified risk to exercise, not a confirmed defect.

| Current entry / view | Primary task and pattern | Existing composition | Step-2 check |
| --- | --- | --- | --- |
| `/admin` | Entry redirect | Load redirects to dashboard; layout gates auth/setup | Signed-out, new fleet and unreachable paths |
| `/admin/dashboard` | Prioritize attention; overview | `PageShell`, `NeedsYou`, `CapacityNotice` (only while a server record limit is at least 70 % used), `OnboardingNotice`, `FleetHealth` (one bounded band, a `<ul>` of four cells: Hosts, Agents, Accounts, Login verification; each an `h3` link to its owner, one figure in ink, one plain line, one consequence line in `warning`/`destructive` only when something needs doing and a link only where it leads somewhere narrower than the heading; a runner that cannot verify shows its state as a word at section-heading size, not as a figure), `EngineQuota` (“Quota by engine”: `DataTable reflow="xl"`, a table from 1280 px and stacked two-column rows below, one row per switched-on engine with Logins as plain text or one problem `Badge`, 5-hour and Weekly `UsageMeter tone="calm"` unless no account has room, coverage “avg of N”, further windows as one caption, Next reset as `Timestamp compact` plus the account, Pace as the verdict word linking to `/accounts?engine=…#pace-…`), `RunnerStatus` (`#runner`: one line per engine, a status strip only while the runner cannot verify or its state is stale), `EngineTable` (`#engines`: release-lookup age once under the table) | Unknown/stale usage versus healthy zero (never 0 % for an unmeasured account); enabled-engine scope and one all-disabled recovery path; unknown engine state keeps stored accounts; each fleet cell loading/error with Retry/stale/hidden (and not requested) without its capability; runner no status (unknown) versus not configured (`warning`) versus unavailable (`destructive`); Needs you counts match the owning pages and name an unreadable signal (open quota stops link to `/accounts#quota-stops`), list an account only for a login that needs attention, never for being near quota, list no feedback reports, and name the soonest banked reset to expire within 10 days as a live `Timestamp`; near quota is said in Quota by engine only, and for an engine only when no usable account has headroom; quota pace loading, load failure with Retry, stale result kept, Usage unavailable, never in Needs you; legacy `?tab=runner|engines|provider` scrolls to its section |
| `/admin/hosts` | Find/register hosts; list | `PageShell`, `Toolbar`, `HostsTable`, add/seed sheets | Filter retention, loading and no matches |
| `/admin/hosts/[id]` | Diagnose/manage one host; detail | `PageShell`, attention, install command dialog (with a bound host's IP binding, a warning when other addresses are refused, the **Allow IP changes** `ToggleRow` and **Release IP binding** with its stacked `ConfirmDialog`), engine/access sections, agent instructions (`Section`, `FormField`, `DraftGuard`, `SaveState`, explicit save, byte counter, confirmed clear), secret scope (same pattern: `RadioGroup` all/only-listed, one entry per line, visible "no secrets" warning for an empty list, `secrets.manage` to change), advanced/delete sections | Long identity, accessible repair, switched-off engine hidden (assignment kept); native model minimum and upgrade repair; instruction and scope draft conflict, over-limit and failed-save recovery |
| `/admin/agents` | Operate agents; conversation / graph | `PageShell`, one view switch (Chats · Graph), one engine filter and **Start agent** (`StartAgentSheet`) in `AgentsToolbar`; Chats is `AgentsWorkspace`: `AgentDirectory` (Needs you / Working / Ready, "Show conversations: Current · Recent") beside `DirectConversation` or `RoomConversation`; `GraphView`, inspector; coordination status links to Settings. Rules: "Agents inbox and conversation (2026-11-30)" | Both views, reconnect, focus and non-graph access; independent setting state when room loading fails; every list section, inline answer, decision bar and Stop dialog state |
| `/admin/projects` | Browse/create projects; list | `PageShell`, `Toolbar`, `DataTable`, settings sheet | Selection scope and bulk destructive action |
| `/admin/projects/[slug]` | Project entry redirect | Redirect to board | Encoded slugs and back navigation |
| `/admin/projects/[slug]/board` | Manage work; board | Project shell, `Section`, columns, card sheet | Non-drag move, narrow layout, empty columns |
| `/admin/projects/[slug]/documents` | Edit notes/files; list + editor | Project shell, `DataTable`, `ListDetail`, `Toolbar` | Both kinds, unsaved input, long content |
| `/admin/projects/[slug]/reports` | Triage project reports; list/detail | Project shell, `Toolbar`, `ReportInbox`, `ListDetail` | Status vocabulary, mutation recovery |
| `/admin/projects/[slug]/changelog` | Read/curate agents' changelog; history list | Project shell, `Toolbar`, `DataTable`, `EventRow` detail, entry dialog with `DraftGuard`, `ConfirmDialog` | Search ranking, degraded search notice, removed cards, load older, long bodies |
| `/admin/projects/[slug]/slop` | Inspect agents' design-review (slop) jobs, runs and findings, shown as “Design review”; read-only | Project shell, `DataTable`, `EventRow` detail, `StateBlock` | Long finding lists, many runs per job, 320 px file table scroll region |
| `/admin/projects/[slug]/activity` | Inspect project events; history | Project shell, `EventFeed`, `DataTable`, diagnostics | Pagination, timestamp context, long JSON |
| `/admin/project-changelog` | Read every project's changelog; history list | `PageShell`, shared changelog timeline (`Toolbar`, `DataTable`, `EventRow`) | Project filter, cross-project search, links back to project and card |
| `/admin/agent-messaging` (Messaging) | Inspect coordination; list/history | `PageShell`, domain toolbar, address/conversation/delivery/group/conference views; `MessageThread` (decoded chat bubbles with time, first speaker left, in the conversation sheet and the Delivery log); toolbar search "Find an agent (from or to)" and the "Show service messages" switch (both in the URL) on Conversations and Delivery log | Every subview, unreadable raw payloads, action scope; without `agent_messaging.reveal_content` (denied state in the sheet, "Content hidden" bubbles in the log), failed delivery (ring + status), mixed conversations in an unfiltered log (sender → target names), 390 px |
| `/admin/workflows` | Find reusable instructions; list | `PageShell`, `Toolbar`, `DataTable`, module switch | Disabled versus empty, search, pagination, stale/denied |
| `/admin/workflows/new` | Author one reusable goal; editor | Structured `WorkflowEditor`, `FormField`, `SaveState`, `DraftGuard` | Validation, retained drafts, typed inputs, accessible task ordering/dependencies; opt-in required source receipts and applicability validation |
| `/admin/workflows/definitions/[slug]` | Inspect/edit versioned instructions; detail/editor | Goal/tasks/knowledge, version comparison, run preparation | CAS conflict retains draft; historical pinning; revert publishes a new version |
| `/admin/workflows/runs` | Find active work and evaluation; list | `PageShell`, filters, `DataTable`, pagination | Pending/evaluating/unknown outcomes; server filters and back navigation |
| `/admin/workflows/runs/[id]` | Understand progress and final evidence; detail/history | Result, open work and unmet checks before readable handover fields/lists; section links, copyable report, disclosed raw values, passed checks, task evidence, participants, evaluation/diff and events | Direct link/reload, stale data, claim uncertainty, chat reveal permission, closed-group history; incomplete answer drafts, linked validation, versioned summary confirmation and correction before execution; attributable required-source checks and missing/unavailable/mismatch states; nested handovers, visible partial outcomes and keyboard disclosures |
| `/admin/schedules` (Wake-ups) | Schedule/review prompts; list/detail | `PageShell`, `DataTable`, `ListDetail`, schedule form | Timezone, recurrence, failure and recovery meaning |
| `/admin/git-director` (Git merges) | Inspect merge coordination; list/detail | `PageShell`, `Toolbar`, `DataTable`, `ListDetail`, settings | Pending versus granted/denied; stale evidence |
| `/admin/connectors` (Access & Settings) | Configure OAuth connector policy, authorize and revoke connections; settings/authentication | `PageShell`, `Section`, `ScopeEditor`, shared buttons, provider setup guide | Policy off versus configuration readiness, retained permission choices, explicit consent and successful tool-call evidence |
| `/admin/transfers` (Shared files) | Inspect shared files; list | `PageShell`, `DataTable`, `Toolbar`, audit sheet | Expiry, unavailable download, limits and deletion |
| `/admin/external-clients` (Access & Settings) | Manage bots outside the fleet; list | `PageShell`, `DataTable`, `Toolbar`, create/edit dialog, one-time key dialog, `ConfirmDialog` | Key shown once, trust meaning, disabled versus not listening, denied manage, rotation and deletion |
| `/admin/activity` | Inspect configuration/system changes; history | `PageShell`, filters, change events | Empty/error, details and legacy deep links; generic MCP call history removed 2026-10-24 |
| `/admin/reports` (Feedback) | Triage feedback reports about the orchestrator; list/detail | `PageShell`, `Toolbar`, `ReportInbox`, `ListDetail` | Create/detail, long evidence, status transitions; feedback destination/configuration, opt-in, old-version/retest and uncertain publication evidence |
| `/admin/accounts` | Manage provider accounts, quota overrides (PayG, warnings, reset recovery) and the per-engine distribution policy; one `Tabs` row directly under the title with a tab per engine switched on (`?engine=`; default Claude when it has accounts); below it the stopped sessions an operator can act on (any engine), then the tab's summary, list, quota pace, active scopes with account switch, account drains and policy; the switched-off-engines note last | `PageShell`, `Tabs` (engine name, account count, a dot plus screen-reader text when a login needs attention), `AccountSummary` (the tab's inline label/value strip: Logins, Usage, Next weekly reset, Banked resets (Claude), Draining, "How this is counted" `InfoTip`), `Toolbar` (search only from 9 accounts on the tab), `DataTable` (Account / Login / Now / 5-hour / Weekly / Banked (Claude only) / Actions; Login is plain "OK" or a `Badge` for a problem, Now the plain word Active / Cooldown / Draining (none when idle), each behind an `InfoTip`; at most one badge per row; Banked plain text with a "first expires in …" caption within 30 days, warning within 72 h; `UsageCell` bars coloured by consequence (primary while another account of the engine has room, warning/destructive only when none has), one caption line with label, "reset early" and "read 27 h ago"; optional detail row per account; faint `primary` tint plus "Active" for an account with live sessions; "Sign in…" as an outline button), `QuotaStops` (`#quota-stops`, only actionable stops; no section when there are none), `PacePanel` (one quota pace `Section` per shown engine: the verdict `Badge` with the chart's server summary (no headline fragment while the chart is missing) and three facts, then `PaceChart` (−7 d … +7 d SVG, one line per account in `ACCOUNT_SERIES_COLORS`, ink average line, reset marks, shaded empty spans, legend with the value now, key, a time slider for keyboard and screen readers, hover tooltip, "Resets as a table" `Collapsible`); the rate band, the pace sentence, `<dl>` and "How this is calculated" behind the "Pace details" `Collapsible`), `AccountScopes`, `AccountPolicy` (saved policy as one line, form behind "Change policy"), `ConfirmDialog` (resume, mark handled, stop drain), `CopyButton` (resume command), `ChoiceCard` (policy mode and strategy), `RangeSlider` (soft and hard limit), `SegmentedControl` (band), `FormField`, `SaveState`, `DraftGuard`, account dialogs (add, replace, renew login titled "Sign in as …": the shared `SeedAuthPanel` with its "Sign in here" tab, `ProviderLoginFlow`, and on add a `clx command`-style tab with a `ReadonlyCodeBlock`), a row line for a running sign-in (Continue, Cancel) | Codex/Claude/Grok/Kimi, OK / Login in use (neutral: not proven, but in use and checked recently) / Login not checked / Sign-in needed / Login failed / Not verified yet / Paused, each with Active / Cooldown (provider refusal or at the hand-over ceiling, reset in the tooltip) / Draining, inline "Sign in…" on a dead login, missing quota as "—", stale reading in its level colour with a "last known" age caption, a Claude reading the server read after a reset (or why it could not) in the usage tooltip and the detail row, "Least used" only among accounts with a current reading and the others named with their reason ("not read since its reset", "no reading yet"), expired auth, unknown identity, default account names, switched-off engines hidden with a muted count, policy load/save failure, policy form held open while dirty or linked by `#account-policy`, no active scopes (one line); a tab per enabled engine with its empty state, a legacy `?engine=all` or switched-off engine falling back to the default tab, the search scoped to the tab; no known reset (no next-reset line); an off-schedule reset (any engine): a "reset early" caption on that window for a day with before/after figures in its tooltip and the detail row; Claude banked resets: "N resets" in the Banked column (caption within 30 days, warning within 72 h), "Not checked" (muted) for a likely new grant, nothing for a never-checked account, per-grant states and advice in the detail row, the pool's banked resets in the summary and the recommendation on the Pace panel; quota pace Room to spare/On course/Too hot/Usage unavailable (no band, facts "—"), chart loading/load failure with "Retry chart" (verdict and headline kept), no lines to draw, account without a reading (in the legend, not drawn), dotted stretch without readings, aged reading held dotted to now, assumed reset, Grok/Kimi without history (newest reading held, said in the key), empty pool shaded, compact chart below 640 px (fewer reset labels, no end labels), low confidence badge, aged readings as a lower bound, an account whose reset passed counted as assumed reset ("0 % (assumed)") and named, not-counted accounts named, non-expiring-first policy note linking to `#account-policy`, load failure and stale result, `<dl>` stacked below 640 px; rows stacked below 640 px; `?login=new` and `?login=<id>` open sign-in once and leave the URL; every named sign-in state (service unavailable, not available yet, expired, wrong account, existing account refreshed, another admin's sign-in, interrupted); draining account (never near quota), drain waiting with its reason (no reading, provider refusal, 5-hour window, ceiling) in the Draining badge's tooltip, queued drain ("Drain queued"), drain with no room to pull, a new drain naming the running one it ends, stop drain saying its sessions go back (every stop hands back), an auto-drain ("Draining (auto)", "Auto-drain: resets in …"), the Claude policy's "Auto-drain before reset" switch, drain ended (also replaced) within a day, Grok without drains, provider refusal with its back time; no actionable stopped session (no section), a running session continued after the switch versus an ended one the daemon resumes, a stop only a host command could resume or whose agent is gone not listed, a stop without `agent_messaging.read` hidden |
| `/admin/engines` | Configure providers; settings, one engine per tab (`?engine=`) | `PageShell`, `Tabs`, `Section`, engine master switches, `EngineSection`, `EngineDangerZone` | Per-engine deltas, tab and hash deep links, save failure, invalid saved native settings with an outside-disclosure correction action and retained editor draft, suspended/destroy states |
| `/admin/limits` | Configure usage limits; settings | `PageShell`, `Section`, per-engine quota policy tabs | Hard/soft enforcement, per-engine warning policy, save failure |
| `/admin/library` | Find shared knowledge; list | `PageShell`, type switch, `LibraryList`, `MemoriesPanel` | All types, memory alternate views, search and permissions |
| `/admin/library/[type]/[name]` | Edit shared artifact; editor | Skill/artifact editors; invalid-type `PageShell`/`StateBlock` | Valid types, unknown type/name, unsaved changes |
| `/admin/library/agent-rules` | Edit effective instructions; editor | `PageShell`, module picker, live preview, advanced/history/manual modes | Preview failure and stored versus effective content |
| `/admin/people` | Manage admin users; list | `PageShell`, people section, wipe-all danger zone | Role/permission denial, last-owner protection, wipe confirmation, missing-owner notice |
| `/admin/api-keys` | Issue, revoke and route gateway keys, choose who answers each API, and manage the provider API keys a provider answer spends with their monthly API credit; a tab per job and per provider (`?tab=` absent for Gateway keys, `routing`, `openai`, `anthropic`, `xai`, `moonshot`; a provider tab only while its engine is on) | `PageShell` (wide), one `Tabs` row (NAV-4), lazily mounted tab panels. Gateway keys: `KeysList` (`DataTable` with an "Answered by" column, `RowActions` with Change routing… and Revoke), `NewKeyDialog`, `KeyRoutingDialog` (`FormField`, `SimpleSelect`, `DraftGuard`). Routing: flat `Section`s for Exposed APIs (`ExposedApisTable`, "Answered by" `SimpleSelect` and its `ConfirmDialog`), Subscription defaults (the Claude, Grok and Kimi engine sections) and All API traffic. Provider tabs (was the Provider keys tab and `/admin/provider-keys`): `ProviderKeysPanel` for one provider, `ProviderKeyTable` (`Section`, `DataTable` reflow, row chevron with detail, `CreditCell` bar, `RowActions`), `ProviderKeyDialog` (`FormField`, `DraftGuard`, credit amount and reset day), `CreditCorrectionDialog` (`ConfirmDialog`, `SimpleSelect`, `FormField`), `ConfirmDialog`, `StateBlock`, `Timestamp` | Tab in the URL with Back/forward, other parameters kept, a section hash picks its tab; reveal/copy, revoke, disabled surface/backend; both provider answers name the billing and need a usable provider key; the fallback answer keeps the engine editable and says a fallback spends subscription quota; per-key routing pinned versus API default with explicit save, discard confirmation and in-dialog refusals; read-only without `keys.manage` with the capability named; provider keys: one provider per tab, write-only key value, save then verify with the verdict in the dialog, credit bar with reset date and estimate note, credit-first order, credit correction, non-drag reorder among keys without a credit, the key in use, delete/pause consequence by request order and answer (503 or a subscription answer), switched-off engine without a tab and an engine-off state on a direct link, denied and stale states; legacy `/access`, Configure anchors, `/provider-keys` and `?tab=provider-keys` redirects; 320 px |
| `/admin/secrets` | Manage agent-readable credentials; list | `PageShell`, secrets section, secret dialog | Reveal/copy, store switch off/empty, permission denial |
| `/admin/settings` | Set fleet behavior, server retention and local housekeeping; settings in four tabs (`?group=hosts|agents|rollout|retention`) | Standard `PageShell`, one `Tabs` row (NAV-4), `Section`, policy/session/retention controls, `ConfirmedSwitchSetting` (coordination, supervisor), rollout switch with confirm dialogs, `HostOverrideBadge`, `ModelTierBoard` (Agents) | Immediate-save truth, read-only/stale states with the missing capability named, fleet-vs-host scope badges, deep links to rows, lazy tab content; reconcile switch state before retrying an ambiguous save; model tiers: drag plus non-drag move, explicit Save/Discard, hidden-engine placements kept |
| `/admin/account` | Manage own identity/security; tabbed settings | `PageShell`, one `Tabs` row (Profile/Security/Appearance/Devices), `Section`, existing account components; hash-selected, draft-preserving panels | Direct links/history, hidden panels inert, password disclosure, active-only device list/revoke confirmation, receipt-correlated pairing timeline/completion/expiry, inline failures, all theme modes |
| `/admin/assistant` (Chatty) | Read and continue Chatty conversations; list/detail (history) | `PageShell` (default 72rem width, `chat-workspace`), 16rem directory (Today/Earlier, Current badge, archived glyph) beside the conversation; the current conversation is the mounted Chatty panel moved into the column (`dock.slot`), an archived one is `ChattyTimeline` read-only; `ConfirmDialog` for delete one / delete all; `StateBlock` | Directory or conversation below `lg`, "All conversations" back link, read-only note, deleted/expired conversation (404 as error whose action is "Open the current conversation"; other errors keep Retry), archived title wraps above "Delete conversation…" on phones and breaks hostnames at dots, a failed list keeps the current conversation reachable (beside the error from `lg`, a link below it) and a failed refresh keeps the loaded rows, "Load older messages" is one control in panel and page (aria-disabled while loading with a readable label, polite error line, focus moves to the first loaded message), the Current row says what its request is doing with the panel header's words and tone (`requestState`, wrapping under the time instead of widening the row), a failed refresh keeps the rows with one quiet "Chatty couldn't refresh this list." line and Retry, "Delete all conversations…" shows only when there is something to delete, the locked model chip is a glyph only, "All conversations" returns focus to the directory heading, Chatty off or not permitted, no conversations yet, 320 px; owns no settings (they stay on `/admin/settings#chatty`) |
| `/admin/manual` | Find help; help index | `PageShell`, `Section`, `StateBlock`, `ManualSidebar` | Findability and missing content |
| `/admin/manual/[slug]` | Read help; article | `PageShell`, `ManualSidebar`, `ArticleView` | Heading structure, code, long links, unknown slug |
| `/admin/login` | Sign in; authentication | `AuthShell`, `FormField`, passkey/password steps | Keyboard, password manager, failure/recovery |
| `/admin/password/reset` | Recover account; authentication | `AuthShell`, `FormField` | Request, valid/expired token and confirmation |
| `/admin/setup` | Provision fleet; setup | `WizardShell`; `AuthShell` for exceptional entry state | All nine steps, skip/resume, failed prerequisites |
| `/admin/[...legacy]` | Redirect old route or show 404 | `legacyTarget`, framework error handling | Mapping/query/hash preservation; unknown route recovery |

### Non-page and conditional surfaces

| Entry / trigger | Pattern and existing owner | Required migration coverage |
| --- | --- | --- |
| Initial auth / setup probe | Layout loading/redirecting state or `AuthShell` “API unreachable” | No setup/login redirect loop on transient failure; retry keeps intended location |
| Signed-in shell download | The root layout imports `layout/signed-in.ts` (app shell, command palette, search modal, temporary-access popup) on demand, so the sign-in, password reset and setup screens never download it; a console page shows the layout's “Loading…” until it is there, and a failed download shows `AuthShell` “Console unavailable” with Retry | Sign-in screens fetch none of it; global shortcuts bind only once the shell is there; Retry loads it without a reload |
| Unknown route / unexpected page error | Catch-all throws 404; current `+error.svelte` uses `PageShell` and `StateBlock` with retry and Overview recovery. SvelteKit 3 also shows it in place of the whole page when a page component throws while rendering, for example on an answer that lacks a field the component reads | Check title, recovery and keyboard path in the surrounding frame |
| Sidebar (brand row, hubs and pages, account menu with appearance, manual, shortcuts and sign-out), top bar (breadcrumb, degraded live-updates, temporary-access and unhandled-reports chips, search), mobile menu, hub/project navigation | App shell, registry (hub pages as `Sidebar` and `MobileNav` children, utility pages in the account menu), `AgentsNavBadge` (the Agents "needs you" count: a warning pill after the rail label, a dot when the rail is collapsed, a pill on the phone tab, the words in the link name; hidden at zero, without `agent_portal.read` or with the module off), `ProjectTabsNav`, page-label store for detail breadcrumbs, `appearance.svelte.ts` shared by the account menu and the top-bar failure alert | All destinations reachable at touch widths; no contradictory active locations; indicators hidden at zero and without the read capability, a connected live transport shows no chip, and the temporary-access count read from the fleet-wide summary on every page; a failed appearance save stays in the header after the menu closes |
| Cmd/Ctrl-K, global search, shortcuts help | Command palette, search modal, shortcuts components | Focus entry/exit, no results, accessible selection; shortcuts do not intercept typing; "Sign in to a provider account" and per-account "Renew login" (needs `auth.login`) open Accounts with `?login=`; a switched-off engine's views are not offered, Recent included; old page names and Settings row aliases still find their page |
| Chatty assistant | Shared shell assistant and chatty components (English panel; Chatty answers in the language it is asked in) | Docked non-modal assistant (≥1440 px pushes main, 768–1439 px overlay, phone sheet) and full page `/admin/assistant` with history (New chat archives, Delete conversation deletes); availability/role gates, per-user drafts, activity runs instead of tool names, an inline change card for every mutation (server-executed tools and console action buttons) with before → after rows and a typed name for danger (server-enforced), "Not now" with a note, Needs-you starters, slash commands and `@` mentions in one suggestion list, entity cards, mascot poses, model chip, Stop; server-verified answer links (navigate in place, phone panel minimizes), latest-answer suggestion chips |
| Client/session detail and attachments | `components/agents` (`DirectConversation`, `AgentInfoSheet`, `StopAgentDialog`, `StartAgentSheet`, `rooms/*`) with the shared portal timeline and composer | Directory, retained chats, decision bar, timeline, composer, uploads, daemon (remote) rows with Continue, the one Stop dialog (confirm, pending, result, error), close/reconnect states |
| Host creation, quick VM, seed auth and insecure approval popup | Host sheets/dialogs and shared `SeedAuthPanel` (Sign in here, Upload, One-time command; plus the wrapper's `<persona> accounts add` tab only when adding an account) | One upload UI for subscription/host auth, including the console sign-in tab (provider API keys are entered on the API keys page's provider tabs); focus return, pending/error, safety consequences |
| Project About/settings, card editor, report creation/detail | Project and report sheets/dialogs | Preserve originating selection and draft; destructive scope clear |
| Account add/login/seed/reveal/revoke; People/API keys (new key, Change routing, provider key)/Secrets dialogs | Domain components plus shared dialog/sheet primitives | No credential exposure in status text or URLs; copy result and permissions clear |
| Workflow run preparation, coordinator recovery and managed run group | Typed inputs, explicit controls, retained mutation receipt, existing `RoomConversation` | No implicit agent spawn; pause is no external process stop; run-owned membership; closed history |
| Editor history/version/preview/manual mode; memory alternate views and shared-memory restore from Activity; revert/publish dialogs | Library components | Read-only versus editable state, failed preview, long documents |
| Schedule form/result, Git detail, transfer audit | `ListDetail` / domain sheets | Correct action and event scope; explicit uncertainty |
| Toasts, banners, inline alerts and confirmation dialogs | Shared feedback/UI components | Durable errors inline; focus, live announcements and both themes |
| Setup steps | Infrastructure, Owner, Engines, Credentials, Fleet defaults, Agent policy, Modules, Collaboration, First host | Test each step plus skip/resume; preserve shared `SeedAuthPanel`; first owner created is not wizard finished |
| Retired `/go`, `/go/u/...`, `/admin/agent-portal` browser surface | No separate current portal page | Do not resurrect old portal login/theme scaffolding; current chat lives in Agents |

API endpoints, downloaded user-authored files, generated provider payloads and the native Android app are not browser page designs. A future product-owned browser surface MUST join this inventory and follow this standard.

### Confirmed source drift / decisions for step 2

| Baseline finding | Required disposition |
| --- | --- |
| Old spec listed direct Monitor/Fleet/Knowledge routes and called Settings retired; current registry has hubs, Library, Access and live Settings | Old spec replaced by a pointer. Follow current registry; do not recreate old navigation. |
| The separate `/go` webchat retired in `2c3b3d4e1`. The admin console still renders agent sessions and shares their wire types with its chat views. | Keep the active chat components and light/dark contrast checks. The admin shell uses ModeWatcher for the system preference and explicit appearance choices. |
| `PageShell`/`AuthShell` use 20 px titles while `h1`/`h2` tokens describe larger headings | Resolved 2026-11-05: `text-h1` 20 px, `text-h2` 16 px, `text-h3` folded into `text-h2`. |
| `PageShell` truncates its title; default descriptions use 13 px | Verify long identities and essential instructions; implement accessible full text/wrapping as required. |
| `StateBlock` exposed loading/error/empty only; `DataTable` substituted no-match copy but no clear-filter action | Resolved 2026-12-13: `StateBlock` adds stale, denied, no-match (with Clear filters) and disabled; `DataTable` renders no-match through it; the hand-written loading and load-failure regions use it (INT-7). |
| Desktop control sizing exists, but universal coarse-pointer target compliance is not established | Audit actual hit areas; do not infer touch compliance from a 390 px screenshot. |
| Current route sweep covers registered destinations, not every dynamic route, wizard state or overlay | Expand acceptance matrix; record actual coverage rather than calling the existing sweep exhaustive. |

### Compatibility and architecture retained

The Svelte SPA is built from `frontend/` inside the Docker image build and served from `public/admin/`; the build output is not committed. Browser requests under `/admin` receive the SPA; API clients keep their JSON contracts. The route registry and [legacy mapper](frontend/src/lib/legacy-admin-routes.ts) remain authoritative implementation sources. Current aliases map clients/topology to Agents, logs to Activity, feedback to Feedback (`/reports`), authoring/knowledge to Library, users/keys/secrets and the former `/access` page to People/API keys/Secrets, policies to Settings and old project sections to Board/Documents/Reports. Preserve supported query/hash behavior using mapper tests; do not invent blanket preservation for aliases that intentionally drop it.

Legacy pink theme preferences continue to normalize to the neutral light/dark/system family; this design standard does not remove compatibility inputs. Server state remains in TanStack Query and shared WebSocket invalidation. Pages must not establish competing listeners or duplicated settings ownership to achieve a new appearance.

### Live state transport

Owner-managed live views update on state transitions. A quiet view MUST NOT poll for unchanged server state. Reconnection or an owner epoch/sequence gap MUST resnapshot active queries; changes arriving during an in-flight snapshot require a trailing refresh. Connection-owned presence MUST NOT expire merely because a persisted heartbeat timestamp has aged; actual activity deadlines remain distinct. When the live transport is disconnected or disabled, the console MUST indicate that displayed information may be stale (INT-6/INT-7). Transport connectivity alone MUST NOT establish native work progress or a completed mutation (INT-3/INT-8).

### Console session changes

The signed-in operator and the server-reported authorization mode, roles and capabilities scope cached snapshots, search and room drafts. A changed scope retires the old cache and closes its dialogs. Late results belong to the retired scope. Reconnecting with the same scope keeps the current page and its drafts. The console rechecks session status on stream recovery, relevant authorization events, tab return and a protected HTTP 401. Search and the command palette are available while signed in (INT-6, INT-7).

## 9. Acceptance and step-2 checklist

### Existing checks (source-inspected; not executed for documentation adoption)

| Coverage | Existing location | What it does not establish |
| --- | --- | --- |
| Registry and compatibility | `frontend/src/lib/nav.test.ts`, `legacy-admin-routes.test.ts` | All rendered states or task comprehension |
| Theme normalization and token contrast | `frontend/src/lib/stores/theme.test.ts`, `styles/tokens.contrast.test.ts` (incl. the persona foreground and the graph palette) | Every composed surface, focus or high-contrast state |
| Desktop destinations, shell, mobile, selected Axe and settings flows | `frontend/e2e/admin-console.spec.ts` | All dynamic details, overlays or WCAG AA conformance |
| Auth flows | `frontend/e2e/admin-auth-screens.spec.ts` | Entire setup, assistive authentication and all recovery failures |
| Conversation retention, reconnect, drafts, attention and mobile | `frontend/e2e/admin-clients.spec.ts` | Manual screen-reader reading of a long live conversation |
| Slop tells (regex) | [`scripts/slop-grep.sh`](scripts/slop-grep.sh) via `npm run slop`, part of `npm run check`: raw palette steps, arbitrary radii, raw shadows, hard-coded fonts, raw hex in components, inline uppercase eyebrows, glass, gradient text, emoji glyphs, focus outlines removed without a same-line `focus-visible:` replacement, and a native `<select>`, checkbox or `<textarea>` outside `components/ui`. `slop-ok: <reason>` on the same line accepts a reviewed hit | Context: a finding is a review prompt, a clean run proves no rule. `slop-ok` marks a false positive or a pattern this standard allows; a departure from a rule still needs a section 10 entry |
| Domain flows | `frontend/e2e/admin-host-detail.spec.ts`, `admin-accounts.spec.ts`, `admin-agent-messaging.spec.ts`, `admin-schedules.spec.ts`, `admin-git-director.spec.ts`, `admin-chatty.spec.ts` (including Chatty's dock modes and the no-plumbing assertions), `admin-companion.spec.ts`, `admin-project-board.spec.ts` | Compliance of every page/variant just because the feature suite passes |

For UI implementation, run `npm run check` and `npm run test:e2e` from `frontend/`; the former includes unit tests and the slop gate. The latter builds the SPA and starts its own preview on port 4173, refusing to reuse another checkout's server. Run these in the implementation worktree. `npm run build` is the standalone build; its output in `public/admin/` is ignored by git. **None of these commands is required merely to adopt this documentation; no SPA rebuild belongs in step 1.**

### Required evidence per migration slice

- [ ] Every changed route/view is linked to pattern and rule IDs. Include applicable loading, empty, filtered-empty, denied, disabled, error, stale and successful states.
- [ ] Test light/dark/system at 1440×900 and 1920×1080, 768×1024 tablet, 390×844 phone and 320 px reflow width. Record representative captures, plus long-label/data-heavy cases. Check 400% zoom and 200% text resizing manually.
- [ ] Complete the task using keyboard only; inspect focus after navigation, dialogs, errors, filtering and updates. Exercise a coarse pointer and virtual keyboard where relevant.
- [ ] Run Axe on changed views and overlays; investigate every finding against AA rather than treating only serious/critical findings as the complete bar. Record a manual screen-reader pass with browser/reader versions for representative list, form, auth and conversation flows.
- [ ] Verify both-theme rendered contrast, non-color status, local overflow, reduced motion, increased contrast and safe-area behavior. Capture actual hit areas for compact controls.
- [ ] Use deterministic fixtures for zero/missing/stale data, long identities, multiple engines, denied actions and ambiguous network outcomes. Check direct link, reload, back/forward and failed save recovery.
- [ ] Perform operator tasks: find a failed host and its repair; distinguish unavailable quota from zero; edit Library content and recover a failed save; answer a current agent question after reconnect without losing draft or position; finish/resume setup with a failed prerequisite.
- [ ] Have a reviewer other than the author complete those tasks without implementation hints. Record wrong turns, unclear labels and blocked actions; fix them before claiming the interface is understandable. If this review has not happened, mark usability acceptance pending.
- [ ] Record performance methodology and actual results when changing rendering/data volume. Keep field targets separate from laboratory evidence; no invented percentile from one run.
- [ ] Run canonical frontend checks, inspect the source/build diff, list remaining baseline debt and document any accepted exception. A rollout requires its own authorization and live evidence.

**Missing acceptance work:** full inventory/state screenshots, all nine setup steps, universal touch-target checks, complete zoom/text-spacing checks, screen-reader task review, cross-browser manual checks (Chromium, Firefox and Safari/WebKit), and representative field-performance measurements are not established by this source audit. Existing tests may cover subsets; inspect their assertions before reusing them as evidence.

For step 1, verify documentation links/anchors, route inventory coverage, source citations, rule/check mappings and a documentation-only diff. Do not report unrun browser or production checks as passing.

## 10. Exception register

Messaging transcript slice (2026-12-08): the conversation sheet and the Delivery
log render agent messages as a chat (`agent-messaging/MessageThread.svelte`):
decoded text in `bg-muted` (first speaker, left) and `bg-info-muted` (other, right)
bubbles through the shared `MessageContent`, time under each bubble, the name
where the speaker changes, `DaySeparator` between days. The sheet's thread owns
its scrolling, opens at the newest message and follows only a reader already at
the bottom (INT-8). Delivery plumbing stays visible where it needs action
(status, error code, task report, Redrive, fresh start) and the rest folds behind
**Delivery details**. The per-message **Reveal content** confirm is replaced by
one audited read per load, at the owner's request. Applicable rules: NAV-4,
VIS-1/3/4, INT-6/8, ACC-1/3/4. No exception. Evidence:
`admin-agent-messaging.spec.ts` (chat render, sides, no reveal call, no read
without the grant, 390 px reflow, Axe on the sheet).

Message timing slice (2026-10-25): the existing Agent Messaging group publisher
offers a persistent Delivery timing label, default after-turn, with non-cancellation
help and requested-timing receipts. Per-recipient capability waits remain visible;
queued is not delivered/read. Delivery history shows the requested policy. Applicable
rules: NAV-3, VIS-1/3/4, INT-2/3/5/6/7, ACC-1/3/4. No exception. A timing edit after
an uncertain send is a new draft/receipt ID; unchanged retries preserve the ID.

Authentication presentation slice (2026-10-25): `AuthShell` owns branding, heading,
bounded task surface and footer spacing for sign-in, reset, CLI approval and setup.
`SeedAuthPanel` remains the only upload UI for subscription/host auth in Accounts,
host dialogs and setup (provider API keys are entered on the API keys page's provider tabs), with one engine selector above its method tabs and keyboard-accessible
file input. CLI approval details stack at narrow widths. Applicable rules: NAV-2/3,
VIS-1/2/3/4/5, INT-2/3/4/5/7, ACC-1/3/4/5. No new exception. Browser captures,
automated checks and outstanding manual acceptance are recorded with delivery;
shared composition alone does not certify every setup step or provider login.

No design exceptions were approved at adoption; EX-1 was added 2026-10-19, EX-2 on 2026-11-05, EX-3 on 2026-11-29. The baseline debt in section 8 is pending migration, not a permanent exemption. Use this format for subsequent reviewed decisions:

| Exception ID | Rule | Exact surface | User need / alternative | Verification | Owner / decision date | Review or removal condition |
| --- | --- | --- | --- | --- | --- | --- |
| EX-1 | VIS-5 | Overview (`/admin/dashboard`) fleet band (`FleetHealth`), below Needs you: one bordered container split into four cells (Hosts, Agents, Accounts, Login verification), each with one large figure (24 px, always ink; a state in words such as "Not configured" uses the section-heading size instead) | Operators open the console to see whether the fleet is healthy; each cell answers one question (how many hosts are online and need attention, how many agents work or wait, how many accounts can take work, whether logins can be verified), names its scope and links to its owner. One container, no card per number. Alternative: the inline `StatStrip`, which cannot carry the attention line per signal. | Visual check in both themes and at 390 px; `admin-dashboard-usage.spec.ts`, `admin-console.spec.ts` Overview cases and the `admin-design.spec.ts` sweep | Christian Reiß / 2026-10-19; surface revised 2026-12-04 (StatStrip tiles replaced; figure and tone rules tightened in the same day's review), confirmed by the owner 2026-12-04 | Remove (back to the inline strip) if a cell stops answering an operator question or no longer links to its owning page |
| EX-2 | VIS-3 (table density) | Every `ui/table` / `DataTable` consumer | The design guidelines ask for a user-selectable density; operators get one density per table instead. Ops tables are fixed-purpose, and one density keeps a single tested layout for sticky headers, touch rows and reflow. Alternative: page-level comparison views or filters | `admin-design.spec.ts` reflow sweep; table rules in VIS-2/VIS-3 | Christian Reiß / 2026-11-05 | Revisit when operators report a measured need for a denser or roomier comparison view |
| EX-3 | INT-3 (Escape) | Chatty overlay (768–1439 px, `frontend/src/lib/components/chatty/Chatty.svelte`) | The overlay is non-modal so the page stays usable beside it; Escape in the page belongs to the page (search fields, menus, dialogs), so it does not minimize Chatty. Alternative: the Minimize button, `C`, or Escape inside the panel | `admin-chatty.spec.ts` dock and Escape layering tests | Christian Reiß / 2026-11-29 | Revisit if operators report the overlay is hard to dismiss from the page |

### Server-retention settings slice (2026-10-24)

The existing retention home includes a Server history form, saved-policy preview,
explicit deletion confirmation and pushed run status. Local engine housekeeping
stays in the same section with independent rules. Applicable rules: NAV-1/3,
INT-2/3/4/5/6/7, ACC-1/3/4 and PERF-1. Shared inputs/buttons/dialogs, retained
drafts, policy-revision conflicts and size-versus-age wording are mandatory.
No new design exception. Browser evidence and remaining manual-review limits
must be recorded with delivery; this inventory entry is not a usability claim.

### Personal account tabs slice (2026-10-26)

One local tab row separates Profile, Security, Appearance and Devices. Existing
hash links select panels; inactive panels remain mounted but hidden and inert to
preserve drafts. The password form is disclosed on demand. Device revocation
names its target and requires confirmation; failures remain beside the task.
Applicable rules: NAV-2/3/4, VIS-1/3/4/5, INT-2/3/4/5/6/7 and ACC-1/3/4/5.
No design exception. Automated and visual evidence is recorded with delivery;
manual screen-reader, zoom/text resizing and independent usability review remain
separate acceptance gates.

### Visual usability review slice (2026-10-27)

The existing route inventory remains complete. Account tabs now keep intrinsic
label widths inside a local scroller and reveal the selected tab after keyboard
or hash navigation. Setup step completion text is contained by its own button;
the document must not inherit the step rail's width. Manual articles collapse
optional browsing on narrow screens while retaining the persistent desktop
sidebar and a single search/navigation instance.

Shared touch targets preserve switch/checkbox artwork inside their larger hit
areas. Navigation and upload controls retain visible focus and touch targets;
mobile connection states use distinct glyphs as well as color. Hosts filters
wrap, filtered-empty results offer a reset, and host identities remain readable.
Account counts require actual data and identify retained stale observations.
Messaging filters show labels and their selected meaning before opening a menu;
board date prose wraps in reading order. Applicable rules: NAV-2/3/4, VIS-1/2/3/4,
INT-1/2/5/6/7, ACC-1/3/4. No exception. These changes do not certify every inventory state.

Phone pairing progress slice (2026-10-26): the Account Devices dialog follows the
host-install timeline pattern while showing only observed milestones (code ready,
exact reserved device paired). Scanning and phone connectivity are not inferred.
Success removes the one-time QR/code and offers Done. Existing centralized live
invalidation refreshes devices; unavailable live updates offer manual Check status.
Expiry and status/create failures remain visible with recovery. Applicable rules:
NAV-3, VIS-3/4, INT-3/4/5/6/7, ACC-1/3/4. No exception.

### Chatty rich replies slice (2026-10-28)

Chatty answers may end with console links and suggested follow-up questions. Links
reuse the shared outline `Button` as real anchors with a kind icon and a
server-built label and path (the client adds `paths.base`, refuses anything that is
not a base-relative console path and leaves modified clicks to the browser). They
navigate with the router; the desktop panel stays open, the full-screen phone panel
minimizes so the destination is visible and reopens on the same conversation.
Suggestions are dashed native buttons offered only under the latest answer
(INT-8: an older chip cannot answer a newer state); one sends its visible text as
the next message and is disabled while a request is active. Both groups are named
`role="group"` regions, wrap at 390 px and reach 44 px on coarse pointers. Refused
references produce a muted inline note rather than a silent gap. Applicable rules:
NAV-1, VIS-1/3/4, INT-5/6/8 and ACC-1/3/4. No exception. Playwright covers desktop
and 390 px layout, keyboard activation, an Axe scan of the panel and tampered
payloads; manual screen-reader and independent usability review remain separate.

### Chatty action buttons slice (2026-10-29)

Chatty answers may offer up to three server-verified action buttons in a separate
named group below the links. Safe navigation actions (filtered hosts or activity)
are outline anchors like links. Mutating actions are secondary buttons with a risk
icon (danger also uses a destructive border and an accessible "(dangerous: type the
name to confirm)" hint, so risk is not conveyed by color alone); expired proposals
render disabled with a muted note. *Superseded 2026-11-29 by the Chatty overhaul
slice: the click now expands the inline change card; the stacked-dialog rationale
below is historical.* A click opens the shared `ConfirmDialog`, now extended with optional details,
an inline error and a typed-name field, nested inside the Chatty panel. This stacks
a confirmation over the panel deliberately: INT-4's "do not stack routine dialogs"
does not cover an explicit mutation confirmation, Escape closes only the
confirmation and focus returns to the panel. The dialog title and confirm label name
the object and the change; the description lists consequences; danger requires the
host name. Outcomes stay beside the buttons (INT-5) and distinguish refused from
unknown results (INT-6). Applicable rules: NAV-3, VIS-1/4, INT-4/5/6/8 and ACC-1/2/3/4.
No exception. Playwright covers desktop and 390 px, Escape, typed confirmation, a
changed target, tampered payloads and Axe on the panel and the settled dialog. Dark
mode, manual screen-reader and independent usability review were not performed.

### Chatty overhaul, phase A (2026-11-29)

Chatty stops reading like a debug console. One mounted `<aside aria-label="Chatty">`
switches layout by width (shell sketch above), so resizing never remounts the
conversation, its draft or its stream. **VIS-3**: the 400 px dock pushes only from
1440 px so main keeps ≥784 px and tables keep their layout; wide (560 px) pushes only
from 1680 px and overlays below; below 1440 px the panel always overlays, non-modal,
and Escape returns focus to the launcher; below 768 px it is a modal sheet and the
rest of the shell is `inert`. `C` toggles the panel outside text fields; the palette
offers "Ask Chatty: <query>", which prefills without sending.

**INT-4**: every mutation, whether the model proposes it or an answer's action
button does, is confirmed by one inline change card in the conversation, never a
dialog. The card names the object and the change (title, target with an Open link,
before → after rows, "What happens"), keeps raw arguments under "Technical details",
asks for the typed name on danger (the server enforces it and answers 409
`chatty_confirm_text`, shown inline) and offers "Not now" with an optional note
that Chatty continues from. Its outcome (applied, not carried out, outcome unknown,
declined, refused) stays on the card (INT-5/6); a settled card folds to that receipt
with "Show the change". A locked danger confirm stays legible (solid muted button with a lock
glyph, "The button unlocks when the name matches."). While declining, the typed-name field steps aside; its value
returns with Back. "Needs your OK" appears only
while the card's buttons are out of view. Focus follows the decision (INT-4, ACC-1):
opening the panel on a waiting card and the "Needs your OK" strip both focus
"Not now", "Not now" focuses the note field, "Back" returns to "Not now", and a
settled card takes focus itself only when focus was inside it (no focus steal on a
background settle, INT-5). A proposal that expired on the client clock leaves the
strip and the "Needs your OK" caption; the composer says to stop the request. The typed
name and note belong to the panel, so minimizing keeps them (INT-3). This supersedes
the stacked `ConfirmDialog` of the action-buttons slice.

One run is one message: its steps, change cards, notices and answer sit under a
single `MessageFrame` name row (mascot, "Chatty", the engine that answered and
", fallback" when the chosen one was not used), so the panel no longer reads as a
log. Activity lines replace tool names (discovery is phrased by subject, "Checked
how to set host engines"): finished steps first and the live step last while Chatty
works, collapsed to "Looked up N things · M steps failed" afterwards; status events
from older APIs render as "Working…". The model ID shows only under Details; Copy and
Retry sit under the answer. Terminal notices speak in Chatty's voice, mention
earlier changes only when the run applied one, and a failed request offers "Try
again" (INT-7), except on a turn that already applied a change; unavailability
reasons are words, not codes and are stated once, in the strip. Every disclosure
(Technical details, Details, sources, Show the change) uses the same chevron.
Loading shows "Loading the conversation…"; a failed load names the failure with
Try again instead of the greeting (INT-7), once, and the header caption says
"Conversation not loaded". While a run is active the session and its event stream
stay live after a minimize, so the launcher keeps its thinking pose honest and
shows a filled "!" badge (accessible name "Open Chatty, a change needs your OK");
offline is a hollow ring, so the two differ by shape, not colour (VIS-4). On a
phone the sheet focuses its heading on open instead of raising the keyboard. The composer has a removable
page-context chip, a 16 px autosizing field, a model chip (popover listing engines
with their state and the chosen engine's models), a `/` command menu (local commands
never reach the AI; the others send ordinary text) and one Send button that becomes
a labelled Stop (an outline Stop while a change waits, so the card's buttons lead).
A blocked Enter keeps the draft and says why. Escape closes the innermost layer
first (command menu, Commands, note form) and only then minimizes. The model chip
shows the chosen engine's avatar, or a route glyph for Automatic. On coarse pointers
the header buttons, the chip's remove button and every message control reach 44 px.
Enter sends and Shift+Enter adds a line, the assistant convention;
the Ctrl/⌘+Enter rule of the agent conversation slice covers room and direct-chat
composers only, so no exception is needed.

**VIS-5**: the mascot appears in the header, the empty state and beside Chatty's
messages; its only motion is a "thinking" pose while a request runs, and the live
activity line has a pulsing dot; reduced motion removes both. They are state
indicators, not decoration. The panel opens in 160 ms with no entry choreography. Reuse:
`MessageFrame` (new optional `muted`, `lead`, `meta`), `EngineAvatar` (model chip only; replies carry the mascot),
`ui/code-block`, `ui/button`, `Popover`, `DropdownMenu`; no new tokens. Applicable
rules: NAV-1/3, VIS-1/3/4/5, INT-4/5/6/8, ACC-1/2/3/4. No exception. Evidence:
`frontend/e2e/admin-chatty.spec.ts` (dock, overlay, sheet and 320 px reflow; no
tool names or JSON outside Technical details; typed name and inline 409; Not now
with a note; Stop; slash commands without a request; action buttons as inline
cards; Escape layering; focus on the note field; typed name kept across a minimize;
Axe light and dark) and design-review captures (1440/1920 docked, 1024 and 768
overlay, 390/320 phone, a touch phone, wide, loading, slash menu, model picker, note
form, approved, expired, long host name; light and dark) from
`e2e/admin-chatty-screens.spec.ts` (run only with `CHATTY_SCREENS_DIR`). Manual
screen-reader and IME checks were not performed.

### Chatty phase B: starters, mentions, entity cards (2026-11-29)

**Starters (INT-6, INT-8, VIS-4).** The empty conversation leads with the
Overview's "Needs you" rows, built by the server from the same rules (shared parity
fixture), with the same sentence and count; a zero or unreadable signal is not
offered and an unreadable one is named ("I couldn't read stopped sessions, so this may not
be everything."). States: loading ("Checking what needs you…"), rows ("3 things need
you."), clear, offline, and failed ("I couldn't check what needs you." with Check
again; the page questions still show). The clear state names its scope ("Your
Needs-you list is clear. Nothing from the Overview's checks is waiting on you…")
and is shown only when every signal answered; it never claims the page itself is
fine, since an offline host on the Hosts page is outside that list. It also needs at
least one signal actually read: when every signal is hidden (no permission, module
off) no check ran, and the panel keeps its plain greeting. Each row is one
button with a tone icon, a visible "Ask →" cue and the accessible name "Ask about:
<row>"; page questions follow as solid-bordered suggestion chips (follow-up
suggestions use the same chip). Disabled starters stay legible (ACC-2): muted
surface, no opacity, described by the lead that says why. Offline names the reason
once, in the lead, with the settings link. A `/status` or `@` pill adds to the
draft at the caret; it never replaces what was typed.

**Voice.** A warm, dry colleague: short sentences, first person, no exclamation
marks, no sparkles, no gradients ("3 things need you.", "I couldn't read stopped sessions,
so this may not be everything."). Phase C fixes the perspective (below). "Needs you" is the one verb
for operator attention.

**Mascot (VIS-5).** One pose source, the panel's, used by the header, the empty
state and the launcher; each pose has one meaning: `idle` (nothing running),
`thinking` (a request runs), `needs-you` (a change or a question waits for the
operator in a request), `done` (for a few seconds after a request ended with an
answer; not after Stop, a refusal or an unknown outcome) and `trouble` (no AI access,
or the last request failed or ended unknown). Starters with rows do not change the
pose. The header mascot is 28 px with heavier strokes below 32 px. Poses swap
static shapes with a cross-fade of at most 120 ms; reduced motion removes the fade
and the ponder. The launcher adds a shape per state: a filled dot while working, the
"!" badge when a change or question waits, a slashed ring when offline (VIS-4). It
reads `status.active`, so a request from another tab shows without opening the
conversation.

**Suggestion list (ACC-1, deviation from the APG combobox).** `/` commands and
`@` mentions share one list under the field. A textarea may not take
`role="combobox"` (ARIA in HTML; Axe `aria-allowed-role`), so the field keeps its
textbox role with `aria-autocomplete="list"`, `aria-controls` and
`aria-activedescendant` pointing into a `listbox` of `option`s; focus never leaves
the field and blur closes the list. Arrows move, Enter or Tab chooses (Shift+Tab
leaves the field), Escape dismisses, the nearest match comes first, and a footer
says when more matches exist (the keyboard hint is hidden on coarse pointers). How
to use the list is the field's description, read on focus; the composer's one
polite live line announces only counts and blocked sends, and the sr-only step
region beside `role="log"` is gone. Mentions become removable chips with a kind
icon and a "Kind: name" title (24 px remove button; on coarse pointers the button
itself is 44 px and the chip grows with it, ACC-3; no pseudo-element, so the hit area
never reaches over the neighbouring chip or the field, decided in phase C).

**Entity cards (INT-6 freshness rule).** Host, account and workflow-run cards are
a snapshot taken when the answer was written and are never refreshed in place. They
therefore show absolute times, not ticking relative ones: the time the shown state
was reported ("Last contact 12:01 PM GMT+1") and "As of <answer time>"; the link
opens the live page. They reuse the dashboard `UsageMeter` and the `formatTime` /
`formatDateTime` helpers (time alone on the answer's day, the full zoned time as
title and accessible label): kicker,
title, a status badge, at most six fields (a time field renders through the same
helpers) and up to three meters ("Near quota" in words from 80 %, VIS-4; see phase C). Labels stack under values below 18 rem of card width (the 320 px floor).

**Action-button cards (INT-3, INT-5).** The panel keeps each card's state by its
proposal, so a minimize keeps the open card, its check, the receipt and a half-typed
name. The card says "Change · checking" while the server checks; a check that did
not answer shows quiet "Check again" and "Close" instead of closing; the receipt
says "Done." once, with the time on the same line, because the title already names
the change; "Show the change" appears
only when there is something to show; "Not now" returns focus to the button, which
shows its open state with a chevron. An open action-button card does not change
the header caption or the pose: it is the operator's own open dialog, not a request
waiting on them, and the card itself says "Change · needs your OK".

Applicable rules: NAV-3, VIS-1/2/4/5, INT-3/4/5/6/7/8, ACC-1/2/3/4. Exception EX-3
(below). Evidence: `frontend/e2e/admin-chatty.spec.ts` (starters, mentions with
`@web01`, entity cards at 1440 and 390 with Axe, failed check, not-loaded send
reason, launcher from status, card state across a minimize) and the phase B captures
in `e2e/admin-chatty-screens.spec.ts` (b01–b35, all with reduced motion). Gaps:
manual screen-reader and IME checks were not performed; the starters do not cover
offline hosts because the Overview's Needs-you list does not (parity by design);
motion was reviewed in code, not in captures.

### Chatty phase C: history, the Chatty page, agent sessions (2026-11-30)

**One panel, two places (NAV-1, INT-3).** The Chatty page is `/admin/assistant`
(not `/admin/chatty`, the API). Its current conversation is the shell's one mounted
panel, moved into the page's conversation column; the page never mounts a second
conversation or event stream. There the panel is neither minimized nor modal
(also on phones), its header names it "Current conversation", and Widen, Minimize,
`C` and Escape-to-minimize do not apply; leaving the page returns it to its dock
in the state it had before. While the page shows an archived conversation the
panel stays closed and the launcher is not shown (it would open the current
conversation a second time; the directory's "Current" row leads there, and `C`
goes to it). The conversation keeps a left-aligned 75ch measure inside the
column; the 16rem directory scrolls on its own (the conversation slice), and below
`lg` the page shows the directory or one conversation with an "All conversations"
link back, which takes focus when a conversation opens. Below `lg` no row is
marked open until one is chosen.

**History (INT-4, INT-5, INT-8).** New chat archives; it never deletes. Delete is
named for what it does ("Delete conversation…", "Delete all conversations…") and
always confirms once: inline in the panel (the conversation's own confirmation
grammar), a named `ConfirmDialog` on the page. Each says that it cannot be undone
and what stays, in the same words (`DELETE_KEPT`: changes Chatty made, audit
records; and the unsent draft). The inline confirmation takes focus on "Keep it";
Escape or "Keep it" returns focus to the composer. After a delete on the page focus
moves to the directory heading and a status line announces it. Delete is the last
item of the More menu, alone after a separator. New chat asks only while a request
or change is running, because it stops that request, and names which (a change
waiting for the OK is not made). Days group by the last message ("Today",
"Earlier"); the current conversation carries its badge, not a group of its own.
Directory times never wrap. A failed list states the failure once, in the
directory; a missing archived conversation offers the current one. An archived conversation says
"Read-only." in a note above it and renders through the same timeline: links still
navigate, while suggestions, Retry, question options and confirm/danger buttons are
absent, not disabled, and a card that was waiting shows as closed.

**Perspective (voice rule).** Chatty speaks in the first person only where Chatty
itself talks: its messages and notices in the conversation, and the empty-state
greeting and starters ("I couldn't read stopped sessions…"). Console chrome around it
(header caption, composer hints, change-card copy, footnotes, buttons, launcher
labels, the Chatty page) names Chatty in the third person ("Chatty couldn't check
this one, so nothing changed."). A sentence never mixes the two.

**One icon per tone (VIS-4).** Across the panel and the page: success `Check`,
warning `CircleAlert`, danger `TriangleAlert`, info `Info`; a declined change
`Undo2`, a stopped request `Square` (`chatty/tones.ts`). An "outcome unknown"
receipt is a warning, a refused one a danger.

**Thresholds.** "Near quota" is 80 % everywhere words are used (the Overview's
Quota by engine, the accounts' state and Chatty's card meters; since 2026-12-04 it
is no longer a Needs-you row); the meter's colour
bands stay `UsageMeter`'s (70 % warning, 90 % danger), so an 85 % meter says "Near
quota" in warning text. The Needs-you list shows at most seven rows, one per
signal.

**Smaller rules.** A receipt's time sits apart from its sentence and never wraps.
Two facts in a card footer are separated by a gap, not a "·" that could hang at the
line end at 320 px. With no Needs-you rows, a signal that could not be read is its
own sentence under the greeting (above the fold at 320 px). The `/` list says how
many commands are below the list's fold while it scrolls. While a change waits for
the OK, the composer's Stop reads "Stop Chatty's request", so it is not mistaken for the
card's own confirm ("Stop Carolina"). A suggestion that would change something is worded as a request to Chatty ("Prepare a stop for Carolina"), never with a confirm button's label. A `/status` pill runs when a draft exists
and fills an empty draft otherwise. After a starter, focus returns to the composer
(on the phone sheet, its heading).

Applicable rules: NAV-1/3/4, VIS-1/3/4/5, INT-3/4/5/6/8, ACC-1/2/3/4. No exception.
Evidence: `frontend/e2e/admin-chatty.spec.ts` (New chat archives and keeps the draft,
Open full page moves the panel without a second stream, read-only archive, delete
one and all, directory-or-conversation at 390 and 320 px, the stop-session danger
card with the typed name, the agent-session answer without plumbing, Axe on the page
and the panel) and the phase C captures (`c01`–) in
`e2e/admin-chatty-screens.spec.ts`, stored under
`design-rounds/phase-c-round-N/`. Manual screen-reader and IME checks were not
performed.

### Room reactions, pins and search slice (2026-10-29)

`RoomConversation` adds reactions and pins to canonical room events and
`MessageSearch` adds a search sheet to the Agents directory header. Reaction chips are
buttons with `aria-pressed` and a spoken label ("👍 2 reactions, including
yours. Remove yours"); the picker is the shared `Popover` with eight quick picks. Pin and Unpin sit
in the message actions; a pinned strip under the room header opens a `Sheet` listing
pinned messages with "Show in conversation" (focuses the article) and Unpin. The pin
action is disabled with an explanation at the 20-pin limit. Toggle results come from
the server response, never an optimistic guess, and failures show inline (INT-5/6).
Search runs on submit only, shows scope, highlights with `<mark>`, states truncation
plainly and pages with "Search older messages". Applicable rules: NAV-3, VIS-1/4,
INT-2/5/6 and ACC-1/2/3/4. No exception. Automated checks (svelte-check, unit tests,
build) ran; browser, Axe, dark mode, 390 px and assistive-technology review were not
performed.

### Task-supervision slice (2026-10-27)

Settings owns the fleet supervisor switch. Agent details and the Settings incident
list share `SupervisorStatus`: wait reason, observed progress, attempt count, next
attempt, deadline and Pause recovery. Unknown/stale states remain explicit. The
switch reconciles an ambiguous save before permitting retry. Applicable rules:
NAV-1/3, INT-2/3/5/6/7/8 and ACC-1/3/4. No exception. Automated checks and browser
evidence are recorded with delivery; manual assistive-technology and independent
usability acceptance remain separate.


### Emulated quota slice (2026-11-01)

Usage limits (`/admin/limits`) extends the existing engine policy editor with an
emulation switch, duration, reaction and server-resume switch. Settings stay in
one vertical sequence with persistent labels and explicit save/error status.
Accounts and Overview identify synthetic readings and unavailable/stale states.
Messages delivery history shows held work and an explicit retry with inline errors.
Applicable rules: NAV-1/3, VIS-1/3/4, INT-2/3/5/6/7 and ACC-1/3/4.
No design exception.

### Topology group outlines and route evidence (2026-11-02)

The `/admin/agents` graph keeps its radial positions, equivalent list, keyboard
selection and project chat chips. An outline requires two visible agents in the
same project and exact local working directory; sharing a host or using different
worktrees is insufficient. Host grouping controls are removed and old saved modes
migrate to Same project + directory. Contours route around unrelated node bodies
and measured SVG labels and leave a gap between independent groups. Hide outlines
during motion. Unsupported geometry
keeps group access with an explicit status instead of a misleading partial outline.
The header, list, inspector and spoken node description identify missing parent
evidence without claiming a direct connection; retained offline records remain
distinguishable from active traffic. Applicable rules: VIS-1/3/4, INT-5/6/7,
ACC-1/3/4 and PERF-1. No exception.

Host-chat extension: the graph has a separate named Host group chats button group,
visible for host rooms with more than one member independently of cloud settings
and graph filters. Counts describe the full room and the existing `ScopeChat`
shows its members and handles sending, draft/error states and permissions. No host
outline is introduced. Applicable rules: VIS-1/3, INT-2/5/6/7, ACC-1/3/4. No exception.

### Workflow preparation workspace (2026-11-02)

Pending runs place preparation before report metadata. A 48rem form uses shared
controls, multiline string answers and follow-up questions, compact numeric fields,
and shared selects with explicit unset/false/zero distinctions. Request, answers,
follow-ups and agreements form one vertical sequence. The step indicator exposes
its current stage and completed stages without color alone. Summary review keeps
correction and confirmation distinct. Web approval reports a queued coordinator
message, never inferred execution; no coordinator and failed enqueue remain explicit.
Applicable rules: NAV-2/3, VIS-1/2/3/4/5, INT-2/3/5/6/7 and ACC-1/3/4.
No design exception. Chromium workflow E2E: 48 passing scenarios, including Axe,
320/390/1440px preparation layouts in light/dark, keyboard selection, retained drafts,
conflict recovery and queued-start feedback. Desktop/light and phone/dark screenshots
were visually inspected. Manual screen-reader, 400% browser zoom, virtual keyboard,
cross-browser review and field performance were not measured. Automated checks do
not certify usability.

### Admin/ops criteria slice (2026-11-05)

Shared table: body-size text, `tabular-nums` cells, an opaque sticky header with its
own rule, and a viewport-bounded `DataTable` region from 768 px up (focus kept clear
by scroll padding); size columns in Transfers and project Documents are right-aligned.
The Overview usage table already right-aligns its meter values and the hosts table
has no comparable numeric column. Search and filters of Accounts, Transfers,
External clients, Reports, project Reports and Documents, Projects, Git Director,
API keys, Secrets, Library lists and People live in the URL through
`UrlFilters`; Workflows already did. The API-key vendor switch stays in component
state. `Toolbar` offers “Clear filters” while a filter is active, and the Agents graph
toolbar uses the same label. Timestamps show the local zone; bare
`toLocaleString()` calls were replaced. Host FQDNs, report, transfer, memory,
conversation, session and publication IDs are monospace with a copy button; agent
addresses keep the full value in a tooltip and a copy button. Host deletion names
the host, requires the typed FQDN and reports failures in the dialog. `DraftGuard`
covers quotas, the Codex/Claude/Grok version sections, transfer limits, host
overrides, the card editor, the person dialog and the memory editor.
Applicable rules: NAV-4, VIS-2, INT-1/3/4/5/6, ACC-3. No design exception. Checks:
`npm run check` (svelte-check, node tests incl. `url-filters.test.ts` and the zoned
formatters). Sticky behaviour, focus under the sticky header, close confirmation in
overlays, URL round-trips with back/forward, both themes and 320 px still need a
browser pass; Playwright was not run.

### Tokens and slop-tells slice (2026-11-05)

Status colors: the host daemon dot uses `success`/`warning`/`destructive`, role badges
use `Badge` variants (new `danger`), and the Quick VM “all engines” glyph no longer
uses `violet-500`; no raw Tailwind palette step remains in components. The seven
inline copies of the uppercase label use `.section-label`. Topology graph labels are
12 px, inherit the app font and put `--persona-foreground` on engine codes; the
Memory Atlas green and amber were darkened to clear 3:1 on the light canvas, which
`tokens.contrast.test.ts` now enforces. Radius: `rounded` maps to `--radius-sm`;
cards, dialogs, popovers, menus, select lists, command lists, tooltips, toasts and
alerts are 6 px, menu items and close buttons 4 px; the portal composer and prompt
card lost their arbitrary radii. Tooltips and toasts use `shadow-pop`. Card, dialog
and sheet titles use `text-h2` (18 → 16 px); `PageShell`/`AuthShell` titles `text-h1`.
`SectionCard` and the security-levels panel use the type roles. `DialogContent`
takes a `size`; every ad-hoc dialog width was migrated. `utils/theme-colors.ts` was
unused and is deleted. Insecure-approval requests and the topology inspector's
disconnect list and owner report are divided rows instead of boxes inside a box.
Setup infrastructure checks show a Lucide icon plus “Passed”/“Failing”.
Remaining debt, not exceptions: page-level `rounded-md border` containers outside
`ui/`, the `shadow-sm` thumb of segmented controls (Accounts engine filter, Library
type switch, quick model defaults) and the topology zoom group's `shadow-sm` and
backdrop blur (the zoom group was closed in the slice below). Applicable rules: VIS-1/2/3/4/5, ACC-2. No design exception. Checks:
`npm run check` (svelte-check, node tests incl. the extended contrast test). Graph
label fit inside the engine and count circles, dialog widths, the smaller titles,
both themes and 320 px still need a browser pass; Playwright was not run.

### Design standard sync and slop gate (2026-11-05)

Section 4 gains the product identity the design guidelines ask for: register,
usage scene, signature, named palette with hex values for both themes, type
rationale, shell layout and already-rejected directions. Drift fixed: the
overline is 12 px, `text-h3` is folded into `text-h2` (same 16 px, no visual
change), 2 and 6 px are micro steps of the spacing scale and 10/14/20 px are
recorded debt. EX-2 records the single table density. `scripts/slop-grep.sh`
(adopted from the guidelines template and extended with this standard's token
rules) runs as `npm run slop` inside `npm run check`; accepted hits carry
`slop-ok: <reason>` (modal scrim blur, the sticky table-header rule, prose quote
and provenance rules, `@font-face`, brand and mascot artwork, reaction emoji,
tabindex=-1 focus targets). The topology zoom group and
the manual's copy button lost their decorative backdrop blur (opaque background,
no `shadow-sm`); the choice-card check mark drops `rounded-[1px]`; the Memory
Atlas scope chip uses `.section-label`. Applicable rules: GOV-1, VIS-1/2/3/5.
No new exception besides EX-2. Not adopted: the guidelines' per-state axe
Playwright template, which mocks a generic `/api/items` endpoint with German copy;
fitting it to `installFixtures` and the English `StateBlock` copy is a separate
change that must be run before it lands. Checks: `npm run check` (svelte-check,
node tests, slop gate). The zoom group and the copy button need a
browser pass in both themes; Playwright was not run.


### RTK command output filtering (2026-11-08)

Settings owns per-engine fleet defaults; host detail owns per-engine inheritance
and overrides with observed readiness. No new navigation hub. Applicable rules:
NAV-1/3, VIS-1/3/4/5, INT-2/3/5/6/7, ACC-1/3/4. Requested policy, effective
policy and dated readiness remain distinct. Save failures stay inline and
changes are labeled as applying to new launches. No design exception. Actual
browser and accessibility evidence is recorded separately at delivery.

### Full Slop remediation slice (2026-11-08)

Existing editors, conversations, lists and settings retain meaningful drafts,
show unknown reads explicitly, keep operation failures beside the task and
preserve filter history/reload state. Hooks retain independent command timeouts;
shared choice/select controls, provider-auth labels and engine status have
semantic selection and non-color cues. No surface or exception is added.
Applicable rules: NAV-3/4, VIS-1/4/5, INT-1/2/3/4/5/6/7/8, ACC-1/3/4.

### OAuth connector surfaces (2026-11-08)

`/admin/connectors` is the editable home for OAuth connector policy, individual grants and configuration-aware setup. Its authorization-request state is an authentication task inside the existing signed-in shell. It uses PageShell, Section and shared buttons; scopes remain visible, and switching access off revokes grants. Applicable rules: NAV-1–4, GOV-2, authentication/settings/setup patterns. Provider connection acceptance is reported separately from configuration readiness.

The optional public connector origin reuses the existing sign-in and `/admin/connectors` browser surfaces. It preserves role checks and parent-domain passkey scope; its setup guide must distinguish public certificate trust from fleet-local CA trust.

Connector setup presents a provider-specific, clearly labeled reference form with copyable values and a separate authorization and test step. Applicable rules: NAV-2/3, VIS-1/3/4, INT-5/6 and ACC-1/3/4. No design exception.

### Settings tabs redo (2026-11-12)

`/admin/settings` was one flat column of about twenty widgets with five save
idioms and no navigation. It is now one `Tabs` row (Hosts, Agents, Rollout &
tools, Retention) selected by `?group=`; every row keeps its anchor and a hash
opens the tab that holds it (`settings-anchors.ts`). It moves from `PageShell`
narrow to the standard 72rem workspace for the tab strip, with each tab’s content capped at 56rem so a label and its switch stay close; rows and override
badges fit beside their controls, so no width exception is registered. Applicable rules: NAV-1/3/4,
VIS-1, INT-2/3/5/7, ACC-1/3/4. Scope is shown per row ("N hosts override" links
to Hosts); failures render at the control, never toast-only; a missing
capability is named in place instead of hiding the row; destructive or
fleet-wide rollout actions are confirmed with a button that names the action.
The agent supervisor shows its switch only; per-agent incidents stay on the
Agents graph. No design exception.


### Native speech input settings (2026-11-12)

Settings Rollout includes the global speech input default and per-engine inheritance. Requested policy and native capability limitations are displayed separately. Reuses Section and Select. Applicable rules: VIS-1/3, INT-3/5/6, ACC-1/3/4. No new surface or exception.

### Readable conversations and one Send action (revised 2026-11-25)

Direct and shared web conversations share MessageFrame, MessageContent, ReplyQuote and MessageActions: named sender, visible local time with exact zoned accessible timestamp, a 75ch reading measure and 14px body text. Render the full message inline. Separate contributions with spacing and a muted background for the operator. The desktop directory (`clamp(min(20rem, 45%), 26vw, 26rem)` on Agents since 2026-11-30; 16rem on the Chatty page) and the transcript scroll independently. Narrow layouts show either directory or conversation. Attachments and media capture share one composer action. Full-message copying retains original text, attachments stay visible, and current questions/approval/error surfaces stay expanded. Reply quotes show source text and focus loaded originals. Secondary actions use More; existing reactions and delivery failures remain visible. Background refreshes preserve reading position.

Shared composers default to To: Everyone, one Send action, with individual recipients and posting without replies in a labeled selector. Beside the selector, the checkbox "Deliver during the current turn" (off by default, disabled for a post without requested replies, kept per room) sends the question `immediate`; its explanation shows only while it is on. Reply chooses an agent author, otherwise Everyone. Direct chats have a fixed visible recipient. Both use Ctrl/⌘+Enter to send and Enter for a newline. No API default changes. Applicable rules: NAV-3, VIS-1/2/3/4, INT-3/5/6/7/8, ACC-1/2/3/4. No exception. Verification evidence and manual acceptance limits are recorded with delivery.

### Agents inbox and conversation (2026-11-30)

The web chat rebuild (packages WA0–WA8, port of the Android 1.0 Inbox). It replaces
the 2026-11-25 directory width and the Remote sessions view; "Readable conversations"
above stays in force for message rendering and composers.

- **AGT-1 One list (NAV-1, INT-1).** `/admin/agents` has one view switch, **Chats · Graph**. Chats is one list: **Needs you**, **Working**, **Ready** under Current (live agents, sleeping daemon conversations, live rooms), and **Recent** for offline and ended conversations and closed rooms. Ready also holds busy, paused and sleeping rows; their state word says which. Current/Recent is a `SegmentedControl` labelled "Show conversations", a filter, not a second view switch. No History chip, no room-kind groups, no status-icon badges on avatars. Daemon (remote) sessions are ordinary rows; there is no Remote sessions view (`?view=remote` and `?host=<id>` links land on the list or open Start agent for the host).
- **AGT-2 Needs you (VIS-4, INT-7).** The server's `needs_operator` decides membership; the client never re-derives it from prompts or notices. Order: blocker, question (plan variant "Plan waiting for approval"), not sent, notice, attention. The server no longer lists an `important` notice (task supervision housekeeping, which offered no action; 2026-12-01), so `notice` survives only for compatibility. An open notice offers **Mark resolved** on its message in the conversation (a visible text action beside Reply, `agent_portal.manage`), shown only while the session's `notices` still lists it. The section uses the warning tone, never red. An offline agent with an open question is not in Needs you; it leads Recent with "Open question". "Nothing needs you" appears only after a current read over a live link and without a search hiding rows. The same rule (`countNeedsOperator`, server `needsOperatorListed`) feeds Overview, the Agents rail and tab badge and Chatty's starter (`api/test/fixtures/needs-you-parity.json`).
- **AGT-3 One state word (VIS-4, ACC-1).** Every row (Needs you and not-sent rows too: visible unless Ready, always in the accessible name) and the conversation header say one state word from `docs/contracts/agent-states.json` (Working 2m, Ready, Busy · messages wait, Paused · can't take messages, Sleeping · wakes on message, Offline, Ended); colour is never the only cue. Infrastructure (receiver, relay, heartbeat) lives in the Agent info sheet, not in the header.
- **AGT-4 Inline answers (INT-2, ACC-3).** A question row with one to three choices (answer mode not text-only) shows them as buttons in the row (36 px, 44 px on coarse pointers) under the whole question, never under a cut one; a question longer than 280 characters is answered in the conversation. After an inline answer focus stays on the row. More choices or a text answer open the conversation. A busy agent's choices wait ("Answer when <agent> is ready"); a refused answer stays beside the row.
- **AGT-5 Decision bar (INT-8, ACC-1).** An open question, blocker or plan sits in one region labelled "Question" above the composer: attention tone, long text clamped with "Show the whole question", choices, **Type answer**, and **Approve plan** for a plan-mode daemon session. A viewer without transcript access sees that a question is open, without its text or controls. The conversation has exactly one polite live region.
- **AGT-6 Sending never locks (INT-5, INT-7).** Busy agents take messages; the delivery line under an own message says the server's word and reason ("Waiting · agent busy", with **Withdraw** while it is queued). Staleness and reconnecting never block the composer. The one exception is a buttons-only question: the composer says "Choose an answer above" and drops the send shortcut hint. A send the server refused for good stays as "Not sent" with Edit and Discard, and Discard offers an inline Undo instead of a toast.
- **AGT-7 Daemon rows (INT-4, INT-5).** A sleeping daemon conversation is Ready and shows "Waking agent…" after a message. An ended one with a native transcript offers **Continue** ("Starts the session again on <host>"), text only. A conversation that is no longer listed keeps its URL and says so in the pane. `?remote=<id>` is the canonical link of a daemon conversation. **Start agent** is one sheet (host, engine, title, instruction, a collapsed working directory, plan first); the host page links to it as "Start agent on this host".
- **AGT-8 One stop dialog (INT-4).** **Stop agent…** sits in the conversation's More menu (with Agent info, Open host, Connection details). `StopAgentDialog` names the session and host once, in its description, puts **Force end (record only)** after Cancel and Stop, and has four phases: confirm, pending (both buttons disabled), result (a server that does not confirm stopping is a warning, not a success), error (inside the dialog, focus on Cancel, Try again).
- **AGT-9 Rooms (INT-8).** The room header shows "N of M online · K working" from server counters (live working members from the agent snapshot win) and opens the members sheet; each member has one state word. Under an own message a summary ("2 of 3 answered · 1 working") expands to the `room_recipient` words. A passive warning says "Nobody you ask is online right now"; it never blocks sending.
- **AGT-11 Standing agent (INT-2, INT-3, INT-5).** The Agent info sheet of a daemon conversation (not a stand-in) has one labelled **Standing agent** switch with a help sentence (`aria-describedby`) that names what it does, says that Stop ends only the current turn while the switch is on, and says "Changes save immediately". The switch shows the confirmed server value (`standingName`), is disabled while saving with a "Saving…" status beside it, and a refusal (name taken, no transcript yet) stays beside the switch as an alert. Without `agent_messaging.manage` the switch is disabled and the sheet says why. A standing conversation in a closed, failed or unknown session is Sleeping · wakes on message, not Ended (2026-12-08).
- **AGT-10 Layout (ACC-4).** Desktop directory `clamp(min(20rem, 45%), 26vw, 26rem)` beside the conversation (the 45 % cap keeps the conversation readable at 200 % text); each scrolls on its own. Below `lg` the page shows the list or one conversation. The workspace keeps a 36rem minimum height (it grows with the text): below it the page scrolls as a document, so large text never leaves the rows or the composer without room. Local unread dots for direct chats are a per-browser convenience (`localStorage`, guarded), server counters for rooms.

Design round 2026-11-30 (WA8): captures of the list and an open conversation with a question at 1440, 1024, 390 and 320 px, light and dark, 100 % and 200 % text (`AGENTS_DESIGN_SHOTS=<dir>` runs them in `admin-agents-inbox.spec.ts`), plus the More menu, Stop dialog, Recent, empty, error and long-question states (1440 light/dark, 390 light) and the room conversation with its participants sheet (`admin-room-chats.spec.ts`); Axe without serious or critical findings on each (every finding exported beside its capture as `.axe.json`), reachability of the first Needs you row, both choices and the composer asserted at every width and text size, and a keyboard walk in the same spec (list → inline Approve → focus stays on the row → Enter opens the conversation with focus on its heading → decision bar → More → Stop agent… → dialog with focus on Cancel, then Stop, then Force end → Escape returns focus to More). Fixed in the round: at 200 % text the 20rem directory minimum squeezed the conversation to about 180 px (now `clamp(min(20rem, 45%), 26vw, 26rem)`); the Stop dialog opened with focus on "Force end (record only)" (now Cancel); the directory search was named "Find a client" against its "Find a conversation" placeholder; Search and New conversation now wrap together. From the Fleet Advisor slop review (5 P1, 14 P2): inline choices only under the whole question; Needs you rows carry the state word; the page scrolls from a 36rem workspace minimum so large text keeps the rows and composer reachable; the conversation header wraps as a whole instead of breaking the name; Force end follows Cancel and Stop; the remaining "client" wording, the back button ("Back to conversations" in both headers), the Participants trigger name, the Recent hint, raw engine and reboot values, unstyled reply and reboot buttons and the buttons-only composer copy. Known: 320 px at 200 % text (a 160 px layout, below the WCAG 1.4.10 bar) still scrolls sideways, and the app shell's px breakpoints keep the full rail and the two-column grid at 1024 px with 200 % text, where the conversation column is about 140 px wide and the name breaks inside the word (a container-based switch to the one-column layout is the fix). Applicable rules: NAV-1/3, VIS-1/4/5, INT-1/2/4/5/7/8, ACC-1/3/4. No exception. A manual screen-reader pass and a reviewer other than the author are still pending (section 9).

### Sidebar and top bar Slop corrections (2026-11-16)

The header keeps a 48px minimum rather than a fixed height: breadcrumbs flow as
inline text, and status/actions wrap when they need another row. Long current
locations remain readable without hover. Ordinary short locations retain the
compact single-row header. Sidebar labels and account names wrap; the compact
rail and utility icons use keyboard-visible tooltips. Shared Tooltip content has
an explicit tooltip role. Appearance uses checked menu radio items and a durable
inline failure/retry message after optimistic-theme rollback. Report counts are
hidden when the read capability is absent. The main skip-link target has a
focus-visible ring. Existing route groups, palette and destinations stay intact.
Applicable rules: NAV-1/2/3, VIS-1/2/3/4, INT-3/5/6/7, ACC-1/2/3/4.
No exception.


### Operational engine visibility (2026-11-17)

Overview's Provider, Engines and Runner tabs display enabled engines. Account
counts name that scope; retained accounts remain discoverable through Accounts,
and engine switches through Engines. All-disabled panels explain the state and
keep a Configure engines route. Unknown engine state preserves prior fallback
behavior, and existing shared live invalidation updates the operational view.
Applicable rules: NAV-1/3, VIS-1, INT-6/7 and ACC-1/3/4. No new surface or design
exception. A17 passed the canonical frontend check (1,101 unit tests, zero
errors and one existing warning) and all 16 focused Dashboard browser cases,
including the existing five responsive/theme views and Axe assertions. Manual
inspection accepted four desktop/phone screenshots: enabled providers in dark
mode and disabled Grok in light mode. The complete browser/cross-browser suites
were not run for this slice; served Slop/full Advisor remains a release step.

### Native JSON operation feedback (2026-11-18)

Native settings and Codex profiles identify validation and saving in the existing
polite status beside their controls. The active button and editor expose busy
state, duplicate actions stay disabled, and failed attempts retain their draft
for correction and retry. Applicable rules: INT-3/5 and ACC-1/3/4. No new surface
or exception. Unchanged query refreshes retain explicit previews; changed saved
revisions/settings invalidate the old preview while refreshing a clean editor.
The canonical frontend check passed 1,101 tests; both affected browser specs
passed all 41 cases, including delayed operations, keyboard activation, retained
draft retry and unchanged/revised settings. Five scoped Axe reports have no
violations or incomplete rules. Served review and runtime evidence is recorded
in the feedback audit separately from the source change.

### Navigation, Overview and app shell (2026-11-20)

The nine hubs stay; their pages now appear as indented children of the active
hub in the sidebar and beneath each hub in the mobile Menu, and `HubTabs` with
its six hub layouts is gone. URLs and legacy redirects are unchanged. A page
keeps at most one peer row of its own, which makes the NAV-4 claims of the
Settings tabs redo and of the Engines engine tabs true. Connectors and External
clients moved from Coordination to Access & Settings (route groups only).
Labels follow their task: Messaging, Wake-ups (`/schedules`), Git merges,
Shared files, Activity › Feedback (`/reports`) and project Design review; old
names remain palette keywords. Overview opens with Needs you (UX-30): pending
access approvals, open temporary-access windows, unclaimed feedback, agents
waiting for an answer, accounts needing attention or near quota and a failed
verification runner, each counted with the owning page's helper and linked to
it. The top-bar access count reads the fleet-wide summary on every page, and the
access-approval deep link opens on a direct load. Agents has one view switch and
one engine filter, with History as a chip. Host detail names the host in its
breadcrumb; back buttons that repeated the breadcrumb are gone. The palette
hides switched-off engines' views and finds Settings rows by alias. Chatty is
English, and its launcher docks into the mobile tab bar so it no longer covers
the last row. Applicable rules: NAV-1/2/3/4, VIS-1/3/4, INT-1/5/6/7 and
ACC-1/3/4. No exception.

### Drain overdrive (2026-12-09)

The drain dialog on Accounts gains an "Overdrive: drain into the reserve" `Checkbox` with its consequence as a hint. It appears only for an account that keeps a reserve. With overdrive on, a target above the normal maximum shows a destructive notice naming the reserve range ("Overdrive zone: 91–100% is the reserve you keep for yourself"). The submit button turns `destructive` and names the action ("Start overdrive drain" / "Save overdrive drain"). The badge says "Draining (overdrive)" and its detail names the suspended reserve. The reserve editor keeps the configured value. This is no colour ramp on a meter (VIS-4 concerns the limit slider): the red marks a consequence the operator chose, as INT-4 asks for a fleet-wide risky action. Rules checked: INT-2/4/5, VIS-1/4, ACC-1/3 (checkbox labelled, hint by `aria-describedby`, notice `role="status"`). No exception. Checks: `npm run check`, unit tests for the badge and the reserve helpers. Not run: screenshots, screen reader.

### Missing owner on People (2026-12-12)

People shows one warning `Alert` (`role="status"`) under the toolbar while no active account has the Owner role. It says what is missing without an owner (agents follow only the owner's room messages) and what to do: edit a person and choose Owner, or, without `users.manage`, that an admin can. It goes away with the next roster read. No new component or token. Rules checked: VIS-4 (the state is in words), INT-1 (the missing capability is named), INT-7. No exception. Checks: `npm run check`, Playwright `admin-session-boundary`. Not run: other browsers, screen-reader checks.

### Sign-in step choice (2026-12-12)

The server no longer says which way of signing in a username has, so the page cannot know it either. Once anybody has a passkey, **Continue** leads every username to the passkey step (to the password step if the browser has no passkeys). That step gains an outline button **Use your password instead**, the counterpart of **Use a passkey instead**; focus moves to the field. A refused address reads "Too many attempts from your address. Try again in N minutes." in the existing error alert. No new component or token. Rules checked: ACC-5 (passkey, password and recovery paths stay reachable; errors reveal no account), INT-7 (the limit names the wait), ACC-1 (axe on the passkey step is clean). No exception. Checks: `npm run check`, Playwright `admin-auth-screens` and `admin-session-boundary`. Not run: other browsers, screen-reader checks.

### Claude account-move dialog (2026-12-11)

Engines → Claude → Advanced gains one `TogglePolicy` row below Auto-compact, "Switch Claude accounts without asking", with its consequence in the help line and the privacy trade-off and version note behind "More". It reuses the shared row, `Switch` and status line (loading, saving, saved, load and save errors with retry); a missing `settings.manage` disables the switch. It has no `policy-terms` entry because it lives on the Engines page, not under Settings. No new component, token or surface. Rules checked: INT-2 (persistent label tied to the switch, help beside it), INT-5 (status beside the control), ACC-1 (native switch role, keyboard operable). No exception. Checks: `npm run check` (svelte-check, unit tests, slop grep). Not run: screenshots, contrast tooling, screen reader.

### Claude auto-compact choice (2026-12-09)

Engines → Claude → Advanced gains an "Auto-compact" block below the Claude client settings: three `ChoiceCard` radios (Auto for every model, Per model, Leave to each user), each with its consequence as the description. Per model adds one `SimpleSelect` per Claude model (Auto, 200k–900k, 1M). There is an explicit Save with `SaveState`, which keeps the draft on failure. A missing `settings.manage` is named in place, and a load failure renders at the block. Rules checked: INT-2/3/5, VIS-1, ACC-1/3 (radiogroup named by the heading, each select labelled by its model row). No exception. Checks: `npm run check` (svelte-check, unit tests, slop grep). Not run: screenshots, contrast tooling, screen reader.

### Pausing sessions for a switch (2026-11-27)

The distribution policy form on Accounts gains one block for engines that switch live (Claude), below the mode-dependent fields and separated by a rule: a labelled `Switch` "Pause sessions for a switch" with its consequence as persistent help text, and, while it is on, two number `FormField`s (wait for a natural gap, hold at most) with their bounds in the hint. It is not a third `ChoiceCard` group because it is independent of Mode and Strategy and applies in both modes; the save sends it in both. The block is hidden when the server sends no `pause` field. Active scopes keep their five columns: the Pending switch cell adds the request's age (`Timestamp`) and one caption line from `scopePauseStatus` (`accounts/account-policy.ts`): sessions paused of sessions asked, why the scope cannot be paused, or how the last attempt ended with the next attempt as a `Timestamp`. The line is plain text in muted tone, foreground tone when a pending switch cannot be paused for; no colour carries meaning on its own (VIS-4). The switch dialog and its toast no longer promise "never mid-turn". No new component, token or surface. Rules checked: INT-2 (persistent labels, hint and error beside each field, bounds from the server contract, `aria-labelledby`/`aria-describedby` on the switch), INT-3 (explicit Save unchanged; durations are sent only while pausing is on, so a hidden half-edited field cannot fail the save), INT-5 (status beside the scope it concerns), INT-6 (both times through `Timestamp`), INT-7 (a server without pause rounds renders the previous cell unchanged), ACC-1 (native switch role, keyboard operable), ACC-4 (no horizontal page scroll at 320 px; the action button no longer wraps). Evidence: `frontend/e2e/admin-accounts.spec.ts` "pausing sessions for a switch…" at desktop width and 320 px, `account-policy.test.ts`, `npm run check` (svelte-check, 1082 node tests, slop gate).

### Policy cards and the limit slider (2026-11-26)

Operator feedback: two number fields for the soft and hard limit, and segmented buttons whose meaning only appeared after a click, made the distribution policy form feel like a settings dump. Mode and Strategy are now `ChoiceCard` radio groups (`role="radiogroup"`, arrow keys move the choice). Each card carries its consequence as its description, so the options can be compared before choosing, and the one explanation sentence below each control is gone. The form widens to `max-w-3xl` for the three strategy cards (one column below `md`). The two limits share one new `ui/slider` `RangeSlider`: two thumbs on one track over the bits-ui multiple slider, so the soft limit can never pass the hard one. The track is solid up to the soft limit, lighter between the limits (the reserve) and plain beyond, with no colour ramp (VIS-4). A 50–100 % scale sits under the track, and the current values are read out next to the label. `ceilingsFrom` keeps the server's bounds: whole percent, soft at most 99, hard never below soft. Thumbs are 20 px dots with a 36 px hit area (ACC-3) and the shared `focus-visible` ring. Each thumb is a named `role="slider"` with percent value text, and the keyboard moves it by one step, ten with Page keys, or to the ends with Home/End (ACC-1). Band stays a `SegmentedControl`. Rules checked: INT-2 (persistent group label, hint and readout; validation unchanged, errors shown beside the slider), INT-3 (explicit Save, only the fields the chosen mode and strategy show are sent), VIS-1/4/5, ACC-1/3. No exception. Checks: `npm run check`, unit tests for `ceilingsFrom`, `admin-accounts.spec.ts` (cards, keyboard and pointer on both thumbs, the 99 % cap, payloads), light/dark at 1440 px and 390 px screenshots. Not run: contrast tooling and screen-reader checks.

### Expiring quota in collapsed engine groups (2026-11-26)

Operator question: with several accounts resetting on different weekdays, the collapsed group's averages (and its averaged period marker) cannot show which account is about to lose unused quota. Below the pool meters the group now adds one caption line, "Expires at the next reset: 86% of <account>", from `expiringAtNextReset` (`dashboard/account-usage.ts`): the account(s) whose weekly window (Grok: reported period) resets first, resets within an hour counted together, each with its unused share. The number is emphasised in foreground text, the line itself stays muted and is never warning-toned: losing quota at a reset is information, not a fault (VIS-4). Unmeasured accounts are left out rather than counted as unused, and the line is hidden when nothing would be lost (INT-6). The reset time stays in the Reset column. Rules checked: VIS-4/5, INT-6, ACC-4 (the caption wraps). No exception. Checks: unit tests for the helper, `admin-console.spec.ts` Overview group test. Not run: contrast and screen-reader checks. **Superseded 2026-11-28** by the server's quota pace ("Quota pace on Overview and Accounts" below): the caption now reads "Expires at the next reset at the current pace: …" from the server's simulated waste (`waste.by_account`), up to the routing ceiling rather than 100 − used, and `expiringAtNextReset` and its tests are gone.

### Model tier board (2026-11-26)

Operator request: model tiers were fixed in code; the operator wants to arrange them in the console by drag and drop. Settings → Agents gains a "Model tiers" section (`ModelTierBoard`, `#model-tiers`): the five fixed levels are rows (a tier list), each with its typical work, and every non-retired registry model is a chip in the row of its effective tier, in engine and registry order. A chip names the model and its engine in words (the engine dot is decorative; VIS-4) and says "default Tier n" when the operator placed it away from the registry. Dragging a chip onto another row moves it; every chip also has a labelled menu ("Move to" Tier n, "Reset to default") as the non-drag path for keyboard, touch and screen readers (ACC-1, like the project board). Moves are a draft until "Save tiers" (INT-3); a moved chip is outlined and says "unsaved, was Tier n", `SaveState` and `DraftGuard` cover the rest, and "Discard changes" and "Reset all to defaults" are explicit. Models of an engine switched off fleet-wide are hidden with the shared `HiddenEngineNote` (INT-1) but stay in the draft, so a save never drops their placement. Without `settings.manage` the board is read-only: no grips, menus or buttons, and the missing capability is named. Rows stack below `sm` and chips wrap (ACC-4). The project board's `BoardCard` "Move to" menu uses a `DropdownMenu.Label` without a `Group`, which bits-ui rejects at open; this board wraps its label in a `Group`. The card menu was fixed the same way on 2026-11-26 (`BoardCard` wraps its label and targets in a `Group`; `e2e/admin-project-board.spec.ts`). Rules checked: NAV-4, VIS-4/5, INT-1/3/6, ACC-1/4. No new exception. Checks: `npm run check`, `e2e/admin-model-tiers.spec.ts` (drag, menu by keyboard, discard, reset, hidden engine kept in the save, read-only at 320 px). Not run: browser sweep (`admin-design.spec.ts`), contrast and screen-reader checks.

### Pool meters in collapsed engine groups and framed segmented controls (2026-11-26)

Operator feedback: a collapsed engine group on the Overview's Provider usage table showed only a text line, so how heavily an engine was used could not be read at a glance like an account. `AccountGroupRow` gains a `trailing` snippet. Given one, the header is a row in the table's own columns instead of one spanning cell. The Account column holds the toggle (engine, account count), the Status column the pool state `Badge` and the session total. The caller's cells follow: on the Overview the same inline `UsageMeter`s as an account row (`poolQuotaRows`: per window the mean of the usable accounts that report it, a passed reset or missing reading left out as in the server's pool score; the marker is the mean elapsed period), the first reset in the pool and the oldest reading behind the mean. The meters use the account colour thresholds: the mean is the pool's load, so one busy account is already diluted (this supersedes "never warning-toned" below, which described the text average). A coverage note appears only when a usable account has no current reading (INT-6). Least used and the policy are details: they follow on expanding and on Accounts, which keeps the spanning header. `SegmentedControl` is `w-fit` with the Tabs track recipe (border, `bg-muted/60`) and a raised active option (`bg-card`, shadow, border ring), so in a form grid it no longer stretches into an empty bar. The policy form's dwell width moved from the field to the input, so its hint uses the form width. Rules checked: VIS-1/4/5 (tokens only; state still in words), INT-6 (an unmeasured account is not zero; coverage named), ACC-1 (one labelled toggle with `aria-expanded`; meters keep their labels and value text), ACC-4 (reflow keeps the "Next reset in" and "Updated" captions). The same commit makes `UrlFilters` compare the URL by value, not spelling: a link with a literal comma (`?open=codex,claude`) was rewritten to `%2C` during the first mount, before SvelteKit's root existed, and left the page on "Loading". No new exception. Checked: `npm run check`; the full Playwright suite in Chromium (561 passed; the one failure, the route inventory missing the project changelog pages, also fails at the base commit); light/dark screenshots at 1440 px and 390 px. Not run: other browsers, contrast tooling and screen-reader checks.

### Expiring-first strategy option (2026-11-26)

The distribution policy form on Accounts (next record) gains a third Strategy option, "Expiring first" (`reset_aware`). It is one more button in the existing `SegmentedControl`, which wraps at narrow widths like the three-option Band control; the soft and hard limit fields of Exhaust are reused, and the one-line explanation under the control now comes from the same option list as the labels (`STRATEGY_OPTIONS`). No new component, token or surface. Rules checked by source inspection: INT-2 (the same persistent labels, hints and submission-time validation for the limits), INT-3 (unchanged explicit save; only the fields the chosen strategy shows are sent), VIS-1/VIS-5, ACC-1 (native buttons with `aria-pressed`; the hint is a `title`, the instruction itself is the visible sentence). No exception. Not run: the browser sweep, contrast and 320 px checks.

### Account policy and live scopes (2026-11-26)

Accounts gains a per-engine distribution policy form and, for Claude, a list of active scopes with a "Switch to…" dialog. Both are flat `Section`s (VIS-5, no nested cards), reuse `SegmentedControl`, `FormField`, `SaveState` and `DraftGuard`, and use the shared `SimpleSelect` (INT-2). Rules checked: INT-2 (persistent labels, hint and error text beside each number field, submission-time validation), INT-3 (explicit Save, pending/saved/failed state, the draft survives a refresh and a failed save), INT-4 (the switch dialog names host and consequence, "Request switch" action), INT-5 (failure beside the task plus toast), INT-6 (`Timestamp` for the bind time), INT-7 (loading, error with retry, empty and denied states through `DataTable`/`StateBlock`), VIS-1 (no page-local colors), ACC-1/ACC-4 (native fieldset/labels, `DataTable reflow`). No new exception. Not run: the browser sweep (`admin-design.spec.ts`), contrast and 320 px checks.

### Pool-aware quota state and engine groups (2026-11-26)

Overview, Accounts and Engines judge an engine with more than one usable (enabled and verified) account as a pool, matching what agents are advised (`poolRecommendation`): "near quota" totals and the Needs you row count an engine's high accounts only when none of its usable accounts has headroom. The score comes from the server (`GET /admin/accounts` `pool`, shared with live switching); single-account engines keep the per-account rule. Account rows keep "Near quota" and add "Other accounts have headroom" when the pool covers them.

Accounts and the Overview's Provider usage table show an engine with several accounts as one group: `AccountGroupRow`, a tinted header row spanning the table (sibling rows, never a nested table; VIS-5, no card), followed by the engine's account rows, indented. Single-account engines stay one row. The header's toggle is a labelled `button` with `aria-expanded`, separate from any link (INT-1, ACC-1). It leads with the state as a `Badge` whose words carry the meaning (VIS-4): attention first, then "No usable account", "Pool near quota" only for a whole pool, otherwise "OK". Then the least-used account and the average short/weekly window with its coverage ("1 of 2 reporting"; INT-6, an unmeasured account is not zero; the average is never warning-toned, because one busy account is not the pool), and for Claude the policy mode and strategy. Groups start collapsed; the expanded engines live in the URL (`?open=`; on Accounts in the page's `UrlFilters`, excluded from "Clear filters" and the count; on the Overview the tab switch keeps it). On Accounts a search or engine filter holds every group open (the toggle is inert and says why), header aggregates always describe the whole engine, and a group without a matching row is left out so "No matches" still appears (NAV-4). An account still carrying the server's default name is shown by its e-mail, else "Claude account #1", so a row never reads like a provider heading; Rename keeps the stored name. Rules checked: NAV-1/4, VIS-1/4/5, INT-1/6/7, ACC-1/4 (reflow: the header becomes a block like any row). No new exception. Not run: browser sweep (`admin-design.spec.ts`), contrast, 320 px and screen-reader checks.

### App shell consistency (2026-11-26)

Operator feedback: the top bar mixed four control shapes and heights (a 20 px live pill beside 36 px tinted chips, a bordered search field and a borderless appearance icon), and the healthy live state and the appearance switch were permanently visible. The sidebar brand row (about 53 px) missed the 48 px header rule. The active hub carried an edge bar beside a second filled row, and the account box stacked a bordered name button over three unlabeled icons (Manual, Account, Shortcuts). Now every top-bar control is 36 px with a 16 px glyph, and status chips (degraded live updates, open temporary access, unhandled reports) share one recipe and differ only in tone. The search trigger stays rightmost, and a connected live transport is announced through a polite status region instead of a chip. A connecting or disconnected chip appears only after 1.5 s, so a page load or a quick reconnect does not flash one; disabled updates show at once. The appearance radio group moved into the account menu; its save failure stays in the full-width header (INT-5). Rail rows share one geometry, the current page is the one filled row and the brand row is 48 px. The three utility icons became labeled account-menu items, and `?`, Cmd/Ctrl-K and the palette commands are unchanged. The rail now carries the dark-theme status pairs in both themes, so the temporary-access request row is no longer a pale light-theme box on navy (`tokens.contrast.test.ts` checks the rail pairs in both modes). The per-host access chip reads "1 temporary access window open". Applicable rules: NAV-1/2/3/4, VIS-1/2/3/4/5, INT-5/6/7, ACC-1/2/3/4. No exception. Checked: `npm run check` and the full Playwright suite in Chromium. Its 20 failures also fail at the base commit: the `/accounts` effect loop, which also breaks the deep-link sweep, and the route inventory, which misses the project changelog pages. Not run: other browsers, a screen reader and 400 % zoom.

### Provider keys and the API source (2026-11-26)

A gateway API can now be answered by the operator's own provider API keys (source "API key") instead of a subscription engine ("Subscription"). Providers gains **Provider keys** (`/admin/provider-keys`, after Accounts in `nav.ts`) for those keys. They are neither the gateway keys under Access → API keys nor subscription logins: `SeedAuthPanel` stays the only upload UI for subscription/host auth. The page is built from `GET /admin/provider-keys` alone. Each provider (OpenAI, Anthropic, xAI, Moonshot AI) whose engine is switched on gets one `Section` with a `DataTable reflow` in failover order; the others are hidden and counted by `HiddenEngineNote` (INT-1). The columns are:

- the order, with "Move … up/down" buttons as the non-drag path (ACC-1);
- the name;
- the key hint in mono;
- the endpoint (provider default or custom base URL);
- the status in words: Active/Paused plus Verified, Rejected, Unchecked or Check failed, with the provider's reason and a `Timestamp` (VIS-4, INT-6);
- last used and last error.

`RowActions` verifies, pauses or resumes, edits and deletes a key. `ProviderKeyDialog` has these fields:

- the provider (`SimpleSelect`);
- the name;
- a write-only key field (`type=password`, `autocomplete=new-password`, never prefilled or echoed, cleared after a save);
- an optional base URL with the provider default as placeholder.

Server rejections land beside their field (INT-2). `DraftGuard` and a discard confirmation cover the draft (INT-3). Saving does not verify on the server, so the dialog chains the verification and shows its verdict. "Verify again" never re-submits the key, and an edit sends only the changed fields.

Deleting a key, and pausing the last usable key of an API on API key, use `ConfirmDialog`. It names the key and the failover consequence: the next key takes over, or the API answers 503 (INT-4). Action failures stay beside the provider's table (INT-5). Loading, denied, error and stale-refresh states use `StateBlock` (INT-7). Without `keys.manage` the page is read-only and names the capability.

On API keys, the Exposed APIs table gains a Source column (`SimpleSelect`):

- Switching to API key opens a `ConfirmDialog` that names the provider account billed and what stops applying. It cannot be confirmed without a usable key and links to Provider keys, and a server refusal (409) stays in the dialog. Switching back to Subscription is immediate.
- Under API key, the default-engine select is disabled with "Not used with API key".
- "No usable … key" is a warning badge linked to that provider's section.

The table now reflows below 640 px with visible cell labels (ACC-4), and the Endpoints summary judges an API on API key by its provider keys. The new-key dialog adds "Answered by" (API default, Subscription, Provider API key); a Provider API key pin sends no engine. The key list marks pins with a badge.

Rules checked: NAV-1/2/3/4, VIS-1/4/5, INT-1/2/3/4/5/6/7, ACC-1/3/4. No new exception.

Checked:

- `npm run check`: 0 errors, plus the one known warning in `CommunicatorApiSection.svelte`; 1077 node tests pass.
- `e2e/admin-provider-keys.spec.ts` (17 tests: states, read-only, engine off, 320 px, the dialog, reorder, delete and pause confirmations, the verify verdict, Axe).
- Seven new tests in `e2e/admin-api-access.spec.ts` (the Source column including 320 px reflow, and "Answered by").
- The full Playwright suite in Chromium: 591 of 592 pass. The one failure is the known pre-existing route inventory gap (the two project changelog pages). The Providers hub expectation in `admin-console.spec.ts` now includes the new page.
- Screenshots at 1440 px and 320 px.

Not run: other browsers, dark-theme screenshots, contrast tooling, a screen reader and 400 % zoom.

### Preferred provider key (2026-12-07)

The operator wanted to put any provider key first, a key with a monthly credit included, take that choice back, and have traffic return to the normal order by itself when the key runs dry. `RowActions` in `ProviderKeyTable` replaces **Use this key now** with **Use this key first** (any usable key, with or without a credit) and, on the chosen key, **Stop using this key first**; both save immediately (INT-3) and the mark moves only on the server's answer, a failure stays beside the provider's table (INT-5) and success is announced politely. The chosen key carries an `info` `Badge` **Preferred** while it leads, an `outline` **Preferred, on hold** while its credit is used up or it is paused or rejected (the word carries the meaning, VIS-4), and a sentence under the order summary says which applies. "In use" still marks the key the next request starts with.

Rules checked: VIS-4, INT-1/3/5, ACC-1 (separate labelled menu items). No exception.

Checked: `e2e/admin-provider-keys.spec.ts` with "uses a chosen key first and stops on request" and "a preferred key whose credit is used up is on hold and the normal order applies".

### Provider keys per provider, with the monthly credit on the key (2026-12-04)

The operator found the Provider keys tab confusing: OpenAI and Anthropic shared one view, each table carried every fact as a column, and the API credit lived in a separate org section although the credit belongs to the key. This slice replaces the API credit section (`ProviderBillingSection`, `ProviderBillingDialog`, `GET /admin/provider-billing`; all removed) and splits the tab.

- **One tab per provider** (NAV-4): **OpenAI keys**, **Anthropic keys**, **xAI keys**, **Moonshot AI keys** after Gateway keys and Routing, as `?tab=openai|anthropic|xai|moonshot` (`frontend/src/lib/components/api-keys/tabs.ts`). Providers never share a table. A provider whose engine is switched off has no tab (INT-1); a link to it still opens it and shows the engine-off `StateBlock` with the count of kept keys. The retired `?tab=provider-keys` and `/admin/provider-keys` go to the tab of their `#provider-…` hash, OpenAI without one. Routing's "No usable … key" links go to the provider's tab.
- **Slim table** (`ProviderKeyTable`, `DataTable reflow`, the `AccountRow`/`UsageCell` pattern): Name (row chevron, "In use" `Badge`, key hint), Status (state and verification badges), Monthly credit (only for providers with a price table: OpenAI, Anthropic), Last used (`Timestamp`), Actions (`RowActions`). The chevron opens the row's detail: order position, endpoint, verification reason, last error, credit cycle and spend. Rows show in request order (credit left by reset, plain keys, used-up credits).
- **`CreditCell`**: the same track as `UsageCell`, filled with what is left, value text "$143 of $200 left · resets 12 Dec", warning tone under 10 % left and destructive with "Used up" (or "Used up (refused by provider)") in words (VIS-4/5). An `InfoTip` says the amount is this server's estimate, names unmetered answers and an unpriced model (INT-6); after a provider refusal it also gives the estimate at the refusal, the estimate's error for a cycle that started at a seen renewal and was metered from then (or why the cycle does not measure it) and the 30-minute renewal check, and a seen renewal with its date (2026-12-07). A key without a credit says "No monthly credit"; no bar is drawn.
- **Order**: keys with credit left are used by reset date, so "Use this key now", Move up and Move down are offered only for keys without a credit (the server refuses the pointer for a credit key with 409 `provider_key_credit_ordered`). The summary above the table names the order ("Requests go to A, then B."). Since 2026-12-07 "Use this key first" (any usable key) replaces "Use this key now"; see *Preferred provider key*.
- **`ProviderKeyDialog`** gains "Monthly API credit (optional)" in dollars and "Renews on day" (disabled until an amount is entered), validated at submission with errors beside the field (INT-3/5); an edit sends only changed credit fields. The provider is fixed by the tab and shown as text.
- **`CreditCorrectionDialog`** (`ConfirmDialog`, `SimpleSelect` "Credit left" / "Spent this cycle", `FormField` amount): states the current estimate and the reset date, replaces the estimate for the cycle, keeps a refusal inside the dialog (INT-5). Read-only without `keys.manage`.

Rules checked: NAV-4, VIS-4/5, INT-1/3/5/6, ACC-1 (labelled bar value text, labelled row actions and chevron), ACC-4 (reflow at 320 px). No exception.

Checked: `npm run check` (svelte-check 0 errors, the one known warning; node unit tests; slop gate); `e2e/admin-provider-keys.spec.ts` and `e2e/admin-api-access.spec.ts`, 43 of 43, including the credit bar, reset order, correction and credit fields. Not run: the full Playwright suite, screenshots, other browsers, contrast tooling, a screen reader and 400 % zoom.

### Provider key in use (2026-11-28)

The upstream forward now uses a provider's keys sticky round robin: requests start with the key in use, and the key that takes over stays in use. `ProviderKeyTable` marks that key with a default (primary) `Badge` "In use" beside its name, since it is the selected item (VIS-4; the word carries the meaning). The summary above the table names it and says how the next key takes over and when the order wraps around. `RowActions` gains **Use this key now** for every usable key that is not in use. It saves immediately (INT-3), and the mark moves only on the server's answer. A failure stays beside the provider's table (INT-5), and success is announced politely. `removalConsequence` and the delete/pause dialogs now name the key in use instead of "the first key". The API keys Source explanation says the same. No new exception.

Rules checked: VIS-4, INT-1/3/5, ACC-1 (a separate labelled menu item, no row click).

Checked:

- `npm run check`: 0 errors and the one known warning; 1083 node tests pass.
- `e2e/admin-provider-keys.spec.ts` and `e2e/admin-api-access.spec.ts`: 35 of 35 pass, including the new "marks the key in use and switches it immediately".
- Screenshots of the OpenAI section at 1440 px (light and dark) and 320 px (light).

Not run: the full Playwright suite, other browsers, contrast tooling, a screen reader and 400 % zoom.

### API keys: one page for gateway routing (2026-11-28)

A provider answer can now fall back to the subscription, and a gateway key's routing can change after it is issued. The three places that decided who answers a request (the API keys list, its collapsed Configure panel and the separate Provider keys page) became one page with one `Tabs` row (NAV-4): **Gateway keys** (default), **Routing** and **Provider keys**. The tab lives in `?tab=`; the default stays out of the query, other parameters are kept, and a tab switch is a new history entry, so Back returns to the previous tab. A hash from an older link (`#exposed-apis`, `#claude-proxy`, `#provider-xai`, …) selects the tab that holds the section. Tab panels mount on first visit and then stay, so a draft survives a look at another tab and a direct link to Provider keys never waits on the Routing queries. `/admin/provider-keys` and its nav item are gone. The legacy mapper sends it to `?tab=provider-keys` and keeps a `#provider-…` hash, and the Configure anchors go to `?tab=routing#…`. Its command-palette keywords moved to API keys.

The copy is unified in the pure `gateway-model.ts`, which also holds the one surface, key namespace and admin URL map. "Answered by" has three options and no tiers: **Subscription**, **Provider API key**, and **Provider API key, then subscription**. "API default" replaces "Endpoint default". One `surfaceStatus()` gives the serving state used by the Endpoints summary, Exposed APIs and the new-key dialog. Unknown is never read as enabled. Under the fallback answer, the API counts as serving while either leg can answer; a missing key then shows as a warning ("Enabled, subscription answers"), not as "off".

- **Routing** flattens the Configure panel into `Section`s (VIS-5: no `<details>`, no nested box). The engine sections render their headings one level down, and the old `*-proxy` ids stay as wrappers. Both provider answers open the billing `ConfirmDialog`. It cannot be confirmed without a usable key, links to the Provider keys tab, and keeps a 409 inside the dialog (INT-4/5). Under the fallback answer, the default engine stays editable with "Used when the subscription answers"; under Provider API key alone it is disabled with "Not used with Provider API key". "How routing works" now says what falls back, what never does, and that a fallback spends subscription quota.
- **Gateway keys**: the list's "Answered by" column shows the effective answer, a "Pinned" badge or "API default", and the engine the subscription would use (VIS-4, words over colour). `RowActions` gains **Change routing…**, which opens `KeyRoutingDialog`: the name, "Answered by" and the engine (`SimpleSelect`, each with an "API default (…)" option). It has an explicit save and sends only changed fields; source and fallback always travel together, and back to the default sends both as `null`. `DraftGuard` plus a discard confirmation protect the draft (INT-3). A billing note appears when the key moves onto a provider answer, and refusals stay in the dialog (INT-5). Without `keys.manage` the action stays visible but disabled and names the capability (INT-1). The new-key dialog offers the fallback answer and sends `{source: "upstream", fallback: "emulated", backend_engine}`.
- **Provider keys** renders `ProviderKeysPanel` with unchanged behaviour. It shows the API's answer by its new label, and the delete/pause consequence says a subscription answers instead of a 503 when the API falls back.

Rules checked: NAV-1/2/3/4, VIS-1/4/5, INT-1/2/3/4/5/6/7, ACC-1/3/4. No new exception.

Checked:

- `npm run check`: 0 errors and the one known warning; 1105 node tests pass (new: `gateway-model`, `tabs`, plus legacy routes, nav, keys and provider-key model).
- The full Playwright suite in Chromium: 600 of 601 pass. The one failure is the known pre-existing route inventory gap (the two project changelog pages).
- `api` vitest: `admin-spa-navigation` (now with `/admin/provider-keys`) and the manual tests, 79 of 79.
- Screenshots of all three tabs and the Change routing dialog at 1440 px (light and dark) and 320 px (light).

Not run: other browsers, contrast tooling, a screen reader and 400 % zoom.


### Accounts at a glance, and honest login status (2026-11-29)

Operator feedback: a dead Claude login (access token expired three days earlier, the refresh refused) showed as "Active" in the ok tone; a cell packed four facts; nobody could tell which provider login to sign in with; and the page below the table ("the quota pace text walls", a policy form always open) was scary to read. Principle for the whole page: state, numbers and one line first, details on demand.

**Reverses** the 2026-11-28 decision in "Rejected Claude login on Accounts" that an idle verified account with an expired access token keeps "Active" because "nothing is wrong". Nothing has proven that login since, so it is not a usable switch target: it now shows the warning badge "Login not checked" with "Last checked" and "Access token expired" times. A green badge requires the server's `login_health: "ok"`; an unproven login is never green.

- **Account rows** (`AccountRow`): six columns, Account | Status | 5-hour | Weekly | Sessions | Actions; the Verified column is gone. Status is one `Badge` (Sign-in needed, Login failed, Paused, Engine off, Not verified yet, Usage limit reached, Login not checked, Login OK) plus an optional info drain badge ("Draining", "Drain queued" or "Drain done"). The drain badge's tooltip says why a drain waits (no reading, provider refusal, 5-hour window, ceiling), that a queued drain waits behind another drain of the engine, and when no room is left to pull running sessions. Each badge's explanation and times sit in the new shared `InfoTip` (`ui/tooltip/info-tip.svelte`): a real button that opens on hover, keyboard focus and tap, because a bits-ui tooltip ignores touch. The badge word carries the meaning on its own (VIS-4, ACC-1).
- **Usage** (`UsageCell`, replacing `AccountUsage`): a fixed-width bar, a right-aligned percentage and a reset caption. No reading is "—", never 0 % (INT-6). A stale reading is dimmed, and its age is in the tooltip. The pace mark moved into the weekly tooltip and the detail row.
- **Sessions**: "In use · N sessions" with up to two host links, otherwise "N hosts". A row with live sessions (a runner task counts as one) gets a faint `primary` tint (`bg-primary/[0.05]`, `[0.09]` in dark), distinct from hover and from the group header's `muted` tint. The words "In use" are the non-colour cue (VIS-4). A bound scope always has live sessions, because the scopes list and an account's `sessions` come from the same leases, so every account in the scopes table is tinted too.
- **Sign in**: a row whose status is Sign-in needed or Login failed gets an inline primary "Sign in…". It opens the existing renew dialog, now titled "Sign in as {provider e-mail or label}". The provider e-mail is shown under the account name when it differs from it (INT-5: the fix beside the problem).
- **Detail row**: an optional, collapsible sibling row (never a nested table; INT-1). It holds the status sentence, login check, access and refresh token expiry, last refresh, provider e-mail, plan, identity, hosts, pace, stale reading and quota notes.
- **Engine groups** (`AccountGroupRow`) on one line: chevron, engine, "N accounts", one badge ("1 login needs attention" / "1 login not checked" / OK) and a muted "Weekly 60% avg · Least used DLS 15%". Least used leaves out logins that are not OK. Coverage and policy are in an `InfoTip`.
- **Quota pace** (`PacePanel`): per engine, the verdict `Badge` and the server headline without its verdict word. Under them sits one rate band on a 0 to 1.2 × max scale: the floor-to-ceiling range in a `primary` tint, a `foreground` tick for the current pace labelled "Now 0.67/h", and the legend "Uses what expires, never dry: 1.1–2.7 points/h". Beside it are three facts: Expires unused, Runs dry (a `Timestamp`, or "No") and Room now (5 h). The band has `role="img"` with the same numbers as its name. Without a band or a reading there is no band, and the facts show "—". A "Low confidence" badge (reasons in an `InfoTip`) and the non-expiring-first policy note stay beside the headline. The server sentence, the `<dl>` and "How this is calculated" move behind a "Pace details" `Collapsible`. Every number is still the server's; the console does no pacing (`pace.ts` gains `headlineDetail`, `paceBandGeometry`, `bandLabel`, `wasteTotalText` and `roomNowText`).
- **Policy** (`AccountPolicy`): the saved policy is one line ("Automatic · Expiring first · Soft 95 % · hard 100 % · Dwell 15 min · Pausing off"). The form opens on "Change policy", or on a link to `#account-policy`. It stays open while it has unsaved edits, so the draft and `DraftGuard` behave as before (INT-3).
- **Stopped sessions** (`QuotaStops`): with none, the section is one muted line instead of an empty table. An open stop adds a "N waiting" warning badge beside the heading.
- **Scopes** (`AccountScopes`) are tighter: account and "since" on one line, sessions right-aligned, "Switch to…" on one line, and a shorter description.
- **Same words elsewhere**: the Overview's Provider usage rows use the same status (`accountStatus`) instead of their own "Active"/"Login needed", and the command palette describes a dead login as "sign-in needed".
- **Page order**: the account table first, then stopped sessions (what needs a hand), quota pace, active scopes, and the policy last (the lever).
- **Phone** (< 640 px): each account row is a stacked block. The name and actions share the top line; the status, the two usage bars side by side and the sessions follow. Theme colours come from tokens only.

Rules checked: VIS-4 (state in words, the tint never alone), VIS-5 (no decorative chart: the band answers "is the pace inside the range"), INT-1 (no nested table), INT-3 (the policy draft survives collapse), INT-5, INT-6 (unknown is "—", stale is dimmed with its age), ACC-1 (`InfoTip` triggers are buttons, and tooltips explain, they never hold the only copy of an instruction: each status sentence is also in the detail row). No new exception.

Checked: `npm run check` (svelte-check, node tests, slop) and Playwright `admin-accounts`, `admin-accounts-drain`, `admin-accounts-login`, `admin-personal-account`, `admin-console`, `admin-connectors` and `admin-connector-setup`. Before and after screenshots with mocked data, light and dark, at 1280 and 390 px. Not run: contrast tooling, a screen reader and 400 % zoom.

### Two-part account status, no Sessions column (2026-11-29)

Operator feedback on the deployed table: grey bars of idle accounts (a stale reading) read as "broken"; the Sessions column ("In use · 7 sessions" and host links) was not interesting; and the status should say at a glance how the login stands and what the account is doing.

- **Columns**: Account | Status | 5-hour | Weekly | Actions. The Sessions column is gone. Session count and hosts are in the usage part's tooltip ("In use: 3 sessions on a.example and b.example") and in the detail row's new "Sessions" line with host links (and "Runner task").
- **Status** (`rowStatus` in `account-state.ts`): the login `Badge` first: "OK" for a proven login (named "Login OK" for assistive technology), otherwise the problem words unchanged (Sign-in needed, Login failed, Login not checked, Login not recently checked, Not verified yet, Paused, Engine off, Removing), or the neutral "Login in use" (2026-11-30, below). After a muted "·" comes the usage word, behind its own `InfoTip`: **Active** (live sessions; the row keeps its faint `primary` tint, "Active" is the non-colour cue, VIS-4), **Cooldown** (the provider's usage-limit refusal, or a pool score at or over the engine's hand-over ceiling `drain_ceiling_percent`, 100 % where the server names none; the tooltip gives the reset), **Draining** / Drain queued / Drain done (replaces the separate info drain badge; its tooltip keeps the drain's reasons). An idle account shows the login part alone ("OK"). Precedence: provider refusal, drain, ceiling, sessions. "Usage limit reached" no longer appears as the row badge; the Overview's provider usage table keeps the one-part `accountStatus` words. The usage word uses `text-warning` (Cooldown), `text-info` (Draining) or `foreground` (Active); the word always carries the meaning.
- **Usage bars** (`UsageCell`): a stale reading keeps its level colour (ok, warning, danger by percent) and its percent in full contrast. Staleness is a muted caption "last known · 43 h ago" under the bar (`readingAge`), and the tooltip and detail row still give the reading's time.
- **Detail row**: Status line, then a Usage line (word, sentence and reset or back time) when the account is not idle, then Sessions.
- **Phone**: unchanged block layout; the status line now carries both parts, and the separate sessions line is gone.

Rules checked: VIS-4 (words, the tint and tones never alone), INT-6 (unknown is "—"; a stale reading is named as last known with its age instead of being dimmed), ACC-1 (both parts are `InfoTip` buttons with names; every tooltip sentence is also in the detail row). This **reverses** "a stale reading is dimmed" of the 2026-11-29 "Accounts at a glance" section. No new component, token or exception.

Checked: `npm run check`, node tests (`account-state.test.ts` gains the two-part status, cooldown, drain and reading age cases), Playwright `admin-accounts`, `admin-accounts-drain`, `admin-accounts-login`, `admin-accounts-proof`, `admin-personal-account`, `admin-console`. Not run: screenshots, contrast tooling, a screen reader and 400 % zoom.

### Rejected Claude login on Accounts (2026-11-28)

An account whose login a host reported as refused by the provider uses the existing "Login needs renewal" status (danger tone, the word carries the meaning; VIS-4). The detail is the server's reason, which names the host and the report time, followed by the fix in words: sign in again with `clx accounts add`, or Replace credentials (INT-5: the fix beside the problem). The mapping keys on the server's `refresh_state: "login_required"` with `refresh_error: "refresh_rejected"`, never on the reason text. A verified Claude account whose access token expired while idle keeps "Active" in the ok tone with the neutral detail "Not re-checked while idle", because nothing is wrong with it (INT-6: stale is not current, but not a failure either). *Superseded 2026-11-29: such an account shows "Login not checked" (see "Accounts at a glance, and honest login status").* No new component, token or surface; `AccountRow` is unchanged.

Rules checked: VIS-4, INT-5, INT-6 (the idle note). Open point: like every other verification reason, the rejection reason is server text, and its report time is a UTC ISO timestamp (zone shown as `Z`) rather than a `Timestamp`; the row's Verified column keeps the local `Timestamp`. No new exception.

Checked: `npm run check` and the node tests (`account-state.test.ts`, two new cases). Not run: Playwright, screenshots, contrast tooling, a screen reader and 400 % zoom.

### Console provider sign-in (2026-11-28)

`SeedAuthPanel` gains a third method tab, **Sign in here**, whose body is `ProviderLoginFlow` and which exists only there, so the panel stays the one auth UI in Accounts, the hosts seed dialog and setup (NAV-1). It leads the tabs, and is selected, when the engine has a console sign-in according to the sign-in overview already known when the panel mounts. An overview that arrives later never reorders or reselects tabs. Renewing a login always selects it. Grok and Kimi Code read "not available yet" until the server enables them. `hasPendingInput()` and `submit()` stay upload-only, so the wizard footer never starts a sign-in, and nothing starts on mount or tab select: **Sign in to Claude** / **Sign in to ChatGPT** is an explicit action. An open sign-in of the same operator for the same account (or the same engine's add) is resumed instead of started again, also from a 409 `login_in_progress`.

- **Steps** (INT-2, INT-5, ACC-5): "1. Open the <provider> sign-in page" with **Open sign-in page** (new tab, `rel="noopener noreferrer"`), **Copy link** and the link as text; Claude adds "Sign in as <email>" when known. Claude: "2. Paste the sign-in code", a `FormField` "Sign-in code" (paste allowed, no autocomplete) and **Complete sign-in**; a code of the wrong shape shows the server's hint at the field and keeps waiting. Codex: "2. Enter this code" (monospace, **Copy code**), "Code expires" as a live `Timestamp`, and a polite "Waiting for your approval…". Then "Verifying with <provider>…". Success is the server's `stored` (a verified store), never an accepted code: the panel's existing result alert reports it, naming the renewed, added or refreshed existing account, and **Done** closes the container.
- **Named states** (INT-7): sign-in service unavailable (Upload and the one-time command stay usable), engine not available yet, CLI missing, engine off, wrong account ("You signed in as B; this account is A. Nothing was changed."), existing account refreshed, another admin's sign-in (visible, cancellable with `auth.login`, not continuable), expired ("Nothing was changed"), cancelled, interrupted by a restart, too many sign-ins, and the retryable failures with **Store the credential again** until the held credential's time runs out. Unrecognised CLI output and provider refusals offer the sanitized **Login output** disclosure. Without `auth.login` the tab states the missing capability in text (ACC-1).
- **Accounts** (NAV-3): **Renew login…** in each row's actions; an inline **Renew login** in the status line when the login needs renewal; "Sign-in in progress · Continue · Cancel" (or "by another admin · Cancel") on the row while one runs, and a line above the table for running add sign-ins. The renew dialog is titled "Renew <name> login" (ACC-1, INT-4). The status detail for a login that needs renewal is now "Sign in again to renew it." (the rejected-on-host case keeps the server's reason in front). `?login=new` opens Add account on Sign in here and `?login=<id>` that account's renewal, once; the parameter is then removed from the URL (NAV-4).
- **Global entries** (NAV-1, NAV-4): command palette **Sign in to a provider account** and per-account **Renew login: <name>** (with no query, only accounts whose login needs renewal), and the Overview "Needs you" accounts row opens the renewal when it is the only listed account and the operator holds `auth.login`. No new hub, menu or top-bar chip.
- **Live state**: the WS event `accounts.login.updated` invalidates `["accounts", "logins"]`, which re-reads the open attempt; the server publishes every change the tab shows (not CLI output alone), so the tab does not poll.

Rules checked: NAV-1/3/4, VIS-1/2/4/5, INT-2/3/4/5/6/7, ACC-1/3/4/5. No new exception.

Checked:

- `npm run check`: 0 errors (1 existing warning in `CommunicatorApiSection`), 1120/1120 node tests including `login-flow.test.ts`, the updated `account-state.test.ts` and `needs-you.test.ts`, and the unchanged `idle-network` guard (no interval); slop grep clean.
- `e2e/admin-accounts-login.spec.ts`: Claude renewal (code paste, verifying, stored, close and Continue), Codex device code with an existing account refreshed, both at 1440 px light and 320 px dark with Axe on the dialog; service unavailable, Grok not available yet, wrong account, expired, another admin's sign-in, `?login=new` and `?login=<id>` from a cold load, the link and a refused-code hint arriving through the live event alone, and the palette entries; every later state arrives through `accounts.login.updated` on the owner stream, not a poll (12 tests). `e2e/admin-accounts.spec.ts` still passes with the Grok copy updated.

Not run: a real provider sign-in (the operator's first attended Claude login after deploy), other browsers, contrast tooling, a screen reader and 400 % zoom.

### Quota pace on Overview and Accounts (2026-11-28)

Operator question: at the pool's current burn rate, does quota expire unused at the accounts' resets, or does the pool run dry before the next one? The server answers it per engine (`GET /admin/accounts/pace`, one `["accounts","pace"]` query refreshed by `quota.pace.updated` and `accounts.updated`). The console formats and scales its numbers and puts its codes into words (`accounts/pace.ts`). It does no pacing math, and every sentence is server text.

- **Overview → Provider** gains a "Quota pace" `Section` (`PaceSummary`) above Provider usage (Overview pattern: context after Needs you, linking to the owner). It is a `<ul>` with one row per fleet-enabled engine the server paces. Each row shows the engine name via `engineLabel`, a verdict `Badge` whose word carries the meaning (VIS-4), the server sentence, "Updated" `Timestamp` and "Details in Accounts", which goes to `?engine=…#pace-<engine>` (NAV-1). The badge tones are Room to spare `info` (expiring quota is information, not a fault), On course `secondary` (a projection, not a confirmed success), Too hot `warning` and Usage unavailable `outline`. There are no tiles (VIS-5), and pace is not counted in Needs you.
- **Accounts** gains `PacePanel` between the account table and the distribution policy, because the policy is the lever. It is one `Section` per shown engine (the engine filter, or every enabled engine under "All"). Each holds the verdict and server sentence, then a flat `<dl>` (no nested cards):
  - current pace (points/h, basis and lookback, plus the last hour per agent);
  - "To use what expires" (floor, with the agents figure when the server sends one) and "Before the pool runs dry" (ceiling, rate and distance only: the server sentence carries the agents range, so `agents_to_ceiling` is not shown), and the dry spans as `Timestamp`s;
  - "Expires unused" per account with its reset as a `Timestamp`;
  - "Right now (5 h)" (server text);
  - "Older readings" as a lower bound ("Claude Alpha ≥86 %, reported …");
  - "Not counted" with the reason in words.
- A `Collapsible` "How this is calculated" states the assumptions: linear pace to the routing ceiling, expiring-first routing, unweighted points, the 24 h basis and the 5-hour window kept apart (S11). Low confidence lists its reasons in words. When the policy is not expiring-first, a muted note says real losses will be higher and links to the policy form (`AccountPolicy`'s `Section` now has `id="account-policy"`; a link for another engine also sets the engine filter).
- **Per account** (`AccountUsage` and the Overview `UsageTable` rows): one muted caption, the server's `mark_text` (`PaceMark`), hidden when it is empty or the account is not counted.
- **Collapsed engine groups** on the Overview: the "Expires at the next reset" caption is replaced by the server's simulated waste, "Expires at the next reset at the current pace: 4 points of … <reset>" (`PaceWaste`). `expiringAtNextReset` and its tests are removed, and the 2026-11-26 slice above is superseded.

States (INT-6, INT-7):

- Loading shows a `StateBlock` skeleton.
- A failure before any data shows "Could not load quota pace: <reason>" with Retry, and a 403 shows as No access.
- A failed refresh keeps the last result, labels it with a "Stale" `Badge` and offers "Retry quota pace".
- Unknown shows the server sentence that names what is missing, and "Unavailable" instead of a number. Unavailable is never zero.
- An engine the server does not return renders nothing. The Overview section is hidden when no engine is paced.
- A polite live region announces only a verdict change, never the first load or an unchanged refresh (INT-5).

Tokens only, so dark mode follows. Text always accompanies tone. The `<dl>` stacks below 640 px, and the page does not scroll sideways at 320 px (ACC-4).

Recorded debt, not an exception: `poolQuotaRows` (`dashboard/account-usage.ts`) still draws the collapsed group's meters as the mean of current readings and the mean elapsed period. It projects nothing and is not pace; the pace verdict and waste come from the server.

Rules checked: NAV-1/3, VIS-1/4/5, INT-5/6/7, ACC-1/4. No new exception.

Checked:

- `npm run check`: 0 errors and the one known warning; 1114 node tests pass (new: `accounts/pace.test.ts`, driven by the server's worked-example payloads in `e2e/quota-pace-examples.json`).
- `e2e/admin-accounts.spec.ts`: 24 of 24 pass. The five new cases cover Room to spare at 1440 px and 390 px in light and dark plus 320 px (dl stacking, no page scroll, Axe on the section, screenshots), Too hot with the policy note link, Unknown, an aged reading (a hand-derived payload) and load failure → Retry → verdict announcement → stale → Retry.
- `e2e/admin-console.spec.ts`: 81 of 81 pass. The new cases are the Overview summary across the same five views (Axe, no horizontal scroll, order above Provider usage, not in Needs you, link to Accounts) and the load failure with Retry. The Needs you test now asserts the server waste caption.
- `api` vitest: `frontend-path-coverage`, `event-invalidation-coverage` and `ws-invalidation-key-liveness`, 19 of 19.

Not run: the full Playwright suite, other browsers, contrast tooling, a screen reader and 400 % zoom.

### Quota pace chart (2026-11-30)

Operator request: the "Too hot · dry in 6 d" verdict and the rate band did not answer "how long does my quota last". He reads quota like a fuel gauge: time and usage, one line per account. Each engine's pace `Section` on Accounts now opens with the answer and then draws the picture behind it (`PaceChart`, pure helpers in `accounts/pace-chart.ts`, data from `GET /admin/accounts/pace/chart` in its own `["accounts","pace","chart"]` query, so `quota.pace.updated` and `accounts.updated` refresh it with the pace).

- **Order.** In every state (loading, chart failure, loaded) the verdict row leads: verdict `Badge` (kept as the colour-plus-word cue, VIS-4), the server's summary sentence once the chart is there ("Lasts until 6 Dec, 06:48, 9 h before Private resets. At up to 2.3 points/h it lasts through; the pool now uses 2.5 points/h.") with its instants as `Timestamp`s, the three facts, then the chart, its legend and key. The rate band, the pace sentence, the details `<dl>` and "How this is calculated" moved behind "Pace details". The 2026-11-28 slice above stays in force otherwise.
- **Plot.** Hand-written SVG, one y axis (used % of the long window, captioned "Used (100 % = used up)", shortened to "Used %" or left out where it would meet the "Now" caption), x from 7 days back to 7 days ahead with a "Now" line; an engine without stored history (Grok, Kimi) starts a day before now and says so in the key. Measured lines solid, a stretch without readings dotted, the forecast dashed and thinner on a muted tint (no tint and no "Forecast" caption without a usage rate); the pool average in foreground ink, 3.5 px, on a surface halo. Account hues come from `ACCOUNT_SERIES_COLORS` in `graph-palette.ts`, fixed by account slot (never by rank); the first three pass the all-pairs CVD check and all five the adjacent check, light and dark (dataviz validator). Reset marks in the account hue with labels in text ink on a background halo, placed in up to three rows (two compact) by importance ("Empty", the reset that ends the first empty span and that the summary names, a coming reset where points expire, other coming resets, past resets last; within a rank the larger loss first, so the reset that wastes most keeps its level and points); all stems are drawn before all labels and no label is placed across another mark's stem; each row is tried right of the stem, then left of it, then with the account name only, so the named reset and every coming reset where points expire keep a label at 1024 px and up. Empty spans are amber, hatched and edged, at least 8 px wide, labelled "Empty" in the label rows like a reset. One word for the state everywhere the console words it: "Empty" in the chart, "Pool empty" in the facts and tooltip, "Before the pool is empty" and "Empty from … until …" with both ends as dates in the details (the server's pace sentence keeps its own wording). Day labels step by the pixels per day, so they never touch.
- **Reading values.** Legend with every line's value now (identity is never colour alone, ACC-2); end labels at the right edge on desktop; a hover crosshair and tooltip (touch keeps the readout until the next tap; compact docks it under the plot instead of over the lines); the plot is `aria-hidden` and its wrapper is one `role="slider"` over time (arrow keys ±3 h, Home/End, Escape back to now, with a visible hint under the plot while it has keyboard focus) whose `aria-valuetext` reads every line, with an sr-only description; "Resets as a table" lists every reset with the level and the points expiring, unknown as "—".
- **States (INT-6/7).** Chart loading skeleton under the verdict row in the chart's place; chart load failure keeps the verdict and the facts, names the reason as the pace error does (`loadFailure`) and offers "Retry chart"; a failed refresh of either query marks the section "Stale"; the page-level "Could not load quota pace" alert belongs to the pace query only, and a failed chart refresh says in the panel that the chart shows the last result and offers "Retry chart" (aria-disabled, not disabled, while it runs; after a successful retry focus moves onto the chart); no account with a reading says so instead of drawing; an account without a reading stays in the legend with its reason, without a line sample, and is not drawn; an aged reading is held dotted to now; an assumed reset is named in the legend; without a usage rate the server sends no forecast, so the plot has no forecast tint or caption and the key says "No forecast without a usage rate."
- **Narrow.** Below 640 px the chart is compact: shorter axis labels, reset labels with the name only (the key points to the table for levels and expiries), no end labels. The reset table keeps headers, names, dates and values on one line (a value is never split from its unit), gives the basis column a minimum width, and is a tab stop only while it overflows. The three facts align their values on one baseline when a label wraps ("Room now (5 h)" at 320 px), and room now reads "3 of 3 accounts", or "—" when no account has a 5-hour reading (the server's count would otherwise contradict its own "no 5-hour reading" sentence). No page scroll at 320 px.
- **No history.** The key reads "Dot: the newest reading." instead of "Solid: measured.", and the screen-reader description states the drawn range.

**Amendment to the 2026-11-28 slice (Fleet Advisor decision, 2026-11-30):** the server headline fragment beside the verdict ("dry in 5 d 21 h", "52 points expire unused") is no longer shown. With the chart the summary sentence replaces it; while the chart loads or fails, the verdict and the three facts stand alone ("Pool empty" carries when). The details' band legend says "faster empties the pool".

Rules checked: VIS-1/4/5, INT-5/6/7, ACC-1/2/4. No new exception. Recorded trade-off: the key stays as visible prose because the operator could not read the previous panel; it names only strokes that are drawn.

Checked: `npm run check` (svelte-check 0 errors, node tests incl. `accounts/pace-chart.test.ts`), `e2e/admin-accounts-pace-chart.spec.ts` (normal pool at 1440/1024/768/390/320 px light and dark with hover, pointer position at Now and at the right edge, keyboard with its hint, table, Pace details opened, the compact docked readout, a browser-measured check that no stem crosses a label, and Axe; no reading, empty, room, Grok and Kimi without history; chart loading, chart load failure, and a failed chart refresh as stale with "Retry chart"), the existing Accounts specs, the no-rate state, "Room now" as a dash without 5-hour readings and the axis caption clear of "Now" in every state, and five review rounds (a fresh reviewer against this document and four full slop runs with the Fleet Advisor; the P1 findings of the last were fixed without a further run). Open P2 from the last run: the Now caption sits apart from its line, the loading skeleton is shorter than the loaded chart, a retry shows no busy label, the hint hides once the readout moves, long account names are not truncated at the right edge, and at 390 px the levels and points columns of the reset table need sideways scrolling. Not run: other browsers, a real screen reader, 400 % zoom.

### Account drains and sessions stopped at a usage limit (2026-11-28)

Accounts gains two operator tools from one design.

**Account drain.** A row action "Drain…" ("Change drain…" while one runs) opens a `md` dialog. It has one line of current weekly and 5-hour usage with the weekly reset as a `Timestamp`, and a number `FormField` "Stop at (weekly usage, %)" with the server's bounds in the hint (50 to `drain_max_percent`). For Claude it adds a labelled `Switch` "Move running sessions onto this account now" with its consequence (prompt-cache rebuild, scopes moved by someone else stay) as persistent help text. For other engines it says that running sessions keep their account. The confirm button is "Start drain" or "Save drain". A failed request is shown beside the form (INT-5). The action is disabled with its reason where a drain is not possible (Grok without a weekly limit, a paused or unverified account, an unlimited one). "Stop drain" is a `ConfirmDialog` that names the account and says that its scopes stay until the policy moves them.

A draining account shows an info `Badge` "Draining" next to its name and the status "Draining · to 95% weekly · now 71% · ends <Timestamp>". The status says "waiting for the 5-hour window · back <Timestamp>" while that window holds it, "Drain done" with the reason while its sessions go back, and an ended drain keeps the caption line "Drain ended: <reason> <Timestamp>" for a day. A draining account is loaded on purpose: it is never "Near quota", in the row, the engine group, the stat strip or Needs you (`isDraining` in `account-state.ts`). The group header adds "Draining: <account>", and the scopes table names "a drain" as a switch reason. The provider's usage-limit refusal, served before but not shown, is now the status "Usage limit reached · The provider refused a turn · back <Timestamp>" (warning tone; the words carry it, VIS-4).

**Sessions stopped at a usage limit.** A new flat `Section` (`QuotaStops`, `#quota-stops`) lists `GET /admin/quota-stops` in a reflowing `DataTable` with these columns:
- agent, with host link, user and directory;
- the limit in words (5-hour or weekly, refused or read at 100 %), with the account and reset;
- stopped, as a `Timestamp`;
- the state in words.

Row actions are "Resume…" (or "Show resume command…" when it can only be resumed on the host) and "Mark handled". The resume `ConfirmDialog` says which case applies and what will happen. It offers the copyable command (`CopyButton`) with host, user and directory in every case, and its confirm "Resume session" is disabled when no remote resume is possible. Every resume sends one `client_request_id` per opened dialog, so a retried click is the same request. The section needs `agent_messaging.read`, and its actions need `agent_messaging.manage`. Overview's Needs you gains a "stopped sessions" row with the open count, linking to the section.

No new token. Rules checked:
- INT-2: persistent label, bounds in the hint, the error beside the field.
- INT-4: dialogs name the action and object.
- INT-5: failures beside the task.
- INT-6: `Timestamp` for every time, and "no reading" never shown as 0 %.
- INT-7: loading, error and empty states through `DataTable`.
- VIS-4: state in words.
- VIS-5: flat sections.
- ACC-1: native switch with `aria-labelledby` and `aria-describedby`.
- ACC-4: reflow.

No exception.

Checked:
- `npm run check`: svelte-check 0 errors, the node tests and the slop gate. New node tests are in `account-state.test.ts`, `quota-stops.test.ts` and `needs-you.test.ts`.
- `npm run build`.
- The API `frontend-path-coverage` test.
- Playwright: the new `e2e/admin-accounts-drain.spec.ts` (draining row and group, the drain dialog bounds and pull switch, a manual stop with its command and disabled confirm, a remote resume with its request id), plus the existing `admin-accounts` and `admin-console` specs.

Not run: screenshots, contrast tooling, a screen reader and 400 % zoom.

### Console sign-in: a login the CLI could not save (2026-11-29)

From Claude Code 2.1.332, `claude auth login` can finish the browser sign-in and then fail to save the login (exit 1; earlier releases printed "Login successful." anyway). The sign-in service reports this as `save_failed`. `ProviderLoginFlow`'s failure block names it as its own state (INT-7). The title is "The sign-in could not be saved", and the body is the server message, which carries the CLI's sanitized reason, followed by "Nothing was changed. Start a new sign-in for a new link." (INT-5: what failed, what was kept, the safe next step). The **Login output** disclosure is offered as for other CLI-side failures. There is no retry, because the sign-in service holds no credential to store again. No new component, token or exception.

Checked: `npm run check` (`login-flow.test.ts` gains the case) and `e2e/admin-accounts-login.spec.ts`. Not run: screenshots, contrast tooling, a screen reader and 400 % zoom.

### Login proof, per-account actions and refused moves on Accounts (2026-11-29)

Operator report: pausing an account in the console left no trace on the server. Cause on the page: one shared change mutation greyed out Pause, Resume, Verify and Remove on every row while any account's change ran, and a live Verify can take many seconds, with no reason shown. Changes now run per account: only the account being changed waits, and its disabled menu items say why ("Checking the login of this account is still running"). Pause asks first (`ConfirmDialog`, "Pause account"), because it moves the account's running sessions to another account whose login is proven (INT-4: object and consequence named). Resume does not ask. The toast names the account and the outcome.

- **Verify** reports the server's live check (`live_check.code`), not the stored verdict: "login works", "the provider rejected this login … Sign in again as …", "not checked … to avoid spending it", "the check could not run", or "the account is gone or being removed". A paused account is checked like any other. The row's status follows from the refreshed list (INT-5: the toast is not the only record).
- **Proof in the status**: "Login OK" (success) only when the server says `login_health: ok` and, where it reports it, `proven: true`. An enabled account the server does not count as proven reads "Login not recently checked" (warning) and counts as not checked in its engine header. The detail row gains "Switch target": "Proven to work, checked <time>" or "Not proven: <gap in words>".
- **Scopes**: every switch reason has words, including `unusable` ("Requested by the policy, because its account cannot carry on"). A scope whose account cannot carry on with no proven account to go to shows the danger badge "Stuck: no proven account" with the reason in words (VIS-4). A recent withdrawn switch says why ("Switch to DLS withdrawn: its login is not proven right now (…)"). A scope moved off an account that could not carry on (a rollback after a rejected move included) says so and names the account it came from.
- **Refused moves**: a 409 `account_switch_target_unproven` or `account_drain_target_unproven` shows "<account>'s login could not be proven just now (<live check>; <gap>). Nothing moved." inside the switch or drain dialog, which stays open (INT-5). The switch dialog marks targets whose login will be checked first.

Rules checked: INT-4, INT-5, INT-6, VIS-4. No new component, token or exception. Checked: `npm run check`, Playwright `admin-accounts`, `admin-accounts-drain`, `admin-accounts-login`, `admin-accounts-proof` (new), `admin-personal-account`, `admin-console`. Not run: screenshots, contrast tooling, a screen reader and 400 % zoom.

### Every drain pulls, and the Claude auto-drain (2026-11-30)

Operator decisions of 2026-11-30 change the drain slice above in three places, with no new component, token or surface.
- **Drain dialog.** The "Move running sessions onto this account now" `Switch` is gone: every drain moves running sessions. Where the engine switches live (Claude, or live switching on), one muted help paragraph (`data-testid="drain-moves-running"`) says that running sessions switch here while the account has room and go back at the target or on a stop, what a switch costs and that explicit moves stay; otherwise the existing sentence says running sessions keep their account while live switching is off. The description names both directions.
- **Stop drain.** The `ConfirmDialog` always says the running sessions go back without the dwell and none come back for at least 15 minutes, since every stop hands back.
- **Auto-drain.** An auto-drain reads "Draining (auto)" in the usage word, its tooltip "Auto-drain: resets in 11 hours · to 100% weekly · now 71%." with the reset as a `Timestamp`; "Stop drain" works as for any drain. The Claude distribution policy form adds a labelled `Switch` "Auto-drain before reset" below the pause block, separated by a rule, with "Drains an account to 100 % in the 24 h before its weekly reset; Claude only." as persistent help (plus "It needs the automatic mode." under Manual); it is saved with the policy in both modes and hidden when the server sends no `auto_drain`. The saved-policy line adds "Auto-drain on/off".

Rules checked: INT-2 (persistent label and help, `aria-labelledby`/`aria-describedby`), INT-3 (explicit Save; the field is sent only when the server knows it), INT-4 (dialogs name the action and its consequence), INT-6 (`Timestamp` for the reset), INT-7 (an older server renders the previous form), VIS-4 (state in words), ACC-1 (native switch). No exception.

Checked: `npm run check` (svelte-check 0 errors, 1289 node tests, slop gate); Playwright `admin-accounts-drain`, `admin-accounts` and `admin-accounts-proof` (45 passed). Not run: screenshots, contrast tooling, a screen reader and 400 % zoom.

### Login in use (2026-11-30)

Operator report: the Claude account carrying five sessions and the single Codex account both read "Login not checked · Active", the first with "Nothing has checked this login for a while" 45 seconds after a check. Both were false alarms. The proof gate is unchanged (a login is proven only with an access token valid 15 more minutes and a check within 30 minutes), so the fix is in the words only.

- **New login word "Login in use"** (`Badge` `secondary`, tone neutral: not a warning, not green). `loginInUse` in `account-state.ts` (mirrored in `api/src/services/account-view.ts`, companion code `in_use`): the server says `login_health: unchecked`, the account is enabled and verified, nothing says it needs a new sign-in, sessions on a real host run on it, its last check is within 6 h 15 min, and `proof_gap` is `access_expired` with a known expiry at most 20 minutes past, or `check_stale`. Anything else stays "Login not checked". It is still no switch target, so it never reads OK and is never the least-used pick.
- **Copy follows `proof_gap`, with relative times in the sentence and absolute times as `Timestamp`s** (INT-6): "Its access token expires in 8 min; the host using it renews it and uploads the new one. Until then it is not used as a switch target; sessions on it carry on.", "… expired 10 min ago; …", or "Checked 40 min ago and in use. It is re-checked before anything is moved onto it." "Login not checked" no longer says "for a while" about a fresh check: it names the expiry (unknown, in N min, N ago), the check age against the 30-minute proof window, or that nothing checked it yet.
- **Engine header and order**: a login in use is not counted in "N logins not checked" and does not rank an account or group with the problems; the header tooltip says "login in use, not proven right now" where least used leaves it out. Chatty's account card uses the same word.

Rules checked: VIS-4 (the word carries the state; neutral tone because it is neither a failure nor proven), INT-6 (times as `Timestamp`, relative minutes in the sentence), ACC-1 (the sentence is also in the detail row). No new component, token or exception. Checked: account-state unit tests, the companion parity test, Playwright `admin-accounts-proof`. Not run: screenshots, contrast tooling, a screen reader and 400 % zoom.

### Engine tabs, accounts in use on Overview and the next reset (2026-12-01)

Operator feedback: Accounts stacked every engine with all its pace charts below each other; the Overview no longer showed which account is in use (its old green "Active" badge had only ever meant a verified login, and since the shared login status an account in use with an expiring token reads a grey "Login in use" beside green idle ones); and neither page said when the next account of a pool gets its quota back.

- **Accounts: one `Tabs` row, a tab per engine switched on** (NAV-4: the page's one local peer-navigation row, proper tab semantics through `ui/tabs`, scrolling inside its strip at 320 px). The engine segmented filter and its "All" view are gone. The tab lives in `UrlFilters` as `engine` (default out of the query string); the default is Claude when it has accounts, else the first engine with accounts. Each tab holds that engine's table, quota pace, Claude's active scopes and the policy; stopped sessions stay above the tabs because they concern every engine. Tab labels carry the account count and, when a login needs attention, a destructive dot plus screen-reader text (VIS-4). The engine group is always open on its tab (the toggle is inert and says why), so `?open=` no longer applies on Accounts; the Overview keeps it. Add account no longer narrows to an engine from the header; an empty tab's Add account preselects its engine.
- **Overview: an account with live sessions** gets the Accounts row's faint `primary` tint and the usage word (Active, Cooldown, Draining) from the shared `rowStatus` beside its login badge, so colour is never the only cue (VIS-4).
- **Next reset**: `poolResets`/`untilPrecise` in `account-state.ts` list the usable accounts' upcoming weekly (Grok: billing period) and 5-hour resets, soonest first, in graded words ("40 minutes", "8 hours 40 minutes", "1 day 14 hours", then whole days "4 days"; one `untilPrecise` for every reset on the page, the drain badge included); passed or unread windows have nothing to come back and are left out (INT-6). The rows of a group are ordered by their next weekly (Grok: billing period) reset, soonest first, accounts without a known reset last (`sortAccounts`, operator decision 2026-12-10: by reset only, problems keep their place and show through their badge). The Accounts group header adds "Next weekly reset: DLS in 2 days" (and the next 5-hour reset where an account still has that window) with the zoned time as `title`/`aria-label`, and the full order in its tooltip; the Overview group's Reset in cell names the account under the time.

Rules checked: NAV-4, VIS-1/4/5, INT-1/6/7, ACC-1/4. No new component, token or exception. Checked: `npm run check` (svelte-check, node tests including the new pool-reset tests), Playwright `admin-accounts*`, `admin-dashboard-usage`, `admin-console`. Not run: other browsers, contrast tooling and screen-reader checks.

### Claude banked resets on Accounts, Needs you and the Pace panel (2026-12-01)

Operator request: with three to five Claude accounts nobody could tell which account holds which redeemable usage-limit reset ("banked reset") and when it expires, nor when spending one helps the pool.

- **Account row**: a second `Badge` in the Status cell, behind an `InfoTip`, when the account holds a reset: "1 reset · 8 d 20 h" (count and time to the first end, `untilPrecise`), `info` tone, `warning` within 10 days (72 h until 2026-12-04); the tooltip names what is held ("1 weekly reset, 2 Fable resets"), the zoned end (`Timestamp absolute`) and where to spend it. A never-checked account shows no badge (its detail row says "Not checked yet"); one that likely received a new campaign grant shows an `outline` "Reset not checked" (INT-6: unknown is never none).
- **Detail row**: "Banked resets" with a summary ("Holds 1 Fable reset; 3 used."), when and by whom it was checked, and one line per grant: kind and what it clears, state in words (Usable now, Not usable right now, Not started yet, Used, Expired), left of total, start/end as `Timestamp`, the server's advice sentence with its corridor as two zoned `Timestamp`s, and the provider's label muted. Live grants are in foreground weight, spent and expired ones muted (VIS-4: words carry the state).
- **Engine header**: "3 banked resets on 2 accounts · first expires: DLS in 20 h" (`poolBankedText`), muted, `warning` text within 10 days (72 h until 2026-12-04), the time with its zoned `title`.
- **Pace panel**: one line "Banked reset: <server recommendation>" below the pace sentence when the server advises one.
- **Needs you**: row `resets` after accounts ("2 banked resets expire within 10 days, the first in 1 d 20 h", detail "1 banked reset is worth using now"; the window was 3 days until 2026-12-04, see the Needs-you note of that date), linking to `/accounts?engine=claude`; same parity fixture as Chatty's starters.

- **Reset early** (any engine): when the server saw a provider give the account its quota back before the window's schedule, an `info` badge "Reset early" in the Status cell for 24 h, its `InfoTip` saying per window "Weekly limit back at 0 % (was 62 %), 3 d 8 h before its scheduled reset." and when it was seen (`Timestamp absolute`). Needs you does not list it (owner decision 2026-12-04: news, not an action).

- **Detail list layout** (operator feedback, same day): the account `<dl>` was one four-column grid (`auto 1fr auto 1fr`) with some values spanning three columns; a spanning entry that fell into the third column wrapped and pushed every later label into a value column, and the spans widened the label column. Each pair is now its own row with a fixed 9rem label column (`grid-cols-[9rem_minmax(0,1fr)]`), two pairs side by side from 1024 px, wide entries (Status, Usage, Identity, Sessions, Server read, Emulated quota, Banked resets) across both after the short ones, stacked below 640 px. The Playwright spec asserts that every label sits on its value's line and that there are at most two label columns.

All wording and every state come from the server (`banked_resets`, `EnginePace.banked`); the console only phrases them (`account-state.ts` banked helpers). Rules checked: VIS-1/4/5, INT-5/6/7, ACC-1 (badges inside labelled `InfoTip` buttons; the tooltip text is also in the detail row), ACC-4 (badges wrap in the status cell at 320 px), NAV-4 (no new navigation). No new component, token or exception. Checked: `npm run check`, node tests `banked.test.ts` and the Needs-you parity fixture, Playwright `admin-accounts-banked-resets.spec.ts` (desktop and 320 px). Not run: other browsers, contrast tooling and screen-reader checks.

### Accounts rebuilt calm: summary per tab, one badge per row, only actionable stops (2026-12-04)

Operator feedback: the page looked pieced together and restless, with many kinds of badges, buttons and colours. The engine tabs sat in the middle of the page, below a page-wide stat strip, the stopped sessions and a search field. The stopped-sessions table listed stops of agents that were long gone. A Fable review of the whole page set the direction; this slice follows it and reverses several earlier decisions:

- **Tabs directly under the title** (reverses 2026-12-01, "stopped sessions stay above the tabs"). The page-wide `StatStrip` is gone: its counts were global while everything below was per engine. The tab dot keeps the cross-engine "needs attention" cue (VIS-4).
- **`AccountSummary` replaces the engine group header row** on Accounts (reverses the always-open `AccountGroupRow` of 2026-12-01). It is an inline `<dl>` strip (VIS-5: no tiles), and colour appears only where the operator has to act. `AccountGroupRow` remains only on the Overview usage table.
- **Columns Account / Login / Now / 5-hour / Weekly / Banked / Actions** (reverses the two-part Status cell of 2026-11-29 and the banked and "Reset early" badges of 2026-12-01). The row has at most one badge: Login is a `Badge` only for a problem, and "OK" is plain text. Now, Banked and "reset early" are words, with their explanations in `InfoTip`s and the detail row. There are no green or info badges.
- **Bars coloured by consequence** (reverses "level colour also when stale"). While another account of the engine has room, a full account is the pool working, so its bar stays `primary`. Warning and destructive colours appear only when no account has room. The age is part of the single caption line ("resets in 2 days · read 27 h ago").
- **Only actionable stopped sessions** (server, `quotaStopActionable`): `GET /admin/quota-stops` lists recovering stops and open stops that a resume from here can continue. It omits closed stops, stops whose agent is gone and stops that only a command on the host could resume (`all=1` still lists every stop). With nothing to act on there is no section. Each row says whether the session still runs or ended. Needs you counts `actionable_count`.
- **Search only from 9 accounts** on the tab. Below that the whole list fits in one glance, and a search field would be one more control to read past.
- "Sign in…" is an outline button, so the row's only filled control is gone. The menu names the same action "Sign in…" (formerly "Renew login…") and drops it while the button shows. An empty scopes list is one line, titled "Where Claude sessions run". The switched-off-engines note moved to the bottom.
- **Stops row** (second review): "Resume…" is a visible outline button and "Mark handled" stays in the menu. The row names the engine and says in one line whether the session is still open or ended. The "N waiting" badge is gone.
- **Summary**: the usage average says over how many usable accounts it runs. "No account has room" (warning) is the one usage state that colours. The next reset counts every enabled account, also one that waits for a sign-in, as the table does. The banked item and the trailing "How this is counted" link are gone; the explanation is the Usage label's tooltip.
- **One duration vocabulary**: `Timestamp` has a `compact` mode ("in 2 d 5 h", "27 h ago"; the exact time stays in `title`). Captions, the summary and the detail row all use it.
- **Detail row** (third review; reverses the 2026-12-01 detail layout and the banked grant history). The order is Login (state, what to do, checked time), Switch target (only for a gap without a sign-in), Now (state, near quota when idle, pace mark or reading age, session hosts), then exceptions (reset early, drain, identity, server read, emulated quota), banked resets, and the muted facts last: Plan (only with a plan name) and one Tokens line. Dropped: Provider e-mail (it is the line under the name; unknown goes to Identity), "Login checked" and "Usage reading" as their own rows, "Sessions: None running". Banked resets list only grants that can still do something. Spent and expired grants are a count ("1 used"). One grant is one line, and how to spend one is said once. Server reasons are capitalised sentences ("Login failed. Refreshed login was…"), and "Not proven: not proven" is gone.
- **Expanding rows**: the accounts and stops tables opt out of the sticky-header scroll cap (`DataTable sticky={false}`). Expanded details made them a nested scroll region that clipped the last row.

Rules checked: NAV-4, VIS-1/4/5, INT-5/6/7, ACC-1 (each plain value sits inside a labelled `InfoTip` button; the summary's tooltip sits outside the `<dl>`, as axe requires), ACC-4 (rows stack below 640 px, Banked on its own line). No new token or exception; `AccountSummary` is a new accounts component. Checked: `npm run check`, Playwright `admin-accounts*`, `admin-dashboard-usage`, `admin-console` (one pre-existing failure: a fixed 2026-11-28 pace fixture in the Overview Needs-you test), API tests `quota-continue` and `chatty`. Not run: other browsers, contrast tooling and screen-reader checks.

### Accounts detail and banked resets (2026-12-04)

Operator feedback on the expanded account row: "the banked resets have to look nicer; a wall of text cannot be the solution, and the whole thing is a wall of text when you expand it." Every value was a sentence, the sessions were said twice, and three identical Fable grants were three near-identical paragraphs.

- **Facts, not sentences** (`AccountDetail`, new). One line per subject with one fixed 9rem label column (Login, Now, the exceptions, Banked resets, Plan, Tokens; a single column also from 1024 px, which **reverses** "two pairs side by side" of 2026-12-01). A value is a state word followed by short facts, each a muted lead-in and a figure or `Timestamp compact`: "OK · Switch target Proven · Last checked 1 min ago", "Draining · Weekly 8% → 50% · Ends in 6 d 15 h · On linear pace · 9 sessions on a, b, c". The state word is plain text in the login's tone (the row above already carries the one `Badge`).
- **Where the sentences went** (**reverses** "every tooltip sentence is also in the detail row" of 2026-11-29 and "in full, in the detail row" of 2026-12-04). A normal state (OK, Active, Draining, Idle) has no sentence in the detail: its explanation is the `InfoTip` of the row's own Login and Now cells, directly above. A state that is not the normal one keeps its one sentence visible under the facts, because an active problem is never tooltip-only (NAV-3, ACC-1): every login state but OK (Sign-in needed, Login failed, Login in use, Login not checked, Paused, Engine off, Not verified yet, Removing), Cooldown, an idle account near quota, and a drain's note (queued behind another drain, no room to pull, sessions going back). Identity, Server read and Emulated quota stay one-line sentences: they only appear as exceptions. The proof gap is the fact "Switch target Not proven" with its reason in an `InfoTip`; the login's own sentence names the same gap.
- **Sessions once**: the count and host links are one fact of the Now line; the cooldown sentence no longer repeats them.
- **Drain** (`drainFacts`): open "Weekly 8% → 50%" and "Ends"/"Resets" (auto); waiting "Target 50% weekly", the reason and "Back"; queued "Target" plus the note; done the reason and "Done". **Reset early** (`earlyResetFacts`): "Weekly 88% → 3%, 3 d before schedule · Seen 1 h ago". **Tokens**: "Access expires in 7 h 28 min · Refresh expires in 27 d 5 h · Refreshed 32 min ago". Kimi's monthly windows are one "Monthly" line.
- **Banked resets** (`BankedResets`, new; `bankedGroups`, `bankedVerdict`, `corridorTrack` in `account-state.ts`). One two-line item per group of live grants that read the same: same kind and state, ends within the same hour, same server advice sentence. "3 × Fable reset" with the grants' titles as a caption; "Expires in 94 d 12 h" (`Timestamp compact`, `warning` text within 10 days, as in the row); then the verdict. The item lays itself out by the room the detail has (a container query on the block, not a viewport breakpoint, because the sidebar and the page inset take from it): from 44rem the three sit on one shared subgrid with the titles truncated (full in `title` and the tooltip); below that, name and expiry share a line and titles and verdict follow.
  - **Verdict**: a word from the server's `advice.state`, never console math: Use now, Use, Keep, Keep until needed, Not needed by the pool, Not usable, Not started yet, or the grant's state without advice. Only "Use" and "Use now" are medium weight. The caption gives a figure where the answer has one ("saves about 35 h without capacity", "Fable used 3% of the weekly limit", "opens in 1 d 11 h", "starts in 2 d") and the server's sentence only where it has none.
  - **Corridor**: for `window`, and `use_now` of a weekly or full reset, the hours are written as a zoned span ("Use 6 Dec, 08:00 – 10 Dec, 05:00 CET", new `formatRange` in `utils/format.ts`: zone named once, both exact ends in `title`, INT-6) and drawn on a 5rem line from now to the item's end, labelled "now" and "expiry". The line is `aria-hidden`: the span beside it says the same. Nothing is drawn for a 5-hour or Fable `use_now` (their `until` is the window's reset) or for `expires_unused` (its hours are where the reset would give back the most, not a recommendation), and nothing when the corridor falls outside the line (VIS-5: no decorative chart).
  - **On demand** (`InfoTip` on the item's name): what the kind clears, each grant's title with its zoned end, "N of M left" and start, and the server's advice sentence.
  - **One muted line** below: "Checked 2 min ago (by the server) · 1 used · Spend one on claude.ai (Settings → Usage) or with /limit-reset in Claude Code".
  - **States**: "Not checked yet · Read when a session runs on this account", "None offered · Anthropic lists none for this account", "Not readable yet · Anthropic's answer: cli_version", "None to use"; "Likely also holds …" for a campaign seen on another account. New (INT-6, stale is not current): when the last check could not list the grants (`eligible: false` with an earlier `eligible_at`), the line reads "Listed 50 h ago; the last check 12 min ago could not read them (cli_version)" instead of presenting the list as checked just now.
- **Width** (`AccountRow`, Accounts page): the open detail is as wide as the table's visible region, not as the table (the engine panel is a size container; the detail's wrapper is `100cqw` less the cell inset and sticks to the left edge from 640 px). When the columns need more room than the region has, the detail wraps and stays in view instead of running off to the right with them.
- **Phone row** (found while checking 320 px): the truncated name and e-mail no longer set the table's width below 640 px (a 19-character e-mail beside "Sign in…" made the table 26 px wider than its region), and "Login OK" keeps its space.

Rules checked: NAV-3 (problems visible), VIS-1 (shared `InfoTip`, `Timestamp`, tokens; no new token), VIS-2 (tabular figures, one label column), VIS-4 (tone only with the words; `warning` only for a login gap and an expiry within 10 days), VIS-5 (no tiles; the one line drawn carries a recommendation), INT-6 (relative times with exact zoned detail; unknown, none and stale kept apart), INT-7 (no reading, not checked, not readable, read failed, paused, sign-in needed, drain queued/waiting/done, no sessions), ACC-1 (`<dl>` with real terms; every `InfoTip` is a named button and holds only an explanation), ACC-4 (390 and 320 px: the table and an open detail row fit without sideways scrolling). No exception; `AccountDetail` and `BankedResets` are new accounts components.

Checked: `npm run check` (0 errors, the known `CommunicatorApiSection` warning; node tests gain the grouping, verdict, corridor, empty/stale-read, drain-facts, early-reset and `formatRange` cases; `npm run slop` clean), Playwright `admin-accounts*` and `admin-quota-emulation` through a scratch config (`admin-accounts:513`, an Axe scan of the pace panel that catches a fading tooltip, and `admin-quota-emulation:98` were already red on the base), captures of three Claude rows (draining with banked resets and a corridor, sign-in needed and never checked, cooldown with a stale banked read) in light and dark at 1440 and 390 px and light at 1024, 768 and 320 px, one with a banked tooltip open, and Codex, Grok and Kimi rows at 1440 px. Paused, Engine off, Removing and a queued, waiting or finished drain were not captured: they rest on the node tests and the unchanged `admin-accounts-drain` spec. The size container on the engine panel and the sticky detail were checked in Chromium only. Not run: a 1920 px capture, Axe on the expanded row, contrast tooling, a screen reader, 400 % zoom and 200 % text, other browsers, and a second reviewer's task pass (usability acceptance pending). Left as is: with "Login not recently checked" in one row and "Sign in…" in another, the Claude table's columns need 1148 px, 24 px more than its region at 1440 px with the sidebar, so the row menu sits behind a local scroll (it did before; the detail no longer follows it); and `cooldown_until` of the banked read is still only used by the server's advice.

### Overview operator dashboard (2026-12-04)

Operator feedback: the Overview looked jumbled and not calm. The Provider/Engines/Runner tabs hid two of three answers, the per-account usage table repeated Accounts, and count tiles, pace rows, waste captions and per-account badges competed. The page is now one read, top to bottom, answering three questions in order:

- **What needs you**: `NeedsYou`, unchanged (same signals, counts, order, `NEEDS_YOU_LIMIT` = 8, calm line, named unreadable signal).
- **Is the fleet healthy**: `FleetHealth`, one bounded band of four cells (EX-1 rewritten; the `StatStrip` `tiles` variant is removed). Hosts: total, online/offline by `hostStatusKind`, hosts needing attention by the Hosts page's `hostAttention` (links to `/hosts?status=attention`). Agents: live and working by `liveness`/`isWorking`, waiting for you by `countNeedsOperator`, or "Agent sessions are off". Accounts: accounts of switched-on engines ("stored accounts" while engine state is unknown), usable, paused, logins needing attention (Accounts' pools). Login verification: verified engines of the switched-on ones, failures, newest check; "Not configured"/"Unavailable" when the runner cannot verify. Each cell has its own loading placeholder, named error with Retry, last-known note when a refresh failed, and is left out without its capability. Every query is one the owning page or Needs you already runs, under the same key.
- **How much quota is left and is the pace OK**: `EngineQuota`, one row per switched-on engine (an engine without accounts says so and links to add one). Bars are the pool mean over usable accounts (`poolQuotaRows`, "avg of N of M" when one does not report), `primary` while an account has room and level colours plus "Near quota"/"No account has room" only when none has (the Accounts rule). Kimi's monthly windows are one caption ("Monthly: total 24% · code 18%"), Grok's period sits in the long column with its word. Next reset is the account that gets quota back first (`poolResets`); Kimi's comes from the pool window, unnamed. Pace is the server verdict as a word in text tone (VIS-4) with the rest of its headline; its loading, error with Retry, stale "Retry quota pace" and the polite verdict announcement are kept, and an unpaced engine shows a dash.
- **Reference**: Login verification (`RunnerStatus`, `#runner`; healthy rows say "OK" in plain text, a badge only for a problem or a running check; times in `Timestamp compact`) and Engine installs (`EngineTable`, `#engines`; the redundant "Status: On" column is gone, switches live on Engines), side by side from 1280 px.

Moved, not lost: per-account plan, usage, reading age, pace marks, the expiring-points breakdown and the full pace sentence are on Accounts (`AccountRow`, `PacePanel`). Removed components: `UsageTable`, `AccountGroupRow`, `PaceSummary`, `PaceWaste`, `PaceMark`, `GrokUsage`, `KimiUsage`. `UsageMeter` gains an opt-in `tone="calm"` and `ariaLabel`. All engines switched off is one `StateBlock` with "Configure engines" instead of three. Legacy links `?tab=runner`, `?tab=engines#engines` and `?tab=provider` scroll to `#runner`, `#engines` and `#usage` (Needs you, Chatty and Engines still emit them; the API's needs-you port and its parity fixture are unchanged).

Rules checked: NAV-1 (every part links to its owner), NAV-4 (no tab row left), VIS-4 (verdicts and states in words), VIS-5 (one band, flat table, at most one badge per row), INT-6 (scope on every number; age where the source has one: "avg of N", last-known reading age, pace computed time, runner checked time. The host, agent and account cells are live lists kept current by events and say "Last known" when a refresh fails; the header "Updated" time covers the overview and accounts snapshots), INT-7 (loading, error/Retry, stale, empty, all-disabled), ACC-1/ACC-4 (headings are links, meters named per engine and window, rows stack below 640 px with the two bars side by side, no horizontal scroll at 320/390 px). Checked: `npm run check`, node tests `overview.test.ts`, Playwright Overview specs (`admin-dashboard-usage`, `admin-console`, `admin-kimi`, `admin-quota-emulation`, `admin-design` and the other specs that open the dashboard), README shots in both themes and a 390 px capture. Grok's emulated short window now reaches the pool rows too (`poolQuotaRows`), so the Overview names it for every engine. Not run: other browsers, contrast tooling and screen-reader checks.

**Review pass (2026-12-04, independent review of the rebuild).** Findings and the decisions taken:

- **Login verification appears twice, on purpose, but only once in detail.** The band cell stays (it answers "can logins be verified" at a glance and is the heading link to `#runner`). The section stays mounted because `#runner` is a live target (Needs you, Chatty, legacy `?tab=runner`) and the only home of per-engine Run verification, failure detail and the Claude login-expiry line. It no longer repeats the band: a ready runner has no status strip, each engine is one 40 px line ("Codex · OK · Checked 15 min ago · Run verification"), the last success is named only when it is not the last check, and the play icons are gone. A badge appears only for Failed or a running check.
- **"Not configured" is not red** (VIS-4: `warning` is "warnings and degraded state", `destructive` is failure). Without `AUTH_RUNNER_URL` existing verified logins keep serving and only new stores are refused; it is how the installation is set up, and Needs you does not count it. Band and section now say **Not configured** in `warning`, and both name the consequence ("New logins cannot be stored") instead of "Logins cannot be verified". A configured runner that cannot run (shared secret missing) is **Unavailable** in `destructive`, the same word in both places (the section said "Failed"). `RunnerStatus` badges use the muted `danger`/`warning` pairs like Accounts, never the solid `destructive` fill.
- **No runner status is unknown** (INT-6). `runner: null` read "Not configured" in the band while the section said "No runner status reported"; the band now says "No status reported".
- **Figures are never coloured and words are never figures.** A cell's 24 px figure stays ink; the red 24 px "Not configured" is gone. A state in words takes the figure's line at section-heading size.
- **Pace colours only "Too hot".** "Room to spare" was `info` blue, which read as the one hyperlink in a column where every verdict is a link; expiring quota is information (the detail line says how much), so it is ink like "On course".
- **Only what the operator may read is requested.** `FleetHealth` created the host list query without `hosts.read` (a 403 on a real server); it is now `enabled` by the capability (`hostsListQueryOptions`).
- **Tablet and small-laptop widths.** Between 640 and 1279 px the six columns did not fit beside the rail or sidebar: the Pace column was cut off at 768 px and wrapped one word per line. The table now stacks below 1280 px (`DataTable reflow="xl"`): engine | logins, the two bars, next reset | pace, two columns per row; on a phone only the bars share a line.
- **Small widths.** At 320 px the second meter's value was clipped ("4" of "42%"): the inline meter's value column is `w-10` on the Overview (`UsageMeter valueClass`), which also brings each figure next to its bar on desktop. An engine with only a long window (Grok) starts it in the first phone slot instead of leaving a gap (the reflow rule overrode `max-sm:hidden`, so those cells use `!hidden`). Logins and the account line do not wrap at 1280 px; the two reference sections have one-line descriptions so their lists start on the same line.
- **One duration vocabulary** (INT-6). Engine installs said "checked 12m ago" per row, without an exact time; the release lookups' age is now said once under the table ("Releases checked 12 min ago", `Timestamp compact`, the oldest lookup) and a row names its own check only when that lookup is stale.

Left as is: the agents and accounts consequence lines are not links (their target is the cell heading's); an unconfigured runner is still not listed in Needs you (owner decision); `NeedsYou` and the page still create the accounts, runner, approvals and overview queries without a capability gate, as on the base. Lost-information check against the base components: per-account plan, usage, reading age, pace marks, the emulated-quota captions, both pool resets and the expiring-points breakdown are on Accounts (`AccountRow`, `AccountSummary`, `PacePanel`); nothing is without a home.

Rules checked in this pass: VIS-4, VIS-5, INT-6, INT-7, ACC-1, ACC-4. Checked: `npm run check`, `overview.test.ts`, the Playwright specs that open the Overview through the scratch config, captures at 1440 (both themes), 1280, 1279, 1024, 768, 390 and 320 px in the healthy state and with the runner not configured, without status and with a failing engine; axe (serious and critical) on the band and the quota table at 1440, 1000, 768, 390 and 320 px. Not run: other browsers and screen-reader checks.

**Needs you: what waits on a person (2026-12-04, owner decisions).** Three changes to the list, on the Overview and in Chatty's starters alike (one parity fixture, `api/test/fixtures/needs-you-parity.json`):

- **Unclaimed feedback reports are gone** ("unclaimed feedback reports raus"). The row, its source and its Chatty question are removed; the Overview no longer reads `/admin/feedback/summary`. The top bar's reports chip and Activity › Feedback are unchanged.
- **Near quota no longer lists an account** ("account near quota is not important for that"). The `accounts` row counts only logins that need attention (sign-in needed, login failed) and says so in the band's and the quota table's words: "2 account logins need attention", always `danger`, no detail line. A full account waits on its reset, not on a person; it stays visible where quota is read: the warning bars with "Near quota" / "No account has room" in Quota by engine, and Accounts.
- **Banked resets are listed from 10 days before they end** ("expiring (<10 Days) Resets are important"; was 72 h). `BANKED_EXPIRY_WARN_MS` is 10 days in `account-state.ts` and in the server port, so the Accounts row's Banked text and the engine header take their `warning` tone in the same window that lists the reset here. The row names the soonest end as a live `Timestamp compact` with the exact zoned time in its title ("3 banked resets expire within 10 days, the first in 1 d 20 h"; a single one: "1 banked reset expires within 10 days, in 8 d 12 h"; INT-6: a relative time is rendered, never stored in a sentence). Chatty's starter keeps the sentence without the time. The 48 h push to the companion app is unchanged.

This supersedes the Needs-you statements of the dated notes above (the navigation note's list with "unclaimed feedback" and "near quota", "Pool-aware quota state" of 2026-11-26 for the Needs-you row, and the 72 h / "within 3 days" of the banked-resets note); the pool rule itself still governs Quota by engine, Accounts and Engines.

Owner decision the same day: the `resets` row no longer lists accounts that got their quota back before the scheduled reset (news with nothing to do, like near quota); Accounts keeps its "reset early" caption for a day. `stops` (sessions stopped at a usage limit) offers Resume or Mark handled and is an action.

Rules checked: VIS-4, INT-6, INT-7. Checked: `npm run check`, `api` `tsc --noEmit` and `vitest run test/unit`, the Playwright specs that open the Overview or Chatty's starters through the scratch config.

### Account quota reserve (2026-12-04)

Owner request: Claude and ChatGPT share one quota between the web chat and coding, so each account can keep a reserve (0-50 %) for the operator. Three surfaces change; nothing else on Accounts moves:

- **Quota policy dialog** (`AccountDialogs`): a **Reserve (% of quota)** number field below `QuotaPolicyEditor`, in its own form with its own **Save reserve** (`PATCH /admin/accounts/:id`), because the shared policy editor saves a different document. Hint text says what it does and that 0 keeps none; out-of-range input is a named field error (`FormField`), the button is disabled while unchanged, invalid or saving; `Saving…`/`Reserve saved: N%` are `role="status"`, a failure `role="alert"`. Gated by `auth.manage`, like the dialog's action.
- **Usage meters** (`UsageCell`): a thin tick in `foreground/70` at `100 - reserve` on the provider's windows (never on an emulated budget). The tick is `aria-hidden`; the cell's accessible name and its tooltip say "R% reserved for your own use from X%". Bar colour and figure stay the raw reading.
- **Row usage word** (`usageState`): **Reserve**, neutral, when only the reserve puts the account at its hand-over ceiling (reserved score at or over it, raw below it), with "R% kept for your own use; sessions move to other accounts until it resets." and the reset time. Raw at or over the ceiling stays **Cooldown**. A reserve never raises Needs you.

Rules checked: VIS-4 (the reserve is a state in words and a non-colour mark, not a warning colour; neutral because nothing is wrong), INT-6 (figures are the raw use with their unit; the reserve is stated as a share and where it begins; the reset time uses `Timestamp`), INT-7 (saving, saved, field error and request failure states), ACC-1 (the field is labelled with hint and error wired through `aria-describedby`/`aria-invalid`; axe on the dialog is clean). Checked: `npm run check`, node test `account-state.test.ts`, Playwright Accounts specs including the new reserve case. Not run: other browsers, screen-reader checks and screenshots in both themes.

### Change backend menu (2026-12-06)

Owner request: switching who answers a gateway API was slow (two selects per API, a dialog with an explicit save per gateway key). One `BackendMenu` (`DropdownMenu` with labelled `Group`s and `RadioGroup`s) now replaces the "Answered by" select on the Routing tab's Exposed APIs rows and the "Answered by" cell of every gateway key. Its groups: **Default** (the API's own engine, or for a key **API default (…)**), **Engines** (fleet-enabled engines only, from `useFleetEngines()`; a key's switched-off engine stays listed, disabled with "(off)"), **API keys (Provider)** with **Any … key** (failover order) and each stored key of that provider (paused or rejected keys disabled with the reason), and **If no key can answer** (**Fail (503)** / **Use the subscription**), shown only on a provider choice. A stored key is a real pin: it goes first, ahead of the credit order, and the provider's other keys still take over.

This slice changes two rules of the 2026-11-28 slice on purpose:

- **INT-3**: a menu choice saves immediately and says so. The trigger shows a spinner while pending and the new label afterwards, and a refusal stays beside the row as `role="alert"` (INT-5). `KeyRoutingDialog` stays the explicit-save path for name and details, and gains a **Provider key** select (any key or one key first) so the dialog and the menu remain equivalent.
- **INT-4**: the billing `ConfirmDialog` now opens only where billing **starts**, i.e. a move from a subscription answer onto a provider key, per API and per gateway key. It names the key ("Answer /v1 with OpenAI · Key 1?"), says it is tried first and still cannot be confirmed without a usable key. Key to key, Any, the fallback and the way back to a subscription apply at once, because they start no new bill.

On an API the menu posts the backend first and the source second, so the old engine never answers in between. A key's provider choice carries the effective fallback, so "then subscription" is not lost when a key that followed the API gets its own route. Provider keys: each key shows a **Pinned** badge (with "Tried first for /v1 and 2 gateway keys" as its title) and the delete confirmation names the pins it clears. Without `keys.manage` the trigger is disabled and names the capability (INT-1); the engine items of an API also need `settings.manage`, and the provider items need `auth.read_metadata`, each disabled with the reason. The parents read the provider-key query eagerly (`$effect`), because a list read first inside the menu's portaled content never updated.

Rules checked: INT-1/3/4/5/7, ACC-1/3 (menu items are `menuitemradio` with `aria-checked`; the trigger's accessible name is "Change backend of <target>: <choice>"), VIS-4 (Pinned and the fallback are words). No new exception: this slice supersedes the old wording.

Checked: `npm run check` (svelte-check 0 errors, node tests incl. the new `gateway-model` and `provider-key-model` cases, slop), Playwright `admin-api-access`, `admin-provider-keys` and the five related API-keys specs (148 tests). Not run: the full Playwright suite, other browsers, screenshots in both themes, screen-reader checks.
