---
title: Agent rules
section: Knowledge
order: 420
summary: The AGENTS.md / CLAUDE.md every agent starts from: how far agents may go, what goes in, how they answer, and which version the hosts get.
tags: [agents.md, claude.md, policy, instructions]
sources: api/src/routes/admin/config/index.ts, api/src/routes/admin/settings/index.ts, api/src/services/agents.ts, api/src/services/agents-generation-mode.ts, api/src/services/agent-policy-profiles.ts, api/src/services/agent-security-levels.ts, api/src/services/agent-response-style.ts, api/src/services/agent-address-form.ts, api/src/services/model-tiers.ts, api/src/services/host-agents.ts, api/src/services/managed-agents-features.ts, api/src/security/route-capabilities.ts, frontend/src/routes/(library)/library/agent-rules/+page.svelte, frontend/src/lib/components/library/agent-rules/rules-doc.svelte.ts, frontend/src/lib/api/agents.ts, frontend/src/lib/api/agentPolicyProfiles.ts, frontend/src/lib/components/library/agent-rules/RulesControls.svelte, frontend/src/lib/components/library/agent-rules/RulesBehaviour.svelte, frontend/src/lib/components/library/agent-rules/RulesText.svelte, frontend/src/lib/components/library/agent-rules/HistorySheet.svelte
---

**Agent rules** (`/library/agent-rules`, a tab of the **Library**) is the document every agent starts from. Codex hosts get it as `AGENTS.md`, Claude hosts as `CLAUDE.md`, Grok hosts as `~/.grok/AGENTS.md` and Kimi Code hosts as `AGENTS.md` in their private `KIMI_CODE_HOME`. The wrappers fetch it with `POST /sync/bootstrap`.

The page shows the document as one host gets it. Beside it stands everything that shapes it; on a narrow window one line above the text sums that up and opens it. Point at a control and its text lights up. Point at a passage and the control behind it lights up. **Save agent rules** stores whatever you changed; the arrow beside it undoes what is not saved yet. If somebody else saved in the meantime, your draft stays and a line above the text offers **Show their version** and **Keep mine**.

## The document

**As it reaches** names the host and the engine you are looking at; choose others there. The server renders the text again with every change (`POST /admin/agents/render`), before anything is saved. It adds the guidance for Skills, Memory, Projects, BrowserOS, Secrets, Agent Messaging, Git Director and File Transfer, depending on what that host has enabled (`api/src/services/host-agents.ts`, `managed-agents-features.ts`). In the list of hosts, **Only what is stored here** shows the document without these additions.

The info icon opens **About this document**: the stored version, which version hosts get, size and checksum, what was added for this host, and what was left out and why.

## How agents behave

- **Freedom to act** is how far agents may go without asking: **Contained**, **Standard**, **Trusted** or **Unrestricted**. **Set each area** opens nine areas with a slider each, from 0 (most limited) to 4 (free), and the chosen step in words: *Working without asking* (`autonomy`), *Git and other people's work* (`git_history`), *Remote hosts* (`remote_hosts`), *Deploy and release* (`deploy_release`), *Destructive and irreversible* (`destructive_data`), *Secret values in output* (`secrets_exposure`), *Weakening security controls* (`security_controls`), *Dependencies and network* (`dependencies`) and *Skipping verification* (`verification_waiver`). They are sorted by who sees to them: enforced by the engines, partly enforced, or only asked for in the text. Giving agents more freedom asks once more when you save. A running session keeps what it started with; a change applies from a host's next one.
- **Length of answers**: **Full**, **Trimmed**, **Concise**, **Brief** or **Minimal** (`GET`/`POST /admin/response-verbosity`). It adds a paragraph to the document and, on Claude hosts, applies a delivered [reply style](claude-artifacts).
- **Form of address**: how agents address people in languages that make a difference (German *du*/*Sie*, French *tu*/*vous*); **Informal (du)** is the default (`GET`/`POST /admin/address-form`). It is always spelled out in `## Address Form`, because models drift towards the formal form. What a person asks for in a conversation still wins.

These three apply to every host, also when you write the document by hand. Claude Code does not start as root without its permission checks, so hosts where agents run as root get less freedom; the page names them.

The levels are stored as a profile in `agent_policy_profiles` (`/admin/agent-policy-profiles*`); this page edits the fleet's default one. Over the API a host can be given a profile of its own (`POST /admin/agent-policy-profiles/assign`), and `GET /admin/agent-policy-profiles/enforcement` says what each level really changes.

## What goes in

**Custom instructions** holds your own rules for every agent, in Markdown; the icon beside it opens a larger field.

Under **What goes in** one line names what is always part of the document. The switches below it add or remove the rest; a part that is out says what it would add. The name of a part leads to its text.

Rules for one host only stand on that host's page as **Extra instructions**; see [Hosts](hosts). The text here includes them.

## Written by hand, or switched off

