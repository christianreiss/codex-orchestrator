---
title: Keyboard shortcuts and API reference
section: Reference
order: 820
summary: Keyboard shortcuts, the command palette and the inference API surfaces with their keys and routing.
sources: api/src/routes/v1/index.ts, api/src/routes/anthropic-v1/index.ts, api/src/routes/grok-v1/index.ts, api/src/routes/health.ts, api/src/routes/admin/keys/openai.ts, api/src/routes/admin/keys/claude.ts, api/src/services/api-surfaces.ts, api/src/services/gateway-backends.ts, api/src/services/openai-keys.ts, api/src/routes/admin/keys/gateway-keys.ts, api/src/routes/admin/provider-keys/index.ts, api/src/services/provider-api-keys.ts, api/src/services/gateway-upstream/failover.ts, frontend/src/routes/(access)/api-keys/+page.svelte, frontend/src/lib/components/api-keys/KeysList.svelte, frontend/src/lib/components/api-keys/RoutingPanel.svelte, frontend/src/lib/components/api-keys/BackendSheet.svelte, frontend/src/lib/components/api-keys/gateway-model.ts, frontend/src/lib/components/api-keys/NewKeyDialog.svelte, frontend/src/lib/components/provider-keys/ProviderKeysPanel.svelte, frontend/src/lib/components/provider-keys/ProviderGroup.svelte, frontend/src/lib/components/provider-keys/CreditCell.svelte, frontend/src/lib/components/provider-keys/CreditCorrectionDialog.svelte, frontend/src/lib/components/api-keys/tabs.ts, api/src/services/provider-credit/pricing.ts, api/src/services/gateway-upstream/meter.ts, api/src/services/api-key-routing.ts, frontend/src/lib/components/provider-keys/ProviderKeyDialog.svelte, frontend/src/routes/setup/+page.svelte, frontend/src/lib/utils/shortcuts.ts, frontend/src/routes/+layout.svelte, frontend/src/lib/components/shortcuts/ShortcutsModal.svelte, frontend/src/lib/components/command-palette/commands.ts, docs/interface-api.md
---

Keyboard shortcuts, the API key controls, and a pointer to the full API route reference. Pulled from the code as of this manual's verified date.

## Keyboard shortcuts

Shortcuts are bound globally in `frontend/src/routes/+layout.svelte` via `bindGlobalShortcuts()` (`frontend/src/lib/utils/shortcuts.ts`); the list behind `?` is `frontend/src/lib/components/shortcuts/ShortcutsModal.svelte`.

Single-key shortcuts pause while typing in an editable target (`input`, `textarea`, `select`, or `contenteditable`) and while a select, a menu or a dialog has the focus — except `Esc`, which always fires regardless of focus. `Ctrl`/`Cmd`+`K` and `Ctrl`/`Cmd`+`J` have listeners of their own and also work while you type.

| Key | Action |
|-----|--------|
| `Ctrl`/`Cmd` + `K` | Open or close the search |
| `Ctrl`/`Cmd` + `J` | Switch between console and [chat](chat), back to where you were (when the chat is available to you; not while a dialog is open) |
| `/` | Open the search |
| `n` | **Add host**: opens its sheet on `/hosts` |
| `c` | Ask Chatty: open or close it (when Chatty is available to you) |
| `?` | Show these keys |
| `Esc` | Close what is open |

**Search** (`Ctrl`/`Cmd` + `K`) opens with what you used last, the actions (Add host, New project, New API key, Sign out and others), every page, and the theme. Type to find more: hosts, projects, skills, people, and views inside pages such as **Settings / Retention** or **Engines / Claude client settings**. The best match comes first. Old names lead there too, so *logs* finds **Activity**.

Use the arrow keys to select a result, `Enter` to open it, and `Esc` to close. Pages and actions are there at once, results from the fleet follow; a line at the foot says when some could not be read. A role sees only what it may open.

## API keys

### Overview

An app needs two things to use AI through this server: an address and an **app key**. The address decides which format the app speaks, not who answers.

