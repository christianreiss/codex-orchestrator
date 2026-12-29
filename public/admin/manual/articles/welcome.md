---
title: Welcome to Iris
section: Orientation
order: 10
summary: What Iris is, how the console is laid out, who can do what and a suggested reading path.
tags: [getting-started]
sources: README.md, api/src/server.ts, api/src/routes/admin/pages/static.ts, api/src/services/admin-auth.ts, api/src/http/plugins/auth-admin.ts, api/src/security/capabilities.ts, api/src/security/route-capabilities.ts, api/src/env.ts, frontend/src/lib/nav.ts, frontend/src/routes/+page.svelte, frontend/src/routes/setup/+page.svelte, frontend/src/routes/dashboard/+page.svelte, frontend/src/lib/components/settings/SettingsIndex.svelte, frontend/src/lib/components/layout/Sidebar.svelte, frontend/src/lib/components/layout/ConsoleNav.svelte, frontend/src/lib/components/layout/ModeSwitch.svelte, frontend/src/lib/components/layout/MobileNav.svelte, frontend/src/lib/components/layout/ShellStatus.svelte, frontend/src/lib/utils/shortcuts.ts, frontend/src/lib/components/shortcuts/ShortcutsModal.svelte, frontend/src/routes/+layout.svelte, wrappers/cxx
---

Iris keeps **Codex**, **Claude Code**, **Grok Build** and **Kimi Code** in step on every machine you own. You add each provider account once and register every machine as a *host*. From then on Iris

- gives each host the sign-ins it needs, checked before they are stored and kept encrypted;
- serves one set of agent rules, skills, memories and secrets to all four engines;
- shows what your agents are doing and how much of each account's quota is left.

Each host runs one program, `cxx`. Called as `cdx`, `clx`, `cgx` or `ckx` it starts Codex, Claude, Grok or Kimi Code. Every host has an API key of its own; machines never share one.

## Where things are

At the top of the sidebar you switch between **Console** and **[Chat](chat)**. The switch appears when you may use the chat, and brings you back to where you were.

The sidebar lists every area by name. A page that belongs to another one shows its parent in the title, and the parent's name leads back.

- At the top: [Overview](dashboard), [Agents](agent-portal), [Projects](projects) with Questions and Changelog as tabs, [Hosts](hosts), [Accounts](accounts)
- **Automation**: [Workflows](workflows), [Plans](plans), Wake-ups
- **Between agents**: [Messaging](agent-messaging), [Git merges](git-director), [Shared files](transfers), [Advisor](advisor)
- **Knowledge**: Library with skills, [agent rules](instructions), [memories](memories) and [subagents, commands and reply styles](claude-artifacts); [Secrets](secrets)
- **System**: [Activity](logs), Feedback, [Settings](settings)

Plans is listed while its module is on or a plan is open; whoever may manage plans always sees it.

**Settings** has a menu of its own:

- **Fleet**: Hosts, Agents, Engines, Usage limits, Terminal, Updates, Retention
- **Access**: [People](roles), API keys, Connectors, [External clients](external-clients)
- **You**: My account, with your password, passkeys, appearance and paired devices

Type into **Find a setting** when you know what you want to change but not where it is. It also finds settings by their older names.

On a phone the bar at the bottom holds Overview, Agents, Projects and Hosts; **More** opens everything else.

## What the sidebar tells you

The sidebar stays quiet while nothing needs you. Otherwise it shows:

- An amber number beside **Hosts**, **Agents** or **Projects**: hosts that ask for access, agents, or questions that wait for you. The Overview lists the same things under *Needs you*.
- A number beside **Feedback**: amber for reports that need your decision, grey for open reports nobody has taken yet.
- **Reconnecting** at the foot: live updates were interrupted and come back by themselves. **Updates paused** does not: reload the page.
- **All hosts open until 14:30** at the foot: every untrusted host may fetch sign-ins until then. Click it to close access early.

Below that are **Ask Chatty**, your account menu, this manual and the switch between light, dark and system appearance.

## Search and shortcuts

| Key | What it does |
|---|---|
| `Ctrl` or `⌘` with `K`, or `/` | Search: go to any page, host, project or person, or start an action |
| `Ctrl` or `⌘` with `J` | Switch between console and chat |
| `n` | Add a host |
| `c` | Open or close Chatty |
| `?` | Show all shortcuts |
| `Esc` | Close what is open |

Single keys do nothing while you type in a field. `n` and `c` work only if your role may add hosts or use Chatty.

## Who may do what

Everybody signs in with an account of their own. The accounts are under **Settings → People**; the role of an account (owner, admin, fleet operator, trusted user, viewer, or the older *user*) decides what it may do. A control you may not use is either left out or disabled with the missing permission in its hint. See [People and roles](/admin/manual/roles).

A sign-in lasts up to seven days. See [Admin login and access](/admin/manual/admin-login).

When the console opens it asks `GET /admin/auth/status` who is signed in and goes to the Overview. An installation without an owner opens the setup wizard at `/setup` instead.

## Where to start reading

1. [Architecture at a glance](/admin/manual/architecture): how requests flow through the app.
2. [Installing and bootstrapping](/admin/manual/install): the installer `bin/install.sh`, the nine-step setup wizard and how hosts come online. Read this one first if you are in the middle of setup: it says which two steps block and why Fleet defaults has no Skip.
3. [Hosts](/admin/manual/hosts): add your first machine.

After that, read the article of the page you are on. The search finds articles by their name and summary first, then those that only mention your words.

## Conventions used in the manual

- **Bold** names are what the console shows. *Settings → Hosts* means: open Settings, then Hosts.
- Paths such as `api/src/services/host-auth.ts` are files in the repository of Iris (`irisfleet` on GitHub). The product was called Codex Orchestrator until December 2026; folders such as `~/.config/codex-orchestrator` keep that name.
- Routes are written as method and path, as registered below `api/src/routes/`.

## When an article is wrong

Articles are written from the code, and nothing dates them. When an article and the console disagree, trust the console and file a report under **Feedback**.

## Source references

- README.md
- api/src/server.ts (Fastify boot, plugin order)
- api/src/routes/admin/pages/static.ts (SPA shell + adminSpaHtmlPreHandler)
- api/src/services/admin-auth.ts (session lifetime, role constants)
- api/src/http/plugins/auth-admin.ts (requireAdmin, resolveAdmin, session renewal)
- api/src/security/capabilities.ts, api/src/security/route-capabilities.ts (role → capability matrix and the per-route inventory)
- api/src/env.ts (ADMIN_SESSION_COOKIE, ADMIN_SESSION_TTL_MINUTES)
- frontend/src/lib/nav.ts (every page, its group and its name)
- frontend/src/routes/+page.svelte (the `/admin` front door)
- frontend/src/routes/+layout.svelte (shortcuts, setup redirect)
- frontend/src/routes/setup/+page.svelte (first-run wizard)
- frontend/src/routes/dashboard/+page.svelte (Overview)
- frontend/src/lib/components/settings/SettingsIndex.svelte (Settings and *Find a setting*)
- frontend/src/lib/components/layout/Sidebar.svelte, frontend/src/lib/components/layout/ConsoleNav.svelte, frontend/src/lib/components/layout/ModeSwitch.svelte, frontend/src/lib/components/layout/MobileNav.svelte (sidebar, switch to the chat and phone navigation)
- frontend/src/lib/components/layout/ShellStatus.svelte (connection, open access)
- frontend/src/lib/utils/shortcuts.ts, frontend/src/lib/components/shortcuts/ShortcutsModal.svelte (keyboard shortcuts)
