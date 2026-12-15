---
title: Hosts — secure, insecure, unprovisioned
section: Fleet operations
order: 310
summary: The Hosts list and detail page: filters, registering a host, online status, the insecure approval queue and pruning.
sources: api/src/routes/admin/hosts/index.ts, api/src/routes/auth/index.ts, api/src/routes/communicator.ts, api/src/routes/admin/overview/index.ts, api/src/routes/admin/settings/index.ts, api/src/services/host-management.ts, api/src/services/host-auth.ts, api/src/services/insecure-window.ts, api/src/services/insecure-window-admin.ts, api/src/services/insecure-fleet-window.ts, api/src/ops/insecure-fleet-window-worker.ts, api/src/security/route-capabilities.ts, api/src/db/schema.ts, frontend/src/routes/hosts/+page.svelte, frontend/src/routes/hosts/[id]/+page.svelte, frontend/src/lib/components/hosts/HostsFilters.svelte, frontend/src/lib/components/hosts/hostsListState.svelte.ts, frontend/src/lib/components/hosts/HostsActions.svelte, frontend/src/lib/components/hosts/detail/HostAttention.svelte, frontend/src/lib/components/hosts/hostAttention.ts, frontend/src/lib/components/hosts/hostEngineInfo.ts, frontend/src/lib/components/hosts/EngineChips.svelte, frontend/src/lib/components/hosts/InsecureApprovalsDialog.svelte, frontend/src/lib/components/hosts/InsecureApprovalsAutoPopup.svelte, frontend/src/lib/stores/insecure-resolutions.ts, frontend/src/lib/api/hosts.ts
---

# Hosts — secure, insecure, unprovisioned

A *host* is any machine running `cdx`, `clx`, or `cgx` (see [Grok Build](cgx)) under your orchestrator. The Hosts page at `/hosts` shows the full fleet and provides a status filter plus attribute filters to narrow the view. Detail pages live at `/hosts/[id]`. The list and detail JSON are served by `api/src/routes/admin/overview/index.ts` (`GET /admin/hosts`, `GET /admin/hosts/{id}/detail`); host mutations (register, toggles, overrides, insecure windows, approvals) are handled by `api/src/routes/admin/hosts/index.ts`.

## The filter chips

The host list is narrowed by a segmented status filter and a **More filters** menu — no separate backend queries back them. All filtering runs client-side over a single result set from `GET /admin/hosts` (the dedicated fleet-listing endpoint; `GET /admin/overview` is a separate endpoint that feeds the Overview page, not this list). The status filter shows a count on each segment:

- **All hosts** — the full fleet, unfiltered.
- **Online** — hosts whose computed status is "online" (see *Online status* below).
- **Offline** — hosts whose computed status is "offline".
- **Needs attention** — hosts with a call to action in their *Needs attention* list (see *Host detail page* below). There are exactly two: a waiting access request (button **Review request**) and a host that was never contacted (**Not installed yet**: "Run the install command on the machine", button **Show install command**, which opens the install dialog). Anything that repairs itself on the host's next run or update is not counted: an offline host and open access show in the Status column, and credentials and versions are plain information on the host page. The count, the sort and the status filter use the same definition, and a host with nothing to do shows an empty cell. **Offline** stays a status filter of its own.

The **More filters** menu holds attribute filters that can be combined with each other and with the status filter (a host must match every ticked one); the menu shows how many are active:

- **Priority hosts** (`vip`) — hosts with the VIP flag set (usage limits only warn; while System Spawn is on, their agents may register new hosts).
- **Allows IP changes** (`roaming`) — hosts with IP re-binding enabled.
- **Trusted hosts** (`secure`) — hosts where `secure = true`.
- **Untrusted hosts** (`insecure`) — hosts where `secure = false`.
- **No credentials yet** (`unprovisioned`) — hosts where an engine that is switched on fleet-wide has no canonical credential yet. An engine switched off fleet-wide is suspended and not counted. Usually a host that registered but never completed its first sync — but a host whose auth was cleared also lands here until it re-syncs.

A debounced search box (**Search hosts**; it matches hostname, host id, IP address, the Codex/Claude/Grok/Kimi version each host runs and the version it is pinned to, and status) sits above the table. The table columns are **Name**, **Status**, **Needs attention**, **Engines**, and **Last contact**; Name, Needs attention, and Last contact sort. **Engines** lists plain engine names (a fleet-disabled engine is left out); the version and readiness detail is in each name's label and tooltip. A host with remote sessions has its daemon on a grey line of its own below the names ("Daemon · Ready", "Daemon · Busy"); only **Unavailable**, which you have to fix, is red. Open access shows in the Status column as grey words ("Open access · 5h 0m"), not as a badge; on a phone it is a line of its own under the hostname. Filtering is entirely client-side, and the status, attribute, search, and sort choices are kept in the URL.

