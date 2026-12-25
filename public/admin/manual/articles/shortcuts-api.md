---
title: Keyboard shortcuts and API reference
section: Integrations and reference
order: 520
summary: Keyboard shortcuts, the command palette and the inference API surfaces with their keys and routing.
sources: api/src/routes/v1/index.ts, api/src/routes/anthropic-v1/index.ts, api/src/routes/grok-v1/index.ts, api/src/routes/health.ts, api/src/routes/admin/keys/openai.ts, api/src/routes/admin/keys/claude.ts, api/src/services/api-surfaces.ts, api/src/services/gateway-backends.ts, api/src/services/openai-keys.ts, api/src/routes/admin/keys/gateway-keys.ts, api/src/routes/admin/provider-keys/index.ts, api/src/services/provider-api-keys.ts, api/src/services/gateway-upstream/failover.ts, frontend/src/routes/(access)/api-keys/+page.svelte, frontend/src/lib/components/api-keys/GatewayKeysPanel.svelte, frontend/src/lib/components/api-keys/BackendSheet.svelte, frontend/src/lib/components/api-keys/gateway-model.ts, frontend/src/lib/components/api-keys/ApiCards.svelte, frontend/src/lib/components/api-keys/NewKeyDialog.svelte, frontend/src/lib/components/provider-keys/ProviderKeysPanel.svelte, frontend/src/lib/components/provider-keys/ProviderKeyTable.svelte, frontend/src/lib/components/provider-keys/CreditCell.svelte, frontend/src/lib/components/provider-keys/CreditCorrectionDialog.svelte, frontend/src/lib/components/api-keys/tabs.ts, api/src/services/provider-credit/pricing.ts, api/src/services/gateway-upstream/meter.ts, api/src/services/api-key-routing.ts, frontend/src/lib/components/provider-keys/ProviderKeyDialog.svelte, frontend/src/routes/setup/+page.svelte, frontend/src/lib/utils/shortcuts.ts, frontend/src/routes/+layout.svelte, frontend/src/lib/components/shortcuts/ShortcutsModal.svelte, frontend/src/lib/components/command-palette/commands.ts, docs/interface-api.md
---

Keyboard shortcuts, the API key controls, and a pointer to the full API route reference. Pulled from the code as of this manual's verified date.

## Keyboard shortcuts

Shortcuts are bound globally in `frontend/src/routes/+layout.svelte` via `bindGlobalShortcuts()` (`frontend/src/lib/utils/shortcuts.ts`); the help overlay is `frontend/src/lib/components/shortcuts/ShortcutsModal.svelte`. The old chord/rail-group navigation (`h a`, `l c`, `s g`, …) is gone — a Cmd-K command palette replaced it.

Single-key shortcuts pause while typing in an editable target (`input`, `textarea`, `select`, or `contenteditable`) — except `Esc`, which always fires regardless of focus. `Ctrl`/`Cmd`+`K` is wired by a separate global listener and is **not** suppressed while typing.

| Key | Action |
|-----|--------|
| `Ctrl`/`Cmd` + `K` | Open/close the command palette |
| `/` | Open the command palette (same as `Ctrl`/`Cmd` + `K`) |
| `n` | New host — opens the "New host" sheet on `/hosts` |
| `?` | Show the keyboard-shortcuts help modal |
| `c` | Open or close Chatty (when Chatty is available to you) |
| `Esc` | Close the command palette (dialog-based overlays also close on `Esc` via their own handling) |

The command palette groups results as Recent, Hosts, Navigation, Actions, Projects, Library, People, and Theme & session. It searches every sidebar destination, including Engines, Settings, Agent rules, and the coordination tools, plus Activity and Account deep links (searching Logs still finds Activity). Destination descriptions explain where each result leads; searching either **Codex** or **Claude** finds shared engine controls. Quick actions include New host, Quick VM, New project, New API key, Open shortcuts, Sign out, and theme switching.

Use the arrow keys to select a result, `Enter` to open it, and `Esc` to close. Fleet results load while navigation remains available. The footer reports when search is in progress or a source is unavailable; a query with no results offers suggestions for a new search.

## API Keys

### Overview

