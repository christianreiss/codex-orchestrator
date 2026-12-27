---
title: Secrets
section: Knowledge
order: 440
summary: The fleet credential store: its switch, the list, revealing and revoking a value, who may change what, and the secret_* tools agents use.
tags: [secrets, credentials, mcp]
sources: api/src/routes/admin/secrets/index.ts, api/src/services/secrets.ts, api/src/services/mcp-tools.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, frontend/src/routes/(access)/secrets/+page.svelte, frontend/src/lib/components/secrets/SecretsTable.svelte, frontend/src/lib/components/secrets/SecretSheet.svelte, frontend/src/lib/api/secrets.ts, frontend/src/lib/ws/events.ts
---

**Secrets** (`/secrets`, in the *Knowledge* group) is the fleet's credential store: API tokens, database passwords, service accounts. Agents fetch them over MCP instead of finding them in env files, config files or shell history. Values are encrypted with the same keyring as the provider sign-ins, and the page shows one only after somebody asked for it, which is logged.

## The switch

The settings icon in the title row opens **Secrets options** with the switch **Fleet secrets store** (`GET`/`POST /admin/secrets/state`, `secrets.manage`). One click turns the store on. Turning it off asks first, because every host is refused at once; what is stored stays. While it is off the page says so on top and offers **Turn on**.

While the store is on, hosts with MCP get the Secrets guidance in their managed `AGENTS.md` / `CLAUDE.md`, and the five `secret_*` tools answer. While it is off, `secret_list` still answers, so an agent can tell "off" from "empty".

## The list

The list (`GET /admin/secrets`, `secrets.read_metadata`, every role; `?include_deleted=1` adds revoked ones) shows for each secret its name and slug, its purpose, who manages it and when its value last changed. The search also looks through the purpose and the tags. Every secret is there for all four engines.

**Managed by** says who may change it from outside this page: **Operator** means it was created here, so agents can only read it; **A host** means an agent stored it with `secret_store`, and agents on that host may rotate or retire it.

## Adding and changing one

**New secret** (`POST /admin/secrets`, `secrets.manage`) opens a sheet:

- **Name**, and the **Slug** agents ask for it by. The slug follows the name until you write your own (at most 96 characters) and cannot be changed later.
- **Value**, shown as dots while you type. It may have several lines, such as a key file.
- **Purpose**: agents decide by this line whether it is the one they need.
- **More options → Tags**, at most 32.

A row opens the same sheet for an existing secret (`PATCH /admin/secrets/{id}`). Leave **Value** empty to keep the stored one; a new value replaces it, and agents get it on their next read.

## Revealing and revoking

- **Reveal** (the eye in the row, or **Reveal value** in the sheet; `POST /admin/secrets/{id}/reveal`, `secrets.reveal`) shows the value in a dialog that stays until you close it. It is a `POST` on purpose, so that a browser can neither prefetch nor cache it, and it writes the audit event `secret.revealed`. That event is not broadcast to other open consoles.
- **Revoke** (the bin in the row, or in the sheet; `DELETE /admin/secrets/{id}`, `secrets.manage`) asks you to type the slug. The value is gone and agents are refused from their next read on. What an agent has already read stays in its transcript. The slug may be used again later.

`secrets.reveal` and `secrets.manage` belong to owner and admin. Everybody else sees names and purposes and nothing more.

## How agents use it

The MCP tools are `secret_list` (no arguments; its `status` and `capabilities` report live availability), `secret_search`, `secret_get` (by slug), `secret_store` (create, or rotate one the calling host owns), and `secret_delete` (retire one the calling host owns). The fleet policy served to agents tells them to check the store *before* asking a person for a credential, to prefer a tool-native secret parameter, stdin, or a process-scoped environment variable when using one, and never to write a value into shared memory or project state. Agents can store a key file or a command's output with `cxx secret store SLUG --file PATH` or `--stdin` (cxx 0.9.210+, also as `cdx`/`clx`/`cgx`/`ckx secret store`), so the value never passes through their context. To use a credential in a local command, `cxx secret exec --env NAME=SLUG -- COMMAND` (cxx 0.9.220+, same aliases) reads it through `secret_get`, with the usual audit entry, and replaces itself with the command: the value exists in that command's environment and never in the agent's context. A variable that is already set is refused unless `--overwrite-env` is given, and a failed read starts nothing.

## Live updates

`secret.created`, `secret.updated`, `secret.deleted`, and `secret.module_toggled` refresh both the listing and the store switch.

## Source references

- api/src/routes/admin/secrets/index.ts (state, list, create, detail, patch, delete, reveal; slug and tag limits)
- api/src/services/secrets.ts (encrypted storage, host ownership)
- api/src/services/mcp-tools.ts (`secret_list`, `secret_search`, `secret_get`, `secret_store`, `secret_delete`)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (`secrets.read_metadata` / `secrets.reveal` / `secrets.manage`)
- frontend/src/routes/(access)/secrets/+page.svelte (the page: switch, search, reveal and revoke dialogs)
- frontend/src/lib/components/secrets/SecretsTable.svelte, frontend/src/lib/components/secrets/SecretSheet.svelte (the list, and the sheet that adds or changes one)
- frontend/src/lib/api/secrets.ts (queries, owner labelling, tool-name hints)
- frontend/src/lib/ws/events.ts (`secret.*` invalidations; `secret.revealed` intentionally absent)

## Kimi Code

Kimi Code uses the existing fleet secret tools and permission checks through MCP. Selecting it as the engine does not expand a session's authority to read or write a credential. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
