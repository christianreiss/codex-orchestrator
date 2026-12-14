---
title: Agent rules (fleet instructions)
section: Admin workspace
order: 160
summary: The generated AGENTS.md / CLAUDE.md: generation switch, policy modules, versions, security posture profiles, the response-verbosity dial and the form of address.
tags: [agents.md, claude.md, policy, instructions]
sources: api/src/routes/admin/config/index.ts, api/src/routes/admin/settings/index.ts, api/src/services/agents.ts, api/src/services/agents-generation-mode.ts, api/src/services/agent-policy-profiles.ts, api/src/services/agent-security-levels.ts, api/src/services/agent-response-style.ts, api/src/services/agent-address-form.ts, api/src/services/model-tiers.ts, api/src/services/host-agents.ts, api/src/services/managed-agents-features.ts, api/src/security/route-capabilities.ts, frontend/src/routes/(library)/library/agent-rules/+page.svelte, frontend/src/lib/components/library/agent-rules/rules-doc.svelte.ts, frontend/src/lib/api/agents.ts, frontend/src/lib/components/settings/SecurityLevelsPanel.svelte, frontend/src/lib/components/settings/ResponseVerbosityPanel.svelte, frontend/src/lib/components/settings/AddressFormPanel.svelte, frontend/src/lib/components/library/agent-rules/PostureSection.svelte
---

**Agent rules** (fleet instructions; `/library/agent-rules`, in the Library — the old `/instructions` and `/authoring/*` URLs redirect there) is where the shared agents document comes from — served to Codex hosts as `AGENTS.md`, to Claude hosts as `CLAUDE.md`, and to Grok hosts as `~/.grok/AGENTS.md` (see [Grok Build](cgx)) through the wrappers' bootstrap sync (`POST /sync/bootstrap`). The page holds the document builder, its version history, the fleet's security posture, and the response-verbosity dial. The header line under the title shows the version being served, whether hosts are on the latest version or locked to one, the document's size, when it was last updated and the start of its sha256; the buttons are **History & publishing** and **Save agent rules**.

## Generation switch

The **AGENTS.md generation** control sits in the collapsed **Document generation mode** block at the foot of the left column (it opens by itself when the fleet is already off the default; inside it is headed *How the document is produced*) (`GET`/`POST /admin/agents-generation-mode`, `settings.read` / `settings.manage`) has three positions, stored as `managed`, `manual`, and `off`:

| Position | Effect |
|---|---|
| **Generated** (`managed`) | The policy modules and custom instructions are composed into the document. |
| **Manual** (`manual`) | The module picker and custom instructions are replaced by a raw Markdown editor; what you write is what is served. The security posture, verbosity and form-of-address block stays on the page, because those still apply to every host. |
| **Disabled** (`off`) | The optional modules are not served. Hosts still receive the mandatory fleet policy, your custom instructions, and the host capability guidance. |

The switch is fleet-wide, applies the moment it is picked, and saves no version: the stored module selection survives a trip through *Disabled* and comes back untouched.

## The builder

In the **What goes in** block, **Always included** shows the mandatory fleet policy and **Optional modules** are the switches for each policy module; **Custom instructions** holds free-form house rules. The page composes the live preview on the right through `POST /admin/agents/compose` (`content.read`) as you edit; **Save agent rules** in the page header writes a new version with `POST /admin/agents/store` (`content.manage`). Only the canonical base is stored — the Skills, Memory, Projects, BrowserOS, Secrets, Agent Messaging, Git Director, and File Transfer guidance is appended per host at render time, according to which modules that host has enabled (`api/src/services/host-agents.ts`, `managed-agents-features.ts`). The live preview's scope switch (**Effective document** or **Canonical base**) renders that per-host result (`GET`/`POST /admin/agents/render`) for the host and engine chosen in the preview header, whose heading names them ("Effective AGENTS.md for web01 · Claude"), so you can see what an agent actually reads; the header also shows the version, size and checksum and **Managed feature state**, which explains which sections were included and why.

The **History & publishing** button in the page header opens a sheet with the **Version history** (click a version for a read-only preview, `GET /admin/agents/versions/{id}`, then **Make current** to restore it, `POST /admin/agents/revert`; restoring also sets serving back to **Latest**, so a locked fleet is unlocked by it, and the preview says so while serving is locked), **Which version hosts get** (**Serve mode**, `POST /admin/agents/serve`: **Latest** or **Locked at version** with a version id, then **Apply**; the selection follows the server's mode, for example after **Make current** or another operator's change, unless you changed it here and have not applied it), and **Retention** (`POST /admin/agents/retention`, **Versions to keep**; older versions beyond that count are pruned, and 0 keeps every version). While serving is locked, the page header says **Locked at #N · Serve latest**; that button switches hosts to the newest version in one click. A save made while locked is stored as a new version but hosts keep getting the locked one, and the page says so next to the save state until you serve the latest. The `DELETE /admin/agents/versions/{id}` route exists, but the page no longer offers a delete button. `AgentsService` (`api/src/services/agents.ts`) reconciles serve mode, latest version, and the canonical content hash that hosts compare against.

A host can be given extra rules of its own in its **Agent instructions** section, which are appended to that host's document under `## Host-specific instructions (<fqdn>)` (the previews include them); see [Hosts](/admin/manual/hosts). The console no longer pins one host to its own document version: the fleet lock above and the host's own instructions cover that. A pin set earlier still applies and is listed under **Advanced → Per-host exceptions** with **Clear**; the API route `POST /admin/hosts/{id}/agents-version` stays for scripts.