API keys grant programmatic access to the OpenAI-compatible, Anthropic-compatible, and Grok gateway endpoints. All four key types are stored in the single `openai_api_keys` database table; the `engine` column (`codex` for OpenAI-compat, `claude` for Anthropic-compat, `grok` for the Grok gateway) distinguishes them. The admin list endpoints filter by engine: `GET /admin/openai/keys` returns only `engine=codex` rows; `GET /admin/claude/keys` returns only `engine=claude` rows; `GET /admin/grok/keys` returns only `engine=grok` rows.

Key prefixes differ by engine:

| Engine | Prefix | Endpoints |
|--------|--------|-----------|
| OpenAI-compat (Codex) | `sk-cdx-` | `/v1/*` |
| Anthropic-compat (Claude) | `sk-ant-` | `/anthropic/v1/*` |
| Grok gateway (Grok) | `sk-cgx-` | `/grok/v1/*` |

`sk-cgx-` keys are orchestrator gateway keys, not xAI API keys; see [Grok Build](cgx).

> **Critical:** The plaintext key is returned **once only**, in the `{ key, record }` response body at creation time. It is never retrievable again. If you lose it, revoke the key and issue a new one.

### API keys (Access page)

Open **Access & Settings** in the admin sidebar (or jump there via the `Ctrl`/`Cmd`+`K` command palette) and choose **API keys** (`/api-keys`; the old `/access#api-keys` URL redirects there). The page has a tab per job, and one per provider, kept in the URL so a link, a reload or **Back** lands on the same one:

| Tab | URL | What it holds |
|-----|-----|---------------|
| **Gateway keys** | `/api-keys` | The orchestrator's own keys that applications call the gateway APIs with, and each key's routing |
| **Routing** | `/api-keys?tab=routing` | One card per API with who answers it and its on/off switch, the settings of each subscription, and **All API traffic** |
| **OpenAI keys**, **Anthropic keys**, **xAI keys**, **Moonshot AI keys** | `/api-keys?tab=openai` (`anthropic`, `xai`, `moonshot`) | The API keys of that provider's accounts that a provider answer spends, with their monthly API credit. A provider whose engine is switched off has no tab |

Older links still work: `/provider-keys` and `?tab=provider-keys` open the provider tab of a `#provider-…` hash (OpenAI without one), and the anchors of the former **Configure** panel (`#exposed-apis`, `#claude-proxy`, `#service-availability`, …) open the Routing tab at that section.

The Gateway keys toolbar has a search box, an API filter (**All**, **OpenAI**, **Anthropic**, **Grok**, **Kimi Code**), compact endpoint rows with copy buttons and availability status, and a **New key** button. Choosing an API in the filter or an endpoint makes **New key** use that selection. Disabled APIs and disabled backends remain visible here.

### Who answers a request

Every API is answered in one of four ways, chosen per API on the Routing tab and, if needed, per key:

- **Subscription** — a subscription engine (Codex, Claude, Grok or Kimi Code) answers, on the fleet's subscription accounts. This is the default.
- **Provider API key** — the request goes unchanged to the API's own provider (OpenAI for `/v1`, Anthropic for `/anthropic/v1`, xAI for `/grok/v1`, Moonshot AI for `/kimi/v1`) with a key from the Provider keys tab, and is billed to that provider account. The default engine and model policy do not apply; the provider's own models, streaming and limits do. Without a usable provider key the API answers `503`.
- **Provider API key, then subscription** — as Provider API key, but when no provider key can take the request, the subscription engine answers it instead and spends subscription quota.
- **Monthly credit, then subscription** (OpenAI and Anthropic only) — only keys with monthly API credit left are used, the one that renews soonest first. When the credit of all of them is used up, by this server's estimate or because the provider refuses, the subscription engine answers until a credit renews. A key without a credit is never used, whatever is preferred or pinned. A request a subscription cannot answer (embeddings, files, batches, a code interpreter) then fails with `402 credit_used_up` and the renewal date instead of being billed.

