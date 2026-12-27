---
title: Workflows
section: Fleet operations
order: 380
summary: Reusable instructions, autonomous agent collaboration, durable results and automatic improvement.
tags: [workflows, runs, agents, reports, collaboration]
sources: api/src/services/workflows.ts, api/src/services/workflows/contract.ts, api/src/services/workflow-run-group.ts, frontend/src/lib/api/workflows.ts, frontend/src/routes/(coordination)/workflows/+page.svelte, frontend/src/routes/(coordination)/workflows/runs/[id]/+page.svelte
---

A **workflow** describes one goal and the tasks that lead to it. A **run** is one
actual execution: who did the work, what happened, the evidence and the result.
Changing a workflow never changes the history of its earlier runs.

Both are under **Automation → Workflows**, on the tabs **Workflows** and **Runs**.
The settings icon in the title row holds the switch for the module; while it is off,
the page says so and offers **Turn workflows on**.

## Create a workflow

**New workflow** asks for a title, the goal, **Reached when** (what must be true at the
end) and one task with its instructions. Everything else is optional:

- **Asked before a run**: questions somebody answers before each run, for example CPUs,
  RAM or a location. An answer is text, a number, yes or no, or one of your choices,
  and it can have a usual value.
- **Knowledge**: notes, or addresses of documents the agents should read.
- **More options** of a task: when it is done, which tasks come first, which knowledge
  it needs and where it runs. Without a "Done when", the task is done when everything
  its instructions ask for is done.

**Publish** makes it available. You may also ask an agent to find or write a workflow
and start its run.

## Prepare a run

**New run** opens the workflow's questions. **Prepare run** saves them, even if some
answers are still missing. It starts no agent. The page of the run exists from then on,
and its link stays the same.

A run then goes through four steps:

1. **Answer the questions.** You or an agent can add questions and answers for this run
   only. **Review the summary** is refused until every required answer is there.
2. **Confirm the summary.** It shows the goal, the answers, what else was agreed and the
   planned tasks. Confirm it here, or tell the agent so in the conversation.
3. **Ready to start.** Nothing runs before the summary is confirmed.
4. **Report.**

You can still change an answer after that: open **Questions answered**. Saving withdraws
the summary, and you confirm it again. Once the run has started, its answers are fixed.

A confirmed run without an agent says **Needs an agent**. **Copy assignment** gives you
the text to hand to one; nothing starts by itself. New runs need cxx 0.9.114 or newer.
Older agents can still finish older runs.

## Find a run

The tab **Runs** lists what needs you first, then what is in progress, then what is
finished. Its number counts the runs that need you. The search filters as you type;
**Filter** holds state, outcome, evaluation, workflow and participant. The address keeps
both, so Back returns to the same list.

A run needs you when it cannot go on alone:

- **Questions open** or **Summary to confirm**: see above.
- **Needs an agent**: nobody coordinates it yet.
- **Blocked**: something named is missing. The page says who recorded it, when and why.
- **Coordinator not connected**: see below.

## When a run stops

What you can do with a run is in the menu **More run actions** beside its title. Each
action asks for a reason, which the history keeps.

- **Pause new work**: nobody takes another task. Work already running goes on.
- **Record blocker**: the same, for a run that waits for something.
- **Resume run**: agents can take its tasks again. It also stands beside the reason of a
  paused or blocked run.
- **Cancel run**: nobody takes another task. It does not kill a process on a host; the
  agent has to finish the attempt or report that its outcome is unclear.

A task with **Outcome unclear** was interrupted, and nobody can say what the attempt did.
Somebody has to check it before another attempt can start.

**Coordinator not connected** means that the agent in charge has been gone for five
minutes, or that its session ended. Nobody can continue or evaluate the run until it is
back or another agent takes over. The same process coming back clears the notice; a
restarted agent is a new process and has to be assigned. **Assign coordinator** gives the
run to an existing agent. It starts no process, so copy the assignment for that agent
afterwards. A shorter break only shows as "Not connected" beside the coordinator.

## How agents work together

An agent can invite a colleague on another host. The colleague accepts or declines; you
do not have to pass anything on. With two agents, the run gets its own group, and the
icon beside the title opens it. Who leaves the run can no longer write there, and the
group of a finished run stays readable.

An agent takes a task before it works on it, so no two agents do the same one.
Independent tasks can run at the same time.

## Read the result

The page of a finished run starts with the result and the checks that decide whether the
goal was reached; the ones not met come first and are open. Below follow what is still
open, what the agents hand over, the tasks and the evaluation. A task opens to its
instructions, attempts, outputs and evidence. **Raw JSON** shows the recorded values as
they are, and **Copy report** in the menu copies outcome, open work and link as text.

The status line tells you how it ended: succeeded, partly succeeded, failed, canceled or
outcome unknown. **Awaiting evaluation** means that the work is over and the coordinator
still has to review it. That is the agent's job, not yours.

The evaluation says why the workflow stays as it is, or publishes a better version on its
own. The goal and its criteria never change that way, and earlier runs keep the version
they used. A run canceled before it started is finished at once: nothing ran, so nothing
is evaluated.

## Versions

**All versions** on the page of a workflow lists what each version changed and why.
**Restore…** publishes an older text as a new version. The goal of a workflow is fixed;
**Copy as new workflow** in its menu is the start for another one. **Archive…** stops new
runs and keeps the history.

## Who may do what

Every role reads workflows and runs. Trusted users and fleet operators also prepare and
steer runs. Owner and admin also write workflows and hold the switch. Reading the group
of a run needs the permission to read messages.

Switching workflows off stops new runs and invitations; runs under way can finish and be
evaluated. Keep passwords and keys in **Secrets**, never in answers, results or messages.
