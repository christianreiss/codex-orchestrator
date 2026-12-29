---
title: Memories
section: Knowledge
order: 410
summary: What agents write down to find again: the list and the map, reading and correcting a memory, undoing a change, and the reminder agents get on their hosts.
tags: [memory, atlas, mcp]
sources: api/src/services/managed-memory-routing.ts, wrappers/cxx/internal/memoryrouting/routing.go, api/src/routes/admin/memories/index.ts, api/src/services/admin-memory-catalog.ts, api/src/services/admin-memory-lifecycle.ts, api/src/services/shared-memories.ts, api/src/services/mcp-memories.ts, api/src/routes/admin/config/index.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, frontend/src/routes/(library)/library/+page.svelte, frontend/src/lib/components/library/memories/MemoriesPanel.svelte, frontend/src/lib/components/library/memories/memories-state.svelte.ts, frontend/src/lib/components/memories/MemorySheet.svelte, frontend/src/lib/components/memories/MemoryForm.svelte, frontend/src/lib/components/memories/MemoryHistory.svelte, frontend/src/lib/ws/events.ts
---

**Memories** (`/library?type=memories`, a tab of the **Library**) shows what agents have written down over MCP to find it again: a runbook, a decision, a fact about a machine. Who finds a memory again depends on where it was kept:

| Who finds it | Kept in | Tools of the agents |
|---|---|---|
| **Whole fleet** | `shared_memories` | `shared_memory_*` |
| **One project** | `coord_project_memories`, per [project](projects) | `project_memory_*` |
| **One host** | `mcp_memories`, per host and engine | `memory_*` |

## Finding one

The list (`GET /admin/memories/graph`, `memory.read`; it leaves the full texts out) shows each memory by name, what it says in one line, its tags where there is room, who finds it and who changed it last. A row opens it; the address then names it, so the link can be shared.

- The search looks through names, keys and texts.
- **Filter** narrows by who finds a memory, by host, project, engine and tags. The numbers say how many each choice would show. At most 200 hosts, projects and tags are offered; the menu says so when there are more.
- The list pages by 25 through the 500 newest matches; **Next 500** follows at their end. The numbers always count every match.
- Memories of an engine that is switched off are left out. A line above the list says how many and leads to **Engines**.

**Map** (`?view=map`) draws the newest 150 memories around whoever finds them. **Who wrote it** and **Tags** add those lines. The list has them all.

## Reading one

A memory opens in a sheet on its **Text** (`GET /admin/memories/{scope}/{recordId}`). **Details** holds the key, the owner, tags, who wrote it, dates, length, revision and extra fields. **History** says who changed it and when (`GET /admin/memories/audit?node_id=…`, `audit.read`); it is cleaned up with the logs, so it is no complete record.

## Writing and correcting

All of this needs `memory.write` (owner, admin); a control is only there when the record allows it.

- **New memory** (`POST /admin/memories/{scope}`) asks who finds it, for its key and the text. Key and owner cannot be changed later. Title, summary, tags and extra fields are under **More options**. A text holds up to 1,048,576 characters.
- **Edit** (`PATCH /admin/memories/{scope}/{recordId}`) changes the text and everything but key and owner. If somebody changed the memory in the meantime, nothing is overwritten: your draft stays, and you choose between *Show their version* and *Keep mine*. Behind this is the record's ETag, sent as `expected_etag` or `If-Match`; an old one is answered with `409 memory_conflict`.
- **Add to the end** (More menu; `POST /admin/memories/shared/{recordId}/append`) is there for fleet-wide memories. It never rewrites what is already there.
- **Undo this change** (in **History**; `POST /admin/memories/shared/{recordId}/restore`) brings back the text a change replaced. The replaced text is kept for the newest five changes of a fleet-wide memory. Undoing is a change of its own and can be undone too.
- **Delete memory** (More menu; `DELETE /admin/memories/{scope}/{recordId}`) asks you to type the key. The memory is gone for every agent and cannot be brought back.

Changes by agents and by other operators appear by themselves; an open form keeps what you wrote.

## The reminder on the hosts

From wrapper 0.9.35, managed Codex, Claude, Grok and Kimi Code launches keep a short reminder
beside native local memories: look up and save durable knowledge in the central
Iris server through MCP. Startup, `sync` and content cron refresh it. Existing
local notes are preserved; they are not moved here by themselves.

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

Claude Code's own auto-memory keeps using its `MEMORY.md` and topic files; the reminder points from there to the central store without copying anything.

Claude Code also tells its agents to save facts in those files. The fleet's instructions and the reminder say that your rule wins: agents add no new notes there, durable facts go to the central store, and existing notes may be read, checked and corrected.

To switch Claude Code's own memory off for every host, open **Engines**, **Claude**, **Native settings** and add `"autoMemoryEnabled": false`. Agents then no longer see the notes they already have on their hosts; the files stay. Remove the line to undo it. There is no such setting for one host.

## Source references

- api/src/routes/admin/memories/index.ts (graph, audit, and the unified create / detail / patch / delete / append / restore routes)
- api/src/services/admin-memory-catalog.ts (graph query, 500-default / 2,000-maximum page, 200-value facet cap)
- api/src/services/admin-memory-lifecycle.ts (ETag contract, `memory_conflict`, immutable keys and ownership, content cap)
- api/src/services/shared-memories.ts, api/src/services/mcp-memories.ts (shared and host scopes)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (`memory.read` / `memory.write`, `audit.read`)
- frontend/src/routes/(library)/library/+page.svelte, frontend/src/lib/components/library/memories/MemoriesPanel.svelte, frontend/src/lib/components/library/memories/memories-state.svelte.ts (list and map, filters, the 150 memories of the map, pages of 25)
- frontend/src/lib/components/memories/MemorySheet.svelte, frontend/src/lib/components/memories/MemoryForm.svelte, frontend/src/lib/components/memories/MemoryHistory.svelte (one memory: reading, editing, undoing)
- frontend/src/lib/ws/events.ts (memory events → `memories` invalidation)

## Kimi Code

Kimi Code uses the same fleet shared-memory and project-memory MCP surfaces. Engine selection does not move a host-local record into shared storage or change the existing record ownership rules. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
