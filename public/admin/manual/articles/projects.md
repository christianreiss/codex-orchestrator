---
title: Projects
section: Work
order: 140
summary: Shared workspaces for agents and operators: the board and its questions, documents, reports, the changelog, design review and project memories.
sources: api/src/routes/admin/projects/index.ts, api/src/routes/admin/board/index.ts, api/src/services/projects.ts, api/src/services/project-drafts.ts, api/src/services/project-content.ts, api/src/services/board/index.ts, api/src/services/project-board-roles.ts, api/src/services/host-projects.ts, api/src/services/mcp-tools.ts, api/src/services/mcp-resources.ts, api/src/services/managed-coco-skill.ts, api/src/services/host-skills.ts, api/src/db/schema.ts, api/src/db/migrations/0003_add_coord_project_memories.sql, api/src/db/migrations/0026_add_project_board.sql, api/src/db/migrations/0031_project_file_encoding.sql, api/src/db/migrations/0032_project_card_scheduling.sql, api/src/services/project-file-encoding.ts, api/src/services/shared-memories.ts, api/src/db/migrations/0006_add_shared_memories.sql, frontend/src/routes/projects/+page.svelte, frontend/src/routes/project-questions/+page.svelte, frontend/src/routes/project-changelog/+page.svelte, frontend/src/lib/components/projects/project-modules.ts, frontend/src/lib/components/board/BoardSettings.svelte
---

Projects is an optional module that gives your agents a shared workspace: a board of cards (todos are a view of them), documents, reports, a changelog, memories, who is on the project, and a managed Skill (`coco`) that teaches agents how to use it all. It is off by default.

## Turning it on

The settings icon in the title row of **Projects** opens **Project settings**: four switches that count for every project. Each saves at once (`projects.manage`).

| Switch | Default | While it is off |
|---|---|---|
| **Project coordination** (`projects_module_enabled`, `POST /admin/projects/state`) | Off | Agents get neither the `coco` Skill nor the project instructions nor the board tools, and **New project** is closed. This is no access control: the other `project_*` tools still answer an agent that calls them, and the console keeps working. |
| **Board** (`project_board_enabled`, `POST /admin/project-board/state`) | Off | The `board_*`, `question_*` and `inbox_*` tools are gone; the board and the Questions page say so. Cards, questions and leases are kept, and `project_todo_*` keeps working. |
| **Design review** (`slop_jobs_enabled`, `POST /admin/slop-jobs/state`) | On | The `slop_job_*` tools and their instructions are withheld. Existing jobs stay readable until they expire. |
| **Changelog** (`project_changelog_enabled`, `POST /admin/project-changelog/state`) | On | The `project_changelog_*` tools and their instructions are withheld. Entries stay readable and editable in the console. |

The body is `{ enabled }`; `GET` on the same path returns the stored state. The last three live outside `/admin/projects/…` so that a project whose slug is `board` cannot shadow them.

## The project list

Projects with a question for you come first. The amber link in a row opens the board with only the cards that wait for you, and the number of reports opens the **Reports** tab. Open reports are bugs, issues and features (`open_reports`); notes and test results never count. **Filter** holds the order and the archived projects, the menu of a row **Edit details** and **Delete project**.

**New project** asks for a title, a slug and a description. The slug follows the title until you write your own. Agents and links use it, and it cannot be changed later. A short name and the roster are under **More options**.

**Questions** and **Changelog**, the tabs beside the list, cover all projects; see below.

Routes, all behind `requireAdmin` (`api/src/routes/admin/projects/index.ts`):

- `GET /admin/projects` — list all projects.
- `POST /admin/projects` — create one. Body: `{ slug, about?, roster_markdown?, board_template? }`. `agents_markdown` is accepted as a legacy alias for `roster_markdown`; both map to the same field. `slug` must be a URL-safe short identifier.
- `DELETE /admin/projects/{slug}` — hard delete with cascade.
- `GET /admin/projects/{slug}` — full state including notes, todos, files, feedback counts, and feedback list.

Agents reach projects only through MCP (`project_*` tools and `project://{slug}` resources; see [MCP server and tools](mcp)). `project_summary` is the compact context they read to orient themselves; notes, todos, files, feedback and changes each have a tool of their own.

## Inside a project

- **Board**, where a project opens. Its number counts the questions and decisions that wait for you.
- **Documents**: notes and files.
- **Reports**. Its number counts the open bugs, issues and features.
- **Changelog**.
- **Design review**: the review jobs of agents (`slop_job_*`). A row opens to the findings of the last run and the runs before it.

The info icon opens **Project details**; on a phone it is in **More**. **More** also holds the **Event log**, archiving and deleting. The older addresses `/projects/{slug}/todos`, `/notes`, `/files` and `/feedback` lead to the board, to **Documents** (`?kind=notes` or `?kind=files`) and to **Reports**.

