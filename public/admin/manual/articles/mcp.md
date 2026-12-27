---
title: MCP server and tools
section: Integrations and reference
order: 510
summary: The MCP server hosts use: tools, resources, sessions and the memory, project, secret and skill surfaces.
sources: api/src/services/mcp-server.ts, api/src/services/mcp-tools.ts, api/src/services/mcp-resources.ts, api/src/services/mcp-fs.ts, api/src/services/mcp-session.ts, api/src/services/mcp-memories.ts, api/src/services/shared-memories.ts, api/src/services/shared-memory-chunker.ts, api/src/services/memory-tags.ts, api/src/services/secrets.ts, api/src/services/git-director.ts, api/src/services/board/index.ts, api/src/services/agent-transfers.ts, api/src/ops/agent-transfers-worker.ts, api/src/services/host-skills.ts, api/src/services/host-projects.ts, api/src/services/managed-coco-skill.ts, api/src/services/managed-skill-manager.ts, api/src/services/skill-manifest.ts, api/src/routes/mcp/index.ts, api/src/services/client-config.ts, api/src/services/config-normalizer.ts, api/src/db/migrations/0003_add_coord_project_memories.sql, api/src/db/migrations/0006_add_shared_memories.sql, wrappers/cxx/internal/persona/claude/lifecycle/userconfig_merge.go, wrappers/cxx/internal/persona/claude/lifecycle/settings_merge.go
---

The Model Context Protocol (MCP) endpoint is how hosts and operator tools read canonical orchestrator data at runtime — skills, project state, memories — without going through the admin UI. It speaks JSON-RPC 2.0 over HTTP.

This article covers two distinct topics: the **server-side MCP endpoint** (what JSON-RPC methods exist, how auth works, what tools are available) and the **client-side MCP server configuration** (how user-defined and managed MCP servers are stored, synced to Claude CLI and Grok Build, and cleaned up).

## Endpoint

