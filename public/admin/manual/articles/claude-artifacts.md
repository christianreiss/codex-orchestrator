---
title: Subagents, commands and reply styles
section: Knowledge
order: 430
summary: What only Claude Code reads: subagents, slash commands and reply styles, how to write one and how clx puts them on the hosts.
tags: [claude, subagents, commands, output-styles]
sources: api/src/routes/admin/config/index.ts, api/src/services/claude-artifacts.ts, api/src/services/claude-frontmatter.ts, api/src/services/host-claude-artifacts.ts, api/src/routes/auth/index.ts, api/src/security/route-capabilities.ts, frontend/src/routes/(library)/library/+page.svelte, frontend/src/routes/(library)/library/[type]/[name]/+page.svelte, frontend/src/lib/components/library/ArtifactEditor.svelte, frontend/src/lib/components/library/DocumentFrame.svelte, frontend/src/lib/components/library/LibraryList.svelte, frontend/src/lib/components/library/library-types.ts, frontend/src/lib/api/claudeArtifacts.ts, frontend/src/lib/constants/models.ts, wrappers/cxx/internal/persona/claude/lifecycle/collections.go
---

Claude Code reads three kinds of files that the other engines do not know: subagents, slash commands and output styles, which the console calls **reply styles**. The orchestrator keeps them for the whole fleet (one `claude_artifacts` row per document, told apart by `kind`) and `clx` writes them to every Claude host. Codex, Grok and Kimi Code hosts never get them.

Each kind is a tab of the **Library** and carries the Claude logo there. While Claude is switched off for the fleet the three tabs are gone; the documents stay stored.

| Tab | Address | Folder on the host |
|---|---|---|
| **Subagents** | `/library?type=subagents` | `~/.claude/agents/` |
| **Commands** | `/library?type=commands` | `~/.claude/commands/` |
| **Reply styles** | `/library?type=output-styles` | `~/.claude/output-styles/` |

## The list

A tab shows each document with its name, its purpose and when it changed (`GET /admin/claude/{kind}`, `content.read`). A row opens it.

- **New subagent**, **New command** or **New reply style** asks for a name, which cannot be changed later, and a purpose. A name that is in use is refused, also when its document is deleted: restore that one instead. Then the editor opens.
- **Filter** sets the order and brings deleted documents back into view.
- The bin at the end of a row deletes, the arrow restores what was deleted.

## The editor

**Write** shows the text, **Preview** shows it as it reads. A wide window offers both **Side by side**. What goes into the head of the file stands beside the text; on a narrow window the **Details** icon opens it.

| Kind | Fields |
|---|---|
| Subagent | **Purpose** (Claude picks a subagent by it), **Tools** (separated by commas; empty means all), **Model** (or inherit), **Color** |
| Command | **Purpose**, **Argument hint**, **Allowed tools** (used without asking), **Model** |
| Reply style | **Purpose** |

**Save** (`POST /admin/claude/{kind}/store`) stores the document; until then the page says *Unsaved changes* and the arrow beside it undoes them. It changes only the lines of the head you edited; everything else in the file stays as it is. If somebody else saved in the meantime, your draft stays and a line above the text offers **Show their version** and **Keep mine**. **Delete** is the last entry of the More menu and asks first (`DELETE /admin/claude/{kind}/{slug}`). Hosts then stop getting the document, and the editor shows it as deleted with **Restore**.

Saving and deleting need `content.manage` (owner, admin). `{kind}` may be written in the singular or the plural. Nothing is imported or exported here: a document enters the fleet through the editor or the API.

The length of answers chosen under [Agent rules](instructions) uses reply styles as well: on Claude hosts it applies one of the delivered styles *by name*. Claude Code goes by the `name` in the head of the file, not by its slug; `api/test/unit/contract/output-style-name-parity.test.ts` holds the two together.

## How they reach hosts

Artifacts are not fetched by a dedicated host route. `HostClaudeArtifactsService.bundle()` runs inside the wrapper's `POST /sync/bootstrap` round-trip — only for `engine=claude`; Codex hosts never see them — and returns the complete live set per kind so the wrapper can reconcile deletions, omitting the body of any item whose SHA already matches the digest the wrapper sent. `clx` then writes `~/.claude/agents/<slug>.md`, `commands/<slug>.md`, and `output-styles/<slug>.md`, tracking exactly the files it wrote per directory; pruning removes only manifest-recorded files that dropped out of the live set, so user-authored files in those directories are never touched. See [clx](/admin/manual/clx) for the merge and prune rules.

`claude_artifact.stored`, `claude_artifact.updated`, and `claude_artifact.deleted` invalidate all three list queries at once.

## Source references

- api/src/routes/admin/config/index.ts (`GET /admin/claude/:kind`, `GET /admin/claude/:kind/:slug`, `POST /admin/claude/:kind/store`, `DELETE /admin/claude/:kind/:slug`)
- api/src/services/claude-artifacts.ts (storage and soft delete)
- api/src/services/claude-frontmatter.ts (`:kind` normalization, frontmatter parsing)
- api/src/services/host-claude-artifacts.ts, api/src/routes/auth/index.ts (the bootstrap bundle that carries artifacts to Claude hosts)
- api/src/security/route-capabilities.ts (`content.read` / `content.manage`)
- frontend/src/routes/(library)/library/+page.svelte, frontend/src/lib/components/library/LibraryList.svelte, frontend/src/lib/components/library/library-types.ts (tabs and list)
- frontend/src/routes/(library)/library/[type]/[name]/+page.svelte, frontend/src/lib/components/library/ArtifactEditor.svelte, frontend/src/lib/components/library/DocumentFrame.svelte (the editor and its fields)
- frontend/src/lib/api/claudeArtifacts.ts (shared query/mutation factory)
- frontend/src/lib/constants/models.ts (subagent colour palette, model options)
- wrappers/cxx/internal/persona/claude/lifecycle/collections.go (on-disk write and manifest-bound prune)