| API | Key prefix | Address | Format |
|-----|--------|-----------|---|
| OpenAI (`codex`) | `sk-cdx-` | `/v1/*` | OpenAI |
| Anthropic (`claude`) | `sk-ant-` | `/anthropic/v1/*` | Anthropic |
| Grok (`grok`) | `sk-cgx-` | `/grok/v1/*` | OpenAI |
| Kimi Code (`kimi`) | `sk-ckx-` | `/kimi/v1/*` | OpenAI |

App keys are this server's own keys, not keys of the providers. They are stored in one table, `openai_api_keys`; its `engine` column (in brackets above) names the API a key belongs to, and `GET /admin/{openai|claude|grok|kimi}/keys` returns only the keys of that API.

Agents can ask for an app key themselves. The request stands above the list on the **App keys** tab, under **Needs you** on the Overview and as a question with two buttons on your phone. **Allow…** opens the key as asked for; you can change its name, its expiry and, under **More options**, who answers. The key goes straight into **Secrets**, and the agent is told the name of the secret. **Decline…** takes an optional reason the agent reads. A request nobody answers expires after seven days. Revoking the key removes its secret too, unless you replaced its value.

When a key leaked or an agent found one lying around, it asks to **exchange** it. The request stands in the same places and names the key, its first characters, when it was last used and the reason. **Replace…** ends the old key at once and puts the new one in its place: name, who answers and every secret that held it stay. There is no overlap, so an app that still runs with the old key fails until it is restarted. Until you answer, and if you decline, the old key keeps working. If you revoke it yourself first, you can still allow the request; the agent then gets a new key of the same name.

> **Critical:** The plaintext key is returned **once only**, in the `{ key, record }` response body at creation time. It is never retrievable again. If you lose it, revoke the key and issue a new one.

### The API keys page

**Settings → API keys** (`/api-keys`) has three tabs. The URL keeps the tab, so a link, a reload or **Back** lands on the same one:

| Tab | URL | What it holds |
|-----|-----|---------------|
| **App keys** | `/api-keys` | The keys your apps use this server with |
| **Who answers** | `/api-keys?tab=routing` | Each API with its address, who answers there and its switch; the standard models; the switch for all API traffic |
| **Provider keys** | `/api-keys?tab=provider-keys` | Your own keys at OpenAI, Anthropic, xAI and Moonshot AI, spent only where a provider answers, with their monthly credit |

Older links still work: `/access#api-keys`, `/provider-keys` and the former tabs of the single providers (`?tab=openai`, `anthropic`, `xai`, `moonshot`) open the right tab, and the anchors of the former **Configure** panel (`#exposed-apis`, `#claude-proxy`, `#service-availability`, …) open **Who answers** at that section.

### Who answers a request

Every API is answered in one of four ways, chosen per API on the **Who answers** tab and, if needed, per app key:

- **A subscription**: Codex, Claude, Grok or Kimi Code answers, on the fleet's subscription accounts. This is the default.
- **The provider's API key**: the request goes unchanged to the API's own provider (OpenAI for `/v1`, Anthropic for `/anthropic/v1`, xAI for `/grok/v1`, Moonshot AI for `/kimi/v1`) with a key from the **Provider keys** tab, and is billed to that provider account. The standard model and the model switches do not apply; the provider's own models, streaming and limits do. Without a usable provider key the API answers `503`.
- **The provider's API key, then a subscription**: as before, but when no provider key can take the request, a subscription answers it instead and spends its quota.
- **Monthly credit, then a subscription** (OpenAI and Anthropic only): only keys with monthly API credit left are used, the one that renews soonest first. When the credit of all of them is used up, by this server's estimate or because the provider refuses, the subscription answers until a credit renews. A key without a credit is never used, whatever is preferred or pinned. A request a subscription cannot answer (embeddings, files, batches, a code interpreter) then fails with `402 credit_used_up` and the renewal date instead of being billed.