## Security posture

The **How cautious agents are** block holds the **Fleet security posture** panel (saved separately with **Save posture**) and edits an *agent policy profile*: nine axes, each a slider from 0 (most constrained) to 4 (unrestricted) with its own wording for every step. The console labels them **Working without asking** (`autonomy`; from "Confirm every step" to "No check-ins"), **Git and other people's work** (`git_history`), **Remote hosts** (`remote_hosts`), **Deploy and release** (`deploy_release`), **Destructive and irreversible** (`destructive_data`), **Secret values in output** (`secrets_exposure`), **Weakening security controls** (`security_controls`), **Dependencies and network** (`dependencies`) and **Skipping verification** (`verification_waiver`). Presets (**Contained**, **Standard**, **Trusted**, **Unrestricted**) fill all nine sliders; nudging any axis shows how many axes differ from the nearest preset. The block is shown in every generation mode, Manual included, because the posture applies to every host whatever document is served. Each axis carries a badge saying how it is enforced: **enforced** (mechanically, in the rendered document and the served engine settings), **partly enforced**, or **prose only** (the served text changes and nothing else does). Lowering a level applies on a host's next launch; a host holding a session lock keeps its current policy for that session. (The five band names Refuse, Ask, On request, Announce and Proceed in `SECURITY_BANDS` are internal; the console shows the per-axis wording instead.)

Profiles are rows in `agent_policy_profiles` (`GET`/`POST /admin/agent-policy-profiles`, `POST`/`DELETE /admin/agent-policy-profiles/{id}`, all `content.read` / `content.manage`). One profile is the fleet default (`POST /admin/agent-policy-profiles/{id}/default`); `POST /admin/agent-policy-profiles/assign` binds a host to a different profile, or with `profile_id: null` clears it back to the default. `GET /admin/agent-policy-profiles/enforcement` reports what each axis level actually changes.

The **API keys in chat** switch (shown as *Tell agents how to treat keys pasted in chat*, under **Settings → Agents**, `/settings#agents`; `GET`/`POST /admin/api-keys-in-chat`) is a related fleet instruction injected into the same managed documents; see [Engines, Policies, and API Access](/admin/manual/settings).

## Response verbosity

The **response verbosity** slider, in the same *How cautious agents are* block and saved with **Save verbosity** (`GET`/`POST /admin/response-verbosity`, `settings.read` / `settings.manage`) is a fleet-wide level from 0 to 4 — **Full**, **Trimmed**, **Concise**, **Brief**, **Minimal** (`api/src/services/agent-response-style.ts`). It has two halves: a policy paragraph in the managed document, and, for Claude hosts, a named output style from the seeded rows — Claude Code resolves that style by its frontmatter `name`, which is why those rows are seeded rather than free-form (see [Subagents, Commands, and Output Styles](/admin/manual/claude-artifacts); the console calls output styles *reply styles*).

## Form of address

The **Form of address** choice sits in the same *How cautious agents are* block, below the verbosity dial, and is saved with **Save address form** (`GET`/`POST /admin/address-form`, `settings.read` / `settings.manage`). It sets how agents address the user in languages that distinguish it (German *du*/*Sie*, French *tu*/*vous*): **Informal (du)**, the default, or **Formal (Sie)**. Models drift towards the formal form on their own, so the choice is always spelled out: every engine's served `AGENTS.md` / `CLAUDE.md` / Grok `AGENTS.md` carries a short `## Address Form` section in its managed policy, and an explicit request from the user still wins. Hosts pick up a change on their next sync or launch.

**Choose models for delegated work** in Settings → Agents enables independent, default-off guidance for choosing a suitable stronger or lighter model per permitted subagent task. Quality and parent verification come first. If the Model Class Check is also on, a fitting delegated model can handle an otherwise underclassed assignment when runtime and user instructions permit delegation. The setting is guidance and takes effect on the next sync.

The Model Class Check (**Settings → Agents → Agents check their model against the task**, `GET`/`POST /admin/model-tier-check`, on by default) is a separate managed section. Besides the tier table it asks each new session to open its first reply with one line naming its launch name, vendor, model family and tier; resumed sessions and delivered work turns skip that greeting. Which tier each model counts as is set under **Settings → Agents → Model tiers**: drag a model to another tier (or use its menu) and save; the registry default applies until then. See `docs/model-tiers.md`.

## Roles

Reading the document, versions, previews, and profiles is `content.read` (every role). Saving, restoring, deleting, serve mode, retention, and profile changes are `content.manage` (owner/admin); for other roles the page shows the same controls disabled, with a read-only note. The generation switch and the verbosity dial are settings, so `settings.manage` — owner, admin, and fleet operator.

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
- frontend/src/routes/(library)/library/agent-rules/+page.svelte, frontend/src/lib/components/library/agent-rules/rules-doc.svelte.ts (builder, generation switch, serve mode, retention, previews)
- frontend/src/lib/api/agents.ts (queries and mutations)
- frontend/src/lib/components/settings/SecurityLevelsPanel.svelte, frontend/src/lib/components/settings/ResponseVerbosityPanel.svelte (posture sliders, verbosity dial)
- frontend/src/lib/components/settings/AddressFormPanel.svelte, frontend/src/lib/components/library/agent-rules/PostureSection.svelte (address form choice and its save bar)

## Kimi Code

Kimi Code receives the fleet `AGENTS.md` in its private `KIMI_CODE_HOME`. The existing per-engine preview includes Kimi; Claude-native artifacts remain Claude-only. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
