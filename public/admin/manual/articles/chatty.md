---
title: Chatty
section: Work
order: 130
summary: The built-in administration assistant: using the panel, what it can administer, and where its boundary lies.
sources: api/src/services/chatty/actions.ts, api/src/services/chatty/presentation.ts, api/src/services/chatty/decisions.ts, frontend/src/lib/components/chatty/Chatty.svelte, api/src/services/chatty/tools.ts, api/src/services/chatty/contracts.ts, api/src/services/chatty/coordinator.ts, api/src/services/chatty/owner-actions.ts, api/src/services/chatty/workflow-tools.ts, api/src/services/chatty/retention-tools.ts, api/src/services/chatty/quota-tools.ts, api/src/services/chatty/supervisor-tools.ts, api/src/services/chatty/handoff-tools.ts, api/src/services/chatty/elements.ts, api/src/services/chatty/surface-inventory.json, api/src/services/chatty/knowledge.ts
---

**Chatty** is the Orchestrator application administrator available to signed-in
Owner and Admin users. Ask it about the product, let it look up the current
state, or have it make one specific administrative change. Availability requires
usable provider access and a ready runner; a gateway API key alone is not
provider access.

## Using the panel

**Ask Chatty** stands above your account in the sidebar and in the phone menu.
The key **C** opens and closes Chatty from anywhere outside a text field, and in
the search (`Ctrl`/`Cmd`+`K`) "Ask Chatty: …" opens it with your text, unsent and
below a draft that is already there.

- On a wide screen (1440 px and more) the panel docks beside the page, and the
  page stays usable. **Widen Chatty** makes it 560 px; that docks from 1680 px and
  floats over the page below it. On smaller screens it floats, and on a phone it
  fills the screen.
- **Escape** inside the panel or **Close Chatty** closes it. The conversation and
  your unsent draft stay.
- While it is closed, its row in the sidebar keeps up with a request: a dot while
  Chatty works, a **!** when a change or a question needs you, *Offline* when no
  AI is reachable. A request started in another tab shows there too.

An empty conversation starts with what needs you, the same rows and counts as
"Needs you" on the Overview, and with a few questions for the page you are on.
Select one to ask it. "Your Needs-you list is clear" means that every one of those
checks answered with nothing to do; it does not cover everything on the page (an
offline host, for example).

While Chatty works, one line says what it is doing ("Read host web01…").
Afterwards the steps fold into "Looked up 2 things", which you can open. The send
button is **Stop** while a request runs. Under each answer stand copy, retry and
the engine that answered ("fallback" when the chosen engine was not used); its
info mark names the exact model.

Below your text stand two choices. **Automatic** lets the first engine that can
answer do so; select it to choose an engine and model yourself (an engine without
access shows why). "On: Hosts" sends the page you are on as context; remove it to
ask without it.

- `/` opens the commands. `/status`, `/quota`, `/host <name>`, `/explain` and
  `/why <agent>` send a ready-made question. `/model`, `/wide`, `/new`, `/clear`
  and `/help` only change the panel and never reach the AI.
- `@` points at a host, account, project, workflow or skill: pick it from the list
  (arrows and Enter, or Tab) and it becomes a chip you can remove. Chatty reads
  what you mention with your permissions; what you may not read is left out, and
  it says how many.
- Enter sends, Shift+Enter adds a line.

**New chat** moves the conversation to your history and keeps your unsent draft.
**Delete conversation…** removes it for good. Both ask once while a request is
still running; changes Chatty made stay made either way.

## The Chatty page

**Open full page** in the panel's menu leads to `/assistant`: your conversations
at the left by day, the open one beside them. Earlier conversations are read-only.
Chatty keeps your last 50 conversations for 90 days, and only you can read them.

## What Chatty can administer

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

Every change appears as one card in the conversation: what changes on which
object ("Remove Codex from web01.example.org"), each value before and after, and
what happens next. One button makes the change; **Not now** leaves everything as it
is and lets you tell Chatty what to do instead. **Details** holds the raw request.
Dangerous changes (removing an engine from a host, deleting or removing anything,
retiring an account, changing whether a host is trusted, turning on insecure TLS,
suspending an engine fleet-wide, disabling a user) need you to type the name shown;
the server checks it too. When the card is scrolled out of view, "Needs your OK"
brings it back.

The card is tied to the target's state. If the target changes or your access is
revoked, the old approval cannot execute. Once decided, the card folds to one line
with the result and the time; **Show the change** opens it again. "Not carried out"
names the reason, and "Outcome unknown" must be inspected before you try again.
Deleting the conversation does not undo a change.

A successful action receipt proves the recorded product operation. It does not
prove that a host has synchronized. A retention-run receipt confirms the cleanup
request was admitted; ask for its run status before treating deletion as complete.

## Links and suggestions in answers

An answer can end with links and suggestions. "Do I have a host example.com?" can
be answered with "Yes" and a link to that host; others lead to a project, skill,
workflow, run, the Accounts page, a console page or a help article. Below the
newest answer stand suggested replies: selecting one sends exactly that text as
your next message, and **Other…** puts the cursor into the field. An answer can
also show a card for a host, an account or a workflow run with its current state
(status, engines, quota, when it last reported).

Chatty names the target, and the server checks that it exists and that your role
may read it before it builds the link and its label. It cannot produce external
links. When a reference cannot be verified, the link is left out and the answer
notes it. On a phone the panel closes after you follow a link; open it again to
continue the same conversation.

An answer can offer up to three actions (for example "Enable Claude on
example.com"). Filters only navigate. A change opens the same kind of card in
place, and confirming it calls the same function as the button on the page, with
your permissions; Chatty does not run it. If the check before the card does not
answer, the card says so and offers **Check again**. An open card and what you
typed on it stay when you close the panel. Proposals expire after 15 minutes, on a
new login and when the conversation ends.

## Application administration boundary

Chatty does not run shell commands, launch agents or workflow runs, dispatch host
work, create/reactivate schedules, or activate individual task recovery. Fleet
configuration changes use existing Orchestrator services and their policy checks.
Credentials, identity verification and uploads remain in their existing interfaces;
Chatty can hand you a link without claiming that it performed the operation.

Its documentation knowledge is bundled with the API build. Editing a guide does
not refresh an already running API; the rebuilt image must be rolled out. Live
product state comes from tools, rather than documentation excerpts.

## Source references

- api/src/services/chatty/tools.ts — typed tool registry and capabilities.
- api/src/services/chatty/elements.ts — answer link/suggestion resolution and allowlist.
- api/src/services/chatty/owner-actions.ts — confirmed target checks and receipts.
- api/src/services/chatty/surface-inventory.json — callable, interactive and excluded routes.
- api/src/services/chatty/knowledge.ts — maintained source corpus.
- api/src/services/chatty/contracts.ts — application administration boundary.
