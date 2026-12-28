---
title: Browser
section: Automation
order: 260
summary: One real browser that all your agents share. How to install it, sign it in, watch it, take a tab over and decide which hosts may use it.
tags: [browser, websites, login, captcha, takeover, agents]
sources: api/src/services/browser.ts, api/src/services/browser/config.ts, api/src/services/browser/tasks.ts, api/src/services/mcp-tools/browser.ts, api/src/services/managed-browser-skill.ts, api/src/routes/admin/browser/index.ts, api/src/routes/admin/browser/display.ts, frontend/src/routes/(coordination)/browser/+page.svelte, frontend/src/routes/(coordination)/browser/window/+page.svelte, docker-compose.yml, bin/install.sh
---

**Browser** (`/browser`, in the *Automation* group) is one real browser for the whole fleet, always on, with the logins you set up in it. Agents on every host and with every engine use it for work on websites. No host needs a browser, an address or a token for it.

The page is there for everybody with `browser.control` (Owner and Admin). Whoever has the screen has every login in the browser.

## Set it up

1. Run `bin/install.sh browser on` on the server. The page shows each step as it happens. The image is about 1.6 GB, and the browser needs about 1 GB of memory. If you already run a BrowserOS Neo on another machine, press **Enter address and token** instead.
2. Press **Take over** and sign in to the sites your agents should work with. Choose "stay signed in", so the login survives a restart.
3. Turn it on: the options button beside the title, **Agents may use the browser**.

If the command says that Chromium's sandbox does not work, the system forbids user namespaces. Allow them for containers, or run the browser on another machine.

## What to sign it in to

All agents share this one browser. Sign it in only where every agent may go. Your bank, your main mailbox and your password manager do not belong there.

A login being there is no permission to use it: agents are told to post, buy or send only what you asked for.

## Watch and take over

The screen takes all the room the page has. Beside it, the list shows each task: what for, which agent on which host, and the site. Select one and the screen follows it.

- **Full screen** gives the browser your whole monitor. While you control it there, keys like `Ctrl W` go to the website, not to your own browser. Hold `Esc` to leave.
- **Open in its own window** takes the screen out of the console, for a second monitor. The list stays in the console and chooses what that window shows. Close the window, or press **Bring it back**, and the screen returns to the page.

**Take over** gives you keyboard and pointer. With a task selected, the agent cannot touch that tab until you press **Give back**. `Shift Esc` leaves the screen by keyboard. A takeover ends by itself after 20 minutes, and half a minute after you close the page.

Agents ask you to take over when a site shows a CAPTCHA, wants a passkey, or sends a code only you receive. Their question has a link to the right tab.

"Last step unconfirmed" means the connection broke while a script ran. The agent looks at the page before it repeats anything.

## Passwords

Agents sign in with credentials from [Secrets](secrets). The value goes from the store straight into the field and does not show up in the agent's conversation. Every read is on record there. Which secrets the agents of a host may use at all is set on the page of the [host](hosts).

## Where it runs

The pin icon opens **Where the browser runs**:

- **Beside Iris**: a container on the same server. It publishes no port and shares no network with the database. It does reach websites on your internal network, and whoever has a shell on that server can reach it.
- **Own machine**: your own BrowserOS Neo with an HTTPS address and a token. Choose this to keep a browser that opens foreign websites away from the server with your credentials. What the address must serve is in `docs/browser.md`.

## Which hosts may use it

On the page of a [host](hosts), **Browser** decides whether agents there may use it. It is on for every host, and matters only while the browser itself is on.

## What is recorded

Who opened a task, when it ran and how it ended. Scripts, results, pictures and typed values are not kept. [Activity](logs) shows when somebody controlled the browser, took a tab over or changed its settings.

## API

`GET|PUT /admin/browser/state`, `GET /admin/browser/tasks`, `POST /admin/browser/tasks/{id}/close`, `POST /admin/browser/takeovers`, `POST /admin/browser/takeovers/{id}/release`, `GET /admin/browser/display` (WebSocket), `POST /admin/hosts/{id}/browser`.
