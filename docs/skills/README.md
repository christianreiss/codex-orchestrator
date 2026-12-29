# Authored skill manifests

Fleet skills live in the `skills` table and are served over `/skills` and MCP
(`skill_list` / `skill_retrieve` / `resource_read`); Codex and MCP-enabled Claude
read their content through MCP. Claude falls back to native
`~/.claude/skills/<slug>/SKILL.md` bundles when orchestrator MCP is unavailable,
and `cgx`/`ckx` sync them to
`~/.grok/skills/<slug>/SKILL.md` on Grok hosts and `~/.kimi-code/skills/<slug>/SKILL.md` on Kimi hosts. **The database is the runtime source of truth** — nothing reads this
directory, and a file here does not ship anything.

Keep a manifest here when it needs review in Git. To publish an approved draft,
store it through the Skills workspace, admin API or MCP Skill tools.

If you change a skill through the authoring UI (`/authoring/skills/<slug>`), the
admin API, or the MCP Skill tools, the copy here goes stale. Treat the DB as
authoritative and re-export, or delete the file rather than let it drift.
Code-managed Skills are the exception: they are synthesized from constants under
`api/src/services/` and cannot be stored through the normal paths.

## Optional external source: Matt Pocock skills

The direct Skills workspace can subscribe the canonical library to
`https://github.com/mattpocock/skills`. This is an **external instruction supply
chain**, not a bundled default: inclusion is off on every fresh deployment and
causes no GitHub request while off. Review upstream before enabling it.

- `GET /admin/skill-sources/mattpocock` is readable by any authenticated admin
  role and returns source/repository/ref, switches, `disabled|ok|error` status,
  immutable revision, upstream plugin version, Skill/file counts, check/sync
  timestamps, and the last error.
- `POST /admin/skill-sources/mattpocock` requires owner/admin and accepts a
  non-empty body containing one or both strict `enabled` / `auto_update`
  booleans. Fresh source state defaults auto-update on, but a preference set
  while disabled is preserved when inclusion is enabled. Turning only
  auto-update off pins the last-known-good SHA.
- `POST /admin/skill-sources/mattpocock/refresh` requires owner/admin and no
  request body. It runs **Check now** for an enabled source even when periodic
  auto-update is off. The background updater checks enabled, auto-updating
  sources every six hours.

Every refresh resolves upstream `main` to one immutable 40-hex commit SHA and
then fetches every input at that SHA. It never mixes moving-branch responses.
The complete candidate validates before one database transaction advances the
served revision; any network, manifest, path, digest, or content error records
`last_checked_at`/`last_error` and leaves the prior last-known-good Skills and
revision untouched.

The importer does not recursively ingest the repository. Its inclusion boundary
is exactly the `skills` array in upstream `.claude-plugin/plugin.json`, with each
entry constrained to a safe `./skills/engineering/<slug>` or
`./skills/productivity/<slug>` directory. At the upstream 1.2.0 manifest that
allowlist is exactly these 22 paths:

```text
./skills/engineering/ask-matt
./skills/engineering/diagnosing-bugs
./skills/engineering/grill-with-docs
./skills/engineering/triage
./skills/engineering/improve-codebase-architecture
./skills/engineering/setup-matt-pocock-skills
./skills/engineering/tdd
./skills/engineering/to-spec
./skills/engineering/to-tickets
./skills/engineering/wayfinder
./skills/engineering/implement
./skills/engineering/prototype
./skills/engineering/research
./skills/engineering/domain-modeling
./skills/engineering/codebase-design
./skills/engineering/code-review
./skills/engineering/resolving-merge-conflicts
./skills/productivity/grill-me
./skills/productivity/grilling
./skills/productivity/handoff
./skills/productivity/teach
./skills/productivity/writing-great-skills
```

