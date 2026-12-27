---
title: Git merges
section: Between agents
order: 320
summary: Fleet commit preferences, clone and worktree registry, merge leases and verdicts, the judge, and operator overrides.
tags: [git, merge, worktree, coordination]
sources: api/src/services/git-commit-settings.ts, api/src/services/managed-agents-features.ts, frontend/src/lib/components/settings/GitCommitSettingsSection.svelte, api/src/routes/admin/git-director/index.ts, api/src/services/git-director.ts, api/src/services/git-director-judge.ts, api/src/services/mcp-tools.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, api/src/env.ts, frontend/src/routes/(coordination)/git-director/+page.svelte, frontend/src/lib/components/git-director/GitDetail.svelte, frontend/src/lib/api/gitDirector.ts
---

Several agents work this fleet's repositories at once, often in separate worktrees of one checkout. The **Git Director** (called **Git merges** in the console; `/git-director`, in the *Between agents* group) is how they see each other: a registry of who is working in which clone, and an arbiter for merges into shared branches. It never touches a worktree — every agent runs its own git commands and reports what it did. The console page is where an operator watches the registry, forces a verdict, or releases a worktree an agent abandoned.

## The page

One line under the title says how many merges wait and how many may go ahead. Three tabs hold the registry, each with its own address:

- **Merges**: every open request as `branch → target`, those that wait first. Its state says **May merge**, **Waits for** the branch that holds the target, **Waits** with the reason, or **Denied**. Where several want into the same branch they stand together as its queue: the one that may merge on top, the others below it in the order they asked.
- **Worktrees** (`?view=worktrees`): where agents work now, named after their task.
- **History** (`?view=history`): finished requests and ended worktrees, by day.

Older `?tab=` links still resolve. The search covers branch, task, agent, repository and host. A row opens its details in a side sheet, with the actions it allows.

The settings icon in the title row opens **Git merges options**: the module switch and the commit message preferences. `?view=settings` and `#git-commit-messages` open it directly.

## Commit messages

**Commit messages** in the options applies one shared preference to Codex, Claude, Grok and Kimi Code, even when the Git Director or Skills are disabled:

- **Message length: Short** (default): one precise subject line, without an explanatory body.
- **Message length: Long**: a subject, blank line, then what changed and why, with relevant verification results. Unperformed checks must never be presented as passed.
- **AI attribution** (default off): when enabled, append one `AI-Assisted-By:` trailer with the engine's name (`Codex`, `Claude`, `Grok` or `Kimi Code`) after a blank line. This is also allowed with short messages. When off, add no automatic AI trailers, AI co-authors or Generated-by markers. Git author and committer identities remain unchanged.

Each choice saves at once and updates other open tabs; **Preview** shows the result per engine. Reads require `git_director.read`; saves require `git_director.manage` and record the operator in the admin audit. Hosts receive the rules through managed AGENTS.md / CLAUDE.md at their next wrapper content sync or launch. Existing sessions may keep their earlier instructions. Explicit operator instructions take precedence; these preferences do not grant permission to commit or push. The explicit blank AGENTS generation mode still suppresses managed instructions.

## Director activation

The **Git merges** switch in the options (`GET`/`POST /admin/git-director/state`, `git_director.manage`) turns the registry on fleet-wide. While it is on, hosts with MCP enabled receive a Git Director section in their managed `AGENTS.md` / `CLAUDE.md` and the six `git_*` MCP tools answer. While it is off the page says so and offers **Turn on**, existing registrations are kept, and the `git_*` tools stop serving.

## The registry

The page reads `GET /admin/git-director` (`git_director.read`) and follows the `git_director.*` WebSocket events, so it needs no refresh. A worktree's sheet names the agent and shows its task, the branch it means to merge into, the paths it declared and how long its registration holds; a request's sheet shows who decided, why, and the files both sides touch.

The actions in a sheet need `git_director.manage`. Each asks first and says what follows; a refused one stays in that question with its reason:

- **Release worktree** (`POST /admin/git-director/worktrees/{id}/release`) withdraws every live merge request the worktree holds (`verdict: 'withdrawn'`), marks it released, and frees any branch lease it held immediately instead of waiting out the TTL. Use it when an agent stopped without calling `git_release`.
- **Allow anyway** / **Deny** (`POST /admin/git-director/requests/{id}/decide` with `{ verdict: 'allow' | 'deny', reason? }`) overrides a verdict. **Allow anyway** is offered while nobody else may merge into that branch; otherwise the way there is to deny that merge first. Before an allow, the question names the files both change. The decision is recorded as made by an operator; an allow hands out a normal lease, and the reason — or the default *"Forced allow by an operator from the console."* — is what the waiting agent reads on its next status poll.

**History** keeps ended registrations beside the finished requests: **Released**, **Session ended** (`abandoned`), **Went quiet** (`expired`) or **Reassigned** (`superseded`). Merge requests, registrations and clones leave 90 days after their last use; active or uncertain registrations and open requests always stay.

## How arbitration works

The vocabulary (registered in `api/src/services/mcp-tools.ts`): `git_list`, `git_register`, `git_join`, `git_merge_request`, `git_merge_status`, `git_release`. Constants in `api/src/services/git-director.ts`:

