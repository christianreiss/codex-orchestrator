# Fleet task supervisor

The supervisor is an external control-plane service for missing handoffs and failed
native sessions. It is disabled by default. Its switch is **Settings → Agents →
Agent supervisor** (`/admin/settings#agent-supervisor`). The incidents of an agent and
the control to pause its supervision are in its details on **Agents → Graph**.
Enabling it covers all managed Codex, Claude, Grok and Kimi agents; it does not
authorize additional work.

## What it observes

Accepted work messages establish persistent sender/worker dependencies. Claimed
workflow tasks establish worker/coordinator dependencies. One coordinator can have
several outstanding dependencies. An agent can explicitly report its current task
with `agent_work_state`; empty arguments read its state. Required write fields:
`state` (`working`, `waiting_agent`, `waiting_user`, `completed`, `canceled`) and
`task_key` or `message_id`. Optional fields: `reason`, `waiting_for` (canonical
`agent:UUID`), `coordinator`, and optimistic `version`: the version last read, not
the next one. A report whose `version` no longer matches returns
`409 agent_work_state_version_conflict` with `current_version` (null while no state
is recorded) and the current version in its message. A report without `task_key`
derives it from `message_id` as `message:<id>`; a `waiting_agent` report without
`task_key` continues the current task of the same native session. `waiting_agent`
needs an agent (`waiting_for`) or a work message. `waiting_user`, the wait for the
operator, needs neither: `task_key` is enough, with the open point in `reason`.
It records the wait and asks nobody: the agent's details show it, Needs you does not.
Put the question itself with `agent_portal_ask` or `question_ask`.
Only participants can reference a work message. Task keys
identify actual tasks; keep them stable during recovery and use a new key for new work.
Reporting a live state for the currently completed task key returns
`409 agent_work_state_task_completed` and leaves the completed state intact.
A work state is keyed to the session's native session; while the session has no
native session id yet, a report returns `409 agent_work_state_native_session_unknown`
and stores nothing.

Native children sharing a fleet binding leave task-state reports to their parent.
They also never run a closing cleanup, even one that host or repository instructions
prescribe: the shared work root, lists, worktrees and branches stay; a child only adds
sub-paths and list lines and reports what it created, and the parent removes it.
Reporting state is idempotent for an unchanged body, except as the answer to a
reminder (below). It is not a work-result receipt.
Use the existing explicit result tools and original work IDs for completion. Avoid
secrets in task names and wait reasons. Membership, heartbeats and a shared checkout
never establish task dependencies or progress.

Observed progress is the newest of the work state's own report and its watchdog's
progress, which the server keeps in RAM only (2026-12-03): it is read at each scan and
never copied into `agent_work_states.last_progress_at`. After an API restart a live
watchdog counts as progressed at boot, so no reminder comes early.

After ten minutes without observed progress, the supervisor asks once for status
or a handoff. Three things can make an agent due: its own `working` task shows no
progress, another agent reported `waiting_agent` on it, or it holds accepted work
whose sender still waits. An agent gets at most one such reminder per ten-minute
interval. Everything that is due in the same scan is named in that one
`SUPERVISOR/1` notice; a reason that falls due after the agent was already
reminded in the interval waits for the next interval, and its escalation clock
starts only when it is actually sent. This matters because a delivered reminder
starts a native turn, and a running turn is what makes the agent's own task
observable: without the limit the second reminder followed the first within
seconds.

A handoff is chased only while neither side shows progress: a waiter's reminder
is not due while the awaited agent showed progress in the last ten minutes, by
its own report or by watchdog-observed native activity. This is decided behaviour
(2026-11-28, feedback 19e9f896): a worker that keeps showing progress is not
nudged about a pending handoff. The wait stays
listed in `GET /admin/agent-supervisor`, and the durable result still notifies
the waiter. Any `agent_work_state` report answers the reminders sent to that agent.
One the receiver has not claimed yet is withdrawn (`canceled`,
`supervisor_reminder_answered`) instead of arriving after the answer; an unchanged
body counts as progress when a reminder is outstanding (sent after the agent's
last progress, or still queued), so repeating the current state is a valid answer and does not end in `handoff_unanswered`. Reminders carry
`coalesce_key: "supervisor-reminder"` on the bus.