A fallback happens only when no provider key could take the request (with the monthly credit: no key with credit left): none is configured or usable, every key is cooling down after a 429, every key was refused (401, 403 or 429) or could not be reached, or the provider's engine is switched off. It never happens once the provider has answered (a 5xx or 529 included), after a header timeout or a lost connection, for embeddings, while all API traffic is off, or when the subscription route would refuse the request itself. After a fallback the subscription runs the provider's model id when its catalog has it, otherwise its standard model; the response's `model` says what ran, and the response carries `x-gateway-source: emulated` and an `x-gateway-fallback` header. Settings a subscription does not know (`temperature`, `top_p`, `top_k`, on Grok and Kimi Code also the token limit) are left out and named in `x-gateway-ignored`; stop sequences still end the answer.

A subscription follows the **effort** a request asks for (`reasoning_effort`, `reasoning.effort`, `output_config.effort`), as far as the model has that level; otherwise the model's default applies and `x-gateway-ignored` names the field. Kimi Code always uses its default. High levels can take minutes: up to ten per answer, so give the app a long timeout or let it stream.

With `stream: true` a Claude subscription sends its text **while it writes**. With tools, web search, a JSON format, on the Responses API and with the other engines the stream begins when the answer is finished.

The API's own engine switch under **Settings → Engines** gates both kinds of provider answers (Codex for `/v1`, Claude for `/anthropic/v1`, and so on). Choosing a provider answer needs the `keys.manage` capability.

### The Who answers tab

One row per API (`GET /admin/api/surfaces`): its address with a copy button, who answers there and what that costs, how many app keys use it, and its switch. Two steps read **First** and **Then**. If nobody can answer, the row says why and links to the fix.

- A click on the row opens the editor for who answers.
- The number of app keys leads to the **App keys** tab, narrowed to that API.
- The switch turns off this API only (`openai_api_disabled`, `claude_api_disabled`, `grok_api_disabled`, `kimi_api_disabled`): it then returns `503 api_disabled`.

**The editor** opens at the side, for an API here and for a key in the list of app keys. Nothing is saved until you press the button, and closing with changes asks first. Without `keys.manage` a key opens to look at only: who answers it, when it was last used, its requests and when it expires.

- **Follow the API** (app keys only): the key takes everything from its API, also when that changes. It cannot be chosen while nobody answers that API; the editor says why.
- **Codex**, **Claude**, **Grok**, **Kimi Code**: that subscription answers and spends its quota, whatever the API. So an app made for OpenAI can be answered by Claude. An engine switched off under **Settings → Engines** is not offered.
- **… API key**: requests go unchanged to the API's own provider and are billed to that account. **Provider key** picks **Any … key**, or one stored key that is tried first, also ahead of keys with monthly credit left; the others still take over when it fails. **A subscription takes over** decides what happens after the keys: **Never** (such a request answers 503), **When no key can answer** or **When the monthly credit is used up**; the last two add **Which subscription**, the last one needs a usable key with a monthly credit. A provider answer needs at least one usable key. When a save starts billing, the button says so (**Save and bill …**).

A change applies to the next request, without a restart. For an API the engine needs `settings.manage` and the choice between subscription and provider key `keys.manage` (`POST /admin/api/surfaces/:surface` with `{backend}`, `POST /admin/api/surfaces/:surface/source` with `{source, fallback, provider_key_id}`). While an engine is switched off, keys on it answer `503 api_disabled` until it is on again or they are moved.