A fallback happens only when no provider key could take the request (with **Monthly credit, then subscription**: no key with credit left): none is configured or usable, every key is cooling down after a 429, every key was refused (401, 403 or 429) or could not be reached, or the provider's engine is switched off. It never happens once the provider has answered (a 5xx or 529 included), after a header timeout or a lost connection, for embeddings, while **All API traffic** is off, or when the subscription route would refuse the request itself. After a fallback the subscription runs the provider's model id when its catalog has it, otherwise its default model; the response's `model` says what ran, and the response carries `x-gateway-source: emulated` and an `x-gateway-fallback` header. Settings a subscription does not know (`temperature`, `top_p`, `top_k`, on Grok and Kimi Code also the token limit) are left out and named in `x-gateway-ignored`; stop sequences still end the answer.

The API's own engine switch under **Engines → Engine master switches** gates both provider answers (Codex for `/v1`, Claude for `/anthropic/v1`, and so on). Choosing a provider answer needs the `keys.manage` capability.

### Routing tab

**Who answers your apps** — one card per API, backed by `GET /admin/api/surfaces`. An app needs two things: the address on the card and a key from the **Gateway keys** tab. The address decides which format the app speaks, not who answers.

| On the card | Meaning |
|--------|---------|
| Title | The API: **OpenAI API** (`/v1`), **Anthropic API** (`/anthropic/v1`), **Grok API** (`/grok/v1`, OpenAI format) or **Kimi Code API** (`/kimi/v1`, OpenAI format), and which apps it is for |
| On / Off | The API's own switch (`openai_api_disabled`, `claude_api_disabled`, `grok_api_disabled`, `kimi_api_disabled`); off returns `503 api_disabled` on that API only |
| Answered by | Who answers the gateway keys that follow this API, and what that costs: a subscription (covered by the plan, uses up its limit) or the provider's API key (charged to that account). Two steps read **First** and **Then**. If nobody can answer, the card says why, with a link to the fix. **Change** opens the editor |
| Address to enter in the app | The base URL (derived from the browser origin) with a copy button |
| Gateway keys | Active keys for that API; the link opens them in the list |

**Common questions** below the cards answers what usually comes up: which model answers, when a subscription takes over and what it cannot do.

**The editor for who answers** opens at the side, for an API here and for a gateway key in the key list. Nothing is saved until you press the button, and closing with changes asks first.

- **Follow the API** (gateway keys only): the key takes everything from its API, also when that changes. It cannot be chosen while nobody answers that API; the card says why.
- **Codex**, **Claude**, **Grok**, **Kimi Code**: that engine answers and spends its subscription quota, whatever the API. So an application that speaks OpenAI can be answered by Claude. An engine switched off under **Engines → Engine master switches** is not offered.
- **… API key**: requests go unchanged to the API's own provider and are billed to that account. **Provider key** picks **Any … key, in failover order**, or one stored key that is tried first, also ahead of keys with monthly credit left; the others still take over when it fails. **When to use a subscription** decides what happens after the keys: **Never** (such a request answers 503), **When no key can answer** or **When the monthly credit is used up**; the last two add a **Fallback engine**, the last one needs a usable key with a monthly credit. A provider answer needs at least one usable key. When a save starts billing, the button says so (**Save and bill …**).

A change applies to the next request, without a restart. For an API the engine needs `settings.manage` and the choice between subscription and provider key `keys.manage` (`POST /admin/api/surfaces/:surface` with `{backend}`, `POST /admin/api/surfaces/:surface/source` with `{source, fallback, provider_key_id}`). While an engine is switched off, keys on it answer `503 api_disabled` until it is on again or they are moved.

The backend decides whose subscription, model catalog and limits apply; the API keeps its URL, wire format, error shape and keys. Limits follow the backend: every engine streams, Grok and Kimi Code take no images, and no engine takes sampling controls on a request sent to the subscription directly; on the Anthropic API, Codex receives `system` as a leading transcript line and Grok never receives `max_tokens`; Codex reports no token usage. Client tools (Anthropic custom tools, OpenAI function tools) work on every subscription answer: the gateway describes them to the model, turns its calls back into `tool_use` blocks or `tool_calls`, and asks once more if a call comes back malformed (then 502 `tool_call_invalid`); your client runs the tools as usual. Server tools are refused on the subscription answer, with one exception, web search, also beside your own tools: the OpenAI API runs it on the Claude and Codex backends, and `/anthropic/v1/messages` on the Claude backend runs Anthropic's `web_search` server tool through Claude Code's own web search, on the subscription account (`max_uses` and domain lists are enforced; `user_location`, dynamic filtering and forced tool choice are refused; results carry title and URL but no encrypted content, page age or citations, so they cannot be replayed to Anthropic). With a provider API key every tool goes to the provider unchanged. `/models` lists the backend's models, and a request for a model id native to the API (e.g. `claude-*` on `/anthropic/v1`) that the backend does not serve runs on the backend's default model — the response's `model` field says which.

