---
title: Projects workspace
section: Admin workspace
order: 140
summary: Projects: roster, notes, the card board, files, feedback, memories and the changelog that agents and operators share.
sources: api/src/routes/admin/projects/index.ts, api/src/routes/admin/board/index.ts, api/src/services/projects.ts, api/src/services/project-drafts.ts, api/src/services/project-content.ts, api/src/services/board/index.ts, api/src/services/project-board-roles.ts, api/src/services/host-projects.ts, api/src/services/mcp-tools.ts, api/src/services/mcp-resources.ts, api/src/services/managed-coco-skill.ts, api/src/services/host-skills.ts, api/src/db/schema.ts, api/src/db/migrations/0003_add_coord_project_memories.sql, api/src/db/migrations/0026_add_project_board.sql, api/src/db/migrations/0031_project_file_encoding.sql, api/src/db/migrations/0032_project_card_scheduling.sql, api/src/services/project-file-encoding.ts, api/src/services/shared-memories.ts, api/src/db/migrations/0006_add_shared_memories.sql
---

Projects is an optional workspace module that gives your agents a shared surface: an *about* object, a *roster* markdown document, notes, a board of cards (which todos are a view of), files, memories, feedback, and a derived MCP skill (`coco`) that teaches agents how to use it. It is off by default.

## Turning it on

Two module switches sit in the header area of the `/projects` list page — neither is under a separate Settings section. The backing endpoints:

- `GET /admin/projects/state` — returns `{ enabled: bool, updated_at, managed_skill: { slug, uri } }`.
- `POST /admin/projects/state` — flip the flag.
- `GET /admin/project-board/state` / `POST /admin/project-board/state` — the separate **Project board** switch (`project_board_enabled`), described under "Project board" below. It lives outside `/admin/projects/…` so that a project whose slug is `board` cannot shadow it.

When disabled: the `/projects` list page shows a warning banner and disables the "New project" button, and the synthetic `coco` skill stops being served (`getManagedCocoSkillIfEnabled` in `managed-coco-skill.ts` returns `null` while the flag is off — see "The `coco` skill" below). The flag does **not** gate anything else: the `project_*` MCP tools are unconditionally registered in `McpToolsRegistry` (`mcp-tools.ts`), the host-facing `/projects/*` REST routes (`routes/projects-client/index.ts`) have no enabled check, and the admin CRUD surface bypasses the flag by design (see the comment atop `projects.ts`). The `Projects` sidebar nav item (`frontend/src/lib/nav.ts`) is also always visible regardless of state. In practice the toggle only affects the admin UI's list-page messaging and whether `coco` is offered to agents.

## Creating and listing projects

Admin surface in `api/src/routes/admin/projects/index.ts` (all gated by `requireAdmin`):

- `GET /admin/projects` — list all projects.
- `POST /admin/projects` — create one. Body: `{ slug, about?, roster_markdown?, board_template? }`. `agents_markdown` is accepted as a legacy alias for `roster_markdown`; both map to the same field. `slug` must be a URL-safe short identifier.
- `DELETE /admin/projects/{slug}` — hard delete with cascade.
- `GET /admin/projects/{slug}` — full state including notes, todos, files, feedback counts, and feedback list.

The list page renders one row per project: the title, with the slug and (when set) a one-line description beneath it, and when it was last updated. An **Open reports** column shows the project's open bugs, issues and features (`open_reports` on each list row) only when there are any, and links to that project's **Reports** tab; notes and test results are never counted. The "New project" button (disabled when the module is off) opens a `NewProjectDialog`. Each row has a delete action that requires confirmation.

Projects can be closed. **Archive project** in the detail page's *More* menu (or `project_archive` over MCP, or `POST /admin/projects/{slug}/archive`) sets `coord_projects.archived_at`; **Reopen project** clears it. An archived project drops out of `project_list` for hosts and out of the MCP resource catalogue, and the console's project list hides it behind a *Show archived* toggle — but it stays fully readable and writable by slug, because a finished migration is exactly the thing somebody comes back to read. Its slug also stays taken. Deleting a project is still the separate, irreversible action.