The engine that answers decides whose subscription, model catalog and limits apply; the API keeps its URL, wire format, error shape and keys. Limits follow the engine: every engine streams, Grok and Kimi Code take no images, and no engine takes sampling controls on a request sent to the subscription directly; on the Anthropic API, Codex receives `system` as a leading transcript line and Grok never receives `max_tokens`; Codex reports no token usage. Client tools (Anthropic custom tools, OpenAI function tools) work on every subscription answer: the gateway describes them to the model, turns its calls back into `tool_use` blocks or `tool_calls`, and asks once more if a call comes back malformed (then 502 `tool_call_invalid`); your client runs the tools as usual. Server tools are refused on the subscription answer, with one exception, web search, also beside your own tools: the OpenAI API runs it on the Claude and Codex backends, and `/anthropic/v1/messages` on the Claude backend runs Anthropic's `web_search` server tool through Claude Code's own web search, on the subscription account (`max_uses` and domain lists are enforced; `user_location`, dynamic filtering and forced tool choice are refused; results carry title and URL but no encrypted content, page age or citations, so they cannot be replayed to Anthropic). With a provider API key every tool goes to the provider unchanged. `/models` lists the backend's models, and a request for a model id native to the API (e.g. `claude-*` on `/anthropic/v1`) that the backend does not serve runs on the backend's standard model; the response's `model` field says which.

**Standard model** has one row per subscription (Claude, Grok, Kimi Code). That model answers when a request names no model, or one of the API's usual models that the subscription does not have. The rows of Grok and Kimi Code open for a switch per model. The settings apply on every API the subscription answers, a fallback included. Codex has none, and a switched-off engine has no row.

**API traffic**, at the end of the tab, is the master switch (`/admin/api/state`). Turning it off asks once: every route then answers 503, this console and sign-in included; only the switch's own route stays reachable for a session that is already signed in. Stay on the page: the switch still works there and turns traffic back on in one click. Opening another page, a reload or a new sign-in gets an error until then. If no signed-in page is left, run `bin/install.sh api-traffic on` on the server: it turns traffic back on without the console (`status` shows the current state). See [Install](/admin/manual/install) or `docs/INSTALL.md`.

### The Provider keys tab

It holds the real API keys of your accounts at OpenAI, Anthropic, xAI and Moonshot AI, one group per provider; providers without a key wait together at the end. An app key pasted here (`sk-cdx-`, `sk-ant-`, `sk-cgx-` or `sk-ckx-` followed by exactly 64 hex characters) is refused, while a real Anthropic `sk-ant-…` key is accepted. A row shows the key's name, its first characters and last four, its monthly credit and when it was last used. Beyond that it says only what sets the key apart: **In use** and **Next**, **Preferred**, **First for …** when an API or app key starts with it, **Paused**, **Rejected**, **Not checked yet** or **Check failed**. A provider whose engine is switched off is left out; a link to it says so and how many keys are kept.

A click on the row opens the key: its state with **Check now**, its fields, its place in the order, the address, the last error, the credit cycle and the spend.

**Monthly credit.** ChatGPT and Claude plans can include a monthly API credit (for example $200) on an API key. Enter it on the key under **Monthly credit and address** (**Monthly credit**, in US dollars, and **Renews on day**, 1–31 at 00:00 UTC; a short month renews on its last day). The row then shows what is used as a bar ("$57 of $200 used", "resets 12 Dec").

- The amount left is an **estimate by this server**: the usage each answer reports (JSON and streamed), priced with a dated price table of the provider's list prices, from Anthropic messages and OpenAI chat completions, responses, completions and embeddings. A model missing from the table is priced at the provider's highest rate and named in the details. An answer whose usage cannot be read is counted as unmetered, so the spend is then a lower bound; an OpenAI chat stream without `stream_options.include_usage` is priced from the length of its text.
- Usage outside this gateway (other tools with the same key, batches, the provider console) is not seen. Keys of one organisation share one balance at the provider, which the estimate does not know. **Correct credit left…** in a key's menu replaces the estimate for the current cycle with what the provider console shows (left or spent); the correction is audited.
- When the provider refuses a request because the credit is used up (Anthropic: the credit balance is too low, OpenAI: `insufficient_quota`), the key is marked used up for the cycle and the next key takes the request. The credit's tooltip then shows what this server had estimated as spent at that moment and, when the cycle started at a renewal the server saw and was metered from then, how far the estimate was off. A cycle in which the credit was entered or corrected, or whose reset day was typed rather than seen, does not measure the estimate.
- Plans renew their credit on their own date, not always on the 1st. While a key is refused, the server tries it every 30 minutes with a tiny request (a few millionths of a dollar). As soon as the key works again, or an answer forwarded with it succeeds, a new cycle starts that day and **Renews on day** is set to that day. A credit that renews while it still has money left is not noticed; it counts as spent until the day set on the key.

