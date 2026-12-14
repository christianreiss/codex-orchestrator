---
title: Welcome to Orchestrator
section: Orientation
order: 10
summary: What the orchestrator is, how the console is laid out, who can do what and a suggested reading path.
tags: [getting-started]
sources: README.md, api/src/server.ts, api/src/routes/admin/pages/static.ts, api/src/services/admin-auth.ts, api/src/http/plugins/auth-admin.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, api/src/env.ts, frontend/src/lib/nav.ts, frontend/src/routes/+page.svelte, frontend/src/routes/setup/+page.svelte, frontend/src/routes/dashboard/+page.svelte, frontend/src/routes/(activity)/activity/+page.svelte, frontend/src/lib/components/layout/Sidebar.svelte, frontend/src/lib/components/layout/TopBar.svelte, frontend/src/lib/utils/shortcuts.ts, frontend/src/lib/components/shortcuts/ShortcutsModal.svelte, frontend/src/routes/+layout.svelte, wrappers/cxx
---

Grok Build (`cgx`) is supported alongside Codex, Claude and Kimi Code; see [Grok Build](cgx) for
subscription login, centralized renewal, native receiver, and gateway details.

Codex Orchestrator is a self-hosted service that keeps **OpenAI Codex**, **Anthropic Claude Code**, **xAI Grok Build** and **Kimi Code** in sync across every machine you own. You upload your credentials once, register each machine as a *host*, and the orchestrator then distributes encrypted auth payloads, pushes the shared agents document (`AGENTS.md` for Codex, `CLAUDE.md` for Claude), serves canonical skills through MCP, and surfaces ChatGPT quota state for operators. Each host gets its own API key delivered in signed per-engine config consumed by one `cxx` wrapper; relative `cdx`, `clx`, `cgx` and `ckx` aliases select the enabled persona without sharing a token across machines.

This manual is the in-app operator reference. Every article is written from the live codebase — filenames in each *Source references* footer point at the exact code the article describes.

## Who uses this admin

The admin surface is gated by `app.requireAdmin` (the Fastify decorator added by `api/src/http/plugins/auth-admin.ts`). It reads the cookie named by `ADMIN_SESSION_COOKIE` (default `codex_admin_session`), hashes the token, joins `adminSessions` + `adminUsers`, and checks expiry and `user.active`. `ADMIN_SESSION_TTL_MINUTES` defaults to `43200` (30 days) in `api/src/env.ts`. Login and authenticated requests share `adminSessionTtlSeconds()`, clamped to 5 minutes–7 days. The default therefore creates a seven-day session, and subsequent authenticated requests renew it by that same capped lifetime.

Every route guarded by `requireAdmin` requires a valid session cookie. Public login/recovery endpoints and first-owner/setup endpoints use separate guards; while `admin_users` is empty, the bootstrap endpoints allow the first owner to be created. Role labels are stored on `admin_users.access_level` — `owner`, `admin`, `viewer`, `fleet_operator` (`ROLE_FLEET`), `trusted_user` (`ROLE_TRUSTED`), and the legacy `user`. `requireAdmin` only authenticates; what each role may *do* is decided by the capability layer in `api/src/security/` — every admin route names one capability, and the role → capability matrix is the sole place a role string is compared against anything. The roster is managed in the **People** page of **Access & Settings** (`/people`; these are the admin users); see [Roles and capabilities](/admin/manual/roles).

## How the admin is laid out

The admin is a single-page SvelteKit app whose HTML shell is returned by the Fastify static handler (`adminSpaHtmlPreHandler` in `api/src/routes/admin/pages/static.ts`). On boot the SPA hydrates by calling `GET /admin/auth/status` to learn who (if anyone) is signed in. The root route waits for that answer before forwarding to `/dashboard` (the **Overview** page), and stands down entirely when the installation is unclaimed — then the layout gate owns the navigation and sends you to the setup wizard at `/setup` instead. Redirecting immediately used to race that gate, so a brand-new install opened on a dashboard full of 401s.

The desktop sidebar is nine always-visible entries in two sections. Each entry opens a hub; the active hub lists its pages as indented entries beneath it, and every page keeps its own URL. A page has at most one row of tabs or one view switch of its own.

| Section | Hub | Pages |
|---|---|---|
| **Operate** | Overview | Overview |
| | Hosts | Hosts |
| | Agents | Agents (Chats, Remote sessions and Graph views) |
| | Projects | Projects |
| | Coordination | Messaging, Wake-ups, Git merges, Shared files, Workflows |
| | Activity | Activity (configuration and system changes), Feedback |
| **Configure** | Providers | Accounts, Engines (including Model defaults), Usage limits |
| | Library | Skills, Agent rules, Memories; Claude-native: Subagents, Commands, Reply styles |
| | Access & Settings | People, API keys, Connectors, External clients, Secrets, Settings |