**Subscription settings** — one folded row per subscription (Claude, Grok, Kimi Code) with its standard model and the APIs it answers; only one is open at a time. The standard model answers when a request names no model, or one of the API's usual models that the subscription does not have. Grok and Kimi Code also have a switch per model. The settings apply on every API the subscription answers, a fallback included. Codex has none, and a switched-off engine has no row.

**All API traffic** — the master switch for all API traffic (`/admin/api/state`), at the bottom of the tab. It reads **API traffic: On** or **API traffic: Off**. Turning it off asks once: every route then answers 503, this console and sign-in included; only the switch's own route stays reachable for a session that is already signed in. Stay on the page: the switch still works there and turns traffic back on in one click. Opening another page, a reload or a new sign-in gets an error until then. If no signed-in page is left, run `bin/install.sh api-traffic on` on the server: it turns traffic back on without the console (`status` shows the current state). See [Install](/admin/manual/install) or `docs/INSTALL.md`.

### Provider key tabs

Each provider tab (**OpenAI keys**, **Anthropic keys**, **xAI keys**, **Moonshot AI keys**) holds the real API keys of that provider's accounts — not the orchestrator's own gateway keys: a pasted gateway key (`sk-cdx-`, `sk-ant-`, `sk-cgx-` or `sk-ckx-` followed by exactly 64 hex characters) is refused, while a real Anthropic `sk-ant-…` key is accepted. Providers never share a table. Each row shows the key's name (with **In use**, **Pinned** when an API or gateway key starts with it, and the key's first characters and last four), its status (**Active** or **Paused**, and the last verification: **Verified**, **Rejected**, **Unchecked** or **Check failed**), the monthly credit bar (OpenAI and Anthropic only) and when it was last used. The chevron opens the row's details: its place in the order, the endpoint (the provider default or a custom base URL), the verification reason, the last error, the credit cycle and the spend. A provider whose engine is switched off has no tab; a link to it says so and how many keys are kept.

**Monthly API credit.** ChatGPT and Claude plans can include a monthly API credit (for example $200) on an API key. Enter it on the key (**Monthly API credit**, in US dollars, and **Renews on day**, 1–31 at 00:00 UTC; a short month renews on its last day). The row then shows a bar such as "$143 of $200 left · resets 12 Dec". A key without a credit says **No monthly credit**.

- The amount left is an **estimate by this server**: the usage each answer reports (JSON and streamed), priced with a dated price table of the provider's list prices, from Anthropic messages and OpenAI chat completions, responses, completions and embeddings. A model missing from the table is priced at the provider's highest rate and named in the details. An answer whose usage cannot be read is counted as unmetered, so the spend is then a lower bound; an OpenAI chat stream without `stream_options.include_usage` is priced from the length of its text.
- Usage outside this gateway (other tools with the same key, batches, the provider console) is not seen. Keys of one organisation share one balance at the provider, which the estimate does not know. **Correct credit left…** in a key's actions replaces the estimate for the current cycle with what the provider console shows (left or spent); the correction is audited.
- When the provider refuses a request because the credit is used up (Anthropic: the credit balance is too low, OpenAI: `insufficient_quota`), the key is marked used up for the cycle and the next key takes the request. The credit's tooltip then shows what this server had estimated as spent at that moment and, when the cycle started at a renewal the server saw and was metered from then, how far the estimate was off. A cycle in which the credit was entered or corrected, or whose reset day was typed rather than seen, does not measure the estimate.
- Plans renew their credit on their own date, not always on the 1st. While a key is refused, the server tries it every 30 minutes with a tiny request (a few millionths of a dollar). As soon as the key works again, or an answer forwarded with it succeeds, a new cycle starts that day and **Renews on day** is set to that day. A credit that renews while it still has money left is not noticed; it counts as spent until the day set on the key.

