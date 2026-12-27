# Workflows and shared runs

A workflow is a versioned instruction with one goal, at least one task, and
optional knowledge. A run records one execution against a pinned version.
Agents execute the instructions; the coordinator stores state and checks
ownership, dependencies and completion. It does not execute instruction text.

## Versions and knowledge

Each published version stores the complete document and its digest. Tasks have
stable IDs, explicit dependencies and acceptance criteria. Independent tasks may
run concurrently. Editing a workflow requires its expected current version;
restoring an old version publishes another version rather than rewriting history.
The goal and its success criteria remain fixed. A different goal needs another
workflow.

Knowledge may be inline or reference `shared://`, project memory/files,
`skill://`, or HTTP(S). The API validates references without fetching arbitrary
URLs. Agents read sources through their existing authorized tools and record
source revisions and useful findings. Fleetwide templates cannot reference
host-local `memory://` records. Credentials belong in the secrets store, never
in workflow inputs, task outputs, chat or reports.

`workflow://<slug>@<version>` is a read address, not an accepted knowledge-note
`source.uri`. For informational inline notes on historical servers, use the run's
HTTPS `report_url` and name the pinned workflow version/digest and knowledge IDs
in the text. Required knowledge receipts instead use
`workflow://<run.workflow_sha256>/knowledge/<knowledge_id>` with the matching
inline digest and applicability contract; a report URL is not a receipt substitute.
For external knowledge use the actual accepted source URI, not the report URL.

## Clarification and confirmation

Every new run, including one from an existing template or a template without inputs,
follows request → clarification → confirmed summary → execution → final report.
The existing typed `inputs` are its freely defined questions: label/question,
description, string/number/boolean/enum, required and optional default. No resource
or VM-specific fields are imposed. Answers may be saved incomplete in the web form
or by the agent in conversation. Existing answers and defaults are reused and
shown for review; `false` and `0` are values, not missing answers.

`preparation` tracks `clarifying`, `awaiting_confirmation` and `ready` while the
run stays `pending`. `coordinator_acquire` establishes preparation ownership;
`start` is separate. Additional `{id, question, answer?}` questions are stored on
the run. They do not change the reusable definition. All required inputs and
all follow-ups must be answered before `present_summary` stores a snapshot of
the goal, answers, agreements and planned task instructions/acceptance criteria.

The operator confirms the current summary in the web report or explicitly in
conversation. `confirm_summary` records its revision, actor, timestamp, channel
and approval text. An agent records the user's explicit approval, never inferred
consent. This is an agent attestation of the conversation, not an independently
authenticated user signature. Correcting answers or presenting a new summary
invalidates confirmation; existing agreements remain available for re-review.
Preparation mutations append snapshots to the event history. Final reports
retain the confirmed request as well as execution results.

Start and task mutations are fenced server-side until the current summary is
confirmed. Recovery does not start an unconfirmed run. A ready run still needs
an agent to start it; web confirmation launches no process. New run participation
requires cxx 0.9.114's `workflow_protocol_version: 2`. Older agents may drain
historical runs (`preparation: null`) under protocol 1 without acquiring rights
to new runs. Migration 0085 leaves historical runs unchanged.

Always inspect the returned status and preparation before a control action. On an
older protocol-1 deployment, agent run creation already returns `running`; do not
start or configure that run again. A rejected redundant start does not justify
creating a replacement run. Pending protocol-2 runs still require the complete
clarification, explicit confirmation and start sequence above.

## Execution and collaboration

Every run has an authenticated report URL from creation:
`/admin/workflows/runs/<run-id>`. Preparing a run does not launch a session.
Both admin- and agent-created runs stay pending until clarification and explicit
summary confirmation are complete. Agent-created runs assign preparation
coordination without starting execution. The coordinator may invite existing agents across hosts
and engines. Any active participant may invite another suitable agent.

Invitations bind the target's canonical address and session generation.
Accepting creates membership, not a task claim or a successful work result.
The second accepted participant creates exactly one managed communication
group; later members join it automatically. Normal opt-in groups retain their
existing rules. The run group is linked to the report and remains readable
after completion.

One valid claim owns each task. It belongs to the native process that took it
and lasts until that process reports a result or releases it; no timer ends it,
and `renew` only confirms it. Claim generation, session binding and task
revision fence stale writes. Different tasks have
independent revisions, so parallel progress does not overwrite another result.
Every mutation carries a stable `client_request_id`; retry an uncertain HTTP
response with the same request and body, not a new task execution.

Agent `run_note`, `task_claim` and `task_update` acknowledgements default to
`compact:true`: run/task revisions, status, coordinator and claim fences, action
outcomes, event sequence and `report_url`. Preparation includes only phase,
revision, summary revision and confirmed summary revision. They do not repeat
the prepared instructions, input answers or run results. `workflow_run_get`
continues to return the full preparation summary; control and admin responses
remain complete. Identical mutation retries preserve the original claim token
and outcome while returning the same compact acknowledgement.

