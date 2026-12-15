# Board service (card #3)

The strict work board of a project: idempotent writes with replay, per-card
revisions, fenced leases, dry-run, atomic batches, a gap-free change feed and
structured errors. Nothing calls it yet; transports arrive with P5.

## Layout

| File | Holds |
|---|---|
| `index.ts` | `BoardService`: runs a registry op for an actor (`run`, `read`, `write`) |
| `contract.ts` | `boardWrite`: one owner command per write, `request_id`, replay detection, dry-run |
| `errors.ts` | `BoardError`, codes, `fieldError` |
| `principal.ts` | `BoardActor`, principals, capability → role, MCP and console actors |
| `permissions.ts` | the only place that decides field, comment, ask, claim and admin rights |
| `model.ts` | lookups over a snapshot or draft, `BoardCommand`, staging helpers |
| `fields.ts` | card field validation |
| `boards.ts`, `cards.ts`, `transitions.ts`, `evidence.ts`, `leases.ts`, `comments.ts` | the write slices |
| `feed.ts` | `stageBoardEvent`, cursors, `changesSince`, card history |
| `views.ts`, `search.ts`, `members.ts` | read models |
| `templates/` | `free` (P2); `evidence` registers in `templates/index.ts` (P3) |
| `questions/blocking.ts` | the blocking rule, subject kinds, resolution hooks, the notice seam, handling point types |
| `questions/ask.ts` | ask (also `stageQuestionAsk` inside another module's command), answer, group answer, follow-up, close or decide, edit, views |
| `questions/handling.ts`, `questions/inbox.ts` | answer handling and decision points; the inbox, read markers and the Needs-you count |
| `import-coco.ts` | the repeatable import of the 1.0 boards (`coco_v1`): preview, execute, boot import, failure record |
| `export.ts` | the full export (`orchestrator-board-export/1`, gzip JSON under `<DATA_ROOT>/board-exports`), listing, download lookup and audit, expiry and orphan sweep |
| `ops/` | the operation registry: one definition per op for MCP, console and dry-run; `ops/settings.ts` holds the console-only lane, label and area ops (P7) |
| `../../control-plane/state/board-leases.ts` | presence tracker and lease expiry deadlines |
| `../../control-plane/state/dry-run.ts` | `ownerDryRun`, reusable by any module |

## Rules every slice keeps

- **Validate in `prepare`.** All refusals happen while preparing against
  `command.ctx.draft`, never inside a `ctx.write` callback. Dry-run discards
  the draft and skips the writes, so a check inside a write would make dry-run
  accept what the real call refuses. `board-dry-run-parity.test.ts` enforces
  this for every write op.
- **One command, one card revision.** Change a card through `writeCard` once
  per command; `applyPatch` and `transitionCard` already do.
- **Events through `stageBoardEvent`.** It allocates the project `seq`, writes
  the attribution columns and records the event for dry-run previews.
- **Results are JSON.** No `undefined`, no `bigint`; ops wrap results in `json()`.
- **Slices take a `BoardCommand`.** Build one with `boardCommand(ctx, runtime, actor)`
  from any `OwnerMutationContext`, so another module can stage board changes
  inside its own owner command (the draft-level ask, `StageQuestionAsk`).

## Adding an operation (P3, P4, P6)

1. Write the slice function in its own module, taking a `BoardCommand`.
2. Define the ops in `ops/<slice>.ts` as `export const <SLICE>_OPS: readonly BoardOp[]`
   (see `ops/types.ts`): `name`, `kind` (`read` or `write`), `tier` (the console
   route: `read`, `participate`, `manage`), `surfaces` (`mcp`, `console`), an
   input JSON Schema (`writeInput()` adds `request_id` and `dry_run`), and
   `run` or `prepare`.
3. Add one spread line to `BOARD_OPS` in `ops/registry.ts`.
4. Add a refusal fixture for each new write op to
   `api/test/integration/board/board-dry-run-parity.test.ts`; the test fails for
   a write op without one.

A template adds itself with one entry in `templates/index.ts`; evidence kinds
beyond verification and decision register with `registerEvidenceKind`.

## Not yet wired (P5)

- `trackBoardLeases(runtime)` is not started in `control-plane/bootstrap.ts`;
  the 1.0 tracker (`board-ownership.ts`) still runs there.
- No MCP tool, route, WebSocket event or `project_board_enabled` gate uses
  the service.
- `BoardService.start()` is not called. At the cutover it runs once the owner
  has hydrated: it imports every project whose 1.0 board has no imported
  counterpart (one command per project; a failure becomes the admin event
  `board.import_failed` and the project stays pending), sweeps orphaned export
  files and starts the `board_exports` expiry worker. Construct the service
  with `storageRoot: env.DATA_ROOT`.
- The export download route (`GET /admin/board/exports/:id/download`) uses
  `exportFile()` for the path and `recordExportDownload()` for the audit.
- `<DATA_ROOT>/board-exports` must be writable by the API user (uid 10001), as
  `transfers` is; an unwritable store answers `board_export_store_unwritable`.
