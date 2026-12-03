# DB write diet (2026-12-03)

Operator principle: MySQL keeps what cannot be recovered — hosts, auth payloads and
the auth paper trail, provider accounts and keys, skills, memories, projects,
configuration, secrets, and durable obligations (queued work, schedules, open runs).
Operational state — who is online, heartbeats, last-seen, progress, telemetry,
transient states, logs nobody reads — lives in owner RAM or comes from the cxx
communicator, which reports its full state again after every reconnect. Much of
today's writing predates the communicator.

Trigger: on 2026-12-03 the production API held one core at 100 % and mysqld had
8 h of CPU. Measured over 15.2 days of MySQL uptime (`performance_schema`):

| Table | Rows read | Ins | Upd | Del |
|---|---|---|---|---|
| control_plane_command_receipts | 51 M | 2.83 M | 2.85 M | 2.39 M (1.4 GB, 1.32 M internal) |
| control_plane_owner | 2.8 M | – | 2.83 M | – |
| versions | 1.1 M | 1.04 M | 1.02 M | – |
| agent_watchdogs | **1 401 M** | 2 k | 986 k | 0 |
| agent_work_states | 0.6 M | – | 509 k | – |
| agent_sessions / agent_bus_addresses / hosts | | | 137 k / 57 k / 51 k | |
| agent_scope_events / agent_bus_messages | 83 M / 81 M | 44 k / 7 k | | |
| agent_schedules / git_merge_requests / coord_project_events | 40 M / 32 M / 28 M | | | |

## Mechanics

- Production always runs the in-memory owner (`server.ts` → `createOwnedControlPlane`);
  every legacy `if (!owner)` SQL branch is dead there. Owned tables are read from SQL
  only at boot (`hydrate.ts`, `workingSetPredicate`).
- Every durable owner command costs, on top of its own SQL: a receipt insert, a receipt
  update and the `control_plane_owner` sequence fence (`control-plane/persistence.ts`).
  A command is volatile (no SQL) when it says so, or when it is internal and stages no
  write and no outbox (`state/runtime.ts`).
- Owner workers re-run after every commit that changes one of their dependency tables
  (`ops/owner-worker.ts`, `dependencyRevision`).

## Done in this round

| Change | Commit | Effect |
|---|---|---|
| Plain watchdog progress coalesced to 30 s | `1db746d42` | emergency: `watchdog.activity` 160/min → ~7/min |
| Quadratic watchdog scans removed (schedule sweep, history prune, session schedule policy) | `a8322c3e3` | emergency: `sweepStale` 37 % → 7 % of the main thread |
| One global schedule/watchdog tick per input change, not one per enabled schedule / live watchdog | `e82ddb8f6` | removes the worker re-run cascade |
| Plain watchdog progress RAM-only (`control-plane/progress.ts`); supervisor no longer copies it into `agent_work_states` | `29acf45cb` | removes the `agent_watchdogs` (986 k) and `agent_work_states` (509 k) progress writes |
| Wrapper reports plain progress at most every 30 s per session (cxx 0.9.230) | `03144dffe` | HTTP load: ~12 → ≤2 reports/min per session |
| Terminal watchdog history out of owner memory; schedules of stopped watchdogs retired; boot predicates index-friendly (no `BINARY a = BINARY b`); migration 0169 | `bbaeb0f48` | W ≈ 5 400 → live + referenced rows; addresses no longer pinned; boot projection without nested full scans |
| No receipts for internal owner commands | `180d5e810` | ~99 % of receipt traffic, and the self-sustaining 1 Hz `retention.history{receipts}` loop with its ~1 M `versions` upserts |

## Classification of the remaining tables

A = irreplaceable, keep. B = operational, move to RAM/communicator (persist only at
edges where restart semantics need it). C = no reader, stop writing.