**Order.** Keys with credit left go first, the one that renews soonest first, so the credit that expires soonest is spent first. Then keys without a credit, in your order, staying on the key that last answered. A key whose credit is used up is tried last, as a fallback, so requests still have a key while the estimate is wrong. An API set to **Monthly credit, then subscription** uses only the first group; its tab says how much credit is left in total, who answers now and when the next credit renews. Keys cooling down after a refusal go to the end.

- **Add key** adds a key to the tab's provider and asks for a name, the key, an optional base URL (https only, and private or reserved addresses are refused, unless the host is listed in `GATEWAY_UPSTREAM_PRIVATE_HOSTS`) and, for OpenAI and Anthropic, the optional monthly credit. The key is stored encrypted, never shown again and never sent to hosts. After saving, the dialog checks the key against the provider's models endpoint and shows the verdict; a key the provider accepts with limited rights is still verified, and endpoints it may not call answer with the provider's error.
- **Edit key** renames it, replaces the key value (leave the field empty to keep it), changes the base URL or the monthly credit (empty removes it). A new key or base URL is checked again.
- **Verify key** re-runs the check. **Pause key** takes a key out of the failover order without deleting it.
- The first key of the order is **In use**: every request goes to it first. When the provider refuses it (401, 403 or 429) or cannot be reached before the answer starts, the next usable key (active and not rejected) takes over; among keys without a credit it **stays in use**, even after the first key works again. Other provider errors are returned as they are.
- **Use this key first** makes any usable key, with or without a credit, the provider's **Preferred** key: requests go to it first, ahead of the credit order, while its credit lasts. A key without a credit is never put on hold: when the provider refuses it, the next key takes over for a few minutes and the preferred key is tried first again after that. When its credit is used up (by the estimate or because the provider refused it), the badge reads **Preferred, on hold** and the normal order applies by itself; once the credit renews, the key goes first again. **Stop using this key first** clears the choice. **Move up** and **Move down** change the order of the keys without a credit; keys with a credit otherwise go by reset date.
- **Delete key** names what changes: the next key taking over when it is the key in use, or, for the last usable key, that its API's requests fail with `503` (Provider API key) or are answered by the subscription instead (Provider API key, then subscription; for Monthly credit, then subscription already after the last key with credit left). A pinned key's pins are cleared with it: those APIs and gateway keys use any key in failover order again.

Reading the tab needs `auth.read_metadata`; every change needs `keys.manage`. `GET /admin/provider-keys` returns the lists with each key's `credit`, per-provider counts, each API's answer (`source`, `fallback`), the request order (`key_order`), the key in use (`current_key_id`) and the preferred key (`preferred_key_id`, `preferred_leads`); `PATCH /admin/provider-keys/:id` with `{"credit_cents":20000,"credit_reset_day":12}` sets a credit, `POST /admin/provider-keys/:id/credit` with `{"remaining_cents":…}` or `{"spent_cents":…}` corrects it, `POST /admin/provider-keys/preferred` with `{"provider":"anthropic","key_id":3}` chooses the preferred key (`"key_id":null` clears it), and `POST /admin/provider-keys/:id/current` chooses the key in use among keys without a credit. A key value is never part of any response.

### Gateway keys tab

**API filter** — **OpenAI** (`/v1`), **Anthropic** (`/anthropic/v1`), **Grok** (`/grok/v1`) and **Kimi Code** (`/kimi/v1`), next to **All**. Keys belong to the API, not the backend: rerouting an API never invalidates its keys, and a `sk-cdx-` key still only works on `/v1`. The active filter determines which API the **New key** button targets.

