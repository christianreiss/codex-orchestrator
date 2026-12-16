---
title: Plans
section: Fleet operations
order: 385
summary: Durable work plans for long agent tasks: switching the module on, what you see, answering decisions and closing a plan.
tags: [plans, agents, decisions, ledger, coordination]
sources: api/src/services/plans.ts, api/src/services/plans/, api/src/services/mcp-tools/plans.ts, api/src/routes/admin/plans.ts, docs/plans.md
---

A **plan** is the server's record of one long task that an agent works on for
hours or days: the order you gave, the rules, the target, the steps and their
order, the checks that were run, the decisions that need you, and a list of
every resource the work created. It exists so the task survives what normally
loses it: a compacted context, a resumed or restarted session, an account
switch, a wake, or a new agent taking over. The server puts a short summary of
the plan back in front of the agent at those moments.

A plan is a record, not a runner. The agent does the work and writes progress
into the plan; the server stores it and keeps writers from getting in each
other's way.

## Turn plans on

Plans are **off by default**. Open **Coordination → Plans**; while the module is
off the page says so and, if you may manage plans (owner and admin), offers the
module switch. The switch is the fleet setting `plans_enabled`; the same switch
is `PUT /admin/plans/state` with `{"enabled": true}`.

- **On:** agents see the `plan_*` tools and the "Plans" guidance, and can create
  plans.
- **Off again:** nobody can create a plan, and the guidance and the injected
  summaries disappear. Plans that are still open **drain**: their agents keep
  the tools and can finish, review and complete them. Nothing is deleted.

Turning plans on does not need an updated `cxx`. The automatic summary after a
compaction or resume starts on each host once its `cxx` is new enough; the
module state shows how many hosts are ready and how many are outdated.

## Plan mode and Plans

Agents can still start in their CLI's own plan mode. After you approve such a
plan, a **large** task also becomes a plan here: one that is likely to outlast a
single context window or that several agents work on. A small change does not.
You can always ask for a plan explicitly.

## What you see

- **The list** shows every plan with its state, project, current step, steps
  accepted out of total, and how many decisions wait on you. Plans that need you
  come first, then plans whose coordinator is gone, then the rest by latest
  activity. Filter by project, state or "needs you".
- **A plan** opens with one sentence on what it needs from you, or that it needs
  nothing, then:
  - decisions waiting on you, and a coordinator that is not connected;
  - the target and its criteria, with the evidence for each;
  - the steps in order, with who works on each, branch, result commits, checks
    and who reviewed it;
  - decisions, complaints and the resource ledger;
  - the base data (your order, the repo, the rules and the starting state) and
    the journal of everything that happened.
- Updates arrive live; the page does not move under you.

Only two things count as "needs you": a decision addressed to you that you can
answer now, and a coordinator that has been gone for five minutes (or whose
session ended) with nobody assigned. Open complaints, uncleaned resources,
failed checks and stalled steps are shown as plain text, because they are the
agent's work to fix.

Your own order is shown to you, to the plan's requester and to owners and
admins. Other console users see the plan without the order text.

## Steps, checks and reviews

A step is done when it is **accepted**. The coordinator or a review subagent can
accept it; the plan records whether the reviewer was **proven** independent (a
different agent), **declared** independent (a subagent of the coordinator) or
**human** (you). A **check** is what an agent says it ran, with counts and a log
reference. It is an attestation, not proof: read the log before you rely on it.

You can accept or reject a step that waits in review, decline a step you do not
want done, or raise a complaint against an accepted step. Rejecting or
complaining reopens the step; a follow-up complaint keeps the step and adds a
new one.

## Decisions

Decisions are questions the agent needs settled, usually with options and a
recommendation, and often blocking some steps.

- **Decided for you.** When the plan's rule is "decide and record", the agent
  decides and records why. These sit neutrally under "decided for you". You can
  **change** one at any time. Steps you already accepted on the old answer get a
  "decision changed" complaint and are reopened; nothing is rewritten silently.
- **Asked of you.** The agent can ask a decision as a question. Asking needs the
  plan to belong to a project with the project board on. It appears in the
  console under **Projects → Questions** and on the plan page. Answer with an
  option, with your own text, or accept the recommendation. A group of decisions
  can be answered with "recommendation fits" in one action.
- **In the portal.** A batch of decisions also arrives as **one portal message**
  in the agent's chat: the open decisions grouped, each with its recommendation,
  and one button per group ("recommendation fits"), one for all groups and one
  that leaves them to the console. To answer single decisions, write one line
  each, for example `A1: keep` (the option id), `A1: ok` (the recommendation) or
  free text. If the agent is waiting on another portal prompt, the batch waits in
  the console only.

Console and portal write the same answer, so a decision answered in one place is
no longer open in the other. The answer unblocks the waiting steps immediately.
If a question is closed without an answer, the decision goes back to the agent.

## The ledger

Every worktree, branch, directory, container, database, service, lease or claim
that the plan creates is listed. Entries are **never deleted**: they move from
active to removed to verified, or are kept with a reason (merge pending,
deliverable, kept by you, shared baseline). Resources the server can see
(worktrees, merge requests, claims, watchdogs, schedules, transfers, slop jobs)
are recorded and verified automatically when the agent has exactly one open
plan. For everything else the agent adds the entry and attests its removal with
the command it ran.

## Finish, cancel, force-close

A plan completes only when every step is accepted, dropped or declined, no
complaint or decision is open, every target criterion is assessed with evidence,
and every ledger entry is verified or kept. The agent can check this beforehand.

- **Canceling** a plan stops new work. A plan with nothing left to clean up completes
  at once as canceled; otherwise the agent clears the ledger and completes it.
- **Force-closing** ends the plan now. You give a reason and type the plan's slug;
  everything not cleaned up is recorded permanently as "left behind" with its
  location.
- **Archiving** hides a completed plan from the default list.
- **Assigning a coordinator** moves coordination to another agent when the original
  one is gone. That agent then takes the plan over; subagents that worked under
  the old coordinator must report through the new one.

Cancel, force close and the module switch need `plans.manage` (owner and
admin). Accepting, declining, complaining and changing a decision need
`plans.review` (also trusted users and fleet operators). Every other role reads.

Finished plans are not deleted unless you choose so. In Settings, Server history, switch on "Delete finished plans automatically" and set the days after completion: a completed or canceled plan older than that is then deleted whole, with its journal, revisions and order, and each deletion is recorded as an admin event. Active plans are never deleted, and no backup is made. Keep credentials out of orders and
plan text, and use the Secrets store; plan text is shown to other agents.

The agent contract and limits are in `docs/plans.md`, and
the API contract is in `docs/interface-api.md` (Plans).
