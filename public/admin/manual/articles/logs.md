---
title: Activity
section: Admin workspace
order: 230
summary: What changed in the fleet and who did it, how to find one change, and what the server records about it.
sources: frontend/src/routes/(activity)/activity/+page.svelte, frontend/src/lib/components/logs/ActivityTimeline.svelte, frontend/src/lib/components/logs/ActivityEntry.svelte, frontend/src/lib/components/logs/activity-text.ts, frontend/src/lib/legacy-admin-routes.ts, api/src/routes/admin/overview/index.ts, api/src/services/secrets.ts
---

**Activity** (`/activity`) lists what changed in the fleet, newest first and by day. Every line says in words what happened, when, and who did it, where that was recorded. A host, an account or a project in the line opens its page. You need the permission `audit.read`.

Click a line to open it. It then shows the values before and after, what else was recorded, the exact time and the name of the event. **Raw entry** holds the complete record as JSON, with a copy button.

## Find a change

- **Search** covers the whole history: events, hosts and details, not only the page on screen.
- **Filter** narrows it by *What* (the kind of event, with its count), *Host* (or *Without a host*) and *When*.
- A page has 50 changes. The search and the filters are part of the address, so you can share a filtered list.

New changes appear at the top by themselves. If you are reading further down, on a later page or in an open line, the list stays as it is and a button offers the new ones.

Old links to `/logs`, `/logs/changes` and `/logs/mcp` open Activity with the same search and filters.

## What is recorded

- `logs` holds this history. The server also uses it for grace periods of new hosts, session counts and the history of memory changes.
- `admin_events` holds administrative and security actions, among them every reading of a secret. The value itself is never recorded.
- Conversations, workflows, feedback, transfers and projects keep their own histories on their own pages.
- Ordinary MCP calls are not recorded. An error goes back to the caller at once.

How long the history is kept is set under [Settings](settings) → Retention, *Server history*.

API: `GET /admin/logs` takes `limit`, `offset`, `q`, `host`, `window` and `prefix`.