**Keys table** — lists the keys for the selected API (or all) with columns: Name, **API** (the API the key works on), **Answered by** (who answers it, and whether that is the key's **Own choice** or it **Follows API**; click it to edit), Active (toggle switch), Last used (relative time), Expires (date, "Never", or an "Expired" badge), and an actions menu. A key whose engine is switched off stays listed with a warning, so it can be moved to another engine: **Answer with …** below the warning opens the editor with an engine that is on already chosen; press **Save changes**.

**Set all to…** gives every listed key one backend. It works on what the list shows, so set the API filter or search first to move only some keys. Pick an engine or **Follow the API**, untick keys that should stay, and press **Set … keys to …**. Keys that engine already answers are not changed, and keys that would get no answer cannot be ticked. If a key is refused, the others stay changed, the reason is shown beside it, and pressing the button again tries only what is left. It changes keys, not the API's own backend (Routing tab), and needs `keys.manage`.

The actions menu of a key:

- **Edit key…** opens the same editor as a click on the backend: the key's name and its backend. The frontend is fixed; for another API, create a new key. A refusal (for example an engine switched off fleet-wide) stays in the editor. It needs `keys.manage` (`PATCH /admin/{openai|claude|grok|kimi}/keys/:id` with any of `name`, `backend_engine`, `source`, `fallback`, `provider_key_id`; `null` follows the API).
- **Revoke key** shows a *Revoke API key?* confirmation before permanently deleting the key.

### Creating a key

Click **New key** (or run "New API key" from the command palette). The dialog form has:

- **Name** — required text field
- **API** — OpenAI-compatible, Anthropic-compatible, Grok (OpenAI-compatible) or Kimi Code (OpenAI-compatible), preselected from the active filter; fixed once the key exists
- **Who answers** — **Follow the API** (preselected; an engine that is on instead when nobody answers that API), an engine, or the provider's **API key** with an optional fallback engine, exactly as in the backend editor
- **Expires** — toggle off for no expiry; toggle on to reveal a datetime picker

The connection preview shows the base URL and current availability before creation. On success, the wider dialog shows the full key, frontend, backend, expiration and availability, with individual copy buttons for the key, SDK base URL, models URL and generation URLs. Expand the curl example and replace its model placeholder with an ID from the models endpoint. Long values wrap; only the body scrolls when needed on small screens. Save the key before closing — the full key is shown only once.

A key created without a route (**Follow the API**, or an API call that omits the fields) follows its API. A key with its own backend keeps it when the API's changes. `POST /admin/{openai|claude|grok|kimi}/keys` accepts optional `backend_engine: codex|claude|grok|kimi`, optional `source: emulated|upstream` (Subscription or Provider API key; omitted follows the API) and optional `fallback: emulated` and `provider_key_id` (only with `source: upstream`); creation and list records return all four nullable values. Invalid assignments return 400 and disabled engines return 409.

## API routes

The route list lives in the repository documentation: `docs/interface-api.md` names every registered route with its auth, the capability it needs, request and response bodies, status codes, error envelopes and engine-specific rules. Tests hold it to the registered routes.

All `/admin/*` JSON endpoints require an authenticated admin session and name a capability in `api/src/security/route-capabilities.ts`; the public admin routes (login, password reset, the static bundle) are listed there with their reason. See [Roles and capabilities](/admin/manual/roles).

`/healthz` is a pure unauthenticated liveness probe. `/readyz` is unauthenticated but returns `503` with secret-free per-check detail until migrations, the runner, encrypted signer, wrapper matrix, and Public Base URL are ready. The runner check is the auth runner's own health, never a stored credential's verdict, so an expired login does not make `/readyz` fail.

### OpenAI- and Anthropic-compatible APIs

`/v1/*` handlers live in `api/src/routes/v1/index.ts`; `routes/index.ts` registers them next to the admin OpenAI key routes. It supports `chat/completions`, `responses`, `completions`, `models` (list and `models/:model`), plus CORS `OPTIONS` (`embeddings` returns `400 unsupported_endpoint` — the runner backend has no embeddings support).

`/anthropic/v1/*` handlers live in `api/src/routes/anthropic-v1/index.ts`; `routes/index.ts` registers them next to the admin Claude key routes. It supports `messages`, `messages/count_tokens`, `completions` and `complete` (deprecated but supported), `models` (list and `models/:model_id`), `responses` (non-streaming only), plus CORS `OPTIONS` (`embeddings` returns `501` — Anthropic has no embeddings API). Note the Anthropic-compat surface uses `messages`, not `chat/completions` — the two proxies are not path-symmetric.

`/grok/v1/*` is mounted by `api/src/routes/grok-v1/index.ts`, which registers the same `api/src/routes/v1/index.ts` handlers under the `/grok` prefix as the `grok` surface; by default it is served by the Grok backend with its model catalog and server-owned Grok subscription auth. It supports `chat/completions`, `responses`, `completions`, and `models` (list and `models/:model`); embeddings are unsupported. Text, model selection, and system instructions are accepted; streaming, tools, sampling, stop sequences, output-token caps, and image inputs are rejected with explicit 400 errors. A model disabled under API Access is left out of `/grok/v1/models` and rejected with 403 `model_disabled`. Errors use the OpenAI envelope.

Authentication uses a bearer token: `sk-cdx-…` keys for the OpenAI-compat surface, `sk-ant-…` keys for the Anthropic-compat surface, and `sk-cgx-…` keys (`Authorization: Bearer` only) for `/grok/v1`. Requests proxy through the shared runner with quota accounting; Grok subscription usage is fetched server-side and shown in Overview and Accounts; wrapper quota enforcement remains unavailable.

While a subscription answers, each surface is served by a backend engine chosen on **Access → API keys → Routing** (`versions` rows `api_surface_backend_openai|anthropic|grok`, read per request). `api/src/services/api-surfaces.ts` defines the surfaces and the routing; `api/src/services/gateway-backends.ts` builds each engine's backend (credential snapshot, verification bookkeeping, model catalog) once and shares it between surfaces. Keys and kill switches stay with the surface.

## Source references

- api/src/routes/admin/**/*.ts (every admin route: auth, hosts, settings, overview, users, config, keys, projects, manual)
- api/src/routes/v1/index.ts, anthropic-v1/index.ts (actual OpenAI-compat and Anthropic-compat handlers)
- api/src/routes/grok-v1/index.ts (mounts the `/v1` handlers under `/grok` for the Grok gateway)
- api/src/routes/health.ts (liveness/readiness probes)
- api/src/services/openai-keys.ts, api/src/routes/admin/keys/gateway-keys.ts (key prefixes, validation and auth)
- frontend/src/routes/(access)/api-keys/+page.svelte, frontend/src/lib/components/api-keys/GatewayKeysPanel.svelte, frontend/src/lib/components/api-keys/KeysList.svelte, frontend/src/lib/components/api-keys/BackendSheet.svelte, frontend/src/lib/components/api-keys/BackendPicker.svelte (the API keys page, its tabs and the backend editor)
- frontend/src/lib/components/api-keys/gateway-model.ts, frontend/src/lib/components/api-keys/ApiCards.svelte, frontend/src/lib/components/api-keys/NewKeyDialog.svelte (the APIs, who answers and the serving state)
- api/src/services/api-key-routing.ts (per-key routing and the key update)
- api/src/routes/admin/provider-keys/index.ts, api/src/services/provider-api-keys.ts (provider keys and the source switch)
- api/src/services/gateway-upstream/failover.ts (which provider answers move to the next key)
- frontend/src/lib/components/provider-keys/ProviderKeysPanel.svelte, frontend/src/lib/components/provider-keys/ProviderKeyDialog.svelte (provider key tabs), frontend/src/lib/components/provider-keys/CreditCell.svelte, api/src/services/provider-credit/ (monthly credit)
- frontend/src/lib/utils/shortcuts.ts (global single-key shortcut handler)
- frontend/src/routes/+layout.svelte (shortcut + Cmd-K wiring)
- frontend/src/lib/components/shortcuts/ShortcutsModal.svelte (shortcuts help modal)
- frontend/src/lib/components/command-palette/commands.ts (command palette registry)

## Kimi Code

Kimi Code has the OpenAI-shaped `/kimi/v1` surface and orchestrator keys prefixed `sk-ckx-`. It starts disabled; explicitly enable it under Routing after reviewing subscription gateway terms. Surface enablement and backend selection are independent of managed `ckx` launches. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