Each imported directory becomes an ordinary `skills` row plus its complete
auxiliary tree in `skill_files`; there is no parallel host sync path. The row
uses `source_type = github:mattpocock/skills` and records repository, upstream
path, immutable revision, `source_license = MIT`, and a complete-bundle SHA-256.
The upstream root license is fetched at that same revision and copied into every
bundle as `LICENSE.mattpocock` so redistribution retains the notice: **MIT
License, Copyright (c) 2026 Matt Pocock**. A non-blank source type is an ownership
marker, so the ordinary admin/host Skill store and delete endpoints reject direct
changes; edits must come from a validated source refresh.

Delivery follows the engine's effective transport:

- Codex reads the manifest at `skill://<slug>` and support files at
  `skill://<slug>/<path>`. The MCP catalogue labels upstream
  `disable-model-invocation: true` as `[Explicit user invocation only]`, and a
  read-time note routes relative paths through MCP. Bundled scripts are reference
  text, not permission to execute them.
- MCP-enabled Claude uses the same manifest/support-file MCP reads as Codex.
  This loads instruction content without registering native Skills or activating
  native frontmatter hooks, slash commands, or filesystem script helpers. An
  explicit empty `claude_skills` list retires only previously fleet-owned local
  copies; user-authored directories remain.
- Without usable orchestrator MCP, Claude receives the complete native fallback
  directory in `claude_skills`; cxx validates
  every path/digest, recomputes the canonical complete-bundle digest, stages it,
  and atomically swaps
  `~/.claude/skills/<slug>/`. Its ownership manifest records every fleet-owned
  file and content digest. Missing, modified, symlinked, or unexpected managed
  content withholds the cached bundle digest and is restored by the next
  bootstrap. Non-canonical cross-slug ownership records are quarantined, and
  pruning never removes a user-authored Skill directory.
- Grok receives the same complete set in `grok_skills`; `cgx` verifies and
  installs it exactly like Claude, under `~/.grok/skills/<slug>/`, with its
  ownership manifest in `~/.cgx/state/skills.json`.
- Kimi receives `kimi_skills`; `ckx` installs them under `~/.kimi-code/skills/<slug>/`
  with ownership in `~/.ckx/state/skills.json`, projected into each private runtime.

Turning inclusion off soft-deletes only rows owned by this source. Codex stops
listing them immediately, as does MCP-enabled Claude; native fallback Claude,
Grok and Kimi remove only those fleet-owned directories on their next complete
bootstrap. The cached rows, files, and last-known-good source metadata remain server-side for a safe re-enable. Locally authored Skills and
code-derived managed Skills are untouched.

## Storing one

`POST /admin/skills/store` requires an admin session cookie. Only `slug` and `manifest`
are required; `display_name`, `description`, and `engine` (`null` = all engines) are
optional. The server computes `sha256` itself. Re-storing identical content returns
`unchanged`.

An authenticated host agent can instead use MCP `skill_store` with `slug`,
`manifest`, and optional `display_name` / `description` / `files`. It creates, fully
replaces, or revives a Skill as shared `engine:null` state. `files` maps relative
paths (for example `scripts/bridge.py`) to UTF-8 text and replaces the Skill's whole
support-file set; `{}` removes them and leaving it out keeps them. Agents read them
with `resource_read skill://{slug}/<path>`, native Skill folders receive them beside
`SKILL.md`, and the Skill's `sha256` becomes the bundle digest over all files. An
admin store keeps the support files. MCP `skill_delete`
soft-deletes by slug. Both operations are last-writer-wins and reject every
code-managed or source-owned Skill. The managed `skill-manager` Skill instructs
agents to call `skill_list` before answering or acting on any Skill-management
request, use the fleet inventory instead of Codex's built-in local
`skill-creator`, and retrieve again after a mutation to verify it.