The result notice for work (`Work <id> has a durable result`) carries
`coalesce_key: "supervisor-result:<id>"`. A waiter that already read and handled
the result calls `agent_processed` with the work's message ID: a still-queued
result notice is completed as `recipient_processed`, and its dependency edge
becomes `notified`, so neither the edge scan nor an explicit `waiting_agent` wait
sends one later (feedback b42fd40d). Workflow task results are unchanged.

An agent that reported `waiting_user` is not chased for a handoff either: neither the
reminder nor its escalation is due, for accepted work and for an explicit
`waiting_agent` wait alike (2026-12-30, feedback 1d23ea6b). Its next report restarts the
ten minutes. For an explicit wait, a dropped connection of that agent changes nothing;
once its session has ended, the waiter's task stops with `receiver_unavailable`, and the
report of a replaced native session no longer holds anything back. Only the awaited
agent itself counts: an agent that waits on another agent which waits for the operator
is still reminded.

There is no state for waiting on native subagents. Their work reaches the
supervisor only as native turn activity or as the parent's own report; a parent
whose subagents run for hours answers a reminder by reporting `working` again,
with a `reason` if it helps the operator. `waiting_agent` needs a fleet agent or a
work message and must not be used for native children.

A stored `succeeded`, `failed` or `blocked` result ends handoff reminders and
unanswered-handoff escalation for an explicit wait on that message.
Ambiguous work, for example after a reboot or a lost lease, can no longer take a
result: `agent_task_result` refuses it for good (2026-12-13, feedback 43d6e48a). A
reminder about such work names the `agent_send` route instead of the original work
ID: the measured outcome goes to the requester in the work's conversation. The first
message, other than progress, from the worker to the requester in that conversation
after the work became ambiguous settles its handoff edge (`notified`) and ends the
reminders for the requester's explicit wait on it. Work left ambiguous only because
its relay process vanished (`relay_instance_lost`) can still take its result from the
relay's next worker and is chased as before. The requester
receives its result notice when its session can receive mail and updates its own
work state.
A wait registered by agent address alone continues until the requester updates
it. Handoff reminders identify the requester and the shared work message, or
say that the wait has no shared work message.
A handoff unanswered for another five minutes creates operator attention. Explicit
wait cycles create attention and notify the named coordinator. User-input waits,
open questions and observed idle sessions do not authorize process termination.

Such attention is an `important` notice ("Task supervision needs attention: …") in
the conversation's timeline; it is not listed in Needs you (2026-12-01). It resolves
by itself, with an `attention_resolved` event "Resolved automatically: …", once the
incident it reports is over (`resolveSettledSupervisorNotices`, every supervisor
scan, also while supervision is switched off). For a handoff, that is when the edge
is no longer `attention`. For a task, the work row must no longer carry that task
with that escalation in a live state: the task finished, the agent reported another
task, or supervision resumed. An ended conversation alone settles nothing, because
the escalation still guards the retained native session.

A task stopped by an outside refusal or outage (`quota_policy_disabled`,
`provider_error`, `auth_rejected`, `receiver_unavailable`) ends when the agent
visibly works again after the stop: its observed activity turns `working` later than
the escalation, through a new turn or one that carried on elsewhere. The supervisor
then observes that work as a new task, which also settles the notice. Before
2026-12-01 such a task stayed escalated indefinitely. A spent recovery budget
(`recovery_deadline`, `recovery_limit`), a pause, an unconfirmed termination and the
handoff or cycle stops never end this way, so renewed activity cannot buy fresh
recovery. An automatic resolution writes no `attention_resolved` event when the
agent has raised a later attention of its own, because that event would withdraw it;
then only the notice is resolved.

An automatically discovered native/turn observation ends at confirmed native idle
when it has no outstanding accepted or uncertain execution, open question or workflow
obligation. This retires observation only; it never fabricates a work-result receipt
or completes an explicitly reported task. A later working native turn can be observed again.