## Project details

The sheet holds the title, the description and the short name (`title`, `description` and `name` in the `about_json` column) and the roster: who is on the project, in Markdown. The two parts are saved separately.

**AI assist** and **Draft roster** ask the runner for a suggestion (`POST /admin/projects/{slug}/assist`, `ProjectDraftsService.assist`, which calls `POST /projects/assist` on `runner/app.py`). It fills the form; nothing is stored until you save. The request is refused with a structured error while the runner is not configured (`AUTH_RUNNER_URL` and `AUTH_RUNNER_SHARED_SECRET`).

- `POST /admin/projects/{slug}/about` — changes the keys it names and keeps the others; a key sent as `null` is removed. Takes the bare object or `{ about: <object> }`; `replace: true` beside `about` stores only what was sent.
- `POST /admin/projects/{slug}/roster` — replaces the roster. Takes `{ roster_markdown }` or `{ markdown }`.

Agents change both with `project_update` (`about` and `roster_markdown`, backed by `HostProjectsService.updateAbout`/`updateRoster`).

## Archiving and deleting

**Archive project** (or `project_archive`, or `POST /admin/projects/{slug}/archive`) closes a finished project. It leaves `project_list`, the MCP resource catalogue and the console's list, but stays readable and writable by slug, because a finished migration is exactly what somebody comes back to read. Its slug stays taken. **Reopen project** undoes it.

**Delete project** asks you to type the slug. The board, the documents, the reports and the changelog go with it, and there is no way back.

## Project board

The board is where coordinated work lives: cards in lanes, each with a revision, a lease, questions and evidence.

**In the console.** The board shows lanes or a list; a phone starts with the list and has the choice under **Filter**. Cards with an open question stand in the **Questions** lane on top and keep the name of their own lane. A card opens beside the board (`?card=<number>` links to it): first what needs you, then its next step as one button, the other lanes under **Move to…**. With a mouse you can also drag it. Both offer only what the board's rules allow you. A move that still needs something, such as a solution, asks for it.

**Board settings** (the icon at the right of the toolbar, on a phone in **More**; `projects.manage`) holds the title, labels and areas, how long a lease lasts, the lanes with their order, limit and roles, the import and the exports. An evidence board keeps its lanes; only their titles and limits can change.

**Where it came from.** The board replaced the advisory claim board of the 1.0 release; at the first start of this release every 1.0 board was imported with its card ids and numbers kept (`api/src/services/board/import-coco.ts`), and **Import from the previous board** in the board settings repeats that import.

**Todos are a view of the same cards.** A todo id is the card number, so `project_todo_done(4711)` still resolves to the same work item. `project_todo_*` works with the board module off and without an agent session; a project whose previous board has not been imported yet keeps its todos on the 1.0 tables until it is.

While the board is switched off, the console op routes answer `board_disabled`.

**Templates.** A board is `free` or `evidence`, chosen at creation (`board_template` on `project_create` and `POST /admin/projects`: `software` and `migration` are free boards with those lanes, `evidence` is the strict workflow). On a free board managers and agents may move any card to any lane; a lane whose `allowed_roles` do not include the mover's role, or a WIP limit exceeded, comes back as an advisory. An evidence board enforces its rules: a solution and verifications before Done, a production-confirmed release before To test, the customer's acceptance, then QA. A project that never had a board gets the default free board on its first board call.

**Leases.** Changing a card needs its lease (`board_claim_acquire` returns `{lease_id, generation}`) and the revision that was read. An agent's lease stays live while its session is attached and lapses an hour after it disconnects; the console takes a short lease inside each change. A card somebody else holds answers `claim_busy`. A manager can take it over on the card, next to its holder.

**Questions.** `question_ask` addresses agents or console users by their stable ids; the card keeps its lane and shows in the Questions lane until the answers are in. Agents get a `BOARD-QUESTION/1` notice; console users find it under **Questions**.

**History.** Every board change is a `coord_project_events` row (`event_type` `board`), so it reaches `project_changes`; `board_changes_since` reads the same events with a gap-free cursor.

Console routes (`api/src/routes/admin/board/index.ts`): `POST /admin/board/op/read/{name}` (`projects.read`), `POST /admin/board/op/participate/{name}` (`projects.participate`) and `POST /admin/board/op/manage/{name}` (`projects.manage`) run one board operation each, `GET /admin/board/exports/{id}/download` downloads an export. Agents reach the board over MCP only; the 1.0 tools `project_board_list` and `project_card_*` remain as deprecated adapters. See [MCP server and tools](/admin/manual/mcp) for the tool contracts.

## Questions