**Order.** Keys with credit left go first, the one that renews soonest first, so the credit that expires soonest is spent first. Then keys without a credit, in your order, staying on the key that last answered. A key whose credit is used up is tried last, as a fallback, so requests still have a key while the estimate is wrong. An API that spends only monthly credit uses only the first group; the provider's group then says how much credit is left in total, and the info mark beside its name who answers after that and until when. Keys cooling down after a refusal go to the end.

- **Add key** asks for the provider, a name and the key; under **Monthly credit and address** also the credit (OpenAI and Anthropic) and another address (https only, and private or reserved addresses are refused, unless the host is listed in `GATEWAY_UPSTREAM_PRIVATE_HOSTS`). The key is stored encrypted, never shown again and never sent to hosts. After saving, the form checks the key against the provider's models endpoint and shows the verdict; a key the provider accepts with limited rights is still verified, and endpoints it may not call answer with the provider's error.
- In an open key you rename it, replace its value (leave **New API key** empty to keep it) and change the address or the monthly credit (empty removes it). A new key or address is checked again.
- **Check key** re-runs the check. **Pause key** takes a key out of the failover order without deleting it.
- The first key of the order is **In use**: every request goes to it first. When the provider refuses it (401, 403 or 429) or cannot be reached before the answer starts, the next usable key (active and not rejected) takes over; among keys without a credit it **stays in use**, even after the first key works again. Other provider errors are returned as they are.
- **Use this key first** makes any usable key, with or without a credit, the provider's **Preferred** key: requests go to it first, ahead of the credit order, while its credit lasts. A key without a credit is never put on hold: when the provider refuses it, the next key takes over for a few minutes and the preferred key is tried first again after that. When its credit is used up (by the estimate or because the provider refused it), the row reads **Preferred, on hold** and the normal order applies by itself; once the credit renews, the key goes first again. **Stop using this key first** clears the choice. **Move up** and **Move down** change the order of the keys without a credit; keys with a credit otherwise go by reset date.
- **Delete key** names what changes: the next key taking over when it is the key in use, or, for the last usable key, that its API's requests fail with `503` or are answered by a subscription instead, where one takes over. A pinned key's pins are cleared with it: those APIs and app keys use any key in failover order again.

Reading the tab needs `auth.read_metadata`; every change needs `keys.manage`. `GET /admin/provider-keys` returns the lists with each key's `credit`, per-provider counts, each API's answer (`source`, `fallback`), the request order (`key_order`), the key in use (`current_key_id`) and the preferred key (`preferred_key_id`, `preferred_leads`); `PATCH /admin/provider-keys/:id` with `{"credit_cents":20000,"credit_reset_day":12}` sets a credit, `POST /admin/provider-keys/:id/credit` with `{"remaining_cents":…}` or `{"spent_cents":…}` corrects it, `POST /admin/provider-keys/preferred` with `{"provider":"anthropic","key_id":3}` chooses the preferred key (`"key_id":null` clears it), and `POST /admin/provider-keys/:id/current` chooses the key in use among keys without a credit. A key value is never part of any response.

### The App keys tab

The list shows each key's name and first characters, its **API**, who answers it and when it was last used. Keys that get no answer stand first, under **Needs you**, with the reason and the way out: **Answer with …** opens the editor with an engine that is on already chosen, and **Save changes** applies it. A key whose requests this server refused stands there in red: **Requests refused**, when that last happened and why, for example that the monthly credit is used up and a subscription cannot answer such a request. It goes away when such a request is answered again, at the latest after a day, and the [Overview](dashboard) lists it too. Keys that are off or expired stand last. A key that expires within 14 days says so beside its name, and *Own choice* marks one that does not follow its API.

A key works on its own API only: a `sk-cdx-` key belongs to `/v1`, and changing who answers there never invalidates it. The search finds names and first characters; **Filter** narrows the list to one API, and **New key** then starts with that API.