| Table(s) | Class | Next action | Restart risk if moved |
|---|---|---|---|
| `control_plane_command_receipts` (external), `control_plane_owner`, `control_plane_outbox` | A | keep | — |
| `versions` | A; `server_retention_run_v1` per-batch upsert is C | write the run key only at run start/end | admin "last swept" cosmetic |
| `hosts` | A row; `api_calls` B (flushed every 30 s by `host.auth_usage`, ~41 k updates) | `api_calls` to RAM | display resets |
| auth/provider/key tables, `logs`, `auth_entries` | A (paper trail) | keep | — |
| usage snapshots (chatgpt/claude/grok/kimi) | B | keep latest per account (+ daily first for pace) | quota waits for first poll after restart |
| `dashboard_graph_quota_snapshots` | C (no writer found) | confirm empty, drop | none |
| `mcp_session_tokens`, admin tables, content/config/project/workflow/feedback/slop/chatty tables | A | keep | — |
| `agent_sessions` | A identity/lifecycle; B `heartbeat_at`, `activity`, `receiver`, online status, `relay_heartbeat_at`, `active_turn_id` | persist edges only (register, bind, end, close request, suspend) | `heartbeat_at` read after restart for suspend-capable sessions and retention protection |
| `agent_bus_addresses` | A identity; B `last_seen_at`, `receive_heartbeat_at`, `readiness` | drop `last_seen_at` bumps riding on delivery/reply, or floor at boot | retention `addresses` family uses `last_seen_at` |
| `agent_scope_members`, presence kind of `agent_scope_events`, `agent_scopes.sequence` bumps | B / C (derived from presence) | stop writing presence events; members from presence | room history loses join/leave lines |
| `agent_scope_events` claim kind | A | keep; add `(scope_id, created_at, id)` index for history pages | — |
| `external_clients.last_poll_at` | B (display) | RAM | admin shows unknown after restart |
| `companion_devices` cursors | B, persisted at edges | keep or floor at boot | duplicate/missed pushes |
| `agent_bus_messages`, rooms, transfers, schedules, runs, work dependencies, quota stops, task results, daemon/git registrations | A (obligations, content within retention) | keep; fix boot predicates below | — |

## Read amplification still open

All of these are boot-time correlated subqueries or runtime pages without a fitting
index (run `events_statements_summary_by_digest` on prod to rank them):

- `agentRoomDeliveries` predicate `EXISTS (… agent_bus_messages m WHERE BINARY m.id = BINARY …)` — `BINARY` on the primary key (`catalog.ts`).
- `git_merge_requests`: `(SELECT COUNT(*) … newer …) < 25` per row (`catalog.ts`).
- `coord_project_events`: two correlated `COUNT(*) … newer` per event (`hydrate.ts`).
- `agent_events`: per-row `MAX(id)` and several `GROUP BY` at boot (`hydrate.ts`).
- `agent_scope_events` history page: index is `(scope_id, sequence)`, page orders by `(created_at, id)` (`agent-room-chat/index.ts`).
- Admin `watchdogs.list()` without target: `ORDER BY created_at LIMIT 200` with no `created_at` index.

## Known risk found on the way (not changed)

Permanent hosts have had no persisted `last_contact_at` since `3120c9cb0`
(2026-10-25); contact lives in RAM (`state/host-activity.ts`). After a restart the
host-inactivity obligation uses `max(persisted, RAM)` with RAM empty, the boot grace
parameter is unused (`ops/portal-obligations.ts`: `_graceUntil`), and workers start
before `app.listen`. With `inactivity_window_days > 0` a restart would prune every
permanent host whose stored contact is older than the window — on prod 120 of 141.
Prod is safe only because `inactivity_window_days = 0`. Fix before anyone enables it:
floor host contact at owner boot, as `owner-liveness.ts` and `progress.ts` do.

## Communicator as the source of operational state (next step)

The communicator connection (`routes/communicator.ts`) already carries `hello`,
`heartbeat` (sessions, leases, per-scope auth state), `capabilities` (it owns state
stream liveness), resident status and `state_*` streams for `session`, `receiver`,
`relay`, `daemon`, `sync` and `provider` scopes; the server keeps all of it in RAM
(`ConnectionPresence`). It can own: session/receiver/relay liveness, address
last-seen, host contact and `api_calls`, scope membership and presence events, active
turn/activity, and watchdog progress (instead of per-session HTTP). External clients
and companion devices do not connect through it and need their own presence registry.
Before moving a field whose value is read after a restart, confirm in
`wrappers/cxx/internal/communicator/connection.go`/`state.go` that every scope is
re-opened after an upstream reconnect, and give the field a boot floor.
