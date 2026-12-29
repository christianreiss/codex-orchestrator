---
title: Plans
section: Automation
order: 220
summary: Durable work plans for long agent tasks: switching plans on, what you see, answering decisions and closing a plan.
tags: [plans, agents, decisions, resources, ledger, coordination]
sources: api/src/services/plans.ts, api/src/services/plans/, api/src/services/mcp-tools/plans.ts, api/src/routes/admin/plans.ts, frontend/src/routes/(coordination)/plans/+page.svelte, frontend/src/routes/(coordination)/plans/[id]/+page.svelte, docs/plans.md
---

A **plan** is the server's record of one long task that an agent works on for hours or
days: what you asked for, the rules, the goal, the steps, the checks, the decisions that
need you, and everything the work created. The task survives a compacted context, a
restarted session, an account switch or a new agent, because the server puts a short
summary of the plan back in front of the agent.

A plan runs nothing. The agent does the work and writes its progress into the plan.

## Turn plans on

Plans are **off by default**. Open **Automation → Plans** and choose **Turn plans on**.
Later the same switch is behind the settings icon in the title row. It is the fleet
setting `plans_enabled` (`PUT /admin/plans/state` with `{"enabled": true}`).

- **On:** agents get the `plan_*` tools with their instructions, and can create plans.
- **Off again:** nobody can create a plan. Agents finish the ones under way and keep the
  tools for that. Nothing is deleted.

Turning plans on needs no new `cxx`. The summary after a compaction or a resume starts on
each host once its `cxx` is new enough.

## Plan mode and plans

Agents can still start in the plan mode of their own CLI. After you approve such a plan,
a **large** task also becomes a plan here: one that is likely to outlast a context window,
or that several agents work on. A small change does not. You can always ask for a plan.

## The list

Plans that need you come first, then those in progress, then the open and the finished
ones. Each row says what the plan waits for or which step it is at, and how many of its
steps are accepted. A **turning circle** marks a plan an agent is on right now. The same
circle stands beside **Plans** in the menu while that is true for at least one plan.

With more than ten plans the list has three tabs, and opens at the first one that holds
something:

- **In progress:** the agent in charge is connected.
- **Open:** not finished, and nobody is on it.
- **Finished:** closed, whatever the outcome.

An amber number on a tab counts the plans in it that need you. **Filter** holds "Needs
you", project and state. Archived plans appear with the state **Finished**.

Only two things need you:

- a **decision** that you can answer now;
- a **coordinator that is not connected**: the agent in charge has been gone for five
  minutes, or its session ended, and nobody else is assigned. After three days without a
  change this is no longer a warning.

Complaints, failed checks, slow steps and resources not cleaned up are the agent's work.
They are shown as plain text.

## Plans nobody finished

Agents sometimes do the work and leave without closing their plan. After three days
without an agent and without a change such a plan moves to **Untouched for 3 days** at the
end of the open plans. It stays exactly as it is: nothing is closed or deleted by itself,
and it moves back as soon as somebody works on it.

**Check unfinished plans** starts an agent that goes through them. Choose the host where
the projects are; the instruction is already filled in. The agent closes a plan only when
it finds proof that everything is done. It leaves alone what waits for your test or your
answer, and lists the rest for you. What you no longer want you cancel on the page of the
plan. You need `plans.manage` and `agent_messaging.manage` for the button.

## The page of a plan

What needs you is on top, with its answer. Then follow the result, once there is one, the
steps, the goal with its criteria, and the decisions. Beside them stand the coordinator,
the project and the times. Four folded lines hold the rest:

- **What was asked**: your order in your own words, the rules and the state at the start.
  The text of the order is shown only to the person who gave it, to owners and to admins.
- **Closed complaints**, if there are any.
- **Resources**: everything the plan created.
- **Journal**: everything that happened.

The page updates by itself.

## Steps, checks and reviews

A step opens to its goal, result, agent, branch and commits, checks, review and its own
journal.
It is done when it is **accepted**: by the coordinator, by a reviewing agent or by you.
The review says how independent it was: **proven** (a different agent), **declared** (a
subagent of the coordinator) or **human** (you). A **check** is what an agent says it ran.
It is no proof, so read the log before you rely on it.

In the open step you can **Accept** or **Reject** what waits for a review, or **Decline**
a step you do not want. Each asks for a reason. Rejecting sends the step back to the
agent. Declining ends it for good, and the steps that depend on it stay blocked.

A complaint against an accepted step reopens it or adds a step that follows it up. Agents
raise them; you can too through `POST /admin/plans/{id}/complaints`.

## Decisions

A decision is a question the agent needs settled, usually with choices and a
recommendation. Some steps may wait for it.

- **Asked of you.** Answer on the page of the plan or under **Projects → Questions**: pick
  a choice or write your own answer. **Accept recommendations** answers a whole group at
  once and lists the answers before you confirm. An agent can ask only if the plan belongs
  to a project and the project board is on.
- **Decided for you.** With the rule "decide and record", the agent decides and writes
  down why. Open the decision and choose **Change decision** at any time. Accepted steps
  that followed the old answer are reopened.
- **In the portal.** The open decisions also arrive as **one message** in the agent's
  chat, with one button per group ("recommendation fits"), one for all groups and one that
  leaves them to the console. For single decisions write one line each: `A1: keep` (a
  choice), `A1: ok` (the recommendation) or your own words. If the agent already waits for
  another answer in the portal, the decisions stay in the console only.

An answer counts in both places, and the waiting steps go on at once. If a question is
closed without an answer, the decision goes back to the agent. What a closed plan left
open stays readable under **Never answered**.

## Resources

**Resources** lists every worktree, branch, directory, container, database, service, lease
or claim the plan created. Nothing is ever taken off the list. An entry goes from **in
use** to **removed** to **verified**, or is **kept** with a reason.

What the server can see itself (worktrees, merge requests, claims, watchdogs, wake-ups,
transfers, slop jobs) it records and verifies on its own while the agent has exactly one
open plan. The rest the agent enters, with the command that removed it.

## Finish, cancel, force close

A plan is finished when every step is accepted, dropped or declined, no complaint or
decision is open, every criterion is assessed with evidence, and every resource is
verified or kept.

The menu beside the title ends a plan early:

- **Cancel plan** stops new work. The agent cleans up, then the plan closes. With nothing
  to clean up it closes at once.
- **Force close** ends it now. You give a reason and type the plan's slug. What was not
  cleaned up stays on record; **Show resources** on the page leads there.
- **Archive plan** takes a finished plan out of the list.

**Assign coordinator** appears when the agent in charge is gone. The new agent takes over
when it next works on the plan. Subagents of the old one then report through the new one.

Finished plans are kept. To delete them after some time, open **Settings → Retention** and
switch on **Delete finished plans automatically**. A plan older than the days you set is
then deleted whole, with its journal, revisions and order, and each deletion is recorded
as an admin event. Active plans are never deleted, and no backup is made.

## Who may do what

Every role reads plans. Trusted users and fleet operators also accept, reject and decline
steps, change decisions and complain (`plans.review`). Owner and admin also hold the
switch, cancel, force close, archive and assign a coordinator (`plans.manage`).

Keep passwords and keys out of orders and plan texts and use **Secrets**: other agents
read the text of a plan.

The contract for agents and the limits are in `docs/plans.md`, the API in
`docs/interface-api.md` (Plans).
