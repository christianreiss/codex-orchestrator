---
title: Chatty administration assistant
section: Admin workspace
order: 130
summary: The built-in administration assistant: using the panel, what it can administer, and where its boundary lies.
verified: 2026-11-29
sources: api/src/services/chatty/actions.ts, api/src/services/chatty/presentation.ts, api/src/services/chatty/decisions.ts, frontend/src/lib/components/chatty/Chatty.svelte, api/src/services/chatty/tools.ts, api/src/services/chatty/contracts.ts, api/src/services/chatty/coordinator.ts, api/src/services/chatty/owner-actions.ts, api/src/services/chatty/workflow-tools.ts, api/src/services/chatty/retention-tools.ts, api/src/services/chatty/quota-tools.ts, api/src/services/chatty/supervisor-tools.ts, api/src/services/chatty/handoff-tools.ts, api/src/services/chatty/elements.ts, api/src/services/chatty/surface-inventory.json, api/src/services/chatty/knowledge.ts
---

# Chatty administration assistant

Chatty is the Orchestrator application administrator available to signed-in
Owner and Admin users. Open the speech-bubble assistant to ask about the product,
inspect current state, or request a specific administrative change. Availability
requires usable provider access and a ready runner; a gateway API key alone is
not provider access.

## Using the panel

Open Chatty with the speech-bubble button or press **C** anywhere outside a text
field. On a wide screen (1440 px and more) the panel docks beside the page and the
page stays usable; the widen button makes it 560 px, which docks from 1680 px and
floats over the page below that. On smaller screens it floats over the page, and
on a phone it fills the screen. **Escape** or the minimize button closes it; the
conversation and your unsent draft stay. While a request is still running, the
minimized Chatty button keeps up with it: a dot while she works, a **!** badge when
a change or a question needs you, a slashed ring when no AI is reachable. A request
started in another tab shows there too.

An empty conversation starts with what needs you, the same rows and counts as
the Overview's "Needs you" card; select one to ask about it. "Your Needs-you list is
clear" means every one of those checks answered with nothing to do; it does not
cover everything on the page you are on (an offline host, for example). Below that are questions for the page you are
on. Clear keeps your unsent draft and asks once while a request is still running.

While Chatty works, one line says what she is doing ("Read host web01…");
afterwards the steps fold into "Looked up N things", which you can expand. The
send button turns into **Stop** while a request runs. Each answer names the
engine that answered (", fallback" when the chosen engine was not used); the exact
model is under **Details**, next to **Copy** and **Retry**.

The chip under the field chooses who answers: **Automatic**, or an engine and
model (an engine without access shows why). The "On: <page>" chip sends the page
you are on as context; remove it to ask without it. Type `/` for commands:
`/status`, `/quota`, `/host <name>`, `/explain`, `/why <agent>` send a ready-made
question; `/model`, `/wide`, `/new` (same as `/clear`) and `/help` only change the
panel and never reach the AI. Type `@` to point at a host, account, project,
workflow or skill: pick it from the list (arrows and Enter, or Tab) and it becomes
a chip you can remove. Chatty reads what you mention with your permissions; anything
you may not read is left out, and she says how many. Enter sends, Shift+Enter adds
a line. The command palette's "Ask Chatty: …" opens the panel with your text,
unsent.

## What she can administer

Chatty's typed tools cover hosts, provider accounts, engine settings, skills,
fleet instructions, Claude collections, projects and boards, shared memory,
console users, gateway-key state, and existing schedule/watchdog suspension.
The newer administration tools also cover:

- Workflow definitions: create, revise, archive, restore and revert; inspect run
  status, events, reports and task details.
- Quotas: fleet and account policy, admission limits, and advice.
- Retention: inspect policy, preview eligible history, save policy and request
  a guarded cleanup pass.
- Supervisor: inspect diagnostics, configure the fleet switch and pause an
  existing task's supervision.
- External clients: list bots and bridges with their trust level, enabled state,
  agent address and last poll (read-only; changes and key replacement stay on
  the External clients page).

Every change Chatty wants to make appears as a change card in the conversation:
what changes on which object ("Remove Codex from web01.example.org"), each field
before → after, and what happens next. The raw request is under **Technical
details**. Dangerous changes (removing an engine from a host, deleting or
removing anything, retiring an account, changing a host's secure flag, turning
on insecure TLS, suspending an engine fleet-wide, disabling a user) need you to
type the name shown; the server checks it too. **Not now** leaves it unchanged
and lets you tell Chatty what to do instead; she continues from your note.
When the card is scrolled out of view, "Needs your OK" brings it back.

The card is tied to the target state. If the target changes or your access is
revoked, the old approval cannot execute. The card then says "Not carried out"
with the reason; "Outcome unknown" must be inspected before retrying. Clearing
the chat does not undo completed changes.

A successful action receipt proves the recorded product operation. It does not
prove that a host has synchronized. A retention-run receipt confirms the cleanup
request was admitted; ask for its run status before treating deletion as complete.

## Links and suggestions in answers

An answer can end with buttons. "Do I have a host example.com?" can be answered
with "Yes" plus an **Open host example.com** button; other buttons open a project,
skill, workflow, run, the Accounts page, a console page or a help article. Chips
with a speech-bubble icon are suggested follow-up questions: selecting one sends
exactly that text as your next message. Only the newest answer offers them. An
answer can also show a card for a host, an account or a workflow run with its
current state (status, engines, quota meters, when it last reported) and a link
to its page.

Chatty names the target, and the server checks that it exists and that your role
may read it before it builds the button and its label. She cannot produce external
links. When a reference cannot be verified, the button is left out and the answer
notes it. On a phone the panel minimizes after you follow a link; reopen it to
continue the same conversation. Besides links, an answer can offer up to three
action buttons (for example "Enable Claude on example.com"). Filter buttons only
navigate. Any change expands the same kind of change card in place, naming the
target and the effect; dangerous ones require typing the host name. Confirming calls the same function as the
page button, with your permissions; Chatty does not run it. If the check before the
card does not answer, the card says so and offers **Check again**. An open card and
what you typed on it stay when you minimize the panel. Proposals expire after
15 minutes or on a new login or Clear.

## Application administration boundary

Chatty does not run shell commands, launch agents or workflow runs, dispatch host
work, create/reactivate schedules, or activate individual task recovery. Fleet
configuration changes use existing Orchestrator services and their policy checks.
Credentials, identity verification and uploads remain in their existing interfaces;
Chatty can hand you a link without claiming she performed the operation.

Her documentation knowledge is bundled with the API build. Editing a guide does
not refresh an already running API; the rebuilt image must be rolled out. Live
product state comes from tools, rather than documentation excerpts.

## Source references

- api/src/services/chatty/tools.ts — typed tool registry and capabilities.
- api/src/services/chatty/elements.ts — answer link/suggestion resolution and allowlist.
- api/src/services/chatty/owner-actions.ts — confirmed target checks and receipts.
- api/src/services/chatty/surface-inventory.json — callable, interactive and excluded routes.
- api/src/services/chatty/knowledge.ts — maintained source corpus.
- api/src/services/chatty/contracts.ts — application administration boundary.
