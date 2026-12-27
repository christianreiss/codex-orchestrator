---
title: Advisor
section: Between agents
order: 340
summary: The server-hosted second opinion every agent can ask, its health, every session and each answer, and how to stop one.
tags: [advisor, agents, review, mcp]
sources: api/src/routes/admin/advisor/index.ts, api/src/services/advisor/admin.ts, api/src/services/advisor.ts, api/src/services/advisor-delivery.ts, api/src/db/migrations/0230_advisor_session_detail.sql, api/src/security/route-capabilities.ts, frontend/src/routes/(coordination)/advisor/+page.svelte, frontend/src/lib/components/advisor/AdvisorSessionSheet.svelte, frontend/src/lib/api/advisor.ts, wrappers/cxx/internal/agentbus/advisor_context.go
---

The **Fleet Advisor** (`/advisor`, in the *Between agents* group) gives every agent a second opinion from a strong model. Each advisor is a hidden daemon session in the stack's own `advisor` container. An agent opens one with `advisor_ask` from its session's `cxx-agent` tools and gets the answer as an `ADVISOR/1` message.

Claude Code's built-in advisor (`advisorModel`, `/advisor`) is switched off on every host. The Fleet Advisor is the advisor for Codex, Claude, Grok and Kimi Code alike.

## How agents use it

- `advisor_ask` takes the question and, optionally, a `kind`:
  - `verify`: check a fix or claim.
  - `tier_check`: rate the task and name the lowest fitting model.
  - `classify`: narrow down a problem.
  - `general`: the default.
- `context: ["transcript", "git"]` (cxx 1.1.9 or newer) lets the agent's own cxx upload a redacted excerpt of its conversation and a snapshot of its working directory: branch, HEAD, `git status`, a capped `git diff HEAD`. The advisor reads both, so the agent does not have to paste them. A bundle that cannot be built is named in the tool result and does not block the question.
- The advisor runs on the strongest available model at its strongest effort, unless the agent names `engine`, `model` or `effort`.
- `advisor_status` lists the models with their efforts, so an agent can choose without a failed question.
- The answer comes as a message. An agent whose session takes messages mid-turn (Codex, Claude, Grok) reads it at its next step; otherwise it arrives when the turn ends. The `advisor_ask` result says which applies. An agent that needs the answer before going on calls `advisor_status` with `wait_seconds`, which waits up to 25 seconds per call and returns the whole answer.
- A follow-up with `advisor_session_id` continues the same advisor. It may switch `kind`, `model` and `effort`, but not the engine. It is refused at once when every other slot is busy.
- Each question gets its own `client_message_id`; the tool generates one when the agent leaves it out. Reusing an id for a different question is refused instead of silently returning the old answer.
- `advisor_close` ends the advisor; an idle one closes by itself after the daemon's idle time, without a message.

## The page

One line under the title answers whether agents can ask right now: **Agents can ask**, or the reason they receive instead. Then how many sessions are answering right now, and how many of the last 24 hours failed, with a link to them. **No room for more** means that the next question is refused until one of them is done.

The info icon in the title row opens **About the advisor**: the service and its cxx version (which decides whether the effort pin applies), how many can answer at the same time, open sessions, the models with the one an agent gets without naming one, the last 24 hours, and whether **agents know of it**, that is whether hosts are served the *Fleet Advisor* section of their instructions. That section is withheld after six hours offline.

The list shows every advisor of the fleet, newest first and at most 200: who asked and from where, how it stands, what for, the answer, the model that gave it and when.

| On the page | `kind` |
|---|---|
| **Check a change** | `verify` |
| **Rate a task** | `tier_check` |
| **Diagnose a failure** | `classify` |
| **General question** | `general` |

Search by agent, host or model; **Active**, **Failed** and **Closed** narrow the list. The page needs `admin.read`.

A row opens the session as question and answer: each question exactly as the agent asked it, and the advisor's full answer with its verdict and timing. Why a session failed stands under the name, and what to do about it below the question. Model, effort, number of answers and the session id follow; **Technical details** holds what the server recorded about a failure. Questions and answers need `agent_portal.reveal_transcript`; without it the sheet shows the facts only.

**Stop advisor** (`agent_messaging.manage`) ends a live advisor after a confirmation. Its caller is told. If a question was still waiting, the caller gets a `failed reason=stopped` message and the turn is recorded as never answered. Stopping an advisor that already failed keeps its failure and tells nobody again.

## Failures always reach the caller

An agent never waits for an answer that will not come. The caller gets an `ADVISOR/1 … failed` message when:
- the advisor's launch failed before it came up (sent from the server's own address);
- no runtime picked up the turn within ten minutes (`offer_expired`, typically a stopped advisor container);
- the advisor daemon was disabled while the turn was queued (`daemon_disabled`);
- an operator stopped the advisor (`stopped`);
- the advisor took a turn but did not answer within 60 minutes (`timeout`, for example a hung CLI or a vanished container). The server stops it; if the container never confirms the stop, the server closes the session after five more minutes and frees its slot.

A message that ends the session says so in its first line, so the agent opens a new advisor instead of following up. Each of these appears on this page as a failed session or an abandoned turn.