Manual, Account and Shortcuts sit at the foot of the sidebar. On a phone the bottom bar keeps Overview, Hosts, Projects and Agents; the other hubs are under Menu, each with its pages listed beneath it. The command palette (Ctrl/Cmd-K) still jumps straight to any individual page. The active destination and breadcrumb identify your current location. **Overview** opens with **Needs you**: what is waiting on you (access requests, agents that need you, a failed verification runner, account sign-ins needing attention, banked resets about to expire, stopped sessions), each linked to the page that owns it. The fleet at a glance follows (hosts, agents, accounts, credential check), then quota by engine with each pool's pace, then the credential check and engine installs, all on one page; Refresh reloads all of it together. **Agents** is one page with one view switch: Chats, Remote sessions and Graph. **Engines** holds fleet model and update controls; **Settings** holds fleet-wide behaviour (hosts, agents, data retention). **Git merges** (the Git Director) arbitrates merges between agents sharing a clone, **Shared files** (file transfer) is the expiring pool of files agents hand each other, **External clients** are bots and bridges outside the fleet that take part in agent messaging, **Wake-ups** (`/schedules`) is wake/cron, and **Messaging** is agent messaging. **Activity** holds the audit trail of configuration and system changes, and **Feedback** (`/reports`) is the inbox for bugs and requests about the orchestrator itself. The **Library** is one page with a type filter; Subagents, Commands, and Reply styles (output styles) are Claude-native collections, and **Agent rules** (fleet instructions) is the shared `AGENTS.md` / `CLAUDE.md` document.

The sidebar footer is one account row; it opens a menu with **Account**, **Password & passkeys**, **Companion devices** (sections of the single **Account** page: `/account`, `#security`, `#devices`), a quick **Light / Dark / System** switch, **Manual**, **Keyboard shortcuts**, and sign-out. On phones, Overview, Hosts, Projects, and Agents stay in the bottom bar; **Menu** opens the remaining destinations and account actions. Menu is highlighted when the current page belongs to that group.

The top bar keeps fleet search on the right and shows a chip only when there is something to know. A report waiting for your decision (status *blocked*) is the one thing that asks for you: a warning chip, **1 needs a decision**, opens those reports. Plain status keeps a neutral tone: **2 reports open** (reports nobody has claimed yet; agents pick them up), **Fleet open until 14:30** (the end of the fleet-wide window as a clock time; it opens the fleet window card with **Close now**) while that window is open, and **Connecting** or **Reconnecting · data may be stale** while live updates repair themselves; only **Updates paused**, which needs a reload, is a warning. A single host's open access is shown on Hosts, not here; the full theme options live in the **Appearance** section of **Account** (`/account#appearance`). Press `Ctrl`/`Cmd`+`K` or `/` to open the command palette, `?` for keyboard help, `n` to add a host, `c` to open or close Chatty, and `Esc` to close an overlay. Single-key shortcuts pause while you type in a form or editor. The palette groups results as Recent, Hosts, Navigation, Actions, Projects, Library, People, and Theme & session, includes destination descriptions, and can find shared engine controls by either **Codex** or **Claude**.

## The reading path we suggest

If this is your first time here, read the first three articles in order:

1. [Welcome](/admin/manual/welcome) — this page.
2. [Architecture at a glance](/admin/manual/architecture) — how requests flow through the app.
3. [Installing and bootstrapping](/admin/manual/install) — the `bin/install.sh` installer, the nine-step first-run wizard at `/setup`, and how hosts come online.

If you arrived here mid-setup, that third article is the one you want: it covers what each wizard step writes, which two steps block, and why the Fleet defaults step is the one you should not skip.

Then dip into whichever section you need. The left rail is grouped so you can find things by topic; the search box filters by title, summary, section, and individual headings from the full body text.

## Conventions used in the manual

- **Paths** like `api/src/services/host-auth.ts` refer to files in this repository. They are deliberate pointers you can open in your editor.
- **Routes** are shown as method + path as registered in `api/src/routes/**`. Mounted by `api/src/routes/index.ts`.
- **Engines** — Codex, Claude, Grok and Kimi Code — follow the `Engine` union in `api/src/util/engine.ts`: `ENGINE_CODEX`, `ENGINE_CLAUDE`, `ENGINE_GROK` and `ENGINE_KIMI`. A host may run any nonempty subset.

## When an article is wrong

Each article is stamped with a `verified:` date visible as the pill at the top. If the code has drifted since that date — new endpoint, renamed service, removed flag — prefer the code over the manual and file a correction.

## Source references

- README.md
- api/src/server.ts (Fastify boot, plugin order)
- api/src/routes/admin/pages/static.ts (SPA shell + adminSpaHtmlPreHandler)
- api/src/services/admin-auth.ts (login-time session TTL clamp, role constants, countAdmins)
- api/src/http/plugins/auth-admin.ts (requireAdmin, resolveAdmin, rolling session TTL clamp)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (role → capability matrix and the per-route inventory)
- api/src/env.ts (ADMIN_SESSION_COOKIE, ADMIN_SESSION_TTL_MINUTES)
- frontend/src/routes/+page.svelte (the `/admin` front door and its wait-for-auth behaviour)
- frontend/src/routes/setup/+page.svelte (first-run wizard)
- frontend/src/lib/nav.ts (left rail navigation items)
- frontend/src/routes/dashboard/+page.svelte (Overview layout)
- frontend/src/routes/(activity)/activity/+page.svelte (Activity: configuration and system changes)
- frontend/src/lib/components/layout/Sidebar.svelte (left rail, footer links, account dropdown)
- frontend/src/lib/components/layout/TopBar.svelte (theme menu, command palette launcher)
- frontend/src/lib/utils/shortcuts.ts (global shortcut key bindings)
- frontend/src/lib/components/shortcuts/ShortcutsModal.svelte (shortcuts list dialog)
- frontend/src/routes/+layout.svelte (wires shortcuts + Mod+K to app actions)

## Kimi Code

Kimi Code adds the fourth engine (`kimi`) and wrapper `ckx`. It shares the fleet console, accounts, hosts, instructions, skills and MCP, while retaining its own credentials and quota readings. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
