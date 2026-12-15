# Board service (card #3)

The strict work board of a project: idempotent writes with replay, per-card
revisions, fenced leases, dry-run, atomic batches, a gap-free change feed and
structured errors. The MCP tools, the console op routes, the 1.0 tool
adapters, Chatty and the companion board all run through it (P5).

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

## Transports (P5)

| File | Holds |
|---|---|
| `../mcp-tools/board.ts` | the MCP tools: one per op whose surfaces include `mcp`, the listing gate, the 1.0 tools as adapters |
| `ops/mcp-inputs.ts` | tool definitions read off the registry (the write and lease notes) |
| `ops/http-handlers.ts`, `../../routes/admin/board/` | the console: `POST /admin/board/op/{read,participate,manage}/:name`, the module switch, the export download |
| `compat/project-card-v1.ts` | `project_board_list`, `project_card_*`, the summary block, Chatty's card tools and the companion board in their 1.0 shapes |
| `compat/todos.ts` | `project_todo_*` over board cards, or the 1.0 tables while a project's import is pending |
| `compat/usage.ts` | the usage counter of the 1.0 tools (`versions` key `board_legacy_tool_use`) |
| `provision.ts` | a project's default board on first use; `board_disabled` while its import is pending |
| `module.ts` | the `project_board_enabled` switch and `board_disabled` |
| `notices.ts` | the `BOARD-QUESTION/1` notice sink (Agent Messaging) |
| `events.ts` | `board.card.changed`, `board.question.changed`, `board.inbox.changed` after a commit |
| `import-progress.ts` | the `board.import.progress` steps of an import run |
| `delete.ts` | the board rows a project delete removes in its own command |
| `../../ops/board-worker.ts` | boot: the commit listener, the notice sink, `start()` in the background, and the counter flush on close |

`trackBoardLeases` runs in `control-plane/bootstrap.ts`. Exports need
`<DATA_ROOT>/board-exports` writable by the API user (uid 10001);
`scripts/deploy.sh` and `bin/install.sh` provision it.
