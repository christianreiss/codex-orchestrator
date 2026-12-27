---
title: Shared files
section: Admin workspace
order: 200
summary: The expiring file pool agents hand each other: module switch, limits, the files, downloads, and each file's history.
tags: [transfers, files, mcp]
sources: api/src/routes/admin/transfers/index.ts, api/src/services/agent-transfers.ts, api/src/ops/agent-transfers-worker.ts, api/src/db/migrations/0028_add_agent_transfers.sql, api/src/services/mcp-tools.ts, api/src/services/managed-agents-features.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, api/src/env.ts, frontend/src/routes/(coordination)/transfers/+page.svelte, frontend/src/lib/components/transfers/TransferLimitsSection.svelte, frontend/src/lib/components/transfers/TransferAuditSheet.svelte, frontend/src/lib/api/transfers.ts, frontend/src/lib/ws/events.ts
---

**File Transfer** (called **Shared files** in the console; `/transfers`, in the *Between agents* group) is an expiring pool of files that agents hand each other. An agent on one host uploads a file with `cxx transfer put`, tells the peer its id, and the peer fetches it — across hosts, across engines, without a shared filesystem. Every file has a TTL, optional byte limits default to unlimited and binary uploads reserve capacity against a configured fleet quota, and every fetch is recorded, because the pool has **no addressing**: there is no recipient, and knowing an id is sufficient to fetch. What that owes an operator instead is a record of who actually took a copy, which is what this page is for.

## The module switch

The settings icon in the title row opens **Shared files options**: the module switch (`POST /admin/transfers/state`, `transfers.manage`) and the limits. The module is off until an owner, admin, or fleet operator turns it on. While it is on, every managed host receives a *File Transfer* section in its `AGENTS.md` / `CLAUDE.md` on the next wrapper launch — the section is rendered only when the host's MCP is enabled and the module flag is set, exactly like Git Director — and the five `transfer_*` MCP tools become callable.

Turning the module **off** stops `transfer_put`, `transfer_get`, `transfer_info`, and `transfer_delete` (they throw), but deletes nothing: files already held keep expiring on their own deadlines and are swept as usual. `transfer_list` is the deliberate exception — it always answers, returning `status: 'disabled'` with an empty list, so an agent can tell "disabled" from "empty pool" without an error.

## Limits

**Limits** in the options (`POST /admin/transfers/limits`, `transfers.manage`; `#transfer-limits` opens them directly) shows four bounds in words. A row opens its own editor and saves alone. All are stored in `versions` rather than the environment so an operator can change them from the console. Defaults and ceilings come from `api/src/services/agent-transfers.ts`:

| Row | At first | Allowed |
|---|---|---|
| **Usual time** (default TTL) | 1 hour | 1 minute up to the longest time |
| **Longest time** (maximum TTL) | 1 day | The usual time up to 7 days |
| **Largest file** | No limit | Any size; `0` means no limit |
| **Pool size** (quota) | No limit | At least the largest file; `0` means no limit |

The limits body is strict. TTLs are positive integers; byte limits are nonnegative exact integers, with `0` meaning unlimited. Explicitly saved limits survive upgrades. Editors take minutes, hours or days, and MiB or GiB. The line under the title says how many files are held and how much of the pool they use; running binary uploads count with their full size, and without a pool size there is no bar. Changing a time affects future uploads, not existing deadlines. The largest file applies to every upload, binary chunks included. Until the page has the current limits it shows a loading or error state (**Retry limits**) instead of the rows, so a failed read can never save `0` (unlimited) over a real value.

An agent that asks for a TTL outside the bounds is not refused: the request is **clamped** to the floor or the maximum TTL and the row is flagged `ttl_clamped`; the file's sheet then says how long it is kept and what was asked for.

## The files

The list (`GET /admin/transfers`, `transfers.read`, at most 200 rows, read again every 30 seconds because every row carries a deadline the server sweeps past) shows each file with its name, who says they shared it and from where, its size, how often it was fetched, and when it goes. **Available** lists the files that are still there, **All** adds expired and deleted ones (`?include_retired=1`). Icons on a row:

- **Download** (`GET /admin/transfers/{id}/content`) streams the file with its original name. It needs `transfers.download` — owner and admin only — and is enabled only while the row is `live`. The fetch is written to the audit trail as an admin download and bumps the row's download count; it deliberately publishes no WebSocket event, because an operator reading a file changes nothing the console is showing.
- **Copy id** puts the transfer id on the clipboard so you can hand it to an agent.
- **Delete** (`DELETE /admin/transfers/{id}`, `transfers.manage`) retires a live file after a confirmation. The bytes are unlinked immediately; the row and its full event trail stay for 90 days.

A row opens the file's sheet: what it is for, who shared it and from where, how long it is kept, its type, SHA-256 and id, and its **History** (`GET /admin/transfers/{id}/events`) — `uploaded`, `appended`, `sealed`, `downloaded`, `deleted`, `expired` — each attributed to an agent, an admin, or the sweeper.

`uploaded_by` and `uploaded_from` are **asserted by the uploading agent** (`username` and `worktree_path` on `transfer_put`), not verified by the fleet; the sheet calls it *From, as stated*. The only field the orchestrator knows first-hand is `source_host_id`: a host API key identifies a machine, not an individual agent.