```bash
# 1. Log in (the API binds 127.0.0.1:8488; through Caddy use the public https URL)
curl -sc /tmp/cj -X POST http://127.0.0.1:8488/admin/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"<user>","password":"<password>"}'

# 2. Store, reading the manifest straight from the file
#    (the managed slugs listed below are REJECTED here)
jq -n --arg m "$(cat docs/skills/<slug>.SKILL.md)" \
  '{slug:"<slug>", display_name:"<Display name>", engine:null,
    description:"<one-line description>",
    manifest:$m}' \
| curl -sb /tmp/cj -X POST http://127.0.0.1:8488/admin/skills/store \
    -H 'Content-Type: application/json' --data-binary @-
```

## Managed skills (code-derived, never stored)

`afk`, `claims`, `coco`, `conference`, `messaging`, `plan-tidy`, `reboot-safe`, `wake-cron`, `watchdog`, and `skill-manager` are NOT rows in the `skills`
table and must never be stored with `POST /admin/skills/store` or MCP `skill_store`; the
mutation paths reject every managed slug. Their manifests are constants in
`api/src/services/managed-afk-skill.ts`, `api/src/services/managed-coco-skill.ts`,
`api/src/services/managed-conference-skill.ts`, `api/src/services/managed-messaging-skill.ts`,
`api/src/services/managed-claims-skill.ts`, `api/src/services/managed-watchdog-skill.ts`, `api/src/services/managed-wake-cron-skill.ts`,
`api/src/services/managed-plan-tidy-skill.ts` and `api/src/services/managed-skill-manager.ts`, assembled by
`api/src/services/managed-skills.ts`, and served through the normal `/skills` and
MCP paths. A managed slug shadows any same-named row left over from before, so an
existing deployment needs no migration.

Editing the constant and shipping the API image IS the release: the manifest sha changes, and every
host picks it up on its next sync. `docs/skills/context.SKILL.md` used to be the authoring copy for
`context` and was deleted when it moved into code — a checked-in file that ships nothing is exactly
the drift this change removes. `coco` is served only while
`projects_module_enabled = 1`, and `plan-tidy` only while Plans are on (`plans_enabled`); `afk`, `claims`, `conference`, `messaging` and `skill-manager` are unconditional.

`conference` is managed rather than stored for a sharper reason than convenience: its verb
table describes a turn discipline that the `agent_conf_*` tools enforce, and a stored row
could drift from the tool catalog it documents. A skill that tells an agent to expect a
reply the server will never send walks it into a deadlock, so the text ships in the same
image as the tools.

## Current manifests

- `#fleet-reflect` — shared stored Skill, with the review copy in
  `docs/skills/fleet-reflect.SKILL.md`. Publish with MCP `skill_store`; a git
  commit alone does not install it. With Skills enabled, managed guidance for
  Codex, Claude, Grok and Kimi invokes it before final work results, including failed
  or blocked work, only when an orchestrator tool, a fleet rule or the guidance
  failed the agent or could be done better (owner decision D2, 2026-12-15); with
  nothing to report the agent skips it, and a native child reports to its parent
  instead. It briefly reviews observed fleet experience and reports actionable
  findings through the existing feedback tools after deduplication.
  The automatic trigger ships with the API; the Skill remains separately editable.

- `#gime` — shared stored Skill ("Git Merge Back"), with the review copy in
  `docs/skills/gime.SKILL.md`. Publish with MCP `skill_store`; a git commit alone
  does not install it. It lands a finished worktree branch into its target under
  the Git Director lease and removes the worktree. Landing is a local merge: it
  pushes the target (or deletes a remote feature branch) only when the operator
  explicitly asked for a push, matching the served Git Director contract
  (feedback 67af6b1d, 2026-10-19). The stored row before that correction had
  manifest sha256 `fac714d40a871a45a598b0adac81e633669384db2ab5cfc6c59db70cedbc8e44`.

- `#afk` — code-derived in `api/src/services/managed-afk-skill.ts`, unconditional.
  Keeps a root agent available in the operator portal (admin console and Android) without raising
  attention unless user input is actually needed; since cxx 0.8.4 opening it
  listens quietly rather than raising a false "Needs you", and
  `cxx portal resolve --summary TEXT` withdraws a notice.