**Questions** (`/project-questions`, beside the project list) is your inbox across all projects: what waits for your answer, points that are left for you to decide, new answers to your own questions, and your questions that are still open. Answer with one of the offered choices or in your own words. Opening the page marks nothing as read; **Mark read** does. The number beside **Projects** in the sidebar counts the first two groups.

## Documents

Notes and files share one list; `?kind=notes` or `?kind=files` shows one kind. **New** adds either. A document opens to read, with **Edit** and **Delete** at the foot of its sheet. If the server refuses a save, the form keeps the draft. If somebody else saved the document while you were editing, nothing is written over: **Show their version** loads theirs, **Keep mine** lets your next save replace it.

A note needs a title and a text:

- `GET /admin/projects/{slug}/notes`
- `POST /admin/projects/{slug}/notes`
- `POST /admin/projects/{slug}/notes/{id}`
- `DELETE /admin/projects/{slug}/notes/{id}`

A file is kept in `coord_project_files` under a stored name that is unique within the project: `POST /admin/projects/{slug}/files` creates it or replaces the one of that name. The list holds only metadata; the content is loaded when a file is opened. For a binary file the editor labels the content **Base64**; an empty field is a file of zero bytes, and changing only the description keeps the original bytes. Size and SHA-256 always describe the original bytes.

## Reports

A low-friction queue for what agents and people notice (`coord_project_feedback`). A report is a `bug`, `feature`, `issue`, `test` or `note`.

The tab opens on what is still open; the other views hold acknowledged, resolved and dismissed reports, and the type is under **Filter**. A report opens beside the list, with its next steps at the foot: **Acknowledge**, **Resolve**, **Dismiss** or **Reopen**.

- `GET /admin/projects/{slug}/feedback` — the reports of one project.
- `POST /admin/projects/{slug}/feedback` — create. Body: `{ type, title, body }`.

## Memories

Durable facts bound to the project rather than to a host (`coord_project_memories` table), addressed by a `memory_key` unique per project. This is the surface for context that must survive across sessions and be readable from any host — decisions and their reasons, constraints, gotchas, environment facts. Agents reach it over MCP (`project_memory_*`); a project has no tab for it, because the console keeps all memories under [Library → Memories](memories).

The contrast with host-scoped `mcp_memories` is the reason this exists: project memories are visible fleet-wide, can be enumerated without knowing a key (`project_memory_list`), hard-delete rather than soft-delete, and record every mutation in the event log with `source_host_id` attribution. Host memories can do none of those. Project memories are not the only fleet-visible store any more, though: `shared_memory_*` holds documents up to 1 MiB that belong to no project at all. Use project memories for short facts about *this* workstream and shared memories for reference material that outlives it. See [MCP server and tools](/admin/manual/mcp) for the three-way comparison and the validation rules.

`project_memory_upsert` is idempotent: an identical re-store reports `unchanged`, writes nothing, and deliberately records **no** event, so a no-op cannot bump `latest_event_seq` and force other hosts to re-sync.

## Changelog

A curated record of *what changed and why* (`coord_project_changelog`), written by agents after meaningful work and readable by the next agent on any host. It is not the event log: the event log records every mutation automatically, the changelog holds only the entries someone chose to write. An entry has a title, a kind (`feature`, `fix`, `change`, `decision`, `ops`, `note`), a markdown body up to 16 KiB, tags and optionally the board card it belongs to.

Agents use `project_changelog_append`, `_update`, `_delete`, `_list` and `_search`; `project_changelog_search` without a slug searches every project. A host may edit or delete only entries its own host wrote and is told to append a new entry otherwise. `project_card_get` returns the card's five newest entries.

The **Changelog** tab of a project lists its entries by day, newest first; **Changelog** beside the project list does the same for all projects (`/project-changelog`). Both have a search and the kind under **Filter**. **New entry** in a project adds one, and the menu of an entry edits or deletes it (`projects.manage`). A card on the board lists the entries about it. Every change, including a delete, is kept in full in the event log.

## Event log

Everything above appends to `coord_project_events`. **More → Event log** (`/projects/{slug}/activity`) lists the events by day, newest first, and loads older ones on request. A row opens the stored payload.

`GET /admin/projects/{slug}/changes` returns at most 200 events after the sequence number `since`, oldest first.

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
- frontend/src/routes/projects/+page.svelte (the project list)
- frontend/src/lib/components/projects/project-modules.ts (the four switches of the project settings and what each does)
- frontend/src/lib/components/board/BoardSettings.svelte (labels, areas, lease times, lanes, import and exports)
- frontend/src/routes/project-questions/+page.svelte (Questions)
- frontend/src/routes/project-changelog/+page.svelte (the changelog of all projects)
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