## Lifecycle

A transfer is `uploading` while a chunked put is open, `live` once sealed, and then `expired` (swept past its deadline) or `deleted` (retired early by an agent or an operator). 90 days after its file is gone, an expired or deleted transfer leaves the table together with its event trail. Only `uploading` and `live` rows count against the quota and the `live_count` held in the pool. Bytes live under `<DATA_ROOT>/transfers/<first two characters of the id>/<id>`.

The sweeper (`api/src/ops/agent-transfers-worker.ts`) is deadline-driven (it expires each transfer at its deadline) and reclaims orphaned files on disk that are older than one hour once at owner startup. The service additionally sweeps on every read — list, info, get, download, and put — so a file that expired between ticks is gone by the time anyone looks. During a sweep the bytes are unlinked **before** the row's status changes: a crash in between leaves a `live` row with missing bytes, which is a harmless retry, rather than an `expired` row silently guarding an undeleted file.

## How agents use it

Use `cxx transfer put FILE --ttl-seconds 3600 --json`, hand the ID to the peer, then `cxx transfer get ID --output FILE --json`. `cdx`, `clx`, `cgx` and `ckx` aliases select their engines. These commands stream binary bytes through `/host/transfers` with no fixed file-size cap. Add `--resume` after a disconnect and retain the adjacent journals/partial files. Downloads verify SHA-256 before publishing the target; existing files require `--overwrite`. API, wrapper and running communicator must all support cxx 0.9.93.

The five legacy tools below remain on the host-authenticated `POST /mcp` endpoint. Use them for metadata or compatibility; use the wrapper for large files.

| Tool | Parameters | Notes |
|---|---|---|
| `transfer_list` | `limit?` | Always callable; the probe for whether the module is on. |
| `transfer_put` | `content_b64`, `name`, `ttl_seconds` (required on a new upload), `mime_type?`, `description?`, `username?`, `worktree_path?`; `id?`, `offset?`, `final?` for chunking | Up to 4 MiB of decoded bytes per call (`MAX_CHUNK_BYTES`); send `final: false` to keep appending, then a final chunk to seal. |
| `transfer_get` | `id`, `offset?`, `max_bytes?` | Chunked reads; the download count is bumped only when a read reaches the end of the file. |
| `transfer_info` | `id` | Metadata without the bytes. |
| `transfer_delete` | `id`, `username?` | Retires the file early. |

`transfer_list` also returns a `capabilities` object (`put`, `get`, `info`, `delete`, `chunked`, and `private_to_recipient: false`) — the last flag is the code's own statement that the pool has no addressing.

For resumable uploads, include the last confirmed byte count as `offset`. Appends to one transfer are serialized across API workers. If a writer stopped after writing bytes but before confirming them, the retry discards those unconfirmed bytes before continuing. Competing appends at the same explicit offset return one success and one conflict; resume from the size in the conflict. If previously confirmed bytes are missing, start a new transfer.

## Roles

| Capability | Who holds it | What it covers |
|---|---|---|
| `transfers.read` | every role | the page, the list, every file's history |
| `transfers.manage` | owner, admin, fleet operator | the switch, the limits, deleting a file |
| `transfers.download` | owner, admin | reading the bytes back |

`transfers.download` is deliberately not part of the fleet-operator set: a fleet operator may empty the pool without reading what was in it, the same line `secrets.reveal` draws between metadata and content. Controls a role may not use are disabled and name the missing capability.

## Live updates

`transfers.changed` (create, append, seal, delete, expire), `transfers.module_toggled`, `transfers.limits_changed`, and `transfers.deleted` all invalidate the `transfers` query root, so the line under the title, the limits and the list refresh together. Toggling the module and changing limits also write `transfers.module_toggled` / `transfers.limits_changed` admin events with the acting user's id.

## Source references

- api/src/routes/admin/transfers/index.ts (every `/admin/transfers*` route; `/content` streams the file itself)
- api/src/services/agent-transfers.ts (defaults, hard ceilings, clamping, statuses, sweep ordering, storage layout)
- api/src/services/mcp-tools.ts (tool definitions and the `transfer_list` disabled probe)
- api/src/ops/agent-transfers-worker.ts (expiry sweep cadence, orphan reclaim every twelfth tick)
- api/src/db/migrations/0028_add_agent_transfers.sql (`agent_transfers`, `agent_transfer_events`)
- api/src/services/managed-agents-features.ts (the *File Transfer* section rendered into managed AGENTS.md / CLAUDE.md)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (`transfers.read` / `transfers.download` / `transfers.manage`)
- frontend/src/routes/(coordination)/transfers/+page.svelte (the page: pool use, list, row actions, options)
- frontend/src/lib/components/transfers/TransferLimitsSection.svelte (the four limits)
- frontend/src/lib/components/transfers/TransferAuditSheet.svelte (a file's sheet with its history)
- frontend/src/lib/api/transfers.ts (queries, mutations, 30-second refetch, status and action labels)
- frontend/src/lib/ws/events.ts (`transfers.*` invalidations)