- `#coco` — code-derived in `api/src/services/managed-coco-skill.ts`, served only
  while `projects_module_enabled = 1`. Carries the `project_*` workflow, the
  project-board claim/release discipline (`project_board_list` first, claim with
  a role and `worktree_path`/`username`, release the moment you stop), and the
  three-substrate memory routing that moved here from `#context`.

- `#conference` — code-derived in
  `api/src/services/managed-conference-skill.ts`, unconditional. The chair /
  participant verb table for `agent_conf_*`, shipped in the same image as the
  tools for the deadlock reason given above.

- `#messaging` and `#claims` — code-derived in `api/src/services/managed-messaging-skill.ts` and
  `api/src/services/managed-claims-skill.ts`, unconditional (guidance M3, card #6, 2026-12-16). They
  hold the rare messaging procedures (groups and publishing, operator questions, helpers and the
  insecure window, scope rooms, answering a shared chat room round; since 2026-12-29, feedback
  b7c4c3fb, also finding a peer, registering a new host, handing over files and work whose transcript
  is missing) and the rare claim cases (the target of a lab VM claim, a waiting or refused claim and
  the 120-second isolation rule, `claim_connection_required` recovery, continuing an own earlier
  claim, the sole-agent release). The sentences stood in the served
  guidance until 2026-12-16 and moved word for word; a row of the guidance's "Read first" pointer
  table names their tools. Managed for the `conference` reason: they describe tool behaviour and
  ship with the tools. While Skills are not served to a host, or the fleet setting
  `guidance_messaging_inline` / `guidance_claims_inline` is `1`, the sentences stay inline in the
  guidance and the row is omitted.

- `#skill-manager` — code-derived in
  `api/src/services/managed-skill-manager.ts`. It answers how Skill management
  works and documents the MCP list/retrieve/store/delete/verify lifecycle,
  last-writer-wins behavior, recoverable deletion, and the code/source ownership
  boundary. It explicitly distinguishes fleet Skills from Codex's built-in
  host-local creator. It is shared across engines and is itself immutable through
  the tools it documents.

- `#context` — **RETIRED 2026-07-31.** Its memory doctrine (add / update / delete)
  moved into the always-on managed AGENTS.md/CLAUDE.md block,
  `api/src/services/managed-agents-memory.ts`. The reason is measured, not
  aesthetic: across 9354 sessions the skill was invoked exactly once — a self-test —
  and `shared_memory_delete` was never called at all. A skill only loads when it is
  invoked; the agents document is read every session, unprompted. The doctrine was
  never wrong, it was never *loaded*.

  Its project-bootstrap sequence and the three-substrate routing heuristic moved to
  `#coco`, which is where project workflow already lives.

  The "The store is MCP, not local files" override survives in the memory block and
  is still load-bearing, not boilerplate: Claude Code ships a native file-memory
  feature (`~/.claude/projects/**/memory/` + `MEMORY.md`) injected into its system
  prompt, and Codex has no equivalent. Without naming those paths, clx silently
  wrote context to host-local files while cdx used MCP — the same guidance, opposite
  substrates. Do not trim it back to "use the MCP tools"; an override has to name
  what it is overriding.

- `#wake-cron` — code-derived in `api/src/services/managed-wake-cron-skill.ts`, shared across all engines. Documents fleet scheduling CRUD and explicitly requested persistent recovery; available through normal Skill sync.

- `#watchdog` — code-derived in `api/src/services/managed-watchdog-skill.ts`.
  Session-scoped AI controls protect the current task with bounded capacity/crash/hang
  recovery; operators select targets with `cxx watchdog` or Agent Messaging in Admin.
  The Portal displays status only. Defaults: 2 hours, 10 minutes progress timeout,
  authenticated server keep-alives every 15 seconds.