- A click on a row opens the key: its name, who answers it, **Apps can use this key**, when it was last used, how many requests it made and when it expires. Everything in it, the switch included, is saved with **Save changes**. The API cannot be changed; for another one, create a new key. A refusal (for example an engine switched off fleet-wide) stays in the editor. Changes need `keys.manage` (`PATCH /admin/{openai|claude|grok|kimi}/keys/:id` with any of `name`, `backend_engine`, `source`, `fallback`, `provider_key_id`; `null` follows the API).
- The icons at the end of a row turn the key off or on, or revoke it. A switch the server refuses says why in its row, with **Try again**. **Revoke key** asks first, then deletes the key for good.
- **Addresses** (the link icon in the header) lists the address of every API with a copy button and whether it answers.
- **Set all to…** (in the ⋯ menu) gives every listed key the same answer. It works on what the list shows, so filter or search first to move only some keys. Pick an engine or **Follow the API**, untick keys that should stay, and press the button. Keys that engine already answers are not changed, and keys that would get no answer cannot be ticked. If a key is refused, the others stay changed, the reason is shown beside it, and pressing the button again tries only what is left. It changes keys, not who answers the API itself, and needs `keys.manage`.

### Creating a key

Click **New key** (or run "New API key" from the command palette). The form asks for:

- **Name**
- **API**: the one the app speaks. It stays with the key.
- **Who answers**, under **More options**: **Follow the API** (preselected; an engine that is on instead when nobody answers that API), an engine, or the provider's API key, exactly as in the editor above
- **Expires**, under **More options**: off for no expiry, on for a date and time

The key is then shown once, with the address the app needs. **More addresses and an example** holds the models and generation URLs and a curl example; replace its model placeholder with an ID from the models URL.

A key created without a route (**Follow the API**, or an API call that omits the fields) follows its API. A key with its own choice keeps it when the API's changes. `POST /admin/{openai|claude|grok|kimi}/keys` accepts optional `backend_engine: codex|claude|grok|kimi`, optional `source: emulated|upstream` (a subscription or the provider's API key; omitted follows the API) and optional `fallback: emulated` and `provider_key_id` (only with `source: upstream`); creation and list records return all four nullable values. Invalid assignments return 400 and disabled engines return 409.

## API routes

The route list lives in the repository documentation: `docs/interface-api.md` names every registered route with its auth, the capability it needs, request and response bodies, status codes, error envelopes and engine-specific rules. Tests hold it to the registered routes.

All `/admin/*` JSON endpoints require an authenticated admin session and name a capability in `api/src/security/route-capabilities.ts`; the public admin routes (login, password reset, the static bundle) are listed there with their reason. See [People and roles](/admin/manual/roles).

`/healthz` is a pure unauthenticated liveness probe. `/readyz` is unauthenticated but returns `503` with secret-free per-check detail until migrations, the runner, encrypted signer, wrapper matrix, and Public Base URL are ready. The runner check is the auth runner's own health, never a stored credential's verdict, so an expired login does not make `/readyz` fail.

### OpenAI- and Anthropic-compatible APIs

`/v1/*` handlers live in `api/src/routes/v1/index.ts`; `routes/index.ts` registers them next to the admin OpenAI key routes. It supports `chat/completions`, `responses`, `completions`, `models` (list and `models/:model`), plus CORS `OPTIONS` (`embeddings` returns `400 unsupported_endpoint` — the runner backend has no embeddings support).

`/anthropic/v1/*` handlers live in `api/src/routes/anthropic-v1/index.ts`; `routes/index.ts` registers them next to the admin Claude key routes. It supports `messages`, `messages/count_tokens`, `completions` and `complete` (deprecated but supported), `models` (list and `models/:model_id`), `responses`, plus CORS `OPTIONS` (`embeddings` returns `501` — Anthropic has no embeddings API). Note the Anthropic-compat surface uses `messages`, not `chat/completions` — the two proxies are not path-symmetric.