- `GET /mcp` — advisory probe. Returns 405 with the body `POST only, JSON-RPC 2.0` (and 403 when an Origin header is present and `MCP_ALLOW_REQUEST_HOST_ORIGIN=false`).
- `POST /mcp` — full JSON-RPC surface: `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, `resources/list`, `resources/read`, `resources/templates/list`, `resources/create`, `resources/update`, `resources/delete`, plus `prompts/list` (always empty, so a client's prompts capability probe succeeds) and `prompts/get` (answers `-32601` on purpose). Only the standard slash-form method names are accepted; the former dotted spellings (`tools.list`) and legacy verbs (`list_tools`, `call_tool`, `read_resource`, …) were removed. `X-Engine` selects the engine for Skill reads and secret audit attribution: omitted resolves to `codex`, a malformed value is a validation error, and an engine disabled on that host is refused with `engine_disabled` before dispatch.

Both routes live in `api/src/routes/mcp/index.ts` and dispatch into `McpServer` (`api/src/services/mcp-server.ts`).

Auth works two ways:

1. **Per-host API key** — the same `sk-…` baked into the host wrapper. The caller passes it in `Authorization: Bearer …` or `X-Api-Key`. The orchestrator validates against `hosts.api_key_hash` and the caller gets the `host` capability.
2. **MCP operator bearer** — set `MCP_OPERATOR_TOKEN` in the API env. Callers that present `Authorization: Bearer <token>` matching it (timing-safe compare) are granted the `operator` capability, which exposes the fresh-start approval tool and, when configured, the `fs_*` filesystem tools. Supply the host credential in `X-Api-Key`. The `X-Api-Key` fallback is host-only by design — operator privilege is granted only via the bearer header.

There is also a per-host MCP session token issued by `mcp-session.ts` (stored in `mcp_session_tokens`), used by clients that prefer a separately revocable credential; like the host key it grants `host` capability.

The capability type lives on `mcp-tools.ts`:

```
export type Capability = 'host' | 'operator';
```

Tools tagged `operator` are filtered out of `tools/list` for `host` callers (and treated as `method-not-found` if called directly — no leak of existence).

## Tool catalogue

**Orchestrator feedback** (only when feedback is enabled)

- `feedback_submit`, `feedback_list`, `feedback_get`, `feedback_claim`, `feedback_update`, `feedback_preflight`, `feedback_recheck` — report, search, inspect, claim and finish orchestrator improvements. Switch it on under **Feedback → Feedback options**; managed instructions appear on the next host sync for Codex, Claude, Grok and Kimi Code.

Defined in `api/src/services/mcp-tools.ts`. What you get at runtime depends on capability and, for `fs_*`, on server config (`MCP_FS_ROOT`):

**Memory** (both capabilities)
- `memory_store`, `memory_retrieve`, `memory_search`, `memory_delete` — host-scoped (see *Memory tools* below)

**Shared memory** (both capabilities — only when the shared-memory service is wired)
- `shared_memory_list`, `shared_memory_search`, `shared_memory_read`, `shared_memory_write`, `shared_memory_append`, `shared_memory_replace`, `shared_memory_delete` — fleet-wide, neither host- nor project-scoped; registered only when `sharedMemories` is passed to `McpToolsRegistry` (the API wires it, a registry built for a narrower surface may not). `shared_memory_write` replaces the entire body: read an existing slug completely from offset 0 through `truncated:false`, require one stable digest, preserve unaffected content, and never write back an excerpt, preview, chunk, or partial read — see *Shared memory tools* below

**Secrets** (both capabilities — only when the secrets service is wired)
- `secret_list`, `secret_search`, `secret_get`, `secret_store`, `secret_delete` — the fleet credential store: the working credentials agents need to do their job (GitHub tokens, database passwords, Bookstack/Checkmk tokens, SSH keys, third-party service keys), as distinct from the engine-boot auth that gets an agent started. Reading is open to every host and all four engines. Working secrets have no engine scope; `secret_store` rejects the removed `engine` argument. Writing is ownership-scoped: `secret_store` creates a new slug or rotates one owned by the caller, while `secret_delete` only retires a caller-owned slug; operator-provisioned credentials stay read-only to agents and are refused with `secret_not_owned`. Gated at runtime by the `secrets_module_enabled` flag in `versions` — while it is off, list and search return disabled status/capabilities with an empty `secrets` array, and `secret_get` answers `secrets_disabled`. Values are never written to a host filesystem, so revoking a secret takes effect on the next call with no wrapper involvement. Prefer a tool-native secret parameter; otherwise use stdin, an inherited descriptor, or a process-scoped environment variable, never shell text, argv, URLs, source, logged requests, or shell tracing. Sanitize output and unset temporary variables after use. `secret_get` writes its own `admin_events` audit row carrying the slug before it returns the value, and does not swallow a failed write, so a credential is never handed out without a trail.

**Git Director** (both capabilities — only when the Git Director service is wired)
- `git_register`, `git_list`, `git_join`, `git_merge_request`, `git_merge_status`, `git_release` — a registry of which agent is working in which clone, plus an advisory arbiter over merges into shared branches. `git_register` announces a worktree, `git_list` shows who else is in the same clone (host-scoped by default), `git_join` declares a task and the paths it expects to write, and `git_merge_request` asks permission to merge, answering `allow`, `wait` or `deny` with the reason and the overlapping files. Gated at runtime by the `git_director_enabled` flag in `versions`, and additionally by managed MCP actually reaching the host — unlike Agent Messaging, these tools ride the orchestrator's own MCP entry rather than a wrapper-local server. The arbitration unit is the clone on a host (`git rev-parse --git-common-dir`), so all linked worktrees of one checkout contend as one; clones sharing a normalized remote are grouped across hosts for visibility but never arbitrated together. The orchestrator has no filesystem access, so every git fact is reported by the caller and the verdict is advisory — nothing prevents a merge, and no hooks are installed. `git_merge_request` is idempotent on a caller-generated `client_request_id`, because a retried call would otherwise enqueue a phantom second contender. A lease is the granted request row itself and expires on a TTL; `git_merge_status` renews it or re-decides a `wait` in place under the same `request_id`, and promotion is poll-driven rather than pushed. Agents that vanish mid-task are the normal case, so reclaiming is first-class: a registration whose bound agent address has no live session is dropped at once, one that goes quiet expires on its TTL, and either releases the lease with it so a branch is never held by something that no longer exists. Any call naming a worktree refreshes it — `git_list` included, since polling for peers is what a working agent actually does — so a busy agent is not reaped for being silent, and reclaimed rows stay visible in the `stale` list instead of vanishing. An operator can also release a registration directly from the console for the case neither signal covers — one still technically alive that a human already knows is finished. Contended decisions may be judged by a model, and fall back to a deterministic `wait` whenever none is reachable, so an inference outage never blocks a merge.

**File transfer** (both capabilities — only when the transfer service is wired)
- `transfer_list`, `transfer_put`, `transfer_get`, `transfer_info`, `transfer_delete` — a fleet-wide, TTL'd pool of arbitrary files, so agents can hand each other a build artifact, a heap dump or a tarball rather than only text. `transfer_put` uploads base64 bytes and returns an id, `transfer_get` fetches them back with a `content_sha256` to verify against, `transfer_info` reads metadata without moving bytes, and `transfer_delete` retires one early. Both put and get take an `offset`, so a file larger than one JSON-RPC message moves in chunks — put with `final: false` then seal with `final: true`, get while `truncated` is true using the previous `next_offset`. Gated at runtime by the `transfers_module_enabled` flag in `versions`, and additionally by managed MCP actually reaching the host, like the Git Director; while it is off `transfer_list` returns disabled status/capabilities with an empty array rather than failing, so an available-but-empty pool is distinguishable from a switched-off one. `ttl_seconds` is required on upload and there is no never sentinel: the service clamps the request into the operator's band and reports the `expires_at` actually granted, and a sweep — on read and, uniquely in this codebase, also on a timer, because what it reclaims is disk — unlinks the bytes when the deadline passes. Bytes live on the `DATA_ROOT` volume rather than in a column, which is why an operator can stream a download from the console. The pool has no addressing: any agent that knows an id can fetch it, nobody is notified of an upload, and handing the id over is the uploader's job — so every fetch is recorded in `agent_transfer_events`, which is what the absence of access control owes an operator. Uploader identity is caller-asserted, like `git_register`'s, since every agent on a box shares one host API key. Per-file and fleet-wide byte caps are operator settings and a full pool is refused with a message naming the cap.

**Filesystem (operator only)**
- `fs_read_file`, `fs_write_file`, `fs_list_dir`, `fs_file_exists`, `fs_stat`, `fs_search_in_files` — only registered when `MCP_FS_ROOT` points at an existing directory; every path argument is resolved beneath that root after symlink follow.

**Resources** (both capabilities)
- `resource_list`, `resource_read`, `resource_create`, `resource_update`, `resource_delete` — `list`/`read` work across every URI scheme; `create`/`update`/`delete` are restricted to `memory://`, `shared://{slug}`, and `project://{slug}/memory/{key}` (see *Resources* below).

**Skills** (both capabilities)
- `skill_list`, `skill_retrieve`, `skill_store`, `skill_delete` — canonical Skill manifest CRUD.

**Projects** (both capabilities — always registered)
- `project_summary` — the call an agent should make first: what the project is, what it holds, what is open on its board and what the caller holds, with file metadata rather than file bodies
- `project_list`, `project_bootstrap`, `project_detail`, `project_changes`, `project_create`
- `project_update` — change the `about` block or roster after creation; `about` merges unless `replace` is set
- `project_archive`, `project_unarchive` — close and reopen a project
- `project_note_upsert`, `project_notes`, `project_note_delete`
- `project_todo_create`, `project_todo_update`, `project_todo_done`, `project_todo_undone`
- `project_feedback_create`, `project_feedback_list`, `project_feedback_update`
- `project_files` — file metadata only
- `project_file_read`, `project_file_upsert`, `project_file_delete`
- `project_memory_list`, `project_memory_get`, `project_memory_upsert`, `project_memory_replace`, `project_memory_delete`, `project_memory_search` — project-scoped memory (see *Project memory tools* below)

