# Plans

A plan is the server-side, versioned record of one long task. Any agent on any
host and engine reads it, so work continues after a compaction, a resume, an
account switch, a wake, a reboot or a hand-over to a new agent. The server
stores and fences state; agents do the work. A plan never executes anything.

Code: `api/src/services/plans.ts` (facade) and `api/src/services/plans/`, agent
tools in `api/src/services/mcp-tools/plans.ts`, console routes in
`api/src/routes/admin/plans.ts`. Routes and events are listed in
[interface-api.md](interface-api.md#plans); re-injection deltas per engine in
[engine-parity.md](engine-parity.md); the operator manual is
`public/admin/manual/articles/plans.md`.

## Model

- **Plan.** Title, unique slug, `state` (`draft`, `active`, `paused`, `closing`,
  `completed`), `outcome` (`succeeded`, `partial`, `failed`, `canceled`, set at
  completion), optional project and card reference, the requester (stable id),
  repo, hosts, **rules**, **start state** (sha, version, known problems) and
  **target** (a statement plus criteria with an assessment and evidence). The
  verbatim **order** is stored encrypted (secretbox) with its SHA-256.
  `plans.revision` counts structural changes only.
- **Rules.** `approvals`, `prohibitions`, `push` and `deploy`
  (`never | on_instruction | allowed`), `questions_policy`
  (`ask | decide_and_record`), `require_proven_review` (step kinds) and notes.
  Only the coordinator edits rules, and every change is journaled.
- **Steps.** Stable `step_key`, `kind`, goal, `depends_on` (validated acyclic),
  `status` (`pending`, `in_progress`, `blocked`, `review`, `accepted`,
  `reopened`, `dropped`, `declined`), branch, worktree, links, result
  (`summary`, `shas`, `merged_into`), acceptance and a check summary. `ready` is
  derived: pending, every dependency accepted or dropped, and no open decision
  that blocks it. Terminal: `accepted`, `dropped` (needs a reason) and
  `declined` (operator only).
- **Hand-offs.** A coordinator delegates a step to a subagent of its own session
  with a hand-off (`work` or `review`, with a label). A separate agent claims a
  step instead. Both write back checks, ledger entries, journal lines and the
  result.
- **Checks.** One recorded run per row: name, command, outcome (`pass`, `fail`,
  `error`, `skipped`), counts, commit sha and a log reference. A check is an
  **attestation, never proof**; the server never sets one to pass. Checks are
  cold (SQL); the step keeps a summary.
- **Reviews.** `accept` or `reject` with evidence. The record carries the
  independence: `proven` (a different agent address), `declared` (same address,
  different hand-off label) or `human` (the console). `require_proven_review`
  forces `proven` for the listed step kinds. The token that submitted a result
  can never review it. Rejection reopens the step.
- **Complaints.** Opened against a step (`reopen`, the default, or `follow_up`,
  which keeps the step accepted and adds a dependent step). Resolved or rejected
  with a resolution. An operator complaint targets an accepted or reviewed step.
- **Decisions.** Title, question, options, optional recommendation, the steps
  they block, an optional `batch_key` with `batch_group`. States: `open`,
  `asked`, `answered`, `decided`, `withdrawn`. See *Decisions* below.
- **Ledger.** Every resource a plan creates (worktree, branch, directory,
  container, database, unit, lease, claim, merge request, transfer, slop job,
  watchdog, schedule and so on). **There is no delete.** An entry moves
  `active`, then `removed`, then `verified`, or `kept` with a reason class
  (`pending_merge`, `deliverable`, `operator_kept`, `shared_baseline`).
- **Journal.** An append-only, numbered log: notes, status changes, decisions,
  ledger moves, coordinator changes and system lines. The head keeps the last
  three lines.
- **Revisions.** Structural changes write a `plan_revisions` snapshot;
  completion writes a `final` one. Old revisions are readable; there is no
  restore.
- **Completion.** A gate, not a flag: see *Completion* below.

Live state (plan, steps, hand-offs, complaints, decisions, ledger) lives in the
control-plane owner. Checks, journal and revision snapshots are cold SQL. On
completion or force-close the child rows move into the `final` snapshot in the
same command and are deleted from the owned tables, so only open plans occupy
owner memory. Completed plans are served from the snapshot.

## Agent contract

Fourteen tools on the fleet MCP (`/mcp`), the same for Codex, Claude, Grok and
Kimi. They are listed while `plans_enabled` is on, or while the calling host
still holds a role in an open plan.

| Tool | Purpose |
| --- | --- |
| `plan_list` | Plans with your role, `standing`, current step and decisions waiting on the operator; `mine`, `state`, `project_slug`. |
| `plan_next` | Where am I: the `PLAN/1` brief, ready and blocked steps, whether the coordinator is connected. Read-only; after compaction, resume, switch or wake. With two or more roles it also lists server resources not recorded in a ledger. |
| `plan_get` | Read a section: `brief`, `base`, `start`, `target`, `steps`, `step`, `decisions`, `complaints`, `ledger`, `handoffs`, `journal`, `checks`, `full`. `ledger` takes `state` and `compact` (below). `revision` reads a snapshot. The verbatim order only reaches participants (below). |
| `plan_create` | Create a plan from an order; you become coordinator. |
| `plan_update` | Coordinator: patch structure, add or patch steps, assess criteria, pause or activate. |
| `plan_coordinate` | Take or renew coordination and get a new coordinator token. |
| `plan_step` | `claim`, `handoff`, `update` (status, result, branch, worktree, links), `release`. `steps` submits several at once (*Several steps in one call*). |
| `plan_check` | Record one check run for a step. Append-only. |
| `plan_review` | Accept or reject a step in review, or several with `steps`. |
| `plan_complaint` | `open`, `resolve`, `reject`. |
| `plan_decision` | `open`, `ask`, `decide`, `record_answer`, `withdraw`. |
| `plan_ledger` | `add`, `mark_removed`, `verify`, `keep`. |
| `plan_journal` | Append one line (at most 1000 characters). |
| `plan_complete` | Complete behind the gate; `dry_run` lists the blockers. |

### Identity

Writes need the native principal that the cxx broker forwards on `/mcp`
(`X-Agent-Session-Id` plus bridge token), resolved to `agent:<address>`. A plain
host-key MCP client reads but cannot write: it gets `plan_identity_required`
(HTTP 409, the shape of the board's `board_identity_required`) with the next
step "start the session through cxx with Agent Messaging on".

### Tokens and fences

Native subagents share the parent's session and address, so an address check
cannot tell them apart. Tokens fence them. Each is returned once and stored as
SHA-256 only.

- **Coordinator token** (from `plan_create` and `plan_coordinate`). Structural
  `plan_update`, reviews, complaint resolution, decisions, ledger `verify` and
  `keep`, and `plan_complete` need it.
- **Hand-off token** (from `plan_step handoff`; scoped to one step and one
  purpose). `work` allows that step's `update` and `release`, `plan_check`,
  ledger `add` and `mark_removed` on its own entries, and `plan_journal`.
  `review` allows only `plan_review` on its step, and never for the result its
  own token submitted. The answer also carries a `PLAN-HANDOFF/1` brief to paste
  into the subagent prompt.
- **Claim token** (from `plan_step claim`, for a separate agent address). Same
  rights as a work hand-off, fenced by its address and binding generation.
  `claim` on a step that is not ready needs `force: true` (journaled).
- **Starting a step.** A `pending` or `reopened` step starts only with `claim`
  or `handoff`; `update` never moves it to `in_progress` or `review`. A refused
  `update` lists in `allowed` only the statuses `update` itself can set (from
  `pending`: `blocked`, `dropped`) and says in `next_step` how to start the
  step. A coordinator that did a step's work itself (alone or with native
  subagents) calls `claim` with `status: review` and `result`: one call claims
  the step and submits the result under the new claim token, and the
  coordinator token then accepts it with `plan_review` (independence
  `declared`). Self-review stays impossible: the result belongs to the claim
  token, and `require_proven_review` still demands a different address.
- **Correcting a result in review.** A submitted result is what the reviewer
  judges, so no token can change it, and the work or claim token of the step
  ended with the submission. The coordinator calls `plan_review` with
  `verdict: reject`, then `claim` with `status: review` and the corrected
  `result` (or a new `handoff`). A write with the ended token answers
  `plan_step_in_review` with this way in `next_step` and the step's revision in
  `current`; `plan_review` with it stays `plan_token_invalid`. A result the
  coordinator token itself submitted needs a review hand-off for the rejection.
- **Rotation.** `plan_coordinate` by the same address (the compaction case)
  rotates only the coordinator token; running hand-offs keep writing. Another
  address takes over only from a coordinator whose session ended or that has
  been detached for 5 minutes, or when the operator assigned it; that revokes
  every hand-off. A hand-off also ends when its step leaves `in_progress`
  (`work`) or `review` (`review`).
- **Limit.** A subagent that is given the coordinator token, or calls
  `plan_coordinate` itself, becomes coordinator. The rotation is journaled and
  the old token stops at once. Fences prevent accidents, not a hostile process;
  the ledger cannot be deleted by anyone either way.

### Several steps in one call

The steps of a plan nobody maintained close in two calls instead of two per
step. Both take `steps` (1 to 25 entries, each step once) in place of the
per-step fields; a per-step field beside `steps` is `validation_failed`.

- **Submit:** `plan_step {action: claim, status: review, steps: [{step, result,
  force?}]}`. Every entry claims its step and submits its own result. An entry
  that waits on another one of the same call still needs `force: true`, because
  that step is in review and not accepted. The answer carries no claim tokens: a
  step in review takes none. `handoff`, `update` and `release` stay one step per
  call.
- **Review:** `plan_review {coordinator_token, steps: [{step, expected_revision,
  verdict, evidence, complaints?}]}`. Every entry has its own evidence. A review
  hand-off covers one step, so only the coordinator token reviews several.

Each entry runs the single-step command, in order, inside one owner command, so
no rule is weaker: readiness, `require_proven_review`, and the token that
submitted a result never reviews it. **All or nothing:** the first entry that is
refused ends the call with its usual code, a message that starts with
`steps.<index> (<step>):` and `entry: {index, step_key}`; nothing is written and
the `request_id` stays free. The answer is one acknowledgement with `object:
steps`, `status` of the plan and `steps: [{object_key, object_revision, status,
independence?, complaints?}]`; the `object_revision` of a submit is the
`expected_revision` of its review. A separate assignee with several steps
reopened by one call gets one notice.

### Writes: `request_id`, `expected_revision`, `dry_run`

- Every write needs `request_id` matching `^[A-Za-z0-9._:-]{8,64}$`. A retry of
  an uncertain call with the **same** id returns the stored result with
  `replayed: true`, including across a resume into a new session row (the
  principal is the address). The same id with a different payload is
  `409 command_id_conflict`; after 14 days a retry is `410
  command_result_expired` and never re-executes. Results that carry a token
  replay it from the encrypted receipt within 14 days.
- Revisions are **per object**: `plan_update` takes the plan revision,
  `steps_patch` each step's revision, and `plan_step update`, `plan_review`,
  `plan_decision`, `plan_complaint` and `plan_ledger` the object's own.
  Appends (journal, check, ledger `add`) take none, so parallel subagents on
  different steps never conflict. A `plan_review` with `steps` has no revision of
  its own: each entry carries its step's, and a review does not move the plan's.
  Ledger `mark_removed`, `verify` and `keep`
  take the entry's revision (`plan_get` section `ledger`); a server entry that
  the auto-ledger verified has moved on, so a stale revision conflicts. A
  stale revision is `409 plan_revision_conflict` with `current`.
- `plan_get` section `ledger` returns every entry in full, finished ones too.
  `state` keeps one state (`active`, `removed`, `verified`, `kept`) or `open`:
  `active` and `removed`, what still blocks `plan_complete`.
  `compact: true` returns only `id`, `kind`, `locator`, `host_id`, `step_key`,
  `state` and `revision` per entry, which is what `mark_removed`, `verify` and
  `keep` need. Both work on completed plans and are refused with any other
  section (`validation_failed`).
- `dry_run: true` runs the same validation and authority checks without writing
  and without consuming the `request_id`.
- Acknowledgements are compact: `plan_id`, `slug`, `revision`, `object`,
  `object_key`, `object_revision`, `status`, `journal_seq`, `report_url`
  (`<PUBLIC_BASE_URL>/admin/plans/<id>`), plus tool-specific fields.

Other codes: `plans_disabled` (503, creating while the module is off),
`plan_not_found`, `plan_token_required` and `plan_token_invalid` (403),
`plan_transition_invalid`, `plan_step_not_ready`, `plan_step_in_review`,
`plan_review_independence`,
`plan_ledger_no_delete` (400), `plan_incomplete` (with blockers),
`plan_project_required`, `plan_question_unavailable`, `plan_decision_asked`,
`plan_coordinator_active`, `plan_coordinator_assigned`, `plan_slug_taken`,
`validation_failed` (422). Errors are `{code, message, field_errors?, current?}`.

### The verbatim order

The decrypted order goes only to the current coordinator, the assignee of an
active step, hand-off holders (who pass their token to `plan_get`) and an agent requester through MCP; any other agent
gets `order_sha256` and the target. In the console it goes to holders of
`plans.manage` and to the plan's requester when that is a console user; others
see `order: null, order_redacted: true`.

## Decisions

A decision is a plan object that may block steps. Settling it (any way)
unblocks the steps it blocks, in the same command.

- `decide`: the coordinator records its own decision with a reason. Under
  `questions_policy: decide_and_record` this is the standing "decide without
  asking me" case; the console lists it neutrally as "decided for you" and the
  operator can override it later.
- `record_answer`: the coordinator records an answer the operator gave in the
  conversation, with the quoted text.
- `ask`: sends one decision, a list (`decisions`) or a `batch_key` to the
  operator as **board questions** (project board, card #3). It needs a plan with
  a project and the project board on (`plan_project_required`,
  `plan_question_unavailable`). One question per decision; options map to its
  choices, the recommendation marks one choice and the batch becomes a question
  group (its key on the board is `board_batch_key` in `GET /admin/plans/:id`). The question's `request_id` is derived, so a retry cannot create a
  second question.
- While a decision is `asked` the plan side does not change it
  (`plan_decision_asked`): it settles through the question, from the console
  inbox, the portal or the asking agent's `question_close` with a decision. A
  resolution hook settles the plan decision inside whichever command answered,
  so there is no moment where it is answered but its steps stay blocked. A
  question closed with no decision returns the decision to `open`.
- **Portal batch answer.** A list or a batch also goes out as **one** portal
  prompt after the command committed (best effort): the open decisions grouped
  by `batch_key` with their recommendations, one "recommendation fits" button
  per group, one for all groups and one that leaves them to the console. A
  single decision is answered by one line per decision (`A1: keep` with an
  option id, `A1: ok` for the recommendation, or free text). The answer is
  applied through the same board functions as the console inbox (path
  `portal`), so there is one answer state and no double count. If the agent
  itself waits on a portal prompt, the batch stays in the console.
- **Operator override.** `POST /admin/plans/:id/decisions/:key/override` moves
  the old outcome to `supersedes` and opens a "decision changed" complaint
  (mode `reopen`) on every accepted step the decision blocked. It is refused
  while the decision is `asked`.

## Notices to the coordinator

Besides the step notice below, the server tells a plan's **coordinator** (one
bus notice, `PLAN/1 notice: <one line> Informational; no reply needed.` and then
its brief, like `ACCOUNT/1`) when:

- a decision is **answered** (project question, from the console inbox or the
  agent portal) or **overridden** by the operator; a decision the coordinator
  decided itself sends nothing;
- the operator **accepts or rejects** a step (human review);
- the operator **opens a complaint** (system complaints from an override do not
  notify);
- coordination is **reassigned**: the old coordinator hears that it no longer
  coordinates, the assigned address that it now does.

The notices are derived from the committed table changes
(`plans/notice-events.ts`, called by the plan observer after the commit), so one
seam covers the console routes, the question hook and the portal, and a replayed
command (no commit) sends nothing. Lines of one commit for one address are
joined into one notice. `notice_id` derives from `plan:<id>:<journal_seq>` and
the address, so a retry collapses into the message already queued. Sending is
best effort, skipped while the module is off or the plan is completed, and never
undoes the plan write. A step's assignee is told separately when somebody else
reopened or blocked its step.

## Re-injection: brief and layers

One renderer (`plans/brief.ts`) produces the `PLAN/1` brief: at most **1,200
characters**, identical for every engine. It names the plan, revision, state and
the viewer's role; the goal; the current step; the last journal lines; waiting
and decided-for-you counts; open complaints and ledger counts; the rules
(push, deploy, questions policy) and the next call. Agent prose is flattened to
one line and stripped of control characters and markdown headings; only the
Rules line comes from the requester, and the brief says so.

| Layer | What | Engines |
| --- | --- | --- |
| L0 | The managed guidance section "Plans" and `agent_self.plan` (the brief of the address's most recently updated role, plus `others`) | all |
| L1 | Rendered when the server stages the message: wake, watchdog, quota-switch and auth-switch continuations, the `ACCOUNT/1` notice and plan event notices. Never stored in a schedule prompt. | all |
| L2 | A cxx that announces `plan_notice_version: 1` gets `plan_brief` and a digest in its native-session, poll and `agent_self` responses and appends the brief once per change to the next `cxx-agent` tool result. The `Last:` line is excluded from the digest so a subagent's progress does not re-inject. | all with that cxx |
| L3 | Context-loss hooks | see below |

Per engine, after context loss (details in [engine-parity.md](engine-parity.md)):

- **Claude:** `SessionStart` with source `compact`, `resume`, `clear`, or
  `startup` with a plan role prints the brief as `additionalContext`.
  On every engine the SessionStart report carries a brief only when the server
  already binds the reported native transcript (`native_session_id` of the
  self read): a launch that starts a new conversation is still bound to the
  previous transcript's address for a moment, and that address's plan role is
  not the new conversation's. The right brief follows with the next poll or
  self response.
- **Kimi:** recorded at `SessionStart` (source other than `startup`) and
  delivered at the next prompt hook or tool result; no idle push.
- **Grok:** compaction sends no signal; every `SessionStart` counts as a resume
  and the brief rides the next tool result.
- **Codex:** compaction is not detected; the brief returns through
  `agent_self`, the next tool result after a launch or resume, and L1.

`planReinjection()` derives this class per engine for the console. Everything
here disappears while the module is off.

## Approved native plans

Agents keep planning in their CLI's native plan mode. Once the requester
approves such a plan, it becomes an orchestrator plan **only for large work**:
likely to outlast one context window (compaction) or shared between several
agents, or when the requester asks for it. A small change gets none (operator
decision 2026-12-16). The agent judges, and re-checks when the scope grows.

Three places say so, all only while `plans_enabled` is on:

- the managed `## Plans` guidance, on every engine (rules `PL-NATIVE`,
  `PL-NATIVE-ONCE`);
- attended Claude sessions: the `PostToolUse` hook on `ExitPlanMode`
  (`docs/interface-clx.md` → *Approved native plans*);
- daemon sessions approved from the console or Companion: the resumed turn
  (`planApprovedPrompt`, `api/src/services/host-daemon/permission-mode.ts`).

The server creates nothing by itself; `plan_create` stays the agent's call.

## Auto-ledger

Server-visible resources are recorded in the plan ledger inside the command
that creates them, and verified inside the command that ends them (an owner
command observer, so every path counts, including an operator eviction or an
expiry). Covered: git worktrees (`git_register`), merge requests, resource
claims, watchdogs, schedules, transfers and slop jobs.

- A resource is recorded automatically only when the acting address holds
  **exactly one** open plan role. With two roles nothing is recorded and
  `plan_next` lists the unrecorded server resources.
- The acting address is the native principal of the call (or the bridge session
  that created the row), never the stored row alone. Calls without a native
  principal, such as `cxx transfer put` from a plain shell, are added with
  `plan_ledger add` and a `server_ref`.
- Auto entries are journaled ("auto: worktree ...") with origin `auto`.
- A server entry becomes `verified` (method `server`) when its row reaches its
  terminal state: claim released, worktree deregistered, merge merged or closed,
  transfer deleted or expired, slop job closed, watchdog finished or disabled,
  schedule deleted. `plan_complete`, cancel and force-close reconcile first.
- Agent kinds (directory, branch, container, unit and so on) are verified by
  attestation: `verify` needs evidence, the command and a result excerpt.

## Completion

`plan_complete` succeeds only when every step is terminal, no complaint is open,
no decision is `open` or `asked`, every target criterion has an assessment with
evidence, and every ledger entry is `verified` or `kept` with an allowed reason
class. Otherwise it answers `plan_incomplete` with typed blockers (`steps`,
`complaints`, `decisions`, `criteria`, `ledger`) and a `next_step` that names
the call clearing each blocking kind (criteria: `plan_update criteria_assess`
with the plan revision). Call it with `dry_run: true`
before the final report. An optional `changelog` appends a project changelog
entry in the same command when the plan has a project and the changelog module
is on.

The operator can cancel a plan (`closing`, outcome `canceled`: no new work, only
the ledger gate remains; a clear ledger completes it at once) or force-close it
(reason, typed slug; every uncleared ledger entry is recorded as "left behind").
Archiving hides a completed plan from default lists.

## Unfinished plans

Agents leave without closing their plan: on 2026-12-29, 17 of 21 open plans had
no agent any more, several of them done long ago. The server never closes or
deletes such a plan, because it cannot know whether the work is done or only
waits (operator decision 2026-12-29). Three things deal with them.

**Standing.** Derived on every read (`planStanding` in `plans/admin.ts`), never
stored:

| `standing` | When | Console tab |
| --- | --- | --- |
| `working` | `active` and the coordinator is connected | In progress |
| `open` | every other plan that is not completed | Open |
| `resting` | like `open`, with no agent connected, no asked decision, and three days (`PLAN_RESTING_MS`) since the last change or since the coordinator left, whichever came later | Open, "Untouched for 3 days" |
| `finished` | `completed` | Finished |

A lost coordinator is a warning until the plan rests; then `coordinator_lost`
and `needs_operator` are false. Any write, or the agent coming back, ends the
rest by itself. The console cuts the list into tabs from the eleventh plan on.

**Closing rule.** The managed guidance tells every coordinator to keep the step
status current and to close its plan before the final response, or to say which
steps are left (rule `PL-CLOSE`).

**Check unfinished plans.** The button on the Open tab (`plans.manage` and
`agent_messaging.manage`) opens Start agent with an instruction that points to
the managed Skill `plan-tidy` (`api/src/services/managed-plan-tidy-skill.ts`,
served while the module is on). The agent takes over a plan only when it has
seen the evidence for every step and criterion itself, and closes it with
`plan_complete`. It never closes what waits for the operator, and writes nothing
into a plan it leaves open, because every write would restart the three days.

## Limits and the module switch

- Brief: 1,200 characters. Order: 64 KiB. Rules notes: 8 KiB. Journal line:
  1,000. Goal: 8,000. Decision question: 8,000. Step result summary: 4,000.
  Complaint, review evidence: 4,000. Check command: 4,000. Completion summary:
  8,000; changelog body: 16,000.
- Counts per call: steps 200 at creation and 100 per update, decisions 200,
  options 26 per decision, criteria 50, rules lists 50, `ask` 25 decisions per
  call, `steps` in `plan_step` and `plan_review` 25, `plan_list` 50 per page,
  `plan_get` 100.
- Owner state has the usual per-table row budget; only open plans count (above).
- `request_id`: 8 to 64 characters. Receipts replay for 14 days.
- **`plans_enabled`** (a fleet setting, default **off**) is read through the
  settings service and switched with `PUT /admin/plans/state` (`plans.manage`).
  While off: no new plans (`plans_disabled`), the managed guidance section and
  all server-side brief injection (L1, L2, notices) disappear, and the tools
  stay listed only for a host whose agent address still holds a role in an open
  plan. That **drain** keeps updates, reviews, completion and the ledger
  working, so open plans can finish. Hosts show `plans_draining` in their
  feature state. Turning it on needs no new cxx: tools and L0/L1 are
  server-side; L2/L3 delivery starts per host once its cxx reports
  `plan_notice_version >= 1` (the state route counts those hosts).
- Capabilities: `plans.read` (reads), `plans.review` (human acceptance,
  decline, complaints, decision override), `plans.manage` (module switch,
  coordinator assignment, cancel, force-close, archive). Owner and admin hold
  all three, trusted users hold read and review, others read.
- Finished plans are **not deleted by default**. The operator can turn on
  retention in Server history (Settings, Retention): `plan_days` in the server
  retention policy, `null` (off) unless set, 1 to 3650 days when on. Once on,
  the daily aged-records worker (`ops/aged-records-worker.ts`, kind
  `retention.plans`, first pass ten minutes after boot, batches of 20) deletes
  whole plans whose state is `completed` (any outcome, archived or not) and
  whose `completed_at` is older than that: the head, steps, hand-offs,
  complaints, decisions, ledger, checks, journal and revisions with the
  encrypted order. A draft, active or closing plan is never touched, however
  old. The deletion and its `plan.retention_deleted` admin event (ids, slugs,
  titles, outcomes, `plan_days`) commit in one owner command. It is independent
  of `armed`: setting `plan_days` is the explicit choice. No backup is made.

## Safety notes

Plan text is written by agents and read by other agents, so treat it as data:
the brief flattens it and only the Rules line is the requester's. A recorded
check is an attestation with a log reference; keep durable logs as project
files, because transfers expire. Host-local cleanup lists (for example a
host's ledger file) can coexist with the plan ledger: record in the plan first,
then mirror.