> Note: `GET /admin/hosts/insecure` is a separate endpoint used exclusively by the access box (insecure access approvals) — it is not the backing query for the Untrusted hosts filter.

## Header buttons

The host list page header carries:

- **Add host** — the primary button; opens the *New host* slide-in sheet for full registration (also bound to the `n` shortcut and to `?add=1`). The installer command is copied automatically after registration. The old `/hosts/new` URL redirects to `/hosts?add=1`.
- **▾** next to Add host — a menu with **Add host** and **Quick VM**, which opens the *Quick VM* dialog for a minimal-input registration. The installer command is copied automatically after provisioning.
- **More** — a menu with **Review access** (the access box described under *The insecure approval queue* below, reachable whether or not a request is waiting). The dialog also opens automatically when the URL contains `?insecure=1` (on its Requests tab) or `?insecure=fleet` (on its Windows tab, at the fleet window card with **Close now**; the top bar's **Fleet open until …** chip uses it) and when a new request arrives over the live feed, and a host with a waiting request shows a **Review request** button in its Needs attention cell.

The old header **Insecure access** badge button is gone; open windows show as a countdown next to a host's status instead. Under the host list, **Host agent protocol** is a quiet line with the protocol level the host agents speak and the minimum; open it for the counts per level (diagnostics only, nothing to set, and the server never blocks a host for being behind). There are no chord keyboard shortcuts for host navigation. Keyboard access is through the Cmd-K command palette and single-key shortcuts (`?`, `/`, `n`, Escape) only.

## Registering a host

`POST /admin/hosts/register` creates the host row and returns an install token. It carries the `hosts.security_transition` capability — owner and admin only — because reusing an FQDN through the API rotates the host key and generation-fences live Agent Messaging work. The console sends `create_only`, so a known name is refused instead. `POST /admin/hosts/quick-register` is the abbreviated form used by *Quick VM* and needs only `hosts.manage`, which a `fleet_operator` also holds.

Full registration inputs (`POST /admin/hosts/register`):

- `fqdn` — the canonical hostname to assign.
- `secure` — `true` for a normal host; `false` to open it insecure-by-default with a grace window.
- `vip` — mark host as a priority host (VIP) on creation: usage limits only warn, and while the fleet's System Spawn switch is on its agents may register new hosts.
- `temporary` — flag the host as temporary.
- `curl_insecure` — enable curl-insecure probe (Skip TLS check) on creation.
- `reverse_dns_mode` — initial reverse-DNS mode.
- `engines` — array of `codex` / `claude` / `grok` the host will run; any nonempty combination is accepted. Defaults come from `DEFAULT_HOST_ENGINES`.
- `duration_minutes` — if insecure on registration, the length of the grace window in minutes (clamped to MIN=0 / MAX=480).

In the *New host* sheet these appear as **Hostname (FQDN)**, an **Options** group (**Trusted**, **Skip TLS verification**, **Temporary**, **Priority host (VIP)**, **Remote sessions (Linux service)**), and an **Engines** group (one card per engine that is switched on). One line under the engines says which keys toggle the options.

**A hostname that already exists** is refused: the sheet and the setup wizard notice the name as you type (case, surrounding spaces and a trailing dot do not matter), say it is already registered with an **Open host** link, and keep **Register host** disabled. The server refuses it too (`409 host_fqdn_conflict`), so a list that is not up to date changes nothing. To give an existing host a new key, open it and use **Renew key…** at the end of its page: you type the hostname, the old key stops working at once, and the install command dialog opens with the new command. Every other setting of the host stays. This is also the way out when **Reinstall…** reports that the stored key cannot be read.

Quick registration inputs (`POST /admin/hosts/quick-register`): `engines` and `duration_minutes` only.

Both responses contain an install URL. Until the host completes its first sync it appears under the *No credentials yet* filter (More filters).

## Online status

Online means connected now: the API requires a communicator connection or an agent heartbeat less than **45 seconds** old. The browser ages that evidence between refreshes, including when it loses its connection to the API. A daily cron run, an administrative setting change or a provider token refresh does not make a host online.

**Last contact** is the last successful authenticated request from the host. It can be recent even when no communicator or agent is currently connected. Missing provider credentials are plain information in the host page's *Engines* section and the **No credentials yet** filter, never a warning.

## Host detail page

Visiting `/hosts/[id]` (click a row) loads the detail view. Page data is fetched from `GET /admin/hosts/{id}/detail`.

### Header and status

The page title is the hostname. While the host is *Not installed yet*, the install command is the one button in **Needs attention**, **Show install command**; the header has no second one. For a host that was seen the header has a plain **Reinstall…** button. Either one generates a one-time installer via `POST /admin/hosts/{id}/installer` and shows the URL and command with copy buttons; **Create a new one** replaces it. The current **Skip TLS check** (`curl_insecure`) value is included so the copied command reflects the visible setting. Under the title a status pill shows the connection state (Online / Offline, see *Online status*) next to **Last contact**, from `last_contact_at`, the latest successful authenticated host request.

### Needs attention block

The first block on the page lists the calls to action for this host, each with a button. There are exactly two, derived client-side from fields already in the host payload:

- an access request is waiting (**Review request** opens the access dialog);
- the host was never contacted: "Run the install command on the machine" (**Show install command** gets a fresh install command).

With nothing to do it reads "Nothing needs attention." An offline host, open access, credentials that are missing, stale or partial, a CLI or host agent (`cxx`) that is not at the target version or differs between engines, and an engine switched off fleet-wide repair themselves or are shown elsewhere: they are never warnings and never counted. The *Engines* section lists the credential and version facts as plain text beneath the toggles, and the *Access* section keeps **Close now** for an open window.

### Engines, access, and advanced controls

Below that, two sections sit side by side.

**Engines** has an on/off switch per engine (Codex, Claude, Grok, Kimi) with its installed version beside the fleet target (or the host's pin) and, when none has arrived, "No credentials yet" as a note (`POST /admin/hosts/{id}/engines`). A switch is disabled when it is the host's only remaining engine. Turning an engine on is one click. Turning one off asks first, because it acts now: that engine's queued messages, open conversations and conferences on this host end at once. Any change to the engines also voids install commands issued before it. An engine switched off fleet-wide (**Engines → Engine master switches**) cannot be added to a host — here, in the new-host form or Quick VM — and the server refuses it with `409 engine_disabled`; a host that already carries it keeps it, badged as disabled fleet-wide, and its wrapper refuses to launch that engine until it is switched back on. The host itself starts or stops running an engine on its next `cdx` / `clx` / `cgx` / `ckx` run or scheduled maintenance tick.

**Access** has the **Trusted host** switch (`secure`: a trusted host may fetch credentials at any time; an untrusted one only while its access is open). Turning trust on asks once; taking it away is one click. For an untrusted host or while access is open, an **Access** row shows whether it is open (it closes by itself, with a countdown) or closed, with **Extend** and **Close now** while open, or **Open access** otherwise (each asks for a duration of at least 1 minute, starts from the length stored for this host and shows the time it will end). While the fleet-wide window is open the server will not close one host, so **Close now** gives way to "Open for all hosts until …" and a **Review access** button.

**Agent instructions** holds optional extra rules for agents on this host only (`hosts.agents_extra`; read with `hosts.read`, saved with `hosts.manage` through `/admin/hosts/{id}/agents-extra`). The text is appended at the very end of the document this host is served, for every engine (Codex `AGENTS.md`, Claude `CLAUDE.md`, Grok `AGENTS.md`), under `## Host-specific instructions (<fqdn>)`, after the managed blocks and regardless of the generation mode. It is trimmed and limited to 32 KiB (the field counts bytes against that cap); **Save instructions** stores it, **Reset** discards the draft, and **Clear instructions** (with a confirmation; disabled while there are unsaved edits) removes it, as does saving blank text. A change alters the served document's digest, so the host rewrites its file on its next sync or launch; no wrapper update is needed, and hosts without instructions keep a byte-identical document. The Agent rules previews for this host include the section. If the text changed elsewhere while you edit, the draft is kept and **Reset** loads the current version. The audit entry `admin.host.agents_extra` records only size and SHA-256, not the text.

**Network** is its own collapsed section right after Engines and Access, because it is the first place to look when a host fails to connect; it opens by itself only while the host is offline (a deliberate **Skip TLS check** shows in its summary instead). It holds **Allow IP changes** (roaming), **Skip TLS check** (curl insecure), **Reverse DNS lookup** (a tri-state control: Fleet default, which names what the fleet currently does, / Always / Never), and **Release IP binding**, which clears both `ip4` and `ip6` (`POST /admin/hosts/{id}/release-ip-binding`) so the next successful auth re-binds; it is a clearing action, not an editable address field.

**Command output filtering** (RTK) follows below as a collapsed one-line block (it normally inherits the fleet default, and it lists only the engines this host runs). **Overrides, integrations and remote sessions** is collapsed by default and opens by itself when the host carries per-host exceptions. It contains:

- **Per-host exceptions** (host overrides) — per-engine **Version** (showing the fleet target while there is no pin), **Model**, and **Reasoning effort** overrides (Claude has Version and Model, plus a **Clear override** row while an older reasoning-effort pin is still stored). There is no per-host agent rules pin any more (the fleet lock and the host's **Agent instructions** cover it); a pin set earlier still applies and is listed with **Clear** until you clear it. An override kept for an engine the host no longer runs is listed on its own line with **Clear**, and the count in the summary is the number of values shown.
- **Fleet behaviour and integrations** — **Priority host (VIP)**: usage limits only warn, and while the fleet's System Spawn switch is on (**Settings → Hosts → Let agents set up new hosts**) the host's agents may register new hosts; the toggle says so and links the setting while it is on. Turning it on asks for confirmation and needs `hosts.security_transition`; turning it off does not. Then **Update automatically** (auto-update: Fleet default, which names what the fleet currently does, / Always / Never, so a host pinned once can be handed back), **Try new host-agent versions early** (the `cxx` rollout canary), and **BrowserOS MCP**.
- **Remote sessions** and **Connection** (the CoCo communicator) panels. Remote sessions states the daemon and spells out its slots in use, any reasons and its last contact.

Below Advanced, **Delete host** removes the host via `DELETE /admin/hosts/{id}` after a confirmation.

Every mutation names a capability. Deleting a host, renewing its key, toggling its engines, flipping **Trusted host** (`secure`) and turning **Priority host (VIP)** on are `hosts.security_transition` (owner/admin); the open-access buttons are `hosts.activate_insecure` (owner, admin, fleet operator, trusted user); everything else on this page is `hosts.manage` (owner, admin, fleet operator). A section whose controls a role may not use is disabled and says "Read only. Changing this needs `<capability>`"; **Add host** and **Quick VM** are not offered at all to a role that cannot register or create a host (on the Hosts page, the Overview header, the command palette and the `N` shortcut).

### Full mutations reference

| Action | Endpoint |
|--------|----------|
| Delete host | `DELETE /admin/hosts/{id}` |
| Release IP binding | `POST /admin/hosts/{id}/release-ip-binding` |
| Toggle roaming | `POST /admin/hosts/{id}/roaming` |
| Mark secure / insecure | `POST /admin/hosts/{id}/secure` |
| Toggle VIP | `POST /admin/hosts/{id}/vip` |
| Override auto-update | `POST /admin/hosts/{id}/auto-update` |
| Enable insecure window | `POST /admin/hosts/{id}/insecure/enable` |
| Disable insecure window | `POST /admin/hosts/{id}/insecure/disable` |
| Set per-host model (including `grok_model_override` / `grok_reasoning_effort_override`) | `POST /admin/hosts/{id}/model` |
| Pin Codex version | `POST /admin/hosts/{id}/codex-version` |
| Pin Claude version | `POST /admin/hosts/{id}/claude-version` |
| Pin Grok version | `POST /admin/hosts/{id}/grok-version` |
| Clear an agent rules pin set earlier (API only sets one) | `POST /admin/hosts/{id}/agents-version` |
| Set reverse-DNS mode | `POST /admin/hosts/{id}/reverse-dns` |
| Toggle engine (codex/claude/grok/kimi) | `POST /admin/hosts/{id}/engines` |
| Toggle BrowserOS MCP | `POST /admin/hosts/{id}/browseros-mcp` |
| Toggle curl-insecure probe | `POST /admin/hosts/{id}/curl-insecure` |
| Mint installer (Show install command, Reinstall…) | `POST /admin/hosts/{id}/installer` |
| Renew key (Renew key…) | `POST /admin/hosts/{id}/rotate-key` |

## The insecure approval queue

When an insecure host is outside its grace window and tries to pull auth, `host-auth.ts` withholds the payload and creates a row in `insecure_auth_requests`, recording the caller's IP. An interactive `cdx`/`clx` then parks on its approval box and re-polls every five seconds; each poll is a heartbeat that stamps the row's `updated_at`. The queue is visible in the access box (`InsecureApprovalsDialog`; it is titled *Access requests* or names the asking host in the request view, and *Insecure access* in the full view), opened from *More → Review access* on the host list, from a host's **Review** button, from the amber alert at the top of the left-hand navigation (shown on every page while approvals are pending), from the Overview page's Needs you list (where the only request can be answered in place), or automatically. `InsecureApprovalsAutoPopup` opens it on its own only for requests someone is waiting on (`live`: the host polled again after asking), so a one-shot headless call never pops it; it then plays a short synthesized beep (880 Hz, at most once per two seconds; browser autoplay rules still apply) and — if you enabled browser notifications from the link inside the dialog — fires a desktop notification so a background tab still hears the request. The pending list itself is `GET /admin/insecure-approvals/pending`, polled every 10 seconds while anything is pending (30 seconds otherwise), also in a background tab, re-fetched on focus and on every insecure WebSocket event.

**Only attended traffic asks.** Since 2026-11-05 a request is opened only when someone could be waiting for it: a launch, or an explicit `sync`. Unattended traffic is admitted while the host window, a matching domain allow or the fleet window is open, exactly like attended traffic; with all of them closed it is refused with `423 insecure_pending` **without** creating an approval request, a popup or a companion push. Unattended means a running session's lease heartbeat (`/auth/sessions/heartbeat`, for every wrapper version) and the communicator's own scheduled auth and content resyncs, which cxx 0.9.167 and later mark with the `X-Cxx-Unattended: 1` header on `/auth`, `/auth/sessions`, `/sync/status` and `/sync/bootstrap`. Older wrappers still send their scheduled resyncs unmarked, so a host whose session outlives its window can keep raising requests until it updates. An insecure host's communicator also stays connected when its window closes; the window still gates its routes, so nightly updates keep working.

Besides this dialog, a paired Android companion (its **Authorizations** tab) and the KDE Plasma 6 panel widget (`plasmoid/`, paired the same way) can approve or deny requests and extend or close windows; both need `hosts.activate_insecure`.

The dialog has two views. The one that opens itself is the **request view**: one card per host with a live dot (green while the wrapper is waiting), the IP, how long ago it asked, a countdown and a draining bar to the automatic deny, and **Approve for 8 hours**, **Allow \*.domain** (a popover with the duration and a **Never expires** switch), and **Deny access** (it asks first, with a confirm button of the same words). With exactly one request on screen, `Enter` approves and `D` denies; with several, **Approve all** approves each in turn. **Manage access** switches to the full view; the host-list buttons open that full view directly, with **Requests**, **Windows** (the fleet-wide window controls described below, then every open host window with **Extend** and **Close**, plus **Extend all** / **Disable all**), and **Domains** (each allow with a countdown or *Never expires*, and **Revoke**) tabs.

Requests that no longer need a decision are retired server-side — when the queue is read, when the host polls, and every 10 seconds by the insecure worker: after five minutes unanswered (`denied`, reason `timeout`, starts the 60-second deny cooldown), after 30 seconds without a heartbeat (`expired`, reason `abandoned`, no cooldown — a rerun simply opens a fresh request), or when the host was deleted, made secure, or already let in (`expired`, reason `superseded`). Resolving a row is visible: an approved, denied, domain-allowed, auto-allowed, timed-out, abandoned, or superseded row fades to a labelled shadow for 1.6 seconds and slides out, whether the resolution came from your click, another operator's tab, a domain sweep, the fleet window, or the server. A row past its deadline greys out locally even before the refetch lands, and approving one the server already settled shows *No longer pending* rather than an error. A dialog that opened itself closes again only once the last shadow has cleared and nobody is waiting; one you opened, or switched to the full view, stays open.

Review endpoints:

- `GET /admin/insecure-approvals/pending` — list pending approvals.
- `POST /admin/insecure-approvals/{id}/approve` — approve and release auth. Optional `duration_minutes`; the default is **480 (8h)**, the same grant the fleet window hands out, not the host's 10-minute sliding default. The chosen length is also written to `insecure_window_minutes`, so later slides in `enforce()` keep it.
- `POST /admin/insecure-approvals/{id}/deny` — deny and log.
- `POST /admin/insecure-approvals/{id}/allow-domain` — add the requester's domain to the trusted list. Also resolves **every other pending request whose host falls under that domain** (returned as `cleared_request_ids`), because `enforce()` would now admit them without a prompt. Optional `duration_minutes` (default 480), or `permanent: true` for an allow with no expiry that survives a restart — still cleared by *Disable all*.
- `POST /admin/insecure-domain-allows/{id}/revoke` — reverse a previous domain allow.
- `POST /admin/hosts/insecure/extend` — re-extend the active window for every currently-open insecure host by its stored `insecure_window_minutes` (falls back to 60 if unset, clamped to 5–1440).
- `POST /admin/hosts/insecure/disable-all` — close every insecure window at once. Also expires active domain allows and retracts the fleet window, since either one would otherwise re-open the hosts on their next poll.
- `POST /admin/hosts/insecure/window` — open the fleet-wide window ("work hours"): optional `duration_minutes` (5–1440, default 480). Every insecure host is auto-allowed until the deadline, and the pending approval queue is resolved as approved. Re-opening replaces the deadline rather than extending it.
- `POST /admin/hosts/insecure/window/close` — close it. Closing — by this route, by *Disable all*, or when the deadline passes — clears every insecure host's window and grace and pulls active domain allows back to now (the rows survive unrevoked, so they can be re-armed).

## Pruning stale hosts

`POST /admin/prune-policy` sets `inactivity_window_days` (0–60, default 30) under *Settings → Hosts → Host lifecycle* (`/settings#hosts`). A shorter window, or turning it on from 0, asks first and lists the hosts it removes at once (`POST /admin/prune-policy/preview`). Cleanup runs when a host's prune deadline falls due (server retention worker) and whenever the admin host list loads. `0` disables inactivity cleanup only: expired temporary hosts and records never provisioned after 30 minutes without activity still expire. Valid authenticated contacts renew temporary hosts for two hours; expired credentials cannot renew themselves. The host page says when a host will be removed: always for a temporary host, with **Keep host** to stop the two-hour expiry; for a host never installed; and for an offline host once less than seven days remain. Cleanup rechecks each host in one owner command, so a contact that arrives first wins, revokes its installer tokens, removes host metadata and emits `host.pruned`. Canonical provider accounts remain intact.

## Source references

- `api/src/routes/admin/hosts/index.ts` — every `/admin/hosts/*` mutation, insecure approvals
- `api/src/routes/admin/overview/index.ts` — `GET /admin/hosts` (fleet list), `GET /admin/hosts/{id}/detail`, `GET /admin/hosts/insecure`, `POST /admin/hosts/insecure/extend`, `POST /admin/hosts/insecure/disable-all`
- `api/src/services/insecure-fleet-window.ts` — the fleet-wide window: its `versions` key, the stamp, and the close sweep
- `api/src/ops/insecure-fleet-window-worker.ts` — closes the fleet window when its deadline passes
- `api/src/routes/admin/settings/index.ts` — `POST /admin/prune-policy`
- `api/src/services/host-auth.ts` — `authenticate`, IP binding, `pruneInactiveHosts`
- `api/src/services/host-management.ts` — registration, mutations, insecure-window clamps
- `api/src/services/insecure-window-admin.ts` — approval helpers, the 480-minute approval grant, the five-minute pending TTL, the domain sweep
- `api/src/security/route-capabilities.ts` — which capability each host route carries
- `api/src/db/schema.ts` — `hosts`, `insecure_auth_requests`, `insecure_domain_allows`
- `frontend/src/routes/hosts/+page.svelte`, `frontend/src/lib/components/hosts/HostsFilters.svelte`, `frontend/src/lib/components/hosts/HostsActions.svelte`, `frontend/src/lib/components/hosts/hostsListState.svelte.ts` — list page, header actions, status and attribute filters
- `frontend/src/routes/hosts/[id]/+page.svelte`, `frontend/src/lib/components/hosts/detail/HostAttention.svelte`, `frontend/src/lib/components/hosts/hostAttention.ts`, `frontend/src/lib/api/hosts.ts` — detail page controls, the Needs attention block, and their mutations
- `frontend/src/lib/components/hosts/InsecureApprovalsDialog.svelte`, `frontend/src/lib/components/hosts/InsecureApprovalsAutoPopup.svelte`, `frontend/src/lib/stores/insecure-resolutions.ts` — the insecure access dialog, its auto-open/beep/notification behaviour, and the resolved-row shadows

## Kimi Code

Select Kimi Code (hotkey **8**) to install `ckx` and the managed `kimi` command. Remote sessions selection uses **9**. Host exceptions support a Kimi version, model and reasoning-effort override. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