Abandoned-session cleanup is not a crash receipt and never starts recovery. It
retires an unused automatic observer. Existing false incidents from that cleanup
are retired only when the durable abandonment event matches the incident's start,
the native identity is unchanged, and no outstanding execution remains. Only that
incident's matching recovery-deadline notices are resolved; other attention,
explicit watchdogs and uncertain accepted work remain intact.

## Recovery

cxx 0.9.139 advertises `supervisor_protocol_version:1` and captures the native launch
model selection. Automatic restart additionally requires an existing persistent
host, an exact native transcript and local process ownership. Older wrappers and
nonpersistent hosts retain handoff monitoring; their processes are not restarted.
An unknown original model prevents automatic termination/recovery.

`wrappers/cxx/internal/agentportal/capabilities.json` is the one list of protocol
versions a wrapper advertises. A launch and every later bind (`cxx agent listen`,
`agent_listen`, the Claude channel) repeat it, because a bind replaces what the server
stored. `api/test/unit/agent-portal/adapter-capabilities.test.ts` holds the same file
against every version the server reads.

`adapter_capabilities.supervisor_model` is the launch configuration used for
recovery, not a live native model observation. Peer projections label it with
`supervisor_model_scope: "launch_configuration"`, including older wrappers.
An interactive `/model` switch is not tracked by this field; do not use it to
infer the model currently answering a turn.

The existing watchdog and scheduler provide the execution lane. The local watcher
checks the actual owned child and child tools, protects active tools, rereads fresh
policy immediately before TERM, and suspends termination if policy becomes stale.
A suspected hang gets ten minutes plus five minutes' grace. A supervisor TERM has
60 seconds to complete; it does not force KILL afterward. An unconfirmed exit blocks
recovery and creates attention. Native writer locks prevent concurrent transcript
execution; a connection disappearing is not an exit receipt.

Capacity/crash recovery starts no earlier than five minutes, with exponential
backoff, positive jitter and later provider reset hints. The first observed failure
starts a durable two-hour incident deadline. Initial admission plus four retries
is the maximum of five attempts. A deadline stops future recovery, preserving
already accepted work. The continuation resumes the same engine, native transcript,
model and cwd, preserving original work IDs and native subagents. No model fallback,
replacement transcript, task reassignment, host provisioning or communicator restart
is performed.

An explicit task outcome or user STOP ends recovery. Pause recovery on a task
retains its diagnostic state; a new task key is required to start a different task.
Turning off fleet supervision disables supervisor-owned watchdogs immediately.
Re-enabling allows previously switch-disabled work to be observed again. Other
explicitly configured watchdogs and schedules keep their own lifecycle.

## Interfaces and storage

- `GET /admin/agent-supervisor?target=agent:UUID`: configured/effective state, limits,
  work states, outstanding dependencies, attempts and next recovery deadline.
- `POST /admin/agent-supervisor/state` with `{enabled:boolean}`: fleet switch.
- `POST /admin/agent-supervisor/pause` with `{target,version}`: pause one task.
- `POST /host/agent-sessions/:id/agent-messaging/work-state`: authenticated bridge
  route underlying the native MCP tool. No AI tool can change another agent's state.

Admin reads require `agent_messaging.read`; writes require `agent_messaging.manage`.
Bridge access revalidates the current session binding. Existing engine, host and API
switches remain effective. Work states and dependency edges are owner-managed MySQL
rows introduced by migration 0111. Referenced result metadata survives owner restarts.
The worker reacts to state changes and reconciles every 60 seconds while enabled;
quiet supervision needs no model calls. UI updates use the shared event/query path.
Escalations are durable Portal attention notices plus Activity audit entries.

## Local validation and rollout

Run API typecheck/build, supervisor and lifecycle regressions, real-MySQL integration
and migration reapply tests. Run wrapper tests/build/vet and frontend check/build plus
settings and agent-detail browser scenarios. A production rollout is separate: apply
migration 0111 through the migration runner, publish the new wrapper using the normal
rollout path, verify capabilities, then explicitly enable supervision. Rolling back
behavior means disabling supervision; retain the diagnostic tables for inspection.

The local verification record (git history, 2026-10-27) distinguishes
source, build, isolated integration and browser evidence from production rollout.