`/grok/v1/*` is mounted by `api/src/routes/grok-v1/index.ts`, which registers the same `api/src/routes/v1/index.ts` handlers under the `/grok` prefix as the `grok` surface; by default it is served by the Grok backend with its model catalog and server-owned Grok subscription auth. It supports `chat/completions`, `responses`, `completions`, and `models` (list and `models/:model`); embeddings are unsupported. Text, model selection, system instructions, client tools and streaming are accepted; server tools, sampling, stop sequences, output-token caps, and image inputs are rejected with explicit 400 errors. A model switched off under **Who answers → Standard model** is left out of `/grok/v1/models` and rejected with 403 `model_disabled`. Errors use the OpenAI envelope.

Authentication uses a bearer token: `sk-cdx-…` keys for the OpenAI-compat surface, `sk-ant-…` keys for the Anthropic-compat surface, and `sk-cgx-…` keys (`Authorization: Bearer` only) for `/grok/v1`. Requests proxy through the shared runner with quota accounting; Grok subscription usage is fetched server-side and shown in Overview and Accounts; wrapper quota enforcement remains unavailable.

While a subscription answers, each surface is served by the engine chosen under **Settings → API keys → Who answers** (`versions` rows `api_surface_backend_openai|anthropic|grok`, read per request). `api/src/services/api-surfaces.ts` defines the surfaces and the routing; `api/src/services/gateway-backends.ts` builds each engine's backend (credential snapshot, verification bookkeeping, model catalog) once and shares it between surfaces. Keys and kill switches stay with the surface.

## Source references

- api/src/routes/admin/**/*.ts (every admin route: auth, hosts, settings, overview, users, config, keys, projects, manual)
- api/src/routes/v1/index.ts, anthropic-v1/index.ts (actual OpenAI-compat and Anthropic-compat handlers)
- api/src/routes/grok-v1/index.ts (mounts the `/v1` handlers under `/grok` for the Grok gateway)
- api/src/routes/health.ts (liveness/readiness probes)
- api/src/services/openai-keys.ts, api/src/routes/admin/keys/gateway-keys.ts (key prefixes, validation and auth)
- frontend/src/routes/(access)/api-keys/+page.svelte, frontend/src/lib/components/api-keys/KeysList.svelte, frontend/src/lib/components/api-keys/BackendSheet.svelte, frontend/src/lib/components/api-keys/BackendPicker.svelte (the page, its tabs, the app keys and the editor for who answers)
- frontend/src/lib/components/api-keys/gateway-model.ts, frontend/src/lib/components/api-keys/RoutingPanel.svelte, frontend/src/lib/components/api-keys/NewKeyDialog.svelte (the APIs, who answers and the serving state)
- api/src/services/api-key-routing.ts (per-key routing and the key update)
- api/src/routes/admin/provider-keys/index.ts, api/src/services/provider-api-keys.ts (provider keys and the source switch)
- api/src/services/gateway-upstream/failover.ts (which provider answers move to the next key)
- frontend/src/lib/components/provider-keys/ProviderKeysPanel.svelte, frontend/src/lib/components/provider-keys/ProviderKeyDialog.svelte (the Provider keys tab), frontend/src/lib/components/provider-keys/CreditCell.svelte, api/src/services/provider-credit/ (monthly credit)
- frontend/src/lib/utils/shortcuts.ts (global single-key shortcut handler)
- frontend/src/routes/+layout.svelte (shortcut + Cmd-K wiring)
- frontend/src/lib/components/shortcuts/ShortcutsModal.svelte (shortcuts help modal)
- frontend/src/lib/components/command-palette/commands.ts (command palette registry)

## Kimi Code

Kimi Code has the OpenAI-shaped `/kimi/v1` surface and orchestrator keys prefixed `sk-ckx-`. It starts switched off; turn it on under **Who answers** after checking that your subscription may be used by other apps. Surface enablement and backend selection are independent of managed `ckx` launches. See [Kimi Code (ckx)](ckx) for login, quota and receiver details.