Pause or cancellation prevents new work but does not kill a remote process.
Releasing a claim without a result makes its task uncertain, and so does removing
a member or recovering coordination for an agent whose earlier process is gone.
Reconcile the old process and its target before marking success or authorizing a
retry. Recovery does not
automatically start a fresh native transcript.

## Completion and improvement

Runs progress through `pending`, `running`, `paused`/`blocked`, `evaluating`,
and `completed`. Their outcome is separate: `succeeded`, `partial`, `failed`,
`canceled`, or `unknown`. Transport success and online presence are not work
outcomes.

Finishing work requires a result and assessment of every goal criterion.
Evaluation is mandatory before a run becomes completed, including failed and
canceled runs, with one exception (operator decision D-21): a run canceled before
it ever started (`prepare-cancel`, or `request_cancel` on a pending run) completes at
once with outcome `canceled` and a final `no_change` evaluation whose reason is
"Canceled before execution". Nothing ran, so there is no evidence to assess and no
agent is asked for an evaluation; its tasks are skipped, pending invitations
revoked and the group closed as at any finalization. The coordinator records either a justified decision to leave the
workflow unchanged or an improved document with a reason. Improvements publish
automatically using version compare-and-swap. A conflicting head leaves the
evaluation open for reconciliation; it never silently overwrites another change.
Goal criteria cannot be weakened by improvement.

Finalization stores the evaluation and report, publishes any new version, closes
pending invitations and makes the group read-only atomically.

A run whose coordinator is gone (operator decision D-20) cannot continue or be
evaluated by anyone. The run reads say so (`coordinator_connected: false` at once,
`attention: "coordinator_not_connected"` once it has been away for the 5-minute
reconnect grace or its session ended), the runs list puts such runs first, and
the run page opens with "Coordinator not connected" and an "Assign coordinator"
action that leads to operator recovery. A crash before
finalization remains visible as unfinished evaluation. The old run always
retains its original pinned instruction.

The final agent answer includes the report link. If the original request arrived
as accepted fleet work, its `agent_task_result` remains separately required.
Workflow results do not acknowledge unrelated bus deliveries.

## Console and authorization

The console page **Workflows** (`/admin/workflows`) lists the workflows with their
last run and leads to the editor and the version history; its **Runs** view
(`/admin/workflows/runs`) lists the runs. **New run** asks the workflow's questions.

The page of a run begins with what it waits for: a lost coordinator (**Assign
coordinator**), a pause or block (**Resume run…**) or a missing agent (**Copy
assignment**). Then follow the result with its acceptance checks, what is still
open, the handover, the tasks, the evaluation and the history. Raw JSON stays
available for exact values. **Copy report** copies a readable handoff with outcome,
open work, acceptance checks, handover, evaluation and the report link.
The live page becomes the final report at the same URL.

`workflows.read` allows authenticated workflow/report reads.
`workflows.manage` controls definitions and the module switch.
`workflows.run` controls prepared runs and recovery. Owner/admin hold all three;
trusted users and fleet operators may run, and viewer/user may read. These
rights are enforced in both strict and compatible authorization modes. Reading
a report does not grant `agent_messaging.reveal_content`.

The `workflows_enabled` module starts disabled. Disabling it prevents new runs,
invitations and free-standing agent definition changes while allowing existing
runs to drain, including evaluation and its associated version. Existing
host, messaging and engine restrictions still apply.

## Delivery and recovery

Ship schema, API, managed instructions, cxx and the built SPA together.
The shared cxx implementation supports Codex, Claude, Grok and Kimi through workflow
protocol version 2 for new runs. Old wrappers must upgrade before new-run participation;
protocol 1 remains available for historical runs.
Check the running host daemon as well as the interactive CLI: legacy installations
can pin `/usr/local/lib/cxx-daemon/cxx` independently of `/usr/local/bin/cxx`.
From cxx 0.9.252 a sync stages the updated copy and the daemon restarts onto it
once its operations have drained (`docs/communicator.md` → *Host daemon updates*);
where that cannot happen (no `sudo -n`, or a stale copy left by an older wrapper),
run `sudo cxx daemon install` from the updated binary. Verify its version and
restarted service before resuming the original native sessions.
An updated CLI alone does not prove the daemon's broker supports workflow routes.

After a session binding changes, `agent_workflow_run_current` separates current
work from `stale_memberships` and `stale_claims` belonging to that same address.
These entries explain recovery without transferring ownership or exposing claim
tokens. Settle outstanding earlier claims, then use the report's “Assign recovery
coordinator” control to bind the existing agent explicitly. Check current
membership and coordinator generation again before continuing.

Before enabling the feature, verify migrations, API health, served UI and the
published wrapper. Exercise a harmless shared run with two hosts, task evidence,
an invitation/group, evaluation and a report. Keep unknown external results
visible instead of retrying them.

Before returning to an earlier release, stop new runs and pause or drain active
work. Deploy the compatible Git revision through the standard deployment script.
Preserve the additive workflow tables, reports and current operator data.