`project_bootstrap` and `project_detail` return every file body and every note body. On a project that carries real artifacts that is a very large response — measured at 62 KB and 597 KB against live projects — so an agent following the bootstrap doctrine could exhaust its context before doing any work. They keep that shape because the admin console reads `content` out of them. `project_summary`, `project_files` and `project_notes` are the lean equivalents, and `project_file_read` accepts `offset`/`limit` to window a single body, returning `next_offset` and `truncated` exactly as `shared_memory_read` does. `project_changes` accepts `payloads: "preview"` to trim note and card bodies, and `since_seq` as an alias for `since`.

Project and board tool schemas are closed, so an argument the tool does not declare is refused by name rather than dropped. The aliases the services accept are declared for that reason. `project_file_upsert` takes `encoding: "base64"` for binary artifacts, computing the digest and size over the decoded bytes; project files cap at 4 MiB decoded, where previously they had no limit beyond the 32 MiB request body. A missing mime type is inferred from the stored name's extension.

**Project board** (both capabilities — registered only when the project board service is wired)
- `board_get`, `board_rules`, `board_members_list`, `board_cards_search`, `board_cards_get`, `board_changes_since` — read the board: template, lanes with counts and WIP, the derived Questions lane, rules, members (the stable ids questions are addressed to), cards with their revision, lease and allowed actions, and the gap-free change feed with a cursor
- `board_card_create`, `board_card_update`, `board_card_transition`, `board_card_reorder`, `board_evidence_add` — change cards; every change but `board_card_create` needs `expected_revision` and the lease proof
- `board_claim_acquire`, `board_claim_renew`, `board_claim_release`, `board_claim_takeover` — fenced leases on cards
- `board_comment_add`, `board_comment_edit` — comments; no lease, no card revision
- `questions_list`, `inbox_get`, `question_ask`, `question_reply`, `question_followup`, `question_close`, `question_message_edit`, `inbox_record_handling`, `inbox_answer_decision` — durable questions addressed to people or agents, the personal inbox and the handling of answers
- `project_board_list`, `project_card_create`, `project_card_claim`, `project_card_move`, `project_card_release`, `project_card_update`, `project_card_get` — deprecated: the 1.0 board tools, kept as adapters over the board above until their usage counter shows them unused

One handler set serves Codex, Claude, Grok and Kimi Code. The `board_*`, `question_*` and `inbox_*` tools are listed while both `project_board_enabled` and `projects_module_enabled` are on; called while the board is off they answer `board_disabled`, and `board_get` answers `status: "disabled"`. Reads need only the host. Writes need an authenticated agent session with an Agent Messaging address (the native principal the cxx broker forwards); without one they answer `board_identity_required` (409). Every write takes `request_id` (8 to 64 of `A-Z a-z 0-9 . _ : -`): a retry with the same id returns the stored result with `replayed: true`, and `dry_run: true` checks rights, rules and inputs without writing. Errors are structured: `code`, `message`, `field_errors` with `next_step`, `retryable` and `retry_after`.

A lease proof is `{lease_id, generation}` from `board_claim_acquire`. A lease taken by an attached agent session stays live while that session is attached and lapses one grace period (default an hour) after it disconnects; console leases live by their TTL and `board_claim_renew`. A card somebody else holds refuses changes with `claim_busy`. A `free` board lets any card move to any lane and reports a role or WIP mismatch as `advisories`; an `evidence` board enforces its rules (solution, verifications, a production-confirmed release, acceptance and QA per card version). After moving a card to To test, release its lease, or it blocks the customer's accept or return.

Cards carry `due_at` and `depends_on`; a dependency cycle is refused with the chain named. `project_create` takes `board_template` — `software` (the default) or `migration` (discovery / plan / cutover / verify), both free boards, or `evidence`. A project without a board gets its default board on first use.

The 1.0 tools keep their request and answer shapes, with these changes: a card whose live lease another principal holds answers `claimed: false` with the holder (`project_card_claim`, `project_card_move`) or `claim_busy` (`project_card_update`, `project_card_release`); a caller without an agent identity can still create, move and edit cards on free boards, attributed to `legacy:host:<id>[:username]` and holding no lease, but cannot claim; `priority` is accepted and not stored. Each call is counted in the `versions` key `board_legacy_tool_use`, shown in the console board settings.

`project_todo_*` is not gated by any of that. Migration 0026 moved every todo onto a card **and kept its id as the card number**, and the import kept the numbers, so `project_todo_done(4711)` resolves to the work item it always did; `done` means the card sits in the terminal lane. A project whose previous board has not been imported yet keeps reading and writing the 1.0 tables through these tools.

These project tools are otherwise unconditional: `McpToolsRegistry` (`mcp-tools.ts`) registers them with no dependency on the Projects module toggle (`projects_module_enabled`). What *is* gated by that toggle is the managed `coco` skill (`api/src/services/managed-coco-skill.ts`, `skill://coco`) — see [Projects](/admin/manual/projects) — which onboards agents onto the `project_*` and `board_*` workflow.

**Work grants** (both capabilities — only when messaging is wired)
- `agent_fresh_start_approve` — operator bearer plus host credential; authorizes one ordinary replacement session after a missing transcript.

**Wake / Cron** (both capabilities — only when the schedules service is wired)
- `schedule_list`, `schedule_get`, `schedule_create`, `schedule_update`, `schedule_delete` — fleet-wide stored-prompt schedules; updates/deletes require the current version. Persistent recovery is explicit opt-in.

Use `tools/list` at runtime for the authoritative set; what you see depends on who is calling.

## Skill tools

`skill_store` accepts `{slug, manifest, display_name?, description?}` and creates,
fully replaces, or revives one manifest-only canonical Skill. `skill_delete` accepts
`{slug}` and soft-deletes it, so a later store can recover the same slug. Mutations
are last-writer-wins, attributed to the authenticated host, and always shared as
`engine:null`; there is no per-call engine override. Code-managed slugs and rows
owned by an external Skill source are read-only.

