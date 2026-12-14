---
title: Memories and the Memory Atlas
section: Admin workspace
order: 150
summary: Host, project, and shared memory in one graph or list, the inspector, and the ETag-guarded create, edit, append, and delete flows.
tags: [memory, atlas, mcp]
verified: 2026-12-14
sources: api/src/services/managed-memory-routing.ts, wrappers/cxx/internal/memoryrouting/routing.go, api/src/routes/admin/memories/index.ts, api/src/services/admin-memory-catalog.ts, api/src/services/admin-memory-lifecycle.ts, api/src/services/shared-memories.ts, api/src/services/mcp-memories.ts, api/src/routes/admin/config/index.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, frontend/src/routes/(library)/library/+page.svelte, frontend/src/lib/components/library/memories/MemoriesPanel.svelte, frontend/src/lib/components/library/memories/memories-state.svelte.ts, frontend/src/lib/ws/events.ts
---

**Memories** (a type in the Library: `/library?type=memories`) opens the **Memory Atlas**: one filterable workspace over the three memory scopes agents write through MCP — **host** memory (`mcp_memories`, per host and engine, the `memory_*` tools), **project** memory (`coord_project_memories`, per Projects workspace, the `project_memory_*` tools), and **shared** memory (`shared_memories`, fleet-wide, the `shared_memory_*` tools).

Claude Code can search and read these central stores through MCP tools. Its
built-in auto-memory continues using `MEMORY.md` and topic files: there is no
native MCP storage backend configured by the fleet. The local routing reminder
below points to central knowledge without copying its contents locally.

## Local reminders for agents

From wrapper 0.9.35, managed Codex, Claude, Grok and Kimi Code launches keep a short reminder
beside native local memories: look up and save durable knowledge in the central
Orchestrator through MCP. Startup, `sync` and content cron refresh it. Existing
local notes are preserved; they are not automatically migrated into the Atlas.

From cxx 0.9.90, Claude memory-directory selection respects native argument
boundaries. A repository-selected directory is not scanned or given a reminder
when `permissions.blockReadsOutsideWorkingDirectories` is true in any enabled
settings source; old owned blocks are removed while notes remain. Explicit CLI,
user and managed policy selections remain supported. Project settings come from
the session working directory; local settings use the canonical main repository
root with native ownership safeguards. Tracked, symlinked or previously tracked
local settings count as repository-supplied; untracked nonsymlink local settings
are operator-owned.

The reminder follows central MCP availability. Turning that off removes only the
managed reminder, as does an explicit loss of host trust; a service outage leaves
the last synced reminder in place. Native memory switches stay unchanged, so the
reminder is loaded only when the provider's memory feature is active. Grok also
keeps a managed topic so regenerated indices can rediscover it. The existing
AGENTS.md / CLAUDE.md guidance remains available independently of native memory.

## Graph and list

The page reads `GET /admin/memories/graph` (`memory.read`) with the current scope, search, tag, host, project, and engine filters. The response omits full bodies and returns stable nodes, explicit relationship edges, facets, totals, and truncation metadata; the server pages with a filter-bound opaque cursor, 500 records by default and 2,000 at most. Two views share it, switched with the **List** / **Map** buttons (the list is the default; `?view=map`, with the older `graph` value still accepted):

- **Map** (the relationship graph) draws the newest 150 memories from the loaded page and refuses optional relationship layers above its density guard, saying so rather than drawing an unreadable canvas.
- **List** keeps the complete loaded page, 25 rows at a time.

Host, project, and tag filter choices are capped to the top 200 values and disclose when that cap is active. The list pages through the loaded window 25 rows at a time and the pager counts against the true number of matching memories; **Load next 500** appears only when the window is used up. The scope chips count what each scope would show with the other filters applied, even while the scope is switched off. Memories that belong to an engine switched off fleet-wide are left out of the list and the map; a note above them says how many are hidden and links to **Engines**, where switching the engine back on returns them.

## The inspector

Selecting a memory opens its inspector: **Overview**, **Content** (`GET /admin/memories/{scope}/{recordId}`), **Metadata**, and **Activity** (`GET /admin/memories/audit?node_id=…`, `audit.read`). The activity tab normalizes body-free admin logs, project events, and shared-memory revision metadata into one timeline; it is retention-bound operational history, not immutable compliance history and not a restore source.

Every detail response carries the record's full-state ETag, both in the JSON and as the HTTP `ETag` header. Mutations are conditional on it.

## Creating, editing, appending, deleting

All four need `memory.write` (owner/admin); each memory row also carries a per-record `capabilities` object (`read`, `create`, `update`, `delete`, `append`) derived from the same grant, which is what the page reads to show or hide controls.

- **Create** (`POST /admin/memories/{scope}`) — pick the scope first, because the key or slug and the host or project ownership cannot be changed afterwards. Content is capped at 1,048,576 characters in every scope.
- **Edit** (`PATCH /admin/memories/{scope}/{recordId}`) — sends `expected_etag` (or `If-Match`); a stale value answers `409 memory_conflict` with `current_etag`, and the inspector asks you to reload before retrying.
- **Append** (`POST /admin/memories/shared/{recordId}/append`) — shared scope only, and the concurrency-safe way to add content: it does not need the ETag because it never rewrites what is already there.
- **Delete** (`DELETE /admin/memories/{scope}/{recordId}`, `expected_etag` required) — a hard, permanent delete in every scope. There is no trash, restore, revision-body diff, or rollback; the confirmation dialog is the final safety boundary.

## Live updates

Host, project, and shared memory mutations (`memory.*`, `project.memory.*`, `shared_memory.*`) all invalidate the `memories` query root, so both Atlas views and an open inspector refresh together.

## Source references

- api/src/routes/admin/memories/index.ts (graph, audit, and the unified create / detail / patch / delete / append routes)
- api/src/services/admin-memory-catalog.ts (graph query, 500-default / 2,000-maximum page, 200-value facet cap)
- api/src/services/admin-memory-lifecycle.ts (ETag contract, `memory_conflict`, immutable keys and ownership, content cap)
- api/src/services/shared-memories.ts, api/src/services/mcp-memories.ts (shared and host scopes)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (`memory.read` / `memory.write`, `audit.read`)
- frontend/src/routes/(library)/library/+page.svelte, frontend/src/lib/components/library/memories/MemoriesPanel.svelte, frontend/src/lib/components/library/memories/memories-state.svelte.ts (List / Map switch, 150-node canvas cap, 25-row pages)
- frontend/src/lib/components/memories/MemoryInspector.svelte (inspector tabs)
- frontend/src/lib/ws/events.ts (memory events → `memories` invalidation)

## Kimi Code

Kimi Code uses the same fleet shared-memory and project-memory MCP surfaces. Engine selection does not move a host-local record into shared storage or change the existing record ownership rules. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