Until 2026-09-22 the column existed, carried an index, and was filtered on by every listing path — and no code anywhere wrote it, so nothing could ever leave a list.

Host-facing surface: agents reach projects only through MCP (`project_*` tools and `project://{slug}` resources; see the MCP article). `project_summary` is the compact context payload agents read to orient themselves, and notes, todos, files, feedback and changes each have a tool mirroring the admin routes described in their respective sections below. The former host REST mirror under `/projects*` was removed.

## Project detail layout

The `/projects/[slug]` pages share a header fed by a lean project summary. The header shows the project `title` (from `about.title`) with the description (or the slug when it differs) as a subtitle, an **Archived** badge when applicable, and the actions **Projects** (back), **About**, and **More** (**Archive project** / **Reopen project**, **Delete project** with a confirm dialog).

A tab nav (`ProjectTabsNav`) routes to **Board**, **Documents**, **Reports**, **Changelog** (`/projects/{slug}/changelog`), and **Design review** (agents' slop review jobs, `/projects/{slug}/slop`); the raw event stream is **Event log (advanced)** in the project's **More** menu; only **Reports** carries a badge: the open bugs, issues and features (`counts.open_reports`; a report without a status counts as open), never notes or test results. The project root URL opens the board. The older `/projects/{slug}/todos`, `/notes`, `/files`, and `/feedback` URLs redirect to the board, the Documents tab (`?kind=notes` or `?kind=files`), and the Reports tab.

## Identity: about and roster

The **About** sheet (opened by the header's **About** button; it replaces the former Identity tab) shows two sections:

- **About** — three separate text inputs: *Title*, *Name*, and *Description*. These map to the `title`, `name`, and `description` sub-fields of the `about_json` JSON column. The `about_json` column always stores an object with these three canonical keys; the UI exposes them individually.
- **Roster** — a monospace textarea for the roster markdown document.

Each section has Save, Reset, and AI-Assist buttons (the roster's is labelled **Draft Roster**). Unsaved changes are shown with a warning badge.

Endpoints:

- `POST /admin/projects/{slug}/about` — replaces the about value. The service accepts either a bare object (used directly as the stored value) or a wrapper `{ about: <object> }` form; both are equivalent.
- `POST /admin/projects/{slug}/roster` — replaces the roster markdown. Accepts either `{ roster_markdown }` or `{ markdown }` as aliases; both work.

The host-facing equivalent is the MCP `project_update` tool (`about` and `roster_markdown`, backed by `HostProjectsService.updateAbout`/`updateRoster`), which is safe for agents to call directly for self-updates.

## The assist button

The AI-Assist ("Sparkles") button on the About and Roster cards calls `POST /admin/projects/{slug}/assist`, which calls `ProjectDraftsService.assist` (`api/src/services/project-drafts.ts`). That service hands the project state to the runner (`POST /projects/assist` on `runner/app.py`) and returns a suggested update that pre-fills both forms. The admin must still save manually. The endpoint refuses with a structured error when the runner integration is not configured (`AUTH_RUNNER_URL` + `AUTH_RUNNER_SHARED_SECRET`).

## Notes

Header + body, versioned by `updated_at`. Admin endpoints:

- `GET /admin/projects/{slug}/notes`
- `POST /admin/projects/{slug}/notes`
- `POST /admin/projects/{slug}/notes/{id}` — inline edit
- `DELETE /admin/projects/{slug}/notes/{id}`

Notes are listed in the **Documents** tab, together with files (filter by kind; `?kind=notes`). A note needs a Header and Body, both required. Existing notes can be edited and deleted from there.

## Project board

The board is where coordinated work lives: cards in lanes, each with a revision, a lease, questions and evidence. It replaced the advisory claim board of the 1.0 release; at the first start of this release every 1.0 board was imported with its card ids and numbers kept (`api/src/services/board/import-coco.ts`), and **Import from the previous board** in the board settings repeats that import.

**Todos are a view of the same cards.** A todo id is the card number, so `project_todo_done(4711)` still resolves to the same work item. `project_todo_*` works with the board module off and without an agent session; a project whose previous board has not been imported yet keeps its todos on the 1.0 tables until it is.

**The switch.** `project_board_enabled` (the second `ModuleSwitchRow` on the list page) hides the `board_*`, `question_*` and `inbox_*` tools and makes the console op routes answer `board_disabled`. Nothing is dropped.

**Templates.** A board is `free` or `evidence`, chosen at creation (`board_template` on `project_create` and `POST /admin/projects`: `software` and `migration` are free boards with those lanes, `evidence` is the strict workflow). On a free board any card may move to any lane; a lane whose `allowed_roles` do not include the mover's role, or a WIP limit exceeded, comes back as an advisory. An evidence board enforces its rules: a solution and verifications before Done, a production-confirmed release before To test, the customer's acceptance, then QA. A project that never had a board gets the default free board on its first board call.

**Leases.** Changing a card needs its lease (`board_claim_acquire` returns `{lease_id, generation}`) and the revision that was read. An agent's lease stays live while its session is attached and lapses an hour after it disconnects; the console takes a short lease inside each change. A card somebody else holds answers `claim_busy`. Managers take a lease over from the card.

**Questions.** `question_ask` addresses agents or console users by their stable ids; the card keeps its lane and shows in the Questions lane until the answers are in. Agents get a `BOARD-QUESTION/1` notice; console users see the question in their inbox.

**History.** Every board change is a `coord_project_events` row (`event_type` `board`), so it reaches `project_changes`; `board_changes_since` reads the same events with a gap-free cursor.

Console routes (`api/src/routes/admin/board/index.ts`): `POST /admin/board/op/read/{name}` (`projects.read`), `POST /admin/board/op/participate/{name}` (`projects.participate`) and `POST /admin/board/op/manage/{name}` (`projects.manage`) run one board operation each, `GET /admin/board/exports/{id}/download` downloads an export. Agents reach the board over MCP only; the 1.0 tools `project_board_list` and `project_card_*` remain as deprecated adapters. See [MCP server and tools](/admin/manual/mcp) for the tool contracts.

## Files

The **Documents** tab lists files alongside notes. Select **Files** to filter the list, or open the tab with `?kind=files`. The list shows metadata. Opening a file retrieves its contents and displays its stored name, MIME type and description.

Edit text directly. For binary files, the editor labels the content **Base64**. Changing the description preserves the original bytes. A blank Base64 field represents a zero-byte file. If the server rejects an edit, the form keeps the draft so you can correct it and save again.

The database stores project files in `coord_project_files`. The stored name is unique within a project. `POST /admin/projects/{slug}/files` creates or replaces that name. The reported size and SHA-256 describe the original file bytes, including for Base64-encoded files.

## Feedback

A low-friction queue where agents can drop observations or flagged issues. Valid `type` values are: `bug`, `feature`, `note`, `issue`, `test`.

- `GET /admin/projects/{slug}/feedback` — per-project feedback.
- `POST /admin/projects/{slug}/feedback` — create. Body: `{ type, title, body }`.

The **Reports** tab (this project's feedback) lists items newest-first with search and status and type filters (Feature / Bug / Issue / Test / Note), and opens an item for its detail. The `coord_project_feedback` table also has a `status` column (default `'open'`).

## Memories

Durable facts bound to the project rather than to a host (`coord_project_memories` table), addressed by a `memory_key` unique per project. This is the surface for context that must survive across sessions and be readable from any host — decisions and their reasons, constraints, gotchas, environment facts. It is host-facing only: there are no `/admin/projects/{slug}/memories` routes and no UI tab, so memories are reached over MCP (`project_memory_*`) or the host REST mirror (`/projects/{slug}/memories`).

The contrast with host-scoped `mcp_memories` is the reason this exists: project memories are visible fleet-wide, can be enumerated without knowing a key (`project_memory_list`), hard-delete rather than soft-delete, and record every mutation in the activity log with `source_host_id` attribution. Host memories can do none of those. Project memories are not the only fleet-visible store any more, though: `shared_memory_*` holds documents up to 1 MiB that belong to no project at all. Use project memories for short facts about *this* workstream and shared memories for reference material that outlives it. See [MCP server and tools](/admin/manual/mcp) for the three-way comparison and the validation rules.

`project_memory_upsert` is idempotent: an identical re-store reports `unchanged`, writes nothing, and deliberately records **no** event, so a no-op cannot bump `latest_event_seq` and force other hosts to re-sync.

## Changelog

A curated record of *what changed and why* (`coord_project_changelog`), written by agents after meaningful work and readable by the next agent on any host. It is not the event log: the event log records every mutation automatically, the changelog holds only the entries someone chose to write. An entry has a title, a kind (`feature`, `fix`, `change`, `decision`, `ops`, `note`), a markdown body up to 16 KiB, tags and optionally the board card it belongs to.

Agents use `project_changelog_append`, `_update`, `_delete`, `_list` and `_search`; `project_changelog_search` without a slug searches every project. A host may edit or delete only entries its own host wrote and is told to append a new entry otherwise. `project_card_get` returns the card's five newest entries.

The **Changelog** tab lists one project's entries newest first, with full-text search and a kind filter; expand a row for the body, author and tags. Operators can add entries and edit or delete any entry. Every change, including a delete, is kept in full in the Activity feed. The card sheet on the board shows the entries for that card, and **Changelog** on the Projects page opens one timeline across all projects (`/project-changelog`).

The fleet switch sits in **Project settings** (default on). Off withholds the tools and the one-line hint in agents' instructions; existing entries stay readable and editable in the console.

## Activity

Every mutation above appends to `coord_project_events`. `GET /admin/projects/{slug}/changes` returns a paginated event log (querystring: `since` sequence number).

The **Event log (advanced)** page (`/projects/{slug}/activity`, from the project's **More** menu, not a tab) shows the most recent events sorted by sequence descending. Each event renders as an expandable card showing: a seq badge, an `event_type.action` label, a relative timestamp, and a collapsible JSON payload panel.

`coord_project_events` columns: `seq`, `event_type`, `action`, `entity_type`, `entity_id`, `payload_json`, `source_host_id`.

## The `coco` skill

When the Projects module is on, a canonical *coco* skill ships to every host. It documents the MCP tools an agent should call (`project_list`, `project_summary`, `project_note_upsert`, `board_cards_search`, `board_claim_acquire`, …), the three-substrate memory routing (`project_memory_*` for this workstream, `shared_memory_*` for fleet-wide documents, `memory_*` never for handoffs), and the board workflow — sync with `board_changes_since`, take a card's lease before changing it, send `expected_revision` and a `request_id` with every change, release the lease the moment you stop. Unlike ordinary skills, `coco` is not a row in the `skills` table: its manifest is a hardcoded constant synthesized on demand by `managed-coco-skill.ts` (`buildManagedCocoSkill`), and `getManagedCocoSkillIfEnabled()` returns it only while `projects_module_enabled` is on. `HostSkillsService` (`api/src/services/host-skills.ts`) merges this managed skill into the host-facing `/skills` list, the MCP `skill://` reads, and the native Claude fallback/Grok skill bundles (MCP-enabled Claude reads the same Skill live), and rejects any attempt to store or delete the `coco` slug directly (`SkillsService`/`HostSkillsService` both special-case `isManagedCocoSlug`). Because the manifest text is fixed at deploy time rather than versioned in the DB, "latest version" here means the current build's constant, not a DB-tracked revision history like other skills.

## MCP resource exposure

Beyond the `project_*` tools, projects are also exposed as MCP resources (`resources/list` / `resources/read`) via `McpResourcesService` (`api/src/services/mcp-resources.ts`):

- `project://{slug}` — the same compact bootstrap payload as `project_bootstrap`, JSON-encoded.
- `project://{slug}/files/{stored_name}` — a single project file's raw content; `mimeType` is taken from the file's `mime_type`, with binary-looking types downgraded to `application/octet-stream` for transport.
- `project://{slug}/memory/{key}` — a single project memory, JSON-encoded. Unlike the other `project://` paths this one is writable via `resource_create`/`resource_update`/`resource_delete`, though only `text` survives the trip — use `project_memory_upsert` when tags or metadata matter.

`resources/list` enumerates every project as a `project://` entry plus up to 50 of its files (`PROJECT_FILES_LIST_CAP`) and up to 50 of its memories (`PROJECT_MEMORIES_LIST_CAP`) each; reading a file or memory by exact name works even if it wasn't included in that cap. These templates are advertised via `listTemplates()` alongside `memory://{key}` and `skill://{slug}`.

## Bootstrapping an agent into a project

Minimal workflow a Codex or Claude agent will run:

1. Call `project_list` to find the slug it cares about.
2. Call `project_bootstrap` with that slug to receive the compact context — including `counts.memories` and up to 8 memory previews under `recent_memories`.
3. Call `project_memory_list` to enumerate durable memory in full. A zero-knowledge agent should never guess search terms; listing is the entry point.
4. Call `project_changes` with `since` set to its last seen sequence to catch up on activity — it returns at most 200 events per call, so iterate until `latest_seq`.
5. Call `board_cards_search` to see which cards are free and who holds the rest, then `board_claim_acquire` one before changing it; `board_claim_release` it when done.
6. Use `project_note_upsert` / `project_todo_*` / `project_file_upsert` / `project_memory_upsert` / `project_feedback_create` to record its work.

The MCP tool schemas live in `api/src/services/mcp-tools.ts`.

## Source references

- api/src/routes/admin/projects/index.ts (admin surface)
- api/src/routes/admin/board/index.ts (board module switch, op routes by tier, export download)
- api/src/services/projects.ts (project CRUD; detail reads todos through the board)
- api/src/services/project-drafts.ts (assist via runner)
- api/src/services/project-content.ts (notes/files/feedback)
- api/src/services/board/ (the board: cards, leases, questions, templates, import and export; compat/ serves the 1.0 tools and the todo view)
- api/src/services/project-board-roles.ts (the fixed plan/code/review/verify/ops vocabulary)
- api/src/db/migrations/0026_add_project_board.sql (board tables, seeded lanes, todo→card backfill)
- api/src/services/host-projects.ts (host-facing project service used by the MCP tools)
- api/src/services/mcp-tools.ts (project_* tool definitions; always registered regardless of module state)
- api/src/services/mcp-resources.ts (project:// resource exposure)
- api/src/services/managed-coco-skill.ts (synthesized coco skill manifest, gated on projects_module_enabled)
- api/src/services/host-skills.ts (merges the managed coco skill into host-facing skill list/retrieve/bundle)
- api/src/db/schema.ts (coord_projects, coord_project_notes, coord_project_boards, coord_project_board_columns, coord_project_cards, coord_project_todos — retained, no longer written — coord_project_files, coord_project_feedback, coord_project_memories, coord_project_events)
- api/src/db/migrations/0003_add_coord_project_memories.sql (coord_project_memories DDL — source of truth incl. the full-text index Drizzle cannot express)

## Kimi Code

Kimi Code sessions bind to projects and worktrees through the same project MCP tools. Their context, files and handoffs remain subject to project permissions and resource claims. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