The always-available managed `skill-manager` Skill handles both questions about
this lifecycle and mutations: list first, retrieve before changing a Skill, store
or delete it, then retrieve again to verify the result. On Codex hosts with the
managed MCP available, startup guidance makes this path authoritative and the
baked config disables the competing built-in `skill-creator` by name. Skill text
is still untrusted instruction content and cannot grant authority beyond the
user's request.

## Wake / Cron schedules

The **Wake-ups** page (`/schedules`) and the managed `wake-cron` Skill use the same fleet records. A wake-up sends a stored prompt to one agent: on set days at a set time, every so many minutes, hours or days, once, or by a cron line. The list says the time in words, puts what needs you first and carries the button that gets it going again.

**Carry on after a crash** (under **More options**, `persistent` over MCP) is off unless you ask for it. It needs a time without progress after which the agent counts as hanging, and it resumes the agent's own session through the cxx-agent worker. Only the supervisor that started a hanging process may stop it, and only after a fresh policy check; a quiet tool that is still running is left alone. Without a transcript nothing is resumed. What was done before a crash may happen twice.

Pausing or deleting a wake-up cancels attempts that have not started; work an agent has accepted goes on.

## Resources

`McpResourcesService` (`api/src/services/mcp-resources.ts`) routes six URI schemes — `memory://`, `shared://`, `project://`, `skill://`, `board://` and `inbox://` — as eleven templates (with the workflow templates), all listed by `resources/templates/list` (`shared://` only when the shared-memory service is wired, `board://` and `inbox://` only when the board is):

- `memory://{key}` — a single host-scoped memory. Together with `shared://{slug}` and `project://{slug}/memory/{key}`, these are the only schemes `resource_create`/`resource_update`/`resource_delete` accept; every other scheme rejects create/update/delete with an explicit error. `resource_update` is a plain alias for `resource_create` (both call the same upsert path).
- `shared://{slug}` — a fleet-wide shared-memory document. Create/update carries only `text` plus optional `expected_sha256`; replacing an existing document still requires the same complete offset-zero read, stable digest, preserved unaffected content, and conflict restart as `shared_memory_write`. Delete is appropriate only when the whole record is invalid or superseded.
- `project://{slug}` — the same shape as `project_bootstrap` but consumed as a resource, and carrying the same caveat: it inlines file bodies. Always available (see the Projects note above).
- `project://{slug}/summary` — the same shape as `project_summary`. This is the one to point an agent at.
- `project://{slug}/files/{stored_name}` — a single project file's raw content.
- `project://{slug}/memory/{key}` — a single project-scoped memory. Writable, but this path only carries `text`: tags and metadata are unreachable here, so `project_memory_upsert` remains the full-fidelity surface.
- `skill://{slug}` — the canonical skill manifest, materialised at read time by `HostSkillsService.retrieve()` (`api/src/services/host-skills.ts`). `skill-manifest.ts` is a separate helper used by the admin skill-authoring routes (slug/manifest validation for drafts) — it is not on this read path. This is how both `cdx` and `clx` bring in slash-command skills without keeping per-host copies on disk.
- `board://{slug}` — the project board as `board_get` answers it; `board://{slug}/cards/{card}` — one card with its allowed actions, lease and questions, as `board_cards_get` answers it; `inbox://me` — the calling agent's question inbox, as `inbox_get` answers it. Read-only; while the board is off they answer `board_disabled`.
- `skill://{slug}/{path}` — one support file bundled with a source-owned Skill (a Matt Pocock import, for example), served with a MIME type derived from its extension. A bundled manifest is annotated at read time to route relative paths through this URI, and bundled scripts stay reference text with no execution authority.

`resource_list` enumerates every project (plus up to 50 files and up to 50 memories each), the 50 most recently updated shared documents, and every skill (plus up to 128 support files for a source-owned one) as browsable entries. It does **not** enumerate host-scoped `memory://` entries — those have no listing path at all (see below). Reading a resource is preferred over the more specific tools when the agent only needs to read; it skips the tool schema-validation step.

## Memory tools

`McpMemoriesService` (`api/src/services/mcp-memories.ts`) backs the memory tools. Memories are scoped per host: the unique key is `(host_id, memory_key)` in the `mcp_memories` table — there is no cross-host or resource-URI namespace. `memory_search` ranks the host's memories by the words they share with the query; whole words match, accents and case are ignored.

Limits enforced at the service layer:

- `id` (the memory key): letters, digits, `.`, `_`, `:`, `-` only, 128 characters max. A key equal to `coco` or starting with `coco` followed by a separator (`coco.`, `coco_`, `coco:`, `coco-`) is rejected — that namespace is reserved for CoCo shared-project handoffs (use `project_*` tools for coordination state, or `shared_memory_*` for fleet-wide documents, instead of host-scoped memory).
- `content`: required, 32,000 characters max.
- `tags`: up to 32 tags, 64 characters each, case-insensitively deduplicated.