**Document generation mode**, the last row, says how the document is made (`GET`/`POST /admin/agents-generation-mode`). It applies to the whole fleet at once and saves no version. With unsaved changes on the page it asks first.

| Mode | What hosts get |
|---|---|
| **Generated** (`managed`) | The parts you chose and your own instructions. |
| **Manual** (`manual`) | The text you write yourself, starting from the one hosts get today. **Preview** shows how it reads. |
| **Off** (`off`) | Only what is always part of it, your own instructions and what the server adds per host. |

Your choice of parts is kept and comes back when you switch back.

## Versions

Every save is kept as a version (`POST /admin/agents/store`). **History & publishing**, the clock in the title row, lists them and says which one hosts get. A version opens to be read (`GET /admin/agents/versions/{id}`) and then offers:

- **Make current** (`POST /admin/agents/revert`) stores it again as the newest version. If hosts were locked to another one, they get the latest again; the dialog says so.
- **Lock hosts to #N** (`POST /admin/agents/serve`) keeps them on this version, whatever you save later.

While hosts are locked, a line above the text says so and offers **Serve latest**. The page keeps showing the newest version, and the info icon names both. If you save in the meantime, the line says which version was stored and which one hosts still get.

**Versions to keep** (`POST /admin/agents/retention`) deletes the oldest ones beyond that number for good, and says how many before it does; 0 keeps every version. What hosts are locked to always stays. `AgentsService` (`api/src/services/agents.ts`) holds serve mode, latest version and the checksum hosts compare against together. The API can also delete a single version (`DELETE /admin/agents/versions/{id}`) and pin one host to a version (`POST /admin/hosts/{id}/agents-version`). The console offers neither, but the page of a pinned host says so and lets you clear the pin.

## Related settings

These stand under **Settings → Agents** and add their own sections to the same document:

- **Guidance on keys pasted in chat** (`GET`/`POST /admin/api-keys-in-chat`); see [Settings](settings).
- **Model choice for delegated work** is off by default. It asks agents to pick a stronger or lighter model for each subagent task they may delegate. Quality and the parent's own check come first.
- **Model check against the task** (`GET`/`POST /admin/model-tier-check`) is on by default. It adds the tier table and asks each new session to open its first reply with one line naming its launch name, vendor, model family and tier; resumed sessions and delivered work skip that line. With both settings on, a fitting model may take over work the current one is too weak for, where the runtime and the person allow delegation.
- **Model tiers** says which tier each model counts as: drag a model to another tier, or use its menu, and save. See `docs/model-tiers.md`.

## Who may do what

Everybody may read the document, its versions and the levels (`content.read`). Changing anything on this page needs `content.manage` (owner, admin); others see the same page with its controls locked and a line that says why. On the server, the generation mode, the length of answers and the form of address are settings (`settings.manage`), so over the API a fleet operator may change them too.

## Source references

- api/src/routes/admin/config/index.ts (`/admin/agents*` and `/admin/agent-policy-profiles*` routes)
- api/src/routes/admin/settings/index.ts (`/admin/agents-generation-mode`, `/admin/response-verbosity`, `/admin/address-form`, `/admin/api-keys-in-chat`, `/admin/model-tier-check`, `/admin/subagent-model-selection`)
- api/src/services/agents.ts (versions, serve mode, retention, canonical hash)
- api/src/services/agents-generation-mode.ts (`managed` / `manual` / `off`)
- api/src/services/agent-policy-profiles.ts, api/src/services/agent-security-levels.ts (profiles, the nine axes, five bands, presets, enforcement)
- api/src/services/agent-response-style.ts (verbosity levels 0–4 and their labels)
- api/src/services/agent-address-form.ts (informal/formal, the `## Address Form` section)
- api/src/services/model-tiers.ts (Model Class Check section and session greeting)
- api/src/services/host-agents.ts, api/src/services/managed-agents-features.ts (per-host render: which module sections are appended)
- api/src/security/route-capabilities.ts (`content.*` vs `settings.*` on this page)
- frontend/src/routes/(library)/library/agent-rules/+page.svelte, frontend/src/lib/components/library/agent-rules/rules-doc.svelte.ts (the page, its draft and the one Save)
- frontend/src/lib/components/library/agent-rules/RulesText.svelte (the document as a host gets it)
- frontend/src/lib/components/library/agent-rules/RulesControls.svelte, frontend/src/lib/components/library/agent-rules/RulesBehaviour.svelte (the controls beside it)
- frontend/src/lib/components/library/agent-rules/HistorySheet.svelte (versions, locking, how many are kept)
- frontend/src/lib/api/agents.ts, frontend/src/lib/api/agentPolicyProfiles.ts (queries and mutations)

## Kimi Code

Kimi Code reads the fleet `AGENTS.md` from its private `KIMI_CODE_HOME`, and the document can be viewed for it like for any other engine. Reply styles stay Claude-only. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