- An unbound registration lives `REGISTRATION_TTL_SECONDS = 3600` and is refreshed by calls naming its worktree, including `git_list`, and by polling an active merge request. A registration bound to a fresh live session survives that TTL.
- A worktree's `branch` and `head_sha` are the agent's own report, never read from disk, and `head_observed_at` is when that HEAD was reported. A `git_list` heartbeat refreshes `heartbeat_at` only; it updates the recorded snapshot when it also carries `head_sha` and/or `branch`.
- An `allow` verdict is a lease of `LEASE_TTL_SECONDS = 900` on the target branch. `git_merge_status` re-decides a `wait` in place on the same request id (that is also how a lease renews), and `git_merge_request` requires a `client_request_id` so a retry reuses its row instead of queueing a phantom second contender.
- Expiry is swept on read (register, merge request, merge status, and the admin listing), not by a timer. A bound registration is reclaimed when its session ends or its heartbeat becomes stale; an unbound one uses the TTL. Registration uses the MCP caller's engine and infers an omitted username only from one fresh live address matching that host, engine and directory. Ambiguous matches remain unbound.
- Declared paths are capped at 500 per registration (`MAX_PATHS`), a task description at 2,000 characters, a path at 1,024.

Verdicts are deterministic first: an uncontended request is allowed by policy. A contended one — two worktrees with overlapping declared or changed paths on the same branch — goes to the **judge** (`api/src/services/git-director-judge.ts`), which asks the fleet's Claude model (`GIT_DIRECTOR_DEFAULT_MODEL = 'claude-sonnet-5'`) with a 20-second timeout. The judge may decline but never blocks: on a timeout, transport failure, or unparsable answer the request falls back to `wait`, and the reason says so. Agent-authored task text is fenced as untrusted before it reaches the model. The admin routes construct the service without a judge at all — nothing on the console arbitrates; `decide` is an override.

Agents are told to pass `changed_paths` from `git diff --name-only base...head`: without them the Director can only say wait, with them the answer names the exact files two contenders both touch. The verdict is advice the fleet expects agents to take — nothing prevents a merge anyway, which is why an ignored `wait` is a real failure rather than a technicality.

## Roles

`git_director.read` is held by every role. `git_director.manage` — the switch, forcing a verdict, releasing a worktree — is held by owner, admin, and fleet operator: arbitrating merges between running agents is fleet operation, not content authorship. Trusted users and viewers see the registry without the action buttons.

## Live updates

`git_director.changed`, `git_director.module_toggled`, `git_director.decision_forced`, and `git_director.worktree_evicted` invalidate the `git-director` query root. Toggling the switch, forcing a verdict, and releasing a worktree each write an admin event of the same name with the acting user's id.

## Source references

- api/src/routes/admin/git-director/index.ts (state, listing, decide, release — built without a judge)
- api/src/services/git-director.ts (registration and lease TTLs, sweep-on-read, deterministic verdicts, `adminDecide`, `adminEvictWorktree`)
- api/src/services/git-director-judge.ts (the Claude judge: 20-second timeout, declines rather than blocks, fences agent text)
- api/src/services/mcp-tools.ts (tool definitions)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (`git_director.read` / `git_director.manage`)
- api/src/env.ts (`AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS`, reused as the registry's freshness window)
- frontend/src/routes/(coordination)/git-director/+page.svelte (the tabs Merges, Worktrees and History, and the options)
- frontend/src/lib/components/git-director/GitDetail.svelte (a row's side sheet and its operator actions)
- frontend/src/lib/api/gitDirector.ts (queries and mutations)

Git Director registrations require absolute worktree, repository and common-directory paths (`git rev-parse --path-format=absolute --show-toplevel --git-common-dir`). A correct re-registration supersedes earlier mappings for that host/path and withdraws their queued requests while retaining history. A live lease on an earlier mapping blocks reassignment. Join/list/merge/release never select an arbitrary legacy duplicate: `git_director_worktree_ambiguous` requires explicit re-registration with the correct clone facts. Superseded rows cannot be revived by path lookups.

## Agent notifications

With Agent Messaging enabled, the server alerts current waiting requests when
they need to recheck, and exact live owners about critical lease or operator
changes. Routine repository bookkeeping stays in history, dashboard updates and
explicit reads. Alerts are hints to reread Director and local Git state;
notices neither grant a merge lease nor promise queue order. They target the
registered session and never wake ended sessions. Ordinary heartbeats,
registrations and commit-format changes do not create extra messages.

Polling remains necessary, including when Messaging is off or a notice expires.
Expiry is recognized on the next Director access. Disabling the Director suspends
its tools while retaining registrations and leases. Operator decisions do not
implicitly revoke other leases. A merge-completion notice is an unverified agent
report; releasing a lease alone does not mean the merge succeeded. Notice queue
and skip counts are recorded as `git_director.notifications` audit events.

## Kimi Code

Kimi Code sessions use the same Git Director registrations, declared paths, resource claims and merge leases as other engines. A separate engine grants no exemption from shared-worktree coordination. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