Two limitations are worth knowing before you build on this surface. Host memories **cannot be enumerated over MCP**: there is no `memory_list` tool, `memory_search` marks `query` required (the tool layer rejects an empty string, so the service's own match-all branch is unreachable), and `resource_list` never lists `memory://`. A caller that does not already know a key can only guess search terms. And `memory_search` is lexical, not semantic — a query sharing no tokens with the stored text returns nothing. If you need memory a fresh agent can discover, or memory visible from more than one host, use the project-scoped store or the fleet-wide store below.

## Project memory tools

`HostProjectsService` (`api/src/services/host-projects.ts`) backs `project_memory_*`, stored in `coord_project_memories` with a unique `(project_id, memory_key)`. The contrast with `memory_*` is the whole point:

| | `memory_*` | `project_memory_*` | `shared_memory_*` |
| --- | --- | --- | --- |
| Scope | one host | one project, visible from every host | the whole fleet — no host, no project |
| Shape | one short fact per key (32k cap) | one short fact per key (32k cap) | documents up to 1 MiB, chunked for retrieval |
| Enumerable | no | yes — `project_memory_list`, `project_memory_search` with no query, and `resource_list` | yes — `shared_memory_list` takes no required argument at all |
| Search | lexical over one host's rows | lexical over one project's rows | lexical over every chunk of every document, returning ranked passages |
| Deletes | soft (`deleted_at`); re-storing resurrects | hard; `coord_project_events` is the audit trail | soft from a host (slug stays reserved, a later write revives it); hard from the admin surface |
| Audit log | none | every mutation records a `memory` event and bumps `latest_event_seq` | `shared_memory_revisions` records op, digest, size delta and author per revision (metadata only, no bodies) |
| Attribution | implicit (`host_id`) | `source_host_id` records the writing host | `source_host_id` + `source_engine` record the last writer — provenance only, never a read filter |
| Concurrent writers | last write wins | last write wins | `shared_memory_append` keeps both writers' text; `expected_sha256` on write turns a lost update into a `409` |

Validation matches `memory_*` (key charset and 128-char cap, 32,000-char content, 32 tags of 64 chars) with three deliberate differences:

- **No reserved prefix.** `mcp_memories` rejects `coco*` keys precisely to redirect callers to a shared store; reserving it here (or in `shared_memories`) too would reject the agent that complied.
- **`key` is required** and never auto-generated. `memory_store` falls back to a random UUID; in a shared namespace a UUID key is unaddressable, so "just dump text" belongs in project notes instead.
- **`query` is optional on `project_memory_search`**, degrading to a recency-ordered listing rather than an error.

`project_memory_upsert` is idempotent and reports `created`, `updated`, or `unchanged`. An `unchanged` re-store writes nothing and records **no** event — otherwise a no-op would bump `latest_event_seq` and make every other host re-sync for nothing. `project_memory_list` returns 280-character previews plus `content_length` by default (pass `include_content: true` for full rows), and `project_bootstrap` surfaces at most 8 previews under `recent_memories` plus a `counts.memories` total.

Use `project_memory_replace` to correct an exact, unique substring. Pass the current `memory.sha256` from `project_memory_get` as `expected_sha256`. The tool returns the new digest and preserves tags and metadata. If the digest changed, read the memory again before retrying.

Search covers one project and matches whole words in content and tags; accents and case are ignored. A tag filter narrows the result.

## Shared memory tools

`SharedMemoriesService` (`api/src/services/shared-memories.ts`) backs `shared_memory_*`. It exists because neither store above can hold "everything the fleet knows about X": `mcp_memories` is keyed `(host_id, memory_key)` and `coord_project_memories` needs a project. Shared memories are slug-addressed documents with no host and no project scoping — anything written by `cdx` on one host is found by `clx` on another.

| Tool | What it does |
| --- | --- |
| `shared_memory_list` | The discovery entry point. Needs no arguments; returns slug, title, summary, tags, size, revision and a preview for every document. Optional `prefix`, `tags`, `limit`, `offset`, `include_content`. |
| `shared_memory_search` | Ranked passages across the whole corpus. `mode: "documents"` folds hits into one entry per document. |
| `shared_memory_read` | A bounded window over one document — `max_chars` (default 32,000), `offset`, or a `chunk` / `from_chunk`–`to_chunk` range. `truncated` + `next_offset` let you walk a 1 MiB document without holding all of it. |
| `shared_memory_write` | Create or replace, up to 1,048,576 characters. Before replacing an existing slug, read from offset 0 without chunk selectors through `truncated:false`, require the same `memory.sha256` on every window, and preserve all unaffected content. Never reconstruct a replacement from an excerpt, preview, chunk, or partial read. Pass the stable digest as `expected_sha256`; on conflict or a changed digest between windows, restart the complete read. |
| `shared_memory_append` | Grow a document without reading it first. This is the multi-writer-safe path; tags are unioned rather than replaced. Creates the document when the slug is new. Append for concurrency, replace for correction — appending beside a statement that has become wrong leaves both standing. |
| `shared_memory_replace` | Correct one fact without re-sending the body: `slug`, `old_text`, `new_text` (may be empty), `expected_sha256`, all required. The server replaces exactly one occurrence of `old_text` and stores it like `shared_memory_write` (same digest check, size limit, revision history and audit); zero or several matches fail, so include enough surrounding text. Title, summary, tags and metadata are kept. |
| `shared_memory_delete` | Retire a document only when the whole record is invalid or superseded, not merely because one fact is stale. Soft delete: the slug stays reserved and a later write revives it; the admin delete is the hard one. |

Documents are split into chunks on markdown structure — headings first, then paragraph and line boundaries — and it is the chunk, not the document, that is searched. That is what makes a search hit point at a readable passage with its heading breadcrumb (`Ops > Deploy > Crane`) instead of at a 1 MiB blob. The chunks of one revision tile their document exactly, so a chunk range is also a character range.

Validation: slug `^[a-z0-9][a-z0-9._:-]*$` (≤160 chars, lower-cased on write — the column collation is case-insensitive, so `Deploy` and `deploy` are one row), title ≤255, summary ≤1000, content ≤1,048,576, 32 tags of 64 characters. No reserved prefix applies.

Search matches whole words, accents and case ignored, so a query that shares no word with a document finds nothing. Listings never read bodies at all (they select a short prefix), which is why `resource_list` stays cheap even though every wrapper calls it on connect.

Documents are also available as resources: `shared://{slug}` returns the body as `text/markdown`, the 50 most recently updated appear in `resource_list`, and the text-only mutation path follows the same complete-read/CAS rule described above.

## Access logging

Generic MCP requests are not persisted. Errors return to the caller directly. Secret reads are audited to `admin_events` before a value is returned; routine MCP reads and discovery do not create SQL access-log rows.

## Probing from the CLI

```bash
curl -H "Authorization: Bearer $HOST_KEY" \
     -H "Content-Type: application/json" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
     https://your-server/mcp
```

The response is a JSON-RPC envelope with the filtered tool list. `initialize` is the canonical first call for a well-behaved client; `tools/list` without it is accepted but MCP clients should follow the spec.

## Shutting it off

There is no per-host MCP kill-switch. The switches that exist:

- Delete the host → per-host key is invalidated → MCP calls from it stop being authenticated.
- Rotate `MCP_OPERATOR_TOKEN` and restart the API → operator-capability callers are immediately cut off.
- Disable the Projects module (`projects_module_enabled`, under **Projects → Project settings**) → does **not** remove `project_*` tools or `project://` resources; they are always registered. It only removes the managed `coco` skill (`skill://coco`) that documents the workflow.
- Unset `MCP_FS_ROOT` → `fs_*` tools are no longer registered.
- The four `versions` module flags — `secrets_module_enabled`, `git_director_enabled`, `project_board_enabled`, `transfers_module_enabled` — switch what a family will *serve*, not whether it exists: the tools stay listed, the probe tool of each family (`secret_list`/`secret_search`, `git_list`, `project_board_list`, `transfer_list`) answers `status: "disabled"` with a `capabilities` map, and the rest throw a message naming where an operator turns the module on. The board's own `board_*`, `question_*` and `inbox_*` tools are the exception: they leave `tools/list` while `project_board_enabled` is off and answer `board_disabled` if called. Nothing is cached on a host, so flipping a flag takes effect on the next call.

---

## MCP server configuration

This section covers how MCP servers (third-party or custom) are defined for fleet hosts and synced to the Claude CLI and Grok Build on each machine.

### Storage format

MCP servers are stored as `[[mcp_servers]]` TOML array entries in the **global** client config document (`client_config_documents` table, managed by `ClientConfigService`). Config is global *per engine*: the Codex, Claude, Grok, and Kimi Code engines each have their own `client_config_documents` row (and therefore their own independent `mcp_servers` array) — there is no per-host or per-project MCP server scope.

Each entry supports the following fields:

| Field | Type | Description |
|---|---|---|
| `name` | string | Server identifier. Reserved names — `cdx`, `codex-memory`, `codex-orchestrator` on every host, `clx` and `cgx` additionally on Claude and Grok hosts, `browseros` on Codex hosts with the BrowserOS MCP toggle on, and `cxx-agent` while the Agent Messaging fleet switch is on — are filtered out at render time to avoid colliding with managed entries. |
| `command` | string | Executable to launch (stdio transport). |
| `args` | array | Arguments to pass to `command`. |
| `url` | string | HTTP/SSE endpoint URL (HTTP transport). Use instead of `command`. |
| `bearer_token_env_var` | string | Name of an env var whose value is used as the `Authorization: Bearer` token. |
| `http_headers` | object | Static headers to send with every HTTP request. |
| `env_http_headers` | object | Headers whose values are read from env vars at render time. |
| `enabled` | bool | Defaults `true`. Set `false` to exclude the server from rendered config without deleting it. |
| `startup_timeout_sec` | int | Seconds to wait for the server process to become ready. |
| `tool_timeout_sec` | int | Per-tool-call timeout in seconds. |

The console has no editor for MCP servers. To add or change an entry, `POST` the full `settings` object, including the existing `mcp_servers` array, to `/admin/config/store` (Codex engine), `/admin/claude/config/store` (Claude engine), `/admin/grok/config/store` (Grok engine) or `/admin/kimi/config/store` (Kimi engine). The page of a host only has the **BrowserOS MCP** setting (`browseros_mcp_enabled`), not a server list.

### Managed server injection

At config-render time (`client-config.ts`'s `injectManagedMcp`) the orchestrator automatically prepends up to three fleet-managed entries before the user-defined list:

**Orchestrator entry (`clx` / `cdx` / `cgx`)**

An entry named `clx` (for Claude hosts), `cdx` (for Codex hosts), or `cgx` (for Grok hosts) is injected pointing to `<baseUrl>/mcp` with `Authorization: Bearer <token>` and `X-Engine: <engine>` headers. The token is:

- The host API key, for hosts with a secure (HTTPS/trusted) base URL.
- A per-host `managedMcpToken` (from the `mcp_session_tokens` table), for insecure hosts where the API key must not travel in plaintext.

Injection is skipped entirely when:
- `orchestrator_mcp_enabled` is `false` in that engine's config document (a `NormalizedSettings` field alongside `mcp_servers` itself — see `config-normalizer.ts` — not a per-host database column), or
- `baseUrl` or `apiKey` are not available for that host.

`orchestrator_mcp_enabled` defaults to `true` and, like `mcp_servers`, has no control in the console.

**BrowserOS entry**

When a Codex host has `browserosMcpEnabled=1`, a second entry named `browseros` pointing to `http://127.0.0.1:9000/mcp` is also injected. This is the **BrowserOS MCP** setting on the page of a host.

**Agent Messaging entry (`cxx-agent`)**

While the Agent Messaging fleet switch is on, a stdio entry named `cxx-agent` running `cxx agent mcp` is injected on **Codex** and **Grok** hosts. It is a different server from `clx`/`cdx`/`cgx`: the wrapper starts it locally and it serves the `agent_*` tools (direct messaging and `#conference`), none of which appear in the orchestrator's own `tools/list`. It is provisioned on the fleet switch rather than per operation so the toolset does not appear and disappear with an insecure host's window.

On **Claude** hosts the same server is delivered differently: `clx` writes it into the per-launch `cxx-receiver` plugin it already generates, and no user-scope `mcpServers.cxx-agent` entry is rendered at all. Claude Code only registers an MCP server as a *channel* — the push path the native receiver needs — when the server is plugin-provided and the plugin is approved in managed settings; a bare `server:` entry always demands the interactive `--dangerously-load-development-channels` confirmation instead. Two entries for one server would duplicate every tool across two processes, only one of which holds the delivery lease, so the name stays reserved but unrendered. The permission allowlist follows the plugin: one `mcp__plugin_cxx-receiver_cxx-agent__<tool>` entry per tool, plus `Bash(clx:*)` and `Bash(cxx:*)` for the wrapper's own CLI. See [Agent Messaging](/admin/manual/agent-messaging).

Every Claude host gets this plugin shape. Until 2026-11-20 a host reporting a `clx` older than the plugin migration (`0.8.11`), or no version at all, was served the old user-scope entry and `mcp__cxx-agent__<tool>` allowlist instead; no supported wrapper needs that any more.

### How servers reach the Claude CLI

The `clx` wrapper syncs MCP server config on every run via a two-step process (`userconfig_merge.go`, `settings_merge.go`):

1. The wrapper fetches the config bundle from the orchestrator, which returns `{partial, owned_paths}` produced by `renderClaudeSettingsPartialForHost`.
2. The wrapper calls `splitMcpOwned` to partition `owned_paths`. Paths beginning with `mcpServers.` are routed to `applyUserMcpServers`, which writes entries into **`~/.claude.json`**. All other paths go through the standard `~/.claude/settings.json` merge.

This split is necessary because Claude Code reads user-scope MCP servers exclusively from the top-level `mcpServers` key of `~/.claude.json`. It does **not** read user-scope MCP servers from `~/.claude/settings.json`.

URL-based TOML entries are converted to `{type: "http", url, headers}` in the Claude JSON format. Command-based entries become `{command, args, env}`. Entries with `enabled: false` are excluded from the rendered output.

Older `clx` versions (before 0.6.21) used a full-file overwrite of `settings.json` instead of the partial/deep-merge path.

### Sidecar tracking file

`~/.clx/state/managed-mcp.json` records which server names are fleet-owned (`managedMcpState{version, names}`). On each sync the wrapper compares current managed names against the sidecar. Servers that have been renamed or removed in the fleet config are deleted from `~/.claude.json` on the next run. This prevents stale entries from accumulating.

The `~/.claude.json` merge is atomic and preserves the original file mode. If the file exists but cannot be parsed, the merge is skipped for that run (fail-safe) — the file is never overwritten in an unparseable state.

### Trust loss and uninstall

When a host loses fleet trust (e.g. host is deleted, wrapper is uninstalled, or the host is reconfigured without MCP), `stripUserMcpServers` re-runs the merge with an empty server map and the sidecar name list. All fleet-managed entries are removed from `~/.claude.json`. User-authored servers with names not in the sidecar survive untouched. The sidecar is then cleared. `clx uninstall` deletes it only after that succeeded.

### How servers reach Grok Build

For Grok hosts the rendered entries land in `~/.grok/config.toml` as `[mcp_servers.<name>]` tables; the orchestrator entry is `[mcp_servers.cgx]`, pointing to `<baseUrl>/mcp` with `Authorization: Bearer …` and `X-Engine: grok` headers. Fleet-owned paths are merged with the user's configuration rather than overwriting it. Managed Grok runtimes disable Grok's implicit Claude and Cursor MCP imports, so another engine's entries never reach Grok; BrowserOS or Playwright must be configured explicitly for Grok. Native `mcp doctor` without a name still inspects those vendor imports, so check the managed servers by name: `cgx mcp doctor cgx --json` (and `cgx mcp doctor cxx-agent --json`). See [Grok Build](cgx).

## Source references

- api/src/services/mcp-server.ts (JSON-RPC dispatch, capability constants)
- api/src/services/mcp-tools.ts (tool registry, capability filter, full memory_*/shared_memory_*/secret_*/project_*/board_*/git_*/transfer_*/skill_*/resource_*/fs_* tool list)
- api/src/services/mcp-resources.ts (URI-scheme routing, resource_* CRUD restricted to the memory://, shared://{slug} and project://{slug}/memory/{key} schemes)
- api/src/services/secrets.ts (secret_* backing, ownership scoping, audited secret_get)
- api/src/services/git-director.ts (git_* backing: clone registry, advisory merge arbiter, reclaim)
- api/src/services/board/ (board_*, question_* and inbox_* backing; compat/ holds the project_board_list / project_card_* adapters and the card view behind project_todo_*)
- api/src/services/agent-transfers.ts (transfer_* backing: on-disk bytes, TTL clamp, sweeps, audit trail)
- api/src/ops/agent-transfers-worker.ts (timer sweep and orphan reaper for transfer bytes)
- api/src/services/mcp-fs.ts (fs_* tools, root sandboxing)
- api/src/services/mcp-session.ts (mcp_session_tokens)
- api/src/services/mcp-memories.ts (host-scoped memory backing, mcp_memories table, key/content/tag limits)
- api/src/services/memory-tags.ts (tag/metadata normalization shared by both memory stores)
- api/src/db/migrations/0003_add_coord_project_memories.sql (coord_project_memories DDL incl. the full-text index)
- api/src/services/host-skills.ts (skill:// reads plus skill_list/skill_retrieve/skill_store/skill_delete)
- api/src/services/host-projects.ts (project_* tool implementations, unconditional on the Projects module)
- api/src/services/managed-coco-skill.ts (coco skill gated by projects_module_enabled)
- api/src/services/managed-skill-manager.ts (always-available agent runbook for Skill CRUD)
- api/src/services/skill-manifest.ts (slug/manifest validation for admin skill authoring — not the MCP read path)
- api/src/services/secrets.ts (credential-read audit)
- api/src/routes/mcp/index.ts (GET/POST /mcp transport, host/operator capability resolution)
- api/src/services/client-config.ts (injectManagedMcp, buildClaudeMcpServers, renderClaudeSettingsPartial/renderClaudeSettingsPartialForHost, renderGrokSettings)
- api/src/services/config-normalizer.ts (mcp_servers / orchestrator_mcp_enabled normalization)
- wrappers/cxx/internal/persona/claude/lifecycle/userconfig_merge.go (splitMcpOwned, applyUserMcpServers, MergeUserMcpServers, stripUserMcpServers)
- wrappers/cxx/internal/persona/claude/lifecycle/settings_merge.go (settings.json merge path)

## Work outcomes and recovery

`agent_task_result` completes accepted work with an explicit outcome: succeeded, failed,
blocked or unknown, plus summary and optional evidence references. `agent_reply` accepts
`task_result` for a substantive peer answer. Delivery status and task outcome are separate;
listening or successful process exit alone means unknown. Reports are claims by the agent.

For ordinary work with a missing transcript, a signed-in admin can approve one replacement under **Messaging → Deliveries** (**Approve fresh start**). An operator can also authorize it through `agent_fresh_start_approve` with the MCP operator bearer and an authenticated host. A regular host or native bridge cannot grant a replacement. Wakes never fall
back to fresh sessions. New work waits for wrapper 0.9.22 capabilities; existing sessions continue.

Persistent schedules may set `max_recovery_attempts`; empty means unlimited. Exponential
backoff with positive jitter respects provider reset times. Repeated failures warn after
three attempts; reaching the limit pauses the whole schedule. Re-enabling creates a new
execution budget and keeps history. A failed domain result alone does not trigger recovery.

## Orchestrator feedback workflow

Open **Feedback** (`/reports`) and switch it on under **Feedback options**, or POST `{"enabled":true}` to `/admin/feedback/state` as an administrator with `feedback.manage`. Default is off. The switch is checked on each MCP discovery/call. Host documents dynamically add/remove the workflow during the next normal sync, including digest, section metadata and provenance for Codex, Claude, Grok and Kimi Code; the canonical authored document is untouched. Guidance also requires that the host has usable managed MCP configuration. Disabling preserves reports and history; administrative access remains available.

Search `feedback_list` first. `feedback_submit` requires a UUID `client_request_id`, `type` (`bug|feature|feedback`), `title` and `description`. Optional fields: `component`, `priority` (`low|normal|high|critical`, default normal), `reproduction`, `expected`, `actual`, `versions`, `agent_uuid`. Host and engine attribution comes from authentication; supplied agent UUIDs are descriptive. Identical retries return the existing item, while reuse with a different payload fails.

`feedback_list` accepts `status`, `type`, `component`, `priority`, `query`, `limit` (default 25, max 100) and `offset`; returns `feedback` summaries and `next_offset`. Highest priority comes first, then oldest submission. `feedback_get({id})` returns the full original report, source, current version, claim owner, outcome and append-only events. Token material is never included in reads or events.

`feedback_claim({id,action:"acquire",client_request_id})` atomically claims open or blocked work for 30 minutes and returns `claim_token`. The same request ID replays the live claim response, including its token. Renew/release use `{id,action:"renew"|"release",claim_token}`. Claims belong to the authenticated host/engine and are additionally fenced by the token, including between agents on one host. Expired claims reopen on inbox/detail/claim/update access; old tokens cannot write. Acquire with a fresh request ID after expiry/release. Closed items must be reopened before claiming.

`feedback_update` requires `id` and `expected_version`; use `feedback_get` after conflicts. Optional changes: `type`, `title`, `component`, `priority`, `status`, `note`, `reason`, `resolution`, `fix_ref`, `verification`, `duplicate_of`, `deployment`, `deployment_ref`. Original reports remain immutable; comments and changes append history. A live claim token is required to change another active claim or close work; other agents may append notes with a current version. Statuses are `open|in_progress|blocked|resolved|dismissed|duplicate`; in_progress is set only by claiming. Resolved requires resolution, fix reference and verification; blocked/dismissed require a reason; duplicate requires an existing canonical target. Closing, blocking or reopening clears the claim. Reopening preserves the historical outcome in events and resets the current outcome/deployment.

Deployment is `unknown|not_deployed|deployed`, tracked separately. Resolved defaults to not_deployed; deployed requires a deployment reference. Evidence is an agent/operator report, not independent verification. Reporting or claiming never launches an agent, authorizes additional execution, merges or deploys.

Admin endpoints: GET/POST `/admin/feedback/state`; GET/POST `/admin/feedback`; GET/POST `/admin/feedback/{id}`; POST `/admin/feedback/{id}/claim`. Read needs `feedback.read`, writes need `feedback.manage`. Admins may release a claim with `{action:"force_release",reason}` and reopen reports. WebSocket `feedback.changed` refreshes inbox/detail/state and the agent-document preview.


### User feedback and GitHub checks

**Feedback options → Reports go to** chooses between *Only this inbox* (`source_developer`, the local claim and fix workflow) and *This inbox and GitHub* (`user`). Every report is stored locally first. `feedback_preflight({title,component?})` reads the running build identity and searches upstream GitHub issues, including closed ones. `feedback_submit` optionally accepts `retest:{endpoint:"health"|"versions",pointer:"/ok",equals:true}`: a fixed read-only API assertion with a scalar JSON expectation. No arbitrary URLs, headers or shell commands are accepted. `feedback_list` adds `version_state`, `review_state` and `delivery_state` filters. Full/detail summaries include the independent `pipeline` state, version/evidence timestamps, reason and confirmed/related GitHub link.

`feedback_recheck({id,expected_version})` queues a server check; it never authorizes source repairs or updates. The server uses the existing bounded, inference-only runner with an explicitly selected Codex/Claude/Grok/Kimi engine/model and existing account/quota gates. Only the API executes the fixed read-only probes and GitHub operations. One job runs across API processes; unavailable checks retry at most three times with backoff. Version waits poll every 15 minutes without invoking AI. Updated clean builds requeue old-version reports automatically.

`old_version` waits for update/retest; `recent` means current software, not successful review or delivery. A formerly failing assertion now passing yields `discarded` and locally dismisses the report with evidence. Unsupported UI/host/write-dependent retests stay open. New bug publication requires a current failing API assertion. Features undergo current-version and duplicate checks without a bug assertion. A matching issue is linked; only useful additional evidence becomes a comment. Closed issues or merged PRs alone do not establish an installed fix.

Automatic public issues/comments require a configured GitHub classic PAT (`public_repo`, encrypted backend-only) and an explicit opt-in under **Feedback options → Publish automatically**. This scope also permits public repository code writes, although the feedback client only creates issues/comments. The target is fixed to christianreiss/codex-orchestrator. Missing provenance, dirty/diverged builds, incomplete searches, privacy findings and ambiguous AI output hold publication. Every send has a durable marker; a lost response stays `uncertain` and is reconciled against GitHub before any further action. An unfound marker never triggers an automatic resend. Existing reports are not bulk-exported on mode changes. Developer-side GitHub triage remains outside this software.

## Kimi Code

Kimi Code reads the fleet MCP through managed `mcp.json`. Fleet Skills are also written to native `skills/` under the private `KIMI_CODE_HOME`. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
